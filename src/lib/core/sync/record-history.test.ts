import { afterEach, expect, test, vi } from 'vitest';
import { farewellHistoryFixture } from '../../../../test/fixtures/farewell-history';
import { openDeviceRecordEnvelope } from './device-record-envelope';
import { OpeningScope } from '../opening';
import { outboxKeyOf } from '../store/store';
import { historyMarkerName, historyNamingKey } from './record-history-evidence';

const fixtures: Awaited<ReturnType<typeof farewellHistoryFixture>>[] = [];
afterEach(async () => { for (const h of fixtures.splice(0)) await h.close(); });
async function fixture(mode: 1 | 2 = 1, restorationTarget?: 'mumPhone' | 'dadPhone') { const h = await farewellHistoryFixture(mode, restorationTarget); fixtures.push(h); return h; }
async function stage(h: Awaited<ReturnType<typeof fixture>>) {
  for (let round = 0; round < 20; round++) {
    const result = await h.core.ensureRecordHistory({ expectedRecord: h.farewell.id, maxWraps: 2 });
    expect(result.kind).not.toBe('refused');
    if (result.kind !== 'refused' && result.remaining === 0) return;
  }
  throw Error('bounded history did not finish');
}
async function selection(h: Awaited<ReturnType<typeof fixture>>, role: 'device' | 'guardian-identity' = 'device') {
  await stage(h);
  const selected = (await h.opened()).find(value => value.proof.role === role && (role !== 'device' || value.proof.recipient === h.s.fx.devices.dadPhone.pubkey))!;
  return { ...selected, options: { expectedRecord: h.farewell.id, wrapId: selected.proof.wrapId, endpoint: 'wss://relay.example' } };
}

test('bounded progressive staging stores only accepted signed predecessor settings, to current recipients, idempotently', async () => {
  const h = await fixture();
  const first = await h.core.ensureRecordHistory({ expectedRecord: h.farewell.id, maxWraps: 1 });
  expect(first).toMatchObject({ kind: 'committed', created: 1, remaining: expect.any(Number), dispatch: 'blocked' });
  await stage(h);
  const before = await h.store.readAll();
  expect(await h.core.ensureRecordHistory({ expectedRecord: h.farewell.id })).toMatchObject({ kind: 'unchanged', created: 0, remaining: 0 });
  expect(await h.store.readAll()).toEqual(before);
  const proofs = await h.opened();
  expect(proofs.length).toBeGreaterThan(1);
  for (const { name, proof } of proofs) {
    expect(h.metadata.get(name)).toMatch(/^m1:/);
    expect(h.records.slice(0, -1).some(event => event.id === proof.sourceId)).toBe(true);
    expect(proof.recordId).toBe(h.farewell.id);
    expect(proof.recipient).not.toBe(h.device.pubkey);
    if (proof.role !== 'device' || proof.recipient !== h.s.fx.devices.dadPhone.pubkey) continue;
    const row = before.events.find(value => value.id === proof.wrapId)!;
    const scope = new OpeningScope();
    try {
      const opened = openDeviceRecordEnvelope(row.wire, h.s.fx.devices.dadPhone, scope);
      expect(opened.record.id).toBe(proof.sourceId);
      expect(opened.record.kind).toBe(4464);
      expect(opened.record).toEqual(h.records.find(event => event.id === proof.sourceId));
    } finally { scope.cancel(); }
  }
  expect(before.events.filter(row => row.kind === 1059)).toHaveLength(proofs.length);
  const read = await h.core.outbox().read();
  for (const { proof } of proofs) expect(read.rows.find(value => value.row.ref === proof.wrapId)?.extra?.map(target => target.id)).toEqual(['wss://relay.example']);
});

for (const role of ['device', 'guardian-identity'] as const) test(`fresh ${role} proof uses only its derived transport role and old relay`, async () => {
  const h = await fixture(), { options } = await selection(h, role), port = h.core.wrapPublication(), calls: string[] = [];
  const ready = await port.prepareHistoryPublication(options); expect(ready.kind).toBe('ready');
  if (ready.kind !== 'ready') return;
  const send = (which: string) => () => { calls.push(which); return { result: Promise.resolve({ kind: 'accepted' as const }), settled: Promise.resolve() }; };
  const operation = port.beginHistoryPublication(ready.token, { send: send('device'), publishIdentity: send('identity') });
  expect(await operation.result).toMatchObject({ kind: 'completed', outcome: { kind: 'accepted' }, receipt: 'applied' });
  await operation.settled;
  expect(calls).toEqual([role === 'device' ? 'device' : 'identity']);
  expect(await port.prepareHistoryPublication(options)).toEqual({ kind: 'refused', reason: 'already-accepted' });
  expect((await port.prepareHistoryPublication({ ...options, endpoint: 'wss://other.example' })).kind).toBe('refused');
});

for (const target of ['head', 'ancestor', 'wrap', 'sender', 'recipient'] as const) for (const type of ['event', 'blob'] as const) {
  test(`fresh ${type} erasure of ${target} overlays cached acceptance`, async () => {
    const h = await fixture(), { options, proof } = await selection(h);
    const ids = { head: h.farewell.id, ancestor: proof.sourceId, wrap: proof.wrapId, sender: proof.senderBinding, recipient: proof.recipientBinding! };
    const snapshot = h.core.snapshot();
    await h.store.commit({ deleted: { put: [{ type, id: ids[target], author: null, c: null, at: 1800000000 }] } });
    const actual = await h.core.wrapPublication().prepareHistoryPublication(options);
    expect(actual.kind).toBe(type === 'event' ? 'refused' : 'ready');
    if (actual.kind === 'ready') h.core.wrapPublication().releaseHistoryPublication(actual.token);
    expect(h.core.snapshot()).toBe(snapshot);
  });
}

test('lease expiry blocks staging and dispatch and revokes a prepared token before any send', async () => {
  const h = await fixture(), { options } = await selection(h), port = h.core.wrapPublication();
  const ready = await port.prepareHistoryPublication(options); expect(ready.kind).toBe('ready');
  h.expire();
  expect((await h.core.ensureRecordHistory({ expectedRecord: h.farewell.id })).kind).toBe('refused');
  let sends = 0;
  const send = () => { sends++; return { result: Promise.resolve({ kind: 'accepted' as const }), settled: Promise.resolve() }; };
  if (ready.kind === 'ready') {
    const op = port.beginHistoryPublication(ready.token, { send, publishIdentity: send });
    expect((await op.result).kind).toBe('unavailable'); await op.settled;
  }
  expect(sends).toBe(0);
  expect((await port.prepareHistoryPublication(options)).kind).toBe('refused');
});

test('an explicit retirement call after a later mode-1 head clears its creation pair and queue but keeps ciphertext', async () => {
  const h = await fixture(), { options, proof } = await selection(h);
  const next = h.s.fx.signAs('mum', { kind: 4464, created_at: 1800000001, tags: [], content: JSON.stringify({ ...JSON.parse(h.farewell.content), version: h.records.length + 1 }) });
  await h.core.setFamily({ anchor: h.s.fx.people.mum.pubkey, familyId: h.s.fx.familyId, records: [...h.records, next] });
  expect((await h.core.ensureRecordHistory({ expectedRecord: next.id })).kind).toBe('refused');
  expect((await h.core.wrapPublication().prepareHistoryPublication({ ...options, expectedRecord: next.id })).kind).toBe('refused');
  expect(await h.core.wrapPublication().retireSuperseded({ expectedRecord: next.id })).toMatchObject({ kind: 'retired', count: expect.any(Number) });
  expect((await h.store.outbox()).some(row => row.id === outboxKeyOf({ type: 'event', ref: proof.wrapId }))).toBe(false);
  expect((await h.store.events()).some(row => row.id === proof.wrapId)).toBe(true);
});

for (const actor of ['sender', 'recipient'] as const) test(`accepted ${actor} removal revokes a prepared history token`, async () => {
  const h = await fixture(), { options } = await selection(h), port = h.core.wrapPublication();
  const ready = await port.prepareHistoryPublication(options); expect(ready.kind).toBe('ready');
  const target = actor === 'sender' ? 'mumPhone' : 'dadPhone';
  await h.core.receive([h.s.removeByIdentity('mumPhone', target, actor === 'sender' ? 'mum' : 'dad', '0')]);
  expect(h.core.snapshot()!.ledger.devices.get(h.s.fx.devices[target].pubkey)!.cut).toBe('0');
  let sends = 0;
  const send = () => { sends++; return { result: Promise.resolve({ kind: 'accepted' as const }), settled: Promise.resolve() }; };
  if (ready.kind === 'ready') { const op = port.beginHistoryPublication(ready.token, { send, publishIdentity: send }); await op.result; await op.settled; }
  expect(sends).toBe(0);
  expect(await port.prepareHistoryPublication(options)).toEqual({ kind: 'refused', reason: actor === 'sender' ? 'sender-not-bound' : 'superseded' });
});

for (const type of ['event', 'blob'] as const) test(`a ${type} barrier arriving during physical publication is rechecked before receipt commit`, async () => {
  const h = await fixture(), { options, proof } = await selection(h), port = h.core.wrapPublication();
  const ready = await port.prepareHistoryPublication(options); expect(ready.kind).toBe('ready');
  if (ready.kind !== 'ready') return;
  let enter!: () => void, finish!: (outcome: { kind: 'accepted' }) => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const result = new Promise<{ kind: 'accepted' }>(resolve => { finish = resolve; });
  const send = () => { enter(); return { result, settled: result.then(() => {}) }; };
  const op = port.beginHistoryPublication(ready.token, { send, publishIdentity: send }); await entered;
  await h.store.commit({ deleted: { put: [{ type, id: proof.sourceId, author: null, c: null, at: 1800000000 }] } });
  finish({ kind: 'accepted' });
  expect(await op.result).toMatchObject({ kind: 'completed', receipt: type === 'event' ? 'ignored' : 'applied' });
  await op.settled;
});

for (const actor of ['sender', 'recipient'] as const) test(`receipt wrapper rechecks the physical ${actor} binding after publication`, async () => {
  const h = await fixture(), { options, proof } = await selection(h), port = h.core.wrapPublication();
  const ready = await port.prepareHistoryPublication(options); expect(ready.kind).toBe('ready');
  if (ready.kind !== 'ready') throw Error('Expected a current history capability');
  let enter!: () => void, finish!: (outcome: { kind: 'accepted' }) => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const result = new Promise<{ kind: 'accepted' }>(resolve => { finish = resolve; });
  const send = () => { enter(); return { result, settled: result.then(() => {}) }; };
  const snapshot = h.core.snapshot();
  const op = port.beginHistoryPublication(ready.token, { send, publishIdentity: send }); await entered;
  const binding = actor === 'sender' ? proof.senderBinding : proof.recipientBinding!;
  await h.store.commit({ events: { del: [binding] }, parked: { del: [binding] } });
  expect(h.core.snapshot()).toBe(snapshot);
  finish({ kind: 'accepted' });
  expect(await op.result).toMatchObject({ kind: 'completed', outcome: { kind: 'accepted' }, receipt: 'ignored' });
  await op.settled;
  expect((await h.store.outbox()).find(row => row.ref === proof.wrapId)!.relays[options.endpoint]?.state).not.toBe('ok');
});

for (const field of ['sourceId', 'familyId', 'senderBinding', 'recipientBinding', 'extra'] as const) test(`authenticated but inconsistent ${field} proof remains refused`, async () => {
  const h = await fixture(), selected = await selection(h), vault = await h.vault();
  const changed = { ...selected.proof, [field]: field === 'familyId' ? 'ff'.repeat(16) : 'ff'.repeat(32) };
  try { await h.store.commit({ meta: { [selected.name]: vault.seal(selected.name, JSON.stringify(changed)) } }); }
  finally { vault.wipe(); }
  expect((await h.core.wrapPublication().prepareHistoryPublication(selected.options)).kind).toBe('refused');
});

test('missing marker with retained proof refuses restaging instead of duplicating the wrap', async () => {
  const h = await fixture(), selected = await selection(h), key = historyNamingKey(h.device.secretKey);
  const name = historyMarkerName(key, selected.proof); key.fill(0);
  const before = await h.store.events();
  await h.store.commit({ meta: { [name]: null } });
  expect(await h.core.ensureRecordHistory({ expectedRecord: h.farewell.id })).toEqual({ kind: 'refused', reason: 'invalid-local-state' });
  expect(await h.store.events()).toEqual(before);
});

test('dispatch requires its matching marker, even with an otherwise genuine retained proof', async () => {
  const h = await fixture(), selected = await selection(h), key = historyNamingKey(h.device.secretKey);
  const name = historyMarkerName(key, selected.proof); key.fill(0);
  await h.store.commit({ meta: { [name]: null } });
  expect(await h.core.wrapPublication().prepareHistoryPublication(selected.options)).toEqual({ kind: 'refused', reason: 'invalid-local-state' });
});

test('an authenticated claim of another accepted ancestor cannot relabel an existing proof', async () => {
  const h = await fixture(), selected = await selection(h), vault = await h.vault();
  const other = h.records.slice(0, -1).find(event => event.id !== selected.proof.sourceId)!;
  expect(other).toBeDefined();
  try { await h.store.commit({ meta: { [selected.name]: vault.seal(selected.name, JSON.stringify({ ...selected.proof, sourceId: other.id })) } }); }
  finally { vault.wipe(); }
  expect(await h.core.wrapPublication().prepareHistoryPublication(selected.options)).toEqual({ kind: 'refused', reason: 'invalid-local-state' });
});

test('ordinary mode 2 and a device without the switching note acquire no history permission', async () => {
  const h = await fixture();
  h.expire();
  expect((await h.core.ensureRecordHistory({ expectedRecord: h.farewell.id })).kind).toBe('refused');
  const mode2 = await fixture(2);
  expect(mode2.core.snapshot()!.ledger.record.storage.mode).toBe(2);
  expect((await mode2.core.ensureRecordHistory({ expectedRecord: mode2.farewell.id })).kind).toBe('refused');
  expect((await h.store.events()).some(row => row.kind === 1059)).toBe(false);
  expect((await mode2.store.events()).some(row => row.kind === 1059)).toBe(false);
});

for (const target of ['dadPhone', 'mumPhone'] as const) test(`voided removal of ${target} can stage fresh history after retirement at the same farewell head`, async () => {
  const h = await fixture(1, target);
  await stage(h);
  const snapshot = h.core.snapshot()!, device = h.s.fx.devices[target].pubkey;
  const originalBinding = snapshot.ledger.devices.get(device)!.bindingFactId;
  const originals = (await h.opened()).filter(value => target === 'mumPhone' || value.proof.recipient === device);
  expect(originals.length).toBeGreaterThan(0);
  const commits = vi.spyOn(h.store, 'commit');
  const removal = h.s.removeByDevice(h.thief!, target, h.targetCut!);
  const thiefBatch = h.s.closeBy(h.thief!, h.thief!);
  await h.core.receive([removal, thiefBatch.fact]);
  expect(h.core.snapshot()!.ledger.record.eventId).toBe(h.farewell.id);
  expect(h.core.snapshot()!.ledger.devices.get(device)!.cut).toBe(h.targetCut);
  expect((await h.core.wrapPublication().retireSuperseded({ expectedRecord: h.farewell.id })).kind).toBe('retired');
  for (const { name, proof } of originals) {
    expect(h.metadata.get(name)).toBeNull();
    expect((await h.store.outbox()).some(row => row.ref === proof.wrapId)).toBe(false);
    expect((await h.store.events()).some(row => row.id === proof.wrapId)).toBe(true);
  }
  // Real identity removal voids the thief's earlier device removal. The target
  // regains its ORIGINAL binding fact; F and its old-relay note remain current.
  await h.core.receive([h.s.removeByIdentity('mumPhone', h.thief!, h.thiefOwner, thiefBatch.cut)]);
  const restored = h.core.snapshot()!;
  expect(restored.ledger.record.eventId).toBe(h.farewell.id);
  expect(restored.ledger.devices.get(device)).toMatchObject({ cut: null, bindingFactId: originalBinding });
  expect(restored.ledger.devices.get(h.thief!.pubkey)!.cut).toBe(thiefBatch.cut);
  const result = await h.core.ensureRecordHistory({ expectedRecord: h.farewell.id, maxWraps: 32 });
  expect(result).toMatchObject({ kind: 'committed', created: originals.length, remaining: 0 });
  const fresh = await h.opened();
  const key = historyNamingKey(h.device.secretKey);
  try {
    for (const { name, proof } of originals) {
      const replacement = fresh.find(value => historyMarkerName(key, value.proof) === historyMarkerName(key, proof))!;
      expect(replacement).toBeDefined();
      expect(replacement.proof.wrapId).not.toBe(proof.wrapId);
      expect(commits.mock.calls.some(([write]) => write.outbox?.del?.includes(outboxKeyOf({ type: 'event', ref: proof.wrapId }))
        && write.meta?.[name] === null && write.meta?.[historyMarkerName(key, proof)] === null)).toBe(true);
      const prepared = await h.core.wrapPublication().prepareHistoryPublication({ expectedRecord: h.farewell.id, wrapId: replacement.proof.wrapId, endpoint: 'wss://relay.example' });
      expect(prepared.kind).toBe('ready');
      if (prepared.kind === 'ready') h.core.wrapPublication().releaseHistoryPublication(prepared.token);
    }
  } finally { key.fill(0); }
});

test('retiring an imported own history copy clears its pair atomically and permits a fresh authorized copy', async () => {
  const h = await fixture(), selected = await selection(h), commits = vi.spyOn(h.store, 'commit');
  const row = (await h.store.events()).find(value => value.id === selected.proof.wrapId)!;
  await h.store.commit({ events: { put: [{ ...row, imported: true }] } });
  expect(await h.core.wrapPublication().retireSuperseded({ expectedRecord: h.farewell.id })).toMatchObject({ kind: 'retired', count: 1 });
  expect(h.metadata.get(selected.name)).toBeNull();
  expect((await h.store.outbox()).some(value => value.ref === row.id)).toBe(false);
  expect((await h.store.events()).find(value => value.id === row.id)).toMatchObject({ imported: true });
  expect(await h.core.ensureRecordHistory({ expectedRecord: h.farewell.id })).toMatchObject({ kind: 'committed', created: 1, remaining: 0 });
  const key = historyNamingKey(h.device.secretKey), marker = historyMarkerName(key, selected.proof); key.fill(0);
  expect(commits.mock.calls.some(([write]) => write.outbox?.del?.includes(outboxKeyOf({ type: 'event', ref: row.id }))
    && write.meta?.[selected.name] === null && write.meta?.[marker] === null)).toBe(true);
  const replacement = (await h.opened()).find(value => value.proof.sourceId === selected.proof.sourceId && value.proof.recipient === selected.proof.recipient)!;
  expect(replacement.proof.wrapId).not.toBe(row.id);
  const prepared = await h.core.wrapPublication().prepareHistoryPublication({ ...selected.options, wrapId: replacement.proof.wrapId });
  expect(prepared.kind).toBe('ready');
  if (prepared.kind === 'ready') h.core.wrapPublication().releaseHistoryPublication(prepared.token);
});

test('an imported own history copy whose proof does not open is left whole: proof and marker are never split', async () => {
  const h = await fixture(), selected = await selection(h);
  const other = (await h.opened()).find(value => value.name !== selected.name)!;
  const row = (await h.store.events()).find(value => value.id === selected.proof.wrapId)!;
  const key = historyNamingKey(h.device.secretKey), marker = historyMarkerName(key, selected.proof); key.fill(0);
  expect(await h.store.meta(marker)).not.toBeNull();
  // Another proof's sealed value under this proof's name does not open (the name is bound into the seal).
  await h.store.commit({ events: { put: [{ ...row, imported: true }] }, meta: { [selected.name]: h.metadata.get(other.name)! } });
  await h.core.wrapPublication().retireSuperseded({ expectedRecord: h.farewell.id });
  expect(await h.store.meta(selected.name)).not.toBeNull();
  expect(await h.store.meta(marker)).not.toBeNull();
});
