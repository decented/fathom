import { scenario } from '../../../../test/fixtures/scenario';
import { afterEach, expect, test } from 'vitest';
import { prepareWrapOriginFixture } from '../../../../test/fixtures/wrap-origin';
import type { SessionOutbox } from './outbox-session';
import { epochIndexName, rootKeyName } from '../keys/keyring';
import { epochId, rootFingerprint } from '../keys/vault';
import { utf8 } from '../bytes';
import { newDeviceKey } from '../events/fact-event';
import { deviceItemId } from '../facts/fields';
import { insecureSeededRng } from '../ports';
import { createMetaVault, EPOCH_FANOUT_PROOF_META_PREFIX, metaKeyName } from '../keys/meta-seal';
import { OpeningScope } from '../opening';
import { createEpochRetryEvidence } from './epoch-fanout-evidence';

/**
 * Keys line, part 2 (R1 and R2'): an earlier delivery of this device under the CURRENT record version whose tuple no longer matches the current inventory
 * answers `superseded` only when the current version's staged deliveries to the same recipient cover it; every other mismatch keeps `invalid-local-state`.
 * And a `family` inventory that fails `no-root` for a successor root the accepted config names and this device has not installed answers `state-not-ready`;
 * a missing root of the record itself keeps `invalid-local-state`. Real Core, synthetic keys, memory store.
 */
const fixtures: Awaited<ReturnType<typeof prepareWrapOriginFixture>>[] = [];
afterEach(async () => { for (const h of fixtures.splice(0)) await h.close(); });
const CONFIG_ITEM = '81'.repeat(16);

async function fixture(options: { dadDevices?: ReturnType<typeof newDeviceKey>[] } = {}) {
  const h = await prepareWrapOriginFixture({ count: 1, ...options }); fixtures.push(h);
  const port = h.core.outbox() as SessionOutbox, v = h.s.fx.vaults.mum;
  const endpoint = (await port.read()).configuration.relays[0]!.id;
  const at = (wrapId: string) => ({ expectedRecord: h.head, wrapId, endpoint });
  /** Both the lane's inspection and the prepare the publisher calls; a ready token is released at once. */
  const answer = async (wrapId = h.epochRow.id) => {
    const inspected = await port.inspectEpochPublication(at(wrapId)), prepared = await port.prepareEpochPublication(at(wrapId));
    if (prepared.kind === 'ready') port.releaseEpochPublication(prepared.token);
    return { inspected: inspected.kind === 'refused' ? inspected.reason : inspected.kind, prepared: prepared.kind === 'refused' ? prepared.reason : prepared.kind };
  };
  const stage = async () => h.core.ensureFamilyEpochFanout({ expectedRecord: h.head, maxWraps: 8 });
  /** This device's staged epoch deliveries, by wrap id, with their sealed tuples. */
  const staged = async () => (await h.opened('epoch-fanout:p1:')).map(value => ({ wrapId: value.value.wrapId as string, tuple: value.value.tuple as { chunkIndex: number; epochs: string[]; inventoryDigest: string; head: string } }));
  const index = async (epochs: string[]) => h.keys.put(epochIndexName(v.tiers.family!), utf8(JSON.stringify(epochs)));
  return { h, port, v, endpoint, answer, stage, staged, index };
}

/** The earlier delivery's sealed tuple as staging wrote it. */
const storedTuple = async (h: Awaited<ReturnType<typeof fixture>>['h']) => (await h.opened('epoch-fanout:p1:')).find(value => value.value.wrapId === h.epochRow.id)!.value.tuple as Record<string, unknown>;
/** Re-seal the earlier delivery's authenticated origin (intent and proof, as staging writes them) under `tuple`. */
async function reseal(h: Awaited<ReturnType<typeof fixture>>['h'], tuple: Record<string, unknown>) {
  const vault = createMetaVault(await h.keys.get(metaKeyName), h.rng), scope = new OpeningScope();
  try {
    const evidence = createEpochRetryEvidence({ device: h.device, vault, scope, check() {} });
    await h.store.commit({ meta: evidence.sealCreated(tuple as unknown as Parameters<typeof evidence.sealCreated>[0], h.epochRow.wire).meta });
  } finally { scope.cancel(); vault.wipe(); }
}

/** Dad binds and removes a tablet (batched), and Mum's phone answers with the rotation: her config adds e2 with `removed: [tablet]`. Same record version. */
async function removalThenRotation(f: Awaited<ReturnType<typeof fixture>>) {
  const { h, v } = f, s = h.s, tablet = newDeviceKey(insecureSeededRng('covered-delivery-dad-tablet'));
  const bound = s.fact('dadPhone', 'dad', 'family', { type: 'device', item: deviceItemId(tablet.pubkey), op: 'create', set: { device: tablet.pubkey, label: 'Device', platform: 'web' } });
  const boundBatch = s.batch('dadPhone');
  const removal = s.fact('dadPhone', 'dad', 'family', { type: 'device', item: deviceItemId(tablet.pubkey), op: 'edit', set: { removal: { by: 'device', cut: '0' } } });
  const removalBatch = s.batch('dadPhone');
  const rotation = s.fact('mumPhone', 'mum', 'private', { type: 'vault.config', item: CONFIG_ITEM, op: 'edit', set: { tiers: { [v.tiers.family!]: { name: 'family', epochs: [
    { id: epochId(1, v.root), root_fp: rootFingerprint(v.root) }, { id: epochId(2, v.root), root_fp: rootFingerprint(v.root), removed: [tablet.pubkey] }] } } } });
  const received = await h.core.receive([bound, boundBatch, removal, removalBatch, rotation]);
  expect(received.dropped).toEqual([]);
  for (const event of [bound, removal, rotation]) expect(h.core.snapshot()!.ledger.status.get(event.id), event.id).toEqual({ kind: 'accepted' });
  expect(h.core.snapshot()!.ledger.devices.get(tablet.pubkey)!.cut).not.toBeNull();
  expect(h.core.snapshot()!.ledger.record.eventId).toBe(h.head);
  return tablet;
}

test('R1: removal then rotation under the same record version: the unsent earlier delivery is `invalid-local-state` until its replacement is staged, then `superseded`; nothing is written', async () => {
  const f = await fixture(), { h } = f;
  expect(await f.answer()).toEqual({ inspected: 'current-epoch-evidence', prepared: 'ready' });
  await removalThenRotation(f);
  // Replacement not yet staged: today's answer.
  expect(await f.answer()).toEqual({ inspected: 'invalid-local-state', prepared: 'invalid-local-state' });
  expect(await f.stage()).toMatchObject({ kind: 'committed' });
  const all = await f.staged(), fresh = all.find(value => value.wrapId !== h.epochRow.id)!;
  expect(all).toHaveLength(2);
  expect(fresh.tuple.epochs).toEqual([epochId(1, f.v.root), epochId(2, f.v.root)]);
  expect(fresh.tuple.head).toBe(h.head);
  const before = await h.store.readAll();
  expect(await f.answer()).toEqual({ inspected: 'superseded', prepared: 'superseded' });
  expect(await f.answer(fresh.wrapId)).toEqual({ inspected: 'current-epoch-evidence', prepared: 'ready' });
  expect(await h.store.readAll()).toEqual(before);
});

test('R1: a stored tuple that differs from the current one in sourceBinding, familyId or sourcePerson stays `invalid-local-state` although a replacement is staged', async () => {
  const f = await fixture(), { h } = f;
  await removalThenRotation(f);
  expect(await f.stage()).toMatchObject({ kind: 'committed' });
  // Control: re-sealed with no change, the same origin reads as covered.
  const original = await storedTuple(h);
  await reseal(h, original);
  expect(await f.answer()).toEqual({ inspected: 'superseded', prepared: 'superseded' });
  for (const [field, value] of [['sourceBinding', 'cd'.repeat(32)], ['familyId', 'ab'.repeat(16)], ['sourcePerson', 'ce'.repeat(32)]] as const) {
    await reseal(h, { ...original, [field]: value });
    expect(await f.answer(), field).toEqual({ inspected: 'invalid-local-state', prepared: 'invalid-local-state' });
    await reseal(h, original);
    expect(await f.answer(), `${field} restored`).toEqual({ inspected: 'superseded', prepared: 'superseded' });
  }
});

test('R1: a shrink (a stored epoch not in the current chunks) stays `invalid-local-state` although the current delivery is staged', async () => {
  const f = await fixture(), { h, v } = f, e1 = epochId(1, v.root), e2 = epochId(2, v.root);
  await f.index([e1, e2]);
  expect(await f.stage()).toMatchObject({ kind: 'committed' });
  const grown = (await f.staged()).find(value => value.wrapId !== h.epochRow.id)!;
  expect(grown.tuple.epochs).toEqual([e1, e2]);
  // Control: the earlier delivery (e1 only) is covered by the grown one.
  expect(await f.answer()).toEqual({ inspected: 'superseded', prepared: 'superseded' });
  // The index goes back to e1 only: the earlier delivery is current again, and the grown one names e2, which the current inventory no longer has.
  await f.index([e1]);
  expect(await f.answer()).toEqual({ inspected: 'current-epoch-evidence', prepared: 'ready' });
  expect(await f.answer(grown.wrapId)).toEqual({ inspected: 'invalid-local-state', prepared: 'invalid-local-state' });
});

test('R1: an inventory that yields a different digest on each build stays `invalid-local-state`, however often it is staged', async () => {
  const f = await fixture(), { h, v } = f, e = (n: number) => epochId(n, v.root), original = h.keys.get;
  // Every read of the epoch index names one more epoch of the current root (keys derived from the root): each build has a new epoch set and digest.
  let reads = 1;
  h.keys.get = async name => name === epochIndexName(v.tiers.family!) ? utf8(JSON.stringify(Array.from({ length: Math.min(++reads, 200) }, (_, i) => e(i + 1)))) : original.call(h.keys, name);
  for (let round = 0; round < 3; round++) {
    await f.stage();
    for (const value of await f.staged()) expect(await f.answer(value.wrapId), `round ${round} ${value.wrapId}`).toEqual({ inspected: 'invalid-local-state', prepared: 'invalid-local-state' });
  }
  expect((await f.staged()).length).toBeGreaterThan(1);
});

test('R1: an earlier delivery whose chunkIndex is beyond the current chunk count is judged by the same rules and does not throw', async () => {
  const f = await fixture(), { h, v } = f, e = (n: number) => epochId(n, v.root);
  // 65 epochs: two chunks, filled from the highest, and the other one filled up: [e1, e2..e64] and [e1, e3..e65].
  await f.index(Array.from({ length: 65 }, (_, i) => e(i + 1)));
  expect(await f.stage()).toMatchObject({ kind: 'committed' });
  const two = (await f.staged()).filter(value => value.wrapId !== h.epochRow.id);
  const second = two.find(value => value.tuple.chunkIndex === 1)!, first = two.find(value => value.tuple.chunkIndex === 0)!;
  const rest = [e(1), ...Array.from({ length: 63 }, (_, i) => e(i + 3))]; expect([first.tuple.epochs, second.tuple.epochs]).toEqual([Array.from({ length: 64 }, (_, i) => e(i + 1)), rest]);
  // e2 goes: 64 epochs, one chunk [e1, e3..e65]. Before its delivery is staged, the second chunk's delivery keeps today's answer.
  await f.index(rest);
  expect(await f.answer(second.wrapId)).toEqual({ inspected: 'invalid-local-state', prepared: 'invalid-local-state' });
  expect(await f.stage()).toMatchObject({ kind: 'committed' });
  // Covered: all of its epochs are in the current chunk, whose delivery to the same recipient is staged.
  expect(await f.answer(second.wrapId)).toEqual({ inspected: 'superseded', prepared: 'superseded' });
  // The first chunk's delivery names e2, which is gone: a shrink.
  expect(await f.answer(first.wrapId)).toEqual({ inspected: 'invalid-local-state', prepared: 'invalid-local-state' });
});

test('R2\': `no-root` for a successor root the accepted config names and this device has not installed answers `state-not-ready`', async () => {
  const f = await fixture(), { h, v } = f;
  const rootN = h.core.snapshot()!.ledger.record.vaults.find(entry => entry.pubkey === v.owner)!.rootN, successor = rootFingerprint('6f'.repeat(32));
  const edit = h.s.fact('mumPhone', 'mum', 'private', { type: 'vault.config', item: CONFIG_ITEM, op: 'edit', set: { roots: { [successor]: { current: true, n: rootN + 1 } } } });
  expect((await h.core.receive([edit])).dropped).toEqual([]);
  expect(h.core.snapshot()!.ledger.status.get(edit.id)).toEqual({ kind: 'accepted' });
  expect(await f.stage()).toEqual({ kind: 'refused', reason: 'no-root' });
  expect(await f.answer()).toEqual({ inspected: 'state-not-ready', prepared: 'state-not-ready' });
});

test('R2\': the record\'s own root missing (no successor named) keeps `invalid-local-state`', async () => {
  const f = await fixture(), { h, v } = f;
  await h.keys.delete(rootKeyName(v.vaultId, rootFingerprint(v.root)));
  expect(await f.answer()).toEqual({ inspected: 'invalid-local-state', prepared: 'invalid-local-state' });
});

test('R1, condition 5: two current chunks and two recipients, staged one delivery at a time: the earlier delivery stays `invalid-local-state` until EVERY current chunk to ITS recipient is staged; the other recipient\'s deliveries never count', async () => {
  const before = scenario().fx.devices.dadPhone.pubkey;
  // A second device of Dad's whose key sorts before his phone's: staging fills what is missing recipient by recipient, chunk by chunk, so all of its deliveries
  // are staged before any to the phone.
  let found: ReturnType<typeof newDeviceKey> | undefined;
  for (let n = 0; !found; n++) { const key = newDeviceKey(insecureSeededRng(`covered-two-recipients-${n}`)); if (key.pubkey < before) found = key; }
  const other = found!;
  const f = await fixture({ dadDevices: [other] }), { h, v } = f, s = h.s, e = (n: number) => epochId(n, v.root), phone = s.fx.devices.dadPhone.pubkey;
  const bound = s.fact('dadPhone', 'dad', 'family', { type: 'device', item: deviceItemId(other.pubkey), op: 'create', set: { device: other.pubkey, label: 'Device', platform: 'web' } });
  const boundBatch = s.batch('dadPhone');
  expect((await h.core.receive([bound, boundBatch])).dropped).toEqual([]);
  expect(h.core.snapshot()!.ledger.status.get(bound.id)).toEqual({ kind: 'accepted' });
  expect(h.core.snapshot()!.ledger.record.eventId).toBe(h.head);
  // 65 epochs: two current chunks, [e1, e2..e64] and [e1, e65]. The earlier delivery (e1, chunk 0, to the phone) no longer matches and names no lost epoch.
  await f.index(Array.from({ length: 65 }, (_, i) => e(i + 1)));
  const earlier = (await f.staged()).find(value => value.wrapId === h.epochRow.id)!.tuple as unknown as { recipientDevice: string; epochs: string[] };
  expect(earlier.recipientDevice).toBe(phone);
  expect(earlier.epochs).toEqual([e(1)]);
  /** The current-version deliveries staged so far, as recipient:chunk. */
  const replacements = async () => (await f.staged()).filter(value => value.wrapId !== h.epochRow.id).map(value => {
    const tuple = value.tuple as unknown as { recipientDevice: string; chunkIndex: number };
    return `${tuple.recipientDevice === phone ? 'phone' : tuple.recipientDevice === other!.pubkey ? 'other' : tuple.recipientDevice}:${tuple.chunkIndex}`;
  }).sort();
  expect(await replacements()).toEqual([]);
  expect(await f.answer()).toEqual({ inspected: 'invalid-local-state', prepared: 'invalid-local-state' });
  const steps: [string[], string][] = [
    // One chunk to the other recipient only.
    [['other:0'], 'invalid-local-state'],
    // Every chunk to the other recipient, none to the phone: the other recipient's replacements do not cover the phone's earlier delivery.
    [['other:0', 'other:1'], 'invalid-local-state'],
    // One of the phone's two current chunks: not every chunk, so still not covered.
    [['other:0', 'other:1', 'phone:0'], 'invalid-local-state'],
    // Every current chunk to the phone: covered.
    [['other:0', 'other:1', 'phone:0', 'phone:1'], 'superseded'],
  ];
  for (const [staged, answer] of steps) {
    expect(await h.core.ensureFamilyEpochFanout({ expectedRecord: h.head, maxWraps: 1 })).toMatchObject({ kind: 'committed' });
    expect(await replacements()).toEqual(staged);
    expect(await f.answer(), staged.join(' ')).toEqual({ inspected: answer, prepared: answer });
  }
});

test('R1: a store failure while checking the staged deliveries answers `storage-error`, as store failures do elsewhere in this proof; it is not `invalid-local-state`', async () => {
  const f = await fixture(), { h } = f;
  await removalThenRotation(f);
  expect(await f.stage()).toMatchObject({ kind: 'committed' });
  // Control: covered when the store answers.
  expect(await f.answer()).toEqual({ inspected: 'superseded', prepared: 'superseded' });
  // The covering check's first store read (the staged deliveries' proof names) fails; nothing earlier in this proof reads those names.
  const original = h.store.metaNames;
  let failed = 0;
  h.store.metaNames = async (prefix, limit) => {
    if (prefix === EPOCH_FANOUT_PROOF_META_PREFIX) { failed++; throw new Error('store read failed'); }
    return original.call(h.store, prefix, limit);
  };
  let answer;
  try { answer = await f.answer(); } finally { h.store.metaNames = original; }
  expect(failed).toBeGreaterThan(0);
  expect(answer).toEqual({ inspected: 'storage-error', prepared: 'storage-error' });
  // The store answers again: covered again.
  expect(await f.answer()).toEqual({ inspected: 'superseded', prepared: 'superseded' });
});
