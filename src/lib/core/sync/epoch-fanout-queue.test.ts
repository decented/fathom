import { afterEach, describe, expect, it } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { sealedMeta } from '../../../../test/sealed-meta';
import { browserEndpointCodec } from '../../platform/browser/sync-endpoint';
import { fromHex, utf8 } from '../bytes';
import type { VerifiedEvent } from '../events/event';
import { readFactTags } from '../events/fact-event';
import { wireJson } from '../events/wire';
import { epochIndexName, epochKeyName, rootKeyName } from '../keys/keyring';
import { epochId, rootFingerprint, tierKey } from '../keys/vault';
import { fixedClock, inProcessLocks, insecureSeededRng, memoryKeyStore } from '../ports';
import { openFathom, type Fathom } from '../session';
import { memoryStore } from '../store/memory';
import { META, outboxKeyOf, type EventRow, type OutboxRow, type Store } from '../store/store';
import type { SessionOutbox } from './outbox-session';

const NOW = 1800000000, cores: Fathom[] = [], stores: Store[] = [];
afterEach(async () => { for (const core of cores.splice(0)) await core.close(); for (const store of stores.splice(0)) await store.close(); });
const row = (event: VerifiedEvent): EventRow => ({ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey,
  v: readFactTags(event)?.tierId ?? null, c: readFactTags(event)?.counter ?? null, authored: false, storedAt: NOW });
const hex = (n: number) => n.toString(16).padStart(64, '0');
const receipts = { 'wss://one.example': { state: 'ok', attempts: 1, nextAt: null }, 'wss://two.example': { state: 'ok', attempts: 1, nextAt: null }, 'wss://three.example': { state: 'pending', attempts: 2, nextAt: NOW + 60 } } as const;
const queued = (type: 'event' | 'blob', n: number): OutboxRow => ({ id: outboxKeyOf({ type, ref: hex(n) }), type, ref: hex(n), createdAt: NOW, relays: { ...receipts } });

/** Mum's phone with `facts` queued rows of its own facts and `blobs` of its uploads, each with a receipt from three relays, as a long-lived device has. No attacker. */
async function longLived(facts: number, blobs: number) {
  const s = scenario(); s.standardFamily();
  const v = s.fx.vaults.mum, dad = s.fx.vaults.dad;
  s.fact('mumPhone', 'mum', 'private', { type: 'vault.config', item: '81'.repeat(16), op: 'create', set: { vault: v.vaultId, roots: {}, tiers: { [v.tiers.family!]: { name: 'family', epochs: [{ id: epochId(1, v.root), root_fp: rootFingerprint(v.root) }] } } } });
  const keys = memoryKeyStore(), store = memoryStore(); stores.push(store);
  await keys.put(rootKeyName(v.vaultId, rootFingerprint(v.root)), fromHex(v.root, 32));
  const recipientEpoch = epochId(1, dad.root), key = tierKey(dad.root, recipientEpoch, dad.tiers.family!);
  await keys.put(epochKeyName(dad.tiers.family!, recipientEpoch), key); key.fill(0);
  await keys.put(epochIndexName(dad.tiers.family!), utf8(JSON.stringify([recipientEpoch])));
  const own = Array.from({ length: facts }, (_, n): EventRow => ({ id: hex(n), wire: '{}', kind: 9999, author: s.fx.devices.mumPhone.pubkey, authored: false, v: null, c: null, storedAt: NOW }));
  await store.commit({ events: { put: [...s.events.map(row), ...own] }, outbox: { put: [...own.map((_, n) => queued('event', n)), ...Array.from({ length: blobs }, (_, n) => queued('blob', facts + n))] },
    meta: await sealedMeta(keys, { [META.anchor]: v.owner, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(s.fx.recordEvents.map(wireJson)) }) });
  const f = await openFathom({ store, keyStore: keys, locks: inProcessLocks(), device: s.fx.devices.mumPhone, person: v.owner, signer: null, rng: insecureSeededRng('fanout-queue'), clock: fixedClock(NOW),
    outboxEndpoints: browserEndpointCodec, pause: async () => {}, closeWaitMs: 0 }); cores.push(f);
  return { f, store, head: () => f.snapshot()!.ledger.record.eventId };
}

describe('a long-lived device’s own queue stops no fan-out or publication (05 §5)', { timeout: 240_000 }, () => {
  it.each([[8000, 0], [8300, 0], [14_000, 6000]])('%i queued facts and %i queued uploads, each with three relays’ receipts: the fan-out commits and its publication has evidence', async (facts, blobs) => {
    const h = await longLived(facts, blobs);
    expect(await h.f.ensureFamilyEpochFanout({ expectedRecord: h.head() })).toMatchObject({ kind: 'committed' });
    const wrap = (await h.store.events()).find(value => value.kind === 1059)!, port = h.f.outbox() as SessionOutbox, endpoint = (await port.read()).configuration.relays[0]!.id;
    expect(await port.inspectEpochPublication({ expectedRecord: h.head(), wrapId: wrap.id, endpoint })).toMatchObject({ kind: 'current-epoch-evidence' });
    expect((await h.f.ensureFamilyEpochFanout({ expectedRecord: h.head() })).kind).not.toBe('refused');
  });

  it('what stays: 16,385 fact rows of any author are over the held-row limit, whoever queued them', async () => {
    const h = await longLived(16_400, 0);
    expect(await h.f.ensureFamilyEpochFanout({ expectedRecord: h.head() })).toEqual({ kind: 'refused', reason: 'scope-too-large' });
  });
});
