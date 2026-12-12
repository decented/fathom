import { IDBDatabase, IDBFactory, IDBKeyRange, IDBObjectStore } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import { inProcessLocks, type Locks } from '../../core/ports';
import { idbGraceSlots, GRACE_STORE, VALUES_STORE } from '../browser/keystore-storage';
import { androidProfileKeyStore } from './keystore';
import { androidVaultImage, type AndroidVault, type AndroidVaultImage } from './vault';

function gate() {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  return { held, release };
}
function env() {
  const idb = new IDBFactory(), base = inProcessLocks(), images = new Map<string, AndroidVaultImage>(), destroyed = new Set<string>();
  /** Namespaces whose image will not open: `KeyLost` (the Keystore key was deleted) or `Corrupt`. */
  const unopenable = new Map<string, 'KeyLost' | 'Corrupt'>(), destroys: { namespace: string; revision: string | null }[] = [];
  let serial = 0;
  const hooks: { load?: () => Promise<void>; commit?: (image: AndroidVaultImage) => Promise<void>; afterIo?: () => void } = {};
  // Runs just after the value keystore's own I/O ends, before the native wrapper settles: where a lock can land with the write already committed.
  const locks: Locks = { ...base, async withLock<T>(name: string, fn: () => Promise<T>): Promise<T> { const out = await base.withLock(name, fn); if (name.startsWith('fathom-keystore-io-')) hooks.afterIo?.(); return out; } };
  const commits: AndroidVaultImage[] = [];
  const vault: AndroidVault = {
    async load({ namespace }) {
      await hooks.load?.();
      if (destroyed.has(namespace)) throw Object.assign(new Error('destroyed'), { name: 'Destroyed' });
      const broken = unopenable.get(namespace);
      if (broken) throw Object.assign(new Error('unopenable'), { name: broken });
      return structuredClone(images.get(namespace) ?? { revision: '0', slots: {}, grace: null });
    },
    async commit({ namespace, revision, slots, grace }) {
      if (unopenable.has(namespace)) throw Object.assign(new Error('unopenable'), { name: unopenable.get(namespace) });
      const current = images.get(namespace)?.revision ?? '0';
      if (current !== revision) throw Object.assign(new Error('stale'), { name: 'Busy' });
      const image = structuredClone({ revision: (++serial).toString(16).padStart(32, '0'), slots, grace });
      await hooks.commit?.(image);
      images.set(namespace, image); commits.push(image);
      return { revision: image.revision };
    },
    async destroy({ namespace, revision }) {
      destroys.push({ namespace, revision });
      if (destroyed.has(namespace)) throw Object.assign(new Error('destroyed'), { name: 'Destroyed' });
      // As the shell: null destroys only an image that is still unopenable; a revision must be the header's.
      if (revision === null ? !unopenable.has(namespace) : (images.get(namespace)?.revision ?? '0') !== revision) throw Object.assign(new Error('stale'), { name: 'Busy' });
      images.delete(namespace); unopenable.delete(namespace); destroyed.add(namespace);
    },
  };
  const open = (profileId = 'parent') => androidProfileKeyStore({ profileId, idb, locks, vault });
  return { idb, locks, vault, hooks, images, commits, destroyed, destroys, unopenable, open };
}

describe('Android profile wrapping storage over the real value keystore', () => {
  it('holds the signing session key beside the device key, through a lock, with nothing new in the native vault (spec 01 §2)', async () => {
    const e = env(), first = e.open();
    expect(await first.unlockGrace()).toBe(true);
    await first.put('device', new Uint8Array([1])); await first.put('session', new Uint8Array([2])); first.lock();
    const reopened = e.open();
    expect(await reopened.unlockGrace()).toBe(true);
    expect(await reopened.get('session')).toEqual(new Uint8Array([2])); expect(await reopened.get('device')).toEqual(new Uint8Array([1])); reopened.lock();
  });

  it('reopens real encrypted values through native-wrapped grace without storing its ciphertext beside the IDB handle', async () => {
    const e = env(), first = e.open();
    expect(first.isProtected()).toBe(true);
    expect(await first.unlockGrace()).toBe(true);
    await first.put('device', new Uint8Array([9, 8, 7])); first.lock();
    const image = e.images.get('fathom-parent')!;
    expect(image.grace?.wrapped.length).toBe(124);
    const row = await idbGraceSlots(e.idb).slot(`android-v1/fathom-parent/${image.grace!.id}`).get();
    expect(row?.wrapped).toBe('fathom-android-handle-v1');
    expect(row?.handle.extractable).toBe(false);
    const reopened = e.open(); expect(await reopened.keyState()).toBe('grace');
    expect(await reopened.unlockGrace()).toBe(true);
    expect(await reopened.get('device')).toEqual(new Uint8Array([9, 8, 7]));
    reopened.lock();
  });

  it('commits a PIN and grace removal atomically before deleting the old handle', async () => {
    const e = env(), key = e.open(); await key.unlockGrace(); await key.put('device', new Uint8Array([5]));
    const previous = e.images.get('fathom-parent')!.grace!, entered = gate(), finish = gate();
    e.hooks.commit = async image => {
      expect(image.slots['fathom-parent.method']).toBe('pin'); expect(image.grace).toBeNull();
      expect(await idbGraceSlots(e.idb).slot(`android-v1/fathom-parent/${previous.id}`).get()).not.toBeNull();
      entered.release(); await finish.held;
    };
    let settled = false;
    const pending = key.setPin('123456', 'pin').then(() => { settled = true; });
    await entered.held; expect(settled).toBe(false); finish.release(); await pending; e.hooks.commit = undefined;
    expect(await idbGraceSlots(e.idb).slot(`android-v1/fathom-parent/${previous.id}`).get()).toBeNull();
    key.lock(); const reopened = e.open();
    expect(await reopened.unlockGrace()).toBe(false);
    expect(await reopened.unlockPin('654321')).toBe(false);
    expect(await reopened.unlockPin('123456')).toBe(true);
    expect(await reopened.get('device')).toEqual(new Uint8Array([5])); reopened.lock();
  });

  it('changes a PIN while locked and returns to grace with the same profile key', async () => {
    const e = env(), key = e.open(); await key.unlockGrace(); await key.put('device', new Uint8Array([4]));
    const original = key.profileKeyCopy(); await key.setPin('123456', 'pin'); key.lock();
    expect(await key.changePin('123456', 'correct horse battery', 'passphrase')).toBe(true);
    expect(await key.unlockPin('123456')).toBe(false);
    expect(await key.unlockPin('correct horse battery')).toBe(true);
    expect(key.profileKeyCopy()).toEqual(original); await key.clearPin(); key.lock();
    const reopened = e.open(); expect(await reopened.unlockGrace()).toBe(true);
    expect(reopened.profileKeyCopy()).toEqual(original); original.fill(0); reopened.lock();
  });

  it('a destroy leaves no grace handle of the namespace behind, the one a crash staged and an unopenable image\'s included', async () => {
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    const e = env(), key = e.open(); await key.createWithKey(new Uint8Array(32).fill(3));
    const slots = idbGraceSlots(e.idb), stale = `android-v1/fathom-parent/${'c'.repeat(32)}`, other = `android-v1/fathom-other/${'d'.repeat(32)}`;
    const handle = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt']);
    await slots.slot(stale).save({ handle, wrapped: 'x' }); await slots.slot(other).save({ handle, wrapped: 'x' });
    await key.destroy();
    expect(await slots.slot(stale).get()).toBeNull();
    expect(await slots.slot(other).get()).not.toBeNull();
    vi.unstubAllGlobals();
  });

  it('a grace write asks for strict durability: the native image names the handle as soon as it returns', async () => {
    const e = env(), slots = idbGraceSlots(e.idb), seen: unknown[] = [];
    const original = IDBDatabase.prototype.transaction;
    vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, ...args: Parameters<typeof original>) { seen.push(args[1] === 'readwrite' ? args[2] : 'read'); return original.apply(this, args); });
    const handle = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt']);
    await slots.slot('fathom-parent').save({ handle, wrapped: 'x' });
    expect(seen).toContainEqual({ durability: 'strict' });
    vi.restoreAllMocks();
  });

  it.each([false, null, undefined, new Error('uncertain')])('keeps the first native commit failure and refuses retries: %s', async failure => {
    const e = env(), key = e.open(); await key.unlockGrace();
    e.hooks.commit = async () => { throw failure; };
    await expect(key.setPin('123456', 'pin')).rejects.toBe(failure);
    expect(key.isLocked()).toBe(true);
    const count = e.commits.length;
    await expect(key.unlockGrace()).rejects.toBe(failure);
    expect(e.commits.length).toBe(count);
    // The old physically committed pair was never removed on uncertainty.
    const image = e.images.get('fathom-parent')!;
    expect(await idbGraceSlots(e.idb).slot(`android-v1/fathom-parent/${image.grace!.id}`).get()).not.toBeNull();
  });

  it('fences a queued unlock after synchronous lock while native hydration is held', async () => {
    const e = env(), key = e.open(), entered = gate(), finish = gate();
    e.hooks.load = async () => { entered.release(); await finish.held; };
    const pending = key.unlockGrace(); await entered.held; key.lock(); finish.release();
    await expect(pending).rejects.toMatchObject({ name: 'Locked' });
    expect(key.isLocked()).toBe(true); expect(e.commits).toHaveLength(0);
  });

  it('copies supplied bytes before waiting on the outer owner', async () => {
    const e = env(), key = e.open(); await key.unlockGrace();
    const owner = await e.locks.tryHold('fathom-android-vault-parent'); expect(owner).not.toBeNull();
    const value = new Uint8Array([1, 2, 3]), pending = key.put('drafts', value); value.fill(0);
    await owner!.release(); await pending;
    expect(await key.get('drafts')).toEqual(new Uint8Array([1, 2, 3])); key.lock();
  });

  it('refuses ordinary locked I/O before any native wrapping read', async () => {
    const e = env(), key = e.open(); let loads = 0;
    e.hooks.load = async () => { loads++; };
    await expect(key.get('device')).rejects.toMatchObject({ name: 'Locked' });
    await expect(key.put('device', new Uint8Array([1]))).rejects.toMatchObject({ name: 'Locked' });
    await expect(key.delete('device')).rejects.toMatchObject({ name: 'Locked' });
    expect(loads).toBe(0);
  });

  it('finishes an admitted destroy when a lock arrives during its owned native read', async () => {
    const e = env(), key = e.open(); await key.unlockGrace(); await key.put('device', new Uint8Array([1]));
    const entered = gate(), finish = gate();
    e.hooks.load = async () => { entered.release(); await finish.held; };
    const pending = key.destroy(); await entered.held; key.lock(); finish.release(); await expect(pending).resolves.toBeUndefined();
    expect(e.destroyed.has('fathom-parent')).toBe(true); expect(key.isLocked()).toBe(true);
    e.hooks.load = undefined;
    await expect(e.open().unlockGrace()).rejects.toMatchObject({ name: 'Destroyed' });
  });

  it('isolates profiles and consumes destroyed namespaces permanently', async () => {
    const e = env(), parent = e.open(), child = e.open('child');
    await parent.unlockGrace(); await child.unlockGrace();
    await parent.put('device', new Uint8Array([1])); await child.put('device', new Uint8Array([2]));
    await parent.destroy(); expect(parent.isLocked()).toBe(true);
    await expect(e.open().unlockGrace()).rejects.toMatchObject({ name: 'Destroyed' });
    expect(await child.get('device')).toEqual(new Uint8Array([2])); child.lock();
  });

  it('a profile whose Keystore key was deleted, or whose image is corrupt, is destroyed as unopenable without committing over it', async () => {
    for (const broken of ['KeyLost', 'Corrupt'] as const) {
      const e = env(), first = e.open(); await first.unlockGrace(); await first.put('device', new Uint8Array([4])); first.lock();
      e.unopenable.set('fathom-parent', broken);
      const committed = e.commits.length, lost = e.open();
      // Bad bytes read as a lost key to all but a destroy: the screens offer the re-key for that (15 §4).
      await expect(lost.unlockGrace()).rejects.toMatchObject({ name: 'KeyLost' });
      await expect(lost.keyState()).rejects.toMatchObject({ name: 'KeyLost' });
      await lost.destroy();
      expect(e.destroys).toEqual([{ namespace: 'fathom-parent', revision: null }]);
      expect(e.destroyed.has('fathom-parent')).toBe(true);
      // Nothing was committed over the unopenable image, and the values went with it.
      expect(e.commits).toHaveLength(committed);
      await expect(lost.unlockGrace()).rejects.toMatchObject({ name: 'Destroyed' });
      await expect(e.open().keyState()).rejects.toMatchObject({ name: 'Destroyed' });
    }
    // Other load failures still stop the destroy before anything is removed.
    const e = env(), ks = e.open(); await ks.unlockGrace(); ks.lock();
    e.hooks.load = async () => { throw Object.assign(new Error('uncertain'), { name: 'StorageUncertain' }); };
    await expect(e.open().destroy()).rejects.toMatchObject({ name: 'StorageUncertain' });
    expect(e.destroys).toEqual([]);
    // An ordinary destroy still names a revision (the one its own last commit made).
    delete e.hooks.load;
    await e.open().destroy();
    expect(e.destroys).toEqual([{ namespace: 'fathom-parent', revision: e.commits.at(-1)!.revision }]);
  });

  it('an unopenable image the shell then opens destroys nothing: the values stay, and the profile opens as it was', async () => {
    const e = env(), first = e.open(); await first.unlockGrace(); await first.put('device', new Uint8Array([4])); first.lock();
    // A Keystore failing for now: the load says KeyLost, and the shell's second look finds the image opens.
    e.unopenable.set('fathom-parent', 'KeyLost');
    const passing = e.open(), destroy = e.vault.destroy.bind(e.vault);
    e.vault.destroy = async (input) => { e.unopenable.delete('fathom-parent'); return destroy(input); };
    await expect(passing.destroy()).rejects.toMatchObject({ name: 'Busy' });
    // The refusal changed nothing, so this same store reads the profile as it was, not as the empty slots of its first look.
    e.unopenable.delete('fathom-parent');
    await expect(passing.unlockGrace()).resolves.toBe(true);
    expect(e.destroyed.has('fathom-parent')).toBe(false);
    const again = e.open(); await again.unlockGrace();
    expect(await again.get('device')).toEqual(new Uint8Array([4]));
  });

  it('a destroy repeated after a crash past the shell\'s tombstone finishes what the page had left to do, then says Destroyed', async () => {
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    const e = env(), first = e.open(); await first.createWithKey(new Uint8Array(32).fill(3)); first.lock();
    const slots = idbGraceSlots(e.idb), stale = `android-v1/fathom-parent/${'c'.repeat(32)}`;
    await slots.slot(stale).save({ handle: await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt']), wrapped: 'x' });
    // The kill: the shell has its tombstone, and nothing on the page ran after it.
    await e.vault.destroy({ namespace: 'fathom-parent', revision: e.images.get('fathom-parent')!.revision });
    const repeat = e.open();
    await expect(repeat.destroy()).rejects.toMatchObject({ name: 'Destroyed' });
    expect(await slots.slot(stale).get()).toBeNull();
    expect(e.destroys).toHaveLength(1);
    await expect(repeat.keyState()).rejects.toMatchObject({ name: 'Destroyed' });
    vi.unstubAllGlobals();
  });

  it('refuses malformed or foreign native images', () => {
    expect(() => androidVaultImage('fathom-parent', { revision: '0', slots: { 'fathom-other.method': 'grace' }, grace: null })).toThrow('Invalid native wrapping slot');
    expect(() => androidVaultImage('fathom-parent', { revision: 'bad', slots: {}, grace: null })).toThrow('Invalid native wrapping image');
  });
});

describe('Android: what a lock during a write leaves', () => {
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
