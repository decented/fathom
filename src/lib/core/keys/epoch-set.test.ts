import { setImmediate } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import { makeFixtureFamily } from '../../../../test/fixtures/family';
import { fromHex, toHex, utf8 } from '../bytes';
import { fixedClock, inProcessLocks, insecureSeededRng, memoryKeyStore } from '../ports';
import { openFathom } from '../session';
import { memoryStore } from '../store/memory';
import { META } from '../store/store';
import { epochKeyName, loadKeyRing, rootKeyName } from './keyring';
import { epochId, rootFingerprint, tierKey } from './vault';

const f = makeFixtureFamily(), source = f.vaults.mum, recipient = f.people.dad.pubkey, tier = source.tiers.family!;
const epoch = epochId(3, source.root), key = () => tierKey(source.root, epoch, tier), name = `epoch-set:${tier}`;
function capsule() {
  const bytes = key();
  try { return { v: 1, familyId: f.record.familyId, recipientPerson: recipient, vaultOwner: source.owner, vaultId: source.vaultId, tierId: tier, tierClass: 'family', epochs: { [epoch]: toHex(bytes) },
    receipt: { record: f.record.eventId, recipientBinding: '11'.repeat(32), senderBinding: '22'.repeat(32), sender: f.devices.mumPhone.pubkey, outer: '33'.repeat(32) } }; }
  finally { bytes.fill(0); }
}
async function stored(value: unknown = capsule()) { const store = memoryKeyStore(); await store.put(name, utf8(JSON.stringify(value))); return store; }
async function until(check: () => boolean) { for (let i = 0; i < 1000; i++) { if (check()) return; await setImmediate(); } throw Error('protected load did not reach fixture gate'); }
const args = (keyStore: ReturnType<typeof memoryKeyStore>) => ({ keyStore, record: f.record, records: [f.record], vaultConfigs: new Map(), recipientPerson: recipient });

describe('protected accepted epoch sets are strict read-side state', () => {
  it('loads a contextual protected family set without a source root or raw epoch index, owns copies, and closes', async () => {
    const store = await stored(), put = vi.spyOn(store, 'put'), ring = await loadKeyRing(args(store));
    try {
      expect(ring.keyFor(tier, epoch)).toEqual(key()); expect(ring.hasDeliveredEpoch(tier, epoch)).toBe(true);
      expect(ring.hasAnyDeliveredEpoch(tier)).toBe(true); expect(ring.writeTier(source.owner, 'family')?.epochId).toBe(epoch);
      const copy = ring.keyFor(tier, epoch)!; copy.fill(0); expect(ring.keyFor(tier, epoch)).toEqual(key());
      expect(ring.hasRoot(source.vaultId)).toBe(false); expect(put).not.toHaveBeenCalled();
    } finally { ring.close(); }
    expect(ring.keyFor(tier, epoch)).toBeNull(); expect(ring.hasAnyDeliveredEpoch(tier)).toBe(false);
    expect(await store.get(name)).toEqual(utf8(JSON.stringify(capsule())));
  });
  it.each([undefined, f.people.sam.pubkey, 'bad'])('requires the actual recipient context when a capsule exists (%s)', async recipientPerson => {
    const store = await stored(); await expect(loadKeyRing({ ...args(store), recipientPerson })).rejects.toThrow();
  });
  it.each(['familyId', 'recipientPerson', 'vaultOwner', 'vaultId', 'tierId', 'tierClass'] as const)('rejects mismatching %s rather than ignoring protected state', async field => {
    const value = capsule(); (value as Record<string, unknown>)[field] = field === 'tierClass' ? 'private' : '00'.repeat(['familyId', 'vaultId', 'tierId'].includes(field) ? 16 : 32);
    const store = await stored(value); await expect(loadKeyRing(args(store))).rejects.toThrow();
  });
  it.each(['newer', 'missing', 'extra', 'bad-receipt', 'empty', 'bad-key', 'bad-epoch', 'too-many', 'too-large', 'utf8'] as const)('refuses malformed/newer/oversized capsule state without replacing it (%s)', async fault => {
    const value: Record<string, unknown> = capsule();
    if (fault === 'newer') value.v = 2;
    if (fault === 'missing') delete value.receipt;
    if (fault === 'extra') value.root = '00'.repeat(32);
    if (fault === 'bad-receipt') value.receipt = { ...capsule().receipt, sender: 'not-hex' };
    if (fault === 'empty') value.epochs = {};
    if (fault === 'bad-key') value.epochs = { [epoch]: 'FF'.repeat(32) };
    if (fault === 'bad-epoch') value.epochs = { 'e0-12345678': toHex(key()) };
    if (fault === 'too-many') value.epochs = Object.fromEntries(Array.from({ length: 257 }, (_, i) => [`e${i + 1}-12345678`, '12'.repeat(32)]));
    const store = await stored(value);
    if (fault === 'too-large') await store.put(name, utf8(' '.repeat(65537)));
    if (fault === 'utf8') await store.put(name, new Uint8Array([123, 255, 125]));
    const before = await store.get(name), put = vi.spyOn(store, 'put');
    await expect(loadKeyRing(args(store))).rejects.toThrow(); expect(put).not.toHaveBeenCalled(); expect(await store.get(name)).toEqual(before);
  });
  it('detects an unindexed legacy raw conflict and does not let capsule precedence hide it', async () => {
    const store = await stored(); await store.put(epochKeyName(tier, epoch), new Uint8Array(32).fill(9));
    await expect(loadKeyRing(args(store))).rejects.toThrow(); expect(await store.get(epochKeyName(tier, epoch))).toEqual(new Uint8Array(32).fill(9));
  });
  it('detects a root-derived conflict and accepts matching legacy/root bytes', async () => {
    const value = capsule(); value.epochs[epoch] = '99'.repeat(32); const bad = await stored(value);
    await bad.put(rootKeyName(source.vaultId, rootFingerprint(source.root)), fromHex(source.root, 32));
    await expect(loadKeyRing(args(bad))).rejects.toThrow();
    const good = await stored(); await good.put(rootKeyName(source.vaultId, rootFingerprint(source.root)), fromHex(source.root, 32)); await good.put(epochKeyName(tier, epoch), key());
    const ring = await loadKeyRing(args(good)); try { expect(ring.keyFor(tier, epoch)).toEqual(key()); expect(ring.hasDeliveredEpoch(tier, epoch)).toBe(true); } finally { ring.close(); }
  });
  it('retains historical receipt evidence through a later record head without reauthorizing its sender', async () => {
    const store = await stored(), record = { ...f.record, version: f.record.version + 1, eventId: '44'.repeat(32) };
    const ring = await loadKeyRing({ ...args(store), record, records: [record] }); try { expect(ring.keyFor(tier, epoch)).toEqual(key()); } finally { ring.close(); }
  });
  it('passes the actual session person through set-family, refresh and cold reopen', async () => {
    const keys = await stored(), store = memoryStore(), deps = { store, keyStore: keys, person: recipient, device: f.devices.dadPhone, signer: null,
      locks: inProcessLocks(), clock: fixedClock(1800000000), rng: insecureSeededRng('capsule-session') };
    const core = await openFathom(deps);
    try {
      await core.setFamily({ anchor: f.people.mum.pubkey, familyId: f.familyId, records: f.recordEvents });
      expect(core.canReadEpoch(tier, epoch)).toBe(true); const revision = core.keyAccessRevision;
      await core.refreshKeys(); expect(core.canReadEpoch(tier, epoch)).toBe(true); expect(core.keyAccessRevision).not.toBe(revision);
      expect(await store.meta(name)).toBeNull(); expect(await store.meta(META.counter)).toBeNull(); expect(await store.outbox()).toEqual([]);
    } finally { await core.close(); }
    const reopened = await openFathom(deps); try { expect(reopened.canReadEpoch(tier, epoch)).toBe(true); } finally { await reopened.close(); await store.close(); }
  });
  it('loads the full 256-epoch bound without eviction and accepts exactly 64KiB encoded input', async () => {
    const value = capsule(); value.epochs = Object.fromEntries(Array.from({ length: 256 }, (_, i) => [`e${i + 1}-12345678`, '12'.repeat(32)]));
    const store = await stored(value), text = JSON.stringify(value); await store.put(name, utf8(text + ' '.repeat(65536 - utf8(text).length)));
    const ring = await loadKeyRing(args(store));
    try { for (let i = 1; i <= 256; i++) expect(ring.hasDeliveredEpoch(tier, `e${i}-12345678`)).toBe(true); expect(ring.keyFor(tier, 'e256-12345678')).toEqual(new Uint8Array(32).fill(18)); }
    finally { ring.close(); }
  });
  it('captures the request before lazy loading and never dispatches after cancellation at that boundary', async () => {
    const store = await stored(), request = args(store), loading = loadKeyRing(request); request.recipientPerson = f.people.sam.pubkey;
    const ring = await loading; try { expect(ring.hasDeliveredEpoch(tier, epoch)).toBe(true); } finally { ring.close(); }
    const abort = new AbortController(), get = vi.spyOn(store, 'get');
    const cancelled = loadKeyRing({ ...args(store), signal: abort.signal }); abort.abort();
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' }); await setImmediate(); expect(get).not.toHaveBeenCalled();
  });
  it('does not expose ambiguous tiers, or read their capsule as a grant', async () => {
    const store = await stored(), get = vi.spyOn(store, 'get');
    const record = { ...f.record, vaults: f.record.vaults.map(entry => entry.pubkey === f.people.dad.pubkey ? { ...entry, tiers: { ...entry.tiers, family: tier } } : entry) };
    const ring = await loadKeyRing({ ...args(store), record, records: [record] }); try { expect(ring.keyFor(tier, epoch)).toBeNull(); expect(get.mock.calls.some(([keyName]) => keyName === name)).toBe(false); } finally { ring.close(); }
  });
  it('clears partial roots and decoded keys on a later strict read failure and never returns a partial ring', async () => {
    const store = await stored(); await store.put(rootKeyName(source.vaultId, rootFingerprint(source.root)), fromHex(source.root, 32));
    const get = store.get.bind(store), exposed: Uint8Array[] = [];
    store.get = async keyName => { if (keyName === name) throw Error('capsule unavailable'); const bytes = await get(keyName); if (bytes) exposed.push(bytes); return bytes; };
    await expect(loadKeyRing(args(store))).rejects.toThrow('capsule unavailable'); expect(exposed.length).toBeGreaterThan(0); expect(exposed.every(bytes => bytes.every(byte => byte === 0))).toBe(true);
  });
  it('zeros partial and late provider data on cancellation with no later dispatch', async () => {
    const store = await stored(), abort = new AbortController(), get = store.get.bind(store); let release!: (bytes: Uint8Array) => void;
    const exposed: Uint8Array[] = [], names: string[] = [];
    store.get = async keyName => { names.push(keyName); if (keyName === name) return new Promise<Uint8Array>(done => { release = done; }); const bytes = await get(keyName); if (bytes) exposed.push(bytes); return bytes; };
    const loading = loadKeyRing({ ...args(store), signal: abort.signal }), cancelled = expect(loading).rejects.toMatchObject({ name: 'AbortError' }); await until(() => !!release);
    abort.abort(); await cancelled; const count = names.length, late = utf8(JSON.stringify(capsule())); release(late); await until(() => late.every(byte => byte === 0));
    expect(names).toHaveLength(count); expect(exposed.every(bytes => bytes.every(byte => byte === 0))).toBe(true);
  });
});
