import { readFileSync } from 'node:fs';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toHex, utf8 } from '../../core/bytes';
import { rootKeyName, rootsIndexName } from '../../core/keys/keyring';
import { metaKeyName } from '../../core/keys/meta-seal';
import { rootFingerprint } from '../../core/keys/vault';
import { OpeningScope } from '../../core/opening';
import { inProcessLocks, type Locks } from '../../core/ports';
import { memoryStore } from '../../core/store/memory';
import { DeviceSetupReads } from '../../core/sync/device-setup-store';
import { encodeDeviceSetupRemovalReceipt } from '../../core/sync/device-setup-removal-receipt';
import { withNativeDeviceSetupRemovalImageKey, type DeviceSetupNativeRemovalImageKeyView } from '../browser/device-setup-native-removal-image-key';
import { withNativeDeviceSetupSourceKey } from '../browser/device-setup-source-key';
import { browserDeviceSetupGrace, withDeviceSetupWrapping } from '../browser/device-setup-wrapping';
import { profileKeyStore } from '../browser/keystore';
import { idbGraceSlots } from '../browser/keystore-storage';
import { absentShell, askRemoval, bindings, created, deviceSetupVaultContract, expectFinished, graceKeys, markedRow, namespace, profile, stamp, stoppedRemoval, valueKeys } from '../device-setup-vault.contract';
import { claimAbsentDeviceSetupStore, withDeviceSetupRemovalShell } from '../idb/device-setup-removal-store';
import { keychainDidNotAnswer } from '../../core/sync/device-setup-failure';
import { desktopKeyStores } from './keystore';
import { DESKTOP_GRACE_MARKER, type DesktopVault, type DesktopVaultImage, type DesktopVaultStatus } from './vault';

const named = (name: string): Error => Object.assign(new Error(name), { name });
const tick = async (): Promise<void> => { for (let i = 0; i < 20; i++) await new Promise(resolve => setTimeout(resolve, 0)); };
const memoryStorage = (): Storage => {
  const items = new Map<string, string>();
  return { get length() { return items.size; }, key: index => [...items.keys()][index] ?? null, getItem: name => items.get(name) ?? null,
    setItem(name, value) { items.set(name, value); }, removeItem(name) { items.delete(name); }, clear() { items.clear(); } };
};

/** A fake of the shell's vault with its rules (vault.rs): an absent image loads as revision "0" without the keychain, a sealed one needs it, a commit is a compare-and-set
 * that the keychain must answer, a tombstone stays. The rest is the real composition: the per-profile choice, both keystores and the holder over one fake localStorage. */
function env(status: DesktopVaultStatus | null = { keychain: true, profiles: [] }) {
  const idb = new IDBFactory(), base = inProcessLocks(), images = new Map<string, DesktopVaultImage>(), tombstones = new Set<string>(), local = memoryStorage();
  let serial = 0, keychain = status?.keychain ?? true, failing: string | null = null;
  const hooks: { commit?: (image: DesktopVaultImage) => Promise<void>; destroy?: () => Promise<void> } = {};
  const commits: DesktopVaultImage[] = [], destroys: (string | null)[] = [], calls: string[] = [];
  // Which locks were held at each entry, to read the lock order back.
  const held: string[] = [], entered: { name: string; under: string[] }[] = [];
  const locks: Locks = { ...base, withLock: <T,>(name: string, fn: () => Promise<T>): Promise<T> => base.withLock(name, async () => {
    entered.push({ name, under: [...held] }); held.push(name);
    try { return await fn(); } finally { held.splice(held.lastIndexOf(name), 1); }
  }) };
  const vault: DesktopVault = {
    async status() { calls.push('status'); return { keychain, profiles: [...new Set([...images.keys(), ...tombstones])] }; },
    async load({ profile }) {
      calls.push('load');
      if (failing !== null) throw named(failing);
      // A tombstone's key is deleted before it says Destroyed, so a keychain that does not answer holds that back.
      if (tombstones.has(profile)) throw named(keychain ? 'Destroyed' : 'KeychainUnavailable');
      const image = images.get(profile);
      if (image && !keychain) throw named('KeychainUnavailable');
      return structuredClone(image ?? { revision: '0', slots: {}, grace: null });
    },
    async commit({ profile, revision, slots, grace }) {
      calls.push('commit');
      if (tombstones.has(profile)) throw named('Destroyed');
      if (!keychain) throw named('KeychainUnavailable');
      if ((images.get(profile)?.revision ?? '0') !== revision) throw named('Busy');
      const image = structuredClone({ revision: (++serial).toString(16).padStart(32, '0'), slots, grace });
      await hooks.commit?.(image);
      images.set(profile, image); commits.push(image);
      return { revision: image.revision };
    },
    async destroy({ profile, revision }) {
      calls.push('destroy');
      await hooks.destroy?.();
      if (!keychain) throw named('KeychainUnavailable');
      destroys.push(revision); images.delete(profile); tombstones.add(profile);
    },
  };
  const compose = (answer: DesktopVaultStatus | null, owner: Locks) => {
    const stores = desktopKeyStores({ status: answer, ask: () => vault.status(), strings: local, vault,
      browser: profileId => profileKeyStore({ idb, profileId, strings: local, grace: idbGraceSlots(idb), locks: owner, rp: { rpId: 'localhost', rpName: 'Fathom' } }) });
    return { stores, strings: stores.deviceSetupStrings(owner, local), keys: (over?: { idb: IDBFactory; locks: Locks }) => stores.store({ profileId: profile, idb: over?.idb ?? idb, locks: over?.locks ?? owner }) };
  };
  const composed = compose(status, locks);
  return { idb, locks, local, vault, hooks, commits, destroys, calls, entered, images, tombstones, ...composed,
    image: () => images.get(profile),
    setImage(image: DesktopVaultImage) { images.set(profile, image); },
    async commitAround(image: DesktopVaultImage) { await vault.commit({ profile, revision: image.revision, slots: image.slots, grace: image.grace }); },
    failLoads(name: string | null) { failing = name; },
    setKeychain(on: boolean) { keychain = on; },
    /** A new process over the same disk: the status asked again, new locks, new stores. */
    async restarted() { return compose(await vault.status(), inProcessLocks()); },
  };
}

deviceSetupVaultContract({ app: 'desktop', handlePrefix: 'desktop-v1', marker: DESKTOP_GRACE_MARKER, env: () => env() });

/** Runs the removal of a pending target up to its wrapping's removal, as the routes do. */
async function removal(e: ReturnType<typeof env>, order: string[]): Promise<void> {
  await withNativeDeviceSetupRemovalImageKey({ factory: e.idb, profile, strings: e.strings, locks: e.locks, check() {}, async work(view: DeviceSetupNativeRemovalImageKeyView) {
    const body = bindings(view), encoded = encodeDeviceSetupRemovalReceipt(body, view.check);
    let cipher: Uint8Array;
    try { cipher = await view.sealReceipt(encoded); } finally { encoded.fill(0); }
    view.beginRemoving({ known(status) { order.push(status); } });
    await view.persistReceipt({ known(status) { order.push(status); } });
    await view.readBackReceipt(body);
    const shell = absentShell(body, cipher);
    await claimAbsentDeviceSetupStore({ factory: e.idb, shell, check: view.check, known() {} });
    await withDeviceSetupRemovalShell({ factory: e.idb, shell, check: view.check, async work(store) {
      await view.eraseKeys({ store, known() { order.push('erased'); } });
      await view.withErasedKeys({ store, async work(zero) { order.push(await view.removeWrapping({ store, zero, known() {} })); } });
    } });
  } });
}

describe('desktop device set-up: which store a proof is held over', () => {
  beforeEach(() => { vi.stubGlobal('IDBKeyRange', IDBKeyRange); });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('a keychain profile: the vault lock, the image, and nothing of localStorage', async () => {
    const e = env(); await created(e);
    e.local.setItem('other', 'x');
    const before = e.calls.length;
    await withDeviceSetupWrapping(e.strings, profile, async wrapping => {
      expect(wrapping.strings).not.toBe(e.local);
      expect(e.entered.at(-1)!.name).toBe(`fathom-desktop-vault-${profile}`);
      expect(wrapping.grace.marker).toBe(DESKTOP_GRACE_MARKER);
      expect(wrapping.grace.key).toBe(`desktop-v1/${namespace}/${e.image()!.grace!.id}`);
      expect(wrapping.grace.all).toEqual([`desktop-v1/${namespace}/`, `desktop-v1/${namespace}0`]);
      expect(wrapping.grace.wrapped).toBe(e.image()!.grace!.wrapped);
      expect(wrapping.durable()).toBeNull();
      expect(wrapping.strings.length).toBe(2);
      expect(wrapping.strings.getItem(stamp)).toBe('v1');
    });
    // Loaded at the start and again at the end.
    expect(e.calls.slice(before)).toEqual(['load', 'load']);
    expect(e.local.length).toBe(1);
  });

  it('a no-keychain profile: localStorage and the web\'s wrapping itself, with no vault call and no vault lock', async () => {
    const e = env({ keychain: false, profiles: [] }); await created(e);
    expect(e.local.getItem(stamp)).toBe('v1');
    const calls = e.calls.length, lockEntries = e.entered.length;
    await withDeviceSetupWrapping(e.strings, profile, async wrapping => {
      expect(wrapping.strings).toBe(e.local);
      expect(wrapping.grace).toEqual(browserDeviceSetupGrace(profile));
      expect(wrapping.durable()).toBeNull();
    });
    expect(e.calls.slice(calls)).toEqual([]); expect(e.entered.slice(lockEntries)).toEqual([]);
    // Read through the port itself, outside any hold, as the routes do inside their proofs: never `Locked`, since localStorage needs no hold.
    expect(e.strings.getItem(stamp)).toBe('v1');
    expect(e.strings.getItem(namespace + '.method')).toBe('grace');
    expect(e.calls.includes('commit')).toBe(false);
  });

  it('a profile made in the browser stays there when a keychain answers later: its proofs stay the web\'s', async () => {
    const first = env({ keychain: false, profiles: [] }); await created(first);
    const later = desktopKeyStores({ status: { keychain: true, profiles: [] }, strings: first.local, vault: first.vault, browser: () => { throw new Error('not opened here'); } });
    expect(later.wrapping(profile)).toBe('browser');
    await withDeviceSetupWrapping(later.deviceSetupStrings(first.locks, first.local), profile, async wrapping => { expect(wrapping.strings).toBe(first.local); });
    expect(first.calls.includes('load')).toBe(false);
  });

  it('runs the source proof over a no-keychain profile through the port', async () => {
    const e = env({ keychain: false, profiles: [] }); await created(e);
    await expect(withNativeDeviceSetupSourceKey({ factory: e.idb, strings: e.strings, locks: e.locks, profile, check() {}, async work(view) {
      expect(e.strings.getItem(stamp)).toBe('v1');
      return view.keys.get('device');
    } })).resolves.toEqual(new Uint8Array([0, 0, 0]));
    expect(e.calls.includes('load')).toBe(false);
  });

  it('removes a no-keychain pending target over localStorage: no vault call, the stamp kept', async () => {
    const e = env({ keychain: false, profiles: [] }); await created(e);
    const order: string[] = [];
    await removal(e, order);
    expect(order).toEqual(['marked-removing', 'receipt-added', 'erased', 'removed']);
    expect(e.local.getItem(stamp)).toBe('removing-v1');
    expect(e.local.getItem(namespace + '.method')).toBeNull();
    expect(await graceKeys(e.idb)).toEqual([]); expect(await valueKeys(e.idb)).toEqual([]);
    expect(e.calls.filter(call => call !== 'status')).toEqual([]);
    // The id stays consumed: it reads as the browser's, and the browser's value keystore refuses a removing stamp, as on the web.
    const again = vi.fn(async () => 'no');
    await expect(e.keys().withFreshDeviceSetupKey(new Uint8Array(32), again, () => undefined)).rejects.toMatchObject({ name: 'Locked' });
    expect(again).not.toHaveBeenCalled();
  });

  it('the port lists localStorage after the images it has held', async () => {
    const e = env(); await created(e);
    e.local.setItem('other', 'x');
    await withDeviceSetupWrapping(e.strings, profile, async () => undefined);
    const names = Array.from({ length: e.strings.length }, (_, index) => e.strings.key(index));
    expect(names).toEqual([stamp, namespace + '.method', 'other'].sort((a, b) => a === 'other' ? 1 : b === 'other' ? -1 : 0));
    expect(e.strings.key(-1)).toBeNull(); expect(e.strings.key(names.length)).toBeNull(); expect(e.strings.key(0.5)).toBeNull();
  });

  it('a keychain profile never held is refused outside a hold, and takes no write', async () => {
    const e = env(); await created(e);
    expect(() => e.strings.getItem(stamp)).toThrowError(expect.objectContaining({ name: 'Locked' }));
    expect(() => e.strings.setItem(stamp, 'removing-v1')).toThrowError(expect.objectContaining({ name: 'Locked' }));
    expect(() => e.strings.removeItem(stamp)).toThrowError(expect.objectContaining({ name: 'Locked' }));
    expect(e.local.length).toBe(0);
  });

  it('refuses anything but a full profile id', async () => {
    const e = env();
    await expect(withDeviceSetupWrapping(e.strings, 'parent', async () => 'no')).rejects.toBeInstanceOf(TypeError);
    expect(e.calls).toEqual([]);
  });
});

describe('desktop device set-up: what stays refused', () => {
  beforeEach(() => { vi.stubGlobal('IDBKeyRange', IDBKeyRange); });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it.each([
    ['a profile in both stores', { keychain: true, profiles: [profile] } as DesktopVaultStatus, 'KeychainMismatch', true],
    ['no answer from the shell', null, 'KeychainUnavailable', false],
  ])('%s: the proof does not start, and localStorage does not serve it', async (_label, status, name, inLocal) => {
    const e = env(status);
    if (inLocal) e.local.setItem(stamp, 'v1');
    const work = vi.fn(async () => 'no');
    await expect(withDeviceSetupWrapping(e.strings, profile, work)).rejects.toMatchObject({ name });
    expect(() => e.strings.getItem(stamp)).toThrowError(expect.objectContaining({ name }));
    expect(() => e.strings.setItem(stamp, 'removing-v1')).toThrowError(expect.objectContaining({ name }));
    expect(() => e.strings.removeItem(stamp)).toThrowError(expect.objectContaining({ name }));
    await expect(e.keys().withExistingDeviceSetupReadKey(work, () => undefined)).rejects.toMatchObject({ name });
    await expect(e.keys().withFreshDeviceSetupKey(new Uint8Array(32), work, () => undefined)).rejects.toMatchObject({ name });
    expect(work).not.toHaveBeenCalled();
    expect(e.calls).toEqual([]);
    expect(e.local.getItem(stamp)).toBe(inLocal ? 'v1' : null);
  });

  it('a keychain profile while no keychain answers: refused by the vault at its load, under its lock, with nothing from localStorage', async () => {
    const e = env(); await created(e);
    const image = e.image()!;
    const away = env({ keychain: false, profiles: [profile] });
    away.setImage(image); away.setKeychain(false);
    expect(away.stores.wrapping(profile)).toBe('keychain');
    const work = vi.fn(async () => 'no');
    await expect(withDeviceSetupWrapping(away.strings, profile, work)).rejects.toMatchObject({ name: 'KeychainUnavailable' });
    expect(away.entered.at(-1)!.name).toBe(`fathom-desktop-vault-${profile}`);
    await expect(withNativeDeviceSetupSourceKey({ factory: away.idb, strings: away.strings, locks: away.locks, profile, check() {}, work })).rejects.toMatchObject({ name: 'KeychainUnavailable' });
    await expect(away.keys().withExistingDeviceSetupReadKey(work, () => undefined)).rejects.toMatchObject({ name: 'KeychainUnavailable' });
    await expect(away.keys().withFreshDeviceSetupKey(new Uint8Array(32), work, () => undefined)).rejects.toMatchObject({ name: 'KeychainUnavailable' });
    expect(work).not.toHaveBeenCalled();
    expect(away.local.length).toBe(0); expect(away.commits).toHaveLength(0);
    // Try again, with the keychain back: the same choice, and the proof opens.
    away.setKeychain(true);
    await away.stores.refresh(profile);
    await expect(withDeviceSetupWrapping(away.strings, profile, async () => 'held')).resolves.toBe('held');
  });
});

describe('desktop device set-up: asking again when a step starts', () => {
  beforeEach(() => { vi.stubGlobal('IDBKeyRange', IDBKeyRange); });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  /** The same disk, in a page that heard nothing from the shell at start. */
  const unanswered = (e: ReturnType<typeof env>, ask: () => Promise<DesktopVaultStatus | null>, browser = (): never => { throw new Error('the browser keystore must not be used'); }) => {
    const stores = desktopKeyStores({ status: null, ask, strings: e.local, vault: e.vault, browser });
    return { stores, strings: stores.deviceSetupStrings(e.locks, e.local), keys: () => stores.store({ profileId: profile, idb: e.idb, locks: e.locks }) };
  };

  it('no answer again: still refused, with nothing asked of the vault', async () => {
    const e = env(); await created(e); e.calls.length = 0;
    const ask = vi.fn(async () => null), page = unanswered(e, ask);
    await page.stores.askUnanswered(profile);
    expect(ask).toHaveBeenCalledTimes(1);
    await expect(withDeviceSetupWrapping(page.strings, profile, async () => 'no')).rejects.toMatchObject({ name: 'KeychainUnavailable' });
    await expect(page.keys().withExistingDeviceSetupReadKey(async () => 'no', () => undefined)).rejects.toMatchObject({ name: 'KeychainUnavailable' });
    expect(e.calls).toEqual([]);
  });

  it('an answer: a keychain profile opens through the vault, and is never asked about again', async () => {
    const e = env(); await created(e);
    const ask = vi.fn(() => e.vault.status()), page = unanswered(e, ask);
    await page.stores.askUnanswered(profile);
    await expect(withDeviceSetupWrapping(page.strings, profile, async () => 'held')).resolves.toBe('held');
    await page.stores.askUnanswered(profile); await page.stores.askUnanswered();
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it('a mismatch stays a mismatch, and asks nothing once it is known', async () => {
    const e = env(); await created(e); e.local.setItem(stamp, 'v1');
    const ask = vi.fn(() => e.vault.status()), page = unanswered(e, ask);
    await page.stores.askUnanswered(profile);
    await expect(withDeviceSetupWrapping(page.strings, profile, async () => 'no')).rejects.toMatchObject({ name: 'KeychainMismatch' });
    await page.stores.askUnanswered(profile);
    expect(ask).toHaveBeenCalledTimes(1);
    await expect(withDeviceSetupWrapping(page.strings, profile, async () => 'no')).rejects.toMatchObject({ name: 'KeychainMismatch' });
    // Asked in a page that had the answer from the start: nothing to ask, whatever the shell would now say.
    const answered = desktopKeyStores({ status: await e.vault.status(), ask: async () => null, strings: e.local, vault: e.vault, browser: () => { throw new Error('no'); } });
    await answered.askUnanswered(profile);
    await expect(answered.store({ profileId: profile, idb: e.idb, locks: e.locks }).unlockGrace()).rejects.toMatchObject({ name: 'KeychainMismatch' });
  });

  it('a proof under way keeps its choice: a later no-answer from the shell changes nothing for that profile', async () => {
    const e = env(); await created(e);
    // Two asks that overlap, the first answering after the second has been sent: the late "no answer" arrives while a hold runs under the choice the first made.
    const answers: ((status: DesktopVaultStatus | null) => void)[] = [];
    const page = unanswered(e, () => new Promise(resolve => { answers.push(resolve); }));
    const first = page.stores.askUnanswered(profile), second = page.stores.askUnanswered(profile);
    answers[0]!(await e.vault.status()); await first;
    let finish!: () => void; const asked = new Promise<void>(resolve => { finish = resolve; });
    const proof = withDeviceSetupWrapping(page.strings, profile, async wrapping => { await asked; return wrapping.strings.getItem(stamp); });
    await tick();
    answers[1]!(null); await second;
    // And a press on this profile now asks nothing, since it has its answer.
    await page.stores.askUnanswered(profile); expect(answers).toHaveLength(2);
    finish();
    await expect(proof).resolves.toBe('v1');
    expect(page.stores.wrapping(profile)).toBe('keychain');
  });

  it('a profile with a vault file, when the shell says no keychain answers: refused by the vault, never by local storage', async () => {
    const e = env(); await created(e); e.setKeychain(false); e.calls.length = 0;
    const page = unanswered(e, () => e.vault.status());
    await page.stores.askUnanswered(profile);
    expect(page.stores.wrapping(profile)).toBe('keychain');
    await expect(withDeviceSetupWrapping(page.strings, profile, async () => 'no')).rejects.toMatchObject({ name: 'KeychainUnavailable' });
    expect(e.calls).toContain('load'); expect(e.local.length).toBe(0);
  });
});

describe('desktop device set-up: a failed commit in a set-up step', () => {
  beforeEach(() => { vi.stubGlobal('IDBKeyRange', IDBKeyRange); });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  // `flush` keeps a failed commit on the store for the life of the page (keystore.ts, `poisoned`), so a step that commits through the store on a saved set-up could fail the same way on every Continue.
  it('a saved set-up\'s strict methods write no slot, so they commit nothing and cannot leave the store failing', async () => {
    const e = env(); await created(e);
    const store = e.keys(); e.calls.length = 0;
    e.hooks.commit = async () => { throw named('KeychainUnavailable'); };
    await store.withExistingDeviceSetupReadKey(async scope => { await scope.get('device'); }, () => undefined);
    await store.withExistingDeviceSetupKey(async scope => { await scope.put('value', new Uint8Array([1])); await scope.delete('value'); }, () => undefined);
    await store.withExistingDeviceSetupInitialMetadataKey(async scope => { await scope.get('device'); }, () => undefined);
    expect(e.calls).not.toContain('commit');
    expect(() => store.isProtected()).not.toThrow();
    // The other two, by their source: nothing the existing-key owner runs on writes a slot or the grace pair.
    for (const file of ['../browser/device-setup-existing-key.ts', '../browser/device-setup-existing-key-io.ts']) expect(readFileSync(new URL(file, import.meta.url), 'utf8')).not.toMatch(/setItem|removeItem|\.save\(|grace\.clear|graceSlot/);
  });

  it('a fresh key\'s failed commit keeps its failure on that store only, and no row or later attempt depends on it: the next scan makes a new id', async () => {
    const e = env(), work = vi.fn(async () => 'no');
    e.hooks.commit = async () => { throw named('KeychainUnavailable'); };
    await expect(e.keys().withFreshDeviceSetupKey(new Uint8Array(32).fill(7), work, () => undefined)).rejects.toThrow();
    expect(work).not.toHaveBeenCalled();
    delete e.hooks.commit;
    const other = '0123456789abcdef0123456789abcdef'.replace('0', '1');
    await expect(e.stores.store({ profileId: other, idb: e.idb, locks: e.locks }).withFreshDeviceSetupKey(new Uint8Array(32).fill(8), async scope => { scope.preserve(); return 'kept'; }, () => undefined)).resolves.toBe('kept');
  });

  it('a hold\'s failed commit ends with that hold: the next hold reads the image as it is', async () => {
    const e = env(); await created(e);
    e.hooks.commit = async () => { throw named('KeychainUnavailable'); };
    await expect(withDeviceSetupWrapping(e.strings, profile, async wrapping => { wrapping.strings.setItem(stamp, 'removing-v1'); })).rejects.toMatchObject({ name: 'KeychainUnavailable' });
    delete e.hooks.commit;
    await expect(withDeviceSetupWrapping(e.strings, profile, async wrapping => wrapping.strings.getItem(stamp))).resolves.toBe('v1');
  });
});

describe('desktop device set-up: the keychain stops answering in the middle of a proof', () => {
  beforeEach(() => { vi.stubGlobal('IDBKeyRange', IDBKeyRange); });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('a fresh key whose first commit is refused: the work never runs, no image exists, and the staged handle keeps the id consumed', async () => {
    const e = env(), store = e.keys();
    e.setKeychain(false);
    const work = vi.fn(async () => 'no');
    // The value keystore's cleanup meets the same refusal, so both are reported together, as for any failed set-up and cleanup.
    const refused = await store.withFreshDeviceSetupKey(new Uint8Array(32).fill(7), work, () => undefined).catch((error: unknown) => error) as AggregateError;
    expect(refused).toBeInstanceOf(AggregateError);
    expect(refused.errors.map((error: Error) => error.name)).toEqual(['KeychainUnavailable', 'KeychainUnavailable']);
    // What the screens do with it: a keychain that did not answer, told as that, never as full storage (the classification is in the core's device-setup-failure).
    expect(keychainDidNotAnswer(refused)).toBe(true);
    expect(work).not.toHaveBeenCalled();
    expect(e.image()).toBeUndefined(); expect(e.commits).toHaveLength(0);
    expect(store.isLocked()).toBe(true);
    // The commit's outcome counts as unknown for this KeyStore: it keeps the failure, and nothing is retried.
    await expect(store.withFreshDeviceSetupKey(new Uint8Array(32), work, () => undefined)).rejects.toMatchObject({ name: 'KeychainUnavailable' });
    e.setKeychain(true);
    await expect(store.unlockGrace()).rejects.toMatchObject({ name: 'KeychainUnavailable' });
    expect(e.commits).toHaveLength(0);
    // A later process finds the handle a stopped set-up staged: a footprint, not a fresh namespace.
    expect((await graceKeys(e.idb)).length).toBeGreaterThan(0);
    await expect((await e.restarted()).keys().withFreshDeviceSetupKey(new Uint8Array(32), work, () => undefined)).rejects.toMatchObject({ name: 'DeviceSetupKeyCollision' });
    expect(work).not.toHaveBeenCalled();
  });

  it('a fresh key that lost the keychain during its work fails at the end, and the image it committed still opens', async () => {
    const e = env(), store = e.keys();
    await expect(store.withFreshDeviceSetupKey(new Uint8Array(32).fill(7), async scope => {
      await scope.put('device', new Uint8Array([4, 5, 6])); scope.preserve(); e.setKeychain(false); return 'kept';
    }, () => undefined)).rejects.toMatchObject({ name: 'KeychainUnavailable' });
    expect(e.image()!.slots).toEqual({ [stamp]: 'v1', [namespace + '.method']: 'grace' });
    e.setKeychain(true);
    const restarted = (await e.restarted()).keys();
    await expect(restarted.withExistingDeviceSetupReadKey(async scope => [...(await scope.get('device'))!], () => undefined)).resolves.toEqual([4, 5, 6]);
  });

  it('a strict scope that wrote nothing fails on its last load, as that error, and the KeyStore works again when the keychain is back', async () => {
    const e = env(); await created(e);
    const store = e.keys();
    await expect(store.withExistingDeviceSetupReadKey(async () => { e.setKeychain(false); return 'read'; }, () => undefined)).rejects.toMatchObject({ name: 'KeychainUnavailable' });
    await expect(store.withExistingDeviceSetupReadKey(async () => 'read', () => undefined)).rejects.toMatchObject({ name: 'KeychainUnavailable' });
    e.setKeychain(true);
    await expect(store.withExistingDeviceSetupReadKey(async () => 'read', () => undefined)).resolves.toBe('read');
  });

  it('a hold that wrote nothing fails on its last load, and the next hold opens', async () => {
    const e = env(); await created(e);
    const revision = e.image()!.revision;
    await expect(withDeviceSetupWrapping(e.strings, profile, async () => { e.setKeychain(false); return 'read'; })).rejects.toMatchObject({ name: 'KeychainUnavailable' });
    e.setKeychain(true);
    await expect(withDeviceSetupWrapping(e.strings, profile, async () => 'read')).resolves.toBe('read');
    expect(e.image()!.revision).toBe(revision);
  });

  it('a hold whose last commit is refused fails, and the port then reads what is committed', async () => {
    const e = env(); await created(e);
    const revision = e.image()!.revision;
    await expect(withDeviceSetupWrapping(e.strings, profile, async wrapping => { wrapping.strings.setItem(stamp, 'removing-v1'); e.setKeychain(false); })).rejects.toMatchObject({ name: 'KeychainUnavailable' });
    e.setKeychain(true);
    expect(e.image()!.revision).toBe(revision);
    expect(e.strings.getItem(stamp)).toBe('v1');
    expect(() => e.strings.setItem(stamp, 'removing-v1')).toThrowError(expect.objectContaining({ name: 'Locked' }));
  });

  it('a removal whose stamp cannot be made durable stops before its receipt: nothing removed, and the image as it was', async () => {
    const e = env(); await created(e);
    const revision = e.image()!.revision, values = await valueKeys(e.idb), handles = await graceKeys(e.idb), told: string[] = [];
    await expect(withNativeDeviceSetupRemovalImageKey({ factory: e.idb, profile, strings: e.strings, locks: e.locks, check() {}, async work(view: DeviceSetupNativeRemovalImageKeyView) {
      const body = bindings(view), encoded = encodeDeviceSetupRemovalReceipt(body, view.check);
      try { await view.sealReceipt(encoded); } finally { encoded.fill(0); }
      view.beginRemoving({ known(status) { told.push(status); } });
      e.setKeychain(false);
      await view.persistReceipt({ known(status) { told.push(status); } });
    } })).rejects.toMatchObject({ name: 'KeychainUnavailable' });
    expect(told).toEqual(['marked-removing']);
    e.setKeychain(true);
    expect(e.image()!.revision).toBe(revision); expect(e.image()!.slots[stamp]).toBe('v1');
    expect(await valueKeys(e.idb)).toEqual(values); expect(await graceKeys(e.idb)).toEqual(handles);
    // The next attempt finds the profile whole, and goes through.
    const order: string[] = [];
    await removal(e, order);
    expect(order).toEqual(['marked-removing', 'receipt-added', 'erased', 'removed']);
    expect(e.image()!.slots).toEqual({ [stamp]: 'removing-v1' });
  });
});

describe('desktop device set-up: every strict method over the vault', () => {
  beforeEach(() => { vi.stubGlobal('IDBKeyRange', IDBKeyRange); });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  /** While a strict scope runs, its KeyStore's own I/O and a second strict scope are Busy. */
  const busy = async (store: ReturnType<ReturnType<typeof env>['keys']>): Promise<void> => {
    await expect(store.get('device')).rejects.toMatchObject({ name: 'Busy' });
    await expect(store.put('device', new Uint8Array([1]))).rejects.toMatchObject({ name: 'Busy' });
    await expect(store.withExistingDeviceSetupReadKey(async () => undefined, () => undefined)).rejects.toMatchObject({ name: 'Busy' });
    await expect(store.withExistingDeviceSetupKey(async () => undefined, () => undefined)).rejects.toMatchObject({ name: 'Busy' });
  };
  /** What a strict method wrote is IndexedDB's: the image stays as it was, and a new process reads it. */
  const reads = async (e: ReturnType<typeof env>, name: string, revision: string): Promise<Uint8Array | null> => {
    expect(e.image()!.revision).toBe(revision);
    const next = await e.restarted();
    let copy: Uint8Array | null = null;
    await next.keys({ idb: e.idb, locks: inProcessLocks() }).withExistingDeviceSetupReadKey(async scope => { const bytes = await scope.get(name); copy = bytes && bytes.slice(); }, () => undefined);
    return copy;
  };

  it('withExistingDeviceSetupKey reads and writes, and answers Busy within', async () => {
    const e = env(); await created(e);
    const store = e.keys(), revision = e.image()!.revision;
    await expect(store.withExistingDeviceSetupKey(async scope => {
      await busy(store);
      expect([...(await scope.get('device'))!]).toEqual([4, 5, 6]);
      await scope.put('device-setup:bootstrap', new Uint8Array([8, 9]));
      return 'written';
    }, () => undefined)).resolves.toBe('written');
    expect([...(await reads(e, 'device-setup:bootstrap', revision))!]).toEqual([8, 9]);
  });

  it('withExistingDeviceSetupRootPrefix writes its exact prefix, and answers Busy within', async () => {
    const e = env(); await created(e);
    const store = e.keys(), bytes = new Uint8Array(32).fill(1), root = { vault: '11'.repeat(16), fp: rootFingerprint(toHex(bytes)), bytes };
    await store.withExistingDeviceSetupKey(scope => scope.put(rootsIndexName(root.vault), utf8('[]')), () => undefined);
    const revision = e.image()!.revision, resources = new OpeningScope(), logical = new OpeningScope(), memory = memoryStore(), deviceReads = new DeviceSetupReads(memory, resources, () => undefined);
    try {
      await store.withExistingDeviceSetupRootPrefix({ reads: deviceReads, scope: logical, check: () => logical.check(), async inspect(scope) {
        await busy(store);
        expect([...(await scope.get('device'))!]).toEqual([4, 5, 6]);
        return [root];
      } });
      expect(await reads(e, rootKeyName(root.vault, root.fp), revision)).toEqual(bytes);
    } finally { logical.cancel(); resources.cancel(); await deviceReads.drain(); memory.close(); }
  });

  it('withExistingDeviceSetupInitialMetadataKey adds the absent key once, and answers Busy within', async () => {
    const e = env(); await created(e);
    const store = e.keys(), revision = e.image()!.revision, bytes = new Uint8Array(32).fill(9), added = vi.fn();
    await store.withExistingDeviceSetupInitialMetadataKey(async scope => {
      await busy(store);
      expect(await scope.get(metaKeyName)).toBeNull();
      await scope.addMetadataKey(bytes, added);
    }, () => undefined);
    expect(added).toHaveBeenCalledTimes(1);
    expect(await reads(e, metaKeyName, revision)).toEqual(bytes);
  });

  it('withExistingDeviceSetupRetirement runs its commit under the hold, and answers Busy within', async () => {
    const e = env(); await created(e);
    const store = e.keys(), revision = e.image()!.revision, commit = vi.fn(async (check: () => void) => { check(); await busy(store); });
    await store.withExistingDeviceSetupRetirement({ check: () => undefined, commit, async inspect(scope) {
      await busy(store);
      expect([...(await scope.get('device'))!]).toEqual([4, 5, 6]);
    } });
    expect(commit).toHaveBeenCalledTimes(1);
    expect([...(await reads(e, 'device', revision))!]).toEqual([4, 5, 6]);
  });

  for (const [name, call] of [
    ['withExistingDeviceSetupKey', (store: ReturnType<ReturnType<typeof env>['keys']>, work: () => Promise<undefined>) => store.withExistingDeviceSetupKey(work, () => undefined)],
    ['withExistingDeviceSetupInitialMetadataKey', (store: ReturnType<ReturnType<typeof env>['keys']>, work: () => Promise<undefined>) => store.withExistingDeviceSetupInitialMetadataKey(work, () => undefined)],
    ['withExistingDeviceSetupRetirement', (store: ReturnType<ReturnType<typeof env>['keys']>, work: () => Promise<undefined>) => store.withExistingDeviceSetupRetirement({ check: () => undefined, inspect: work, commit: async () => undefined })],
  ] as const) it(`${name} fails when the image changed under it`, async () => {
    const e = env(); await created(e);
    await expect(call(e.keys(), async () => { await e.commitAround(e.image()!); return undefined; })).rejects.toMatchObject({ name: 'Busy' });
  });
});

describe('desktop device set-up: a removal stopped by the keychain finishes when asked again (02 §3)', () => {
  beforeEach(() => { vi.stubGlobal('IDBKeyRange', IDBKeyRange); });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('the keychain locks between the erase and the wrapping\'s commit: refused as that, and with the keychain back the retry finishes', async () => {
    const e = env(); await created(e);
    const db = await markedRow(e.idb);
    await stoppedRemoval(e, 'wrapping', () => e.setKeychain(false));
    e.setKeychain(true);
    expect(e.image()!.slots).toEqual({ [stamp]: 'removing-v1', [namespace + '.method']: 'grace' }); expect(e.image()!.grace).not.toBeNull();
    expect(await graceKeys(e.idb)).toEqual([]);
    // Still locked when asked again: refused at the load, nothing changed.
    const asked = await e.restarted(), image = e.image();
    e.setKeychain(false);
    await expect(askRemoval(e.idb, db, { strings: asked.strings, locks: inProcessLocks() })).rejects.toMatchObject({ cause: { name: 'KeychainUnavailable' }, known: { wrapping: null, registry: false } });
    expect(e.image()).toEqual(image); expect(await db.profile(profile)).not.toBeNull();
    e.setKeychain(true);
    const back = await e.restarted();
    await expect(askRemoval(e.idb, db, { strings: back.strings, locks: inProcessLocks() })).resolves.toMatchObject({ keys: true, wrapping: 'removed', registry: true });
    await expectFinished(e.idb, db, e.image()!.slots); expect(e.image()!.grace).toBeNull();
  });

  it('the keychain locks at the retry\'s own commit: the image stays, and a third attempt finishes', async () => {
    const e = env(); await created(e);
    const db = await markedRow(e.idb);
    await stoppedRemoval(e, 'keys');
    const image = e.image(), second = await e.restarted(), loads = e.calls.filter(call => call === 'load').length;
    // The hold has its image; the keychain goes before the commit.
    const locked = (): void => { if (e.calls.filter(call => call === 'load').length > loads) e.setKeychain(false); };
    await expect(askRemoval(e.idb, db, { strings: second.strings, locks: inProcessLocks() }, undefined, locked)).rejects.toMatchObject({ cause: { name: 'KeychainUnavailable' }, known: { wrapping: null, registry: false } });
    e.setKeychain(true);
    expect(e.image()).toEqual(image);
    const third = await e.restarted();
    await expect(askRemoval(e.idb, db, { strings: third.strings, locks: inProcessLocks() })).resolves.toMatchObject({ wrapping: 'removed', registry: true });
    await expectFinished(e.idb, db, e.image()!.slots);
  });

  for (const stop of ['keys', 'wrapping'] as const) it(`a no-keychain profile stopped once the ${stop} had gone finishes over localStorage, with no vault call`, async () => {
    const e = env({ keychain: false, profiles: [] }); await created(e);
    const db = await markedRow(e.idb);
    await stoppedRemoval(e, stop);
    const next = await e.restarted();
    await expect(askRemoval(e.idb, db, { strings: next.strings, locks: inProcessLocks() })).resolves.toMatchObject({ keys: true, wrapping: stop === 'keys' ? 'removed' : 'already-removed', registry: true });
    await expectFinished(e.idb, db, { [stamp]: e.local.getItem(stamp)! });
    expect(e.local.getItem(namespace + '.method')).toBeNull();
    expect(e.calls.filter(call => call !== 'status')).toEqual([]);
  });
});

describe('desktop device set-up: a destroyed profile', () => {
  beforeEach(() => { vi.stubGlobal('IDBKeyRange', IDBKeyRange); });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('stays Destroyed across a restart, and a fresh key over it is refused as that, not as a collision', async () => {
    const e = env(); await created(e);
    await e.keys().destroy();
    expect(e.destroys).toHaveLength(1);
    const restarted = await e.restarted(), work = vi.fn(async () => 'no');
    // Its tombstone keeps it a vault profile; the stamp is not in localStorage.
    expect(restarted.stores.wrapping(profile)).toBe('keychain');
    const commits = e.commits.length;
    await expect(restarted.keys().withFreshDeviceSetupKey(new Uint8Array(32), work, () => undefined)).rejects.toMatchObject({ name: 'Destroyed' });
    await expect(restarted.keys().withExistingDeviceSetupReadKey(work, () => undefined)).rejects.toMatchObject({ name: 'Destroyed' });
    await expect(withDeviceSetupWrapping(restarted.strings, profile, work)).rejects.toMatchObject({ name: 'Destroyed' });
    await expect(restarted.keys().unlockGrace()).rejects.toMatchObject({ name: 'Destroyed' });
    expect(work).not.toHaveBeenCalled(); expect(e.commits).toHaveLength(commits);
  });

  it('with no keychain answering a tombstone still refuses, as a keychain that did not answer, and writes nothing', async () => {
    const e = env(); await created(e); await e.keys().destroy();
    const restarted = await e.restarted(), work = vi.fn(async () => 'no');
    e.setKeychain(false);
    await expect(restarted.keys().withFreshDeviceSetupKey(new Uint8Array(32), work, () => undefined)).rejects.toMatchObject({ name: 'KeychainUnavailable' });
    expect(work).not.toHaveBeenCalled();
  });

  it('a destroy repeated after a crash finishes what is left, then says Destroyed', async () => {
    const e = env(); await created(e);
    expect((await valueKeys(e.idb)).length).toBeGreaterThan(0); expect((await graceKeys(e.idb)).length).toBeGreaterThan(0);
    // The shell's tombstone landed; the process died before the values and the handle went.
    e.images.delete(profile); e.tombstones.add(profile);
    const restarted = await e.restarted(), store = restarted.keys(), asked = e.destroys.length;
    await expect(store.destroy()).rejects.toMatchObject({ name: 'Destroyed' });
    expect(await valueKeys(e.idb)).toEqual([]); expect(await graceKeys(e.idb)).toEqual([]);
    expect(e.destroys).toHaveLength(asked);
    await expect(store.unlockGrace()).rejects.toMatchObject({ name: 'Destroyed' });
  });

  it('a shell that refuses to destroy an unopenable image changes nothing, stamp and values included', async () => {
    const e = env(); await created(e);
    const store = e.keys(), values = await valueKeys(e.idb);
    e.failLoads('KeyLost');
    await expect(store.keyState()).rejects.toMatchObject({ name: 'KeyLost' });
    e.hooks.destroy = async () => { e.failLoads(null); throw named('Busy'); };
    await expect(store.destroy()).rejects.toMatchObject({ name: 'Busy' });
    e.hooks.destroy = undefined;
    expect(await valueKeys(e.idb)).toEqual(values); expect(e.image()!.slots[stamp]).toBe('v1');
    // The value keystore made over empty slots did not outlive the call: this one reads the stamp from the real image.
    await expect(store.withExistingDeviceSetupReadKey(async scope => [...(await scope.get('device'))!], () => undefined)).resolves.toEqual([4, 5, 6]);
  });
});

describe('desktop device set-up: lock order', () => {
  beforeEach(() => { vi.stubGlobal('IDBKeyRange', IDBKeyRange); });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  const vaultLock = `fathom-desktop-vault-${profile}`;
  const orderHolds = (e: ReturnType<typeof env>, from: number): void => {
    const entries = e.entered.slice(from), inner = entries.filter(entry => entry.name.startsWith('fathom-keystore'));
    expect(inner.length).toBeGreaterThan(0);
    // The keystore's locks only inside the vault lock, and the vault lock never inside them.
    for (const entry of inner) expect(entry.under[0]).toBe(vaultLock);
    for (const entry of entries.filter(item => item.name === vaultLock)) expect(entry.under.filter(name => name.startsWith('fathom-keystore'))).toEqual([]);
  };

  it('the vault lock is outermost for a fresh key, a strict scope and an ordinary call', async () => {
    const e = env();
    await created(e);
    orderHolds(e, 0);
    const scope = e.entered.length;
    await e.keys().withExistingDeviceSetupReadKey(async () => undefined, () => undefined);
    orderHolds(e, scope);
    const plain = e.entered.length, store = e.keys();
    expect(await store.unlockGrace()).toBe(true); await store.put('other', new Uint8Array([1])); store.lock();
    orderHolds(e, plain);
  });

  it('a proof through the port holds the vault lock for its whole run', async () => {
    const e = env(); await created(e);
    const from = e.entered.length;
    let during: string[] = [];
    await withNativeDeviceSetupSourceKey({ factory: e.idb, strings: e.strings, locks: e.locks, profile, check() {}, async work() {
      during = e.entered.slice(from).map(entry => entry.name);
    } });
    expect(during[0]).toBe(vaultLock);
    orderHolds(e, from);
  });

  it('an ordinary call on another path waits behind a hold, not Busy and not in a deadlock, and sees what the hold committed', async () => {
    const e = env(); await created(e);
    const store = e.keys(); expect(await store.unlockGrace()).toBe(true);
    let settled = false, waiting!: Promise<Uint8Array | null>;
    await withDeviceSetupWrapping(e.strings, profile, async () => {
      waiting = store.get('device').finally(() => { settled = true; });
      await tick();
      expect(settled).toBe(false);
    });
    expect(await waiting).toEqual(new Uint8Array([4, 5, 6])); store.lock();
  });

  it('a hold and a strict scope exclude each other', async () => {
    const e = env(); await created(e);
    const store = e.keys(), order: string[] = [];
    const scope = store.withExistingDeviceSetupReadKey(async () => {
      order.push('scope in');
      await tick();
      order.push('scope out');
    }, () => undefined);
    await tick();
    const hold = withDeviceSetupWrapping(e.strings, profile, async () => { order.push('hold'); });
    await Promise.all([scope, hold]);
    expect(order).toEqual(['scope in', 'scope out', 'hold']);
  });

  it('a commit from outside during a strict scope that wrote is refused by the compare-and-set', async () => {
    const e = env(), store = e.keys();
    await expect(store.withFreshDeviceSetupKey(new Uint8Array(32).fill(7), async scope => {
      await e.commitAround(e.image()!);
      await scope.put('device', new Uint8Array([1])); scope.preserve(); return 'kept';
    }, () => undefined)).rejects.toMatchObject({ name: 'Busy' });
  });
});
