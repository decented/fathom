import { afterEach, expect, test } from 'vitest';
import { prepareWrapOriginFixture } from '../../../../test/fixtures/wrap-origin';
import type { SessionOutbox } from './outbox-session';
import { epochIndexName, epochKeyName, rootKeyName } from '../keys/keyring';
import { epochId, rootFingerprint, tierKey } from '../keys/vault';
import { utf8 } from '../bytes';
import { dbName, outboxKeyOf } from '../store/store';
import { createMetaVault, metaKeyName } from '../keys/meta-seal';
import { OpeningScope } from '../opening';
import { createEpochRetryEvidence } from './epoch-fanout-evidence';
import type { RecordPublicationRelay, RecordPublicationToken, RecordRelayOutcome } from './record-publication-capability-types';

const fixtures: Awaited<ReturnType<typeof prepareWrapOriginFixture>>[] = [];
afterEach(async () => { for (const h of fixtures.splice(0)) await h.close(); });
async function fixture(count = 1) {
  const h = await prepareWrapOriginFixture({ count }); fixtures.push(h);
  const port = h.core.outbox() as SessionOutbox;
  const endpoint = (await port.read()).configuration.relays[0]!.id;
  const proof = (await h.opened('epoch-fanout:p1:'))[0]!.value;
  const tuple = proof.tuple as { inventoryDigest: string; chunkIndex: number; epochs: string[]; sourceBinding: string; recipientBinding: string; recipientDevice: string; vaultId: string; tierId: string };
  return { h, port, tuple, options: { expectedRecord: h.head, wrapId: h.epochRow.id, endpoint } };
}

test('actual Core exposes an independently proved private epoch publication lane', async () => {
  const { h, port, tuple, options } = await fixture(), before = await h.store.readAll();
  h.rng.bytes = () => { throw Error('Publication proof must not draw entropy or reseal'); };
  expect(typeof (port as unknown as Record<string, unknown>).inspectEpochPublication).toBe('function');
  const result = await port.inspectEpochPublication(options);
  expect(result).toMatchObject({ kind: 'current-epoch-evidence', dispatch: 'blocked', purpose: 'owner-family-epochs', recordId: h.head,
    wrapId: h.epochRow.id, wire: h.epochRow.wire, endpoint: options.endpoint, transportRole: 'device', recipient: tuple.recipientDevice,
    senderBinding: tuple.sourceBinding, recipientBinding: tuple.recipientBinding, inventoryDigest: tuple.inventoryDigest,
    chunkIndex: tuple.chunkIndex, epochs: tuple.epochs, vaultId: tuple.vaultId, tierId: tuple.tierId });
  expect(await h.store.readAll()).toEqual(before);
  expect((await port.read()).rows.find(row => row.row.ref === h.epochRow.id)!.source).toEqual({ kind: 'blocked', reason: 'unknown-wrap-provenance' });
});

for (const target of ['head', 'wrap', 'sender', 'recipient', 'configuration'] as const) for (const type of ['event', 'blob'] as const) {
  test(`fresh epoch ${type} barrier overlays cached ${target}`, async () => {
    const { h, port, tuple, options } = await fixture(), snapshot = h.core.snapshot();
    const ids = { head: h.head, wrap: h.epochRow.id, sender: tuple.sourceBinding, recipient: tuple.recipientBinding,
      configuration: [...snapshot!.ledger.facts.values()].find(fact => fact.content.type === 'vault.config')!.id };
    await h.store.commit({ deleted: { put: [{ id: ids[target], type, author: null, c: null, at: 1800000000 }] } });
    expect((await port.inspectEpochPublication(options)).kind).toBe(type === 'event' ? 'refused' : 'current-epoch-evidence');
    expect(h.core.snapshot()).toBe(snapshot);
  });
}

for (const change of ['root-missing', 'root-conflict', 'outside-chunk-conflict'] as const) {
  test(`fresh complete epoch inventory refuses ${change} despite live cached keys`, async () => {
    const { h, port, options } = await fixture(change === 'outside-chunk-conflict' ? 65 : 1), v = h.s.fx.vaults.mum, snapshot = h.core.snapshot();
    if (change === 'root-missing') await h.keys.delete(rootKeyName(v.vaultId, rootFingerprint(v.root)));
    if (change === 'root-conflict') await h.keys.put(rootKeyName(v.vaultId, rootFingerprint(v.root)), new Uint8Array(32).fill(7));
    if (change === 'outside-chunk-conflict') await h.keys.put(epochKeyName(v.tiers.family!, epochId(65, v.root)), new Uint8Array(32).fill(9));
    expect((await port.inspectEpochPublication(options)).kind).toBe('refused');
    expect(h.core.snapshot()).toBe(snapshot);
  });
}

// Spec 04 §5 "A key that isn't here".
test('an earlier epoch whose key isn\'t here doesn\'t hold up the publication of the current one', async () => {
  const { h, port, options } = await fixture(), v = h.s.fx.vaults.mum, snapshot = h.core.snapshot(), earlier = epochId(2, 'ee'.repeat(32));
  await h.keys.put(epochIndexName(v.tiers.family!), utf8(JSON.stringify([earlier]))); expect(await h.keys.get(epochKeyName(v.tiers.family!, earlier)) ?? null).toBeNull();
  expect((await port.inspectEpochPublication(options)).kind).toBe('current-epoch-evidence');
  expect(h.core.snapshot()).toBe(snapshot);
});

test('the current epoch isn\'t published where its own key isn\'t here, neither stored nor to be made from the root, though an earlier one\'s is', async () => {
  const { h, port, options } = await fixture(), v = h.s.fx.vaults.mum, snapshot = h.core.snapshot(), now = epochId(1, v.root), other = 'ee'.repeat(32), earlier = epochId(1, other);
  await h.keys.delete(rootKeyName(v.vaultId, rootFingerprint(v.root))); await h.keys.delete(epochKeyName(v.tiers.family!, now));
  await h.keys.put(epochKeyName(v.tiers.family!, earlier), tierKey(other, earlier, v.tiers.family!)); await h.keys.put(epochIndexName(v.tiers.family!), utf8(JSON.stringify([earlier, now])));
  expect((await port.inspectEpochPublication(options)).kind).toBe('refused');
  expect(h.core.snapshot()).toBe(snapshot);
});

for (const marker of ['sender-missing', 'recipient-missing', 'queue-missing', 'authored', 'origin-missing'] as const) {
  test(`physical epoch ${marker} refuses over cached acceptance`, async () => {
    const { h, port, tuple, options } = await fixture();
    if (marker.endsWith('-missing') && (marker === 'sender-missing' || marker === 'recipient-missing')) {
      const id = marker === 'sender-missing' ? tuple.sourceBinding : tuple.recipientBinding;
      await h.store.commit({ events: { del: [id] }, parked: { del: [id] } });
    } else if (marker === 'queue-missing') await h.store.commit({ outbox: { del: [outboxKeyOf({ type: 'event', ref: h.epochRow.id })] } });
    else if (marker === 'authored') await h.store.commit({ events: { put: [{ ...h.epochRow, authored: true }] } });
    else if (marker === 'origin-missing') await h.store.commit({ meta: { [(await h.opened('epoch-fanout:p1:'))[0]!.name]: null } });
    expect((await port.inspectEpochPublication(options)).kind).toBe('refused');
  });
}

test('a changed full inventory cannot reuse the original sealed digest or chunk', async () => {
  const { h, port, options } = await fixture(), v = h.s.fx.vaults.mum;
  await h.keys.put(epochIndexName(v.tiers.family!), utf8(JSON.stringify([epochId(1, v.root), epochId(2, v.root)])));
  expect((await port.inspectEpochPublication(options)).kind).toBe('refused');
});

test('record origin cannot select the epoch purpose or identity transport', async () => {
  const { h, port, options } = await fixture();
  expect(await port.inspectEpochPublication({ ...options, wrapId: h.recordRows[0]!.id })).toEqual({ kind: 'refused', reason: 'unsupported-purpose' });
});

for (const mutation of ['key', 'row', 'barrier'] as const) test(`fresh epoch final proof catches ${mutation} changed during sealed reads`, async () => {
  const { h, port, options } = await fixture(), original = h.store.meta; let changed = false;
  h.store.meta = async name => {
    const value = await original.call(h.store, name);
    if (!changed) {
      changed = true;
      if (mutation === 'key') {
        const v = h.s.fx.vaults.mum; await h.keys.put(rootKeyName(v.vaultId, rootFingerprint(v.root)), new Uint8Array(32).fill(3));
      } else if (mutation === 'row') await h.store.commit({ events: { put: [{ ...h.epochRow, imported: true }] } });
      else await h.store.commit({ deleted: { put: [{ type: 'event', id: h.head, author: null, c: null, at: 1800000000 }] } });
    }
    return value;
  };
  expect((await port.inspectEpochPublication(options)).kind).toBe('refused');
});

test('epoch proof cancellation keeps the actual writer until protected reads retire', async () => {
  const { h, port, options } = await fixture(), abort = new AbortController(), original = h.keys.get;
  let release!: () => void, started!: () => void, done = false, nextEntered = false, reflected = false;
  const gate = new Promise<void>(yes => { release = yes; }), begin = new Promise<void>(yes => { started = yes; });
  h.keys.get = async name => { started(); await gate; return original.call(h.keys, name); };
  const pending = port.inspectEpochPublication({ ...options, signal: abort.signal }).then(value => { done = true; return value; });
  await begin; abort.abort();
  const next = h.locks.withLock('fathom-write-' + dbName(h.device.pubkey), async () => { nextEntered = true; });
  expect(await port.inspectEpochPublication({ ...options, get expectedRecord() { reflected = true; return h.head; } })).toEqual({ kind: 'refused', reason: 'busy' });
  await new Promise<void>(yes => setImmediate(yes));
  expect({ done, nextEntered, reflected }).toEqual({ done: false, nextEntered: false, reflected: false });
  release(); expect(await pending).toEqual({ kind: 'refused', reason: 'aborted' }); await next; h.keys.get = original;
  expect((await port.inspectEpochPublication(options)).kind).toBe('current-epoch-evidence');
});

async function ready(port: SessionOutbox, options: Parameters<SessionOutbox['prepareEpochPublication']>[0]) {
  const prepared = await port.prepareEpochPublication(options); expect(prepared.kind).toBe('ready');
  if (prepared.kind !== 'ready') throw Error('Expected actual epoch capability'); return prepared.token;
}
function provider() {
  let started!: () => void, finish!: () => void, reply!: (value: RecordRelayOutcome) => void, fail!: (reason: unknown) => void, calls = 0;
  const began = new Promise<void>(yes => { started = yes; }), settled = new Promise<void>((yes, no) => { finish = yes; fail = no; }), result = new Promise<RecordRelayOutcome>(yes => { reply = yes; });
  const relay: RecordPublicationRelay = { send() { calls++; started(); return { result, settled }; }, get publishIdentity(): RecordPublicationRelay['publishIdentity'] { throw Error('Epochs never select identity publication'); } };
  return { began, finish, reply, fail, relay, calls: () => calls };
}

test('epoch capability consumes before getters and sends exact bytes after actual writer retirement', async () => {
  const { h, port, options } = await fixture(), token = await ready(port, options); let calls = 0, replay: unknown;
  const relay: RecordPublicationRelay = {
    get send(): RecordPublicationRelay['send'] {
      replay = port.beginEpochPublication(token, relay).result;
      return input => {
        calls++; expect(input).toEqual({ endpoint: options.endpoint, eventId: h.epochRow.id, eventWire: h.epochRow.wire });
        const result = h.locks.withLock('fathom-write-' + dbName(h.device.pubkey), async () => ({ kind: 'accepted' as const }));
        return { result, settled: result.then(() => {}) };
      };
    },
    get publishIdentity(): RecordPublicationRelay['publishIdentity'] { throw Error('Wrong epoch role'); },
  };
  const operation = port.beginEpochPublication(token, relay);
  expect(await operation.result).toEqual({ kind: 'completed', outcome: { kind: 'accepted' }, receipt: 'applied' }); await operation.settled;
  expect(await replay).toEqual({ kind: 'unavailable', reason: 'invalid-token' }); expect(calls).toBe(1);
});

test('record and epoch preparations share one reservation and tokens keep their fixed purpose', async () => {
  const { h, port, options } = await fixture(), token = await ready(port, options); let getters = 0;
  expect(await port.prepareRecordPublication({ ...options, get wrapId() { getters++; return h.recordRows[0]!.id; } })).toEqual({ kind: 'refused', reason: 'busy' });
  const relay = new Proxy({} as RecordPublicationRelay, { get() { getters++; throw Error('Wrong-purpose token'); } });
  const wrong = port.beginRecordPublication(token, relay); expect(await wrong.result).toEqual({ kind: 'unavailable', reason: 'invalid-token' }); await wrong.settled;
  expect(getters).toBe(0); port.releaseEpochPublication(token);
  const record = await port.prepareRecordPublication({ ...options, wrapId: h.recordRows[0]!.id }); expect(record.kind).toBe('ready');
  expect(await port.prepareEpochPublication(options)).toEqual({ kind: 'refused', reason: 'busy' });
  if (record.kind === 'ready') port.releaseRecordPublication(record.token);
});

test('epoch evidence, serialized shapes and another Core never redeem the actual token', async () => {
  const first = await fixture(), second = await fixture(), token = await ready(first.port, first.options); let getters = 0;
  const relay = new Proxy({} as RecordPublicationRelay, { get() { getters++; throw Error('Forged token'); } });
  for (const forged of [{}, { ...token }, await first.port.inspectEpochPublication(first.options)]) {
    const op = first.port.beginEpochPublication(forged as RecordPublicationToken, relay); expect(await op.result).toEqual({ kind: 'unavailable', reason: 'invalid-token' }); await op.settled;
  }
  const foreign = second.port.beginEpochPublication(token, relay); expect(await foreign.result).toEqual({ kind: 'unavailable', reason: 'invalid-token' }); await foreign.settled;
  expect(getters).toBe(0); first.port.releaseEpochPublication(token);
});

test('epoch capability freshly refuses a conflicting key outside its original chunk before transport', async () => {
  const { h, port, options } = await fixture(65), token = await ready(port, options), p = provider(), v = h.s.fx.vaults.mum;
  await h.keys.put(epochKeyName(v.tiers.family!, epochId(65, v.root)), new Uint8Array(32).fill(8));
  p.reply({ kind: 'accepted' }); p.finish();
  const operation = port.beginEpochPublication(token, p.relay); expect((await operation.result).kind).toBe('unavailable'); await operation.settled; expect(p.calls()).toBe(0);
});

for (const actor of ['sender', 'recipient'] as const) test(`epoch publication recomputes current ${actor} binding authority`, async () => {
  const { h, port, options } = await fixture();
  await h.core.receive([h.s.removeByIdentity('mumPhone', actor === 'sender' ? 'mumPhone' : 'dadPhone', actor === 'sender' ? 'mum' : 'dad', '0')]);
  expect((await port.inspectEpochPublication(options)).kind).toBe('refused');
});

test('an accepted ancestor epoch cannot become current-head publication authority', async () => {
  const { h, port, options } = await fixture();
  const next = h.s.fx.signAs('mum', { kind: 4464, created_at: 1800000000, tags: [], content: JSON.stringify({ ...JSON.parse(h.s.fx.recordEvent.content), version: 3 }) });
  await h.core.setFamily({ anchor: h.s.fx.people.mum.pubkey, familyId: h.s.fx.familyId, records: [...h.s.fx.recordEvents, next] });
  expect((await port.inspectEpochPublication({ ...options, expectedRecord: next.id })).kind).toBe('refused');
});

/** Accept a later record version (the head moves on, as a signed edit does) and return the new head's id. */
async function advance(h: Awaited<ReturnType<typeof fixture>>['h']) {
  const next = h.s.fx.signAs('mum', { kind: 4464, created_at: 1800000000, tags: [], content: JSON.stringify({ ...JSON.parse(h.s.fx.recordEvent.content), version: 3 }) });
  await h.core.setFamily({ anchor: h.s.fx.people.mum.pubkey, familyId: h.s.fx.familyId, records: [...h.s.fx.recordEvents, next] });
  expect(h.core.snapshot()!.ledger.record.eventId).toBe(next.id); return next.id;
}
/** Re-seal the staged wrap's authenticated origin (intent and proof, as the staging writes them) under a changed tuple, so the origin read succeeds and
 * only the tuple differs. Returns the evidence so a caller can also try a tuple that the evidence itself refuses. */
async function reseal(h: Awaited<ReturnType<typeof fixture>>['h'], change: Record<string, unknown>) {
  const vault = createMetaVault(await h.keys.get(metaKeyName), h.rng), scope = new OpeningScope();
  try {
    const evidence = createEpochRetryEvidence({ device: h.device, vault, scope, check() {} }), old = (await h.opened('epoch-fanout:p1:'))[0]!.value.tuple as Parameters<typeof evidence.sealCreated>[0];
    const sealed = evidence.sealCreated({ ...old, ...change } as typeof old, h.epochRow.wire);
    await h.store.commit({ meta: sealed.meta });
    return sealed;
  } finally { scope.cancel(); vault.wipe(); }
}

test('this device\'s epoch wrap of an older record head is refused as superseded, never ready, and its rows are left as they were', async () => {
  const { h, port, options } = await fixture(), headN = h.head;
  expect((await port.inspectEpochPublication(options)).kind).toBe('current-epoch-evidence');
  const next = await advance(h), before = await h.store.readAll();
  expect(next).not.toBe(headN);
  expect(await port.inspectEpochPublication({ ...options, expectedRecord: next })).toEqual({ kind: 'refused', reason: 'superseded' });
  expect(await port.prepareEpochPublication({ ...options, expectedRecord: next })).toEqual({ kind: 'refused', reason: 'superseded' });
  expect(await h.store.readAll()).toEqual(before);
  // The head the wrap was staged under is no longer current: the old expected record is stale, not superseded, and still never ready.
  expect((await port.inspectEpochPublication(options)).kind).toBe('refused');
});

for (const field of ['familyId', 'sourcePerson'] as const) test(`an older-head epoch wrap whose authenticated origin names another ${field} stays invalid-local-state`, async () => {
  const { h, port, options } = await fixture(), next = await advance(h);
  // Control: the same re-sealing with no change still reaches `superseded`, so the re-sealed origin reads and only the changed field can differ.
  await reseal(h, {});
  expect(await port.inspectEpochPublication({ ...options, expectedRecord: next })).toEqual({ kind: 'refused', reason: 'superseded' });
  await reseal(h, { [field]: field === 'familyId' ? 'ab'.repeat(16) : 'cd'.repeat(32) });
  expect(await port.inspectEpochPublication({ ...options, expectedRecord: next })).toEqual({ kind: 'refused', reason: 'invalid-local-state' });
});

test('another source device cannot be sealed under this device\'s epoch origin, so the lane never reads one as superseded', async () => {
  const { h } = await fixture(), vault = createMetaVault(await h.keys.get(metaKeyName), h.rng), scope = new OpeningScope();
  try {
    const evidence = createEpochRetryEvidence({ device: h.device, vault, scope, check() {} }), old = (await h.opened('epoch-fanout:p1:'))[0]!.value.tuple as Parameters<typeof evidence.sealCreated>[0];
    expect(() => evidence.sealCreated({ ...old, sourceDevice: h.s.fx.devices.dadPhone.pubkey }, h.epochRow.wire)).toThrow();
  } finally { scope.cancel(); vault.wipe(); }
});

test('a falsy protected provider failure cannot be replaced by cached epoch acceptance', async () => {
  const { h, port, options } = await fixture(); h.keys.get = async () => { throw false; };
  expect(await port.inspectEpochPublication(options)).toEqual({ kind: 'refused', reason: 'storage-error' });
});

for (const mutation of ['root', 'inventory', 'source-event', 'wrap-marker'] as const) test(`epoch ACK requires fresh ${mutation} proof`, async () => {
  const { h, port, options } = await fixture(), token = await ready(port, options), p = provider(), v = h.s.fx.vaults.mum;
  const operation = port.beginEpochPublication(token, p.relay); await p.began;
  if (mutation === 'root') await h.keys.delete(rootKeyName(v.vaultId, rootFingerprint(v.root)));
  else if (mutation === 'inventory') await h.keys.put(epochIndexName(v.tiers.family!), utf8(JSON.stringify([epochId(1, v.root), epochId(2, v.root)])));
  else if (mutation === 'wrap-marker') await h.store.commit({ events: { put: [{ ...h.epochRow, authored: true }] } });
  else {
    const config = [...h.core.snapshot()!.ledger.facts.values()].find(fact => fact.content.type === 'vault.config')!;
    await h.store.commit({ deleted: { put: [{ type: 'event', id: config.id, author: null, c: null, at: 1800000000 }] } });
  }
  p.reply({ kind: 'accepted' }); p.finish(); expect(await operation.result).toMatchObject({ kind: 'completed', receipt: 'ignored' }); await operation.settled;
  expect((await h.store.outbox()).find(row => row.ref === h.epochRow.id)!.relays[options.endpoint]).toBeUndefined();
});

test('epoch receipt checks complete trial source barriers introduced after its fresh proof', async () => {
  const { h, port, options } = await fixture(), token = await ready(port, options), p = provider(), read = h.store.outbox;
  const config = [...h.core.snapshot()!.ledger.facts.values()].find(fact => fact.content.type === 'vault.config')!; let changed = false;
  h.store.outbox = async () => {
    const rows = await read.call(h.store);
    if (!changed) { changed = true; await h.store.commit({ deleted: { put: [{ type: 'event', id: config.id, author: null, c: null, at: 1800000000 }] } }); }
    return rows;
  };
  const operation = port.beginEpochPublication(token, p.relay); await p.began; p.reply({ kind: 'accepted' }); p.finish();
  expect(await operation.result).toMatchObject({ kind: 'completed', receipt: 'ignored' }); await operation.settled;
});

test('cancelled epoch transport retains the shared reservation until its actual terminal', async () => {
  const { h, port, options } = await fixture(), token = await ready(port, options), p = provider(), before = await h.store.readAll();
  const operation = port.beginEpochPublication(token, p.relay); await p.began; port.releaseEpochPublication(token);
  expect((await operation.result).kind).toBe('unavailable'); let settled = false; void operation.settled.then(() => { settled = true; });
  expect(await port.prepareRecordPublication({ ...options, wrapId: h.recordRows[0]!.id })).toEqual({ kind: 'refused', reason: 'busy' });
  await new Promise<void>(yes => setImmediate(yes)); expect(settled).toBe(false);
  p.reply({ kind: 'accepted' }); p.finish(); await operation.settled; expect(await h.store.readAll()).toEqual(before);
  const fresh = await ready(port, options); port.releaseEpochPublication(fresh);
});

test('falsy epoch transport retirement failure remains exact and holds the shared slot', async () => {
  const { port, options } = await fixture(), token = await ready(port, options), p = provider();
  const operation = port.beginEpochPublication(token, p.relay); await p.began; p.reply({ kind: 'accepted' }); p.fail(false);
  expect(await operation.result).toEqual({ kind: 'unavailable', reason: 'retirement-failed' }); await expect(operation.settled).rejects.toBe(false);
  expect(await port.prepareEpochPublication(options)).toEqual({ kind: 'refused', reason: 'busy' });
});
