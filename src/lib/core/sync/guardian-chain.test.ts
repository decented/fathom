import { afterEach, describe, expect, it } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { sealedMeta } from '../../../../test/sealed-meta';
import { fakeSigner } from '../../../../test/fake-signer/signer';
import { fakeClock } from '../../../../test/fake-signer/clock';
import { browserEndpointCodec } from '../../platform/browser/sync-endpoint';
import { fromHex } from '../bytes';
import { verifySignedEvent, type VerifiedEvent } from '../events/event';
import { readFactTags } from '../events/fact-event';
import { parseWire, wireJson } from '../events/wire';
import { rootKeyName } from '../keys/keyring';
import { rootFingerprint } from '../keys/vault';
import { fixedClock, inProcessLocks, insecureSeededRng, memoryKeyStore } from '../ports';
import { openFathom, type Fathom } from '../session';
import { memoryStore } from '../store/memory';
import { META, outboxKeyOf, type EventRow } from '../store/store';
import { openIdentityWrap } from './identity-wrap';

// The whole accepted chain for a joining guardian (spec 01 §3, §6; M4 task 11c): the managing guardian's device copies every version to the identity of each
// guardian the record lists no device for, once each, and stops once the record lists one.
const NOW = 1_800_000_000, RELAY = 'wss://relay.example';
const closing: Fathom[] = [];
afterEach(async () => { for (const f of closing.splice(0)) await f.close(); });
const rowOf = (event: VerifiedEvent): EventRow => {
  const tags = readFactTags(event);
  return { id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey, v: tags?.tierId ?? null, c: tags?.counter ?? null, authored: true, storedAt: NOW };
};

async function harness(as: 'mum' | 'dad' = 'mum') {
  const s = scenario(); s.standardFamily();
  const v1 = s.fx.recordEvents[0]!;
  const sign = (version: number, devices: Record<string, string[]>) => s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [],
    content: JSON.stringify({ ...JSON.parse(v1.content) as object, version, storage: { mode: 2, relays: [RELAY], media: [] }, devices }) });
  // Dad is a guardian the record lists no device for (he is joining).
  let records = [v1, sign(2, { [s.fx.people.mum.pubkey]: [s.fx.devices.mumPhone.pubkey] })];
  const store = memoryStore(), keyStore = memoryKeyStore();
  for (const vault of Object.values(s.fx.vaults)) await keyStore.put(rootKeyName(vault.vaultId, rootFingerprint(vault.root)), fromHex(vault.root, 32));
  await store.commit({ events: { put: s.events.map(rowOf) }, meta: await sealedMeta(keyStore, { [META.anchor]: s.fx.people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(records.map(wireJson)) }) });
  const f = await openFathom({ store, keyStore, locks: inProcessLocks(), clock: fixedClock(NOW), rng: insecureSeededRng('guardian-chain'), device: as === 'mum' ? s.fx.devices.mumPhone : s.fx.devices.dadPhone,
    person: s.fx.people[as].pubkey, signer: null, outboxEndpoints: browserEndpointCodec });
  closing.push(f);
  const listDad = async () => {
    records = [...records, sign(records.length + 1, { [s.fx.people.mum.pubkey]: [s.fx.devices.mumPhone.pubkey], [s.fx.people.dad.pubkey]: [s.fx.devices.dadPhone.pubkey] })];
    await f.setFamily({ anchor: s.fx.people.mum.pubkey, familyId: s.fx.familyId, records });
  };
  const staged = async () => (await f.outbox().read()).rows.filter((row) => row.source.kind === 'blocked' && row.source.reason === 'unknown-wrap-provenance').map((row) => row.row.ref);
  /** A next version with these devices (the managing guardian's phone always listed). */
  const next = async (devices: Record<string, string[]> = {}) => {
    records = [...records, sign(records.length + 1, { [s.fx.people.mum.pubkey]: [s.fx.devices.mumPhone.pubkey], ...devices })];
    await f.setFamily({ anchor: s.fx.people.mum.pubkey, familyId: s.fx.familyId, records });
  };
  /** The queued copies as the publish lane leaves them once the family's relay took them: the row stays, with an accepted receipt (until retirement). */
  const published = async (ids: readonly string[]) => {
    const [relayId] = browserEndpointCodec.normalize({ mode: 2, relays: [RELAY], media: [] }).relays.map((target) => target.id);
    const keys = new Set(ids.map((id) => outboxKeyOf({ type: 'event', ref: id })));
    const rows = (await store.outbox()).filter((row) => keys.has(row.id));
    expect(rows).toHaveLength(ids.length);
    await store.commit({ outbox: { put: rows.map((row) => ({ ...row, relays: { ...row.relays, [relayId!]: { state: 'ok' as const, attempts: 1, nextAt: null } } })) } });
  };
  return { s, f, store, records: () => records, listDad, staged, next, published };
}

describe('the chain copies for a joining guardian', () => {
  it('stores one copy of every accepted version for the guardian with no listed device, once, proved on the identity channel and opened by their signer', async () => {
    const h = await harness(), expectedRecord = h.f.snapshot()!.ledger.record.eventId;
    expect(await h.f.ensureGuardianChains({ expectedRecord })).toEqual({ kind: 'stored', count: 2 });
    expect(await h.f.ensureGuardianChains({ expectedRecord })).toEqual({ kind: 'stored', count: 0 });
    const wraps = await h.staged();
    expect(wraps).toHaveLength(2);
    const port = h.f.wrapPublication();
    for (const wrapId of wraps) {
      const ready = await port.prepareHelloPublication({ expectedRecord, wrapId, endpoint: RELAY });
      expect(ready).toMatchObject({ kind: 'ready' });
      if (ready.kind === 'ready') port.releaseHelloPublication(ready.token);
    }
    const dad = fakeSigner({ key: h.s.fx.people.dad.key, clock: fakeClock(NOW * 1000) }), seen: string[] = [];
    for (const row of (await h.store.events()).filter((value) => wraps.includes(value.id))) {
      const opened = await openIdentityWrap({ wrap: verifySignedEvent(parseWire(row.wire))!, signer: dad });
      expect(opened).toMatchObject({ ok: true, kind: 'record' });
      if (opened.ok && opened.kind === 'record') seen.push(opened.record.id);
    }
    expect(seen.sort()).toEqual(h.records().map((event) => event.id).sort());
  });

  it('retires the copies once the record lists a device for the guardian, and stores none for their identity after', async () => {
    const h = await harness();
    await h.f.ensureGuardianChains({ expectedRecord: h.f.snapshot()!.ledger.record.eventId });
    expect(await h.staged()).toHaveLength(2);
    await h.listDad();
    const expectedRecord = h.f.snapshot()!.ledger.record.eventId;
    expect(await h.f.wrapPublication().retireSuperseded({ expectedRecord })).toEqual({ kind: 'retired', count: 2 });
    expect(await h.staged()).toEqual([]);
    // Their device, which named the first version when it bound itself, gets the one after it (record-versions.ts).
    expect(await h.f.ensureGuardianChains({ expectedRecord })).toEqual({ kind: 'stored', count: 1 });
    const [copy] = (await h.store.events()).filter((value) => value.kind === 1059).filter((value) => value.wire.includes(h.s.fx.devices.dadPhone.pubkey));
    expect(await h.staged()).toEqual([copy!.id]);
  });

  it('keeps each version\'s marker after retirement: a guardian whose devices are all removed later is sent only the versions not sent before', async () => {
    const h = await harness();
    await h.f.ensureGuardianChains({ expectedRecord: h.f.snapshot()!.ledger.record.eventId });
    await h.listDad();
    expect(await h.f.wrapPublication().retireSuperseded({ expectedRecord: h.f.snapshot()!.ledger.record.eventId })).toEqual({ kind: 'retired', count: 2 });
    await h.next();
    const expectedRecord = h.f.snapshot()!.ledger.record.eventId;
    expect(await h.f.ensureGuardianChains({ expectedRecord })).toEqual({ kind: 'stored', count: 2 });
    const dad = fakeSigner({ key: h.s.fx.people.dad.key, clock: fakeClock(NOW * 1000) }), seen: string[] = [];
    for (const row of (await h.store.events()).filter((value) => value.kind === 1059)) {
      const opened = await openIdentityWrap({ wrap: verifySignedEvent(parseWire(row.wire))!, signer: dad });
      if (opened.ok && opened.kind === 'record' && (await h.staged()).includes(row.id)) seen.push(opened.record.id);
    }
    expect(seen.sort()).toEqual(h.records().slice(2).map((event) => event.id).sort());
  });

  it('has no cap on the chain: at most 64 copies a call, the rest on the next calls', async () => {
    const h = await harness();
    for (let n = 0; n < 68; n++) await h.next();
    const expectedRecord = h.f.snapshot()!.ledger.record.eventId;
    expect(h.records()).toHaveLength(70);
    expect(await h.f.ensureGuardianChains({ expectedRecord })).toEqual({ kind: 'stored', count: 64 });
    expect(await h.f.ensureGuardianChains({ expectedRecord })).toEqual({ kind: 'stored', count: 6 });
    expect(await h.f.ensureGuardianChains({ expectedRecord })).toEqual({ kind: 'stored', count: 0 });
  });

  it('wraps the chain again on the invitee\'s retry: only the versions whose copy is no longer queued, at once, and once per retry', async () => {
    const h = await harness();
    let expectedRecord = h.f.snapshot()!.ledger.record.eventId;
    await h.f.ensureGuardianChains({ expectedRecord });
    const first = await h.staged();
    // Still queued: nothing to redo.
    expect(await h.f.rewrapGuardianChain({ expectedRecord, guardian: h.s.fx.people.dad.pubkey })).toEqual({ kind: 'cleared', count: 0 });
    await h.published(first.slice(0, 1));
    expect(await h.f.rewrapGuardianChain({ expectedRecord, guardian: h.s.fx.people.dad.pubkey })).toEqual({ kind: 'cleared', count: 1 });
    const again = (await h.staged()).filter((id) => !first.includes(id));
    expect(again).toHaveLength(1);
    // A second retry before that copy goes out redoes nothing; the copies already owed are all stored.
    expect(await h.f.rewrapGuardianChain({ expectedRecord, guardian: h.s.fx.people.dad.pubkey })).toEqual({ kind: 'cleared', count: 0 });
    expect(await h.f.ensureGuardianChains({ expectedRecord })).toEqual({ kind: 'stored', count: 0 });
    // Not for the managing guardian, nor once the record lists a device for the guardian.
    expect(await h.f.rewrapGuardianChain({ expectedRecord, guardian: h.s.fx.people.mum.pubkey })).toEqual({ kind: 'refused', reason: 'not-joining' });
    await h.listDad();
    expectedRecord = h.f.snapshot()!.ledger.record.eventId;
    expect(await h.f.rewrapGuardianChain({ expectedRecord, guardian: h.s.fx.people.dad.pubkey })).toEqual({ kind: 'refused', reason: 'not-joining' });
  });

  it('stores nothing on a device of a guardian who does not manage the family', async () => {
    const h = await harness('dad');
    expect(await h.f.ensureGuardianChains({ expectedRecord: h.f.snapshot()!.ledger.record.eventId })).toEqual({ kind: 'refused', reason: 'not-managing' });
  });
});
