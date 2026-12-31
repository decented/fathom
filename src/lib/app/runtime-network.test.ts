import { verifySignedEvent } from '../core/events/event';
import { SESSION_KEY_NAME, SIGNER_KEY_NAME } from './key-names';
import { sha256 } from '@noble/hashes/sha2.js';
import { afterEach, expect, it, vi } from 'vitest';
import { runtimeOutboxFixture, RELAY, deferred, turn, until } from '../../../test/fixtures/runtime-outbox';
import { CLOSE_WAIT_MS, resumeRuntimeOutbox, retireRuntimeOutbox, type ProfileSession } from './runtime';
import { META, toHex, utf8, wireJson } from '../core';
const cleanup: (() => Promise<unknown>)[] = [];
/** Observe actual fixture transport/send entry without an event-loop iteration cap. */
function actualEntry<T>(values: T[], count: number): Promise<void> {
  if (values.length >= count) { expect(values).toHaveLength(count); return Promise.resolve(); }
  return new Promise<void>(resolve => {
    const push = values.push;
    const observe = vi.spyOn(values, 'push').mockImplementation((...items: T[]) => {
      const size = push.apply(values, items);
      if (size >= count) { observe.mockRestore(); resolve(); }
      return size;
    });
  }).then(() => { expect(values).toHaveLength(count); });
}
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); });
/** Observe the real transport result and delegated Core terminal calls. A
 * permission-triggered early release is followed through the actual send;
 * any already-entered Core completion is joined before inspecting storage. */
function acceptedAttempt(session: ProfileSession) {
  const response = deferred<{ kind: 'accepted' }>(), released = deferred<void>();
  let sendSettled = false;
  const send = response.promise.then(value => { sendSettled = true; return value; });
  const port = session.fathom().outbox(), complete = port.complete, release = port.release;
  const completions: ReturnType<typeof complete>[] = [];
  vi.spyOn(port, 'complete').mockImplementation((...args) => {
    const actual = complete.apply(port, args); completions.push(actual); return actual;
  });
  vi.spyOn(port, 'release').mockImplementation(token => {
    release.call(port, token);
    if (sendSettled) released.resolve();
  });
  return { send, accept: () => response.resolve({ kind: 'accepted' }), async finished() {
    await send; await released.promise; return Promise.all(completions);
  } };
}

it('keeps construction, opening, sync observation and ordinary readiness network-inert', async () => {
  // Spec 05 §6: a mode-2 writer publishes on its own; with publishing stopped at open (the fixture), opening and status stay inert.
  const h = await runtimeOutboxFixture(cleanup), t = h.tab(), loader = vi.fn(() => Promise.reject(Error('idle loader call')));
  t.ports.loadOutboxTransport = loader;
  const session = await t.open(); const off = session.subscribeSyncStatus(() => {}); session.syncStatus(); session.refreshSyncStatus(); await session.settled();
  await h.save(session); await session.settled(); await turn(); off(); expect(loader).not.toHaveBeenCalled(); expect(h.observations).toEqual([]); expect(h.sends).toEqual([]);
});
it('exposes actual offline Runtime intent without rereading queue metadata or starting transport', async () => {
  const h = await runtimeOutboxFixture(cleanup), t = h.tab(), session = await t.open();
  t.env.set({ online: false }); const read = vi.spyOn(session.fathom().outbox(), 'read');
  const off = session.subscribeSyncStatus(() => {}); await until(() => session.syncStatus().kind === 'ready');
  expect(session.syncStatus()).toMatchObject({ transport: { network: 'off' } }); const reads = read.mock.calls.length;
  session.requestOutbox(); await turn();
  // Offline pauses the publish lane: requested work waits, without loading a transport.
  expect(session.syncStatus()).toMatchObject({ kind: 'ready', transport: { network: 'waiting' } });
  expect(read).toHaveBeenCalledTimes(reads); expect(h.attachments).toEqual([]); expect(h.sends).toEqual([]);
  await retireRuntimeOutbox(t.runtime); await turn();
  expect(session.syncStatus()).toMatchObject({ kind: 'ready', transport: { network: 'off' } }); expect(read).toHaveBeenCalledTimes(reads);
  expect(session.closed).toBe(false); off();
});
it('exposes real physical retirement while retaining its ordinary Core and queue view', async () => {
  const h = await runtimeOutboxFixture(cleanup), t = h.tab(), session = await t.open(), core = session.fathom();
  const body = deferred<void>(), entered = deferred<void>(); h.setRetire(async () => { entered.resolve(); await body.promise; });
  const off = session.subscribeSyncStatus(() => {}); await until(() => session.syncStatus().kind === 'ready');
  session.requestOutbox(); await actualEntry(h.attachments, 1);
  let done = false; const retired = retireRuntimeOutbox(t.runtime).then(() => { done = true; });
  try {
    await entered.promise; expect(session.syncStatus()).toMatchObject({ kind: 'ready', transport: { network: 'stopping' } });
    expect(done).toBe(false); expect(session.closed).toBe(false); expect(session.fathom()).toBe(core);
  } finally { body.resolve(); }
  await retired; expect(session.syncStatus()).toMatchObject({ kind: 'ready', transport: { network: 'off' } }); off();
});
it('public session stop retains Core and ordinary signing readiness until actual network retirement completes', async () => {
  const h = await runtimeOutboxFixture(cleanup), t = h.tab(), session = await t.open(), core = session.fathom(), body = deferred<void>(), entered = deferred<void>();
  h.setRetire(async () => { entered.resolve(); await body.promise; }); session.requestOutbox(); await actualEntry(h.attachments, 1);
  let done = false; const stopping = session.stopOutbox().then(() => { done = true; });
  try { await entered.promise; await session.ready(); await session.settled(); expect(done).toBe(false); expect(session.closed).toBe(false); expect(session.fathom()).toBe(core); }
  finally { body.resolve(); }
  await stopping; await h.observations[0]; expect(done).toBe(true); session.requestOutbox(); await actualEntry(h.attachments, 2);
});
it('requires explicit intent and the actual signed mode2 record before loading and ACKing original wire', async () => {
  const h = await runtimeOutboxFixture(cleanup, 1), t = h.tab(), session = await t.open(), held = [...session.snapshot()!.ledger.facts.values()];
  session.requestOutbox(); await turn(); expect(h.attachments).toEqual([]); expect(h.sends).toEqual([]); await h.mode(session.fathom(), 2); await actualEntry(h.attachments, 1);
  const event = await h.save(session), counter = await h.stores.mum.meta(META.counter); await until(async () => (await h.stores.mum.outbox()).filter(row => row.relays[RELAY]?.state === 'ok').length > held.length);
  // Sync was on, off and is on again here, so what this device held before goes out as well (05 §1): its devices and batches, each once, and nothing else beside the new entry.
  expect(new Set(held.map(fact => fact.content.type))).toEqual(new Set(['device', 'batch']));
  expect(h.sends.map(({ input: { payload } }) => payload.kind === 'event' ? payload.eventId : payload.kind).sort()).toEqual([event.id, ...held.map(fact => fact.id)].sort());
  expect(h.sends.map(send => send.input.payload)).toContainEqual({ kind: 'event', eventId: event.id, wire: wireJson(event) }); expect(await h.stores.mum.meta(META.counter)).toBe(counter);
  await t.runtime.closeProfile(); await h.observations[0]; expect(h.errors).toEqual([]);
});
it.each(['hidden', 'offline'] as const)('defers the actual loader getter while %s and revokes a pending send on loss', async gate => {
  const h = await runtimeOutboxFixture(cleanup), t = h.tab(), session = await t.open(), body = deferred<void>();
  const get = vi.fn(() => async (attachment: Parameters<NonNullable<typeof t.ports.loadOutboxTransport>>[0]) => { h.attachments.push(attachment); return h.transport(); });
  Object.defineProperty(t.ports, 'loadOutboxTransport', { get }); t.env.set(gate === 'hidden' ? { visible: false } : { online: false }); session.requestOutbox(); await turn(); expect(get).not.toHaveBeenCalled();
  h.setSend(async () => { await body.promise; return { kind: 'accepted' }; });
  try { t.env.set(gate === 'hidden' ? { visible: true } : { online: true }); await actualEntry(h.attachments, 1); await h.save(session); await actualEntry(h.sends, 1);
    t.env.set(gate === 'hidden' ? { visible: false } : { online: false }); expect(h.sends[0]!.signal.aborted).toBe(true); }
  finally { body.resolve(); }
  await retireRuntimeOutbox(t.runtime); expect((await h.stores.mum.outbox())[0]?.relays[RELAY]?.state).not.toBe('ok');
});
it('keeps ready, settled and actual manager signatures and Core saves independent of a pending physical send', async () => {
  const h = await runtimeOutboxFixture(cleanup); await h.keys.mum.put(SIGNER_KEY_NAME, utf8('bunker://' + 'ab'.repeat(32) + '?relay=wss%3A%2F%2Frelay.primal.net')); await h.keys.mum.put(SESSION_KEY_NAME, utf8('7a'.repeat(32)));
  const t = h.tab(), session = await t.open(), body = deferred<void>(); h.setSend(async () => { await body.promise; return { kind: 'accepted' }; });
  try { session.requestOutbox(); await actualEntry(h.attachments, 1); await h.save(session); await actualEntry(h.sends, 1);
    await session.ready(); await session.settled(); expect(session.state().signer).toBe('connected');
    const records = h.records(), template = { kind: 4464, created_at: h.clock.nowSeconds(), tags: [], content: JSON.stringify({ ...JSON.parse(records.at(-1)!.content), version: records.length + 1, storage: { mode: 2, relays: [RELAY], media: [] } }) };
    const signed = verifySignedEvent(await session.withHost(host => host.signer.signEvent(template))); expect(signed).not.toBeNull();
    await session.fathom().setFamily({ anchor: session.profile.person, familyId: h.s.fx.familyId, records: [...records, signed!] });
    expect(session.snapshot()!.ledger.record.eventId).toBe(signed!.id);
    const next = await h.save(session); expect(session.snapshot()!.ledger.facts.has(next.id)).toBe(true); expect(h.sends).toHaveLength(1); }
  finally { body.resolve(); }
});
it('preserves bounded public close while a new profile explicitly waits for true old retirement', async () => {
  const h = await runtimeOutboxFixture(cleanup), t = h.tab(), mum = await t.open(), body = deferred<void>(), retiring = deferred<void>();
  h.setRetire(async () => { retiring.resolve(); await body.promise; }); mum.requestOutbox(); await actualEntry(h.attachments, 1);
  const closing = t.runtime.closeProfile(); await retiring.promise; let physicallyClosed = false; void h.observations.at(-1)!.then(() => { physicallyClosed = true; });
  try { await h.clock.advance(CLOSE_WAIT_MS); await closing; expect(mum.closed).toBe(true); expect(physicallyClosed).toBe(false);
    const dad = await t.open('dad'); await dad.ready(); await dad.settled(); expect(dad.fathom().writable).toBe(true); await turn(); expect(h.attachments).toHaveLength(1);
    mum.requestOutbox(); dad.requestOutbox(); await turn(); expect(h.attachments).toHaveLength(1); }
  finally { body.resolve(); }
  await actualEntry(h.attachments, 2); expect(physicallyClosed).toBe(true);
});
it('rechecks actual session closure after the loader getter before calling its returned method', async () => {
  const h = await runtimeOutboxFixture(cleanup), t = h.tab(), session = await t.open(), factory = vi.fn(async () => h.transport()), entered = deferred<void>(); let closing!: Promise<void>;
  Object.defineProperty(t.ports, 'loadOutboxTransport', { get() { closing = session.close(); entered.resolve(); return factory; } });
  session.requestOutbox(); await entered.promise; expect(session.closed).toBe(true); await closing; expect(factory).not.toHaveBeenCalled(); await h.observations[0];
});
it('holds a request made during finishing restore until the actual session gate clears', async () => {
  const h = await runtimeOutboxFixture(cleanup), t = h.tab(), session = await t.open(); session.setFinishingRestore(true); session.requestOutbox(); await turn(); expect(h.attachments).toEqual([]);
  session.setFinishingRestore(false); await actualEntry(h.attachments, 1); await retireRuntimeOutbox(t.runtime); resumeRuntimeOutbox(t.runtime); session.requestOutbox(); await actualEntry(h.attachments, 2);
});
it('accepts an actual signed current-device cut during send and rejects its late ACK', async () => {
  const h = await runtimeOutboxFixture(cleanup), t = h.tab(), session = await t.open(), core = session.fathom(), attempt = acceptedAttempt(session); h.setSend(() => attempt.send);
  session.requestOutbox(); await actualEntry(h.attachments, 1); const event = await h.save(session); await actualEntry(h.sends, 1);
  try {
    // An ordinary save correctly refuses a self-cut that unaccepts its own
    // facts. Receive a real other-device carrier of Mum's signed removal.
    const removed = h.s.removeByIdentity('dadPhone', 'mumPhone', 'mum', '0');
    const result = await session.fathom().receive([JSON.parse(wireJson(removed))]);
    expect(result.stored).toContain(removed.id); expect(session.snapshot()!.ledger.devices.get(session.profile.device)?.cut).toBe('0');
  } finally { attempt.accept(); }
  const completed = await attempt.finished();
  if (completed.length) expect(completed.every(value => value.kind === 'ignored')).toBe(true);
  else expect(h.sends[0]!.signal.aborted).toBe(true);
  expect(session.closed).toBe(false); expect(t.runtime.current()).toBe(session); expect(session.fathom()).toBe(core);
  expect((await h.stores.mum.outbox()).find(row => row.ref === event.id)?.relays[RELAY]?.state).not.toBe('ok');
  await retireRuntimeOutbox(t.runtime);
});
it('keeps explicit read-only intent inert through editing and follows actual Core promotion', async () => {
  const h = await runtimeOutboxFixture(cleanup), writer = h.tab(), reader = h.tab(); await writer.open(); const session = await reader.open(), before = session.fathom();
  expect(session.state().readOnly).toBe(true); const end = session.beginEditing(); session.requestOutbox(); await turn(); expect(h.attachments).toEqual([]);
  await writer.runtime.closeProfile(); await turn(); expect(session.fathom()).toBe(before); expect(session.state().readOnly).toBe(true); expect(h.attachments).toEqual([]);
  end(); await until(() => !session.state().readOnly); await actualEntry(h.attachments, 1); expect(session.fathom()).not.toBe(before); expect(session.fathom().writable).toBe(true);
});
it('owns a late factory after logical close and prevents a new profile from overtaking its cleanup', async () => {
  const h = await runtimeOutboxFixture(cleanup), t = h.tab(), session = await t.open(), factory = deferred<ReturnType<typeof h.transport>>(), close = deferred<void>(), entered = deferred<void>(); let loads = 0;
  h.setLoad(async attachment => { loads++; h.attachments.push(attachment); return loads === 1 ? factory.promise : h.transport(); });
  session.requestOutbox(); await actualEntry(h.attachments, 1); const closing = t.runtime.closeProfile(); await turn();
  try { await h.clock.advance(CLOSE_WAIT_MS); await closing; const dad = await t.open('dad'); dad.requestOutbox(); await turn(); expect(loads).toBe(1);
    factory.resolve({ ...h.transport(), async close() { entered.resolve(); await close.promise; } }); await entered.promise; await turn(); expect(loads).toBe(1); }
  finally { factory.resolve(h.transport()); close.resolve(); }
  await actualEntry(h.attachments, 2); await h.observations[0];
});
it('reports a missing private factory without granting network work or hanging actual retirement', async () => {
  const h = await runtimeOutboxFixture(cleanup), t = h.tab(), session = await t.open(), reported = deferred<void>(); delete t.ports.loadOutboxTransport;
  t.ports.onError = cause => { h.errors.push(cause); reported.resolve(); };
  session.requestOutbox(); await reported.promise; expect(h.errors[0]).toMatchObject({ name: 'NotSupportedError' }); expect(h.sends).toEqual([]);
  await t.runtime.closeProfile(); await h.observations[0];
});

it('keeps actual Runtime media and its dependent fact held without media consent', async () => {
  const h = await runtimeOutboxFixture(cleanup, 2, { recordMediaConsent: false }), t = h.tab(), session = await t.open(); await h.mode(session.fathom(), 2, true);
  const bytes = new Uint8Array(32).fill(29), hash = toHex(sha256(bytes));
  const saved = await session.fathom().save({ vaultOwner: session.profile.person, tierName: 'private', content: { type: 'entry', item: '91'.repeat(16), op: 'create',
    set: { date: '2026-01-01', mode: 'write', media: [{ media_id: 'bc'.repeat(16), type: 'photo', mime: 'image/jpeg', size: bytes.length, sha256: hash, key: 'cd'.repeat(32) }] } }, blobs: [{ sha256: hash, bytes }] });
  expect(saved.ok).toBe(true); session.requestOutbox(); await actualEntry(h.attachments, 1); await turn(); await session.settled(); expect(h.sends).toEqual([]);
  expect((await h.stores.mum.blob(hash))?.bytes).toEqual(bytes); expect((await h.stores.mum.outbox()).filter(row => row.type === 'blob' || saved.ok && row.ref === saved.event.id)).toHaveLength(2);
  await retireRuntimeOutbox(t.runtime); expect(h.errors).toEqual([]);
});
it('cannot recreate a typed erased event or its queue from a pending accepted result', async () => {
  const h = await runtimeOutboxFixture(cleanup), t = h.tab(), session = await t.open(), core = session.fathom(), attempt = acceptedAttempt(session); h.setSend(() => attempt.send);
  session.requestOutbox(); await actualEntry(h.attachments, 1); const event = await h.save(session); await actualEntry(h.sends, 1);
  try { await h.stores.mum.commit({ events: { del: [event.id] }, outbox: { del: ['event:' + event.id] }, deleted: { put: [{ type: 'event', id: event.id, author: null, c: null, at: h.clock.nowSeconds() }] } }); }
  finally { attempt.accept(); }
  const completed = await attempt.finished();
  if (completed.length) expect(completed.every(value => value.kind === 'ignored')).toBe(true);
  else expect(h.sends[0]!.signal.aborted).toBe(true);
  expect(session.closed).toBe(false); expect(t.runtime.current()).toBe(session); expect(session.fathom()).toBe(core);
  expect((await h.stores.mum.events()).some(row => row.id === event.id)).toBe(false);
  expect((await h.stores.mum.outbox()).some(row => row.ref === event.id)).toBe(false); expect((await h.stores.mum.deletedRows()).some(row => row.type === 'event' && row.id === event.id)).toBe(true);
  await retireRuntimeOutbox(t.runtime);
});
