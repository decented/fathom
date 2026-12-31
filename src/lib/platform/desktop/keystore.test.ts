import { IDBFactory, IDBKeyRange, IDBObjectStore } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import { inProcessLocks, type Locks } from '../../core/ports';
import { profileKeyStore } from '../browser/keystore';
import { idbGraceSlots, memoryGraceSlots, GRACE_STORE, VALUES_STORE } from '../browser/keystore-storage';
import { desktopKeyStores, desktopProfileKeyStore, hasBrowserWrapping } from './keystore';
import { desktopVault, desktopVaultImage, startStatus, STATUS_WAIT_MS, type DesktopVault, type DesktopVaultImage } from './vault';

function gate() {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  return { held, release };
}
/** A fake of the shell's vault with the native rules: compare-and-set, tombstones, and a keychain that can stop answering. */
function env() {
  const idb = new IDBFactory(), base = inProcessLocks(), images = new Map<string, DesktopVaultImage>(), destroyed = new Set<string>();
  /** Profiles whose image will not open: `KeyLost` (the keychain item was deleted) or `Corrupt`. */
  const unopenable = new Map<string, 'KeyLost' | 'Corrupt'>();
  let serial = 0, keychain = true;
  const hooks: { load?: () => Promise<void>; commit?: (image: DesktopVaultImage) => Promise<void>; afterIo?: () => void } = {};
  // Runs just after the value keystore's own I/O ends, before the native wrapper settles: where a lock can land with the write already committed.
  const locks: Locks = { ...base, async withLock<T>(name: string, fn: () => Promise<T>): Promise<T> { const out = await base.withLock(name, fn); if (name.startsWith('fathom-keystore-io-')) hooks.afterIo?.(); return out; } };
  const commits: DesktopVaultImage[] = [];
  const unavailable = () => Object.assign(new Error('no keychain'), { name: 'KeychainUnavailable' });
  const vault: DesktopVault = {
    async status() { return { keychain, profiles: [...new Set([...images.keys(), ...destroyed])] }; },
    async load({ profile }) {
      await hooks.load?.();
      if (destroyed.has(profile)) throw Object.assign(new Error('destroyed'), { name: 'Destroyed' });
      if (images.has(profile) && !keychain) throw unavailable();
      const broken = unopenable.get(profile);
      if (broken) throw Object.assign(new Error('unopenable'), { name: broken });
      return structuredClone(images.get(profile) ?? { revision: '0', slots: {}, grace: null });
    },
    async commit({ profile, revision, slots, grace }) {
      if (!keychain) throw unavailable();
      if (unopenable.has(profile)) throw Object.assign(new Error('unopenable'), { name: unopenable.get(profile) });
      const current = images.get(profile)?.revision ?? '0';
      if (current !== revision) throw Object.assign(new Error('stale'), { name: 'Busy' });
      const image = structuredClone({ revision: (++serial).toString(16).padStart(32, '0'), slots, grace });
      await hooks.commit?.(image);
      images.set(profile, image); commits.push(image);
      return { revision: image.revision };
    },
    async destroy({ profile, revision }) {
      if (!keychain) throw unavailable();
      // As the shell: null destroys only an image that is still unopenable; a revision must be the header's.
      if (revision === null ? !unopenable.has(profile) : (images.get(profile)?.revision ?? '0') !== revision) throw Object.assign(new Error('stale'), { name: 'Busy' });
      destroys.push({ profile, revision });
      images.delete(profile); unopenable.delete(profile); destroyed.add(profile);
    },
  };
  const destroys: { profile: string; revision: string | null }[] = [];
  const open = (profileId = 'parent') => desktopProfileKeyStore({ profileId, idb, locks, vault });
  return { idb, locks, vault, hooks, images, commits, destroyed, destroys, unopenable, open, setKeychain(on: boolean) { keychain = on; } };
}

describe('desktop profile wrapping over the shell vault and the real value keystore', () => {
  it('holds the signing session key beside the device key, through a lock, with nothing new in the shell vault (spec 01 §2)', async () => {
    const e = env(), first = e.open();
    expect(await first.unlockGrace()).toBe(true);
    await first.put('device', new Uint8Array([1])); await first.put('session', new Uint8Array([2])); first.lock();
    const reopened = e.open();
    expect(await reopened.unlockGrace()).toBe(true);
    expect(await reopened.get('session')).toEqual(new Uint8Array([2])); expect(await reopened.get('device')).toEqual(new Uint8Array([1])); reopened.lock();
  });

  it('reopens values through vault-wrapped grace without storing its ciphertext beside the IDB handle', async () => {
    const e = env(), first = e.open();
    expect(first.isProtected()).toBe(true);
    expect(await first.unlockGrace()).toBe(true);
    await first.put('device', new Uint8Array([9, 8, 7])); first.lock();
    const image = e.images.get('parent')!;
    expect(image.grace?.wrapped.length).toBe(124);
    const row = await idbGraceSlots(e.idb).slot(`desktop-v1/fathom-parent/${image.grace!.id}`).get();
    expect(row?.wrapped).toBe('fathom-desktop-handle-v1');
    expect(row?.handle.extractable).toBe(false);
    const reopened = e.open(); expect(await reopened.keyState()).toBe('grace');
    expect(await reopened.unlockGrace()).toBe(true);
    expect(await reopened.get('device')).toEqual(new Uint8Array([9, 8, 7]));
    reopened.lock();
  });

  it('sets a PIN, locks, and unlocks with it after a restart; the old grace handle goes only after the commit', async () => {
    const e = env(), key = e.open(); await key.unlockGrace(); await key.put('device', new Uint8Array([5]));
    const previous = e.images.get('parent')!.grace!;
    e.hooks.commit = async image => {
      expect(image.slots['fathom-parent.method']).toBe('pin'); expect(image.grace).toBeNull();
      expect(await idbGraceSlots(e.idb).slot(`desktop-v1/fathom-parent/${previous.id}`).get()).not.toBeNull();
    };
    await key.setPin('123456', 'pin'); e.hooks.commit = undefined;
    expect(await idbGraceSlots(e.idb).slot(`desktop-v1/fathom-parent/${previous.id}`).get()).toBeNull();
    key.lock(); const reopened = e.open();
    expect(await reopened.unlockGrace()).toBe(false);
    expect(await reopened.unlockPin('654321')).toBe(false);
    expect(await reopened.unlockPin('123456')).toBe(true);
    // Putting a row right tries the PIN again on the open store (15 §4).
    expect(await reopened.unlockPin('123456')).toBe(true);
    expect(reopened.isLocked()).toBe(false);
    expect(await reopened.get('device')).toEqual(new Uint8Array([5])); reopened.lock();
  });

  it('keeps the first native commit failure and refuses retries', async () => {
    const e = env(), key = e.open(); await key.unlockGrace();
    const failure = Object.assign(new Error('uncertain'), { name: 'StorageUncertain' });
    e.hooks.commit = async () => { throw failure; };
    await expect(key.setPin('123456', 'pin')).rejects.toBe(failure);
    expect(key.isLocked()).toBe(true);
    const count = e.commits.length;
    await expect(key.unlockGrace()).rejects.toBe(failure);
    expect(e.commits.length).toBe(count);
  });

  it('fences a queued unlock after a synchronous lock while the vault read is held', async () => {
    const e = env(), key = e.open(), entered = gate(), finish = gate();
    e.hooks.load = async () => { entered.release(); await finish.held; };
    const pending = key.unlockGrace(); await entered.held; key.lock(); finish.release();
    await expect(pending).rejects.toMatchObject({ name: 'Locked' });
    expect(key.isLocked()).toBe(true); expect(e.commits).toHaveLength(0);
  });

  it('refuses ordinary locked I/O before any vault read', async () => {
    const e = env(), key = e.open(); let loads = 0;
    e.hooks.load = async () => { loads++; };
    await expect(key.get('device')).rejects.toMatchObject({ name: 'Locked' });
    await expect(key.put('device', new Uint8Array([1]))).rejects.toMatchObject({ name: 'Locked' });
    expect(loads).toBe(0);
  });

  it('isolates profiles and consumes a destroyed profile for good', async () => {
    const e = env(), parent = e.open(), child = e.open('child');
    await parent.unlockGrace(); await child.unlockGrace();
    await parent.put('device', new Uint8Array([1])); await child.put('device', new Uint8Array([2]));
    await parent.destroy(); expect(parent.isLocked()).toBe(true);
    await expect(e.open().unlockGrace()).rejects.toMatchObject({ name: 'Destroyed' });
    expect(await child.get('device')).toEqual(new Uint8Array([2])); child.lock();
  });

  it('a profile whose keychain item was deleted, or whose image is corrupt, is destroyed as unopenable; a keychain that does not answer refuses', async () => {
    for (const broken of ['KeyLost', 'Corrupt'] as const) {
      const e = env(), first = e.open(); await first.unlockGrace(); await first.put('device', new Uint8Array([4])); first.lock();
      e.unopenable.set('parent', broken);
      const committed = e.commits.length, lost = e.open();
      // Bad bytes read as a lost key to all but a destroy: the screens offer the re-key for that (15 §4).
      await expect(lost.unlockGrace()).rejects.toMatchObject({ name: 'KeyLost' });
      e.setKeychain(false);
      await expect(lost.destroy()).rejects.toMatchObject({ name: 'KeychainUnavailable' });
      e.setKeychain(true);
      const again = e.open();
      await again.destroy();
      expect(e.destroys).toEqual([{ profile: 'parent', revision: null }]);
      expect(e.destroyed.has('parent')).toBe(true);
      // Nothing was committed over the unopenable image, and the values went with it.
      expect(e.commits).toHaveLength(committed);
      await expect(again.unlockGrace()).rejects.toMatchObject({ name: 'Destroyed' });
      await expect(e.open().keyState()).rejects.toMatchObject({ name: 'Destroyed' });
    }
    // An ordinary destroy still names a revision (the one its own last commit made).
    const e = env(), ks = e.open(); await ks.unlockGrace(); ks.lock();
    await e.open().destroy();
    expect(e.destroys).toEqual([{ profile: 'parent', revision: e.commits.at(-1)!.revision }]);
  });

  it('a keychain that stops answering refuses the profile with KeychainUnavailable, never as lost', async () => {
    const e = env(), key = e.open(); await key.unlockGrace(); await key.put('device', new Uint8Array([3])); key.lock();
    e.setKeychain(false);
    await expect(e.open().keyState()).rejects.toMatchObject({ name: 'KeychainUnavailable' });
    await expect(e.open().unlockGrace()).rejects.toMatchObject({ name: 'KeychainUnavailable' });
    e.setKeychain(true);
    const back = e.open(); expect(await back.unlockGrace()).toBe(true); expect(await back.get('device')).toEqual(new Uint8Array([3])); back.lock();
  });

  it('has no biometrics', async () => {
    const e = env(), key = e.open();
    expect(await key.biometricAvailable()).toBe(false); expect(key.biometricEnabled()).toBe(false);
    expect(await key.enableBiometric('123456')).toEqual({ ok: false, reason: 'unavailable' });
  });

  it('opens an image that holds the device set-up stamp: a pending profile, its stamp read once when the value keystore is made', async () => {
    const e = env(), first = e.open(); await first.unlockGrace(); await first.put('device', new Uint8Array([6])); first.lock();
    const image = e.images.get('parent')!;
    e.images.set('parent', { ...image, slots: { ...image.slots, 'fathom-parent.deviceSetupIncarnation': 'v1' } });
    // A store made before the first load reads the stamp after that load, not as a null it would later see change.
    const reopened = e.open();
    expect(reopened.isLocked()).toBe(true); expect(reopened.isProtected()).toBe(true);
    expect(await reopened.keyState()).toBe('grace');
    expect(await reopened.unlockGrace()).toBe(true);
    expect(await reopened.get('device')).toEqual(new Uint8Array([6]));
    // The stamp is kept through a commit. A slot the shell's allow-list does not hold stays refused by the page's too.
    await reopened.setPin('123456', 'pin'); reopened.lock();
    expect(e.images.get('parent')!.slots['fathom-parent.deviceSetupIncarnation']).toBe('v1');
    expect(() => desktopVaultImage('fathom-parent', { revision: '0', slots: { 'fathom-parent.other': 'x' }, grace: null })).toThrow('Invalid native wrapping slot');
  });

  it('a destroy leaves no grace handle of the namespace behind, the one a crash staged and an unopenable image\'s included', async () => {
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    try {
      for (const broken of [false, true]) {
        const e = env(), key = e.open(); await key.createWithKey(new Uint8Array(32).fill(3));
        const slots = idbGraceSlots(e.idb), stale = `desktop-v1/fathom-parent/${'c'.repeat(32)}`, other = `desktop-v1/fathom-other/${'d'.repeat(32)}`;
        const handle = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt']);
        await slots.slot(stale).save({ handle, wrapped: 'x' }); await slots.slot(other).save({ handle, wrapped: 'x' });
        const named = e.images.get('parent')!.grace!.id;
        if (broken) e.unopenable.set('parent', 'KeyLost');
        await key.destroy();
        expect(await slots.slot(stale).get()).toBeNull();
        expect(await slots.slot(`desktop-v1/fathom-parent/${named}`).get()).toBeNull();
        expect(await slots.slot(other).get()).not.toBeNull();
      }
    } finally { vi.unstubAllGlobals(); }
  });

  it('a destroy of an unopenable image asks the shell first: a refusal changes nothing, and the next call reads the real image', async () => {
    const e = env(), first = e.open(); await first.unlockGrace(); await first.put('device', new Uint8Array([4])); first.lock();
    const store = e.open(); e.unopenable.set('parent', 'KeyLost');
    await expect(store.keyState()).rejects.toMatchObject({ name: 'KeyLost' });
    // The key came back between the load and the destroy: the shell refuses, since the image opens.
    e.hooks.load = async () => { e.hooks.load = undefined; };
    const destroying = e.vault.destroy;
    e.vault.destroy = async args => { e.unopenable.delete('parent'); return destroying(args); };
    await expect(store.destroy()).rejects.toMatchObject({ name: 'Busy' });
    expect(e.destroyed.has('parent')).toBe(false);
    expect(await store.unlockGrace()).toBe(true);
    expect(await store.get('device')).toEqual(new Uint8Array([4])); store.lock();
  });

  it('refuses malformed or foreign images', () => {
    expect(() => desktopVaultImage('fathom-parent', { revision: '0', slots: { 'fathom-other.method': 'grace' }, grace: null })).toThrow('Invalid native wrapping slot');
    expect(() => desktopVaultImage('fathom-parent', { revision: 'bad', slots: {}, grace: null })).toThrow('Invalid native wrapping image');
    expect(() => desktopVaultImage('fathom-parent', { revision: '0', slots: {}, grace: { id: 'x', wrapped: 'y' } })).toThrow('Invalid native grace reference');
  });
});

describe('which keystore a desktop profile uses', () => {
  function choices(args: { keychain: boolean | null; vault?: string[]; browser?: string[] }) {
    const e = env(), strings = new Map<string, string>();
    for (const id of args.browser ?? []) strings.set(`fathom-${id}.method`, 'grace');
    const status = args.keychain === null ? null : { keychain: args.keychain, profiles: args.vault ?? [] };
    const browserStores: string[] = [];
    const stores = desktopKeyStores({
      status, strings: { getItem: name => strings.get(name) ?? null }, vault: e.vault,
      browser: profileId => { browserStores.push(profileId); return profileKeyStore({ idb: e.idb, profileId, locks: e.locks, strings: { getItem: n => strings.get(n) ?? null, setItem: (n, v) => { strings.set(n, v); }, removeItem: n => { strings.delete(n); } }, grace: memoryGraceSlots(), rp: { rpId: 'localhost', rpName: 'Fathom' } }); },
    });
    const open = (profileId: string) => stores.store({ profileId, idb: e.idb, locks: e.locks });
    return { e, stores, open, browserStores };
  }

  it('a new profile takes the keychain when one answered at start, else the browser keystore', async () => {
    const on = choices({ keychain: true });
    expect(on.stores.wrapping('parent')).toBe('keychain');
    const key = on.open('parent'); expect(await key.unlockGrace()).toBe(true); key.lock();
    expect(on.e.images.has('parent')).toBe(true); expect(on.browserStores).toEqual([]);
    const off = choices({ keychain: false });
    expect(off.stores.wrapping('parent')).toBe('browser');
    const fallback = off.open('parent'); expect(await fallback.unlockGrace()).toBe(true); fallback.lock();
    expect(off.e.images.has('parent')).toBe(false); expect(off.browserStores).toEqual(['parent']);
  });

  it('a profile stays with the keystore it was made with', () => {
    expect(choices({ keychain: false, vault: ['parent'] }).stores.wrapping('parent')).toBe('keychain');
    expect(choices({ keychain: true, browser: ['parent'] }).stores.wrapping('parent')).toBe('browser');
  });

  it('a keychain profile with no keychain now is refused clearly, and nothing is written to the browser keystore', async () => {
    const c = choices({ keychain: false, vault: ['parent'] });
    c.e.setKeychain(false);
    c.e.images.set('parent', { revision: '1'.repeat(32), slots: { 'fathom-parent.method': 'grace' }, grace: null });
    await expect(c.open('parent').unlockGrace()).rejects.toMatchObject({ name: 'KeychainUnavailable' });
    expect(c.browserStores).toEqual([]);
  });

  it('both at once, or no answer from the shell, refuses every call', async () => {
    const mixed = choices({ keychain: true, vault: ['parent'], browser: ['parent'] });
    expect(mixed.stores.wrapping('parent')).toBeNull();
    const refused = mixed.open('parent');
    expect(refused.isLocked()).toBe(true);
    await expect(refused.unlockGrace()).rejects.toMatchObject({ name: 'KeychainMismatch' });
    await expect(refused.unlockPin('123456')).rejects.toMatchObject({ name: 'KeychainMismatch' });
    await expect(refused.keyState()).rejects.toMatchObject({ name: 'KeychainMismatch' });
    const unknown = choices({ keychain: null });
    await expect(unknown.open('parent').unlockGrace()).rejects.toMatchObject({ name: 'KeychainUnavailable' });
    expect(unknown.stores.wrapping('parent')).toBeNull();
    // The strict device set-up methods refuse the same way, before any work.
    const work = vi.fn(async () => undefined);
    for (const [store, name] of [[refused, 'KeychainMismatch'], [unknown.open('parent'), 'KeychainUnavailable']] as const) {
      await expect(store.withFreshDeviceSetupKey(new Uint8Array(32), work, () => undefined)).rejects.toMatchObject({ name });
      await expect(store.withExistingDeviceSetupKey(work, () => undefined)).rejects.toMatchObject({ name });
      await expect(store.withExistingDeviceSetupReadKey(work, () => undefined)).rejects.toMatchObject({ name });
      await expect(store.withExistingDeviceSetupRootPrefix({} as never)).rejects.toMatchObject({ name });
      await expect(store.withExistingDeviceSetupInitialMetadataKey(work as never, () => undefined)).rejects.toMatchObject({ name });
      await expect(store.withExistingDeviceSetupRetirement({} as never)).rejects.toMatchObject({ name });
    }
    expect(work).not.toHaveBeenCalled(); expect(mixed.e.commits).toHaveLength(0);
  });

  it('a status that timed out refuses the profile; Try again asks again, and the profile opens once the shell answers', async () => {
    const e = env(), strings = new Map<string, string>();
    let shellUp = false, asks = 0;
    const vault: DesktopVault = { ...e.vault, status: () => { asks++; return shellUp ? e.vault.status() : new Promise(() => {}); } };
    // The wait runs on fake timers; the stores (IndexedDB, locks) on real ones.
    const waited = async <T,>(wait: Promise<T>, ms = STATUS_WAIT_MS): Promise<T> => { await vi.advanceTimersByTimeAsync(ms); return wait; };
    vi.useFakeTimers();
    const first = await waited(startStatus(vault));
    expect(first).toBeNull();
    const stores = desktopKeyStores({ status: first, ask: () => startStatus(vault), strings: { getItem: n => strings.get(n) ?? null }, vault,
      browser: () => { throw new Error('the browser keystore must not be used'); } });
    vi.useRealTimers();
    await expect(stores.store({ profileId: 'parent', idb: e.idb, locks: e.locks }).unlockGrace()).rejects.toMatchObject({ name: 'KeychainUnavailable' });
    // Try again with the shell still silent: the same 5-second wait, then the profile is refused again.
    vi.useFakeTimers();
    try {
      const again = stores.refresh('parent');
      let settled = false; void again.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(STATUS_WAIT_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await again;
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
    await expect(stores.store({ profileId: 'parent', idb: e.idb, locks: e.locks }).unlockGrace()).rejects.toMatchObject({ name: 'KeychainUnavailable' });
    // The shell answers: Try again asks again, and the profile opens through the keychain.
    shellUp = true;
    await stores.refresh('parent');
    expect(asks).toBe(3);
    expect(stores.wrapping('parent')).toBe('keychain');
    const key = stores.store({ profileId: 'parent', idb: e.idb, locks: e.locks });
    expect(await key.unlockGrace()).toBe(true); key.lock();
    expect(e.images.has('parent')).toBe(true);
  });

  it('the choice is made once per profile', async () => {
    const c = choices({ keychain: false });
    expect(c.stores.wrapping('parent')).toBe('browser');
    const key = c.open('parent'); await key.unlockGrace(); key.lock();
    expect(c.stores.wrapping('parent')).toBe('browser');
  });

  it('reads browser wrapping from any keystore-kit slot', () => {
    const strings = new Map([['fathom-a.pin.encryptedKey', '{}'], ['fathom-b.unrelated', 'x'], ['fathom-c.deviceSetupIncarnation', 'v1']]);
    const get = { getItem: (n: string) => strings.get(n) ?? null };
    expect(hasBrowserWrapping(get, 'a')).toBe(true);
    expect(hasBrowserWrapping(get, 'b')).toBe(false);
    expect(hasBrowserWrapping(get, 'c')).toBe(true);
  });
});

describe('the start-up status', () => {
  it('waits for the shell at most a few seconds, then starts without it (null); an error is null too', async () => {
    vi.useFakeTimers();
    try {
      const answer = { keychain: true, profiles: ['parent'] };
      expect(await startStatus({ status: async () => answer })).toEqual(answer);
      let settled = false;
      const stuck = startStatus({ status: () => new Promise(() => {}) }).then(s => { settled = true; return s; });
      await vi.advanceTimersByTimeAsync(STATUS_WAIT_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await stuck).toBeNull();
      expect(STATUS_WAIT_MS).toBe(5000);
      expect(await startStatus({ status: async () => { throw Object.assign(new Error('io'), { name: 'StorageUncertain' }); } })).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
});

describe('the shell bridge', () => {
  it('passes the commands their arguments and names the shell errors', async () => {
    const calls: [string, unknown][] = [];
    let answer: unknown = { revision: 'a'.repeat(32) }, fail: unknown = null;
    const vault = desktopVault(async (command, args) => { calls.push([command, args]); if (fail !== null) throw fail; return answer; });
    await vault.commit({ profile: 'parent', revision: '0', slots: { 'fathom-parent.method': 'grace' }, grace: null });
    expect(calls.at(-1)).toEqual(['vault_commit', { profile: 'parent', expectedRevision: '0', image: { slots: { 'fathom-parent.method': 'grace' }, grace: null } }]);
    answer = undefined; await vault.destroy({ profile: 'parent', revision: 'b'.repeat(32) });
    expect(calls.at(-1)).toEqual(['vault_destroy', { profile: 'parent', expectedRevision: 'b'.repeat(32) }]);
    await vault.destroy({ profile: 'parent', revision: null });
    expect(calls.at(-1)).toEqual(['vault_destroy', { profile: 'parent', expectedRevision: null }]);
    answer = { keychain: true, profiles: ['parent'] };
    expect(await vault.status()).toEqual({ keychain: true, profiles: ['parent'] });
    answer = { keychain: 'yes', profiles: [] };
    await expect(vault.status()).rejects.toMatchObject({ name: 'InvalidInput' });
    for (const [wire, name] of [['unavailable', 'KeychainUnavailable'], ['conflict', 'Busy'], ['corrupt', 'Corrupt'], ['io', 'StorageUncertain'], ['destroyed', 'Destroyed'], ['key_lost', 'KeyLost'], ['invalid', 'InvalidInput'], ['vault_load not allowed', 'NativeFailure'], [new Error('x'), 'NativeFailure']] as const) {
      fail = wire;
      await expect(vault.load({ profile: 'parent' })).rejects.toMatchObject({ name });
    }
  });
});

describe('Desktop: what a lock during a write leaves', () => {
  const readBack = async (e: ReturnType<typeof env>, name = 'device') => {
    e.hooks.afterIo = undefined; e.hooks.load = undefined; e.hooks.commit = undefined;
    const again = e.open(); expect(await again.unlockGrace()).toBe(true);
    const value = await again.get(name); again.lock();
    return value;
  };
  const unlocked = async () => {
    const e = env(), key = e.open(); await key.unlockGrace(); await key.put('device', new Uint8Array([1]));
    return { e, key };
  };
  const spied = (method: 'put' | 'delete', after: (store: IDBObjectStore) => void) => {
    const real = IDBObjectStore.prototype[method] as (...args: unknown[]) => unknown;
    return vi.spyOn(IDBObjectStore.prototype, method).mockImplementation(function (this: IDBObjectStore, ...args: unknown[]) {
      const request = real.apply(this, args);
      if (this.name === VALUES_STORE) after(this);
      return request as never;
    } as never);
  };

  it('a put the lock overtakes after it committed resolves, and the value is there', async () => {
    const { e, key } = await unlocked();
    e.hooks.afterIo = () => key.lock();
    await expect(key.put('device', new Uint8Array([2]))).resolves.toBeUndefined();
    expect(key.isLocked()).toBe(true);
    expect(await readBack(e)).toEqual(new Uint8Array([2]));
  });

  it('a delete the lock overtakes after it committed resolves, and the value is gone', async () => {
    const { e, key } = await unlocked();
    e.hooks.afterIo = () => key.lock();
    await expect(key.delete('device')).resolves.toBeUndefined();
    expect(key.isLocked()).toBe(true);
    expect(await readBack(e)).toBeNull();
  });

  it('a lock while the write is in its transaction: it lands, and says so', async () => {
    const { e, key } = await unlocked();
    const spy = spied('put', () => key.lock());
    try { await expect(key.put('device', new Uint8Array([2]))).resolves.toBeUndefined(); } finally { spy.mockRestore(); }
    expect(await readBack(e)).toEqual(new Uint8Array([2]));
  });

  it('a lock before the store is read stops the write: Locked means nothing stored', async () => {
    const { e, key } = await unlocked();
    const entered = gate(), finish = gate();
    e.hooks.load = async () => { entered.release(); await finish.held; };
    const put = key.put('device', new Uint8Array([2])), held = expect(put).rejects.toMatchObject({ name: 'Locked' });
    await entered.held; key.lock(); finish.release();
    await held;
    expect(await readBack(e)).toEqual(new Uint8Array([1]));
  });

  it('a lock while the value is sealed stops the write before its transaction: Locked means nothing stored', async () => {
    const { e, key } = await unlocked();
    const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
    const spy = vi.spyOn(crypto.subtle, 'encrypt').mockImplementation(async (...args: Parameters<SubtleCrypto['encrypt']>) => { const sealed = await encrypt(...args); key.lock(); return sealed; });
    try { await expect(key.put('device', new Uint8Array([2]))).rejects.toMatchObject({ name: 'Locked' }); } finally { spy.mockRestore(); }
    expect(await readBack(e)).toEqual(new Uint8Array([1]));
  });

  it('a write that really fails is not told as stored, lock or no lock, and is not Locked', async () => {
    const { e, key } = await unlocked();
    const spy = spied('put', store => { key.lock(); store.transaction.abort(); });
    let error: unknown;
    try { await key.put('device', new Uint8Array([2])); } catch (e2) { error = e2; } finally { spy.mockRestore(); }
    expect(error).toBeDefined();
    expect((error as Error).name).not.toBe('Locked');
    expect(await readBack(e)).toEqual(new Uint8Array([1]));
  });

  it('a read the lock overtakes hands nothing out', async () => {
    const { e, key } = await unlocked();
    e.hooks.afterIo = () => key.lock();
    await expect(key.get('device')).rejects.toMatchObject({ name: 'Locked' });
  });

  it('a read the lock overtakes leaves no plaintext behind: the bytes it had opened are zeroed', async () => {
    const { e, key } = await unlocked();
    const opened: ArrayBuffer[] = [], decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
    const spy = vi.spyOn(crypto.subtle, 'decrypt').mockImplementation(async (...args: Parameters<SubtleCrypto['decrypt']>) => { const plain = await decrypt(...args); opened.push(plain); return plain; });
    e.hooks.afterIo = () => key.lock();
    try { await expect(key.get('device')).rejects.toMatchObject({ name: 'Locked' }); } finally { spy.mockRestore(); }
    // The value keystore opened [1]; whichever copy it handed the wrapper must not still read it.
    expect(opened.length).toBeGreaterThan(0);
    expect(opened.every(plain => new Uint8Array(plain).every(b => b === 0))).toBe(true);
  });

  it('an unlock the lock overtakes during its commit is never told as unlocked', async () => {
    const e = env(), key = e.open();
    e.hooks.commit = async () => { key.lock(); };
    await expect(key.unlockGrace()).rejects.toMatchObject({ name: 'Locked' });
    expect(key.isLocked()).toBe(true);
  });

  it('a PIN whose old grace handle could not be removed after the commit is told as set: the handle names nothing the image holds', async () => {
    const { e, key } = await unlocked();
    const real = IDBObjectStore.prototype.delete as (...args: unknown[]) => unknown;
    const spy = vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (this: IDBObjectStore, ...args: unknown[]) {
      const request = real.apply(this, args);
      if (this.name === GRACE_STORE) this.transaction.abort();
      return request as never;
    } as never);
    try { await expect(key.setPin('123456', 'pin')).resolves.toBeUndefined(); } finally { spy.mockRestore(); }
    e.hooks.commit = undefined;
    const again = e.open();
    expect(await again.unlockGrace()).toBe(false);
    expect(await again.unlockPin('123456')).toBe(true);
    again.lock();
  });

  it('turning the PIN off, with the old grace handle not removable after the commit, is told as done and the profile opens with no PIN', async () => {
    const { e, key } = await unlocked();
    await key.setPin('123456', 'pin');
    const real = IDBObjectStore.prototype.delete as (...args: unknown[]) => unknown;
    const spy = vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (this: IDBObjectStore, ...args: unknown[]) {
      const request = real.apply(this, args);
      if (this.name === GRACE_STORE) this.transaction.abort();
      return request as never;
    } as never);
    try { await expect(key.clearPin()).resolves.toBeUndefined(); } finally { spy.mockRestore(); }
    e.hooks.commit = undefined;
    const again = e.open();
    expect(await again.unlockGrace()).toBe(true);
    again.lock();
  });

  it('a PIN the lock overtakes after its commit resolves, and is the PIN', async () => {
    const { e, key } = await unlocked();
    e.hooks.commit = async () => { key.lock(); };
    await expect(key.setPin('123456', 'pin')).resolves.toBeUndefined();
    e.hooks.commit = undefined;
    const again = e.open();
    expect(await again.unlockGrace()).toBe(false);
    expect(await again.unlockPin('123456')).toBe(true);
    again.lock();
  });

  it('a PIN change and a PIN removal the lock overtakes after their commits resolve, and hold', async () => {
    const { e, key } = await unlocked();
    await key.setPin('123456', 'pin');
    e.hooks.commit = async () => { key.lock(); };
    await expect(key.changePin('123456', '654321', 'pin')).resolves.toBe(true);
    e.hooks.commit = undefined;
    const changed = e.open();
    expect(await changed.unlockPin('123456')).toBe(false);
    expect(await changed.unlockPin('654321')).toBe(true);
    e.hooks.commit = async () => { changed.lock(); };
    await expect(changed.clearPin()).resolves.toBeUndefined();
    e.hooks.commit = undefined;
    const open = e.open();
    expect(await open.unlockGrace()).toBe(true);
    open.lock();
  });

  it('a native commit that fails after a lock stays that failure', async () => {
    const { e, key } = await unlocked();
    const failure = Object.assign(new Error('uncertain'), { name: 'StorageUncertain' });
    e.hooks.commit = async () => { key.lock(); throw failure; };
    await expect(key.setPin('123456', 'pin')).rejects.toBe(failure);
  });
});
