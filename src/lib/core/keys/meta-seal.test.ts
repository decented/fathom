import { RECORD_HISTORY_META_PREFIX, RECORD_HISTORY_MARKER_META_PREFIX, RECORD_HISTORY_PROOF_META_PREFIX } from './meta-seal';
import { gcm } from '@noble/ciphers/aes.js';
import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import { fakeSigner } from '../../../../test/fake-signer';
import { openIdbStore } from '../../platform/idb/idb-store';
import { fromBase64, toBase64, toHex, utf8 } from '../bytes';
import { newDeviceKey } from '../events/fact-event';
import { insecureSeededRng, type KeyStore, memoryKeyStore } from '../ports';
import { memoryStore } from '../store/memory';
import { META } from '../store/store';
import { buildMetaLock, createMetaVault, metaKeyName, MetaSealError, openMetaLock, openMetaVault, readSealedMeta, SEALED_META, sealedMetaStore, isSealedMetaName, RECORD_FANOUT_META_PREFIX, RECORD_FANOUT_INTENT_META_PREFIX, RECORD_FANOUT_PROOF_META_PREFIX, EPOCH_FANOUT_META_PREFIX, EPOCH_FANOUT_INTENT_META_PREFIX, EPOCH_FANOUT_PROOF_META_PREFIX, DEVICE_SETUP_META_PREFIX, DEVICE_SETUP_INDEX_META_NAME, DEVICE_SETUP_JOURNAL_META_PREFIX, DEVICE_SETUP_PROOF_META_PREFIX, PCAL_FOLLOW_META_PREFIX, PCAL_PUB_META_PREFIX } from './meta-seal';

// spec 05 §4 "Decrypt into memory": family data kept outside facts is sealed under a key held in the profile's KeyStore (14 §3 name `meta`).

const rngOf = (s: string) => insecureSeededRng(s);
const DEVICE = newDeviceKey(rngOf('meta-device'));
const IDENTITY = newDeviceKey(rngOf('meta-identity'));
const WHO = { device: DEVICE, person: IDENTITY.pubkey };
const vaultOf = (seed = 'k') => createMetaVault(rngOf(`${seed}-key`).bytes(32), rngOf(`${seed}-nonce`));

describe('cancelled meta-vault opening', () => {
  it('wipes its loaded key before a blocked meta read finishes and never dispatches its later commit', async () => {
    const abort = new AbortController();
    const key = new Uint8Array(32).fill(9);
    let release!: (value: string | null) => void;
    const store = memoryStore();
    store.meta = () => new Promise((done) => { release = done; });
    store.commit = vi.fn(async () => {});
    const ks = memoryKeyStore();
    ks.get = async () => key;
    const opening = openMetaVault({ ...WHO, store, keyStore: ks, rng: rngOf('cancel-meta'), create: true, signal: abort.signal });
    const cancelled = expect(opening).rejects.toMatchObject({ name: 'AbortError' });
    for (let i = 0; i < 20 && !release; i++) await Promise.resolve();
    expect(release).toBeTypeOf('function');
    abort.abort();
    expect(key).toEqual(new Uint8Array(32));
    await cancelled;
    release(null);
    await Promise.resolve();
    expect(store.commit).not.toHaveBeenCalled();
  });

  it('zeros a key that arrives after cancellation and touches nothing when already cancelled', async () => {
    const abort = new AbortController();
    const ks = memoryKeyStore();
    let release!: (value: Uint8Array) => void;
    ks.get = vi.fn(() => new Promise<Uint8Array>((done) => { release = done; }));
    const args = { ...WHO, store: memoryStore(), keyStore: ks, rng: rngOf('late-meta'), create: true, signal: abort.signal };
    const opening = openMetaVault(args);
    const cancelled = expect(opening).rejects.toMatchObject({ name: 'AbortError' });
    abort.abort();
    await cancelled;
    const late = new Uint8Array(32).fill(3);
    release(late);
    await Promise.resolve();
    await Promise.resolve();
    expect(late).toEqual(new Uint8Array(32));
    await expect(openMetaVault(args)).rejects.toMatchObject({ name: 'AbortError' });
    expect(ks.get).toHaveBeenCalledTimes(1);
  });

  it('cannot resurrect a wiped vault when an outstanding reload finishes', async () => {
    let release!: (value: Uint8Array) => void;
    const vault = createMetaVault(null, rngOf('reload-cancel'), () => new Promise((done) => { release = done; }));
    const loading = vault.reload();
    vault.wipe();
    const late = new Uint8Array(32).fill(2);
    release(late);
    expect(await loading).toBe(false);
    expect(late).toEqual(new Uint8Array(32));
    expect(() => vault.seal('anchor', 'private')).toThrow(MetaSealError);
  });
});

describe('the sealing format', () => {
  it('is m1: + base64(nonce12 || AES-256-GCM ciphertext+tag), AAD fathom-meta-v1|<name>', () => {
    const key = rngOf('fmt').bytes(32);
    const v = createMetaVault(key, rngOf('fmt-n'));
    const sealed = v.seal('records', 'hello');
    expect(sealed.startsWith('m1:')).toBe(true);
    const body = fromBase64(sealed.slice(3));
    expect(body.length).toBe(12 + 5 + 16);
    const plain = gcm(key, body.subarray(0, 12), utf8('fathom-meta-v1|records')).decrypt(body.subarray(12));
    expect(new TextDecoder().decode(plain)).toBe('hello');
  });

  it('round-trips, with a fresh nonce each time', () => {
    const v = vaultOf();
    const a = v.seal('anchor', 'x');
    const b = v.seal('anchor', 'x');
    expect(a).not.toBe(b);
    expect(fromBase64(a.slice(3)).subarray(0, 12)).not.toEqual(fromBase64(b.slice(3)).subarray(0, 12));
    expect(v.open('anchor', a)).toBe('x');
    expect(v.open('anchor', b)).toBe('x');
  });

  it('binds the value to its meta key name: moved to another slot, it will not open', () => {
    const v = vaultOf();
    expect(() => v.open('family', v.seal('anchor', 'x'))).toThrow(MetaSealError);
  });

  it('refuses tampering, truncation and another key', () => {
    const v = vaultOf();
    const sealed = v.seal('records', '[]');
    const body = fromBase64(sealed.slice(3));
    body[body.length - 1]! ^= 1;
    expect(() => v.open('records', 'm1:' + toBase64(body))).toThrow(MetaSealError);
    expect(() => v.open('records', 'm1:' + toBase64(body.subarray(0, 20)))).toThrow(MetaSealError);
    expect(() => v.open('records', 'm1:!!')).toThrow(MetaSealError);
    expect(() => vaultOf('other').open('records', sealed)).toThrow(MetaSealError);
  });

  it('refuses a plaintext value: the seal is the integrity check, so an unsealed record chain or anchor is never read', () => {
    const v = vaultOf();
    for (const plain of ['ab'.repeat(32), '[]', '{}', '', 'm1', 'M1:abcd']) expect(() => v.open('anchor', plain), plain).toThrow(MetaSealError);
  });

  it('after wipe it neither seals nor opens, and the key bytes are zeroed', () => {
    const key = rngOf('w').bytes(32);
    const v = createMetaVault(key, rngOf('w-n'));
    const sealed = v.seal('records', 'x');
    v.wipe();
    expect(key.every((b) => b === 0)).toBe(true);
    expect(() => v.seal('records', 'x')).toThrow(MetaSealError);
    expect(() => v.open('records', sealed)).toThrow(MetaSealError);
  });

  it('a vault made without an rng cannot seal', () => {
    expect(() => createMetaVault(rngOf('r').bytes(32), null).seal('records', 'x')).toThrow(MetaSealError);
  });
});

describe('openMetaVault: the key in the KeyStore (14 §3 name `meta`)', () => {
  it('is made once, on first use by a writer, 32 bytes, and reused', async () => {
    const ks = memoryKeyStore();
    const store = memoryStore();
    expect(await ks.get(metaKeyName)).toBeNull();
    const a = await openMetaVault({ keyStore: ks, store, rng: rngOf('a'), create: true, ...WHO });
    const first = (await ks.get(metaKeyName))!;
    expect(first.length).toBe(32);
    const sealed = a.seal('records', 'x');
    const b = await openMetaVault({ keyStore: ks, store, rng: rngOf('b'), create: true, ...WHO });
    expect(await ks.get(metaKeyName)).toEqual(first);
    expect(b.open('records', sealed)).toBe('x');
  });

  it('a reader never makes it', async () => {
    const ks = memoryKeyStore();
    const v = await openMetaVault({ keyStore: ks, store: memoryStore(), rng: rngOf('a'), create: false, ...WHO });
    expect(await ks.get(metaKeyName)).toBeNull();
    expect(() => v.seal('records', 'x')).toThrow(MetaSealError);
  });

  it('a lost key with sealed data in the store is not replaced (a new key would strand the data for good)', async () => {
    const ks = memoryKeyStore();
    const store = memoryStore();
    const v = await openMetaVault({ keyStore: ks, store, rng: rngOf('a'), create: true, ...WHO });
    await store.commit({ meta: { [META.records]: v.seal(META.records, '[]') } });
    await ks.delete(metaKeyName);
    await expect(openMetaVault({ keyStore: ks, store, rng: rngOf('b'), create: true, ...WHO })).rejects.toThrow(MetaSealError);
    expect(await ks.get(metaKeyName)).toBeNull();
  });

  it('plaintext in a sealed slot with no key is not a licence to make one', async () => {
    const ks = memoryKeyStore();
    const store = memoryStore();
    await store.commit({ meta: { [META.anchor]: 'ab'.repeat(32) } });
    await expect(openMetaVault({ keyStore: ks, store, rng: rngOf('a'), create: true, ...WHO })).rejects.toThrow(MetaSealError);
    expect(await ks.get(metaKeyName)).toBeNull();
  });

  it('a key of the wrong length is an error, not a key', async () => {
    const ks = memoryKeyStore();
    await ks.put(metaKeyName, new Uint8Array(16));
    await expect(openMetaVault({ keyStore: ks, store: memoryStore(), rng: rngOf('a'), create: true, ...WHO })).rejects.toThrow(MetaSealError);
  });
});

describe('sealedMetaStore', () => {
  it('seals exactly the family-data keys on the way in, opens them on the way out, and leaves the rest alone', async () => {
    const inner = memoryStore();
    const v = vaultOf();
    const s = sealedMetaStore(inner, v);
    await s.commit({ meta: { [META.anchor]: 'a'.repeat(64), [META.familyId]: 'f'.repeat(32), [META.records]: '["x"]', [META.recovery]: '{}', [META.counter]: '7', [META.signQueue]: '{"q":"1"}', [META.metaLock]: 'lock' } });
    for (const k of SEALED_META) expect((await inner.meta(k))!.startsWith('m1:'), k).toBe(true);
    expect(await inner.meta(META.counter)).toBe('7');
    expect(await inner.meta(META.metaLock)).toBe('lock');
    expect(await s.meta(META.anchor)).toBe('a'.repeat(64));
    expect(await s.meta(META.records)).toBe('["x"]');
    expect(await s.meta(META.counter)).toBe('7');
    await s.commit({ meta: { [META.recovery]: null } });
    expect(await inner.meta(META.recovery)).toBeNull();
  });

  it('passes every other store call through, with its own `this`', async () => {
    const inner = memoryStore();
    const s = sealedMetaStore(inner, vaultOf());
    await s.putDraft({ id: 'd', iv: Uint8Array.of(1), data: Uint8Array.of(2), updatedAt: 1 });
    expect((await inner.drafts()).length).toBe(1);
    expect((s as typeof inner).hooks).toBe(inner.hooks);
  });

  it('refuses a plaintext value planted in a sealed slot, on read, and leaves it as it is', async () => {
    const inner = memoryStore();
    const s = sealedMetaStore(inner, vaultOf());
    await inner.commit({ meta: { [META.records]: '["planted"]' } });
    await expect(s.meta(META.records)).rejects.toThrow(MetaSealError);
    expect(await inner.meta(META.records)).toBe('["planted"]');
  });
});

describe('readSealedMeta', () => {
  it('reads through the profile key; null when absent; throws when sealed and the key is missing', async () => {
    const ks = memoryKeyStore();
    const store = memoryStore();
    const v = await openMetaVault({ keyStore: ks, store, rng: rngOf('r'), create: true, ...WHO });
    await store.commit({ meta: { [META.records]: v.seal(META.records, '["r"]') } });
    expect(await readSealedMeta(store, ks, META.records)).toBe('["r"]');
    expect(await readSealedMeta(store, ks, META.anchor)).toBeNull();
    await expect(readSealedMeta(store, memoryKeyStore(), META.records)).rejects.toThrow(MetaSealError);
    await store.commit({ meta: { [META.anchor]: 'ab'.repeat(32) } });
    await expect(readSealedMeta(store, ks, META.anchor)).rejects.toThrow(MetaSealError);
  });
});

describe('the meta lock (spec 05 §4 "Decrypt into memory", 15 §4 re-key)', () => {
  const lockOf = async (store: ReturnType<typeof memoryStore>) => JSON.parse((await store.meta(META.metaLock))!) as { v: number; from: string; ct: string };

  it('is written when the key is made: JSON { v, from: device pubkey, ct }, and the identity\'s signer opens it with one nip44_decrypt', async () => {
    const ks = memoryKeyStore();
    const store = memoryStore();
    await openMetaVault({ keyStore: ks, store, rng: rngOf('lock'), create: true, ...WHO });
    const text = (await store.meta(META.metaLock))!;
    expect(Object.keys(JSON.parse(text)).sort()).toEqual(['ct', 'from', 'v']);
    expect((await lockOf(store)).from).toBe(DEVICE.pubkey);
    expect(text).not.toContain(toHex((await ks.get(metaKeyName))!)); // ciphertext, not the key
    const signer = fakeSigner({ key: IDENTITY });
    const key = await openMetaLock({ lock: text, signer });
    expect(key).toEqual(await ks.get(metaKeyName));
    expect(signer.count('nip44_decrypt')).toBe(1);
    expect(signer.requests.length).toBe(1);
  });

  it('is kept on later opens, rewritten when missing (a crash between the key and the lock) or made for another key', async () => {
    const ks = memoryKeyStore();
    const store = memoryStore();
    await openMetaVault({ keyStore: ks, store, rng: rngOf('l1'), create: true, ...WHO });
    const first = (await store.meta(META.metaLock))!;
    await openMetaVault({ keyStore: ks, store, rng: rngOf('l2'), create: true, ...WHO });
    expect(await store.meta(META.metaLock)).toBe(first);
    await store.commit({ meta: { [META.metaLock]: null } });
    await openMetaVault({ keyStore: ks, store, rng: rngOf('l3'), create: true, ...WHO });
    expect(await openMetaLock({ lock: (await store.meta(META.metaLock))!, signer: fakeSigner({ key: IDENTITY }) })).toEqual(await ks.get(metaKeyName));
    await store.commit({ meta: { [META.metaLock]: buildMetaLock({ device: DEVICE, person: IDENTITY.pubkey, key: rngOf('other').bytes(32), rng: rngOf('l4') }) } });
    await openMetaVault({ keyStore: ks, store, rng: rngOf('l5'), create: true, ...WHO });
    expect(await openMetaLock({ lock: (await store.meta(META.metaLock))!, signer: fakeSigner({ key: IDENTITY }) })).toEqual(await ks.get(metaKeyName));
  });

  it('a reader never writes it', async () => {
    const store = memoryStore();
    await openMetaVault({ keyStore: memoryKeyStore(), store, rng: rngOf('r'), create: false, ...WHO });
    expect(await store.meta(META.metaLock)).toBeNull();
  });

  it('does not open for another identity or when malformed (null), and a signer that does not answer is not a verdict', async () => {
    const ks = memoryKeyStore();
    const store = memoryStore();
    await openMetaVault({ keyStore: ks, store, rng: rngOf('o'), create: true, ...WHO });
    const text = (await store.meta(META.metaLock))!;
    expect(await openMetaLock({ lock: text, signer: fakeSigner({ key: newDeviceKey(rngOf('stranger')) }) })).toBeNull();
    expect(await openMetaLock({ lock: 'not json', signer: fakeSigner({ key: IDENTITY }) })).toBeNull();
    expect(await openMetaLock({ lock: JSON.stringify({ v: 1, from: 'zz', ct: 'x' }), signer: fakeSigner({ key: IDENTITY }) })).toBeNull();
    expect(await openMetaLock({ lock: JSON.stringify({ ...JSON.parse(text), ct: 'AAAA' }), signer: fakeSigner({ key: IDENTITY }) })).toBeNull();
    expect(await openMetaLock({ lock: text, signer: fakeSigner({ key: IDENTITY, available: () => false }) })).toEqual({ signerError: true });
    expect(await openMetaLock({ lock: text, signer: fakeSigner({ key: IDENTITY, approve: () => false }) })).toEqual({ signerError: true });
  });

  it('is skipped for a person that is not a pubkey (nothing to address it to)', async () => {
    const store = memoryStore();
    await openMetaVault({ keyStore: memoryKeyStore(), store, rng: rngOf('np'), create: true, device: DEVICE, person: '' });
    expect(await store.meta(META.metaLock)).toBeNull();
  });
});

describe('each profile has its own meta key (spec 05 §4, 14 §3)', () => {
  it('two profiles make different keys, and a value sealed by one does not open in the other', async () => {
    const a = memoryKeyStore();
    const b = memoryKeyStore();
    const va = await openMetaVault({ keyStore: a, store: memoryStore(), rng: rngOf('pa'), create: true, ...WHO });
    const vb = await openMetaVault({ keyStore: b, store: memoryStore(), rng: rngOf('pb'), create: true, device: newDeviceKey(rngOf('dev-b')), person: IDENTITY.pubkey });
    expect(await a.get(metaKeyName)).not.toEqual(await b.get(metaKeyName));
    const sealed = va.seal(META.records, '["a"]');
    expect(va.open(META.records, sealed)).toBe('["a"]');
    expect(() => vb.open(META.records, sealed)).toThrow(MetaSealError);
    // The same through the store view: a sealed row copied from A's store into B's is refused.
    const storeA = memoryStore();
    const storeB = memoryStore();
    await sealedMetaStore(storeA, va).commit({ meta: { [META.records]: '["a"]' } });
    await storeB.commit({ meta: { [META.records]: (await storeA.meta(META.records))! } });
    await expect(sealedMetaStore(storeB, vb).meta(META.records)).rejects.toThrow(MetaSealError);
  });
});

describe('a reader that meets a writer mid-creation (L2)', () => {
  /** A KeyStore whose `meta` key is missing for the first `misses` reads, as a reader sees it just before the writer's put lands. */
  const lagging = (inner: KeyStore, misses: number): KeyStore & { reads: number } => {
    const o = {
      reads: 0,
      get: async (name: string) => {
        if (name === metaKeyName && o.reads++ < misses) return null;
        return inner.get(name);
      },
      put: inner.put.bind(inner),
      delete: inner.delete.bind(inner),
    };
    return o as unknown as KeyStore & { reads: number };
  };

  it('waits briefly for the key when the store already holds sealed data, then opens it', async () => {
    const ks = memoryKeyStore();
    const store = memoryStore();
    const w = await openMetaVault({ keyStore: ks, store, rng: rngOf('w'), create: true, ...WHO });
    await store.commit({ meta: { [META.records]: w.seal(META.records, '["r"]') } });
    const pauses: number[] = [];
    const reader = await openMetaVault({ keyStore: lagging(ks, 2), store, rng: rngOf('rd'), create: false, ...WHO, pause: async (ms) => void pauses.push(ms) });
    expect(reader.open(META.records, (await store.meta(META.records))!)).toBe('["r"]');
    expect(pauses.length).toBe(2);
  });

  it('gives up after a few tries (the key is really gone): the vault cannot open, and reading says so', async () => {
    const ks = memoryKeyStore();
    const store = memoryStore();
    const w = await openMetaVault({ keyStore: ks, store, rng: rngOf('w'), create: true, ...WHO });
    await store.commit({ meta: { [META.records]: w.seal(META.records, '["r"]') } });
    await ks.delete(metaKeyName);
    let pauses = 0;
    const reader = await openMetaVault({ keyStore: ks, store, rng: rngOf('rd'), create: false, ...WHO, pause: async () => void pauses++ });
    expect(pauses).toBe(5);
    const stored = (await store.meta(META.records))!;
    expect(() => reader.open(META.records, stored)).toThrow(MetaSealError);
  });

  it('does not wait when there is nothing sealed (a fresh profile)', async () => {
    let pauses = 0;
    await openMetaVault({ keyStore: memoryKeyStore(), store: memoryStore(), rng: rngOf('rd'), create: false, ...WHO, pause: async () => void pauses++ });
    expect(pauses).toBe(0);
  });
});

describe('a keyless vault looks again (MetaVault.reload)', () => {
  it('keeps a key that has appeared, once; a vault that has a key, or finds none, reports false', async () => {
    const ks = memoryKeyStore();
    const store = memoryStore();
    const reader = await openMetaVault({ keyStore: ks, store, rng: rngOf('rl'), create: false, ...WHO });
    expect(await reader.reload()).toBe(false);
    const writer = await openMetaVault({ keyStore: ks, store, rng: rngOf('wr'), create: true, ...WHO });
    const sealed = writer.seal(META.records, '["r"]');
    expect(() => reader.open(META.records, sealed)).toThrow(MetaSealError);
    expect(await reader.reload()).toBe(true);
    expect(reader.open(META.records, sealed)).toBe('["r"]');
    expect(await reader.reload()).toBe(false);
    reader.wipe();
    expect(await reader.reload()).toBe(false);
  });
});

describe('openMetaVault key hygiene (M2 final review L4; spec 15 §3-§4)', () => {
  it('a new key whose store write fails is zeroed, not left in memory', async () => {
    const base = rngOf('fresh-key');
    const handed: Uint8Array[] = [];
    const rng = { bytes: (n: number) => { const b = base.bytes(n); handed.push(b); return b; } };
    const keyStore: KeyStore = { ...memoryKeyStore(), put: () => Promise.reject(new Error('disk gone')) };
    await expect(openMetaVault({ keyStore, store: memoryStore(), rng, create: true, ...WHO })).rejects.toThrow('disk gone');
    expect(handed.length).toBeGreaterThan(0);
    expect(handed[0]!.every((b) => b === 0)).toBe(true);
  });

  it('the key copy decoded from the meta lock for the comparison is zeroed (lockHolds)', async () => {
    const keyStore = memoryKeyStore();
    const store = memoryStore();
    const args = { keyStore, store, rng: rngOf('lock-holds'), create: true, ...WHO };
    await openMetaVault(args); // makes the key and writes the meta lock
    const key = (await keyStore.get(metaKeyName))!.slice();
    const seenFilled: Uint8Array[] = [];
    const realFill = Uint8Array.prototype.fill;
    const spy = vi.spyOn(Uint8Array.prototype, 'fill').mockImplementation(function (this: Uint8Array, ...a: Parameters<Uint8Array['fill']>) {
      seenFilled.push(this.slice());
      return realFill.apply(this, a);
    });
    try {
      await openMetaVault(args); // the lock is there: lockHolds decodes it and compares
    } finally {
      spy.mockRestore();
    }
    expect(seenFilled.some((b) => b.length === 32 && b.every((x, i) => x === key[i]))).toBe(true);
  });
});

describe.each([['private calendar follow', PCAL_FOLLOW_META_PREFIX], ['private calendar publisher', PCAL_PUB_META_PREFIX]])('strict %s metadata namespace (spec 09 B.4, B.8)', (_purpose, prefix) => {
  it('takes exactly one 32-hex id, and seals the value bound to its name', async () => {
    expect(isSealedMetaName(prefix + 'ab'.repeat(16))).toBe(true);
    for (const bad of [prefix, prefix + 'AB'.repeat(16), prefix + 'ab'.repeat(32), prefix + 'ab'.repeat(16) + '\n', prefix + 'p1:' + 'ab'.repeat(32)]) expect(() => isSealedMetaName(bad)).toThrow(MetaSealError);
    expect(isSealedMetaName(prefix.slice(0, -1))).toBe(false);
    const raw = memoryStore(), vault = vaultOf(), store = sealedMetaStore(raw, vault);
    const name = prefix + 'ab'.repeat(16);
    await store.commit({ meta: { [name]: '{"v":1}' } });
    expect(await raw.meta(name)).toMatch(/^m1:/);
    expect(await raw.meta(name)).not.toContain('"v"');
    expect(await store.meta(name)).toBe('{"v":1}');
    await store.commit({ meta: { [name]: null } });
    expect(await raw.meta(name)).toBeNull();
  });
});

describe.each([['record history', RECORD_HISTORY_META_PREFIX, RECORD_HISTORY_MARKER_META_PREFIX, RECORD_HISTORY_PROOF_META_PREFIX],
  ['record', RECORD_FANOUT_META_PREFIX, RECORD_FANOUT_INTENT_META_PREFIX, RECORD_FANOUT_PROOF_META_PREFIX],
  ['epoch', EPOCH_FANOUT_META_PREFIX, EPOCH_FANOUT_INTENT_META_PREFIX, EPOCH_FANOUT_PROOF_META_PREFIX],
  ['device setup', DEVICE_SETUP_META_PREFIX, DEVICE_SETUP_JOURNAL_META_PREFIX, DEVICE_SETUP_PROOF_META_PREFIX]])('strict %s fanout metadata namespace', (_purpose, prefix, intentPrefix, proofPrefix) => {
  const intent = intentPrefix + 'ab'.repeat(32);
  const proof = proofPrefix + 'cd'.repeat(32);
  const invalid = [prefix, prefix + 'i2:' + 'ab'.repeat(32), prefix + 'p0:' + 'ab'.repeat(32),
    prefix + 'x1:' + 'ab'.repeat(32), intentPrefix + 'AB'.repeat(32),
    proofPrefix + 'a'.repeat(63), intent + '0', intent + '\n', proof + '\r\n', intent + '\0', prefix + 'anything'];

  it('classifies fixed and dynamic sealed names without reserving unrelated names', () => {
    for (const key of [...SEALED_META, intent, proof]) expect(isSealedMetaName(key)).toBe(true);
    for (const key of [META.counter, META.metaLock, 'record-fanout', 'record-fanoutish:i1:x']) expect(isSealedMetaName(key)).toBe(false);
    for (const key of invalid) expect(() => isSealedMetaName(key)).toThrow(MetaSealError);
  });
  it('seals opaque intent/proof values and binds the entire name, including role and opaque ID', async () => {
    const raw = memoryStore(), vault = vaultOf(), store = sealedMetaStore(raw, vault);
    await store.commit({ meta: { [intent]: 'private intent', [proof]: 'private proof' } });
    const intentText = (await raw.meta(intent))!, proofText = (await raw.meta(proof))!;
    expect(intentText.startsWith('m1:')).toBe(true); expect(proofText).not.toContain('private');
    expect(await store.meta(intent)).toBe('private intent'); expect(await store.meta(proof)).toBe('private proof');
    await raw.commit({ meta: { [intent]: proofText, [proof]: intentText } });
    await expect(store.meta(intent)).rejects.toThrow(MetaSealError); await expect(store.meta(proof)).rejects.toThrow(MetaSealError);
    const other = intentPrefix + 'ef'.repeat(32);
    await raw.commit({ meta: { [other]: intentText } }); await expect(store.meta(other)).rejects.toThrow(MetaSealError);
  });
  it.each(invalid)('refuses unsupported reserved read/write/delete name %s before touching the raw store', async (key) => {
    const raw = memoryStore(), vault = vaultOf(), store = sealedMetaStore(raw, vault);
    const get = vi.spyOn(raw, 'meta'), commit = vi.spyOn(raw, 'commit'), seal = vi.spyOn(vault, 'seal');
    await expect(store.meta(key)).rejects.toThrow(MetaSealError);
    await expect(readSealedMeta(raw, memoryKeyStore(), key)).rejects.toThrow(MetaSealError);
    expect(() => vault.seal(key, 'x')).toThrow(MetaSealError); expect(() => vault.open(key, 'x')).toThrow(MetaSealError);
    seal.mockClear();
    for (const value of ['x', null]) expect(() => store.commit({ meta: { [intent]: 'valid', [key]: value } })).toThrow(MetaSealError);
    expect(get).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled(); expect(seal).not.toHaveBeenCalled();
  });
  it('rejects planted plaintext for supported names, and permits explicit supported deletion', async () => {
    const raw = memoryStore(), store = sealedMetaStore(raw, vaultOf());
    await raw.commit({ meta: { [intent]: 'unsealed incoming proof' } });
    await expect(store.meta(intent)).rejects.toThrow(MetaSealError);
    await store.commit({ meta: { [intent]: null } }); expect(await store.meta(intent)).toBeNull();
  });
  it.each([intent, proof, prefix + 'unknown-future'])('never creates a new meta key for dynamic-only existing state %s', async (key) => {
    const raw = memoryStore(), keys = memoryKeyStore(); await raw.commit({ meta: { [key]: 'opaque existing state' } });
    const put = vi.spyOn(keys, 'put'), commit = vi.spyOn(raw, 'commit');
    await expect(openMetaVault({ ...WHO, store: raw, keyStore: keys, rng: rngOf('dynamic-lost'), create: true })).rejects.toThrow(MetaSealError);
    expect(put).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled(); expect(await keys.get(metaKeyName)).toBeNull();
  });
  it('detects dynamic-only lost-key state through the native IndexedDB prefix port without replacing the key', async () => {
    const raw = await openIdbStore({ factory: new IDBFactory(), devicePubkey: DEVICE.pubkey }), keys = memoryKeyStore();
    try {
      await raw.commit({ meta: { [prefix + 'unsupported-future']: 'opaque local-only state' } });
      const put = vi.spyOn(keys, 'put'), commit = vi.spyOn(raw, 'commit');
      await expect(openMetaVault({ ...WHO, store: raw, keyStore: keys, rng: rngOf('native-dynamic-lost'), create: true })).rejects.toThrow(MetaSealError);
      expect(put).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled(); expect(await keys.get(metaKeyName)).toBeNull();
    } finally { await raw.close(); }
  });
  it('preserves bounded read-only retry and refuses actual dynamic reads when the key remains gone', async () => {
    const raw = memoryStore(), keys = memoryKeyStore(), original = vaultOf();
    await raw.commit({ meta: { [intent]: original.seal(intent, 'kept') } });
    let pauses = 0;
    const reader = await openMetaVault({ ...WHO, store: raw, keyStore: keys, rng: rngOf('dynamic-reader'), create: false, pause: async () => { pauses++; } });
    expect(pauses).toBe(5); expect(await keys.get(metaKeyName)).toBeNull();
    await expect(sealedMetaStore(raw, reader).meta(intent)).rejects.toThrow(MetaSealError);
  });
  it('finds a lagging read-only key using dynamic-only presence and opens the original value', async () => {
    const raw = memoryStore(), keys = memoryKeyStore(), key = rngOf('dynamic-shared').bytes(32);
    await keys.put(metaKeyName, key); const original = createMetaVault(key.slice(), rngOf('dynamic-shared-nonce'));
    await raw.commit({ meta: { [proof]: original.seal(proof, 'kept') } });
    let reads = 0, pauses = 0;
    const lagging: KeyStore = { get: async (name) => name === metaKeyName && reads++ < 2 ? null : keys.get(name), put: keys.put, delete: keys.delete };
    const reader = await openMetaVault({ ...WHO, store: raw, keyStore: lagging, rng: rngOf('dynamic-reader'), create: false, pause: async () => { pauses++; } });
    expect(pauses).toBe(2); expect(await sealedMetaStore(raw, reader).meta(proof)).toBe('kept'); reader.wipe(); original.wipe(); key.fill(0);
  });
  it('abandons a blocked prefix presence lookup without creating a key or late commit', async () => {
    const raw = memoryStore(), keys = memoryKeyStore(), abort = new AbortController();
    let release!: (value: boolean) => void;
    raw.metaHasPrefix = vi.fn(name => name === prefix ? new Promise<boolean>((done) => { release = done; }) : Promise.resolve(false));
    const put = vi.spyOn(keys, 'put'), commit = vi.spyOn(raw, 'commit');
    const opening = openMetaVault({ ...WHO, store: raw, keyStore: keys, rng: rngOf('dynamic-cancel'), create: true, signal: abort.signal });
    const rejected = expect(opening).rejects.toMatchObject({ name: 'AbortError' });
    for (let n = 0; n < 50 && !release; n++) await Promise.resolve(); expect(release).toBeTypeOf('function');
    abort.abort(); await rejected; release(false); for (let n = 0; n < 20; n++) await Promise.resolve();
    expect(put).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled();
  });
  it('wipes a key arriving after cancellation during a dynamic-only read-only retry', async () => {
    const raw = memoryStore(), keys = memoryKeyStore(), abort = new AbortController();
    await raw.commit({ meta: { [proof]: 'opaque' } });
    let release!: (value: Uint8Array) => void, reads = 0;
    keys.get = async () => reads++ === 0 ? null : new Promise((done) => { release = done; });
    const opening = openMetaVault({ ...WHO, store: raw, keyStore: keys, rng: rngOf('dynamic-retry-cancel'), create: false, signal: abort.signal });
    const rejected = expect(opening).rejects.toMatchObject({ name: 'AbortError' });
    for (let n = 0; n < 100 && !release; n++) await Promise.resolve(); expect(release).toBeTypeOf('function');
    abort.abort(); await rejected; const late = new Uint8Array(32).fill(9); release(late);
    for (let n = 0; n < 20; n++) await Promise.resolve(); expect(late).toEqual(new Uint8Array(32));
  });
});


describe('fixed sealed camera setup index', () => {
  it('binds index ciphertext to its exact supported name and refuses plaintext or unsupported versions', async () => {
    const raw = memoryStore(), vault = vaultOf(), store = sealedMetaStore(raw, vault);
    expect(isSealedMetaName(DEVICE_SETUP_INDEX_META_NAME)).toBe(true);
    await store.commit({ meta: { [DEVICE_SETUP_INDEX_META_NAME]: 'private bounded index' } });
    const sealed = (await raw.meta(DEVICE_SETUP_INDEX_META_NAME))!;
    expect(sealed.startsWith('m1:')).toBe(true); expect(sealed).not.toContain('private');
    expect(await store.meta(DEVICE_SETUP_INDEX_META_NAME)).toBe('private bounded index');
    expect(() => vault.open(DEVICE_SETUP_JOURNAL_META_PREFIX + 'aa'.repeat(32), sealed)).toThrow(MetaSealError);
    for (const name of ['device-setup:index:v0', 'device-setup:index:v2', DEVICE_SETUP_INDEX_META_NAME + '\n']) {
      expect(() => isSealedMetaName(name)).toThrow(MetaSealError);
    }
    await raw.commit({ meta: { [DEVICE_SETUP_INDEX_META_NAME]: 'planted plaintext' } });
    await expect(store.meta(DEVICE_SETUP_INDEX_META_NAME)).rejects.toThrow(MetaSealError);
  });
  it('refuses fixed-index-only lost-key state before any key creation', async () => {
    const raw = memoryStore(), keys = memoryKeyStore();
    await raw.commit({ meta: { [DEVICE_SETUP_INDEX_META_NAME]: 'opaque existing setup state' } });
    const put = vi.spyOn(keys, 'put'), commit = vi.spyOn(raw, 'commit');
    await expect(openMetaVault({ ...WHO, store: raw, keyStore: keys, rng: rngOf('fixed-setup-lost'), create: true })).rejects.toThrow(MetaSealError);
    expect(put).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled();
  });
});
