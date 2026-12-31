import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeFixtureFamily } from '../../../../test/fixtures/family';
import { wireJson } from '../events/wire';
import { createMetaVault, EPOCH_FANOUT_PROOF_META_PREFIX } from '../keys/meta-seal';
import { epochId, rootFingerprint, tierKey } from '../keys/vault';
import { OpeningScope } from '../opening';
import { fixedClock, insecureSeededRng } from '../ports';
import { memoryStore } from '../store/memory';
import { outboxKeyOf, type EventRow, type OutboxRow } from '../store/store';
import { captureEpochRetryTuple, createEpochRetryEvidence } from './epoch-fanout-evidence';
import type { SourceEpochInventory } from './epoch-fanout-inventory';
import type { EpochFanoutTargets } from './epoch-fanout-proof';
import { captureEpochFanoutRows, inspectEpochFanoutRetries } from './epoch-fanout-retry';
import { EpochFanoutStoreReads } from './epoch-fanout-store';
import { buildEpochWrap } from './epoch-wrap';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanups.splice(0)) await close(); });
async function harness(count = 65) {
  const f = makeFixtureFamily(), v = f.vaults.mum, proofEpoch = epochId(1, v.root), scope = new OpeningScope(), store = memoryStore();
  const keys = new Map(Array.from({ length: count }, (_, index) => { const epoch = epochId(index + 1, v.root); return [epoch, tierKey(v.root, epoch, v.tiers.family!)] as const; }));
  const rest = [...keys.keys()].filter(epoch => epoch !== proofEpoch), chunks: string[][] = [];
  for (let offset = 0; offset < rest.length || !chunks.length; offset += 63) chunks.push([proofEpoch, ...rest.slice(offset, offset + 63)]);
  const inventory: SourceEpochInventory = { plan: { familyId: f.familyId, head: f.record.eventId, person: v.owner, device: f.devices.mumPhone.pubkey,
    vault: v.vaultId, tier: v.tiers.family!, binding: 'ab'.repeat(32), proofEpoch, tierClass: 'family', owner: v.owner, tierName: 'family', readers: null, bindingTier: v.tiers.family!, bindingEpoch: proofEpoch,
    metadata: { config: null, currentRoot: rootFingerprint(v.root), epochs: [...keys.keys()], roots: [rootFingerprint(v.root)], removed: [] }, roots: [rootFingerprint(v.root)] },
    currentEpoch: epochId(count, v.root), keys, chunks, digest: 'cd'.repeat(32), left: 0, lacking: 0 };
  const target = { person: f.people.dad.pubkey, device: f.devices.dadPhone.pubkey, binding: 'ef'.repeat(32) };
  const targets: EpochFanoutTargets = { familyId: f.familyId, head: f.record.eventId, sourcePerson: v.owner, sourceDevice: f.devices.mumPhone.pubkey,
    sourceBinding: inventory.plan.binding, tierClass: 'family', owner: v.owner, readers: null, excluded: [], recipients: [target], waitingForBindings: 0, attested: [] };
  const rng = insecureSeededRng('retry-inspection'), vault = createMetaVault(rng.bytes(32), rng), check = () => scope.check();
  const evidence = createEpochRetryEvidence({ device: f.devices.mumPhone, vault, scope, check });
  const create = async (chunk: number) => {
    const tuple = captureEpochRetryTuple(inventory, target, chunk), built = buildEpochWrap({ inventory, chunkIndex: chunk, device: f.devices.mumPhone,
      recipient: target.device, recipientBinding: target.binding, rng, clock: fixedClock(1800000000), scope, check });
    const sealed = evidence.sealCreated(tuple, built.wire);
    const row: EventRow = { id: built.event.id, wire: built.wire, author: built.event.pubkey, kind: 1059, authored: false, v: null, c: null, storedAt: 1800000000 };
    const queue: OutboxRow = { id: outboxKeyOf({ type: 'event', ref: row.id }), type: 'event', ref: row.id, createdAt: row.storedAt, relays: {} };
    await store.commit({ events: { put: [row] }, outbox: { put: [queue] }, meta: sealed.meta });
    return { tuple, built, sealed, row, queue };
  };
  const run = async (basis = inventory) => {
    const reads = new EpochFanoutStoreReads(store, scope, check);
    try { const rows = captureEpochFanoutRows(await reads.rows(), check), barriers = await reads.barriers();
      return await inspectEpochFanoutRetries({ rows, barriers, inventory: basis, targets, evidence, reads, check }); }
    finally { await reads.drain(); }
  };
  cleanups.push(async () => { scope.cancel(); vault.wipe(); for (const key of keys.values()) key.fill(0); await store.close(); });
  return { f, inventory, target, targets, store, scope, rng, vault, evidence, create, run, check };
}

describe('complete bounded epoch producer retry inspection', () => {
  it('returns every missing tuple and reuses the exact stored prefix without seals, entropy or writes', async () => {
    const h = await harness(), prefix = await h.create(0), rng = vi.spyOn(h.rng, 'bytes'), seal = vi.spyOn(h.vault, 'seal'), commit = vi.spyOn(h.store, 'commit');
    const result = await h.run(); expect(result.existing).toHaveLength(1); expect(result.missing).toHaveLength(1);
    expect(result.existing[0]!.wire).toBe(prefix.built.wire); expect(wireJson(result.existing[0]!.event)).toBe(prefix.built.wire);
    expect(result.missing[0]!.chunkIndex).toBe(1); expect(rng).not.toHaveBeenCalled(); expect(seal).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled();
  });

  it.each(['intent', 'proof', 'row', 'queue'] as const)('refuses missing %s for a prior tuple without returning a favorable missing prefix', async part => {
    const h = await harness(), prior = await h.create(1);
    await h.store.commit(part === 'intent' ? { meta: { [prior.sealed.intentName]: null } } : part === 'proof' ? { meta: { [prior.sealed.proofName]: null } }
      : part === 'row' ? { events: { del: [prior.row.id] } } : { outbox: { del: [prior.queue.id] } });
    await expect(h.run()).rejects.toMatchObject({ reason: 'invalid-local-state' });
  });

  it('reads derivable proof before trusting a damaged retained kind column', async () => {
    const h = await harness(), prior = await h.create(1); await h.store.commit({ events: { put: [{ ...prior.row, kind: 4460 }] }, meta: { [prior.sealed.intentName]: null } });
    const get = vi.spyOn(h.store, 'meta'); await expect(h.run()).rejects.toMatchObject({ reason: 'invalid-local-state' });
    expect(get).toHaveBeenCalledWith(prior.sealed.proofName);
  });

  it('detects retained proof in parked rows and never adopts parked ciphertext as a created event', async () => {
    const h = await harness(), prior = await h.create(0);
    await h.store.commit({ events: { del: [prior.row.id] }, parked: { put: [{ id: prior.row.id, wire: prior.row.wire, author: prior.row.author,
      reason: 'unknown', since: 1, nextRetry: null }] } });
    const get = vi.spyOn(h.store, 'meta'); await expect(h.run()).rejects.toMatchObject({ reason: 'invalid-local-state' }); expect(get).toHaveBeenCalledWith(prior.sealed.proofName);
  });

  it('retains valid prior inventory tuples as historical without crediting or resealing them for the current basis', async () => {
    const h = await harness(), prior = await h.create(0), seal = vi.spyOn(h.vault, 'seal');
    const result = await h.run({ ...h.inventory, digest: 'de'.repeat(32) }); expect(result.existing).toEqual([]); expect(result.missing).toHaveLength(2);
    expect(result.retainedIds.has(prior.row.id)).toBe(true); expect(seal).not.toHaveBeenCalled(); expect((await h.store.events())[0]!.wire).toBe(prior.built.wire);
  });

  it('detects an addressable historical orphan even when none of its tuples are current', async () => {
    const h = await harness(), prior = await h.create(0); await h.store.commit({ meta: { [prior.sealed.intentName]: null } });
    await expect(h.run({ ...h.inventory, digest: 'de'.repeat(32) })).rejects.toMatchObject({ reason: 'invalid-local-state' });
  });

  it('a proof whose row and intent have both been deleted is read and says nothing', async () => {
    const h = await harness(), prior = await h.create(0);
    await h.store.commit({ events: { del: [prior.row.id] }, outbox: { del: [prior.queue.id] }, meta: { [prior.sealed.intentName]: null } });
    const result = await h.run(); expect(result.missing).toHaveLength(2); expect(result.existing).toEqual([]);
    expect(await h.store.meta(prior.sealed.proofName)).not.toBeNull();
  });

  it('never adopts received unproven ciphertext or attaches new local evidence to it', async () => {
    const h = await harness(), prior = await h.create(0); await h.store.commit({ meta: { [prior.sealed.intentName]: null, [prior.sealed.proofName]: null }, events: { put: [{ ...prior.row, imported: true }] } });
    const seal = vi.spyOn(h.vault, 'seal'), result = await h.run(); expect(result.existing).toEqual([]); expect(result.missing).toHaveLength(2); expect(seal).not.toHaveBeenCalled();
  });

  it('finds corrupt late tuple evidence before any favorable missing subset can be returned', async () => {
    const h = await harness(), late = await h.create(1); await h.store.commit({ meta: { [late.sealed.proofName]: 'm1:corrupt' } });
    await expect(h.run()).rejects.toThrow();
  });

  it('spends no read on what this device queued: one read of the proof names, however many queue rows', async () => {
    const h = await harness(1), rows = Array.from({ length: 8300 }, (_, index): EventRow => ({ id: index.toString(16).padStart(64, '0'), wire: '{}',
      kind: 9999, author: 'aa'.repeat(32), authored: false, v: null, c: null, storedAt: 1 }));
    await h.store.commit({ events: { put: rows }, outbox: { put: rows.map((row): OutboxRow => ({ id: outboxKeyOf({ type: 'event', ref: row.id }), type: 'event', ref: row.id, createdAt: 1, relays: {} })) } });
    const meta = vi.spyOn(h.store, 'meta'), names = vi.spyOn(h.store, 'metaNames');
    expect((await h.run()).missing).toHaveLength(1); expect(meta.mock.calls.length).toBeLessThan(5); expect(names).toHaveBeenCalledTimes(1);
  });

  it('notices a stale proof with no queue row, under no current tuple', async () => {
    const h = await harness(), prior = await h.create(0); await h.store.commit({ outbox: { del: [prior.queue.id] } });
    const other = { ...h.inventory, digest: 'ce'.repeat(32) };
    await expect(h.run(other)).rejects.toThrow();
  });

  it('leaves alone a proof whose wrap has left the store, and one that does not open at no held row\'s name', async () => {
    const h = await harness(), prior = await h.create(0); await h.store.commit({ events: { del: [prior.row.id] }, outbox: { del: [prior.queue.id] }, meta: { [prior.sealed.intentName]: null } });
    const other = { ...h.inventory, digest: 'ce'.repeat(32) };
    expect((await h.run(other)).existing).toEqual([]);
    await h.store.commit({ meta: { [`${EPOCH_FANOUT_PROOF_META_PREFIX}${'ab'.repeat(32)}`]: 'm1:corrupt' } });
    expect((await h.run(other)).existing).toEqual([]);
  });

  it('refuses a proof that does not open at a held row\'s name, under no current tuple', async () => {
    const h = await harness(), prior = await h.create(0); await h.store.commit({ meta: { [prior.sealed.proofName]: 'm1:corrupt' } });
    await expect(h.run({ ...h.inventory, digest: 'ce'.repeat(32) })).rejects.toThrow();
  });

  it('counts the proofs within the same 8192 actual Store-read budget', async () => {
    const h = await harness(1);
    const prior = await h.create(0), sealed = await h.store.meta(prior.sealed.proofName);
    // Copies of a real proof value under other names don't open, so they cost one read each; the budget is reached by a store holding as many names as it has reads.
    expect(sealed).not.toBeNull();
    const many = Object.fromEntries(Array.from({ length: 8192 }, (_, index) => [`${EPOCH_FANOUT_PROOF_META_PREFIX}${index.toString(16).padStart(63, '0')}f`, sealed]));
    await h.store.commit({ meta: { ...many } });
    await expect(h.run()).rejects.toMatchObject({ reason: 'scope-too-large' });
  });

  it('spends no read on a row this device did not queue, however many there are', async () => {
    const h = await harness(1), rows = Array.from({ length: 16500 }, (_, index): EventRow => ({ id: index.toString(16).padStart(64, '0'), wire: '{}',
      kind: 1059, author: 'aa'.repeat(32), authored: false, v: null, c: null, storedAt: 1 }));
    await h.store.commit({ events: { put: rows } }); const meta = vi.spyOn(h.store, 'meta');
    expect((await h.run()).missing).toHaveLength(1); expect(meta.mock.calls.length).toBeLessThan(5);
  });

  it('owns row and receipt fields before later provider callbacks can mutate the original returned objects', async () => {
    const h = await harness(), prior = await h.create(0), original = await h.store.readAll();
    original.outbox[0]!.relays['wss://relay.example'] = { state: 'ok', attempts: 1, nextAt: null };
    const owned = captureEpochFanoutRows(original, h.check);
    original.events[0]!.wire = '{}'; original.outbox[0]!.relays['wss://relay.example']!.state = 'pending';
    expect(owned.events[0]!.wire).toBe(prior.built.wire); expect(owned.outbox[0]!.relays['wss://relay.example']!.state).toBe('ok');
  });

  it('bounds duplicate queue, receipt and dependency occurrences before allocating unbounded retry state', async () => {
    const h = await harness(), prior = await h.create(0), rows = await h.store.readAll();
    rows.outbox = Array(262_145).fill(prior.queue); expect(() => captureEpochFanoutRows(rows, h.check)).toThrowError(expect.objectContaining({ reason: 'scope-too-large' }));
    rows.outbox = [{ ...prior.queue, needs: Array(2_097_153).fill('ab'.repeat(32)) }];
    expect(() => captureEpochFanoutRows(rows, h.check)).toThrowError(expect.objectContaining({ reason: 'scope-too-large' }));
  });
});
