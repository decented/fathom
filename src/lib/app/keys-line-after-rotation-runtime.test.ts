/**
 * Keys line, part 2, Gate 0 reproduction P1: a device removal and its rotation under the SAME record version, while one configured relay had not accepted
 * the earlier key delivery. Through the Runtime's own publish lane (session-outbox-lifecycle -> outbox driver + wrap publisher), as in
 * `keys-delivery-after-edit-runtime.test.ts`.
 *
 * Mum's phone (this device) delivers her `family` tier (e1) to Dad's phone and Dad's tablet under record head N. Two relays are configured: relay A accepts,
 * relay B is offline, so each delivery is short of B. Dad then removes his tablet (a device fact and its batch, no record version), and Mum's phone answers
 * the removal with the rotation (`rotateForRemovals`: `vault.config` adds e2 with `removed: [tablet]`), still under head N. Relay B comes back.
 *
 * The first test asserts the DESIRED behaviour: the earlier delivery to Dad's phone is never sent again; a fresh delivery to Dad's phone is accepted by both
 * relays and opens with Dad's phone key to e1 and e2; the removed tablet gets nothing new; the Sync panel's keys line (`keysWaiting`) stays null throughout,
 * and the epoch lane's prepare (the very call the publisher makes) answers the earlier delivery `superseded`. Expected to fail on the trial 21 source at the
 * keys-line assertion if P1 is real.
 *
 * The second test is the persistently refusing relay (question 7): relay B refuses every gift wrap, the earlier delivery and the fresh one. It pins what
 * the panel shows today (the keys line and the per-relay refused counts), so a change to the lane shows up here as a change in what the person is told.
 *
 * Real Core, crypto and Runtime; memory storage; a controlled transport and clock (no Worker, relay or phone).
 */
import { afterEach, expect, it } from 'vitest';
import { setImmediate } from 'node:timers/promises';
import { listDevices, scenario } from '../../../test/fixtures/scenario';
import { sealedMeta } from '../../../test/sealed-meta';
import { fakeClock } from '../../../test/fake-signer';
import { channelHub, fakeEnv, sessionKeys } from '../../../test/fakes/runtime-fakes';
import { fromHex, inProcessLocks, itemKey, memoryKeyStore, memoryStore, META, readFactTags, rootFingerprint, rootKeyName, wireJson, type VerifiedEvent } from '../core';
import { insecureSeededRng } from '../core/ports';
import { utf8 } from '../core/bytes';
import { newDeviceKey } from '../core/events/fact-event';
import { deviceItemId } from '../core/facts/fields';
import { openFact, sealFact } from '../core/events/seal';
import { epochIndexName, epochKeyName } from '../core/keys/keyring';
import { epochId, tierKey } from '../core/keys/vault';
import { OpeningScope } from '../core/opening';
import { openDeviceEpochEnvelope } from '../core/sync/device-epoch-envelope';
import type { AttemptOutcome } from '../core/sync/outbox';
import type { SessionOutbox } from '../core/sync/outbox-session';
import { createStyleSource } from '../ui/style';
import { browserEndpointCodec } from '../platform/browser/sync-endpoint';
import { memoryDeviceDb } from './device-db-memory';
import { createProfile } from './profiles';
import { writeDeviceKey } from './key-names';
import { createRuntime } from './runtime';
import type { RuntimePorts } from './runtime-ports';
import type { OutboxTransport } from './outbox-driver';
import { familyFact } from './records';
import { rotateForRemovals } from './tier-rotation';

const RELAY_A = 'wss://a.relay.example', RELAY_B = 'wss://b.relay.example', NOW = 1_800_000_000;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
async function turn() { await setImmediate(); for (let i = 0; i < 80; i++) await Promise.resolve(); }

type Phase = 'before-removal' | 'after-rotation';
type Answer = (endpoint: string, giftWrap: boolean, phase: Phase) => AttemptOutcome;

async function world(answer: Answer) {
  // The fixture family (Mum and Dad guardians), Mum's `family` binding sealed under her e1, as in keys-delivery-after-edit-runtime.test.ts.
  const s = scenario(), original = s.fx.sealWith, mum = s.fx.vaults.mum, dad = s.fx.vaults.dad;
  s.fx.sealWith = (...args) => {
    const event = original(...args);
    if (args[1] !== 'mum' || args[2] !== 'family' || args[3].type !== 'device') return event;
    const opened = openFact(event, s.fx.keyFor); if (!opened.ok) throw Error('fixture binding must open');
    const epoch = epochId(1, mum.root), key = tierKey(mum.root, epoch, mum.tiers.family!);
    try { return sealFact({ key: s.fx.devices.mumPhone, tierId: mum.tiers.family!, epochId: epoch, tierKey: key, content: opened.fact.content,
      counter: readFactTags(event)!.counter, createdAt: event.created_at, rng: insecureSeededRng('read22-keys-line-binding') }); }
    finally { key.fill(0); }
  };
  s.standardFamily(); s.fx.sealWith = original;
  // Mum's vault config in the item production writes and `rotationConfig` edits (item = vault id), listing e1 of her `family` tier.
  s.fact('mumPhone', 'mum', 'private', { type: 'vault.config', item: mum.vaultId, op: 'create', set: { vault: mum.vaultId, roots: {},
    tiers: { [mum.tiers.family!]: { name: 'family', members: [mum.owner], epochs: [{ id: epochId(1, mum.root), root_fp: rootFingerprint(mum.root) }] } } } });
  // Dad's phone binds his tablet (batched) and the record lists it, so Mum's phone delivers to both of Dad's devices.
  const tablet = newDeviceKey(insecureSeededRng('read22-dad-tablet'));
  s.fact('dadPhone', 'dad', 'family', { type: 'device', item: deviceItemId(tablet.pubkey), op: 'create', set: { device: tablet.pubkey, label: 'Device', platform: 'web' } });
  s.batch('dadPhone'); listDevices(s, 'dad', tablet);
  const records: VerifiedEvent[] = [...s.fx.recordEvents, s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [],
    content: JSON.stringify({ ...JSON.parse(s.fx.recordEvents.at(-1)!.content), version: s.fx.recordEvents.length + 1, storage: { mode: 2, relays: [RELAY_A, RELAY_B], media: [] } }) })];

  const clock = fakeClock(NOW * 1000), rng = insecureSeededRng('read22-keys-line'), db = memoryDeviceDb(), store = memoryStore(), keys = memoryKeyStore();
  cleanup.push(() => store.close());
  await keys.put(rootKeyName(mum.vaultId, rootFingerprint(mum.root)), fromHex(mum.root, 32));
  const dadEpoch = epochId(1, dad.root), dadKey = tierKey(dad.root, dadEpoch, dad.tiers.family!);
  try { await keys.put(epochKeyName(dad.tiers.family!, dadEpoch), dadKey); } finally { dadKey.fill(0); }
  await keys.put(epochIndexName(dad.tiers.family!), utf8(JSON.stringify([dadEpoch])));
  await writeDeviceKey(keys, s.fx.devices.mumPhone);
  await store.commit({ events: { put: s.events.map(event => { const tags = readFactTags(event); return { id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey,
    v: tags?.tierId ?? null, c: tags?.counter ?? null, authored: false, storedAt: NOW }; }) },
  meta: await sealedMeta(keys, { [META.anchor]: s.fx.people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(records.map(wireJson)), [META.lastBatchAt]: String(NOW) }) });
  const row = await createProfile(db, { rng, clock }, { person: s.fx.people.mum.pubkey, device: s.fx.devices.mumPhone.pubkey, role: 'adult', name: 'mum', colour: 'blue' });

  let phase: Phase = 'before-removal';
  const offered: { id: string; endpoint: string; phase: Phase }[] = [], errors: unknown[] = [];
  const wrapSend = (input: Parameters<OutboxTransport['send']>[0]) => {
    let outcome: AttemptOutcome = { kind: 'accepted' };
    if (input.payload.kind === 'event') {
      const giftWrap = (JSON.parse(input.payload.wire) as { kind: number }).kind === 1059;
      offered.push({ id: input.payload.eventId, endpoint: input.endpoint.id, phase });
      outcome = answer(input.endpoint.id, giftWrap, phase);
    }
    return { result: Promise.resolve(outcome), settled: Promise.resolve() };
  };
  const ports: RuntimePorts = { db, locks: inProcessLocks(), clock, timers: clock, rng, env: fakeEnv(), writerChannel: channelHub().endpoint(), style: createStyleSource(),
    outboxEndpoints: browserEndpointCodec, recordMediaConsent: true, liveSync: false,
    loadOutboxTransport: async () => ({ send: async () => ({ kind: 'accepted' }), pause() {}, close: async () => {}, subscribeConnection() { return () => {}; },
      beginFactPublication: wrapSend, beginIdentityPublication: wrapSend }) as OutboxTransport,
    openStore: async () => store, keyStoreFor: () => sessionKeys(keys),
    reconnectSigner: async () => { throw Error('no signer in this test'); }, openChildKeyStore: async () => { throw Error('no child profiles'); }, onError: error => errors.push(error) };
  const runtime = createRuntime(ports); cleanup.push(() => runtime.closeProfile());
  const opened = await runtime.openProfile(row); if (!opened.ok) throw Error(opened.reason);
  const session = opened.session; await session.ready();
  const core = session.fathom(), port = core.outbox() as SessionOutbox;

  // The Sync panel's keys line, as the panel reads it (`SyncTransportStatus.keysWaiting`), on every status the Runtime publishes.
  const keysLine: { value: string | null; phase: Phase }[] = [];
  const queueViews: unknown[] = [];
  const off = session.subscribeSyncStatus(status => { if (status.kind === 'ready') { keysLine.push({ value: status.transport.keysWaiting, phase }); queueViews.push(status.queue); } });
  cleanup.push(async () => off());

  // The epoch lane's prepare, as the publisher calls it (`core.wrapPublication().prepareEpochPublication` reads it from this same session outbox on each attempt).
  const prepares: { wrapId: string; endpoint: string; phase: Phase; kind: string; reason?: string }[] = [];
  const realPrepare = port.prepareEpochPublication;
  Object.defineProperty(port, 'prepareEpochPublication', { configurable: true, writable: true, value: async (options: Parameters<SessionOutbox['prepareEpochPublication']>[0]) => {
    const result = await realPrepare(options);
    prepares.push({ wrapId: options.wrapId, endpoint: options.endpoint, phase, kind: result.kind, ...(result.kind === 'refused' ? { reason: result.reason } : {}) });
    return result;
  } });

  const drive = async (done: () => Promise<boolean>) => { for (let i = 0; i < 1000; i++) { if (await done()) return; await clock.advance(500); await turn(); await new Promise(yes => setTimeout(yes, 20)); }
    throw Error('the lane never got there: ' + JSON.stringify({ errors: errors.map(String), offered: offered.map(value => [value.id.slice(0, 8), value.endpoint, value.phase]),
      prepares: prepares.map(value => [value.wrapId.slice(0, 8), value.endpoint, value.phase, value.reason ?? value.kind]),
      outbox: (await store.outbox()).map(value => [value.type, value.ref.slice(0, 8), value.relays]) })); };
  /** This device's owner-family epoch wraps addressed to `device`, opened with that device's key. */
  const epochWrapsTo = async (device: typeof s.fx.devices.dadPhone) => {
    const found: { id: string; vaultId: string; tierId: string; keys: Map<string, string> }[] = [];
    for (const value of (await store.events()).filter(event => event.kind === 1059)) {
      if ((JSON.parse(value.wire) as VerifiedEvent).tags[0]?.[1] !== device.pubkey) continue;
      const scope = new OpeningScope();
      try {
        const env = openDeviceEpochEnvelope(value.wire, device, scope);
        found.push({ id: value.id, vaultId: env.vaultId, tierId: env.tierId, keys: new Map([...env.keys].map(([epoch, key]) => [epoch, Buffer.from(key).toString('hex')])) });
      } catch { /* a record envelope, not an epoch one */ } finally { scope.cancel(); }
    }
    return found;
  };
  /** Every 1059 wrap addressed to `pubkey` (epoch or record), by id: what a removed device could be sent. */
  const wrapIdsTo = async (pubkey: string) => (await store.events()).filter(event => event.kind === 1059 && (JSON.parse(event.wire) as VerifiedEvent).tags[0]?.[1] === pubkey).map(event => event.id).sort();
  const queue = async (id: string) => (await store.outbox()).find(value => value.ref === id);

  const headN = core.snapshot()!.ledger.record.eventId;
  for (const record of records) expect(await core.saveMany([familyFact(record)], { expectedRecord: headN }), `carrier v${JSON.parse(record.content).version}`).toMatchObject({ ok: true });
  expect(core.snapshot()!.ledger.record.eventId).toBe(headN);

  /** Steps 1 to 3: head N deliveries short of relay B; Dad removes the tablet; Mum's phone rotates; still head N. Returns the earlier delivery to Dad's phone. */
  async function removalAndRotation() {
    const dadPhone = s.fx.devices.dadPhone;
    // 1. Head N: the lane stages the deliveries and relay A accepts the one to Dad's phone; relay B is offered it and has not accepted it.
    await drive(async () => { const wraps = await epochWrapsTo(dadPhone); return wraps.length === 1 && (await queue(wraps[0]!.id))?.relays[RELAY_A]?.state === 'ok'
      && offered.some(value => value.id === wraps[0]!.id && value.endpoint === RELAY_B); });
    const before = await epochWrapsTo(dadPhone);
    expect(before).toHaveLength(1);
    const old = before[0]!;
    expect([...old.keys.keys()]).toEqual([epochId(1, mum.root)]);
    expect((await queue(old.id))!.relays[RELAY_B]?.state).not.toBe('ok');
    expect(await port.inspectEpochPublication({ expectedRecord: headN, wrapId: old.id, endpoint: RELAY_B })).toMatchObject({ kind: 'current-epoch-evidence', recordId: headN, recipient: dadPhone.pubkey });
    const tabletBefore = await wrapIdsTo(tablet.pubkey);
    expect((await epochWrapsTo(tablet)).length).toBe(1);

    // 2. Dad removes his tablet (a device fact and its batch: no record version).
    const removal = s.fact('dadPhone', 'dad', 'family', { type: 'device', item: deviceItemId(tablet.pubkey), op: 'edit', set: { removal: { by: 'device', cut: '0' } } });
    const removalBatch = s.batch('dadPhone');
    expect((await core.receive([removal, removalBatch])).dropped).toEqual([]);
    expect(core.snapshot()!.ledger.devices.get(tablet.pubkey)!.cut).not.toBeNull();
    // 3. Mum's phone answers the removal (the Runtime's `removal-rotation` task runs this same function; whichever saves first, the other finds nothing owed).
    await rotateForRemovals(core);
    const snap = core.snapshot()!;
    const config = snap.model.items.get(itemKey(mum.owner, mum.vaultId, 'vault.config'))!.result.state!.fields as { tiers: Record<string, { epochs: { id: string; removed?: string[] }[] }> };
    expect(config.tiers[mum.tiers.family!]!.epochs.map(value => [value.id, value.removed ?? []])).toEqual([[epochId(1, mum.root), []], [epochId(2, mum.root), [tablet.pubkey]]]);
    // Same record version: the rotation is a `vault.config` fact.
    expect(snap.ledger.record.eventId).toBe(headN);
    phase = 'after-rotation';
    return { old, tabletBefore };
  }

  return { s, mum, tablet, core, port, session, store, clock, headN, offered, prepares, keysLine, queueViews, errors, drive, epochWrapsTo, wrapIdsTo, queue, removalAndRotation };
}

it('P1: removal and rotation under the same record version while relay B had not accepted the earlier delivery: the earlier one is never sent, the fresh one is, and the keys line stays clear', async () => {
  let bOnline = false;
  const w = await world((endpoint, giftWrap) => endpoint === RELAY_B && giftWrap && !bOnline ? { kind: 'unavailable', reason: 'offline' } : { kind: 'accepted' });
  const dadPhone = w.s.fx.devices.dadPhone;
  const { old, tabletBefore } = await w.removalAndRotation();

  // 4. Relay B is back. The lane stages a fresh delivery under the same head and publishes it.
  bOnline = true;
  w.session.requestOutbox();
  const fresh = async () => (await w.epochWrapsTo(dadPhone)).find(value => value.id !== old.id);
  await w.drive(async () => { const value = await fresh(); const relays = value ? (await w.queue(value.id))?.relays : undefined;
    return relays?.[RELAY_A]?.state === 'ok' && relays?.[RELAY_B]?.state === 'ok'; });
  // Past the publisher's 600 s dead retry, so the earlier delivery is offered to its proof again.
  await w.clock.advance(601_000); w.session.requestOutbox();
  for (let i = 0; i < 10; i++) { await w.clock.advance(500); await turn(); await new Promise(yes => setTimeout(yes, 20)); }

  const delivered = (await fresh())!;
  // The fresh delivery: a different wrap, to Dad's phone, of Mum's `family` tier, opening with Dad's phone key to e1 and e2 (e2 derived from Mum's root).
  expect(delivered.id).not.toBe(old.id);
  expect(delivered.vaultId).toBe(w.mum.vaultId);
  expect(delivered.tierId).toBe(w.mum.tiers.family);
  const e2 = epochId(2, w.mum.root), e2Key = tierKey(w.mum.root, e2, w.mum.tiers.family!);
  expect([...delivered.keys.keys()]).toEqual([epochId(1, w.mum.root), e2]);
  expect(delivered.keys.get(e2)).toBe(Buffer.from(e2Key).toString('hex'));
  expect(delivered.keys.get(epochId(1, w.mum.root))).toBe(old.keys.get(epochId(1, w.mum.root)));
  expect(w.offered.some(value => value.id === delivered.id && value.endpoint === RELAY_B && value.phase === 'after-rotation')).toBe(true);
  // The earlier delivery is never sent after the rotation, and stays short of relay B.
  expect(w.offered.filter(value => value.phase === 'after-rotation').map(value => value.id)).not.toContain(old.id);
  expect((await w.queue(old.id))?.relays[RELAY_B]?.state).not.toBe('ok');
  // The removed tablet gets nothing new.
  expect(await w.wrapIdsTo(w.tablet.pubkey)).toEqual(tabletBefore);
  // The publisher's epoch prepares were observed (the spy is on the path it calls), and the earlier delivery was offered to its proof after the rotation.
  const oldPrepares = w.prepares.filter(value => value.wrapId === old.id && value.phase === 'after-rotation');
  expect(oldPrepares.length).toBeGreaterThan(0);
  expect(w.errors.filter(error => !String(error).includes('gift-wrap'))).toEqual([]);

  // DESIRED: the keys line stays null throughout (before the removal, the gate is closed; after it, nothing this device can't send is owed).
  expect.soft(w.keysLine.filter(value => value.value !== null).map(value => `${value.phase}:${value.value}`)).toEqual([]);
  // DESIRED: the publisher's own epoch prepares answered the earlier delivery `superseded`, every time after the rotation.
  expect.soft([...new Set(oldPrepares.map(value => value.reason ?? value.kind))]).toEqual(['superseded']);
  // DESIRED: the same prepare, called directly once the lane is stopped, answers `superseded`.
  await w.session.stopOutbox();
  const direct = await w.port.prepareEpochPublication({ expectedRecord: w.headN, wrapId: old.id, endpoint: RELAY_B });
  if (direct.kind === 'ready') w.port.releaseEpochPublication(direct.token);
  expect.soft(direct).toEqual({ kind: 'refused', reason: 'superseded' });
}, 120_000);

it('P1, question 7: relay B refuses every gift wrap (the earlier delivery and the fresh one); pins what the Sync panel shows today', async () => {
  const w = await world((endpoint, giftWrap) => endpoint === RELAY_B && giftWrap ? { kind: 'refused', note: 'blocked: no gift wraps here' } : { kind: 'accepted' });
  const dadPhone = w.s.fx.devices.dadPhone;
  const { old, tabletBefore } = await w.removalAndRotation();
  expect((await w.queue(old.id))!.relays[RELAY_B]?.state).toBe('refused');

  w.session.requestOutbox();
  const fresh = async () => (await w.epochWrapsTo(dadPhone)).find(value => value.id !== old.id);
  await w.drive(async () => { const value = await fresh(); const relays = value ? (await w.queue(value.id))?.relays : undefined;
    return relays?.[RELAY_A]?.state === 'ok' && relays?.[RELAY_B]?.state === 'refused'; });
  // Past the earlier delivery's receipt retry time and the publisher's 600 s dead retry, so it is offered to its proof again.
  await w.clock.advance(601_000); w.session.requestOutbox();
  for (let i = 0; i < 10; i++) { await w.clock.advance(500); await turn(); await new Promise(yes => setTimeout(yes, 20)); }
  await w.session.stopOutbox();

  const delivered = (await fresh())!;
  // Dad's phone can fetch the fresh delivery from relay A; relay B refused it, with its note kept on the receipt.
  expect([...delivered.keys.keys()]).toEqual([epochId(1, w.mum.root), epochId(2, w.mum.root)]);
  expect((await w.queue(delivered.id))!.relays[RELAY_A]?.state).toBe('ok');
  expect((await w.queue(delivered.id))!.relays[RELAY_B]).toMatchObject({ state: 'refused', note: 'blocked: no gift wraps here' });
  // The earlier delivery is never sent after the rotation.
  expect(w.offered.filter(value => value.phase === 'after-rotation').map(value => value.id)).not.toContain(old.id);
  expect(await w.wrapIdsTo(w.tablet.pubkey)).toEqual(tabletBefore);
  const oldPrepares = w.prepares.filter(value => value.wrapId === old.id && value.phase === 'after-rotation');

  // What the person is told today (relay B's refused count is over every queued event row it refused: record envelopes and epoch deliveries, earlier and fresh).
  // The lane's answer for the earlier delivery after the rotation, the keys line, and relay B's refused count and notes.
  const lastQueue = w.queueViews.at(-1) as { events: { allTargetsRefused: number }; servers: { endpoint: string; refused: number; notes: readonly string[] }[] };
  const pinned = {
    oldDeliveryLane: [...new Set(oldPrepares.map(value => value.reason ?? value.kind))],
    keysLineAfterRotation: [...new Set(w.keysLine.filter(value => value.phase === 'after-rotation').map(value => value.value))],
    keysLineLast: w.keysLine.at(-1)?.value ?? null,
    relayB: lastQueue.servers.filter(server => server.endpoint === RELAY_B).map(server => ({ refused: server.refused, notes: server.notes })),
    allTargetsRefused: lastQueue.events.allTargetsRefused,
  };
  // Rule R1 (keys line, part 2): the earlier delivery is covered by the fresh one (staged, though refused by relay B), so the lane answers `superseded` and the
  // accidental keys line goes (it was `[null, 'cannot-send']`, last `'cannot-send'`, before R1). Relay B's refused count and its note are still shown.
  // Two of the ten are the listed tablet's from before its removal: its copy of the newest record and its keys. Two are the record's earlier versions for Dad's phone,
  // which is sent every one it was in the family for (05 §5); the tablet's, made ready too, are never offered once it is removed.
  expect(pinned).toEqual({
    oldDeliveryLane: ['superseded'],
    keysLineAfterRotation: [null],
    keysLineLast: null,
    relayB: [{ refused: 10, notes: ['blocked: no gift wraps here'] }],
    allTargetsRefused: 0,
  });
}, 120_000);
