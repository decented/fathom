/**
 * No lost key delivery after a signed family-record edit, through the Runtime's own publish lane (session-outbox-lifecycle → outbox driver + wrap
 * publisher), not a hand-made publisher. Mum's phone stages an owner-family epoch wrap to Dad's phone under record head N while the relay is offline, so it
 * stays unsent. Mum then edits her name (head N+1; Dad is still listed). The epoch lane now answers `superseded` for the head-N wrap; this pins that Dad's
 * phone still gets the same keys: the lane stages a fresh wrap under N+1, the relay accepts it, and Dad's device key opens it to the same epoch keys.
 * Real Core, crypto and Runtime; memory storage; a controlled transport (no Worker, relay or phone).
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

it('an unsent head-N epoch wrap to a device still listed after an edit: the Runtime\'s lane sends a fresh head-N+1 wrap carrying the same keys, and never the old one', async () => {
  // The wrap-origin fixture's family (test/fixtures/wrap-origin.ts): Mum's `family` binding sealed under her e1, and her vault config listing e1, so the
  // owner-family epoch fan-out has something to stage. Mum's phone also holds Dad's `family` e1 key (to open Dad's binding).
  const s = scenario(), original = s.fx.sealWith, mum = s.fx.vaults.mum, dad = s.fx.vaults.dad;
  s.fx.sealWith = (...args) => {
    const event = original(...args);
    if (args[1] !== 'mum' || args[2] !== 'family' || args[3].type !== 'device') return event;
    const opened = openFact(event, s.fx.keyFor); if (!opened.ok) throw Error('fixture binding must open');
    const epoch = epochId(1, mum.root), key = tierKey(mum.root, epoch, mum.tiers.family!);
    try { return sealFact({ key: s.fx.devices.mumPhone, tierId: mum.tiers.family!, epochId: epoch, tierKey: key, content: opened.fact.content,
      counter: readFactTags(event)!.counter, createdAt: event.created_at, rng: insecureSeededRng('keys-delivery-runtime-binding') }); }
    finally { key.fill(0); }
  };
  s.standardFamily(); s.fx.sealWith = original;
  s.fact('mumPhone', 'mum', 'private', { type: 'vault.config', item: '81'.repeat(16), op: 'create', set: { vault: mum.vaultId, roots: {},
    tiers: { [mum.tiers.family!]: { name: 'family', epochs: [{ id: epochId(1, mum.root), root_fp: rootFingerprint(mum.root) }] } } } });
  const records: VerifiedEvent[] = [...s.fx.recordEvents, s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [],
    content: JSON.stringify({ ...JSON.parse(s.fx.recordEvents.at(-1)!.content), version: s.fx.recordEvents.length + 1, storage: { mode: 2, relays: [RELAY], media: [] } }) })];

  const clock = fakeClock(NOW * 1000), rng = insecureSeededRng('keys-delivery-runtime'), db = memoryDeviceDb(), store = memoryStore(), keys = memoryKeyStore();
  cleanup.push(() => store.close());
  await keys.put(rootKeyName(mum.vaultId, rootFingerprint(mum.root)), fromHex(mum.root, 32));
  const dadEpoch = epochId(1, dad.root), dadKey = tierKey(dad.root, dadEpoch, dad.tiers.family!);
  try { await keys.put(epochKeyName(dad.tiers.family!, dadEpoch), dadKey); } finally { dadKey.fill(0); }
  await keys.put(epochIndexName(dad.tiers.family!), utf8(JSON.stringify([dadEpoch])));
  await writeDeviceKey(keys, s.fx.devices.mumPhone);
  await store.commit({ events: { put: s.events.map(event => { const tags = readFactTags(event); return { id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey,
    v: tags?.tierId ?? null, c: tags?.counter ?? null, authored: false, storedAt: NOW }; }) },
  // Mum's device batched just now, so no batch is due and nothing asks a signer.
  meta: await sealedMeta(keys, { [META.anchor]: s.fx.people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(records.map(wireJson)), [META.lastBatchAt]: String(NOW) }) });
  const row = await createProfile(db, { rng, clock }, { person: s.fx.people.mum.pubkey, device: s.fx.devices.mumPhone.pubkey, role: 'adult', name: 'mum', colour: 'blue' });

  // The pool view: facts are accepted; gift wraps get `wrapAnswer` (offline first, so the head-N wrap is offered and not sent).
  let wrapAnswer: AttemptOutcome = { kind: 'unavailable', reason: 'offline' };
  const offered: { id: string; afterEdit: boolean }[] = [], errors: unknown[] = [];
  let edited = false;
  const wrapSend = (input: Parameters<OutboxTransport['send']>[0]) => {
    if (input.payload.kind === 'event') offered.push({ id: input.payload.eventId, afterEdit: edited });
    return { result: Promise.resolve(wrapAnswer), settled: Promise.resolve() };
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
  /** Fake time passes (the lane's start delay, the driver's facts first) and real time too (the lane's staging and proofs are real async work) until `done`. */
  const drive = async (done: () => Promise<boolean>) => { for (let i = 0; i < 1000; i++) { if (await done()) return; await clock.advance(500); await turn(); await new Promise(yes => setTimeout(yes, 20)); }
    throw Error('the lane never got there: ' + JSON.stringify({ errors: errors.map(String), offered, wraps: (await store.events()).filter(event => event.kind === 1059).length,
      outbox: (await store.outbox()).map(value => [value.type, value.ref.slice(0, 8), value.relays]) })); };
  /** This device's owner-family epoch wraps to Dad's phone, opened with Dad's device key (record envelopes do not open as epoch envelopes). */
  const dadPhone = s.fx.devices.dadPhone;
  const epochWrapsToDad = async () => {
    const found: { id: string; vaultId: string; tierId: string; keys: Map<string, string> }[] = [];
    for (const value of (await store.events()).filter(event => event.kind === 1059)) {
      if ((JSON.parse(value.wire) as VerifiedEvent).tags[0]?.[1] !== dadPhone.pubkey) continue;
      const scope = new OpeningScope();
      try {
        const env = openDeviceEpochEnvelope(value.wire, dadPhone, scope);
        found.push({ id: value.id, vaultId: env.vaultId, tierId: env.tierId, keys: new Map([...env.keys].map(([epoch, key]) => [epoch, Buffer.from(key).toString('hex')])) });
      } catch { /* a record envelope, not an epoch one */ } finally { scope.cancel(); }
    }
    return found;
  };
  const queue = async (id: string) => (await store.outbox()).find(value => value.ref === id);

  // The family item's carriers, as first run and earlier edits saved them, so the edit below is an `edit` fact.
  const headN = core.snapshot()!.ledger.record.eventId;
  for (const record of records) expect(await core.saveMany([familyFact(record)], { expectedRecord: headN }), `carrier v${JSON.parse(record.content).version}`).toMatchObject({ ok: true });
  expect(core.snapshot()!.ledger.record.eventId).toBe(headN);

  // 1. Head N, relay offline: the lane stages the epoch wrap to Dad's phone and offers it; nothing is sent.
  await drive(async () => { const wraps = await epochWrapsToDad(); return wraps.length > 0 && offered.some(value => value.id === wraps[0]!.id); });
  const before = await epochWrapsToDad();
  expect(before).toHaveLength(1);
  const old = before[0]!;
  expect(old.vaultId).toBe(mum.vaultId);
  expect(old.tierId).toBe(mum.tiers.family);
  expect([...old.keys.keys()]).toEqual([epochId(1, mum.root)]);
  expect((await queue(old.id))!.relays).toEqual({});
  expect(await port.inspectEpochPublication({ expectedRecord: headN, wrapId: old.id, endpoint: RELAY })).toMatchObject({ kind: 'current-epoch-evidence', recordId: headN, recipient: dadPhone.pubkey });
  await session.stopOutbox();

  // 2. A signed name edit by Mum: head N+1, Dad and his phone still listed.
  const prev = JSON.parse(records.at(-1)!.content);
  const next = s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify({ ...prev, version: prev.version + 1,
    guardians: prev.guardians.map((member: { pubkey: string }) => member.pubkey === mum.owner ? { ...member, name: 'Mummy' } : member) }) });
  expect(await core.saveMany([familyFact(next)], { expectedRecord: headN })).toMatchObject({ ok: true });
  const snap = core.snapshot()!;
  expect(snap.ledger.record.eventId).toBe(next.id);
  expect(snap.ledger.record.guardians.some(member => member.pubkey === s.fx.people.dad.pubkey)).toBe(true);
  expect(snap.ledger.devices.get(dadPhone.pubkey)?.cut ?? null).toBeNull();
  expect(await port.inspectEpochPublication({ expectedRecord: next.id, wrapId: old.id, endpoint: RELAY })).toEqual({ kind: 'refused', reason: 'superseded' });

  // 3. The relay accepts again; the Runtime's own lane (a new publisher) stages under N+1 and publishes.
  edited = true; wrapAnswer = { kind: 'accepted' };
  session.requestOutbox();
  const fresh = async () => (await epochWrapsToDad()).find(value => value.id !== old.id);
  await drive(async () => { const value = await fresh(); return !!value && (await queue(value.id))?.relays[RELAY]?.state === 'ok'; });
  const after = await epochWrapsToDad(), delivered = (await fresh())!;
  expect(after).toHaveLength(2);
  // A different wrap, to the same device, of the same tier, carrying the same epoch keys byte for byte.
  expect(delivered.id).not.toBe(old.id);
  expect(delivered.vaultId).toBe(old.vaultId);
  expect(delivered.tierId).toBe(old.tierId);
  expect([...delivered.keys]).toEqual([...old.keys]);
  // It was published by the lane after the edit and the relay's receipt is `ok`; it is this head's wrap.
  expect(offered.some(value => value.id === delivered.id && value.afterEdit)).toBe(true);
  expect((await queue(delivered.id))!.relays[RELAY]?.state).toBe('ok');
  expect(await port.inspectEpochPublication({ expectedRecord: next.id, wrapId: delivered.id, endpoint: RELAY })).toMatchObject({ kind: 'current-epoch-evidence', recordId: next.id, recipient: dadPhone.pubkey });
  // The head-N wrap is never sent after the edit and stays queued, unsent (epoch wraps are not retired).
  expect(offered.filter(value => value.afterEdit).map(value => value.id)).not.toContain(old.id);
  expect((await queue(old.id))?.relays[RELAY]?.state).not.toBe('ok');
  expect(errors).toEqual([]);
}, 60_000);
