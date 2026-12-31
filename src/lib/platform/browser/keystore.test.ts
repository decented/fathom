import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { Keystore, type WebAuthnProvider } from 'keystore-kit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { utf8 } from '../../core/bytes';
import { inProcessLocks, type Locks } from '../../core/ports';
import { fathomKeystoreStorage, memoryGraceSlots, openKeysDb, type GraceSlots, type StringSlots } from './keystore-storage';
import { NONCE_BYTES, openValue, profileKeystoreConfig, profileKeyStore, profileNamespace, sealValue, type ProfileKeyStore } from './keystore';
import { keyProbe } from '../../ui/shell/controller';

// Test PINs are 123456 (project rule); other values appear only for wrong-PIN cases.
const PIN = '123456';
// A passphrase fixture: 10 or more characters (15 §4).
const PASS = 'correct horse battery';
const RP = { rpId: 'fathom.test', rpName: 'Fathom' };

/** Hooks run before a grace-slot operation: they may wait or throw. Tests set them to stage a failure or a pause. */
interface Faults {
  graceGet?: () => Promise<void>;
  graceSave?: () => Promise<void>;
  graceClear?: () => Promise<void>;
}

interface Env {
  idb: IDBFactory;
  strings: StringSlots & { map: Map<string, string> };
  grace: GraceSlots;
  locks: Locks;
  /** Lock names asked for, in order. */
  lockNames: string[];
  faults: Faults;
  /** A page load: a new KeyStore over the same storage, with nothing in memory. `keystore` is a second view of the same slots. */
  open(profileId: string, webauthn?: WebAuthnProvider): { store: ProfileKeyStore; keystore: Keystore };
}

function env(): Env {
  const map = new Map<string, string>();
  const strings = { map, getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v), removeItem: (k: string) => void map.delete(k) };
  const idb = new IDBFactory();
  const faults: Faults = {};
  const inner = memoryGraceSlots();
  const grace: GraceSlots = {
    slot(ns) {
      const s = inner.slot(ns);
      return {
        save: async (r) => (await faults.graceSave?.(), s.save(r)),
        get: async () => (await faults.graceGet?.(), s.get()),
        clear: async () => (await faults.graceClear?.(), s.clear()),
      };
    },
  };
  const real = inProcessLocks();
  const lockNames: string[] = [];
  const locks: Locks = { withLock: (n, f) => (lockNames.push(n), real.withLock(n, f)), tryHold: (n) => real.tryHold(n) };
  return {
    idb,
    strings,
    grace,
    locks,
    lockNames,
    faults,
    open(profileId, webauthn) {
      const keystore = new Keystore(fathomKeystoreStorage({ namespace: profileNamespace(profileId), strings, grace }), profileKeystoreConfig(profileId, RP), webauthn);
      return { store: profileKeyStore({ idb, profileId, strings, grace, locks, rp: RP, webauthn }), keystore };
    },
  };
}

async function unlocked(e: Env, id = 'p1'): Promise<{ store: ProfileKeyStore; keystore: Keystore }> {
  const k = e.open(id);
  expect(await k.store.unlockGrace()).toBe(true);
  return k;
}

/** Every row of `fathom-keys`, read straight from IndexedDB: key -> stored bytes. */
async function rows(idb: IDBFactory): Promise<Map<string, Uint8Array>> {
  const db = await openKeysDb(idb);
  const store = db.transaction('values', 'readonly').objectStore('values');
  const keys = await new Promise<IDBValidKey[]>((resolve) => (store.getAllKeys().onsuccess = (ev) => resolve((ev.target as IDBRequest<IDBValidKey[]>).result)));
  const vals = await new Promise<Uint8Array[]>((resolve) => (store.getAll().onsuccess = (ev) => resolve((ev.target as IDBRequest<Uint8Array[]>).result)));
  db.close();
  return new Map(keys.map((k, i) => [String(k), vals[i]!]));
}

async function writeRow(idb: IDBFactory, rowKey: string, bytes: Uint8Array): Promise<void> {
  const db = await openKeysDb(idb);
  const tx = db.transaction('values', 'readwrite');
  tx.objectStore('values').put(bytes, rowKey);
  await new Promise<void>((resolve) => (tx.oncomplete = () => resolve()));
  db.close();
}

async function errorName(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return (e as Error).name;
  }
  return 'no error';
}

const bytes = (...n: number[]): Uint8Array => Uint8Array.from(n);

afterEach(() => vi.restoreAllMocks());

describe('profileKeyStore sealing (spec 14 §3)', () => {
  it('a fresh profile is locked: get, put and delete throw an error named Locked', async () => {
    const { store } = env().open('p1');
    expect(store.isLocked()).toBe(true);
    expect(await errorName(store.get('device'))).toBe('Locked');
    expect(await errorName(store.put('device', bytes(1)))).toBe('Locked');
    expect(await errorName(store.delete('device'))).toBe('Locked');
  });

  it('round-trips values, returns null for an absent name and a copy each time, and deletes', async () => {
    const { store } = await unlocked(env());
    expect(await store.get('device')).toBeNull();
    await store.put('device', bytes(1, 2, 3));
    const a = await store.get('device');
    expect(a).toEqual(bytes(1, 2, 3));
    a![0] = 99;
    expect(await store.get('device')).toEqual(bytes(1, 2, 3));
    await store.put('device', bytes());
    expect(await store.get('device')).toEqual(bytes());
    await store.delete('device');
    expect(await store.get('device')).toBeNull();
  });

  it('keeps values and the profile key across a page load in grace mode', async () => {
    const e = env();
    const first = await unlocked(e);
    await first.store.put('signer', bytes(7, 7));
    const second = e.open('p1');
    expect(second.store.isLocked()).toBe(true);
    expect(await second.store.unlockGrace()).toBe(true);
    expect(await second.store.get('signer')).toEqual(bytes(7, 7));
  });

  it('commits a whole protected epoch capsule only after transaction completion and preserves the old capsule on abort after request success', async () => {
    const e = env(), { store } = await unlocked(e), name = 'epoch-set:' + 'ab'.repeat(16), rowName = 'p1/' + name;
    const capsule = (n: number) => utf8(JSON.stringify({ v: 1, familyId: '11'.repeat(16), recipientPerson: '22'.repeat(32), vaultOwner: '33'.repeat(32), vaultId: '44'.repeat(16), tierId: 'ab'.repeat(16), tierClass: 'family',
      epochs: Object.fromEntries(Array.from({ length: n }, (_, i) => [`e${i + 1}-12345678`, '55'.repeat(32)])),
      receipt: { record: '66'.repeat(32), recipientBinding: '77'.repeat(32), senderBinding: '88'.repeat(32), sender: '99'.repeat(32), outer: 'aa'.repeat(32) } }));
    const old = capsule(1), next = capsule(256); await store.put(name, old);
    const previous = (await rows(e.idb)).get(rowName)!;
    expect(new TextDecoder().decode(previous)).not.toContain('recipientPerson');
    const actual = IDBObjectStore.prototype.put; let abort = true, requestSuccess = false, complete = false, settled = false;
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value: unknown, key?: IDBValidKey) {
      const request = actual.call(this, value, key);
      if (key === rowName) {
        this.transaction.addEventListener('complete', () => { complete = true; });
        request.addEventListener('success', () => { requestSuccess = true; expect(settled).toBe(false); if (abort) this.transaction.abort(); });
      }
      return request;
    });
    const rejected = store.put(name, next).finally(() => { settled = true; });
    await expect(rejected).rejects.toThrow(); expect(requestSuccess).toBe(true); expect(complete).toBe(false);
    expect((await rows(e.idb)).get(rowName)).toEqual(previous); expect(await store.get(name)).toEqual(old);
    abort = false; requestSuccess = false; complete = false; settled = false;
    await store.put(name, next).finally(() => { settled = true; }); expect(requestSuccess).toBe(true); expect(complete).toBe(true);
    store.lock(); const reopened = await unlocked(e); expect(await reopened.store.get(name)).toEqual(next);
    const protectedRow = (await rows(e.idb)).get(rowName)!; expect(protectedRow.length).toBe(next.length + NONCE_BYTES + 16);
    await writeRow(e.idb, 'p1/epoch-set:' + 'cd'.repeat(16), protectedRow);
    await expect(reopened.store.get('epoch-set:' + 'cd'.repeat(16))).rejects.toThrow();
    old.fill(0); next.fill(0); reopened.store.lock();
  });

  it('seals as nonce[12] || AES-256-GCM(ciphertext || tag[16]) with AAD fathom-keystore-v1|<profile>|<name>, under a fresh nonce each put', async () => {
    const e = env();
    const { store, keystore } = await unlocked(e);
    const value = utf8('secret value');
    await store.put('root:v1', value);
    await store.put('root:v1', value);
    const row1 = (await rows(e.idb)).get('p1/root:v1')!;
    expect(row1.length).toBe(NONCE_BYTES + value.length + 16);
    await store.put('root:v1', value);
    const row2 = (await rows(e.idb)).get('p1/root:v1')!;
    expect(Array.from(row2.subarray(0, NONCE_BYTES))).not.toEqual(Array.from(row1.subarray(0, NONCE_BYTES)));
    expect(Array.from(row2.subarray(NONCE_BYTES))).not.toEqual(Array.from(row1.subarray(NONCE_BYTES)));
    // Independent decryption with the profile key as keystore-kit holds it (64 hex chars = 32 bytes) and the spec's AAD text.
    const hex = (await keystore.unlockGrace())!;
    expect(hex).toMatch(/^[0-9a-f]{64}$/);
    const k = await crypto.subtle.importKey('raw', Uint8Array.from(hex.match(/../g)!, (h) => parseInt(h, 16)), 'AES-GCM', false, ['decrypt']);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: row2.slice(0, 12), additionalData: utf8('fathom-keystore-v1|p1|root:v1') as BufferSource }, k, row2.slice(12));
    expect(new Uint8Array(plain)).toEqual(value);
    // The stored bytes do not contain the plaintext.
    expect(Buffer.from(row2).includes(Buffer.from(value))).toBe(false);
  });

  it('a value cannot be moved to another name or profile: the AAD fails (spec 16 row, 14 §3)', async () => {
    // Same key, different profile id or name: only the AAD differs.
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const row = await sealValue(key, 'p1', 'device', bytes(1, 2, 3));
    expect(await openValue(key, 'p1', 'device', row)).toEqual(bytes(1, 2, 3));
    expect(await errorName(openValue(key, 'p1', 'signer', row))).toBe('Corrupt');
    expect(await errorName(openValue(key, 'p2', 'device', row))).toBe('Corrupt');
    // The delimiter cannot be used to shift the boundary between id and name.
    expect(await errorName(openValue(key, 'p1', 'device|x', row))).toBe('Corrupt');
  });

  it('a row moved to another name inside the store is refused, not read as absent', async () => {
    const e = env();
    const { store } = await unlocked(e);
    await store.put('device', bytes(1, 2, 3));
    await writeRow(e.idb, 'p1/signer', (await rows(e.idb)).get('p1/device')!);
    expect(await errorName(store.get('signer'))).toBe('Corrupt');
    expect(await store.get('device')).toEqual(bytes(1, 2, 3));
  });

  it('a changed byte, a truncated row, and another profile\'s row are all refused', async () => {
    const e = env();
    const a = await unlocked(e, 'p1');
    const b = await unlocked(e, 'p2');
    await a.store.put('device', bytes(1, 2, 3));
    const row = (await rows(e.idb)).get('p1/device')!;
    const flipped = row.slice();
    flipped[flipped.length - 1]! ^= 1;
    await writeRow(e.idb, 'p1/device', flipped);
    expect(await errorName(a.store.get('device'))).toBe('Corrupt');
    await writeRow(e.idb, 'p1/device', row.slice(0, 20));
    expect(await errorName(a.store.get('device'))).toBe('Corrupt');
    // p2 has its own profile key: p1's row copied under p2's prefix does not open.
    await writeRow(e.idb, 'p2/device', row);
    expect(await errorName(b.store.get('device'))).toBe('Corrupt');
  });

  it('nothing opens without the profile key: locked reads fail, and a lost key is KeyLost, not a fresh empty store', async () => {
    const e = env();
    const { store } = await unlocked(e);
    await store.put('device', bytes(5));
    store.lock();
    expect(await errorName(store.get('device'))).toBe('Locked');
    // keystore-kit's slots wiped (cleared site data) but the sealed rows remain.
    for (const k of [...e.strings.map.keys()]) e.strings.map.delete(k);
    await e.grace.slot(profileNamespace('p1')).clear();
    const reopened = e.open('p1');
    expect(await errorName(reopened.store.unlockGrace())).toBe('KeyLost');
    expect(reopened.store.isLocked()).toBe(true);
  });

  it('keeps the core KeyStore names apart as plain names', async () => {
    const e = env();
    const { store } = await unlocked(e);
    const names = ['root:v1', 'epoch:v1:own:1', 'epochs:v1', 'roots:v1', 'device', 'signer', 'session', 'client:links', 'drafts', 'profile:c1'];
    for (const [i, n] of names.entries()) await store.put(n, bytes(i));
    for (const [i, n] of names.entries()) expect(await store.get(n)).toEqual(bytes(i));
    expect([...(await rows(e.idb)).keys()].sort()).toEqual(names.map((n) => `p1/${n}`).sort());
  });

  it('a name containing "/" cannot escape its profile\'s key prefix', async () => {
    const e = env();
    const p1 = await unlocked(e, 'p1');
    const p2 = await unlocked(e, 'p2');
    await p2.store.put('device', bytes(2));
    await p1.store.put('../p2/device', bytes(1));
    await p1.store.put('/p2/device', bytes(1));
    await p1.store.put('a/b/c', bytes(1));
    expect([...(await rows(e.idb)).keys()].sort()).toEqual(['p1/../p2/device', 'p1//p2/device', 'p1/a/b/c', 'p2/device']);
    expect(await p2.store.get('device')).toEqual(bytes(2));
    expect(await p2.store.get('../p2/device')).toBeNull();
    expect(await p1.store.get('device')).toBeNull();
    await p1.store.delete('../p2/device');
    expect(await p2.store.get('device')).toEqual(bytes(2));
  });

  it('refuses a profile id that could shift the row-key or AAD delimiters', () => {
    const e = env();
    for (const bad of ['', 'a/b', 'a|b', 'a b', '..', 'x'.repeat(65), 'a\uD800']) {
      expect(() => profileKeyStore({ idb: e.idb, profileId: bad, strings: e.strings, grace: e.grace, locks: e.locks, rp: RP })).toThrow(TypeError);
      expect(() => profileNamespace(bad)).toThrow(TypeError);
    }
  });

  it('refuses an empty name', async () => {
    const { store } = await unlocked(env());
    await expect(store.put('', bytes(1))).rejects.toThrow(TypeError);
  });

  it('two overlapping first unlocks make one key', async () => {
    const e = env();
    const k = e.open('p1');
    const results = await Promise.all([k.store.unlockGrace(), k.store.unlockGrace()]);
    expect(results).toEqual([true, true]);
    await k.store.put('device', bytes(9));
    const again = e.open('p1');
    await again.store.unlockGrace();
    expect(await again.store.get('device')).toEqual(bytes(9));
  });
});

describe('profileKeyStore lock (spec 15 §4)', () => {
  it('lock() zeroes the raw profile key, drops the sealing key, and makes get and put throw Locked', async () => {
    const spy = vi.spyOn(crypto.subtle, 'importKey');
    const { store } = await unlocked(env());
    await store.put('device', bytes(1));
    const held = spy.mock.calls.find((c) => c[0] === 'raw')![1] as Uint8Array;
    expect(held.length).toBe(32);
    expect(held.some((b) => b !== 0)).toBe(true);
    store.lock();
    expect(store.isLocked()).toBe(true);
    expect(Array.from(held)).toEqual(new Array(32).fill(0));
    expect(await errorName(store.get('device'))).toBe('Locked');
    expect(await errorName(store.put('device', bytes(2)))).toBe('Locked');
  });

  it('a get or put in flight across lock() fails with Locked instead of returning or writing', async () => {
    const e = env();
    const { store } = await unlocked(e);
    await store.put('device', bytes(1));
    const read = store.get('device');
    store.lock();
    expect(await errorName(read)).toBe('Locked');
    expect(await store.unlockGrace()).toBe(true);
    const write = store.put('device', bytes(2));
    store.lock();
    expect(await errorName(write)).toBe('Locked');
    await store.unlockGrace();
    expect(await store.get('device')).toEqual(bytes(1));
  });

  it('setPin wraps the SAME profile key: values sealed before still open, in every unlock path', async () => {
    const e = env();
    const { store, keystore } = await unlocked(e);
    const before = (await keystore.unlockGrace())!;
    await store.put('device', bytes(1, 2, 3));
    const sealedBefore = (await rows(e.idb)).get('p1/device')!;
    await store.setPin(PIN, 'pin');
    expect(store.isProtected()).toBe(true);
    // The PIN wraps the identical secret, and the rows were not touched.
    expect(await keystore.unlockPIN(PIN)).toBe(before);
    expect(Array.from((await rows(e.idb)).get('p1/device')!)).toEqual(Array.from(sealedBefore));
    store.lock();
    // Grace mode was ended: the same page load can no longer open without the PIN.
    expect(await store.unlockGrace()).toBe(false);
    expect(store.isLocked()).toBe(true);
    expect(await store.unlockPin(PIN)).toBe(true);
    expect(await store.get('device')).toEqual(bytes(1, 2, 3));
  }, 30_000);

  it('a wrong PIN returns false and stays locked; the right one opens', async () => {
    const e = env();
    const { store } = await unlocked(e);
    await store.put('device', bytes(4));
    await store.setPin(PIN, 'pin');
    store.lock();
    expect(await store.unlockPin('654321')).toBe(false);
    expect(await store.unlockPin('')).toBe(false);
    expect(store.isLocked()).toBe(true);
    expect(await errorName(store.get('device'))).toBe('Locked');
    expect(await store.unlockPin(PIN)).toBe(true);
    expect(await store.get('device')).toEqual(bytes(4));
  }, 30_000);

  it('a PIN survives a page load; a new KeyStore starts locked and needs it', async () => {
    const e = env();
    const first = await unlocked(e);
    await first.store.put('device', bytes(4));
    await first.store.setPin(PIN, 'pin');
    const second = e.open('p1');
    expect(second.store.isProtected()).toBe(true);
    expect(await second.store.unlockGrace()).toBe(false);
    expect(await second.store.unlockPin(PIN)).toBe(true);
    expect(await second.store.get('device')).toEqual(bytes(4));
  }, 30_000);

  it('changePin rewraps the same profile key; the old PIN stops working; a wrong current PIN changes nothing', async () => {
    const e = env();
    const { store, keystore } = await unlocked(e);
    const hex = (await keystore.unlockGrace())!;
    await store.put('device', bytes(8));
    await store.setPin(PIN, 'pin');
    store.lock();
    // Works while locked, as the person types the old PIN.
    expect(await store.changePin('654321', '987654', 'pin')).toBe(false);
    expect(await store.changePin(PIN, PASS, 'passphrase')).toBe(true);
    expect(await keystore.unlockPIN(PASS)).toBe(hex);
    expect(await store.unlockPin(PIN)).toBe(false);
    expect(await store.unlockPin(PASS)).toBe(true);
    expect(await store.get('device')).toEqual(bytes(8));
  }, 60_000);

  it('a PIN is digits only, 6 or more; a passphrase is 10 or more characters; the wrong kind is WeakPin (15 §4)', async () => {
    const e = env();
    const { store } = await unlocked(e);
    for (const bad of ['', '12345', '12345a', '123 456', 'abcdef', PASS]) expect(await errorName(store.setPin(bad, 'pin'))).toBe('WeakPin');
    for (const bad of ['', '123456', '123456789', 'nine char']) expect(await errorName(store.setPin(bad, 'passphrase'))).toBe('WeakPin');
    expect(await errorName(store.setPin(PASS, 'pin'))).toBe('WeakPin');
    expect(store.isProtected()).toBe(false);
    // Ten characters, counted as code points, is enough.
    await store.setPin('ten chars!', 'passphrase');
    expect(await errorName(store.changePin('ten chars!', '12345', 'pin'))).toBe('WeakPin');
    expect(await errorName(store.changePin('ten chars!', PIN, 'passphrase'))).toBe('WeakPin');
    // A refused change did not touch the wrap.
    store.lock();
    expect(await store.unlockPin('ten chars!')).toBe(true);
  }, 30_000);

  it('refuses setPin and clearPin while locked', async () => {
    const e = env();
    const { store } = await unlocked(e);
    await store.setPin(PIN, 'pin');
    store.lock();
    expect(await errorName(store.setPin(PIN, 'pin'))).toBe('Locked');
    expect(await errorName(store.clearPin())).toBe('Locked');
    expect(await store.unlockPin(PIN)).toBe(true);
  }, 30_000);

  it('clearPin falls back to grace with the same profile key', async () => {
    const e = env();
    const { store, keystore } = await unlocked(e);
    const hex = (await keystore.unlockGrace())!;
    await store.put('device', bytes(3));
    await store.setPin(PIN, 'pin');
    await store.clearPin();
    expect(store.isProtected()).toBe(false);
    expect(await keystore.unlockPIN(PIN)).toBeNull();
    expect(await keystore.unlockGrace()).toBe(hex);
    const reopened = e.open('p1');
    expect(await reopened.store.unlockGrace()).toBe(true);
    expect(await reopened.store.get('device')).toEqual(bytes(3));
  }, 30_000);

  it('setPin with a PIN already set replaces it (the profile is unlocked, so this is the same person)', async () => {
    const e = env();
    const { store } = await unlocked(e);
    await store.setPin(PIN, 'pin');
    await store.setPin(PASS, 'passphrase');
    store.lock();
    expect(await store.unlockPin(PIN)).toBe(false);
    expect(await store.unlockPin(PASS)).toBe(true);
  }, 30_000);
});

describe('profileKeyStore lock wins over an unlock in flight (spec 15 §3, 15 §4)', () => {
  /** Holds the next call of `crypto.subtle.deriveKey` (PBKDF2, the slow part of a PIN unlock) until `release()`. */
  function pausePbkdf2(): { release: () => void; started: Promise<void> } {
    const original = crypto.subtle.deriveKey.bind(crypto.subtle) as (...a: unknown[]) => Promise<CryptoKey>;
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const startedP = new Promise<void>((r) => (started = r));
    vi.spyOn(crypto.subtle, 'deriveKey').mockImplementationOnce((async (...a: unknown[]) => {
      started();
      await gate;
      return original(...a);
    }) as never);
    return { release, started: startedP };
  }

  function heldBytes(spy: { mock: { calls: unknown[][] } }): Uint8Array {
    const calls = spy.mock.calls.filter((c) => c[0] === 'raw');
    return calls[calls.length - 1]![1] as Uint8Array;
  }

  it('unlockPin: lock() during PBKDF2 leaves the profile locked and the bytes zero; the unlock fails with Locked, not false', async () => {
    const e = env();
    const a = await unlocked(e);
    await a.store.setPin(PIN, 'pin');
    a.store.lock();
    const spy = vi.spyOn(crypto.subtle, 'importKey');
    const gate = pausePbkdf2();
    const unlock = a.store.unlockPin(PIN);
    await gate.started;
    a.store.lock();
    gate.release();
    expect(await errorName(unlock)).toBe('Locked');
    expect(a.store.isLocked()).toBe(true);
    expect(Array.from(heldBytes(spy))).toEqual(new Array(32).fill(0));
    expect(await errorName(a.store.get('device'))).toBe('Locked');
    // A later unlock works.
    expect(await a.store.unlockPin(PIN)).toBe(true);
  }, 30_000);

  it('unlockGrace: lock() while the grace key is being read leaves the profile locked', async () => {
    const e = env();
    const a = await unlocked(e);
    a.store.lock();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    e.faults.graceGet = () => { entered(); return gate; };
    const spy = vi.spyOn(crypto.subtle, 'importKey');
    const unlock = a.store.unlockGrace();
    await started; // the actual grace provider, after any library loading
    a.store.lock();
    release();
    expect(await errorName(unlock)).toBe('Locked');
    expect(a.store.isLocked()).toBe(true);
    expect(Array.from(heldBytes(spy))).toEqual(new Array(32).fill(0));
  });

  it('unlockBiometric: lock() while the authenticator is answering leaves the profile locked', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let held = false;
    const webauthn: WebAuthnProvider = {
      isAvailable: async () => true,
      createCredential: async () => ({ credId: 'Y3JlZA==', prfEnabled: true }),
      getPRF: async () => {
        if (held) await gate;
        return new Uint8Array(32).fill(7).buffer;
      },
      assert: async () => true,
    };
    const e = env();
    const a = e.open('p1', webauthn);
    await a.store.unlockGrace();
    await a.store.setPin(PIN, 'pin');
    expect(await a.store.enableBiometric(PIN)).toEqual({ ok: true });
    a.store.lock();
    held = true;
    const unlock = a.store.unlockBiometric();
    a.store.lock();
    release();
    expect(await errorName(unlock)).toBe('Locked');
    expect(a.store.isLocked()).toBe(true);
  }, 30_000);

  it('a lock() asked for after unlockGrace() was called wins even if the unlock only starts later', async () => {
    const e = env();
    const a = e.open('p1');
    const first = a.store.unlockGrace();
    const second = a.store.unlockGrace();
    a.store.lock();
    expect(await errorName(first)).toBe('Locked');
    expect(await errorName(second)).toBe('Locked');
    expect(a.store.isLocked()).toBe(true);
  });

  it('a put whose database was not open yet cannot write after a lock()', async () => {
    const e = env();
    const a = await unlocked(e);
    await a.store.setPin(PIN, 'pin');
    a.store.lock();
    const b = e.open('p1');
    expect(await b.store.unlockPin(PIN)).toBe(true);
    // b has not opened the database yet: the first put awaits it, and a lock() in that await stops the write.
    const write = b.store.put('device', bytes(1));
    b.store.lock();
    expect(await errorName(write)).toBe('Locked');
    expect(await b.store.unlockPin(PIN)).toBe(true);
    expect(await b.store.get('device')).toBeNull();
    const del = b.store.delete('device');
    b.store.lock();
    expect(await errorName(del)).toBe('Locked');
  }, 30_000);
});

describe('profileKeyStore across tabs (spec 15 §4)', () => {
  it('two stores for one profile doing a first unlock at once make one key, and each opens the other\'s values', async () => {
    const e = env();
    const a = e.open('p1');
    const b = e.open('p1');
    expect(await Promise.all([a.store.unlockGrace(), b.store.unlockGrace()])).toEqual([true, true]);
    await a.store.put('device', bytes(1));
    await b.store.put('signer', bytes(2));
    expect(await b.store.get('device')).toEqual(bytes(1));
    expect(await a.store.get('signer')).toEqual(bytes(2));
    const fresh = e.open('p1');
    await fresh.store.unlockGrace();
    expect(await fresh.store.get('device')).toEqual(bytes(1));
    expect(await fresh.store.get('signer')).toEqual(bytes(2));
  });

  it('every state change runs under the Web Lock fathom-keystore-<profile id>', async () => {
    const e = env();
    const a = e.open('p7');
    await a.store.keyState();
    await a.store.unlockGrace();
    await a.store.setPin(PIN, 'pin');
    await a.store.changePin(PIN, '654321', 'pin');
    await a.store.clearPin();
    await a.store.enableBiometric(PIN);
    await a.store.destroy();
    expect(e.lockNames.length).toBe(7);
    expect(new Set(e.lockNames)).toEqual(new Set(['fathom-keystore-p7']));
  }, 30_000);

  it('a clearPin in one tab and a setPin in another leave the key openable', async () => {
    const e = env();
    const a = await unlocked(e);
    const b = e.open('p1');
    await a.store.setPin(PIN, 'pin');
    a.store.lock();
    await a.store.unlockPin(PIN);
    await b.store.unlockPin(PIN);
    await a.store.put('device', bytes(3));
    await Promise.all([a.store.clearPin(), b.store.setPin('654321', 'pin')]);
    const state = await e.open('p1').store.keyState();
    expect(['grace', 'protected']).toContain(state);
    const c = e.open('p1');
    expect(state === 'grace' ? await c.store.unlockGrace() : await c.store.unlockPin('654321')).toBe(true);
    expect(await c.store.get('device')).toEqual(bytes(3));
  }, 60_000);
});

describe('profileKeyStore setPin and the grace key (spec 15 §4)', () => {
  it('a failed grace-key removal fails setPin, the grace key is removed by a retry, and by keyState', async () => {
    const e = env();
    const a = await unlocked(e);
    await a.store.put('device', bytes(1));
    e.faults.graceClear = async () => {
      throw new Error('IndexedDB is unavailable');
    };
    await expect(a.store.setPin(PIN, 'pin')).rejects.toThrow('IndexedDB is unavailable');
    // The residue: the PIN is set, and the grace key still opens the profile without it.
    const slot = e.grace.slot(profileNamespace('p1'));
    expect(await slot.get()).not.toBeNull();
    e.faults.graceClear = undefined;
    await a.store.setPin(PIN, 'pin');
    expect(await slot.get()).toBeNull();
    a.store.lock();
    expect(await a.store.unlockGrace()).toBe(false);
    expect(await a.store.unlockPin(PIN)).toBe(true);
    expect(await a.store.get('device')).toEqual(bytes(1));
  }, 30_000);

  it('keyState removes a grace key left beside a PIN, and so does a PIN unlock', async () => {
    for (const via of ['keyState', 'unlockPin'] as const) {
      const e = env();
      const a = await unlocked(e);
      e.faults.graceClear = async () => {
        throw new Error('stop');
      };
      await expect(a.store.setPin(PIN, 'pin')).rejects.toThrow('stop');
      e.faults.graceClear = undefined;
      a.store.lock();
      const b = e.open('p1');
      const slot = e.grace.slot(profileNamespace('p1'));
      expect(await slot.get()).not.toBeNull();
      if (via === 'keyState') expect(await b.store.keyState()).toBe('protected');
      else expect(await b.store.unlockPin(PIN)).toBe(true);
      expect(await slot.get()).toBeNull();
    }
  }, 60_000);
});

describe('profileKeyStore names (spec 14 §3)', () => {
  it('refuses a name with a lone surrogate, which the AAD would encode as U+FFFD, so it could be swapped for a different name', async () => {
    const { store } = await unlocked(env());
    await expect(store.put('x\uD800', bytes(1))).rejects.toThrow(TypeError);
    await expect(store.put('\uDC00x', bytes(1))).rejects.toThrow(TypeError);
    await expect(store.get('a\uD83Db')).rejects.toThrow(TypeError);
    await expect(store.delete('x\uDC00')).rejects.toThrow(TypeError);
    // A well-formed pair is fine, and is not confused with U+FFFD.
    await store.put('x\u{1F600}', bytes(1));
    await store.put('x\uFFFD', bytes(2));
    expect(await store.get('x\u{1F600}')).toEqual(bytes(1));
    expect(await store.get('x\uFFFD')).toEqual(bytes(2));
  });
});

describe('profileKeyStore keyState and KeyLost (spec 15 §4)', () => {
  it('reports new, grace and protected without unlocking, and never changes the locked state', async () => {
    const e = env();
    const k = e.open('p1');
    expect(await k.store.keyState()).toBe('new');
    expect(k.store.isLocked()).toBe(true);
    await k.store.unlockGrace();
    await k.store.put('device', bytes(1));
    k.store.lock();
    expect(await k.store.keyState()).toBe('grace');
    expect(k.store.isLocked()).toBe(true);
    await k.store.unlockGrace();
    await k.store.setPin(PIN, 'pin');
    k.store.lock();
    expect(await e.open('p1').store.keyState()).toBe('protected');
  }, 30_000);

  it('reports lost when values are sealed but keystore-kit has no record of the key (storage cleared)', async () => {
    const e = env();
    const k = await unlocked(e);
    await k.store.put('device', bytes(1));
    k.store.lock();
    for (const key of [...e.strings.map.keys()]) e.strings.map.delete(key);
    await e.grace.slot(profileNamespace('p1')).clear();
    const reopened = e.open('p1');
    expect(await reopened.store.keyState()).toBe('lost');
    expect(await errorName(reopened.store.unlockGrace())).toBe('KeyLost');
    expect(reopened.store.isLocked()).toBe(true);
  });

  it('reports lost when only the grace key is gone', async () => {
    const e = env();
    const a = await unlocked(e, 'p1');
    await a.store.put('device', bytes(1));
    a.store.lock();
    await e.grace.slot(profileNamespace('p1')).clear();
    expect(await e.open('p1').store.keyState()).toBe('lost');
  });

  it('reports lost when the grace record is there but will not decrypt', async () => {
    const e = env();
    const a = await unlocked(e, 'p1');
    await a.store.put('device', bytes(1));
    a.store.lock();
    const slot = e.grace.slot(profileNamespace('p1'));
    const rec = (await slot.get())!;
    const other = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    await slot.save({ handle: other, wrapped: rec.wrapped });
    expect(await e.open('p1').store.keyState()).toBe('lost');
    await slot.save({ handle: rec.handle, wrapped: 'AAAA' });
    expect(await e.open('p1').store.keyState()).toBe('lost');
  });

  it('a passing WebCrypto failure on a grace read is an error, never lost or KeyLost; bytes that will not decrypt are lost', async () => {
    const e = env();
    const a = await unlocked(e, 'p1');
    await a.store.put('device', bytes(1));
    a.store.lock();
    const decrypt = vi.spyOn(crypto.subtle, 'decrypt').mockRejectedValueOnce(new DOMException('in use', 'InvalidAccessError'));
    await expect(e.open('p1').store.keyState()).rejects.toMatchObject({ name: 'InvalidAccessError' });
    decrypt.mockRestore();
    expect(await e.open('p1').store.keyState()).toBe('grace');
    const refused = vi.spyOn(crypto.subtle, 'decrypt').mockRejectedValueOnce(new DOMException('bad tag', 'OperationError'));
    expect(await e.open('p1').store.keyState()).toBe('lost');
    refused.mockRestore();
  });

  it('a failed grace read is an error, never lost or KeyLost; once it works again the state is grace', async () => {
    const e = env();
    const a = await unlocked(e, 'p1');
    await a.store.put('device', bytes(1));
    a.store.lock();
    e.faults.graceGet = async () => {
      throw new Error('IndexedDB is unavailable');
    };
    const b = e.open('p1');
    await expect(b.store.keyState()).rejects.toThrow('IndexedDB is unavailable');
    await expect(b.store.unlockGrace()).rejects.toThrow('IndexedDB is unavailable');
    expect(b.store.isLocked()).toBe(true);
    e.faults.graceGet = undefined;
    expect(await b.store.keyState()).toBe('grace');
    expect(await b.store.unlockGrace()).toBe(true);
    expect(await b.store.get('device')).toEqual(bytes(1));
  });

  it('when only localStorage was cleared the grace key still opens the profile, and the state is grace, not lost', async () => {
    const e = env();
    const a = await unlocked(e, 'p1');
    await a.store.put('device', bytes(1));
    a.store.lock();
    for (const key of [...e.strings.map.keys()]) e.strings.map.delete(key);
    const b = e.open('p1');
    expect(await b.store.keyState()).toBe('grace');
    expect(await b.store.unlockGrace()).toBe(true);
    expect(await b.store.get('device')).toEqual(bytes(1));
    expect(b.store.isProtected()).toBe(false);
  });

  it('clearPin stops safely at every step: the key is never without a home', async () => {
    // A failure storing the grace key (first step): the PIN still opens it, nothing changed.
    const e = env();
    const a = await unlocked(e, 'p1');
    await a.store.put('device', bytes(1));
    await a.store.setPin(PIN, 'pin');
    a.store.lock();
    expect(await a.store.unlockPin(PIN)).toBe(true);
    e.faults.graceSave = async () => {
      throw new Error('crash');
    };
    await expect(a.store.clearPin()).rejects.toThrow('crash');
    e.faults.graceSave = undefined;
    expect(await e.open('p1').store.keyState()).toBe('protected');
    expect(await a.store.unlockPin(PIN)).toBe(true);

    // A failure on the last step (after the PIN slots were burned): grace alone remains, with no keystore-kit flag at all.
    let saves = 0;
    e.faults.graceSave = async () => {
      if (++saves === 2) throw new Error('crash');
    };
    await expect(a.store.clearPin()).rejects.toThrow('crash');
    e.faults.graceSave = undefined;
    const after = e.open('p1');
    expect(await after.store.keyState()).toBe('grace');
    expect(await after.store.unlockGrace()).toBe(true);
    expect(await after.store.get('device')).toEqual(bytes(1));
    expect(await after.keystore.unlockPIN(PIN)).toBeNull();
  }, 60_000);

  it('a PIN unlock that meets another tab mid-clearPin says Busy, never a wrong PIN; once it settles the answer is false', async () => {
    const e = env();
    const a = await unlocked(e);
    await a.store.put('device', bytes(1));
    await a.store.setPin(PIN, 'pin');
    // Tab A's clearPin stops at its last step (the second grace save), after burn() has removed the PIN wrap and while it holds the lock.
    let saves = 0;
    let atLastStep!: () => void;
    const reached = new Promise<void>((r) => (atLastStep = r));
    let go!: () => void;
    const gate = new Promise<void>((r) => (go = r));
    e.faults.graceSave = async () => {
      if (++saves === 2) {
        atLastStep();
        await gate;
      }
    };
    const clearing = a.store.clearPin();
    await reached;
    expect(e.strings.map.get(`${profileNamespace('p1')}.pin.encryptedKey`)).toBeUndefined();

    const b = e.open('p1');
    expect(await errorName(b.store.unlockPin(PIN))).toBe('Busy');
    expect(await errorName(b.store.unlockPin('654321'))).toBe('Busy');
    expect(b.store.isLocked()).toBe(true);

    go();
    await clearing;
    // Settled: the profile is in grace mode and has no PIN, so false is the true answer.
    expect(await b.store.unlockPin(PIN)).toBe(false);
    expect(await b.store.unlockGrace()).toBe(true);
    expect(await b.store.get('device')).toEqual(bytes(1));
  }, 60_000);

  it('a wrong PIN with nothing changing is false, as before', async () => {
    const e = env();
    const a = await unlocked(e);
    await a.store.setPin(PIN, 'pin');
    a.store.lock();
    expect(await a.store.unlockPin('654321')).toBe(false);
    expect(await a.store.unlockPin(PIN)).toBe(true);
  }, 30_000);

  it('a profile with no sealed values and a stale grace flag is new, not lost, and unlocks with a fresh key', async () => {
    const e = env();
    const k = await unlocked(e);
    k.store.lock();
    await e.grace.slot(profileNamespace('p1')).clear();
    const reopened = e.open('p1');
    expect(await reopened.store.keyState()).toBe('new');
    expect(await reopened.store.unlockGrace()).toBe(true);
  });

  it('destroy works on a lost profile and clears the way for a fresh one (the re-key)', async () => {
    const e = env();
    const k = await unlocked(e);
    await k.store.put('device', bytes(1));
    k.store.lock();
    for (const key of [...e.strings.map.keys()]) e.strings.map.delete(key);
    await e.grace.slot(profileNamespace('p1')).clear();
    const lost = e.open('p1');
    expect(await lost.store.keyState()).toBe('lost');
    await lost.store.destroy();
    const fresh = e.open('p1');
    expect(await fresh.store.keyState()).toBe('new');
    expect(await fresh.store.unlockGrace()).toBe(true);
  });
});

describe('profileKeyStore biometric (spec 15 §4, PRF only)', () => {
  const prf = (enabled: boolean): WebAuthnProvider => ({
    isAvailable: async () => true,
    createCredential: async () => ({ credId: 'Y3JlZA==', prfEnabled: enabled }),
    getPRF: async () => new Uint8Array(32).fill(7).buffer,
    assert: async () => true,
  });

  it('reports unavailable without a WebAuthn provider, and without PRF (no credential-id fallback)', async () => {
    const e = env();
    const none = e.open('p1');
    await none.store.unlockGrace();
    await none.store.setPin(PIN, 'pin');
    expect(await none.store.biometricAvailable()).toBe(false);
    expect(await none.store.enableBiometric(PIN)).toEqual({ ok: false, reason: 'unavailable' });
    expect(await none.store.unlockBiometric()).toBe(false);

    const noPrf = e.open('p2', prf(false));
    await noPrf.store.unlockGrace();
    await noPrf.store.setPin(PIN, 'pin');
    expect(await noPrf.store.enableBiometric(PIN)).toEqual({ ok: false, reason: 'unavailable' });
    expect(await noPrf.keystore.unlockBiometric()).toBeNull();
  }, 30_000);

  it('needs a PIN first: in grace mode the profile key is already open', async () => {
    const k = env().open('p1', prf(true));
    await k.store.unlockGrace();
    expect(await k.store.enableBiometric(PIN)).toEqual({ ok: false, reason: 'needs-pin' });
  });

  it('a finger on an open app gains nothing: the wrong PIN is refused before the authenticator is asked, and writes nothing', async () => {
    const e = env(), created = vi.fn(async () => ({ credId: 'Y3JlZA==', prfEnabled: true }));
    const k = e.open('p1', { ...prf(true), createCredential: created });
    await k.store.unlockGrace();
    await k.store.setPin(PIN, 'pin');
    const wrap = e.strings.getItem('fathom-p1.pin.encryptedKey');
    for (const wrong of ['654321', '']) expect(await k.store.enableBiometric(wrong)).toEqual({ ok: false, reason: 'wrong' });
    expect(created).not.toHaveBeenCalled();
    expect(k.store.biometricEnabled()).toBe(false);
    expect(e.strings.getItem('fathom-p1.pin.encryptedKey')).toBe(wrap);
    expect(k.store.isLocked()).toBe(false);
    expect(await k.store.enableBiometric(PIN)).toEqual({ ok: true });
    expect(created).toHaveBeenCalledTimes(1);
  }, 30_000);

  describe('a new PIN set over a lock (a guardian resetting a child\'s), as on Android', () => {
    const withWrap = async () => {
      const e = env(), k = e.open('p1', prf(true));
      await k.store.unlockGrace(); await k.store.put('device', bytes(6)); await k.store.setPin(PIN, 'pin');
      expect(await k.store.enableBiometric(PIN)).toEqual({ ok: true });
      expect(e.strings.getItem('fathom-p1.method')).toBe('biometric');
      return { e, k };
    };
    it('takes the wrap with it, and only the new PIN opens', async () => {
      const { e, k } = await withWrap();
      await k.store.setPin('654321', 'pin');
      expect(k.store.biometricEnabled()).toBe(false);
      for (const name of ['biometric.credentialId', 'credentialId', 'biometric.encryptedKey']) expect(e.strings.getItem(`fathom-p1.${name}`)).toBeNull();
      expect(e.strings.getItem('fathom-p1.method')).toBe('pin');
      k.store.lock();
      expect(await k.store.unlockBiometric()).toBe(false);
      expect(await k.store.unlockPin(PIN)).toBe(false);
      expect(await k.store.unlockPin('654321')).toBe(true);
      expect(await k.store.get('device')).toEqual(bytes(6));
    }, 30_000);
    it('a secret refused keeps the wrap and writes nothing', async () => {
      const { e, k } = await withWrap(), before = new Map(e.strings.map);
      await expect(k.store.setPin('12', 'pin')).rejects.toMatchObject({ name: 'WeakPin' });
      expect(k.store.biometricEnabled()).toBe(true);
      expect(new Map(e.strings.map)).toEqual(before);
    }, 30_000);
    it('a locked store refuses before anything goes', async () => {
      const { k } = await withWrap();
      k.store.lock();
      await expect(k.store.setPin('654321', 'pin')).rejects.toMatchObject({ name: 'Locked' });
      expect(k.store.biometricEnabled()).toBe(true);
    }, 30_000);
    it('interrupted after the wrap went, before the new PIN landed: the old PIN still opens the key', async () => {
      const { e, k } = await withWrap();
      const setItem = e.strings.setItem;
      e.strings.setItem = (name: string, value: string) => { if (name === 'fathom-p1.pin.encryptedKey') throw new Error('crash'); setItem(name, value); };
      await expect(k.store.setPin('654321', 'pin')).rejects.toThrow('crash');
      e.strings.setItem = setItem;
      const next = e.open('p1', prf(true));
      expect(await next.store.keyState()).toBe('protected');
      expect(next.store.biometricEnabled()).toBe(false);
      expect(await next.store.unlockPin(PIN)).toBe(true);
      expect(await next.store.get('device')).toEqual(bytes(6));
    }, 30_000);
    it('a first PIN, from grace, is not told it had a wrap: the method it writes is its own', async () => {
      const e = env(), k = e.open('p1', prf(true));
      await k.store.unlockGrace();
      await k.store.setPin(PIN, 'pin');
      expect(e.strings.getItem('fathom-p1.method')).toBe('pin');
    }, 30_000);
  });

  describe('the method flag', () => {
    it('says biometric while a wrap was set up last, and goes back to pin when it goes, so nothing reads the wrap as still there', async () => {
      const e = env(), k = e.open('p1', prf(true));
      await k.store.unlockGrace(); await k.store.setPin(PIN, 'pin');
      await k.store.enableBiometric(PIN);
      expect(e.strings.getItem('fathom-p1.method')).toBe('biometric');
      await k.store.disableBiometric();
      expect(e.strings.getItem('fathom-p1.method')).toBe('pin');
      k.store.lock();
      expect(await k.store.keyState()).toBe('protected');
      expect(await k.store.unlockPin(PIN)).toBe(true);
    }, 30_000);
    it('with no PIN wrap it is left alone', async () => {
      const e = env(), k = e.open('p1', prf(true));
      await k.store.unlockGrace();
      expect(e.strings.getItem('fathom-p1.method')).toBe('grace');
      await k.store.disableBiometric();
      expect(e.strings.getItem('fathom-p1.method')).toBe('grace');
    }, 30_000);
  });

  it('with PRF: enables beside the PIN, unlocks the same profile key, and clearPin drops it', async () => {
    const e = env();
    const k = e.open('p1', prf(true));
    await k.store.unlockGrace();
    await k.store.put('device', bytes(6));
    await k.store.setPin(PIN, 'pin');
    expect(k.store.biometricEnabled()).toBe(false);
    expect(await k.store.enableBiometric(PIN)).toEqual({ ok: true });
    expect(k.store.biometricEnabled()).toBe(true);
    k.store.lock();
    expect(await k.store.unlockBiometric()).toBe(true);
    expect(await k.store.get('device')).toEqual(bytes(6));
    await k.store.clearPin();
    expect(k.store.biometricEnabled()).toBe(false);
    k.store.lock();
    expect(await k.store.unlockBiometric()).toBe(false);
    expect(await k.store.unlockGrace()).toBe(true);
    expect(await k.store.get('device')).toEqual(bytes(6));
  }, 30_000);
});

describe('profileKeyStore biometric under a mandatory lock (spec 15 §3, §4)', () => {
  const prf: WebAuthnProvider = { isAvailable: async () => true, createCredential: async () => ({ credId: 'Y3JlZA==', prfEnabled: true }), getPRF: async () => new Uint8Array(32).fill(7).buffer, assert: async () => true };
  const withWrap = async () => {
    const e = env(), a = e.open('p1', prf);
    await a.store.unlockGrace(); await a.store.put('device', bytes(4)); await a.store.setPin(PIN, 'pin');
    expect(await a.store.enableBiometric(PIN)).toEqual({ ok: true });
    a.store.lock();
    return { e, a };
  };

  it('the lock screen drops the wrap while locked and says why once; the PIN wrap is untouched and the PIN opens', async () => {
    const { e, a } = await withWrap();
    const wrap = e.strings.getItem('fathom-p1.pin.encryptedKey');
    expect(await keyProbe(a.store, true)).toEqual({ keyState: 'protected', biometric: false, biometricStop: 'required' });
    expect(await keyProbe(a.store, true)).toEqual({ keyState: 'protected', biometric: false, biometricStop: null });
    expect(e.strings.getItem('fathom-p1.pin.encryptedKey')).toBe(wrap);
    expect(await a.store.unlockBiometric()).toBe(false);
    expect(await a.store.unlockPin(PIN)).toBe(true);
    expect(await a.store.get('device')).toEqual(bytes(4));
  }, 30_000);

  it.each(['biometric.credentialId', 'credentialId', 'biometric.encryptedKey'])('a drop interrupted at removing %s leaves the key reachable by PIN', async name => {
    const { e, a } = await withWrap();
    const removeItem = e.strings.removeItem;
    e.strings.removeItem = (k: string) => { if (k === `fathom-p1.${name}`) throw new Error('crash'); removeItem(k); };
    expect((await keyProbe(a.store, true)).biometric).toBe(false);
    e.strings.removeItem = removeItem;
    const next = e.open('p1', prf);
    expect(await next.store.keyState()).toBe('protected');
    expect(await next.store.unlockPin(PIN)).toBe(true);
    expect(await next.store.get('device')).toEqual(bytes(4));
  }, 30_000);
});

describe('profileKeyStore unlock versus another tab (spec 15 §4)', () => {
  const prompt = () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    let shown!: () => void;
    const reached = new Promise<void>((r) => (shown = r));
    const webauthn: WebAuthnProvider = {
      isAvailable: async () => true,
      createCredential: async () => {
        shown();
        await gate;
        return { credId: 'Y3JlZA==', prfEnabled: true };
      },
      getPRF: async () => new Uint8Array(32).fill(7).buffer,
      assert: async () => true,
    };
    return { webauthn, reached, open };
  };

  it('a PIN or biometric unlock does not wait for another tab\'s open WebAuthn prompt; the grace repair is skipped, then done by the next unlock', async () => {
    const e = env();
    const p = prompt();
    const a = e.open('p1', p.webauthn);
    await a.store.unlockGrace();
    await a.store.put('device', bytes(8));
    // A grace key is left beside the PIN (the removal failed), so the next unlock has something to repair.
    e.faults.graceClear = async () => {
      throw new Error('stop');
    };
    await expect(a.store.setPin(PIN, 'pin')).rejects.toThrow('stop');
    e.faults.graceClear = undefined;
    const slot = e.grace.slot(profileNamespace('p1'));
    expect(await slot.get()).not.toBeNull();

    // Tab A enables biometric: it holds the profile's Web Lock across the prompt, which stays open.
    const enabling = a.store.enableBiometric(PIN);
    await p.reached;

    const stalled = Symbol('stalled');
    const within = <T,>(x: Promise<T>) => Promise.race([x, new Promise<symbol>((r) => setTimeout(() => r(stalled), 10_000))]);
    const b = e.open('p1');
    expect(await within(b.store.unlockPin(PIN))).toBe(true);
    expect(await b.store.get('device')).toEqual(bytes(8));
    // The lock was busy: the repair was skipped, not queued.
    expect(await slot.get()).not.toBeNull();

    p.open();
    expect(await enabling).toEqual({ ok: true });
    b.store.lock();
    expect(await within(b.store.unlockPin(PIN))).toBe(true);
    expect(await slot.get()).toBeNull();
  }, 60_000);

  it('turning biometrics off alone takes the wrap and leaves the PIN', async () => {
    const webauthn: WebAuthnProvider = { isAvailable: async () => true, createCredential: async () => ({ credId: 'Y3JlZA==', prfEnabled: true }), getPRF: async () => new Uint8Array(32).fill(7).buffer, assert: async () => true };
    const a = env().open('p1', webauthn);
    await a.store.unlockGrace();
    await a.store.setPin(PIN, 'pin');
    expect(await a.store.enableBiometric(PIN)).toEqual({ ok: true });
    await a.store.disableBiometric();
    expect(a.store.biometricEnabled()).toBe(false);
    expect(a.store.takeBiometricStop()).toBeNull();
    a.store.lock();
    expect(await a.store.unlockBiometric()).toBe(false);
    expect(await a.store.unlockPin(PIN)).toBe(true);
  }, 30_000);

  it('a crash after clearPin\'s first step leaves no biometric wrap, so a later setPin does not bring one back', async () => {
    const e = env();
    const prf: WebAuthnProvider = {
      isAvailable: async () => true,
      createCredential: async () => ({ credId: 'Y3JlZA==', prfEnabled: true }),
      getPRF: async () => new Uint8Array(32).fill(7).buffer,
      assert: async () => true,
    };
    const a = e.open('p1', prf);
    await a.store.unlockGrace();
    await a.store.put('device', bytes(5));
    await a.store.setPin(PIN, 'pin');
    expect(await a.store.enableBiometric(PIN)).toEqual({ ok: true });
    expect(await a.keystore.unlockBiometric()).not.toBeNull();

    // Crash straight after the grace key is stored: burn()'s first removal throws.
    const removeItem = e.strings.removeItem;
    e.strings.removeItem = (k: string) => {
      if (k.endsWith('.pin.encryptedKey')) throw new Error('crash');
      removeItem(k);
    };
    await expect(a.store.clearPin()).rejects.toThrow('crash');
    e.strings.removeItem = removeItem;

    // The PIN wrap and grace are both still there (they open the same key); the biometric wrap is not.
    const after = e.open('p1', prf);
    expect(await after.keystore.unlockBiometric()).toBeNull();
    expect(await after.store.unlockBiometric()).toBe(false);
    await after.store.unlockGrace();
    await after.store.setPin('654321', 'pin');
    after.store.lock();
    expect(await after.store.unlockBiometric()).toBe(false);
    expect(await after.keystore.unlockBiometric()).toBeNull();
    expect(await after.store.unlockPin('654321')).toBe(true);
    expect(await after.store.get('device')).toEqual(bytes(5));
  }, 60_000);
});

describe('profileKeyStore destroy (spec 14 §3)', () => {
  it('burns the namespace and deletes every <profile>/ row and nothing else, even while locked', async () => {
    const e = env();
    // Ids that sort next to 'p1' on both sides must survive.
    const ids = ['p1', 'p1-b', 'p1_b', 'p10', 'p', 'P1'];
    const stores = new Map<string, ProfileKeyStore>();
    for (const id of ids) {
      const k = await unlocked(e, id);
      await k.store.put('device', bytes(1));
      await k.store.put('a/b', bytes(2));
      stores.set(id, k.store);
    }
    await stores.get('p1')!.setPin(PIN, 'pin');
    stores.get('p1')!.lock();
    await stores.get('p1')!.destroy();
    const left = [...(await rows(e.idb)).keys()].sort();
    expect(left).toEqual(ids.filter((i) => i !== 'p1').flatMap((i) => [`${i}/a/b`, `${i}/device`]).sort());
    expect([...e.strings.map.keys()].filter((k) => k.startsWith('fathom-p1.'))).toEqual([]);
    expect(await e.grace.slot('fathom-p1').get()).toBeNull();
    expect(await e.grace.slot('fathom-p10').get()).not.toBeNull();
    expect(await errorName(stores.get('p1')!.get('device'))).toBe('Destroyed');
    expect(await errorName(stores.get('p1')!.unlockGrace())).toBe('Destroyed');
    // A neighbour is untouched and still opens.
    expect(await stores.get('p10')!.get('a/b')).toEqual(bytes(2));
    // A new KeyStore for the same id starts empty, with a new key.
    const fresh = e.open('p1');
    expect(await fresh.store.unlockGrace()).toBe(true);
    expect(await fresh.store.get('device')).toBeNull();
  }, 30_000);
});

describe('profileKeyStore profileKeyCopy (spec 15 §4 re-key escrow; M2 Task 10)', () => {
  it('gives a copy of the unlocked key, in grace mode and after a PIN unlock, that the same profile opens with; it is Locked while locked and the copy is the caller\'s to zero', async () => {
    const e = env();
    const a = await unlocked(e, 'kid');
    await a.store.put('device', bytes(7, 7));
    const grace = a.store.profileKeyCopy();
    expect(grace.length).toBe(32);
    grace.fill(0); // the caller zeroes its copy; the store's own key is untouched
    expect(await a.store.get('device')).toEqual(bytes(7, 7));
    const again = a.store.profileKeyCopy();
    expect(again.some((b) => b !== 0)).toBe(true);
    await a.store.setPin(PIN, 'pin');
    a.store.lock();
    expect(() => a.store.profileKeyCopy()).toThrow(/locked/);

    // A PIN-locked profile gives the same key after its PIN: what a guardian escrows is the key `unlockWithKey` accepts.
    const b = e.open('kid').store;
    expect(await b.unlockPin(PIN)).toBe(true);
    const viaPin = b.profileKeyCopy();
    expect(viaPin).toEqual(again);
    b.lock();
    const c = e.open('kid').store;
    expect(await c.unlockWithKey(viaPin)).toBe(true);
    expect(await c.get('device')).toEqual(bytes(7, 7));
  });
});

describe('profile keystore config (spec 14 §3)', () => {
  it('uses namespace fathom-<profile id> and a 32-byte PRF salt that differs per profile', () => {
    const a = profileKeystoreConfig('p1', RP);
    const b = profileKeystoreConfig('p2', RP);
    expect(a.namespace).toBe('fathom-p1');
    expect(a.prfSalt.length).toBe(32);
    expect(Array.from(a.prfSalt)).not.toEqual(Array.from(b.prfSalt));
    expect(profileKeystoreConfig('p1', RP).prfSalt).toEqual(a.prfSalt);
  });
});

describe('profileKeyStore unlockWithKey (spec 15 §3 escrow; M2 Task 9, Task 7 review hand-off)', () => {
  const key32 = (seed: number): Uint8Array => Uint8Array.from({ length: 32 }, (_, i) => (seed + i) & 0xff);
  /** The grace key a profile was made with, as keystore-kit holds it (hex), read the way the store reads it. */
  async function graceKey(e: Env, id: string): Promise<Uint8Array> {
    const k = e.open(id);
    const hex = await k.keystore.unlockGrace();
    return Uint8Array.from(hex!.match(/../g)!.map((h) => parseInt(h, 16)));
  }
  /** Everything keystore-kit keeps for a profile: the localStorage slots and the grace record, to show nothing was rewrapped. */
  async function wraps(e: Env, id: string): Promise<string> {
    return JSON.stringify([[...e.strings.map.entries()].filter(([k]) => k.startsWith(`fathom-${id}.`)).sort(), await e.grace.slot(`fathom-${id}`).get()]);
  }

  it('checks the key against a sealed row: the right key opens the profile, a wrong one is false and holds nothing', async () => {
    const e = env();
    const a = await unlocked(e, 'kid');
    await a.store.put('device', bytes(7, 7));
    const right = await graceKey(e, 'kid');
    a.store.lock();

    const b = e.open('kid').store;
    expect(await b.unlockWithKey(key32(1))).toBe(false);
    expect(b.isLocked()).toBe(true);
    expect(await errorName(b.get('device'))).toBe('Locked');
    expect(await b.unlockWithKey(new Uint8Array(31))).toBe(false); // not a key

    expect(await b.unlockWithKey(right)).toBe(true);
    expect(b.isLocked()).toBe(false);
    expect(await b.get('device')).toEqual(bytes(7, 7));
    b.lock();
    expect(b.isLocked()).toBe(true);
    expect(await errorName(b.get('device'))).toBe('Locked');
  });

  it('a row sealed for another profile or another name does not vouch for the key', async () => {
    const e = env();
    const other = await unlocked(e, 'other');
    await other.store.put('device', bytes(1));
    const otherKey = await graceKey(e, 'other');
    // `kid` has a row, sealed by `other`'s key under another profile id: it does not open under `kid`'s AAD.
    const kid = await unlocked(e, 'kid');
    const kidKey = await graceKey(e, 'kid');
    kid.store.lock();
    const forged = await sealValue(await crypto.subtle.importKey('raw', otherKey as BufferSource, { name: 'AES-GCM' }, false, ['encrypt']), 'other', 'device', bytes(9));
    await writeRow(e.idb, 'kid/device', forged);
    const fresh = e.open('kid').store;
    expect(await fresh.unlockWithKey(otherKey)).toBe(false); // the forged row opens under no AAD of `kid`
    expect(await fresh.unlockWithKey(kidKey)).toBe(false); // and the only row of `kid` is the forged one, which the right key cannot open either
    expect(fresh.isLocked()).toBe(true);
  });

  it('one damaged value does not make a right key wrong: another value that opens is enough, and a wrong key still opens none', async () => {
    const e = env();
    const a = await unlocked(e, 'kid');
    for (const name of ['aa', 'ab', 'device']) await a.store.put(name, bytes(7));
    const right = await graceKey(e, 'kid');
    await a.store.setPin(PIN, 'pin'); // no grace key to compare with
    a.store.lock();
    const changed = (await rows(e.idb)).get('kid/aa')!.slice();
    changed[changed.length - 1]! ^= 1;
    await writeRow(e.idb, 'kid/aa', changed);
    await writeRow(e.idb, 'kid/ab', bytes(1, 2, 3)); // cut short
    const b = e.open('kid').store;
    expect(await b.unlockWithKey(key32(1))).toBe(false);
    expect(await b.unlockWithKey(right)).toBe(true);
    expect(await b.get('device')).toEqual(bytes(7));
    expect(await errorName(b.get('aa'))).toBe('Corrupt');
  });

  it('values too short to test a key against say nothing about it: the grace key decides, and with none the values are lost, not the key wrong', async () => {
    const e = env();
    const a = await unlocked(e, 'kid');
    await a.store.put('device', bytes(7));
    const right = await graceKey(e, 'kid');
    a.store.lock();
    await writeRow(e.idb, 'kid/device', bytes(1, 2, 3));
    const b = e.open('kid').store;
    expect(await b.unlockWithKey(key32(1))).toBe(false);
    expect(await b.unlockWithKey(right)).toBe(true);
    await b.setPin(PIN, 'pin');
    b.lock();
    expect(await errorName(e.open('kid').store.unlockWithKey(right))).toBe('KeyLost');
  });

  it('a passing failure of the cipher is an error, never a wrong key or a damaged value', async () => {
    const e = env();
    const a = await unlocked(e, 'kid');
    await a.store.put('device', bytes(7));
    const right = await graceKey(e, 'kid');
    a.store.lock();
    const b = e.open('kid').store;
    const failing = () => vi.spyOn(crypto.subtle, 'decrypt').mockRejectedValueOnce(new DOMException('try again', 'UnknownError'));
    failing();
    expect(await errorName(b.unlockWithKey(right))).toBe('UnknownError');
    expect(b.isLocked()).toBe(true);
    expect(await b.unlockWithKey(right)).toBe(true);
    failing();
    expect(await errorName(b.get('device'))).toBe('UnknownError');
    expect(await b.get('device')).toEqual(bytes(7));
  });

  it('copies the bytes: zeroing or changing the caller\'s array afterwards changes nothing, and the caller\'s array is not zeroed', async () => {
    const e = env();
    const a = await unlocked(e, 'kid');
    await a.store.put('device', bytes(5));
    const right = await graceKey(e, 'kid');
    a.store.lock();
    const spy = vi.spyOn(crypto.subtle, 'importKey');
    const b = e.open('kid').store;
    const mine = right.slice();
    expect(await b.unlockWithKey(mine)).toBe(true);
    // The caller's array was not the one imported or kept (it was copied).
    expect(spy.mock.calls.filter((c) => c[0] === 'raw').every((c) => c[1] !== mine)).toBe(true);
    expect(Array.from(mine)).toEqual(Array.from(right));
    mine.fill(0);
    expect(await b.get('device')).toEqual(bytes(5)); // still works: the store holds its own copy
    // lock() zeroes the store's copy, not the caller's.
    const held = spy.mock.calls.filter((c) => c[0] === 'raw').at(-1)![1] as Uint8Array;
    b.lock();
    expect(Array.from(held)).toEqual(new Array(32).fill(0));
  });

  it('never rewraps: a grace profile\'s key and a PIN profile\'s wraps are untouched, and a PIN-locked child opens without its PIN', async () => {
    const e = env();
    const a = await unlocked(e, 'kid');
    await a.store.put('device', bytes(3));
    const right = await graceKey(e, 'kid');
    const before = await wraps(e, 'kid');
    a.store.lock();
    const g = e.open('kid').store;
    expect(await g.unlockWithKey(right)).toBe(true);
    expect(await wraps(e, 'kid')).toBe(before);
    g.lock();

    // Now give the child a PIN (the guardian sets it, 123456), forget it, and open with the escrowed key.
    const p = e.open('kid').store;
    expect(await p.unlockGrace()).toBe(true);
    await p.setPin(PIN, 'pin');
    p.lock();
    const afterPin = await wraps(e, 'kid');
    const c = e.open('kid').store;
    expect(await c.unlockGrace()).toBe(false); // protected: grace does not open it
    expect(await c.unlockWithKey(right)).toBe(true);
    expect(await c.get('device')).toEqual(bytes(3));
    expect(await wraps(e, 'kid')).toBe(afterPin); // no grace key came back, no PIN wrap changed
    c.lock();
    expect(await c.unlockPin(PIN)).toBe(true); // the PIN still works
    expect(await c.keyState()).toBe('protected');
  }, 30_000);

  it('a lost profile (rows, no key record) opens with the right key and stays lost for a normal open', async () => {
    const e = env();
    const a = await unlocked(e, 'kid');
    await a.store.put('device', bytes(4));
    const right = await graceKey(e, 'kid');
    a.store.lock();
    await e.grace.slot('fathom-kid').clear();
    e.strings.map.clear();
    const b = e.open('kid').store;
    expect(await errorName(b.unlockGrace())).toBe('KeyLost');
    expect(await b.unlockWithKey(key32(9))).toBe(false);
    expect(await b.unlockWithKey(right)).toBe(true);
    expect(await b.get('device')).toEqual(bytes(4));
    b.lock();
    expect(await b.keyState()).toBe('lost');
  });

  it('keeps the lock-epoch check: lock() while a row is being opened fails with Locked and leaves the copy zeroed', async () => {
    const e = env();
    const a = await unlocked(e, 'kid');
    await a.store.put('device', bytes(2));
    const right = await graceKey(e, 'kid');
    a.store.lock();
    const b = e.open('kid').store;
    const original = crypto.subtle.decrypt.bind(crypto.subtle) as (...a: unknown[]) => Promise<ArrayBuffer>;
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const startedP = new Promise<void>((r) => (started = r));
    vi.spyOn(crypto.subtle, 'decrypt').mockImplementationOnce((async (...x: unknown[]) => {
      started();
      await gate;
      return original(...x);
    }) as never);
    const spy = vi.spyOn(crypto.subtle, 'importKey');
    const unlock = b.unlockWithKey(right);
    await startedP;
    b.lock();
    release();
    expect(await errorName(unlock)).toBe('Locked');
    expect(b.isLocked()).toBe(true);
    const held = spy.mock.calls.filter((c) => c[0] === 'raw').at(-1)![1] as Uint8Array;
    expect(Array.from(held)).toEqual(new Array(32).fill(0));
    expect(await errorName(b.get('device'))).toBe('Locked');
  });

  it('a profile with no sealed row: grace mode needs the grace key itself; a new profile is never created by unlockWithKey; a PIN profile with no row is false', async () => {
    const e = env();
    // grace mode, no row yet
    const g = await unlocked(e, 'g1');
    const gk = await graceKey(e, 'g1');
    g.store.lock();
    const g2 = e.open('g1').store;
    expect(await g2.unlockWithKey(key32(3))).toBe(false);
    expect(await g2.unlockWithKey(gk)).toBe(true);
    g2.lock();

    // entirely new: unlockWithKey never creates anything (a destroyed namespace is not quietly made again)
    const mine = key32(40);
    const n = e.open('n1').store;
    expect(await n.keyState()).toBe('new');
    expect(await n.unlockWithKey(mine)).toBe(false);
    expect(n.isLocked()).toBe(true);
    expect(await n.keyState()).toBe('new');

    // PIN-protected, no row
    const p = await unlocked(e, 'p1');
    const pk = await graceKey(e, 'p1');
    await p.store.setPin(PIN, 'pin');
    p.store.lock();
    expect(await e.open('p1').store.unlockWithKey(pk)).toBe(false);
  }, 30_000);

  it('createWithKey: only a new profile takes the guardian\'s key as its first (and unlockGrace then opens with it); any other state is false and untouched', async () => {
    const e = env();
    const mine = key32(40);
    const n = e.open('n1').store;
    expect(await n.keyState()).toBe('new');
    expect(await n.createWithKey(new Uint8Array(31))).toBe(false); // not a key
    expect(await n.createWithKey(mine)).toBe(true);
    await n.put('device', bytes(8));
    n.lock();
    const again = e.open('n1').store;
    expect(await again.keyState()).toBe('grace');
    expect(await again.unlockGrace()).toBe(true); // the child opens itself with the same key
    expect(await again.get('device')).toEqual(bytes(8));
    again.lock();
    expect(await e.open('n1').store.unlockWithKey(mine)).toBe(true);
    expect(await e.open('n1').store.unlockWithKey(key32(41))).toBe(false);
    // An existing profile is never remade: its key stays, its values stay.
    const before = await wraps(e, 'n1');
    const twice = e.open('n1').store;
    expect(await twice.createWithKey(key32(41))).toBe(false);
    expect(await twice.createWithKey(mine)).toBe(false);
    expect(twice.isLocked()).toBe(true);
    expect(await wraps(e, 'n1')).toBe(before);
    // A PIN profile and a lost profile are not new either.
    const p = await unlocked(e, 'p1');
    await p.store.put('device', bytes(1));
    const pk = await graceKey(e, 'p1');
    await p.store.setPin(PIN, 'pin');
    p.store.lock();
    expect(await e.open('p1').store.createWithKey(pk)).toBe(false);
  }, 30_000);

  it('createWithKey burns a stale keystore-kit flag first, and keeps the lock-epoch check', async () => {
    const e = env();
    const half = await unlocked(e, 'half');
    half.store.lock();
    // The grace record and the profile\'s values are gone but keystore-kit still says it is set up: a half-finished setupGrace.
    await e.grace.slot('fathom-half').clear();
    const n = e.open('half').store;
    expect(await n.keyState()).toBe('new');
    expect(await n.createWithKey(key32(5))).toBe(true);
    n.lock();
    expect(await e.open('half').store.unlockWithKey(key32(5))).toBe(true);

    const m = e.open('n3').store;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    e.faults.graceSave = () => { entered(); return gate; };
    const spy = vi.spyOn(crypto.subtle, 'importKey');
    const create = m.createWithKey(key32(70));
    // Wait for the actual protected provider, including first cold module loading.
    await started;
    m.lock();
    release();
    expect(await errorName(create)).toBe('Locked');
    expect(m.isLocked()).toBe(true);
    const held = spy.mock.calls.filter((c) => c[0] === 'raw').at(-1)![1] as Uint8Array;
    expect(Array.from(held)).toEqual(new Array(32).fill(0));
  }, 30_000);

  it('is an error on a destroyed profile, and the key store reports it like every other call', async () => {
    const e = env();
    const a = await unlocked(e, 'kid');
    const k = await graceKey(e, 'kid');
    a.store.lock();
    await a.store.destroy();
    expect(await errorName(a.store.unlockWithKey(k))).toBe('Destroyed');
  });
});

describe('profileKeyStore unlockWithKey then a PIN (spec 15 §3 "A forgotten child PIN is reset by the guardian"; M2 Task 9)', () => {
  it('a profile opened with the escrowed key takes a new PIN on the same profile key: the PIN opens it, grace does not, sealed values still open', async () => {
    const e = env();
    const a = await unlocked(e, 'kid');
    await a.store.put('device', bytes(6));
    const hex = await a.keystore.unlockGrace();
    const right = Uint8Array.from(hex!.match(/../g)!.map((h) => parseInt(h, 16)));
    a.store.lock();

    const b = e.open('kid').store;
    expect(await b.unlockWithKey(right)).toBe(true);
    await b.setPin(PIN, 'pin'); // 123456, the test PIN
    b.lock();
    const c = e.open('kid').store;
    expect(await c.unlockGrace()).toBe(false);
    expect(await c.keyState()).toBe('protected');
    expect(await c.unlockPin('654321')).toBe(false);
    expect(await c.unlockPin(PIN)).toBe(true);
    expect(await c.get('device')).toEqual(bytes(6)); // the profile key did not change
    // And once more, forgotten: the escrowed key opens it and a new PIN replaces the old.
    c.lock();
    const d = e.open('kid').store;
    expect(await d.unlockWithKey(right)).toBe(true);
    await d.setPin('654321', 'pin');
    d.lock();
    const f = e.open('kid').store;
    expect(await f.unlockPin(PIN)).toBe(false);
    expect(await f.unlockPin('654321')).toBe(true);
    expect(await f.get('device')).toEqual(bytes(6));
  }, 30_000);
});
