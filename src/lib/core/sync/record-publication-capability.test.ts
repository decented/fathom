import { afterEach, expect, test } from 'vitest';
import { RELAY_SIZES_META } from './relay-size';
import { prepareWrapOriginFixture } from '../../../../test/fixtures/wrap-origin';
import type { SessionOutbox } from './outbox-session';
import type { RecordPublicationRelay, RecordPublicationToken, RecordRelayOutcome } from './record-publication-capability-types';
import type { InspectRecordPublicationOptions } from './record-publication-types';
import { dbName } from '../store/store';

const fixtures: Awaited<ReturnType<typeof prepareWrapOriginFixture>>[] = [];
function deferred<T>() { let resolve!: (value: T) => void, reject!: (reason: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
afterEach(async () => { for (const h of fixtures.splice(0)) await h.close(); });
async function fixture(role: 'guardian-identity' | 'device' = 'guardian-identity') {
  const h = await prepareWrapOriginFixture(); fixtures.push(h);
  const proof = (await h.opened('record-fanout:p1:')).find(value => (value.value.tuple as string[])[6] === role
    && (role !== 'device' || (value.value.tuple as string[])[7] === h.s.fx.devices.dadPhone.pubkey))!.value;
  const row = h.recordRows.find(row => row.id === proof.wrapId)!, port = h.core.outbox() as SessionOutbox;
  const endpoint = (await port.read()).configuration.relays[0]!.id;
  return { ...h, port, row, endpoint, proof, options: { expectedRecord: h.head, wrapId: row.id, endpoint } };
}
async function ready(h: Awaited<ReturnType<typeof fixture>>) { const result = await h.port.prepareRecordPublication(h.options); expect(result.kind).toBe('ready'); if (result.kind !== 'ready') throw Error('Capability not prepared'); return result.token; }
function provider() {
  const started = deferred<void>(), physical = deferred<void>(), logical = deferred<RecordRelayOutcome>();
  let calls = 0;
  const send: RecordPublicationRelay['send'] = () => { calls++; started.resolve(); return { result: logical.promise, settled: physical.promise }; };
  return { started, physical, logical, calls: () => calls, relay: { send, publishIdentity: send } };
}
for (const role of ['guardian-identity', 'device'] as const) test(`actual Core capability consumes once and dispatches fixed ${role} outside writer`, async () => {
  const h = await fixture(role), prepared = await h.port.prepareRecordPublication(h.options);
  expect(prepared.kind).toBe('ready');
  if (prepared.kind !== 'ready') throw Error('Expected actual capability');
  let calls = 0, wrongRole = 0, replay: unknown;
  const publish: RecordPublicationRelay['send'] = input => { const result = (async () => {
    calls++; expect(input).toEqual({ endpoint: h.endpoint, eventId: h.row.id, eventWire: h.row.wire });
    await h.locks.withLock('fathom-write-' + dbName(h.device.pubkey), async () => {});
    const again = h.port.beginRecordPublication(prepared.token, relay); replay = await again.result; await again.settled;
    return { kind: 'accepted' as const };
  })(); return { result, settled: result.then(() => {}) }; };
  const relay: RecordPublicationRelay = role === 'guardian-identity' ? { publishIdentity: publish, get send() { wrongRole++; return publish; } }
    : { send: publish, get publishIdentity() { wrongRole++; return publish; } };
  const operation = h.port.beginRecordPublication(prepared.token, relay);
  expect(await operation.result).toEqual({ kind: 'completed', outcome: { kind: 'accepted' }, receipt: 'applied' }); await operation.settled;
  expect({ calls, wrongRole, replay }).toEqual({ calls: 1, wrongRole: 0, replay: { kind: 'unavailable', reason: 'invalid-token' } });
  expect((await h.store.outbox()).find(row => row.ref === h.row.id)!.relays[h.endpoint]!.state).toBe('ok');
  // spec 05 §5: an accepted wrap shows the relay takes events that large, learned in the same commit as the receipt.
  expect(JSON.parse((await h.store.meta(RELAY_SIZES_META))!)).toEqual({ [h.endpoint]: { acceptedUpTo: new TextEncoder().encode(h.row.wire).byteLength } });
});

test('forged strings, shaped objects and another Core token never touch transport getters', async () => {
  const first = await fixture(), second = await fixture(), token = await ready(first); let getters = 0;
  const evidence = await first.port.inspectRecordPublication(first.options);
  const relay = new Proxy({} as RecordPublicationRelay, { get() { getters++; throw Error('Foreign transport must remain unread'); } });
  for (const forged of [{}, 'token', { token }, evidence, Object.freeze({ ...token })]) {
    const operation = first.port.beginRecordPublication(forged as RecordPublicationToken, relay);
    expect(await operation.result).toEqual({ kind: 'unavailable', reason: 'invalid-token' }); await operation.settled;
  }
  const foreign = second.port.beginRecordPublication(token, relay); expect(await foreign.result).toEqual({ kind: 'unavailable', reason: 'invalid-token' }); await foreign.settled;
  expect(getters).toBe(0); first.port.releaseRecordPublication(token);
});

test('private record reservations share the existing event endpoint capacity with ordinary facts', async () => {
  const h = await fixture(), token = await ready(h);
  await h.core.seedOutboxHistory({ expectedRecord: h.head });
  const snapshot = await h.port.read(), row = snapshot.rows.find(row => row.source.kind === 'fact' && row.row.type === 'event')!.row;
  const candidate = { key: { type: 'event' as const, ref: row.ref }, endpoint: h.endpoint,
    order: { createdAt: row.createdAt, type: 'event' as const, ref: row.ref, endpoint: h.endpoint } };
  expect(await h.port.prepare(candidate, snapshot.configuration.revision)).toEqual({ kind: 'blocked', reason: 'attempt-in-flight' });
  h.port.releaseRecordPublication(token);
  const fact = await h.port.prepare(candidate, snapshot.configuration.revision); expect(fact.kind).toBe('ready');
  if (fact.kind !== 'ready') throw Error('Expected actual fact token');
  expect(await h.port.prepareRecordPublication(h.options)).toEqual({ kind: 'refused', reason: 'attempt-in-flight' });
  h.port.release(fact.attempt.token); const next = await ready(h); h.port.releaseRecordPublication(next);
});

test('ordinary completion cannot redeem a private record token', async () => {
  const h = await fixture(), token = await ready(h), before = await h.store.outbox();
  expect(await h.port.complete(token as unknown as { id: string }, { kind: 'accepted' })).toEqual({ kind: 'ignored' });
  expect(await h.store.outbox()).toEqual(before); h.port.releaseRecordPublication(token);
});

test('prepared caller cancellation revokes its token after preparation has retired', async () => {
  const h = await fixture(), abort = new AbortController();
  const prepared = await h.port.prepareRecordPublication({ ...h.options, signal: abort.signal }); expect(prepared.kind).toBe('ready');
  if (prepared.kind !== 'ready') throw Error('Expected capability'); abort.abort();
  let getters = 0;
  const operation = h.port.beginRecordPublication(prepared.token, new Proxy({} as RecordPublicationRelay, { get() { getters++; throw Error('Retired token'); } }));
  expect(await operation.result).toEqual({ kind: 'unavailable', reason: 'invalid-token' }); await operation.settled; expect(getters).toBe(0);
});

test('a reentrant outcome getter cannot turn a late ACK into current completion authority', async () => {
  const h = await fixture(), token = await ready(h), p = provider(), before = await h.store.outbox();
  const operation = h.port.beginRecordPublication(token, p.relay); await p.started.promise;
  p.logical.resolve({ get kind() { h.port.invalidate(); return 'accepted' as const; } }); p.physical.resolve();
  expect((await operation.result).kind).toBe('unavailable'); await operation.settled; expect(await h.store.outbox()).toEqual(before);
});

for (const action of ['release', 'invalidate', 'refresh', 'close'] as const) test(`reentrant ${action} in selected transport getter revokes before call`, async () => {
  const h = await fixture(), token = await ready(h); let calls = 0, retiring: Promise<void> | undefined;
  const relay: RecordPublicationRelay = { send() { throw Error('Wrong role'); }, get publishIdentity() {
    if (action === 'release') h.port.releaseRecordPublication(token);
    else if (action === 'invalidate') h.port.invalidate();
    else retiring = action === 'refresh' ? h.core.refreshKeys() : h.core.close();
    return () => { calls++; const result = Promise.resolve({ kind: 'accepted' as const }); return { result, settled: result.then(() => {}) }; };
  } };
  const operation = h.port.beginRecordPublication(token, relay);
  expect((await operation.result).kind).toBe('unavailable'); await operation.settled; await retiring; expect(calls).toBe(0);
});

test('token is consumed before a transport getter can replay it', async () => {
  const h = await fixture(), token = await ready(h); let replay: Promise<unknown> | undefined;
  const relay: RecordPublicationRelay = { send() { throw Error('Wrong role'); }, get publishIdentity() {
    replay = h.port.beginRecordPublication(token, relay).result;
    return () => { const result = Promise.resolve({ kind: 'accepted' as const }); return { result, settled: result.then(() => {}) }; };
  } };
  const operation = h.port.beginRecordPublication(token, relay);
  expect(await operation.result).toMatchObject({ kind: 'completed', receipt: 'applied' }); await operation.settled;
  expect(await replay).toEqual({ kind: 'unavailable', reason: 'invalid-token' });
});

for (const target of ['record', 'wrap', 'sender', 'recipient'] as const) for (const type of ['event', 'blob'] as const) test(`fresh ${type} ${target} barrier rechecked before dispatch`, async () => {
  const h = await fixture('device'), token = await ready(h), p = provider();
  const ids = { record: h.head, wrap: h.row.id, sender: h.proof.senderBinding as string, recipient: h.proof.recipientBinding as string };
  await h.store.commit({ deleted: { put: [{ type, id: ids[target], author: null, c: null, at: 1800000000 }] } });
  p.logical.resolve({ kind: 'accepted' }); p.physical.resolve();
  const operation = h.port.beginRecordPublication(token, p.relay);
  if (type === 'blob') { await p.started.promise; p.logical.resolve({ kind: 'accepted' }); p.physical.resolve(); expect(await operation.result).toMatchObject({ kind: 'completed', receipt: 'applied' }); }
  else { expect((await operation.result).kind).toBe('unavailable'); expect(p.calls()).toBe(0); }
  await operation.settled;
});

test('ACK completion reauthenticates the exact physical source marker', async () => {
  const h = await fixture(), token = await ready(h), p = provider(), snapshot = h.core.snapshot();
  const operation = h.port.beginRecordPublication(token, p.relay); await p.started.promise;
  await h.store.commit({ events: { put: [{ ...h.row, authored: true }] } }); expect(h.core.snapshot()).toBe(snapshot);
  p.logical.resolve({ kind: 'accepted' }); p.physical.resolve();
  expect(await operation.result).toMatchObject({ kind: 'completed', receipt: 'ignored' }); await operation.settled;
  expect((await h.store.outbox()).find(row => row.ref === h.row.id)!.relays[h.endpoint]).toBeUndefined();
});

test('receipt admission checks a typed barrier introduced after its fresh proof', async () => {
  const h = await fixture(), token = await ready(h), p = provider(), read = h.store.outbox; let calls = 0;
  h.store.outbox = async () => {
    const rows = await read.call(h.store);
    if (++calls === 1) await h.store.commit({ deleted: { put: [{ type: 'event', id: h.row.id, author: null, c: null, at: 1800000000 }] } });
    return rows;
  };
  const operation = h.port.beginRecordPublication(token, p.relay); await p.started.promise; p.logical.resolve({ kind: 'accepted' }); p.physical.resolve();
  expect(await operation.result).toMatchObject({ kind: 'completed', receipt: 'ignored' }); await operation.settled;
  expect((await h.store.outbox()).find(row => row.ref === h.row.id)!.relays[h.endpoint]).toBeUndefined();
});

test('an accepted logical result waits for actual transport retirement before any receipt', async () => {
  const h = await fixture(), token = await ready(h), p = provider();
  const operation = h.port.beginRecordPublication(token, p.relay); await p.started.promise; p.logical.resolve({ kind: 'accepted' });
  let resultDone = false, settled = false;
  void operation.result.then(() => { resultDone = true; }); void operation.settled.then(() => { settled = true; });
  await new Promise<void>(yes => setImmediate(yes)); expect({ resultDone, settled }).toEqual({ resultDone: false, settled: false });
  expect((await h.store.outbox()).find(row => row.ref === h.row.id)!.relays[h.endpoint]).toBeUndefined();
  p.physical.resolve(); expect(await operation.result).toMatchObject({ kind: 'completed', receipt: 'applied' }); await operation.settled;
});

for (const type of ['event', 'blob'] as const) test(`late ${type} barrier overlays cached acceptance before ACK completion`, async () => {
  const h = await fixture(), token = await ready(h), p = provider(), snapshot = h.core.snapshot();
  const operation = h.port.beginRecordPublication(token, p.relay); await p.started.promise; p.logical.resolve({ kind: 'accepted' });
  await h.store.commit({ deleted: { put: [{ type, id: h.row.id, author: null, c: null, at: 1800000000 }] } });
  expect(h.core.snapshot()).toBe(snapshot); p.physical.resolve();
  expect(await operation.result).toMatchObject({ kind: 'completed', receipt: type === 'event' ? 'ignored' : 'applied' }); await operation.settled;
  expect((await h.store.outbox()).find(row => row.ref === h.row.id)!.relays[h.endpoint]?.state).toBe(type === 'event' ? undefined : 'ok');
});

test('accepted current recipient removal cancels but retains actual physical send', async () => {
  const h = await fixture('device'), token = await ready(h), p = provider();
  const operation = h.port.beginRecordPublication(token, p.relay); await p.started.promise;
  const removal = h.s.removeByIdentity('mumPhone', 'dadPhone', 'dad', '0'); await h.core.receive([removal]);
  expect((await operation.result).kind).toBe('unavailable');
  let settled = false; void operation.settled.then(() => { settled = true; }); await new Promise<void>(yes => setImmediate(yes)); expect(settled).toBe(false);
  p.logical.resolve({ kind: 'accepted' }); p.physical.resolve(); await operation.settled;
  expect((await h.store.outbox()).find(row => row.ref === h.row.id)!.relays[h.endpoint]).toBeUndefined();
});

test('logical cancellation retains capacity through actual provider retirement and then permits fresh prepare', async () => {
  const h = await fixture(), token = await ready(h), p = provider(), before = await h.store.readAll();
  const operation = h.port.beginRecordPublication(token, p.relay); await p.started.promise; h.port.releaseRecordPublication(token);
  expect((await operation.result).kind).toBe('unavailable'); let settled = false;
  void operation.settled.then(() => { settled = true; }); await new Promise<void>(yes => setImmediate(yes)); expect(settled).toBe(false);
  let getters = 0;
  expect(await h.port.prepareRecordPublication(new Proxy({} as InspectRecordPublicationOptions, { ownKeys() { getters++; return []; } }))).toEqual({ kind: 'refused', reason: 'busy' }); expect(getters).toBe(0);
  p.logical.resolve({ kind: 'accepted' }); p.physical.resolve(); await operation.settled;
  expect(await h.store.readAll()).toEqual(before); const next = await ready(h); h.port.releaseRecordPublication(next);
});

test('falsy physical retirement failure remains observable and holds the owner reservation', async () => {
  const h = await fixture(), token = await ready(h), p = provider(), before = await h.store.readAll();
  const operation = h.port.beginRecordPublication(token, p.relay); await p.started.promise;
  p.logical.resolve({ kind: 'accepted' }); p.physical.reject(false);
  expect(await operation.result).toEqual({ kind: 'unavailable', reason: 'retirement-failed' }); await expect(operation.settled).rejects.toBe(false);
  expect(await h.port.prepareRecordPublication(h.options)).toEqual({ kind: 'refused', reason: 'busy' }); expect(await h.store.readAll()).toEqual(before);
});

for (const role of ['guardian-identity', 'device'] as const) test(`device connection reset is scoped correctly for ${role}`, async () => {
  const h = await fixture(role), token = await ready(h), before = await h.store.outbox(), p = provider();
  await h.port.reset({ kind: 'connected', endpoint: h.endpoint, connectionId: 'actual-device-incarnation-1' });
  expect(await h.store.outbox()).toEqual(before);
  const operation = h.port.beginRecordPublication(token, p.relay);
  if (role === 'guardian-identity') { await p.started.promise; p.logical.resolve({ kind: 'accepted' }); p.physical.resolve(); expect(await operation.result).toMatchObject({ kind: 'completed', receipt: 'applied' }); }
  else { expect((await operation.result).kind).toBe('unavailable'); expect(p.calls()).toBe(0); }
  await operation.settled;
});

test('the app coming to the foreground brings a backed-off wrap row due again, as it does a fact row (spec 05 §5; R3-02)', async () => {
  const h = await fixture(), token = await ready(h), p = provider();
  const operation = h.port.beginRecordPublication(token, p.relay); await p.started.promise;
  p.logical.resolve({ kind: 'error', code: 'connection' }); p.physical.resolve(); await operation.result; await operation.settled;
  expect(await h.port.prepareRecordPublication(h.options)).toEqual({ kind: 'refused', reason: 'retry-not-due' });
  await h.port.reset({ kind: 'foreground', generation: 1 });
  const again = await h.port.prepareRecordPublication(h.options);
  expect(again.kind).toBe('ready'); if (again.kind === 'ready') h.port.releaseRecordPublication(again.token);
});

test('the foreground reset leaves a wrap row with no receipt as it is (device-setup rows must stay receipt-free while pending)', async () => {
  const h = await fixture(), before = await h.store.outbox();
  await h.port.reset({ kind: 'foreground', generation: 1 });
  expect(await h.store.outbox()).toEqual(before);
});

test('identity authentication-required remains unavailable without receipt or fallback', async () => {
  const h = await fixture(), token = await ready(h), p = provider(), before = await h.store.outbox();
  const operation = h.port.beginRecordPublication(token, p.relay); await p.started.promise;
  p.logical.resolve({ kind: 'unavailable', reason: 'authentication-required' }); p.physical.resolve();
  expect(await operation.result).toEqual({ kind: 'completed', outcome: { kind: 'unavailable', reason: 'authentication-required' }, receipt: 'ignored' }); await operation.settled;
  expect(await h.store.outbox()).toEqual(before); expect(p.calls()).toBe(1);
});

test('a dispatched receipt transaction retains its native writer through cancellation', async () => {
  const h = await fixture(), token = await ready(h), p = provider(), started = deferred<void>(), gate = deferred<void>(), commit = h.store.commit;
  h.store.commit = async write => { if (write.outbox?.put?.some(row => row.ref === h.row.id && row.relays[h.endpoint]?.state === 'ok')) { started.resolve(); await gate.promise; } await commit.call(h.store, write); };
  const operation = h.port.beginRecordPublication(token, p.relay); await p.started.promise; p.logical.resolve({ kind: 'accepted' }); p.physical.resolve(); await started.promise;
  h.port.releaseRecordPublication(token); let nextEntered = false, settled = false;
  const next = h.locks.withLock('fathom-write-' + dbName(h.device.pubkey), async () => { nextEntered = true; });
  void operation.settled.then(() => { settled = true; }); expect((await operation.result).kind).toBe('unavailable');
  await new Promise<void>(yes => setImmediate(yes)); expect({ nextEntered, settled }).toEqual({ nextEntered: false, settled: false });
  gate.resolve(); await operation.settled; await next; expect(nextEntered).toBe(true);
});

test('a freed wrap slot changes the queue revision and notifies, so a fact deferred behind it is planned again (no receipt needed)', async () => {
  const h = await fixture('device'), before = (await h.port.read()).revision, token = await ready(h);
  let notified = 0; const off = h.port.subscribe(() => { notified++; });
  const operation = h.port.beginRecordPublication(token, { send: () => ({ result: Promise.resolve({ kind: 'unavailable' as const, reason: 'offline' as const }), settled: Promise.resolve() }), publishIdentity: () => { throw Error('wrong role'); } });
  expect(await operation.result).toMatchObject({ kind: 'completed', receipt: 'ignored' }); await operation.settled; off();
  expect(notified).toBeGreaterThan(0);
  expect((await h.port.read()).revision).not.toBe(before);
});
