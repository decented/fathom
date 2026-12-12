import type { Locks } from '../../core/ports';
import type { StringSlots } from '../browser/keystore-storage';
import { DEVICE_SETUP_WRAPPING_HOLDER, withDeviceSetupWrapping, type DeviceSetupGrace, type DeviceSetupWrapping, type DeviceSetupWrappingHolder } from '../browser/device-setup-wrapping';
import { DESKTOP_GRACE_MARKER, desktopSlot, desktopVaultImage, type DesktopGraceReference, type DesktopVault } from './vault';

function named(name: string, message = 'Native wrapping operation could not complete'): Error { return Object.assign(new Error(message), { name }); }
const PROFILE = /^[0-9a-f]{32}$/, NAMESPACE = /^(fathom-[0-9a-f]{32})\./, PROFILE_OF = /^fathom-([0-9a-f]{32})\./;

interface Held { slots: Map<string, string>; committed: Map<string, string>; revision: string; grace: DesktopGraceReference | null; dirty: boolean; failed: boolean }

export type DesktopDeviceSetupStrings = StringSlots & { readonly length: number; key(index: number): string | null };
/** Where a profile's wrapping is, from `desktopKeyStores`: its two stores, or the two refusals (in both at once; the shell did not answer). */
export type DesktopProfileChoice = 'keychain' | 'browser' | 'mismatch' | 'unknown';

/** The profile's slots in its vault image, as the Android app's holder serves them (android/device-setup-wrapping.ts). */
function vaultStrings(args: { vault: DesktopVault; locks: Locks }): { strings: DesktopDeviceSetupStrings; hold<T>(profile: string, work: (wrapping: DeviceSetupWrapping) => Promise<T>): Promise<T> } {
  const held = new Map<string, Held>(), last = new Map<string, ReadonlyMap<string, string>>();
  const view = (name: string): ReadonlyMap<string, string> => {
    const namespace = NAMESPACE.exec(name)?.[1];
    const slots = namespace === undefined ? undefined : held.get(namespace)?.slots ?? last.get(namespace);
    if (slots === undefined) throw named('Locked', 'device set-up wrapping is not held');
    return slots;
  };
  const live = (name: string): Held => {
    const namespace = NAMESPACE.exec(name)?.[1], current = namespace === undefined ? undefined : held.get(namespace);
    if (current === undefined || current.failed) throw named('Locked', 'device set-up wrapping is not held');
    desktopSlot(namespace!, name); return current;
  };
  const all = (): string[] => {
    const names: string[] = [];
    for (const namespace of new Set([...held.keys(), ...last.keys()])) for (const name of (held.get(namespace)?.slots ?? last.get(namespace)!).keys()) names.push(name);
    return names;
  };
  const location = (namespace: string, grace: DesktopGraceReference | null): DeviceSetupGrace => Object.freeze({
    key: grace === null ? null : `desktop-v1/${namespace}/${grace.id}`,
    all: Object.freeze([`desktop-v1/${namespace}/`, `desktop-v1/${namespace}0`] as const),
    marker: DESKTOP_GRACE_MARKER, wrapped: grace?.wrapped ?? null,
  });
  const hold = <T>(profile: string, work: (wrapping: DeviceSetupWrapping) => Promise<T>): Promise<T> => {
    const namespace = 'fathom-' + profile;
    return args.locks.withLock(`fathom-desktop-vault-${profile}`, async () => {
      if (held.has(namespace)) throw named('Busy');
      const image = desktopVaultImage(namespace, await args.vault.load({ profile }));
      const state: Held = { slots: new Map(Object.entries(image.slots)), committed: new Map(Object.entries(image.slots)), revision: image.revision, grace: image.grace, dirty: false, failed: false };
      const commit = async (): Promise<void> => {
        try {
          const result = await args.vault.commit({ profile, revision: state.revision, slots: Object.fromEntries(state.slots), grace: state.grace });
          if (!result || !/^[a-f0-9]{32}$/.test(result.revision) || result.revision === state.revision) throw new TypeError('Invalid native commit receipt');
          state.revision = result.revision; state.committed = new Map(state.slots); state.dirty = false;
        } catch (error) { state.failed = true; throw error; }
      };
      const durable = (): Promise<void> | null => {
        if (state.failed) return Promise.reject(named('StorageUncertain'));
        return state.dirty ? commit() : null;
      };
      held.set(namespace, state);
      let result!: T, failed = false, failure: unknown;
      try { result = await work(Object.freeze({ strings, grace: location(namespace, state.grace), durable })); }
      catch (error) { failed = true; failure = error; }
      // Staged writes are kept even when the proof failed, as a localStorage write would be.
      try { if (state.dirty && !state.failed) await commit(); } catch (error) { if (!failed) { failed = true; failure = error; } }
      if (!failed) {
        // No other writer: the image is still the one this hold read or wrote.
        try {
          const after = desktopVaultImage(namespace, await args.vault.load({ profile }));
          if (after.revision !== state.revision) throw named('Busy', 'device set-up wrapping changed while it was held');
        } catch (error) { failed = true; failure = error; }
      }
      held.delete(namespace); last.set(namespace, state.committed);
      if (failed) throw failure;
      return result;
    });
  };
  const strings: DesktopDeviceSetupStrings = {
    getItem: (name: string): string | null => view(name).get(name) ?? null,
    setItem(name: string, value: string): void {
      const state = live(name);
      if (typeof value !== 'string' || value.length > 8192) throw new TypeError('Native wrapping value too large');
      state.slots.set(name, value); state.dirty = true;
    },
    removeItem(name: string): void {
      const state = live(name);
      if (state.slots.delete(name)) state.dirty = true;
      // The removal of `method` ends the wrapping: its handle is erased, and the wrapped key does not stay on disk beside the stamp.
      if (name.endsWith('.method') && state.grace !== null) { state.grace = null; state.dirty = true; }
    },
    get length(): number { return all().length; },
    key: (index: number): string | null => Number.isSafeInteger(index) && index >= 0 ? all()[index] ?? null : null,
  };
  return { strings: Object.freeze(strings), hold };
}

/**
 * The `strings` port of the strict device set-up proofs in the desktop app (spec 02 §3, 14 §5). A proof holds a profile's wrapping first (`withDeviceSetupWrapping`), and which
 * wrapping that is depends on the profile:
 *  - a keychain profile is held as on Android: this takes the profile's vault lock (`fathom-desktop-vault-<id>`, the same lock every desktop KeyStore call takes, outermost, before
 *    the keystore and key-I/O locks), loads the image, and serves its slots synchronously and enumerably for the whole proof. Slot writes are staged and committed by `durable()` with
 *    the shell's compare-and-set on the revision; the hold commits what is left at its end and then loads the image again: a revision other than the one it read or wrote means
 *    another writer, and the proof fails. Outside a hold, the slots of a namespace read as the hold last left them (committed), so a proof's final check after its release reads what
 *    it verified; a namespace never held is refused. Writes outside a hold are refused. A keychain that does not answer refuses at the load;
 *  - a no-keychain profile is the web's wrapping unchanged: localStorage itself, no vault call and no vault lock;
 *  - a profile in both stores, or any profile when the shell did not answer, is refused with the name its KeyStore refuses with.
 * The routes read the stamp through this port inside their proofs, so every slot call routes by the name's profile as well, not only the hold.
 */
export function desktopDeviceSetupStrings(args: { vault: DesktopVault; locks: Locks; browser: DesktopDeviceSetupStrings; choice(profile: string): DesktopProfileChoice }): DesktopDeviceSetupStrings {
  const image = vaultStrings(args), browser = args.browser;
  const refusal = (choice: DesktopProfileChoice): Error => named(choice === 'mismatch' ? 'KeychainMismatch' : 'KeychainUnavailable');
  /** The store that serves a slot name: refused when its profile is, or when the name is not a profile's. */
  const owner = (name: string): DesktopDeviceSetupStrings => {
    const profile = PROFILE_OF.exec(name)?.[1];
    if (profile === undefined) throw named('Locked', 'device set-up wrapping is not held');
    const choice = args.choice(profile);
    if (choice === 'browser') return browser;
    if (choice !== 'keychain') throw refusal(choice);
    return image.strings;
  };
  const holder: DeviceSetupWrappingHolder = {
    hold<T>(profile: string, work: (wrapping: DeviceSetupWrapping) => Promise<T>): Promise<T> {
      if (typeof profile !== 'string' || !PROFILE.test(profile)) return Promise.reject(new TypeError('Device setup requires a full profile ID'));
      let choice: DesktopProfileChoice;
      try { choice = args.choice(profile); } catch (error) { return Promise.reject(error); }
      if (choice === 'browser') return withDeviceSetupWrapping(browser, profile, work);
      if (choice !== 'keychain') return Promise.reject(refusal(choice));
      return image.hold(profile, work);
    },
  };
  const strings: DesktopDeviceSetupStrings = {
    getItem: name => owner(name).getItem(name),
    setItem(name, value) { owner(name).setItem(name, value); },
    removeItem(name) { owner(name).removeItem(name); },
    // A proof enumerates what its hold hands it (above), and skips names of other profiles; this port as a whole lists the images held, then localStorage.
    get length() { return image.strings.length + browser.length; },
    key(index) {
      if (!Number.isSafeInteger(index) || index < 0) return null;
      const held = image.strings.length;
      return index < held ? image.strings.key(index) : browser.key(index - held);
    },
  };
  Object.defineProperty(strings, DEVICE_SETUP_WRAPPING_HOLDER, { value: holder });
  return Object.freeze(strings);
}
