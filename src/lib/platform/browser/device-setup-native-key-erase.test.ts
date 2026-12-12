import { IDBDatabase, IDBFactory, IDBKeyRange, IDBObjectStore, IDBTransaction } from 'fake-indexeddb';
import { sha256 } from '@noble/hashes/sha2.js';
import { afterEach, expect, it, vi } from 'vitest';
import { fromBase64, toBase64, toHex, utf8 } from '../../core/bytes';
import { inProcessLocks } from '../../core/ports';
import { eraseNativeDeviceSetupKeys, type DeviceSetupNativeKeyExpectation } from './device-setup-native-key-erase';
import { GRACE_STORE, KEYS_DB, VALUES_STORE } from './keystore-storage';

const profile = 'ab'.repeat(16), namespace = 'fathom-' + profile, other = 'cd'.repeat(16);
const connections: IDBDatabase[] = [];
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); for (const db of connections.splice(0)) db.close(); });
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
async function transaction(db: IDBDatabase, stores: string | string[], run: (tx: IDBTransaction) => void) {
  await new Promise<void>((resolve, reject) => { const tx = db.transaction(stores, 'readwrite'); tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error); run(tx); });
}
async function dump(db: IDBDatabase) {
  return new Promise<Record<string, unknown[]>>((resolve, reject) => {
    const rows: Record<string, unknown[]> = {}, tx = db.transaction([VALUES_STORE, GRACE_STORE]); tx.oncomplete = () => resolve(rows); tx.onabort = () => reject(tx.error);
    for (const name of [VALUES_STORE, GRACE_STORE]) { const cells: unknown[] = []; rows[name] = cells; const request = tx.objectStore(name).openCursor(); request.onsuccess = () => { const cursor = request.result; if (cursor) { cells.push([cursor.key, cursor.value]); cursor.continue(); } }; }
  });
}
async function grace(raw: Uint8Array, ivByte = 1) {
  const handle = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const iv = new Uint8Array(12).fill(ivByte), cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, handle, utf8(toHex(raw)) as BufferSource));
  const wrapped = new Uint8Array(12 + cipher.length); wrapped.set(iv); wrapped.set(cipher, 12); return { handle, wrapped: toBase64(wrapped) };
}
async function fixture(extraIndex = false) {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange); const factory = new IDBFactory(), raw = new Uint8Array(32).fill(7);
  const key = await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  const expected: DeviceSetupNativeKeyExpectation[] = [], values = new Map<string, Uint8Array>();
  for (const name of ['device', 'device-setup:bootstrap', 'device-setup:removal', 'meta']) {
    const iv = new Uint8Array(12).fill(expected.length + 2), cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8('fathom-keystore-v1|' + profile + '|' + name) as BufferSource }, key, utf8('protected ' + name) as BufferSource));
    const value = new Uint8Array(12 + cipher.length); value.set(iv); value.set(cipher, 12); values.set(name, value); expected.push({ name, cipherSha256: toHex(sha256(value)) });
  }
  const record = await grace(raw), db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = factory.open(KEYS_DB, 1); open.onupgradeneeded = () => { const store = open.result.createObjectStore(VALUES_STORE); if (extraIndex) store.createIndex('unknown', 'x'); open.result.createObjectStore(GRACE_STORE); };
    open.onsuccess = () => resolve(open.result); open.onerror = () => reject(open.error);
  }); connections.push(db);
  await transaction(db, [VALUES_STORE, GRACE_STORE], tx => {
    for (const [name, value] of values) tx.objectStore(VALUES_STORE).add(value, profile + '/' + name);
    tx.objectStore(VALUES_STORE).add(new Uint8Array([9]), other + '/untouched');
    tx.objectStore(GRACE_STORE).add(record, namespace); tx.objectStore(GRACE_STORE).add('foreign', 'fathom-' + other);
  });
  const known = vi.fn();
  const run = (check = () => {}, rows: readonly DeviceSetupNativeKeyExpectation[] = expected, bytes = raw) => eraseNativeDeviceSetupKeys({ db, profile, rawKey: bytes, expectedRows: rows, check, known });
  return { db, factory, raw, expected, values, record, known, run };
}
it('erases the exact protected prefix and actual grace atomically, preserving unrelated native data and caller key', async () => {
  const h = await fixture(), decrypt = vi.spyOn(crypto.subtle, 'decrypt'), remove = vi.spyOn(IDBObjectStore.prototype, 'delete'), clear = vi.spyOn(IDBObjectStore.prototype, 'clear'), close = vi.spyOn(h.db, 'close');
  await h.run(); expect(h.known).toHaveBeenCalledTimes(1); expect(decrypt).toHaveBeenCalledTimes(1); expect(remove).toHaveBeenCalledTimes(5); expect(clear).not.toHaveBeenCalled(); expect(close).not.toHaveBeenCalled();
  expect(h.raw).toEqual(new Uint8Array(32).fill(7)); expect(await dump(h.db)).toEqual({ values: [[other + '/untouched', new Uint8Array([9])]], grace: [['fathom-' + other, 'foreign']] });
});
for (const change of ['extra', 'missing', 'missing-last', 'changed', 'receipt-resealed', 'undefined'] as const) it('holds the complete prefix unchanged when actual rows are ' + change, async () => {
  const h = await fixture(); await transaction(h.db, VALUES_STORE, tx => {
    const store = tx.objectStore(VALUES_STORE);
    if (change === 'extra') store.put(new Uint8Array(28), profile + '/unknown');
    else if (change === 'missing' || change === 'missing-last') store.delete(profile + '/' + (change === 'missing' ? 'device' : 'meta'));
    else store.put(change === 'undefined' ? undefined : new Uint8Array(28), profile + '/' + (change === 'receipt-resealed' ? 'device-setup:removal' : 'device'));
  }); const before = await dump(h.db), remove = vi.spyOn(IDBObjectStore.prototype, 'delete'), decrypt = vi.spyOn(crypto.subtle, 'decrypt');
  await expect(h.run()).rejects.toMatchObject({ reason: 'changed-values' }); expect(h.known).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled(); expect(decrypt).not.toHaveBeenCalled(); expect(await dump(h.db)).toEqual(before);
});
it('commits the erase strictly: it is on disk before the removal that relies on it goes on, as the other strict writes are (14 §4)', async () => {
  const h = await fixture(), seen: unknown[] = [], original = IDBDatabase.prototype.transaction;
  vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, ...args: Parameters<typeof original>) { if (args[1] === 'readwrite') seen.push(args[2]); return original.apply(this, args); });
  await h.run(); expect(seen).toEqual([{ durability: 'strict' }]);
  expect((await dump(h.db))[VALUES_STORE]).toEqual([[other + '/untouched', new Uint8Array([9])]]);
});
it('rejects an unexpected key before fetching its hidden value', async () => {
  const h = await fixture(); await transaction(h.db, VALUES_STORE, tx => tx.objectStore(VALUES_STORE).put('hidden', profile + '/aaa-unknown'));
  const get = vi.spyOn(IDBObjectStore.prototype, 'get'); await expect(h.run()).rejects.toMatchObject({ reason: 'changed-values' });
  expect(get.mock.calls.some(([name]) => name === profile + '/aaa-unknown')).toBe(false);
});
for (const change of ['absent', 'undefined', 'wrong-key', 'invalid-base64', 'extra-field'] as const) it('holds native grace ' + change + ' without deleting values', async () => {
  const h = await fixture(), foreign = change === 'wrong-key' ? await grace(new Uint8Array(32).fill(9)) : null;
  await transaction(h.db, GRACE_STORE, tx => { const store = tx.objectStore(GRACE_STORE); if (change === 'absent') store.delete(namespace); else store.put(change === 'undefined' ? undefined : change === 'wrong-key' ? foreign : change === 'invalid-base64' ? { ...h.record, wrapped: '!'.repeat(124) } : { ...h.record, extra: true }, namespace); });
  const before = await dump(h.db), remove = vi.spyOn(IDBObjectStore.prototype, 'delete'); await expect(h.run()).rejects.toBeDefined(); expect(remove).not.toHaveBeenCalled(); expect(h.known).not.toHaveBeenCalled(); expect(await dump(h.db)).toEqual(before);
});
it('accepts replacement grace wrapping only when the actual native plaintext is the same held raw key', async () => {
  const h = await fixture(), replacement = await grace(h.raw, 11); await transaction(h.db, GRACE_STORE, tx => tx.objectStore(GRACE_STORE).put(replacement, namespace));
  const decrypt = vi.spyOn(crypto.subtle, 'decrypt'); await h.run(); expect(h.known).toHaveBeenCalledTimes(1); expect(decrypt.mock.calls[0]![1]).not.toBe(h.record.handle);
});
it('aborts and drains a genuine WebCrypto authentication-tag rejection under the active pump', async () => {
  const h = await fixture(), wrapped = fromBase64(h.record.wrapped); wrapped[wrapped.length - 1]! ^= 1;
  await transaction(h.db, GRACE_STORE, tx => tx.objectStore(GRACE_STORE).put({ ...h.record, wrapped: toBase64(wrapped) }, namespace));
  const before = await dump(h.db), decrypt = vi.spyOn(crypto.subtle, 'decrypt'), abort = vi.spyOn(IDBTransaction.prototype, 'abort'), remove = vi.spyOn(IDBObjectStore.prototype, 'delete');
  await expect(h.run()).rejects.toMatchObject({ name: 'OperationError' }); expect(decrypt).toHaveBeenCalledTimes(1); expect(abort).toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled(); expect(h.known).not.toHaveBeenCalled(); expect(await dump(h.db)).toEqual(before);
});
for (const shape of ['AES128', 'extractable', 'decrypt-only'] as const) it('holds an unsupported actual native grace handle ' + shape + ' before crypto', async () => {
  const h = await fixture(), material = new Uint8Array(shape === 'AES128' ? 16 : 32).fill(3);
  const encrypt = await crypto.subtle.importKey('raw', material, { name: 'AES-GCM' }, false, ['encrypt']);
  const handle = await crypto.subtle.importKey('raw', material, { name: 'AES-GCM' }, shape === 'extractable', shape === 'decrypt-only' ? ['decrypt'] : ['encrypt', 'decrypt']);
  const iv = new Uint8Array(12).fill(11), cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, encrypt, utf8(toHex(h.raw)) as BufferSource)), wrapped = new Uint8Array(12 + cipher.length); wrapped.set(iv); wrapped.set(cipher, 12);
  await transaction(h.db, GRACE_STORE, tx => tx.objectStore(GRACE_STORE).put({ handle, wrapped: toBase64(wrapped) }, namespace));
  const before = await dump(h.db), decrypt = vi.spyOn(crypto.subtle, 'decrypt'), remove = vi.spyOn(IDBObjectStore.prototype, 'delete');
  await expect(h.run()).rejects.toMatchObject({ reason: 'changed-grace' }); expect(decrypt).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled(); expect(h.known).not.toHaveBeenCalled(); expect(await dump(h.db)).toEqual(before);
});
it('keeps the actual RW transaction active while genuine grace decrypt is delayed', async () => {
  const h = await fixture(), entered = deferred(), release = deferred(), progressed = deferred(), actual = crypto.subtle.decrypt.bind(crypto.subtle), originalCount = IDBObjectStore.prototype.count;
  let pumps = 0, late!: ArrayBuffer, settled = false, writerDone = false;
  vi.spyOn(crypto.subtle, 'decrypt').mockImplementation(async (...args) => { late = await actual(...args); entered.resolve(); await release.promise; return late; });
  vi.spyOn(IDBObjectStore.prototype, 'count').mockImplementation(function (this: IDBObjectStore, query?: IDBValidKey | IDBKeyRange) {
    if (this.name === GRACE_STORE) { expect(query).toBe(namespace); if (++pumps === 8) progressed.resolve(); }
    return originalCount.call(this, query);
  });
  const running = h.run(); void running.then(() => { settled = true; }, () => { settled = true; });
  let writer!: Promise<void>;
  try {
    await entered.promise; writer = transaction(h.db, GRACE_STORE, tx => tx.objectStore(GRACE_STORE).put('later', 'fathom-' + other)).then(() => { writerDone = true; });
    await progressed.promise; expect(settled).toBe(false); expect(writerDone).toBe(false); expect(h.known).not.toHaveBeenCalled();
  } finally { release.resolve(); }
  await running; await writer; expect(pumps).toBeGreaterThanOrEqual(8); expect(new Uint8Array(late)).toEqual(new Uint8Array(64)); expect(h.known).toHaveBeenCalledTimes(1);
});
it('awaits both actual abort and late crypto, retaining caller writers until plaintext is wiped', async () => {
  const h = await fixture(), entered = deferred(), release = deferred(), aborted = deferred(), actual = crypto.subtle.decrypt.bind(crypto.subtle), transaction = h.db.transaction.bind(h.db);
  const locks = inProcessLocks(); let cancelled = false, settled = false, late!: ArrayBuffer;
  vi.spyOn(crypto.subtle, 'decrypt').mockImplementation(async (...args) => { late = await actual(...args); entered.resolve(); await release.promise; return late; });
  vi.spyOn(h.db, 'transaction').mockImplementation(((...args: Parameters<typeof h.db.transaction>) => { const tx = transaction(...args); tx.addEventListener('abort', () => aborted.resolve()); return tx; }) as typeof h.db.transaction);
  const abort = vi.spyOn(IDBTransaction.prototype, 'abort'); let terminalAborts = -1;
  const running = locks.withLock('retained-owner', () => h.run(() => { if (cancelled) throw false; })); void running.then(() => { settled = true; }, () => { settled = true; });
  try {
    await entered.promise; cancelled = true; await aborted.promise;
    // A later native terminal outlives the abort microtasks. A single microtask probe
    // could check the lock before an incorrectly undrained owner had released it.
    await dump(h.db); terminalAborts = abort.mock.calls.length;
    expect(settled).toBe(false); expect(await locks.tryHold('retained-owner')).toBeNull(); expect(h.known).not.toHaveBeenCalled();
  }
  finally { release.resolve(); }
  await expect(running).rejects.toBe(false); expect(abort.mock.calls).toHaveLength(terminalAborts); expect(new Uint8Array(late)).toEqual(new Uint8Array(64)); expect((await dump(h.db)).values).toHaveLength(5); const held = await locks.tryHold('retained-owner'); expect(held).not.toBeNull(); held!.release();
});
it('bounds every actual keepalive request, aborts at the shared budget, and still waits for late crypto', async () => {
  const h = await fixture(), entered = deferred(), release = deferred(), terminal = deferred(), actual = crypto.subtle.decrypt.bind(crypto.subtle), transaction = h.db.transaction.bind(h.db), originalCount = IDBObjectStore.prototype.count;
  let late!: ArrayBuffer, settled = false, terminalAborts = -1, terminalKind = '', countCalls = 0;
  vi.spyOn(crypto.subtle, 'decrypt').mockImplementation(async (...args) => { late = await actual(...args); entered.resolve(); await release.promise; return late; });
  vi.spyOn(h.db, 'transaction').mockImplementation(((...args: Parameters<typeof h.db.transaction>) => { const tx = transaction(...args); if (tx.mode === 'readwrite') for (const kind of ['abort', 'complete']) tx.addEventListener(kind, () => { terminalKind = kind; terminal.resolve(); }); return tx; }) as typeof h.db.transaction);
  const count = vi.spyOn(IDBObjectStore.prototype, 'count').mockImplementation(function (this: IDBObjectStore, query?: IDBValidKey | IDBKeyRange) { if (++countCalls > 65536) release.resolve(); return originalCount.call(this, query); });
  const remove = vi.spyOn(IDBObjectStore.prototype, 'delete'), abort = vi.spyOn(IDBTransaction.prototype, 'abort');
  const running = h.run(); void running.then(() => { settled = true; }, () => { settled = true; });
  try { await entered.promise; await terminal.promise; await dump(h.db); terminalAborts = abort.mock.calls.length; expect(terminalKind).toBe('abort'); expect(settled).toBe(false); expect(remove).not.toHaveBeenCalled(); expect(count.mock.calls.length).toBeLessThanOrEqual(65536); expect(count.mock.calls.every(([query]) => query === namespace)).toBe(true); }
  finally { release.resolve(); }
  await expect(running).rejects.toMatchObject({ reason: 'scope-too-large' }); expect(abort.mock.calls).toHaveLength(terminalAborts); expect(new Uint8Array(late)).toEqual(new Uint8Array(64)); expect(h.known).not.toHaveBeenCalled(); expect((await dump(h.db)).values).toHaveLength(5);
});
it('also retains caller ownership when real crypto settles before delayed native terminal delivery', async () => {
  const h = await fixture(), cryptoDone = deferred(), nativeEnded = deferred(), deliverTerminal = deferred(), actual = crypto.subtle.decrypt.bind(crypto.subtle), transaction = h.db.transaction.bind(h.db), locks = inProcessLocks();
  let cancelled = false, settled = false, late!: ArrayBuffer;
  vi.spyOn(crypto.subtle, 'decrypt').mockImplementation((...args) => { const pending = actual(...args); cancelled = true; return pending.then(output => { late = output; cryptoDone.resolve(); return output; }); });
  vi.spyOn(h.db, 'transaction').mockImplementation(((...args: Parameters<typeof h.db.transaction>) => {
    const tx = transaction(...args); let handler: ((this: IDBTransaction, event: Event) => unknown) | null = null;
    Object.defineProperty(tx, 'onabort', { configurable: true, get() { return null; }, set(value: typeof handler) { handler = value; } });
    tx.addEventListener('abort', event => { nativeEnded.resolve(); void deliverTerminal.promise.then(() => { handler!.call(tx, event); }); }); return tx;
  }) as typeof h.db.transaction);
  const running = locks.withLock('retained-owner', () => h.run(() => { if (cancelled) throw false; })); void running.then(() => { settled = true; }, () => { settled = true; });
  try { await Promise.all([cryptoDone.promise, nativeEnded.promise]); await Promise.resolve(); await Promise.resolve(); expect(settled).toBe(false); expect(await locks.tryHold('retained-owner')).toBeNull(); expect(h.known).not.toHaveBeenCalled(); }
  finally { deliverTerminal.resolve(); }
  await expect(running).rejects.toBe(false); expect(new Uint8Array(late)).toEqual(new Uint8Array(64)); const held = await locks.tryHold('retained-owner'); expect(held).not.toBeNull(); held!.release();
});
for (const stage of ['second-value', 'grace'] as const) it('rolls all deletes back after actual dispatch throws at ' + stage, async () => {
  const h = await fixture(), before = await dump(h.db), original = IDBObjectStore.prototype.delete; let deletes = 0;
  vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (this: IDBObjectStore, name: IDBValidKey | IDBKeyRange) {
    const actual = original.call(this, name); if ((stage === 'second-value' && ++deletes === 2) || (stage === 'grace' && this.name === GRACE_STORE)) throw 0; return actual;
  }); await expect(h.run()).rejects.toBe(0); expect(h.known).not.toHaveBeenCalled(); expect(await dump(h.db)).toEqual(before);
});
it('explicitly aborts all deletes after a native request error whose default abort is prevented', async () => {
  const h = await fixture(), before = await dump(h.db), original = IDBObjectStore.prototype.delete; let injected = false, prevented = 0;
  vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (this: IDBObjectStore, name: IDBValidKey | IDBKeyRange) {
    if (!injected && this.name === VALUES_STORE) {
      injected = true; const actual = this.add(new Uint8Array(28), profile + '/device'); actual.addEventListener('error', event => { prevented++; event.preventDefault(); }); return actual as unknown as IDBRequest<undefined>;
    }
    return original.call(this, name);
  });
  await expect(h.run()).rejects.toMatchObject({ name: 'ConstraintError' }); expect(prevented).toBe(1); expect(h.known).not.toHaveBeenCalled(); expect(await dump(h.db)).toEqual(before);
});
it('never credits a failed intended delete even if its native error and explicit abort are both prevented', async () => {
  const h = await fixture(), original = IDBObjectStore.prototype.delete; let injected = false;
  vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (this: IDBObjectStore, name: IDBValidKey | IDBKeyRange) {
    if (!injected && this.name === VALUES_STORE) {
      injected = true; const actual = this.add(new Uint8Array(28), profile + '/device'); actual.addEventListener('error', event => event.preventDefault()); return actual as unknown as IDBRequest<undefined>;
    }
    return original.call(this, name);
  }); vi.spyOn(IDBTransaction.prototype, 'abort').mockImplementation(() => { throw new Error('injected abort failure'); });
  await expect(h.run()).rejects.toMatchObject({ name: 'ConstraintError' }); expect(h.known).not.toHaveBeenCalled();
});
it('checks cancellation after the actual native delete getter and dispatches no delete', async () => {
  const h = await fixture(), before = await dump(h.db), descriptor = Object.getOwnPropertyDescriptor(IDBObjectStore.prototype, 'delete')!, actual = descriptor.value as typeof IDBObjectStore.prototype.delete;
  let cancelled = false, dispatches = 0;
  try {
    Object.defineProperty(IDBObjectStore.prototype, 'delete', { configurable: true, get() { cancelled = true; return function (this: IDBObjectStore, key: IDBValidKey | IDBKeyRange) { dispatches++; return actual.call(this, key); }; } });
    await expect(h.run(() => { if (cancelled) throw 0; })).rejects.toBe(0);
  } finally { Object.defineProperty(IDBObjectStore.prototype, 'delete', descriptor); }
  expect(dispatches).toBe(0); expect(h.known).not.toHaveBeenCalled(); expect(await dump(h.db)).toEqual(before);
});
it('owns a crypto drain before a decrypt getter cancels without dispatching actual crypto', async () => {
  const h = await fixture(), before = await dump(h.db), subtle = crypto.subtle, descriptor = Object.getOwnPropertyDescriptor(subtle, 'decrypt'), actual = subtle.decrypt.bind(subtle);
  let cancelled = false, dispatches = 0;
  try {
    Object.defineProperty(subtle, 'decrypt', { configurable: true, get() { cancelled = true; return (...args: Parameters<typeof subtle.decrypt>) => { dispatches++; return actual(...args); }; } });
    await expect(h.run(() => { if (cancelled) throw false; })).rejects.toBe(false);
  } finally { if (descriptor) Object.defineProperty(subtle, 'decrypt', descriptor); else Reflect.deleteProperty(subtle, 'decrypt'); }
  expect(dispatches).toBe(0); expect(h.known).not.toHaveBeenCalled(); expect(await dump(h.db)).toEqual(before);
});
it('credits actual complete before cancellation from an earlier native completion listener', async () => {
  const h = await fixture(), original = h.db.transaction.bind(h.db); let cancelled = false;
  vi.spyOn(h.db, 'transaction').mockImplementation(((...args: Parameters<typeof h.db.transaction>) => {
    const tx = original(...args); if (tx.mode === 'readwrite') tx.addEventListener('complete', () => { cancelled = true; }); return tx;
  }) as typeof h.db.transaction);
  await expect(h.run(() => { if (cancelled) throw false; })).rejects.toBe(false); expect(h.known).toHaveBeenCalledTimes(1); expect((await dump(h.db)).values).toHaveLength(1);
});
it('credits every actual successful delete before a late guard failure when explicit abort throws', async () => {
  const h = await fixture(), original = IDBObjectStore.prototype.delete; let dispatched = 0, cancelled = false;
  vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (this: IDBObjectStore, name: IDBValidKey | IDBKeyRange) {
    const actual = original.call(this, name); if (++dispatched === 5) actual.addEventListener('success', () => { cancelled = true; }); return actual;
  }); vi.spyOn(IDBTransaction.prototype, 'abort').mockImplementation(() => { throw new Error('injected abort failure'); });
  await expect(h.run(() => { if (cancelled) throw 0; })).rejects.toBe(0); expect(h.known).toHaveBeenCalledTimes(1); expect((await dump(h.db)).values).toHaveLength(1);
});
it('preserves a falsy known-effect callback failure after actual full erasure', async () => {
  const h = await fixture(); h.known.mockImplementation(() => { throw 0; }); await expect(h.run()).rejects.toBe(0); expect((await dump(h.db)).values).toHaveLength(1);
});
it('preserves the first falsy known failure through a later secret-cleanup exception', async () => {
  const h = await fixture(), fill = Uint8Array.prototype.fill; h.known.mockImplementation(() => { throw 0; });
  vi.spyOn(Uint8Array.prototype, 'fill').mockImplementation(function (this: Uint8Array, value: number, start?: number, end?: number) { const result = fill.call(this, value, start, end); if (this.length === 32 && this !== h.raw) throw new Error('later cleanup failure'); return result; });
  await expect(h.run()).rejects.toBe(0); expect(h.known).toHaveBeenCalledTimes(1); expect((await dump(h.db)).values).toHaveLength(1);
});
it('checks the final public handoff after cancellation queued by actual owned-key wiping', async () => {
  const h = await fixture(), fill = Uint8Array.prototype.fill; let cancelled = false;
  vi.spyOn(Uint8Array.prototype, 'fill').mockImplementation(function (this: Uint8Array, value: number, start?: number, end?: number) { const result = fill.call(this, value, start, end); if (this.length === 32 && this !== h.raw) queueMicrotask(() => { cancelled = true; }); return result; });
  await expect(h.run(() => { if (cancelled) throw false; })).rejects.toBe(false); expect(h.known).toHaveBeenCalledTimes(1); expect((await dump(h.db)).values).toHaveLength(1);
});
it('rejects unknown native indexes before any key read or crypto', async () => {
  const h = await fixture(true), get = vi.spyOn(IDBObjectStore.prototype, 'get'), decrypt = vi.spyOn(crypto.subtle, 'decrypt'); await expect(h.run()).rejects.toMatchObject({ reason: 'unsupported-schema' }); expect(get).not.toHaveBeenCalled(); expect(decrypt).not.toHaveBeenCalled();
});
for (const shape of ['wrong-db', 'native2', 'extra-store', 'missing-grace', 'inline-values', 'auto-values', 'indexed-grace'] as const) it('holds unsupported native key schema ' + shape + ' before protected value reads', async () => {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange); const factory = new IDBFactory(), db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = factory.open(shape === 'wrong-db' ? 'foreign-keys' : KEYS_DB, shape === 'native2' ? 2 : 1);
    open.onupgradeneeded = () => {
      open.result.createObjectStore(VALUES_STORE, shape === 'inline-values' ? { keyPath: 'name' } : shape === 'auto-values' ? { autoIncrement: true } : {});
      if (shape !== 'missing-grace') { const store = open.result.createObjectStore(GRACE_STORE); if (shape === 'indexed-grace') store.createIndex('unknown', 'x'); }
      if (shape === 'extra-store') open.result.createObjectStore('unknown');
    }; open.onsuccess = () => resolve(open.result); open.onerror = () => reject(open.error);
  }); connections.push(db);
  const get = vi.spyOn(IDBObjectStore.prototype, 'get'), remove = vi.spyOn(IDBObjectStore.prototype, 'delete'), decrypt = vi.spyOn(crypto.subtle, 'decrypt'), known = vi.fn();
  await expect(eraseNativeDeviceSetupKeys({ db, profile, rawKey: new Uint8Array(32).fill(7), expectedRows: [{ name: 'device', cipherSha256: 'f'.repeat(64) }], check() {}, known })).rejects.toMatchObject({ reason: 'unsupported-schema' });
  expect(get).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled(); expect(decrypt).not.toHaveBeenCalled(); expect(known).not.toHaveBeenCalled();
});
for (const invalid of ['empty', 'duplicate', 'unsorted', 'bad-hash', 'hash-newline', 'name-surrogate', 'name-long'] as const) it('captures bounded canonical expectations before native transaction: ' + invalid, async () => {
  const h = await fixture(), rows = h.expected.map(row => ({ ...row }));
  if (invalid === 'empty') rows.length = 0;
  else if (invalid === 'duplicate') rows[1] = { ...rows[0]! };
  else if (invalid === 'unsorted') rows.reverse();
  else if (invalid === 'bad-hash') rows[0]!.cipherSha256 = 'f'.repeat(63);
  else if (invalid === 'hash-newline') rows[0]!.cipherSha256 += '\n';
  else rows[0]!.name = invalid === 'name-surrogate' ? '\ud800' : 'x'.repeat(1025);
  const tx = vi.spyOn(h.db, 'transaction'); await expect(h.run(() => {}, rows)).rejects.toMatchObject({ reason: 'invalid-context' }); expect(tx).not.toHaveBeenCalled();
});
it('refuses an otherwise canonical 8193-row caller image before native transaction', async () => {
  const h = await fixture(), rows = Array.from({ length: 8193 }, (_, index) => ({ name: 'a' + String(index).padStart(5, '0'), cipherSha256: 'f'.repeat(64) })), tx = vi.spyOn(h.db, 'transaction');
  await expect(h.run(() => {}, rows)).rejects.toMatchObject({ reason: 'invalid-context' }); expect(tx).not.toHaveBeenCalled();
});
it('bounds inherited enumeration visits before accepting caller expectation data', async () => {
  const h = await fixture(), target = { ...h.expected[0]! }, inherited = Object.fromEntries(Array.from({ length: 8193 }, (_, index) => ['inherited' + index, true])); let checks = 0;
  const pair = new Proxy(target, { ownKeys(value) { Object.setPrototypeOf(value, inherited); return Reflect.ownKeys(value); } }); const rows = [pair, ...h.expected.slice(1)];
  const tx = vi.spyOn(h.db, 'transaction'); await expect(h.run(() => { checks++; }, rows)).rejects.toMatchObject({ reason: 'invalid-context' }); expect(checks).toBeLessThan(80); expect(tx).not.toHaveBeenCalled();
});
for (const field of ['name', 'cipherSha256']) it('rejects a caller expectation getter without invoking it: ' + field, async () => {
  const h = await fixture(), rows = h.expected.map(row => ({ ...row })), getter = vi.fn(() => field === 'name' ? 'device' : h.expected[0]!.cipherSha256);
  Object.defineProperty(rows[0], field, { enumerable: true, get: getter }); const tx = vi.spyOn(h.db, 'transaction'); await expect(h.run(() => {}, rows)).rejects.toMatchObject({ reason: 'invalid-context' }); expect(getter).not.toHaveBeenCalled(); expect(tx).not.toHaveBeenCalled();
});
it('rejects an expectation-array element getter without invoking it or opening a native transaction', async () => {
  const h = await fixture(), getter = vi.fn(() => h.expected[0]); Object.defineProperty(h.expected, '0', { enumerable: true, get: getter }); const tx = vi.spyOn(h.db, 'transaction');
  await expect(h.run()).rejects.toMatchObject({ reason: 'invalid-context' }); expect(getter).not.toHaveBeenCalled(); expect(tx).not.toHaveBeenCalled();
});
for (const bytes of [new Uint8Array(31), new Uint8Array(33), new Uint8Array(40).subarray(4, 36)]) it('rejects malformed intrinsic raw key shape before native transaction', async () => {
  const h = await fixture(), tx = vi.spyOn(h.db, 'transaction'); await expect(h.run(() => {}, h.expected, bytes)).rejects.toMatchObject({ reason: 'invalid-context' }); expect(tx).not.toHaveBeenCalled();
});
it('owns expected primitives and raw key before an actual queued transaction can start', async () => {
  const h = await fixture(), rows = h.expected.map(row => ({ ...row })), original = h.db.transaction.bind(h.db); let mutated = false;
  vi.spyOn(h.db, 'transaction').mockImplementation(((...args: Parameters<typeof h.db.transaction>) => {
    const tx = original(...args); if (tx.mode === 'readwrite' && !mutated) { mutated = true; rows[0]!.cipherSha256 = 'f'.repeat(64); h.raw.fill(9); } return tx;
  }) as typeof h.db.transaction);
  await h.run(() => {}, rows); expect(mutated).toBe(true); expect(h.known).toHaveBeenCalledTimes(1);
});
it('retains the original expected image when an older native writer changes both actual row and caller expectation', async () => {
  const h = await fixture(), foreign = new Uint8Array(32).fill(9), foreignSha256 = toHex(sha256(foreign)); let running!: Promise<void>;
  await transaction(h.db, VALUES_STORE, tx => {
    const store = tx.objectStore(VALUES_STORE), request = store.get(profile + '/device'); request.onsuccess = () => {
      running = h.run(); void running.catch(() => {});
      store.put(foreign, profile + '/device'); h.expected[0] = { name: 'device', cipherSha256: foreignSha256 };
    };
  });
  const remove = vi.spyOn(IDBObjectStore.prototype, 'delete'); await expect(running).rejects.toMatchObject({ reason: 'changed-values' }); expect(remove).not.toHaveBeenCalled(); expect(h.known).not.toHaveBeenCalled();
  expect((await dump(h.db)).values).toContainEqual([profile + '/device', foreign]);
});
it('includes the whole string prefix beyond U+FFFF in its exact native range', async () => {
  const h = await fixture(); await transaction(h.db, VALUES_STORE, tx => tx.objectStore(VALUES_STORE).put('unproved', profile + '/\uffffextra'));
  const remove = vi.spyOn(IDBObjectStore.prototype, 'delete'), get = vi.spyOn(IDBObjectStore.prototype, 'get'); await expect(h.run()).rejects.toMatchObject({ reason: 'changed-values' }); expect(remove).not.toHaveBeenCalled(); expect(get.mock.calls.some(([name]) => name === profile + '/\uffffextra')).toBe(false);
});
it('bounds aggregate actual ciphertext before making an additional owned copy', async () => {
  const h = await fixture(), large = new Uint8Array(4 * 1024 * 1024 + 1), digest = toHex(sha256(large));
  await transaction(h.db, VALUES_STORE, tx => { for (const row of h.expected.slice(0, 2)) tx.objectStore(VALUES_STORE).put(large, profile + '/' + row.name); });
  for (let index = 0; index < 2; index++) h.expected[index] = { name: h.expected[index]!.name, cipherSha256: digest };
  const decrypt = vi.spyOn(crypto.subtle, 'decrypt'), remove = vi.spyOn(IDBObjectStore.prototype, 'delete'); await expect(h.run()).rejects.toMatchObject({ reason: 'changed-values' }); expect(decrypt).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled();
});
it('wipes the intrinsic owned raw key when later expectation capture fails without consulting its getter', async () => {
  const h = await fixture(), rows = h.expected.map(row => ({ ...row })), getter = vi.fn(() => 'device'), fill = Uint8Array.prototype.fill, wiped: Uint8Array[] = [];
  Object.defineProperty(rows[0], 'name', { enumerable: true, get: getter });
  vi.spyOn(Uint8Array.prototype, 'fill').mockImplementation(function (this: Uint8Array, value: number, start?: number, end?: number) { if (this.length === 32 && this.every(byte => byte === 7)) wiped.push(this); return fill.call(this, value, start, end); });
  await expect(h.run(() => {}, rows)).rejects.toMatchObject({ reason: 'invalid-context' }); expect(getter).not.toHaveBeenCalled(); expect(wiped).toHaveLength(1); expect(wiped[0]).not.toBe(h.raw); expect(wiped[0]).toEqual(new Uint8Array(32)); expect(h.raw).toEqual(new Uint8Array(32).fill(7));
});
it('uses intrinsic raw key ownership despite hostile own length, slice and fill properties', async () => {
  const h = await fixture(), hostile = vi.fn(() => { throw new Error('caller property used'); });
  Object.defineProperties(h.raw, { length: { get: hostile }, slice: { value: hostile }, fill: { value: hostile } });
  await h.run(); expect(hostile).not.toHaveBeenCalled(); expect(Uint8Array.prototype.every.call(h.raw, (byte: number) => byte === 7)).toBe(true); expect(h.known).toHaveBeenCalledTimes(1);
});
it('refuses a stored ciphertext view with hidden backing even when visible bytes have the expected digest', async () => {
  const h = await fixture(), visible = h.values.get('device')!, backing = new Uint8Array(visible.length + 8), view = backing.subarray(4, visible.length + 4); view.set(visible);
  await transaction(h.db, VALUES_STORE, tx => tx.objectStore(VALUES_STORE).put(view, profile + '/device')); const decrypt = vi.spyOn(crypto.subtle, 'decrypt'), remove = vi.spyOn(IDBObjectStore.prototype, 'delete');
  await expect(h.run()).rejects.toMatchObject({ reason: 'changed-values' }); expect(decrypt).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled();
});
it('does not treat an already-empty native prefix and grace as removal proof', async () => {
  const h = await fixture(); await h.run(); h.known.mockClear(); await expect(h.run()).rejects.toMatchObject({ reason: 'changed-values' }); expect(h.known).not.toHaveBeenCalled();
});
