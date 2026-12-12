import { afterEach, expect, it } from 'vitest';
import { runtimeOutboxFixture, RELAY, until, turn, deferred } from '../../../test/fixtures/runtime-outbox';
import { utf8 } from '../core/bytes';
import { SESSION_KEY_NAME, SIGNER_KEY_NAME } from './key-names';
import { memoryDeviceDb } from './device-db-memory';
import { channelHub } from '../../../test/fakes/runtime-fakes';
import { OpeningScope } from '../core/opening';
import { openDeviceRecordEnvelope } from '../core/sync/device-record-envelope';
import { planOutbox } from '../core/sync/outbox';
import { familyFact, latestRecordEvent } from './records';
import { beginStorageMode, runStorageMode } from './storage-mode';
import { createWrapPublisher } from './wrap-publisher';
import { browserEndpointCodec } from '../platform/browser/sync-endpoint';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

// Regression for actual prerequisite publication, separate from the historical browser failure. Two real
// Core sessions, actual saved signed family facts and actual staged envelopes.
// Publication starts stopped; farewell may use the controlled accepting port.
// There is no live subscription, Worker, actual relay or phone in this control.
it('publishes accepted predecessor proofs so an isolated lagging device can validate the farewell', async () => {
  const h = await runtimeOutboxFixture(cleanup, 2);
  // Enable this fixture's in-process identity signer for the real storage flow.
  // Its reconnect port returns the synthetic Mum signer; no bunker is contacted.
  await h.keys.mum.put(SIGNER_KEY_NAME, utf8('bunker://' + 'ab'.repeat(32) + '?relay=wss%3A%2F%2Frelay.primal.net'));
  await h.keys.mum.put(SESSION_KEY_NAME, utf8('7a'.repeat(32)));
  // Separate phones must not share the fixture's local profile exchange.
  const bDb = memoryDeviceDb(), aTab = h.tab(), bTab = h.tab();
  const { cursor: _cursor, published: _published, ...bInsert } = h.rows.dad;
  await bDb.addProfile(bInsert);
  bTab.ports.db = bDb; bTab.ports.writerChannel = channelHub().endpoint();
  const a = await aTab.open('mum'), b = await bTab.open('dad');
  const sender = a.fathom(), receiver = b.fathom();
  const base = sender.snapshot()!.ledger.record;
  expect(receiver.snapshot()!.ledger.record.eventId).toBe(base.eventId);
  const body = JSON.parse(h.records().at(-1)!.content) as Record<string, unknown>;
  const predecessor = h.s.fx.signAs('mum', { kind: 4464, created_at: h.clock.nowSeconds(), tags: [],
    content: JSON.stringify({ ...body, version: base.version + 1 }) });
  // The outbox fixture seeds trusted records, not their ordinary family item.
  // Save its actual create/history before editing it, as normal first run does.
  for (const record of h.records()) {
    const seeded = await sender.save(familyFact(record));
    if (!seeded.ok) throw Error(`Family-item fixture seed refused: ${JSON.stringify(seeded)}`);
  }
  const savedR = await sender.save(familyFact(predecessor));
  if (!savedR.ok) throw Error(`Predecessor fixture save refused: ${JSON.stringify(savedR)}`);
  expect(sender.snapshot()!.ledger.record.eventId).toBe(predecessor.id);
  expect((await sender.ensureRecordFanout({ expectedRecord: predecessor.id })).kind).toBe('committed');
  const deviceWire = async (recordId: string): Promise<string> => {
    const rows = (await h.stores.mum.events()).filter(row => row.kind === 1059);
    for (const row of rows) {
      if ((JSON.parse(row.wire) as { tags: string[][] }).tags[0]?.[1] !== b.profile.device) continue;
      const scope = new OpeningScope();
      try {
        if (openDeviceRecordEnvelope(row.wire, h.s.fx.devices.dadPhone, scope).record.id === recordId) return row.wire;
      } finally { scope.cancel(); }
    }
    throw Error('Expected genuine record envelope addressed to the recipient device');
  };
  const rWire = await deviceWire(predecessor.id), rId = (JSON.parse(rWire) as { id: string }).id;
  expect((await h.stores.mum.outbox()).find(row => row.ref === rId)?.relays).toEqual({});
  // Hold the accepting transport's acknowledgement while measuring the planner.
  // Otherwise its legitimate early receipt can make the due-fact list empty.
  const factAnswer = deferred<{ kind: 'accepted' }>();
  cleanup.push(async () => { factAnswer.resolve({ kind: 'accepted' }); });
  h.setSend(() => factAnswer.promise);
  // Use the actual storage flow, including its sealed old-relay note. A bare
  // Core save alone does not establish the application's farewell obligation.
  await a.withHost(async host => {
    expect(await beginStorageMode(host, { mode: 1 }, browserEndpointCodec)).toEqual({ ok: true, changed: true });
    expect(await runStorageMode(host, { clock: h.clock, confirm: async () => true, onError: error => h.errors.push(error) }, new AbortController().signal))
      .toEqual({ status: 'done' });
  });
  const farewell = latestRecordEvent(sender.snapshot()!)!;
  await until(async () => (await sender.outbox().read()).configuration.farewell === true);
  expect(sender.snapshot()!.ledger.record.eventId).toBe(farewell.id);
  // Position gap 1: the switching profile names the relays the farewell sends to, each with the second its 30 days end (the sealed note's, read after the switch);
  // the other device holds no note and names none.
  await until(async () => a.leftRelays().length > 0);
  const left = a.leftRelays();
  expect(left.map((relay) => relay.address)).toEqual(sender.farewellRelays());
  expect(left.map((relay) => relay.address)).toContain(RELAY);
  for (const relay of left) expect(relay.until).toBeGreaterThan(h.clock.nowSeconds()), expect(relay.until).toBeLessThanOrEqual(h.clock.nowSeconds() + 30 * 86_400);
  expect(b.leftRelays()).toEqual([]);
  expect((await sender.ensureRecordFanout({ expectedRecord: farewell.id })).kind).toBe('committed');
  const fWire = await deviceWire(farewell.id);
  const outbox = sender.outbox(), queued = await outbox.read();
  expect(queued.configuration).toMatchObject({ mode: 1, farewell: true });
  const plan = planOutbox({ nowSec: h.clock.nowSeconds(), snapshot: queued, active: true, reserved: [], cursors: { event: null, blob: null } });
  expect(plan.dispatch).toHaveLength(1);
  expect(plan.dispatch[0]!.endpoint).toBe(RELAY);
  expect(sender.snapshot()!.ledger.facts.get(plan.dispatch[0]!.key.ref)!.content)
    .toMatchObject({ type: 'family', set: { record: { id: farewell.id } } });
  expect(plan.rows.find(row => row.key.ref === savedR.event.id)?.blocked).toBe('device-only-mode');
  expect(plan.dispatch.some(attempt => attempt.key.ref === savedR.event.id)).toBe(false);
  // Drain this fixture's asynchronous old-relay note refresh before measuring
  // current publication policy. The original browser flow is unchanged.
  await a.settled(); await turn(); await turn();
  expect(sender.snapshot()!.ledger.record.eventId).toBe(farewell.id);
  expect(await sender.wrapPublication().prepareRecordPublication({ expectedRecord: farewell.id, wrapId: rId, endpoint: RELAY }))
    .toEqual({ kind: 'refused', reason: 'superseded' });
  const retired = await sender.wrapPublication().retireSuperseded({ expectedRecord: farewell.id });
  expect(retired.kind).toBe('retired');
  expect((await h.stores.mum.outbox()).some(row => row.ref === rId)).toBe(false);
  expect((await h.stores.mum.events()).some(row => row.id === rId)).toBe(true);
  // The recipient has its own registry/exchange, so no local cross-profile
  // handoff may silently supply the deliberately withheld predecessor.
  await b.settled(); await turn(); await turn();
  expect(receiver.snapshot()!.ledger.record.eventId).toBe(base.eventId);
  factAnswer.resolve({ kind: 'accepted' });
  const farewellFact = plan.dispatch[0]!.key.ref;
  await until(async () => (await h.stores.mum.outbox()).find(row => row.ref === farewellFact)?.relays[RELAY]?.state === 'ok');
  const published: string[] = [];
  const send = (input: { payload: { kind: string; wire?: string } }) => {
    if (input.payload.kind === 'event' && input.payload.wire) published.push(input.payload.wire);
    return { result: Promise.resolve({ kind: 'accepted' as const }), settled: Promise.resolve() };
  };
  const publisher = createWrapPublisher({ core: sender, live: () => true, clock: h.clock, timers: h.clock,
    transport: { beginFactPublication: send, beginIdentityPublication: send }, startDelayMs: 0,
    onError: error => h.errors.push(error) });
  cleanup.push(async () => { publisher.stop(); await publisher.settled(); });
  publisher.trigger(); await publisher.settled();
  const delivered = new Map<string, string>();
  for (const wire of published) {
    if ((JSON.parse(wire) as { tags: string[][] }).tags[0]?.[1] !== b.profile.device) continue;
    const scope = new OpeningScope();
    try { delivered.set(openDeviceRecordEnvelope(wire, h.s.fx.devices.dadPhone, scope).record.id, wire); }
    finally { scope.cancel(); }
  }
  // This must be a freshly authorized proof copy, actually dispatched by the
  // publisher. The old superseded p1 envelope above remains unpublishable.
  expect(delivered.has(predecessor.id)).toBe(true);
  expect(delivered.has(farewell.id)).toBe(true);
  expect(await receiver.acceptDeviceRecordEnvelope(delivered.get(farewell.id)!, { expectedRecord: base.eventId }))
    .toEqual({ kind: 'held', reason: 'missing-record' });
  expect(await receiver.acceptDeviceRecordEnvelope(delivered.get(predecessor.id)!, { expectedRecord: base.eventId }))
    .toEqual({ kind: 'accepted', change: 'advanced', recordId: predecessor.id });
  expect(await receiver.acceptDeviceRecordEnvelope(delivered.get(farewell.id)!, { expectedRecord: predecessor.id }))
    .toEqual({ kind: 'accepted', change: 'advanced', recordId: farewell.id });
  expect(receiver.snapshot()!.ledger.record.storage.mode).toBe(1);
  expect(published.some(wire => (JSON.parse(wire) as { id: string }).id === rId)).toBe(false);
  expect(h.errors).toEqual([]);
}, 30_000);
