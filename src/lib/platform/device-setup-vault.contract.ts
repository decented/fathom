import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sha256 } from '@noble/hashes/sha2.js';
import { toHex } from '../core/bytes';
import { OpeningScope } from '../core/opening';
import { inProcessLocks, type Locks } from '../core/ports';
import { captureDeviceSetupRemovalManifest, deviceSetupRemovalAbsentStoreCommitment, encodeDeviceSetupRemovalReceipt, type DeviceSetupRemovalReceipt } from '../core/sync/device-setup-removal-receipt';
import { removeDeviceSetupTarget } from '../app/device-setup-removal-initial';
import { claimAbsentDeviceSetupStore, withDeviceSetupRemovalShell, type DeviceSetupAbsentRemovalShell } from './idb/device-setup-removal-store';
import { DEVICE_DB_NAME, openDeviceDb } from './browser/device-db';
import { withNativeDeviceSetupRemovalImageKey, type DeviceSetupNativeRemovalImageKeyView } from './browser/device-setup-native-removal-image-key';
import { withNativeDeviceSetupSourceKey } from './browser/device-setup-source-key';
import { withDeviceSetupWrapping } from './browser/device-setup-wrapping';
import type { DeviceSetupExistingKeyStore, ProfileKeyStore } from './browser/keystore';
import { GRACE_STORE, idbGraceSlots, KEYS_DB, openKeysDb, VALUES_STORE, type StringSlots } from './browser/keystore-storage';

// Shared tests of the strict device set-up proofs over a shell's sealed vault image (spec 02 §3, 14 §4 and §5), for each app that has one. Imported by the
// *.test.ts of each, with its own fake vault; not a test file itself.

export interface DeviceSetupVaultImage { readonly revision: string; readonly slots: Readonly<Record<string, string>>; readonly grace: { readonly id: string; readonly wrapped: string } | null }

export interface DeviceSetupVaultEnv {
  readonly idb: IDBFactory;
  readonly locks: Locks;
  /** Every image the vault committed, in order. */
  readonly commits: DeviceSetupVaultImage[];
  /** Runs inside a commit, after its compare-and-set and before the image lands. */
  readonly hooks: { commit?: (image: DeviceSetupVaultImage) => Promise<void> };
  /** The strict proofs' `strings` port over this vault. */
  readonly strings: StringSlots & { readonly length: number; key(index: number): string | null };
  /** A new KeyStore of the profile, over this vault; `over` swaps in what a restarted process would have. */
  keys(over?: { idb: IDBFactory; locks: Locks }): ProfileKeyStore & DeviceSetupExistingKeyStore;
  /** What the vault holds for the profile now. */
  image(): DeviceSetupVaultImage | undefined;
  /** Puts an image straight on the vault's disk, as another process's write would. */
  setImage(image: DeviceSetupVaultImage): void;
  /** A compare-and-set commit that takes no lock: a commit an earlier page left queued. */
  commitAround(image: DeviceSetupVaultImage): Promise<void>;
  /** Every load of the profile fails with this error name, until set back to null. */
  failLoads(name: string | null): void;
  /** The revisions the vault's destroy was called with, in order. */
  readonly destroys: (string | null)[];
}

export interface DeviceSetupVaultHarness {
  /** How the tests name the app. */
  readonly app: string;
  /** The grace handles' first path element in `fathom-keys`, and the marker their records carry. */
  readonly handlePrefix: string;
  readonly marker: string;
  env(): DeviceSetupVaultEnv;
}

export const profile = 'ab'.repeat(16), namespace = 'fathom-' + profile, stamp = namespace + '.deviceSetupIncarnation';

export async function graceKeys(idb: IDBFactory): Promise<IDBValidKey[]> {
  const db = await openKeysDb(idb);
  try { return await new Promise((resolve, reject) => { const request = db.transaction(GRACE_STORE).objectStore(GRACE_STORE).getAllKeys(); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); }); }
  finally { db.close(); }
}
export async function valueKeys(idb: IDBFactory): Promise<IDBValidKey[]> {
  const db = await openKeysDb(idb);
  try { return await new Promise((resolve, reject) => { const request = db.transaction(VALUES_STORE).objectStore(VALUES_STORE).getAllKeys(); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); }); }
  finally { db.close(); }
}
/** A target's new profile as strict set-up makes it: a fresh key, its device row, preserved. */
export async function created(e: Pick<DeviceSetupVaultEnv, 'keys'>) {
  const key = new Uint8Array(32).fill(7);
  expect(await e.keys().withFreshDeviceSetupKey(key, async scope => { await scope.put('device', new Uint8Array([4, 5, 6])); scope.preserve(); return 'pending'; }, () => undefined)).toBe('pending');
  return key;
}

const RESERVATION = '12'.repeat(16), OTHER_RESERVATION = 'ef'.repeat(16);
async function put(idb: IDBFactory, database: string, store: string, value: unknown, key?: IDBValidKey): Promise<void> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => { const request = idb.open(database); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
  try { await new Promise<void>((resolve, reject) => { const tx = db.transaction(store, 'readwrite'); tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error); if (key === undefined) tx.objectStore(store).put(value); else tx.objectStore(store).put(value, key); }); } finally { db.close(); }
}
/** The registry row a removal under way leaves: marked `rm1:` for its reservation. */
export async function markedRow(idb: IDBFactory, deviceSetup = 'rm1:' + RESERVATION) {
  const db = await openDeviceDb({ factory: idb, keyRange: IDBKeyRange });
  await put(idb, DEVICE_DB_NAME, 'profiles', { id: profile, person: '34'.repeat(32), device: '56'.repeat(32), role: 'adult', name: 'New device', colour: 'teal', lock: 'none', lockRequired: false, setup: null, cursor: 0, published: 0, createdAt: 0, deviceSetup });
  return db;
}
/** A removal of a pending target, stopped just after its keys are erased or just after its wrapping's commit. */
export async function stoppedRemoval(e: Pick<DeviceSetupVaultEnv, 'idb' | 'strings' | 'locks'>, stop: 'keys' | 'wrapping', after?: () => void): Promise<void> {
  const killed = new Error('killed');
  await expect(withNativeDeviceSetupRemovalImageKey({ factory: e.idb, profile, strings: e.strings, locks: e.locks, check() {}, async work(view: DeviceSetupNativeRemovalImageKeyView) {
    const body = bindings(view), encoded = encodeDeviceSetupRemovalReceipt(body, view.check);
    let cipher: Uint8Array;
    try { cipher = await view.sealReceipt(encoded); } finally { encoded.fill(0); }
    view.beginRemoving({ known() {} });
    await view.persistReceipt({ known() {} });
    await view.readBackReceipt(body);
    const shell = absentShell(body, cipher);
    await claimAbsentDeviceSetupStore({ factory: e.idb, shell, check: view.check, known() {} });
    await withDeviceSetupRemovalShell({ factory: e.idb, shell, check: view.check, async work(store) {
      await view.eraseKeys({ store, known() {} });
      after?.();
      if (stop === 'keys') throw killed;
      await view.withErasedKeys({ store, async work(zero) { await view.removeWrapping({ store, zero, known() {} }); throw killed; } });
    } });
  } })).rejects.toBeDefined();
}
/** Remove asked again, through the app's own entry. `port` is what a process has: its `strings` and locks; the disk (`idb`) is the first process's. */
export function askRemoval(idb: IDBFactory, db: { profile(id: string): Promise<unknown> }, port: Pick<DeviceSetupVaultEnv, 'strings' | 'locks'>, reservation = RESERVATION, check: () => void = () => {}) {
  return removeDeviceSetupTarget({ db: db as never, factory: idb, strings: port.strings, locks: port.locks }, profile, reservation, { scope: new OpeningScope(), check });
}
/** A removal that finished: the row gone, no key, the stamp kept for good and nothing else, and the id never made again. */
export async function expectFinished(idb: IDBFactory, db: { profile(id: string): Promise<unknown> }, slots: Readonly<Record<string, string>> | undefined): Promise<void> {
  expect(await db.profile(profile)).toBeNull();
  expect(await valueKeys(idb)).toEqual([]); expect(await graceKeys(idb)).toEqual([]);
  expect(slots).toEqual({ [stamp]: 'removing-v1' });
}

export function deviceSetupVaultContract(h: DeviceSetupVaultHarness): void {
  describe(`strict device set-up keys in the ${h.app} app`, () => {
    beforeEach(() => { vi.stubGlobal('IDBKeyRange', IDBKeyRange); });
    afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

    it('a fresh key is durable before its work runs: a kill after the reservation leaves an image every strict path opens (02 §3)', async () => {
      const e = h.env();
      const seen: DeviceSetupVaultImage[] = [];
      await e.keys().withFreshDeviceSetupKey(new Uint8Array(32).fill(7), async scope => { seen.push(structuredClone(e.image()!)); await scope.put('device', new Uint8Array([4, 5, 6])); scope.preserve(); seen.push(structuredClone(e.image()!)); return 'pending'; }, () => undefined);
      expect(seen[0]!.slots).toEqual({ [stamp]: 'v1', [namespace + '.method']: 'grace' });
      expect(seen[0]!.grace).not.toBeNull();
      // The process dies here: a new KeyStore over what the disk holds.
      const disk = seen[1]!;
      const killed = h.env(); killed.setImage(disk);
      const restarted = killed.keys({ idb: e.idb, locks: inProcessLocks() });
      await expect(restarted.withExistingDeviceSetupReadKey(async () => 'read', () => undefined)).resolves.toBe('read');
      expect(await restarted.unlockGrace()).toBe(true);
      expect(restarted.profileKeyCopy()).toEqual(new Uint8Array(32).fill(7));
      restarted.lock();
    });

    it('a strict scope that wrote nothing fails when the image changed under it (a commit an earlier page left queued)', async () => {
      const e = h.env();
      await created(e);
      const keys = e.keys();
      await expect(keys.withExistingDeviceSetupReadKey(async () => {
        await e.commitAround(e.image()!);
        return 'read';
      }, () => undefined)).rejects.toMatchObject({ name: 'Busy' });
      await expect(keys.withExistingDeviceSetupReadKey(async () => 'read', () => undefined)).resolves.toBe('read');
    });

    it('makes a fresh key over a never-written namespace and keeps it only when preserved', async () => {
      const e = h.env();
      await created(e);
      const image = e.image()!;
      expect(image.slots).toEqual({ [stamp]: 'v1', [namespace + '.method']: 'grace' });
      expect(await graceKeys(e.idb)).toEqual([`${h.handlePrefix}/${namespace}/${image.grace!.id}`]);
      const reopened = e.keys(); expect(await reopened.unlockGrace()).toBe(true);
      expect(reopened.profileKeyCopy()).toEqual(new Uint8Array(32).fill(7));
      expect(await reopened.get('device')).toEqual(new Uint8Array([4, 5, 6])); reopened.lock();
    });

    it('consumes the namespace when not preserved, and refuses any earlier footprint as a collision', async () => {
      const e = h.env();
      await expect(e.keys().withFreshDeviceSetupKey(new Uint8Array(32).fill(1), async scope => { await scope.put('device', new Uint8Array([1])); throw new Error('cancelled'); }, () => undefined)).rejects.toThrow('cancelled');
      // As in the browser: values and grace gone, the stamp kept, so the id is never made again.
      expect(e.image()!.slots).toEqual({ [stamp]: 'v1' });
      expect(await valueKeys(e.idb)).toEqual([]); expect(await graceKeys(e.idb)).toEqual([]);
      await expect(e.keys().withFreshDeviceSetupKey(new Uint8Array(32), async () => 'no', () => undefined)).rejects.toMatchObject({ name: 'DeviceSetupKeyCollision' });
      await expect(e.keys().unlockGrace()).rejects.toMatchObject({ name: 'KeyLost' });
      // A staged grace handle with no image is a footprint too.
      const other = h.env();
      await idbGraceSlots(other.idb).slot(`${h.handlePrefix}/${namespace}/${'c'.repeat(32)}`).save({ handle: await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']), wrapped: h.marker });
      const work = vi.fn(async () => 'no');
      await expect(other.keys().withFreshDeviceSetupKey(new Uint8Array(32), work, () => undefined)).rejects.toMatchObject({ name: 'DeviceSetupKeyCollision' });
      expect(work).not.toHaveBeenCalled(); expect(other.commits).toHaveLength(0);
      // So is an ordinary profile.
      const ordinary = h.env(), ks = ordinary.keys(); await ks.unlockGrace(); ks.lock();
      await expect(ordinary.keys().withFreshDeviceSetupKey(new Uint8Array(32), work, () => undefined)).rejects.toMatchObject({ name: 'DeviceSetupKeyCollision' });
      expect(work).not.toHaveBeenCalled();
    });

    it('refuses a fresh key over an image that was written and holds nothing: its revision says so', async () => {
      const e = h.env(), work = vi.fn(async () => 'no');
      e.setImage({ revision: 'e'.repeat(32), slots: {}, grace: null });
      await expect(e.keys().withFreshDeviceSetupKey(new Uint8Array(32), work, () => undefined)).rejects.toMatchObject({ name: 'DeviceSetupKeyCollision' });
      expect(work).not.toHaveBeenCalled(); expect(e.commits).toHaveLength(0);
    });

    it('reads the pending profile through the existing scope only, read-only, and refuses any other shape', async () => {
      const e = h.env(); await created(e);
      let borrowed!: Uint8Array;
      await e.keys().withExistingDeviceSetupReadKey(async scope => {
        borrowed = (await scope.get('device'))!; expect([...borrowed]).toEqual([4, 5, 6]);
      }, () => undefined);
      expect([...borrowed]).toEqual([0, 0, 0]); // borrowed and wiped when the scope settles
      await expect(e.keys().withExistingDeviceSetupReadKey(async scope => { await scope.put('x', new Uint8Array([1])); }, () => undefined)).rejects.toThrow();
      expect(await valueKeys(e.idb)).toEqual([`${profile}/device`]);
      // The existing scope refuses a profile that is not the strict initial grace shape, and an unlocked KeyStore.
      const ordinary = h.env(), plain = ordinary.keys(); await plain.unlockGrace(); await plain.put('device', new Uint8Array([1])); plain.lock();
      const work = vi.fn(async () => undefined);
      await expect(ordinary.keys().withExistingDeviceSetupReadKey(work, () => undefined)).rejects.toMatchObject({ name: 'DeviceSetupExistingKeyHeld' });
      const open = e.keys(); expect(await open.unlockGrace()).toBe(true);
      await expect(open.withExistingDeviceSetupReadKey(work, () => undefined)).rejects.toMatchObject({ name: 'DeviceSetupExistingKeyHeld' });
      expect(work).not.toHaveBeenCalled(); open.lock();
    });

    it('destroys a stamped profile whose key is lost during the life of its KeyStore', async () => {
      const e = h.env(); await created(e);
      const store = e.keys(); expect(await store.unlockGrace()).toBe(true); store.lock();
      e.failLoads('KeyLost');
      await expect(store.keyState()).rejects.toMatchObject({ name: 'KeyLost' });
      await store.destroy();
      expect(e.destroys).toEqual([null]); expect(await valueKeys(e.idb)).toEqual([]);
      e.failLoads(null);
    });

    it('makes ordinary I/O on the same KeyStore Busy while its strict scope holds the vault, never a deadlock', async () => {
      const e = h.env(), store = e.keys();
      expect(await store.withFreshDeviceSetupKey(new Uint8Array(32).fill(3), async scope => {
        await expect(store.get('device')).rejects.toMatchObject({ name: 'Busy' });
        await expect(store.put('device', new Uint8Array([1]))).rejects.toMatchObject({ name: 'Busy' });
        await expect(store.withExistingDeviceSetupReadKey(async () => undefined, () => undefined)).rejects.toMatchObject({ name: 'Busy' });
        await scope.put('device', new Uint8Array([2])); scope.preserve(); return 'kept';
      }, () => undefined)).toBe('kept');
    });
  });

  describe(`the ${h.app} device set-up wrapping holder`, () => {
    beforeEach(() => { vi.stubGlobal('IDBKeyRange', IDBKeyRange); });
    afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

    it('serves the held image, commits staged writes, and refuses another writer meanwhile', async () => {
      const e = h.env(); await created(e);
      const before = e.image()!.revision;
      // Outside a hold a namespace never held is refused, and no write is taken.
      expect(() => e.strings.getItem(stamp)).toThrowError(expect.objectContaining({ name: 'Locked' }));
      await expect(withNativeDeviceSetupSourceKey({ factory: e.idb, strings: e.strings, locks: e.locks, profile, check() {}, async work(view) {
        expect(e.strings.getItem(stamp)).toBe('v1');
        return view.keys.get('device');
      } })).resolves.toEqual(new Uint8Array([0, 0, 0]));
      expect(e.image()!.revision).toBe(before);
      // After release the namespace reads as the hold left it; writes stay refused.
      expect(e.strings.getItem(namespace + '.method')).toBe('grace');
      expect(() => e.strings.setItem(stamp, 'removing-v1')).toThrowError(expect.objectContaining({ name: 'Locked' }));
      // A writer that bypasses the vault lock (another process) is caught at the end.
      await expect(withNativeDeviceSetupSourceKey({ factory: e.idb, strings: e.strings, locks: e.locks, profile, check() {}, async work() {
        e.setImage({ ...e.image()!, revision: 'f'.repeat(32) });
      } })).rejects.toMatchObject({ name: 'Busy' });
    });

    it('commits what a hold staged at its end, when the proof failed too, and tells a commit that failed from then on', async () => {
      const e = h.env(); await created(e);
      await withDeviceSetupWrapping(e.strings, profile, async wrapping => { wrapping.strings.setItem(stamp, 'removing-v1'); });
      expect(e.image()!.slots[stamp]).toBe('removing-v1');
      expect(e.strings.getItem(stamp)).toBe('removing-v1');
      await expect(withDeviceSetupWrapping(e.strings, profile, async wrapping => { wrapping.strings.setItem(stamp, 'v1'); throw new Error('the proof failed'); })).rejects.toThrow('the proof failed');
      expect(e.image()!.slots[stamp]).toBe('v1');
      // The commit fails: the slots stop taking writes, and durable says the state is unknown.
      const count = e.commits.length;
      await expect(withDeviceSetupWrapping(e.strings, profile, async wrapping => {
        wrapping.strings.setItem(stamp, 'removing-v1');
        e.hooks.commit = async () => { throw Object.assign(new Error('uncertain'), { name: 'StorageUncertain' }); };
        await expect(wrapping.durable()).rejects.toMatchObject({ name: 'StorageUncertain' });
        e.hooks.commit = undefined;
        await expect(wrapping.durable()).rejects.toMatchObject({ name: 'StorageUncertain' });
        expect(() => wrapping.strings.setItem(stamp, 'v1')).toThrowError(expect.objectContaining({ name: 'Locked' }));
      })).resolves.toBeUndefined();
      expect(e.commits).toHaveLength(count);
    });

    it('removes a pending target over the vault image: the stamp is durable before the receipt, the handle goes with the values', async () => {
      const e = h.env(); await created(e);
      const order: string[] = [];
      e.hooks.commit = async image => { order.push('commit:' + JSON.stringify(image.slots)); };
      const known: string[] = [];
      await withNativeDeviceSetupRemovalImageKey({ factory: e.idb, profile, strings: e.strings, locks: e.locks, check() {}, async work(view: DeviceSetupNativeRemovalImageKeyView) {
        const body = bindings(view), encoded = encodeDeviceSetupRemovalReceipt(body, view.check);
        let cipher: Uint8Array;
        try { cipher = await view.sealReceipt(encoded); } finally { encoded.fill(0); }
        expect(view.beginRemoving({ known(status) { known.push(status); } })).toBe('marked-removing');
        expect(e.image()!.slots[stamp]).toBe('v1'); // staged, not yet committed
        await view.persistReceipt({ known(status) { order.push('receipt:' + status); } });
        expect(e.image()!.slots[stamp]).toBe('removing-v1');
        await view.readBackReceipt(body);
        const shell = absentShell(body, cipher);
        await claimAbsentDeviceSetupStore({ factory: e.idb, shell, check: view.check, known() {} });
        await withDeviceSetupRemovalShell({ factory: e.idb, shell, check: view.check, async work(store) {
          await view.eraseKeys({ store, known() { known.push('erased'); } });
          expect(await graceKeys(e.idb)).toEqual([]);
          await view.withErasedKeys({ store, async work(zero) {
            expect(await view.removeWrapping({ store, zero, known(status) { known.push(status); } })).toBe('removed');
            expect(e.image()!.slots).toEqual({ [stamp]: 'removing-v1' });
            expect(e.image()!.grace).toBeNull();
          } });
        } });
      } });
      expect(order).toEqual([`commit:${JSON.stringify({ [stamp]: 'removing-v1', [namespace + '.method']: 'grace' })}`, 'receipt:receipt-added', `commit:${JSON.stringify({ [stamp]: 'removing-v1' })}`]);
      expect(known).toEqual(['marked-removing', 'erased', 'removed']);
      expect(await valueKeys(e.idb)).toEqual([]);
      // The removed profile's stamp keeps its id consumed.
      await expect(e.keys().withFreshDeviceSetupKey(new Uint8Array(32), async () => 'no', () => undefined)).rejects.toMatchObject({ name: 'DeviceSetupKeyCollision' });
    });
  });

  describe(`a removal that stopped part-way, in the ${h.app} app (02 §3)`, () => {
    beforeEach(() => { vi.stubGlobal('IDBKeyRange', IDBKeyRange); });
    afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
    const method = namespace + '.method';
    /** A new process over what the disk holds: its own vault port and locks. The fake disk's IndexedDB stays `first.idb`. */
    const restart = (first: DeviceSetupVaultEnv): DeviceSetupVaultEnv => { const next = h.env(); next.setImage(structuredClone(first.image()!)); return next; };
    const stopped = async (stop: 'keys' | 'wrapping') => { const e = h.env(); await created(e); const db = await markedRow(e.idb); await stoppedRemoval(e, stop); return { e, db }; };
    const expectUntouched = async (e: DeviceSetupVaultEnv, port: DeviceSetupVaultEnv, db: { profile(id: string): Promise<unknown> }, row: unknown, count: number, values: IDBValidKey[], handles: IDBValidKey[]) => {
      expect(port.commits).toHaveLength(count); expect(await db.profile(profile)).toEqual(row);
      expect(await valueKeys(e.idb)).toEqual(values); expect(await graceKeys(e.idb)).toEqual(handles);
    };

    for (const stop of ['keys', 'wrapping'] as const) it(`finishes when asked again in a new process, after a stop once the ${stop} had gone`, async () => {
      const { e, db } = await stopped(stop);
      expect(e.image()!.slots[stamp]).toBe('removing-v1');
      expect(e.image()!.grace === null).toBe(stop === 'wrapping');
      const next = restart(e);
      const known = await askRemoval(e.idb, db, next);
      expect(known).toMatchObject({ keys: true, wrapping: stop === 'keys' ? 'removed' : 'already-removed', registry: true });
      await expectFinished(e.idb, db, next.image()!.slots);
      expect(next.image()!.grace).toBeNull();
      // The id stays consumed for a fresh key, in the process after that too.
      const later = restart(next), work = vi.fn(async () => 'no');
      await expect(later.keys({ idb: e.idb, locks: later.locks }).withFreshDeviceSetupKey(new Uint8Array(32).fill(9), work, () => undefined)).rejects.toMatchObject({ name: 'DeviceSetupKeyCollision' });
      expect(work).not.toHaveBeenCalled();
    });

    it('a retry that stops at the wrapping\'s commit changes nothing, and a third attempt finishes', async () => {
      const { e, db } = await stopped('keys'), image = e.image()!;
      const second = restart(e);
      second.hooks.commit = async () => { throw Object.assign(new Error('uncertain'), { name: 'StorageUncertain' }); };
      await expect(askRemoval(e.idb, db, second)).rejects.toMatchObject({ cause: { name: 'StorageUncertain' }, known: { wrapping: null, registry: false } });
      expect(second.image()).toEqual(image); expect((await db.profile(profile) as { deviceSetup: string }).deviceSetup).toBe('rm1:' + RESERVATION);
      const third = restart(second);
      await expect(askRemoval(e.idb, db, third)).resolves.toMatchObject({ wrapping: 'removed', registry: true });
      await expectFinished(e.idb, db, third.image()!.slots);
    });

    it('a retry that stops after the wrapping\'s commit leaves that durable, and a third attempt carries on from there', async () => {
      const { e, db } = await stopped('keys');
      const second = restart(e), killed = new Error('killed');
      await expect(askRemoval(e.idb, db, second, undefined, () => { if (!(method in second.image()!.slots)) throw killed; })).rejects.toMatchObject({ cause: killed, known: { wrapping: 'removed', registry: false } });
      expect(second.image()!.slots).toEqual({ [stamp]: 'removing-v1' }); expect(second.image()!.grace).toBeNull();
      expect((await db.profile(profile) as { deviceSetup: string }).deviceSetup).toBe('rm1:' + RESERVATION);
      const third = restart(second);
      await expect(askRemoval(e.idb, db, third)).resolves.toMatchObject({ wrapping: 'already-removed', registry: true });
      await expectFinished(e.idb, db, third.image()!.slots);
    });

    it('with no removing stamp, a missing handle is refused exactly as before', async () => {
      for (const [slots, reason] of [[{ [stamp]: 'v1', [method]: 'grace' }, 'absent'], [{ [method]: 'grace' }, 'unsupported-wrapping'], [{ [stamp]: 'other', [method]: 'grace' }, 'unsupported-wrapping']] as const) {
        const { e, db } = await stopped('keys'), row = await db.profile(profile), next = h.env();
        next.setImage({ ...e.image()!, revision: 'd'.repeat(32), slots });
        const image = next.image();
        await expect(askRemoval(e.idb, db, next)).rejects.toMatchObject({ cause: { reason }, known: { wrapping: null, registry: false } });
        expect(next.image()).toEqual(image); await expectUntouched(e, next, db, row, 0, [], []);
      }
    });

    it('with no removing stamp, a missing wrapping is refused exactly as before', async () => {
      for (const slots of [{ [stamp]: 'v1' }, {}, { [stamp]: 'other' }] as Readonly<Record<string, string>>[]) {
        const { e, db } = await stopped('wrapping'), row = await db.profile(profile), next = h.env();
        next.setImage({ ...e.image()!, revision: 'd'.repeat(32), slots });
        const image = next.image();
        await expect(askRemoval(e.idb, db, next)).rejects.toMatchObject({ cause: { reason: 'unsupported-wrapping' }, known: { wrapping: null, registry: false } });
        expect(next.image()).toEqual(image); await expectUntouched(e, next, db, row, 0, [], []);
      }
    });

    for (const stop of ['keys', 'wrapping'] as const) it(`a removing stamp with a key still there is refused, once the ${stop} had gone`, async () => {
      // A value row back under the profile.
      {
        const { e, db } = await stopped(stop), row = await db.profile(profile), next = restart(e), image = next.image();
        await put(e.idb, KEYS_DB, VALUES_STORE, new Uint8Array(32).fill(1), profile + '/device');
        const values = await valueKeys(e.idb);
        await expect(askRemoval(e.idb, db, next)).rejects.toMatchObject({ cause: { reason: 'absent' }, known: { wrapping: null, registry: false } });
        expect(next.image()).toEqual(image); await expectUntouched(e, next, db, row, 0, values, []);
      }
      // A staged handle under another id: the namespace is not at zero keys.
      {
        const { e, db } = await stopped(stop), row = await db.profile(profile), next = restart(e), image = next.image();
        await idbGraceSlots(e.idb).slot(`${h.handlePrefix}/${namespace}/${'c'.repeat(32)}`).save({ handle: await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']), wrapped: h.marker });
        const handles = await graceKeys(e.idb);
        await expect(askRemoval(e.idb, db, next)).rejects.toMatchObject({ cause: { reason: 'not-empty' }, known: { wrapping: null, registry: false } });
        expect(next.image()).toEqual(image); await expectUntouched(e, next, db, row, 0, [], handles);
      }
    });

    it('a removing stamp over an image no removal leaves is refused: method and its reference go in one commit', async () => {
      const grace = (await stopped('keys')).e.image()!.grace;
      for (const [start, slots, reference, reason] of [['wrapping', { [stamp]: 'removing-v1' }, grace, 'unsupported-wrapping'], ['keys', { [stamp]: 'removing-v1', [method]: 'grace' }, null, 'absent']] as const) {
        const { e, db } = await stopped(start), row = await db.profile(profile), next = h.env();
        next.setImage({ revision: 'd'.repeat(32), slots, grace: reference });
        const image = next.image();
        await expect(askRemoval(e.idb, db, next)).rejects.toMatchObject({ cause: { reason }, known: { wrapping: null, registry: false } });
        expect(next.image()).toEqual(image); await expectUntouched(e, next, db, row, 0, [], []);
      }
    });

    for (const stop of ['keys', 'wrapping'] as const) it(`a removing stamp with a row of another reservation is refused, once the ${stop} had gone`, async () => {
      // Asked to remove another reservation than the row's.
      {
        const { e, db } = await stopped(stop), row = await db.profile(profile), next = restart(e), image = next.image();
        await expect(askRemoval(e.idb, db, next, OTHER_RESERVATION)).rejects.toMatchObject({ cause: { reason: 'invalid-context' }, known: { wrapping: null, registry: false } });
        expect(next.image()).toEqual(image); await expectUntouched(e, next, db, row, 0, [], []);
      }
      // The row is for another reservation than the removal that is under way: its shell names the first.
      {
        const { e } = await stopped(stop), db = await markedRow(e.idb, 'rm1:' + OTHER_RESERVATION), row = await db.profile(profile), next = restart(e), image = next.image();
        await expect(askRemoval(e.idb, db, next, OTHER_RESERVATION)).rejects.toMatchObject({ cause: { reason: 'changed-shell' }, known: { wrapping: null, registry: false } });
        expect(next.image()).toEqual(image); await expectUntouched(e, next, db, row, 0, [], []);
      }
      // A plain row, not marked for removal, under a removing stamp.
      {
        const { e } = await stopped(stop), db = await markedRow(e.idb, RESERVATION), row = await db.profile(profile), next = restart(e), image = next.image();
        await expect(askRemoval(e.idb, db, next)).rejects.toMatchObject({ cause: { reason: 'receipt-context' }, known: { wrapping: null, registry: false } });
        expect(next.image()).toEqual(image); await expectUntouched(e, next, db, row, 0, [], []);
      }
    });
  });
}

export function bindings(view: DeviceSetupNativeRemovalImageKeyView): DeviceSetupRemovalReceipt {
  return { v: 1, purpose: 'same-person-adult-device-setup-removal', profile, reservation: '12'.repeat(16), person: '34'.repeat(32), device: '56'.repeat(32), ceremony: '78'.repeat(16),
    bootstrapSha256: '9a'.repeat(32), keyManifestSha256: captureDeviceSetupRemovalManifest(view.manifest.filter(row => row.name !== 'device-setup:removal'), view.check).sha256,
    rawIdentitySha256: view.rawIdentitySha256, store: { origin: 'absent', commitment: deviceSetupRemovalAbsentStoreCommitment('56'.repeat(32)) } };
}
export function absentShell(body: DeviceSetupRemovalReceipt, cipher: Uint8Array): DeviceSetupAbsentRemovalShell {
  if (body.store.origin !== 'absent') throw new Error('absent fixture required');
  return { purpose: 'fathom-device-setup-removal-absent', version: 1, nativeVersion: 0, profile, reservation: body.reservation, person: body.person, device: body.device,
    bootstrapSha256: body.bootstrapSha256, keyManifestSha256: body.keyManifestSha256, receiptSha256: toHex(sha256(cipher)), imageSha256: body.store.commitment };
}
