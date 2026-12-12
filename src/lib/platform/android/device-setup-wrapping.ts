import type { Locks } from '../../core/ports';
import type { StringSlots } from '../browser/keystore-storage';
import { DEVICE_SETUP_WRAPPING_HOLDER, type DeviceSetupGrace, type DeviceSetupWrapping, type DeviceSetupWrappingHolder } from '../browser/device-setup-wrapping';
import { ANDROID_GRACE_MARKER, androidSlot, androidVaultImage, type AndroidGraceReference, type AndroidVault } from './vault';

function named(name: string, message = 'Native wrapping operation could not complete'): Error { return Object.assign(new Error(message), { name }); }
const PROFILE = /^[0-9a-f]{32}$/, NAMESPACE = /^(fathom-[0-9a-f]{32})\./;

interface Held { slots: Map<string, string>; committed: Map<string, string>; revision: string; grace: AndroidGraceReference | null; dirty: boolean; failed: boolean }

/**
 * The `strings` port of the strict device set-up proofs in the Android app (spec 02 §3, 14 §4). The browser's proofs read a profile's wrapping
 * slots from localStorage; here they live in the profile's native vault image, behind an asynchronous bridge. A proof therefore holds the wrapping
 * first (`withDeviceSetupWrapping`): this takes the profile's vault lock (`fathom-android-vault-<id>`, the same lock every Android KeyStore call
 * takes, outermost, before the keystore and key-I/O locks), loads the image, and serves its slots synchronously and enumerably for the whole proof.
 * Slot writes are staged and committed by `durable()` with the native compare-and-set on the revision; the hold commits what is left at its end
 * and then loads the image again: a revision other than the one it read or wrote means another writer, and the proof fails. Outside a hold, the
 * slots of a namespace read as the hold last left them (committed), so a proof's final check after its release reads what it verified; a
 * namespace never held is refused. Writes outside a hold are refused.
 */
export function androidDeviceSetupStrings(args: { vault: AndroidVault; locks: Locks }): StringSlots & { readonly length: number; key(index: number): string | null } {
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
    androidSlot(namespace!, name); return current;
  };
  const all = (): string[] => {
    const names: string[] = [];
    for (const namespace of new Set([...held.keys(), ...last.keys()])) for (const name of (held.get(namespace)?.slots ?? last.get(namespace)!).keys()) names.push(name);
    return names;
  };
  const location = (namespace: string, grace: AndroidGraceReference | null): DeviceSetupGrace => Object.freeze({
    key: grace === null ? null : `android-v1/${namespace}/${grace.id}`,
    all: Object.freeze([`android-v1/${namespace}/`, `android-v1/${namespace}0`] as const),
    marker: ANDROID_GRACE_MARKER, wrapped: grace?.wrapped ?? null,
  });
  const holder: DeviceSetupWrappingHolder = {
    hold<T>(profile: string, work: (wrapping: DeviceSetupWrapping) => Promise<T>): Promise<T> {
      if (typeof profile !== 'string' || !PROFILE.test(profile)) return Promise.reject(new TypeError('Device setup requires a full profile ID'));
      const namespace = 'fathom-' + profile;
      return args.locks.withLock(`fathom-android-vault-${profile}`, async () => {
        if (held.has(namespace)) throw named('Busy');
        const image = androidVaultImage(namespace, await args.vault.load({ namespace }));
        const state: Held = { slots: new Map(Object.entries(image.slots)), committed: new Map(Object.entries(image.slots)), revision: image.revision, grace: image.grace, dirty: false, failed: false };
        const commit = async (): Promise<void> => {
          try {
            const result = await args.vault.commit({ namespace, revision: state.revision, slots: Object.fromEntries(state.slots), grace: state.grace });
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
            const after = androidVaultImage(namespace, await args.vault.load({ namespace }));
            if (after.revision !== state.revision) throw named('Busy', 'device set-up wrapping changed while it was held');
          } catch (error) { failed = true; failure = error; }
        }
        held.delete(namespace); last.set(namespace, state.committed);
        if (failed) throw failure;
        return result;
      });
    },
  };
  const strings = {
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
  Object.defineProperty(strings, DEVICE_SETUP_WRAPPING_HOLDER, { value: holder });
  return Object.freeze(strings);
}
