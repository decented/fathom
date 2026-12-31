/**
 * Keys line, part 2, Gate 0 reproduction P2: a current-version `family` key delivery whose inventory build now fails because this device has not caught up,
 * through the Runtime's own publish lane (session-outbox-lifecycle -> outbox driver + wrap publisher), as in `keys-delivery-after-edit-runtime.test.ts`.
 *
 * Mum's phone (this device) stages her `family` tier delivery to Dad's phone under record head N while the relay is offline, so it stays unsent. Dad's
 * tablet was removed earlier and Mum's config already answers that removal (the keys line's gate is open, and no rotation is owed). Then a `vault.config`
 * edit from Mum's laptop arrives, under the same head N, naming a root this phone does not hold:
 *   - an older root in `roots` (not current), whose first epoch this phone has no key for;
 *   - `no-root` (a sibling the draft does not name): a successor root marked current, which this phone has not installed yet (its root delivery has not
 *     arrived).
 * The relay then comes back. The second passes by itself once the root arrives (a key-access change stages and proves again).
 *
 * The `no-root` test asserts the DESIRED behaviour (rule R2'): the keys line is never `cannot-send` (catching up, or nothing, is the honest answer); the
 * publisher's own epoch prepare for the delivery answers a catching-up reason, never `invalid-local-state`; and the other wraps in the same pass (the record
 * envelopes to Dad's phone) still go out. It failed on the trial 21 source at the keys-line and prepare assertions. With the first, the keys that are here go all the same (04 §5).
 *
 * Real Core, crypto and Runtime; memory storage; a controlled transport and clock (no Worker, relay or phone).
 */
import { afterEach, expect, it } from 'vitest';
import { setImmediate } from 'node:timers/promises';
import { scenario } from '../../../test/fixtures/scenario';
import { sealedMeta } from '../../../test/sealed-meta';
import { fakeClock } from '../../../test/fake-signer';
import { channelHub, fakeEnv, sessionKeys } from '../../../test/fakes/runtime-fakes';
import { fromHex, inProcessLocks, memoryKeyStore, memoryStore, META, readFactTags, rootFingerprint, rootKeyName, wireJson, type VerifiedEvent } from '../core';
import { insecureSeededRng } from '../core/ports';
import { utf8 } from '../core/bytes';
import { newDeviceKey, type DeviceKey } from '../core/events/fact-event';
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

const RELAY = 'wss://relay.example', NOW = 1_800_000_000;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
async function turn() { await setImmediate(); for (let i = 0; i < 80; i++) await Promise.resolve(); }
type Phase = 'before-config' | 'after-config';

/** `roots` of the laptop's config edit, given Mum's record root number. */
type RootsEdit = (rootN: number) => Record<string, { current?: boolean; n?: number }>;

async function world() {
  const laptop = newDeviceKey(insecureSeededRng('read22-mum-laptop')), tablet = newDeviceKey(insecureSeededRng('read22-dad-tablet-p2'));
  // The fixture family; every `family`-tier device fact of Mum's sealed under her e1 by the device that writes it (her phone, her laptop).
  const s = scenario({ mumLaptop: { key: laptop, owner: 'mum' } }), original = s.fx.sealWith, mum = s.fx.vaults.mum, dad = s.fx.vaults.dad;
  s.fx.sealWith = (...args) => {
    const event = original(...args);
    if (args[1] !== 'mum' || args[2] !== 'family' || args[3].type !== 'device') return event;
    const opened = openFact(event, s.fx.keyFor); if (!opened.ok) throw Error('fixture binding must open');
    const epoch = epochId(1, mum.root), key = tierKey(mum.root, epoch, mum.tiers.family!);
    try { return sealFact({ key: args[0] as DeviceKey, tierId: mum.tiers.family!, epochId: epoch, tierKey: key, content: opened.fact.content,
      counter: readFactTags(event)!.counter, createdAt: event.created_at, rng: insecureSeededRng('read22-catching-up-binding') }); }
    finally { key.fill(0); }
  };
  // Mum's laptop is bound by her phone (as a camera flow binds a new device) and batched below.
  s.standardFamily(); s.bindChild('mumPhone', laptop); s.fx.sealWith = original;
  // Dad bound a tablet and removed it (batched, so the removal is in effect): the keys line's gate is open.
  s.fact('dadPhone', 'dad', 'family', { type: 'device', item: deviceItemId(tablet.pubkey), op: 'create', set: { device: tablet.pubkey, label: 'Device', platform: 'web' } });
  s.batch('dadPhone');
  s.fact('dadPhone', 'dad', 'family', { type: 'device', item: deviceItemId(tablet.pubkey), op: 'edit', set: { removal: { by: 'device', cut: '0' } } });
  s.batch('dadPhone');
  // Mum's config (item = vault id, as production writes it) already answers that removal: e2 names the tablet, so no rotation is owed.
  const familyTier = { name: 'family', members: [mum.owner], epochs: [{ id: epochId(1, mum.root), root_fp: rootFingerprint(mum.root) },
    { id: epochId(2, mum.root), root_fp: rootFingerprint(mum.root), removed: [tablet.pubkey] }] };
  s.fact('mumPhone', 'mum', 'private', { type: 'vault.config', item: mum.vaultId, op: 'create', set: { vault: mum.vaultId, roots: {}, tiers: { [mum.tiers.family!]: familyTier } } });
  s.batch('mumPhone');
  const records: VerifiedEvent[] = [...s.fx.recordEvents, s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [],
    content: JSON.stringify({ ...JSON.parse(s.fx.recordEvents.at(-1)!.content), version: s.fx.recordEvents.length + 1, storage: { mode: 2, relays: [RELAY], media: [] } }) })];

  const clock = fakeClock(NOW * 1000), rng = insecureSeededRng('read22-catching-up'), db = memoryDeviceDb(), store = memoryStore(), keys = memoryKeyStore();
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

  let phase: Phase = 'before-config', online = false;
  const offered: { id: string; phase: Phase }[] = [], errors: unknown[] = [];
  const wrapSend = (input: Parameters<OutboxTransport['send']>[0]) => {
    let outcome: AttemptOutcome = { kind: 'accepted' };
    if (input.payload.kind === 'event') {
      offered.push({ id: input.payload.eventId, phase });
      if ((JSON.parse(input.payload.wire) as { kind: number }).kind === 1059 && !online) outcome = { kind: 'unavailable', reason: 'offline' };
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

  const keysLine: { value: string | null; phase: Phase }[] = [];
  const off = session.subscribeSyncStatus(status => { if (status.kind === 'ready') keysLine.push({ value: status.transport.keysWaiting, phase }); });
  cleanup.push(async () => off());
  // The epoch lane's prepare, as the publisher calls it (`core.wrapPublication()` reads it from this same session outbox on each attempt).
  const prepares: { wrapId: string; phase: Phase; kind: string; reason?: string }[] = [];
  const realPrepare = port.prepareEpochPublication;
  Object.defineProperty(port, 'prepareEpochPublication', { configurable: true, writable: true, value: async (options: Parameters<SessionOutbox['prepareEpochPublication']>[0]) => {
    const result = await realPrepare(options);
    prepares.push({ wrapId: options.wrapId, phase, kind: result.kind, ...(result.kind === 'refused' ? { reason: result.reason } : {}) });
    return result;
  } });
  // What staging said (the publisher's other source for the line).
  const stagings: { phase: Phase; result: string }[] = [];
  const realStage = core.ensureFamilyEpochFanout;
  try {
    Object.defineProperty(core, 'ensureFamilyEpochFanout', { configurable: true, writable: true, value: async (options: Parameters<typeof core.ensureFamilyEpochFanout>[0]) => {
      const result = await realStage.call(core, options);
      stagings.push({ phase, result: result.kind === 'refused' ? 'refused:' + result.reason : result.kind });
      return result;
    } });
  } catch { /* A frozen facade: staging is then read from the line alone. */ }

  const drive = async (done: () => Promise<boolean>) => { for (let i = 0; i < 1000; i++) { if (await done()) return; await clock.advance(500); await turn(); await new Promise(yes => setTimeout(yes, 20)); }
    throw Error('the lane never got there: ' + JSON.stringify({ errors: errors.map(String), offered: offered.map(value => [value.id.slice(0, 8), value.phase]),
      prepares: prepares.map(value => [value.wrapId.slice(0, 8), value.phase, value.reason ?? value.kind]), stagings,
      outbox: (await store.outbox()).map(value => [value.type, value.ref.slice(0, 8), value.relays]) })); };
  const dadPhone = s.fx.devices.dadPhone;
  /** Every 1059 wrap this device staged to Dad's phone, split by whether it opens as an epoch envelope. */
  const wrapsToDad = async () => {
    const epoch: string[] = [], other: string[] = [];
    for (const value of (await store.events()).filter(event => event.kind === 1059)) {
      if ((JSON.parse(value.wire) as VerifiedEvent).tags[0]?.[1] !== dadPhone.pubkey) continue;
      const scope = new OpeningScope();
      try { openDeviceEpochEnvelope(value.wire, dadPhone, scope); epoch.push(value.id); } catch { other.push(value.id); } finally { scope.cancel(); }
    }
    return { epoch, other };
  };
  const queue = async (id: string) => (await store.outbox()).find(value => value.ref === id);

  const headN = core.snapshot()!.ledger.record.eventId;
  for (const record of records) expect(await core.saveMany([familyFact(record)], { expectedRecord: headN }), `carrier v${JSON.parse(record.content).version}`).toMatchObject({ ok: true });
  expect(core.snapshot()!.ledger.record.eventId).toBe(headN);

  /** Head N, relay offline: the delivery to Dad's phone and the record envelopes are staged and offered, and not sent. Then Mum's laptop's config edit
   * arrives (still head N) and the relay comes back. Returns the delivery and the record envelopes to Dad's phone. */
  async function stageThenConfig(roots: RootsEdit, /** Another delivery takes its place. */ replaced = false) {
    await drive(async () => { const wraps = await wrapsToDad(); return wraps.epoch.length === 1 && wraps.other.length > 0 && wraps.epoch.every(id => offered.some(value => value.id === id)); });
    const before = await wrapsToDad(), delivery = before.epoch[0]!;
    expect((await queue(delivery))!.relays).toEqual({});
    expect(await port.inspectEpochPublication({ expectedRecord: headN, wrapId: delivery, endpoint: RELAY })).toMatchObject({ kind: 'current-epoch-evidence', recordId: headN, recipient: dadPhone.pubkey });
    expect(keysLine.filter(value => value.value !== null)).toEqual([]);

    const rootN = core.snapshot()!.ledger.record.vaults.find(entry => entry.pubkey === mum.owner)!.rootN;
    const edit = s.fact(laptop, 'mum', 'private', { type: 'vault.config', item: mum.vaultId, op: 'edit', set: { roots: roots(rootN), tiers: { [mum.tiers.family!]: familyTier } } });
    const editBatch = s.batch(laptop);
    phase = 'after-config';
    expect((await core.receive([edit, editBatch])).dropped).toEqual([]);
    expect(core.snapshot()!.ledger.status.get(edit.id)).toEqual({ kind: 'accepted' });
    expect(core.snapshot()!.ledger.record.eventId).toBe(headN);
    online = true;
    session.requestOutbox();
    // The other wraps of the pass: the record envelopes to Dad's phone go out.
    const went = async (id: string) => { const row = await queue(id); return row ? row.relays[RELAY]?.state === 'ok' : offered.some(value => value.id === id && value.phase === 'after-config'); };
    await drive(async () => { for (const id of before.other) if (!(await went(id))) return false;
      if (!replaced) return prepares.some(value => value.wrapId === delivery && value.phase === 'after-config');
      for (const id of (await wrapsToDad()).epoch) if (id !== delivery && (await queue(id))?.relays[RELAY]?.state === 'ok') return true;
      return false; });
    for (let i = 0; i < 10; i++) { await clock.advance(500); await turn(); await new Promise(yes => setTimeout(yes, 20)); }
    return { delivery, before };
  }

  /** What the person and the lane say after the config edit, and the same prepare called directly once the lane is stopped. */
  async function observe(delivery: string) {
    const after = prepares.filter(value => value.wrapId === delivery && value.phase === 'after-config').map(value => value.reason ?? value.kind);
    const line = [...new Set(keysLine.filter(value => value.phase === 'after-config').map(value => value.value))];
    const staged = [...new Set(stagings.filter(value => value.phase === 'after-config').map(value => value.result))];
    // The delivery is never sent while this device cannot prove it.
    expect(offered.filter(value => value.phase === 'after-config').map(value => value.id)).not.toContain(delivery);
    await session.stopOutbox();
    const direct = await port.prepareEpochPublication({ expectedRecord: headN, wrapId: delivery, endpoint: RELAY });
    if (direct.kind === 'ready') port.releaseEpochPublication(direct.token);
    return { line, staged, lane: [...new Set(after)], last: keysLine.at(-1)?.value ?? null, direct };
  }

  async function verdict(delivery: string) {
    const after = prepares.filter(value => value.wrapId === delivery && value.phase === 'after-config').map(value => value.reason ?? value.kind);
    const line = [...new Set(keysLine.filter(value => value.phase === 'after-config').map(value => value.value))];
    const staged = [...new Set(stagings.filter(value => value.phase === 'after-config').map(value => value.result))];
    // The delivery is never sent while this device cannot prove it.
    expect(offered.filter(value => value.phase === 'after-config').map(value => value.id)).not.toContain(delivery);
    // DESIRED: the keys line after the config edit is never `cannot-send`.
    expect.soft(line, JSON.stringify({ line, staged, lane: [...new Set(after)] })).not.toContain('cannot-send');
    // DESIRED: the publisher's own epoch prepare answers a catching-up reason for the delivery, never `invalid-local-state`.
    expect.soft([...new Set(after)]).toEqual(['state-not-ready']);
    await session.stopOutbox();
    const direct = await port.prepareEpochPublication({ expectedRecord: headN, wrapId: delivery, endpoint: RELAY });
    if (direct.kind === 'ready') port.releaseEpochPublication(direct.token);
    expect.soft(direct).toEqual({ kind: 'refused', reason: 'state-not-ready' });
    return { line, staged, lane: [...new Set(after)], direct };
  }

  return { wrapsToDad, s, mum, core, port, session, store, clock, headN, offered, prepares, stagings, keysLine, errors, queue, stageThenConfig, verdict, observe };
}

// Spec 04 §5 (26 December): an earlier root's key that isn't here holds nothing up. The delivery made ready before gives way to one that says the same with the new list of roots, and that one goes.
it('P2 (missing-keys): a config edit naming a root this phone never held, under the same record version: the current keys still go, and nothing says that they can\'t', async () => {
  const w = await world();
  const older = rootFingerprint('5e'.repeat(32));
  const { delivery, before } = await w.stageThenConfig(() => ({ [older]: {} }), true);
  expect(w.offered.filter(value => value.phase === 'after-config').map(value => value.id)).toEqual(expect.arrayContaining(before.other));
  const { epoch } = await w.wrapsToDad(), sent = await Promise.all(epoch.filter(id => id !== delivery).map(async id => (await w.queue(id))?.relays[RELAY]?.state));
  expect(sent).toEqual(['ok']);
  const now = await w.observe(delivery);
  expect([now.staged.filter(value => value.startsWith('refused')), now.line.filter(value => value !== null), now.last]).toEqual([[], [], null]);
  expect(now.direct.kind).toBe('refused');
}, 120_000);

it('P2 sibling (no-root): a successor root this phone has not installed yet, under the same record version: catching up, never cannot-send, and the pass goes on', async () => {
  const w = await world();
  const successor = rootFingerprint('6f'.repeat(32));
  const { delivery, before } = await w.stageThenConfig(rootN => ({ [successor]: { current: true, n: rootN + 1 } }));
  for (const id of before.other) expect((await w.queue(id))!.relays[RELAY]?.state).toBe('ok');
  await w.verdict(delivery);
}, 120_000);
