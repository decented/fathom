import { afterEach, expect, test } from 'vitest';
import { prepareWrapOriginFixture } from '../../../../test/fixtures/wrap-origin';
import type { SessionOutbox } from './outbox-session';
import type { InspectRecordPublicationOptions } from './record-publication-types';
import { dbName, outboxKeyOf } from '../store/store';
import { createEpochRetryEvidence } from './epoch-fanout-evidence';
import { OpeningScope } from '../opening';
import { createMetaVault, metaKeyName } from '../keys/meta-seal';

const fixtures: Awaited<ReturnType<typeof prepareWrapOriginFixture>>[] = [];
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
afterEach(async () => { for (const h of fixtures.splice(0)) await h.close(); });
async function fixture() { const h = await prepareWrapOriginFixture(); fixtures.push(h); return h; }
async function selection(h: Awaited<ReturnType<typeof fixture>>, role: 'guardian-identity' | 'device', recipient?: string) {
  const proof = (await h.opened('record-fanout:p1:')).map(value => value.value).find(value => (value.tuple as string[])[6] === role && (!recipient || (value.tuple as string[])[7] === recipient))!;
  const row = h.recordRows.find(value => value.id === proof.wrapId)!;
  const outbox = h.core.outbox() as SessionOutbox;
  const endpoint = (await outbox.read()).configuration.relays[0]!.id;
  return { outbox, row, endpoint, proof, options: { expectedRecord: h.head, wrapId: row.id, endpoint } };
}

for (const role of ['guardian-identity', 'device'] as const) test(`actual Core current record proof derives ${role} from sealed evidence`, async () => {
  const h = await fixture(), selected = await selection(h, role), before = await h.store.readAll();
  const result = await selected.outbox.inspectRecordPublication(selected.options);
  expect(result.kind).toBe('current-record-evidence');
  if (result.kind !== 'current-record-evidence') throw Error('Expected actual current record evidence');
  expect(result).toMatchObject({ dispatch: 'blocked', purpose: 'family-record', recordId: h.head,
    wrapId: selected.row.id, wire: selected.row.wire, endpoint: selected.endpoint,
    transportRole: role === 'guardian-identity' ? 'identity' : 'device', recipient: (selected.proof.tuple as string[])[7],
    senderBinding: selected.proof.senderBinding, recipientBinding: selected.proof.recipientBinding, keyAccessRevision: h.core.keyAccessRevision });
  expect(await h.store.readAll()).toEqual(before);
  expect((await selected.outbox.read()).rows.find(value => value.row.ref === selected.row.id)!.source)
    .toEqual({ kind: 'blocked', reason: 'unknown-wrap-provenance' });
});

for (const target of ['source', 'wrap', 'sender', 'recipient'] as const) for (const type of ['event', 'blob'] as const) {
  test(`fresh typed ${type} barrier for ${target} independently overlays cached acceptance`, async () => {
    const h = await fixture(), selected = await selection(h, 'device', h.s.fx.devices.dadPhone.pubkey), snapshot = h.core.snapshot();
    const ids = { source: h.head, wrap: selected.row.id, sender: selected.proof.senderBinding as string, recipient: selected.proof.recipientBinding as string };
    await h.store.commit({ deleted: { put: [{ type, id: ids[target], author: null, c: null, at: 1800000000 }] } });
    expect(h.core.snapshot()).toBe(snapshot);
    const actual = await selected.outbox.inspectRecordPublication(selected.options);
    expect(actual.kind).toBe(type === 'event' ? 'refused' : 'current-record-evidence');
    if (type === 'event') expect(actual).toEqual({ kind: 'refused', reason: 'invalid-local-state' });
    expect(h.core.snapshot()).toBe(snapshot);
  });
}

for (const marker of ['authored', 'imported', 'wire', 'queue', 'origin'] as const) test(`actual retained wrap with changed ${marker} remains refused`, async () => {
  const h = await fixture(), selected = await selection(h, 'guardian-identity');
  if (marker === 'queue') await h.store.commit({ outbox: { del: [outboxKeyOf({ type: 'event', ref: selected.row.id })] } });
  else if (marker === 'origin') {
    const proof = (await h.opened('record-fanout:p1:')).find(value => value.value.wrapId === selected.row.id)!;
    await h.store.commit({ meta: { [proof.name]: null } });
  } else await h.store.commit({ events: { put: [{ ...selected.row, ...(marker === 'wire' ? { wire: selected.row.wire + ' ' } : { [marker]: true }) }] } });
  expect((await selected.outbox.inspectRecordPublication(selected.options)).kind).toBe('refused');
});

test('a genuine epoch origin cannot become current record publication authority', async () => {
  const h = await fixture(), selected = await selection(h, 'device');
  expect(await selected.outbox.inspectRecordPublication({ ...selected.options, wrapId: h.epochRow.id })).toEqual({ kind: 'refused', reason: 'unsupported-purpose' });
});

test('both authenticated addressable namespaces refuse ambiguous origin', async () => {
  const h = await fixture(), selected = await selection(h, 'device'), vault = createMetaVault(await h.keys.get(metaKeyName), h.rng), scope = new OpeningScope();
  try {
    const evidence = createEpochRetryEvidence({ device: h.device, vault, scope, check() {} });
    const name = evidence.proofName(selected.row.id);
    await h.store.commit({ meta: { [name]: vault.seal(name, '{}') } });
    expect(await selected.outbox.inspectRecordPublication(selected.options)).toEqual({ kind: 'refused', reason: 'invalid-local-state' });
  } finally { scope.cancel(); vault.wipe(); }
});

test('current managing authority is independent of genuine retained creation', async () => {
  const h = await fixture(), selected = await selection(h, 'guardian-identity');
  const handover = h.s.fx.signAs('mum', { kind: 4464, created_at: 1800000000, tags: [],
    content: JSON.stringify({ ...JSON.parse(h.s.fx.recordEvent.content), version: 3, handover_to: h.s.fx.people.dad.pubkey }) });
  const next = h.s.fx.signAs('dad', { kind: 4464, created_at: 1800000000, tags: [],
    content: JSON.stringify({ ...JSON.parse(h.s.fx.recordEvent.content), version: 4, managing: h.s.fx.people.dad.pubkey }) });
  await h.core.setFamily({ anchor: h.s.fx.people.mum.pubkey, familyId: h.s.fx.familyId, records: [...h.s.fx.recordEvents, handover, next] });
  expect(h.core.snapshot()!.ledger.record.eventId).toBe(next.id);
  expect(await selected.outbox.inspectRecordPublication({ ...selected.options, expectedRecord: next.id })).toEqual({ kind: 'refused', reason: 'not-managing' });
});

for (const actor of ['sender', 'recipient'] as const) test(`current accepted ${actor} removal revokes a genuine retained origin`, async () => {
  const h = await fixture(), selected = await selection(h, 'device', h.s.fx.devices.dadPhone.pubkey);
  const target = actor === 'sender' ? 'mumPhone' : 'dadPhone';
  const removal = h.s.removeByIdentity('mumPhone', target, actor === 'sender' ? 'mum' : 'dad', '0');
  await h.core.receive([removal]);
  expect(h.core.snapshot()!.ledger.devices.get(h.s.fx.devices[target].pubkey)!.cut).toBe('0');
  expect(await selected.outbox.inspectRecordPublication(selected.options)).toEqual({ kind: 'refused', reason: actor === 'sender' ? 'sender-not-bound' : 'recipient-not-ready' });
});

test('an envelope of an accepted older version is proved under the newest record only, and no more once its recipient has gone', async () => {
  const h = await fixture(), selected = await selection(h, 'device', h.s.fx.devices.dadPhone.pubkey);
  const next = h.s.fx.signAs('mum', { kind: 4464, created_at: 1800000000, tags: [], content: JSON.stringify({ ...JSON.parse(h.s.fx.recordEvent.content), version: 3 }) });
  await h.core.setFamily({ anchor: h.s.fx.people.mum.pubkey, familyId: h.s.fx.familyId, records: [...h.s.fx.recordEvents, next] });
  expect(h.core.snapshot()!.ledger.record.eventId).toBe(next.id);
  expect(await selected.outbox.inspectRecordPublication(selected.options)).toEqual({ kind: 'refused', reason: 'stale-record' });
  // Whoever is owed the newest version takes it in only after this one (05 §5, record-versions.ts).
  expect(await selected.outbox.inspectRecordPublication({ ...selected.options, expectedRecord: next.id })).toMatchObject({ kind: 'current-record-evidence', recordId: next.id, wrapId: selected.row.id, transportRole: 'device' });
  const body = JSON.parse(next.content) as { devices: Record<string, string[]> }, { [h.s.fx.people.dad.pubkey]: _gone, ...devices } = body.devices;
  const without = h.s.fx.signAs('mum', { kind: 4464, created_at: 1800000000, tags: [], content: JSON.stringify({ ...body, version: 4, devices }) });
  await h.core.setFamily({ anchor: h.s.fx.people.mum.pubkey, familyId: h.s.fx.familyId, records: [...h.s.fx.recordEvents, next, without] });
  expect(h.core.snapshot()!.ledger.record.eventId).toBe(without.id);
  expect(await selected.outbox.inspectRecordPublication({ ...selected.options, expectedRecord: without.id })).toEqual({ kind: 'refused', reason: 'superseded' });
});

for (const addition of [{ role: 'identity' }, { purpose: 'family-record' }, { endpoint: 'wss://foreign.invalid' }]) test(`caller cannot select authority with ${JSON.stringify(addition)}`, async () => {
  const h = await fixture(), selected = await selection(h, 'guardian-identity');
  expect((await selected.outbox.inspectRecordPublication({ ...selected.options, ...addition })).kind).toBe('refused');
});

test('selectors are owned before provider callbacks can retarget caller input', async () => {
  const h = await fixture(), selected = await selection(h, 'guardian-identity'), input = { ...selected.options }, actual = h.store.meta;
  h.store.meta = async name => { input.wrapId = h.epochRow.id; input.endpoint = 'wss://foreign.invalid'; return actual.call(h.store, name); };
  const result = await selected.outbox.inspectRecordPublication(input);
  expect(result).toMatchObject({ kind: 'current-record-evidence', wrapId: selected.row.id, endpoint: selected.endpoint });
});

for (const action of ['invalidate', 'refresh', 'close'] as const) test(`reentrant ${action} during caller capture fences the original owner`, async () => {
  const h = await fixture(), selected = await selection(h, 'guardian-identity'); let retiring: Promise<void> | undefined;
  const input = { ...selected.options, get wrapId() {
    if (action === 'invalidate') selected.outbox.invalidate();
    else retiring = action === 'refresh' ? h.core.refreshKeys() : h.core.close();
    return selected.row.id;
  } };
  const result = await selected.outbox.inspectRecordPublication(input); await retiring;
  expect(result).toEqual({ kind: 'refused', reason: action === 'close' ? 'closed' : 'stale-record' });
});

test('fresh physical barriers are re-read after actual sealed metadata callbacks', async () => {
  const h = await fixture(), selected = await selection(h, 'device'), snapshot = h.core.snapshot(), actual = h.store.meta; let changed = false;
  h.store.meta = async name => {
    const value = await actual.call(h.store, name);
    if (!changed) { changed = true; await h.store.commit({ deleted: { put: [{ type: 'event', id: selected.row.id, author: null, c: null, at: 1800000000 }] } }); }
    return value;
  };
  expect(await selected.outbox.inspectRecordPublication(selected.options)).toEqual({ kind: 'refused', reason: 'invalid-local-state' });
  expect(h.core.snapshot()).toBe(snapshot);
});

test('the exact physical wrap and queue are re-read after creation proof', async () => {
  const h = await fixture(), selected = await selection(h, 'device'), actual = h.store.meta; let changed = false;
  h.store.meta = async name => {
    const value = await actual.call(h.store, name);
    if (!changed) { changed = true; await h.store.commit({ events: { put: [{ ...selected.row, authored: true }] } }); }
    return value;
  };
  expect(await selected.outbox.inspectRecordPublication(selected.options)).toEqual({ kind: 'refused', reason: 'invalid-local-state' });
});

test('falsy provider failure cannot become a positive proof', async () => {
  const h = await fixture(), selected = await selection(h, 'device'); h.store.meta = async () => { throw false; };
  expect(await selected.outbox.inspectRecordPublication(selected.options)).toEqual({ kind: 'refused', reason: 'storage-error' });
});

for (const actor of ['sender', 'recipient'] as const) test(`missing physical ${actor} binding refuses despite cached acceptance`, async () => {
  const h = await fixture(), selected = await selection(h, 'device', h.s.fx.devices.dadPhone.pubkey), snapshot = h.core.snapshot();
  const id = selected.proof[actor === 'sender' ? 'senderBinding' : 'recipientBinding'] as string;
  await h.store.commit({ events: { del: [id] }, parked: { del: [id] } });
  expect(h.core.snapshot()).toBe(snapshot);
  expect(await selected.outbox.inspectRecordPublication(selected.options)).toEqual({ kind: 'refused', reason: 'invalid-local-state' });
});

test('cancellation retains admission and actual writer through pending provider retirement', async () => {
  const h = await fixture(), selected = await selection(h, 'device'), abort = new AbortController();
  const gate = deferred(), started = deferred(), actual = h.store.meta;
  let settled = false, nextEntered = false, calls = 0;
  h.store.meta = async name => { if (++calls === 1) { started.resolve(); await gate.promise; } return actual.call(h.store, name); };
  const pending = selected.outbox.inspectRecordPublication({ ...selected.options, signal: abort.signal }).then(value => { settled = true; return value; });
  await started.promise; abort.abort();
  const next = h.locks.withLock('fathom-write-' + dbName(h.device.pubkey), async () => { nextEntered = true; });
  let reflected = false;
  expect(await selected.outbox.inspectRecordPublication(new Proxy({} as InspectRecordPublicationOptions, { ownKeys() { reflected = true; return []; } }))).toEqual({ kind: 'refused', reason: 'busy' });
  await new Promise<void>(resolve => setImmediate(resolve));
  expect({ settled, nextEntered, reflected }).toEqual({ settled: false, nextEntered: false, reflected: false });
  gate.resolve(); expect(await pending).toEqual({ kind: 'refused', reason: 'aborted' }); await next;
  expect(nextEntered).toBe(true); h.store.meta = actual;
  expect((await selected.outbox.inspectRecordPublication(selected.options)).kind).toBe('current-record-evidence');
});
