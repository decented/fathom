import { describe, expect, it, vi } from 'vitest';
import { makeFixtureFamily } from '../../../../test/fixtures/family';
import { equalBytes, fromHex, toHex, utf8 } from '../bytes';
import { epochIndexName, epochKeyName, loadKeyRing, rootKeyName, storeEpochKey } from '../keys/keyring';
import { epochId, rootFingerprint, tierKey } from '../keys/vault';
import { OpeningScope } from '../opening';
import { memoryKeyStore, type KeyStore } from '../ports';
import { EPOCH_STATE_MAX_BYTES, EPOCH_STATE_MAX_READS, EpochProtectedReads, freshEpochBaseline } from './device-epoch-state';

const keyPrimitives = { loadKeyRing, epochKeyName, epochIndexName, rootKeyName };
const f = makeFixtureFamily(), vault = f.vaults.mum, tier = vault.tiers.family!, epoch = epochId(1, vault.root);
function capsule() {
  const key = tierKey(vault.root, epoch, tier);
  try { return { v: 1, familyId: f.familyId, recipientPerson: f.people.dad.pubkey, vaultOwner: vault.owner, vaultId: vault.vaultId,
    tierId: tier, tierClass: 'family', epochs: { [epoch]: toHex(key) }, receipt: { record: f.record.eventId, recipientBinding: '11'.repeat(32), senderBinding: '22'.repeat(32), sender: f.devices.mumPhone.pubkey, outer: '33'.repeat(32) } }; }
  finally { key.fill(0); }
}
async function setup(store = memoryKeyStore()) {
  const actual = await loadKeyRing({ records: [f.record], keyStore: memoryKeyStore(), record: f.record, vaultConfigs: new Map() });
  const scope = new OpeningScope(), current = vi.fn(), reads = new EpochProtectedReads(store, scope, current);
  const load = () => freshEpochBaseline({ keyPrimitives, reads, actual, record: f.record, records: f.records, vaultConfigs: new Map(), person: f.people.dad.pubkey, scope });
  return { store, actual, scope, current, reads, load, close: async () => { scope.cancel(); actual.close(); await reads.drain(); } };
}
function gate<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }

describe('private accepted epoch knowledge snapshot', () => {
  it.each(['capsule', 'indexed'] as const)('discovers fresh accepted %s material without publishing it into the old actual ring', async source => {
    const h = await setup();
    try {
      if (source === 'capsule') await h.store.put(`epoch-set:${tier}`, utf8(JSON.stringify(capsule())));
      else { await h.store.put(epochIndexName(tier), utf8(JSON.stringify([epoch]))); await h.store.put(epochKeyName(tier, epoch), tierKey(vault.root, epoch, tier)); }
      const get = vi.spyOn(h.store, 'get'), baseline = await h.load(), copy = baseline.keyFor(tier, epoch)!;
      expect(copy).toEqual(tierKey(vault.root, epoch, tier)); copy.fill(0); expect(baseline.keyFor(tier, epoch)).toEqual(tierKey(vault.root, epoch, tier));
      expect(h.actual.keyFor(tier, epoch)).toBeNull(); expect(get.mock.calls.filter(([name]) => name === epochIndexName(tier))).toHaveLength(1);
      baseline.check(); h.scope.cancel(); expect(() => baseline.keyFor(tier, epoch)).toThrow(expect.objectContaining({ name: 'AbortError' }));
    } finally { await h.close(); }
  });
  it('retains actual held keys when their protected value has vanished', async () => {
    const store = memoryKeyStore(); await store.put(epochKeyName(tier, epoch), tierKey(vault.root, epoch, tier));
    const actual = await loadKeyRing({ records: [f.record], keyStore: store, record: f.record, vaultConfigs: new Map() });
    await store.delete(epochKeyName(tier, epoch)); const h = await setup(store);
    try {
      const baseline = await freshEpochBaseline({ keyPrimitives, reads: h.reads, actual, record: f.record, records: f.records, vaultConfigs: new Map(), person: f.people.dad.pubkey, scope: h.scope });
      expect(baseline.keyFor(tier, epoch)).toEqual(tierKey(vault.root, epoch, tier)); baseline.check();
      expect(baseline.freshKeyFor(tier, epoch)).toBeNull(); expect(baseline.hasDurable(tier, epoch)).toBe(false);
      expect(baseline.freshWriteTier(vault.owner, 'family', tier)).toBeNull();
    } finally { actual.close(); await h.close(); }
  });
  it('uses the actual fresh canonical write choice without replacing the live ring', async () => {
    const store = memoryKeyStore(), fp = rootFingerprint(vault.root), root = fromHex(vault.root, 32);
    await store.put(rootKeyName(vault.vaultId, fp), root); root.fill(0);
    const actual = await loadKeyRing({ records: [f.record], keyStore: store, record: f.record, vaultConfigs: new Map() }), next = epochId(3, vault.root), key = tierKey(vault.root, next, tier);
    await storeEpochKey(store, tier, next, key); key.fill(0); const h = await setup(store);
    try {
      const baseline = await freshEpochBaseline({ keyPrimitives, reads: h.reads, actual, record: f.record, records: f.records, vaultConfigs: new Map(), person: f.people.dad.pubkey, scope: h.scope });
      const selected = baseline.freshWriteTier(vault.owner, 'family', tier)!;
      expect(selected.epochId).toBe(next); expect(selected.key).toEqual(tierKey(vault.root, next, tier));
      const live = actual.writeTier(vault.owner, 'family', tier)!; expect(live.epochId).toBe(epoch); live.key.fill(0);
      expect(baseline.rootFrontier(tier)).toContain(fp); h.scope.cancel();
      expect(selected.key.some(byte => byte !== 0)).toBe(true); selected.key.fill(0);
      expect(() => baseline.rootFrontier(tier)).toThrow(expect.objectContaining({ name: 'AbortError' }));
    } finally { actual.close(); await h.close(); }
  });
  it.each(['freshKeyFor', 'freshWriteTier'] as const)('clears a provisional %s result if lookup reentrancy retires its scope', async operation => {
    const h = await setup(), root = fromHex(vault.root, 32); await h.store.put(rootKeyName(vault.vaultId, rootFingerprint(vault.root)), root); root.fill(0);
    const expected = tierKey(vault.root, epoch, tier), baseline = await h.load(), original = Uint8Array.prototype.slice, copies: Uint8Array[] = [];
    const spy = vi.spyOn(Uint8Array.prototype, 'slice').mockImplementation(function(this: Uint8Array, start?: number, end?: number) {
      const copy = original.call(this, start, end);
      if (this.length === 32 && equalBytes(this, expected)) { copies.push(copy); if (copies.length === (operation === 'freshKeyFor' ? 2 : 1)) h.scope.cancel(); }
      return copy;
    });
    try {
      expect(() => operation === 'freshKeyFor' ? baseline.freshKeyFor(tier, epoch) : baseline.freshWriteTier(vault.owner, 'family', tier)).toThrow(expect.objectContaining({ name: 'AbortError' }));
      expect(copies).toHaveLength(operation === 'freshKeyFor' ? 2 : 1);
      expect(copies.every(copy => copy.every(byte => byte === 0))).toBe(true);
    } finally { spy.mockRestore(); expected.fill(0); await h.close(); }
  });
  it.each([1, 2])('refuses discovered overlap conflicts and preserves old known keys (epoch %s)', async n => {
    const selected = epochId(n, vault.root), store = memoryKeyStore(), old = tierKey(vault.root, selected, tier);
    await store.put(epochIndexName(tier), utf8(JSON.stringify([selected]))); await store.put(epochKeyName(tier, selected), old);
    const actual = await loadKeyRing({ records: [f.record], keyStore: store, record: f.record, vaultConfigs: new Map() });
    await store.put(epochKeyName(tier, selected), new Uint8Array(32).fill(9)); const h = await setup(store);
    try {
      const loading = freshEpochBaseline({ keyPrimitives, reads: h.reads, actual, record: f.record, records: f.records, vaultConfigs: new Map(), person: f.people.dad.pubkey, scope: h.scope });
      if (n === 1) await expect(loading).rejects.toMatchObject({ reason: 'key-conflict' });
      else {
        const baseline = await loading;
        expect(baseline.keyFor(tier, selected)).toEqual(old); expect(() => baseline.check()).toThrow(expect.objectContaining({ reason: 'key-conflict' }));
      }
      expect(actual.keyFor(tier, selected)).toEqual(old);
    } finally { old.fill(0); actual.close(); await h.close(); }
  });
  it.each(['utf8', 'object', 'member', '257', '65537'] as const)('refuses malformed or oversized indices before tolerant canonical loading (%s)', async fault => {
    const h = await setup(), name = epochIndexName(tier);
    const raw = fault === 'utf8' ? new Uint8Array([91, 255, 93]) : utf8(fault === 'object' ? '{}' : fault === 'member' ? JSON.stringify([epoch, 'bad']) : fault === '257' ? JSON.stringify(Array(257).fill(epoch)) : JSON.stringify([epoch]) + ' '.repeat(65537 - JSON.stringify([epoch]).length));
    await h.store.put(name, raw); const get = vi.spyOn(h.store, 'get'), put = vi.spyOn(h.store, 'put');
    try {
      await expect(h.load()).rejects.toMatchObject({ reason: ['257', '65537'].includes(fault) ? 'scope-too-large' : 'invalid-local-state' });
      const count = get.mock.calls.length; await expect(h.reads.get('later')).rejects.toThrow(); expect(get.mock.calls.length).toBe(count); expect(put).not.toHaveBeenCalled();
      expect(await h.store.get(name)).toEqual(raw);
    } finally { raw.fill(0); await h.close(); }
  });
  it('accepts exactly 256 decoded index occurrences and 65536 bytes, including duplicates', async () => {
    const h = await setup(), text = JSON.stringify(Array(256).fill(epoch)); await h.store.put(epochIndexName(tier), utf8(text + ' '.repeat(65536 - text.length)));
    await h.store.put(epochKeyName(tier, epoch), tierKey(vault.root, epoch, tier)); const get = vi.spyOn(h.store, 'get');
    try { const baseline = await h.load(); expect(baseline.keyFor(tier, epoch)).toEqual(tierKey(vault.root, epoch, tier)); expect(get.mock.calls.filter(([name]) => name === epochKeyName(tier, epoch))).toHaveLength(1); }
    finally { await h.close(); }
  });
  it('does not let ordinary key-loader tolerance hide a protected provider failure', async () => {
    const store = memoryKeyStore(), get = store.get.bind(store); store.get = vi.fn(async name => { if (name.startsWith('root:')) throw Error('private provider detail'); return get(name); });
    const h = await setup(store);
    try { await expect(h.load()).rejects.toMatchObject({ reason: 'storage-error' }); expect(() => h.reads.check()).toThrow(expect.objectContaining({ reason: 'storage-error' })); }
    finally { await h.close(); }
  });
  it('does not turn a malformed indexed raw key into absence', async () => {
    const h = await setup(); await h.store.put(epochIndexName(tier), utf8(JSON.stringify([epoch]))); await h.store.put(epochKeyName(tier, epoch), new Uint8Array(31));
    try { await expect(h.load()).rejects.toMatchObject({ reason: 'invalid-local-state' }); }
    finally { await h.close(); }
  });
  it('detects a capsule conflict at an unindexed raw key name', async () => {
    const h = await setup(); await h.store.put(`epoch-set:${tier}`, utf8(JSON.stringify(capsule()))); await h.store.put(epochKeyName(tier, epoch), new Uint8Array(32).fill(9));
    try { await expect(h.load()).rejects.toThrow(); }
    finally { await h.close(); }
  });
  it('owns cached values, returns independent copies, and caches explicit absence', async () => {
    const h = await setup(); await h.store.put('value', new Uint8Array([7, 8])); const get = vi.spyOn(h.store, 'get');
    try {
      const first = await h.reads.get('value'); first!.fill(0); expect(await h.reads.get('value')).toEqual(new Uint8Array([7, 8]));
      expect(await h.reads.get('missing')).toBeNull(); await h.store.put('missing', new Uint8Array([9])); expect(await h.reads.get('missing')).toBeNull();
      expect(get.mock.calls).toEqual([['value'], ['missing']]);
    } finally { await h.close(); }
  });
  it('shares a physically pending read without returning aliases', async () => {
    const h = await setup(), started = gate<void>(), held = gate<Uint8Array | null>(); h.store.get = vi.fn(() => { started.resolve(); return held.promise; });
    try {
      const first = h.reads.get('same'), second = h.reads.get('same'); await started.promise; held.resolve(new Uint8Array([4]));
      const [a, b] = await Promise.all([first, second]); expect(h.store.get).toHaveBeenCalledTimes(1); a!.fill(0); expect(b).toEqual(new Uint8Array([4]));
    } finally { await h.close(); }
  });
  it('retains actual read ownership after cancellation and clears its late buffer before retirement', async () => {
    const h = await setup(), started = gate<void>(), held = gate<Uint8Array | null>(); h.store.get = vi.fn(() => { started.resolve(); return held.promise; });
    const read = h.reads.get('blocked'); await started.promise; h.scope.cancel(); let drained = false; const drain = h.reads.drain().then(() => { drained = true; });
    await Promise.resolve(); expect(drained).toBe(false); const late = new Uint8Array([3, 4]); held.resolve(late);
    await expect(read).rejects.toMatchObject({ name: 'AbortError' }); await drain; expect(late).toEqual(new Uint8Array(2)); expect(h.store.get).toHaveBeenCalledTimes(1); await h.close();
  });
  it('checks current state after actual getter lookup and dispatches no revoked read', async () => {
    const h = await setup(), dispatch = vi.fn(async () => null); let revoked = false;
    Object.defineProperty(h.store, 'get', { get() { revoked = true; return dispatch; } }); h.current.mockImplementation(() => { if (revoked) throw Error('stale'); });
    try { await expect(h.reads.get('never')).rejects.toMatchObject({ reason: 'storage-error' }); expect(dispatch).not.toHaveBeenCalled(); }
    finally { await h.close(); }
  });
  it('bounds distinct physical reads without truncation or eviction', async () => {
    const h = await setup(), get = vi.spyOn(h.store, 'get');
    try { for (let n = 0; n < EPOCH_STATE_MAX_READS; n++) expect(await h.reads.get(`missing-${n}`)).toBeNull(); await expect(h.reads.get('overflow')).rejects.toMatchObject({ reason: 'scope-too-large' }); expect(get).toHaveBeenCalledTimes(EPOCH_STATE_MAX_READS); }
    finally { await h.close(); }
  });
  it('accepts exactly the cache byte bound and clears an overflowing provider result', async () => {
    const h = await setup(), first = new Uint8Array(EPOCH_STATE_MAX_BYTES).fill(1), next = new Uint8Array([2]);
    h.store.get = vi.fn(async name => name === 'first' ? first : next);
    try { const copy = await h.reads.get('first'); expect(copy?.length).toBe(EPOCH_STATE_MAX_BYTES); copy!.fill(0); await expect(h.reads.get('next')).rejects.toMatchObject({ reason: 'scope-too-large' }); expect(next[0]).toBe(0); expect(first[0]).toBe(1); }
    finally { await h.close(); }
    expect(first.every(byte => byte === 0)).toBe(true);
  });
  it('clears a provider buffer when the current-state callback cancels without throwing', async () => {
    const h = await setup(), exposed = new Uint8Array([9, 7]); let armed = false;
    h.store.get = vi.fn(async () => { armed = true; return exposed; }); h.current.mockImplementation(() => { if (armed) h.scope.cancel(); });
    try { await expect(h.reads.get('late-cancel')).rejects.toMatchObject({ name: 'AbortError' }); expect(exposed).toEqual(new Uint8Array(2)); }
    finally { await h.close(); }
  });
});
