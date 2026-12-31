import { opensWith } from '../../../test/fixtures/family-on-relay';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as nip44 from 'nostr-tools/nip44';
import { setImmediate } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { getPublicKey } from 'nostr-tools/pure';
import { signDeterministic } from '../../../test/deterministic-sign';
import { fakeSigner } from '../../../test/fake-signer';
import { channelHub, fakeEnv, sessionKeys } from '../../../test/fakes/runtime-fakes';
import { familyWorld } from '../../../test/fakes/family-world';
import { fakeRelay } from '../../../test/fixtures/catch-up-relay';
import { keyMessage, OTHER_KEY } from '../../../test/fixtures/family-on-relay';
import { canOpen } from '../../../test/fixtures/restored-family';
import { listDevices, scenario } from '../../../test/fixtures/scenario';
import { newDeviceKey } from '../core/events/fact-event';
import { sealedMeta } from '../../../test/sealed-meta';
import { buildRootLock, type DeviceKey, fromHex, inProcessLocks, memoryKeyStore, memoryStore, META, newId, newRoot, openRootLock, storeRoot, readFactTags, rootFingerprint, rootKeyName, type VerifiedEvent, wireJson } from '../core';
import { buildBatchTemplate } from '../core/batches/batch';
import { toHex, utf8 } from '../core/bytes';
import { readFactHeader } from '../core/crypto/fact-cipher';
import { verifySignedEvent } from '../core/events/event';
import { sealFact } from '../core/events/seal';
import { deviceItemId } from '../core/facts/fields';
import { epochIndexName, epochKeyName } from '../core/keys/keyring';
import { buildDevicesHello, buildRootHello } from '../core/keys/root-lock';
import { epochId, tierKey } from '../core/keys/vault';
import { foldedConfigItems } from '../core/keys/vault-configs';
import { insecureSeededRng } from '../core/ports';
import { isNoticeFilter, type SyncQuery } from '../core/sync/finite-receive-types';
import { guardianJoinPlaintext, type GuardianHello } from '../core/family/guardian-join';
import { openIdentityWrap } from '../core/sync/identity-wrap';
import { browserEndpointCodec } from '../platform/browser/sync-endpoint';
import { beginAddGuardian, type GuardianOffers, judgeGuardianHello, openInvites, runAddGuardian, runListGuardianVaults, writeIssuedInvites } from './add-guardian';
import { beginRemoveDevice, currentCut, DEVICE_REMOVAL_FLOW, readDeviceRemoval, runRemoveDevice, successorConfig } from './device-removal';
import { finishingView } from '../ui/backup/finishing';
import { rootsOwed } from './roots-after-restore';
import { currentRootOf } from './tier-rotation';
import { watchAfterRecovery } from './after-recovery';
import { goOnWithRestore, makeExport, RECOVERY_ID, restoreFromFile, resumeRecovery } from './backup';
import { readRestoreWait, type RestoreWait } from './restore-wait';
import { repairNow } from './repair-now';
import { rekeyProfile, type RekeyPorts } from './rekey';
import { cutAway } from './child-devices';
import { restoreRecoverKey } from './device-db';
import { memoryDeviceDb } from './device-db-memory';
import { answerUsedBefore, signIn } from './first-run';
import { IDENTITY_INBOX_NAME, readSealedJson, SESSION_KEY_NAME, SIGNER_KEY_NAME, writeDeviceKey, writeSealedJson } from './key-names';
import type { OutboxTransport } from './outbox-driver';
import type { ProfileRow } from './profiles';
import { childrenOnWire, familyFact, latestRecordEvent, nextRecord, signRecord, vaultConfigFact } from './records';
import { createRuntime, type ProfileSession } from './runtime';
import { CATCH_UP_EVERY_MS } from './runtime-live';
import type { RuntimePorts } from './runtime-ports';

// What happens to a family's record in the recovery situations a family meets (spec 02 §2 to §4, 04 §8, 05 §6 and §9). Real Core, crypto, Runtime and catch-up; the relay, the signer, the stores and the clock are stand-ins.

/** While `on`, a phone makes no copy of the record for a device it can't read the binding of, as the released version didn't. */
const before = vi.hoisted(() => ({ on: false }));
vi.mock('../core/sync/record-fanout', async (load) => {
  const actual = await load<typeof import('../core/sync/record-fanout')>();
  return { ...actual, stageRecordFanout: (deps: Parameters<typeof actual.stageRecordFanout>[0], o: Parameters<typeof actual.stageRecordFanout>[1]) => actual.stageRecordFanout(!before.on ? deps
    : { ...deps, snapshot: () => { const s = deps.snapshot(); return s && { ...s, ledger: { ...s.ledger, identityCuts: () => ['none'] } }; } }, o) };
});

/** While `on`, a phone holds a delivery that makes another configuration readable, as every version did before it ran the trial again. */
const holding = vi.hoisted(() => ({ on: false }));
vi.mock('../core/sync/device-epoch-settle', async (load) => {
  const actual = await load<typeof import('../core/sync/device-epoch-settle')>(), { EpochTrialHold } = await import('../core/sync/epoch-trial');
  return { ...actual, settleDeviceEpoch: async (args: Parameters<typeof actual.settleDeviceEpoch>[0]) => { if (holding.on) throw new EpochTrialHold('missing-proof'); return actual.settleDeviceEpoch(args); } };
});
/** While `on`, a phone fetches nothing for a key it only knows from a message about a new device, as every version did before. */
const deaf = vi.hoisted(() => ({ on: false }));
vi.mock('../core/sync/hello-keys', async (load) => {
  const actual = await load<typeof import('../core/sync/hello-keys')>();
  return { ...actual, noteHelloKey: (...args: Parameters<typeof actual.noteHelloKey>) => !deaf.on && actual.noteHelloKey(...args) };
});
/** While `on`, a phone writes a child's first configuration without waiting for one it can't count yet, as every version did before. */
const eager = vi.hoisted(() => ({ on: false }));
/** Whose phone doesn't answer a removal yet with a new epoch of the child's tiers (04 §6), and how often one was held back. */
const quiet = vi.hoisted(() => ({ person: null as string | null, times: 0 }));
vi.mock('./tier-rotation', async (load) => {
  const actual = await load<typeof import('./tier-rotation')>();
  return { ...actual, rotateForRemovals: async (f: Parameters<typeof actual.rotateForRemovals>[0], at?: Parameters<typeof actual.rotateForRemovals>[1]) => (f.person === quiet.person ? (quiet.times++, 0) : actual.rotateForRemovals(f, eager.on ? undefined : at)) };
});

const cleanup: (() => Promise<unknown>)[] = [];
/** Another new device's world, whose clock goes with the family's. */
const alongside: ReturnType<typeof familyWorld>[] = [];
afterEach(async () => { alongside.length = 0; before.on = false; holding.on = false; deaf.on = false; eager.on = false; quiet.person = null; quiet.times = 0; for (const close of cleanup.splice(0).reverse()) await close(); });

async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const end = performance.now() + 60_000;
  while (!(await check())) {
    if (performance.now() > end) throw new Error(`never became true: ${what}`);
    await setImmediate();
  }
}

type Net = 'up' | 'down' | 'slow';
/** One relay for the whole family. `asked` is every use of it by a reader, in order, beside what the test itself notes there. */
function familyRelay(nowMs: () => number) {
  const events: VerifiedEvent[] = [], log: string[] = [], sent: string[] = [];
  /** What each relay lost, and the relays that never answer, by address. */
  const lost = new Map<string, Set<string>>(), dead = new Set<string>();
  /** The relays that ask for a sign-in, with whether they then let the device in; each sign-in given; and the relays that refuse a person's own messages. */
  const asks = new Map<string, boolean>(), signedIn: { by: string; endpoint: string; for: string }[] = [], hidesInbox = new Set<string>();
  type Ask = ((input: { endpoint: string; challenge: string }, signal: AbortSignal) => Promise<{ kind: string; eventWire?: string }>) | undefined;
  const letIn = async (endpoint: string, what: string, ask: Ask, mine: boolean): Promise<boolean> => {
    if (!asks.has(endpoint)) return true;
    const answer = await ask?.({ endpoint, challenge: 'who is it' }, new AbortController().signal);
    if (answer?.kind !== 'signed') return false;
    if (mine) signedIn.push({ by: verifySignedEvent(JSON.parse(answer.eventWire!) as unknown)!.pubkey, endpoint, for: what });
    return asks.get(endpoint)!;
  };
  const refusedRead = { stop: { kind: 'unavailable', reason: 'auth-unavailable' }, receivedEvents: 0, receivedBytes: 0, deliveredEvents: 0, receivedFrames: 0, relayComplete: 'unverified' };
  let refusesNip77 = false, counters: 'refuses' | undefined, cutPages = 0;
  const relays = new Map<string, ReturnType<typeof fakeRelay>>();
  const at = (endpoint: string) => {
    const gone = lost.get(endpoint);
    const key = `${endpoint} ${refusesNip77}`;
    let made = relays.get(key);
    if (!made || gone) { made = fakeRelay(gone ? events.filter((e) => !gone.has(e.id)) : events, nowMs, { negentropy: refusesNip77 ? 'refuses' : 'answers', ...(counters ? { counters } : {}) }); if (!gone) relays.set(key, made); }
    return made.transport;
  };
  let net: Net = 'up';
  const waiting: (() => void)[] = [];
  const answers = (): Promise<void> => (net === 'slow' ? new Promise<void>((yes) => void waiting.push(yes)) : Promise.resolve());
  type Read = ReturnType<typeof fakeRelay>['transport']['receive'];
  const through = <F extends (...args: never[]) => ReturnType<Read>>(kind: string, read: F, mine: boolean, ask: (args: Parameters<F>) => Ask): F => ((...args: Parameters<F>) => {
    // The notices of removals are asked for before anything else (05 §6), and that question isn't one of the pages of what the family wrote.
    const name = kind === 'receive' && isNoticeFilter((args[0] as unknown as SyncQuery).filter) ? 'notices' : kind;
    if (mine) log.push(name);
    const endpoint = (args[0] as unknown as { endpoint: string }).endpoint;
    if (net === 'down' || dead.has(endpoint) || (name === 'receive' && cutPages > 0 && --cutPages === 0)) return { result: Promise.resolve({ stop: { kind: 'error', code: 'connection' }, receivedEvents: 0, receivedBytes: 0, deliveredEvents: 0, relayComplete: 'unverified' }), settled: Promise.resolve(), cancel() {} };
    const begun = answers().then(async () => (name === 'identity' ? !asks.has(endpoint) && !hidesInbox.has(endpoint) : await letIn(endpoint, name, ask(args), mine)) ? read(...args) : { result: Promise.resolve(refusedRead), settled: Promise.resolve(), cancel() {} } as never);
    return { result: begun.then((o) => o.result), settled: begun.then((o) => o.settled), cancel: () => void begun.then((o) => o.cancel()) };
  }) as unknown as F;
  /** The wraps addressed to a person, answered as the identity's own connection gets them. */
  const identity = (q: { filter: { '#p': readonly string[]; ids?: readonly string[]; since?: number; until?: number; limit: number } }, callbacks: { batch(sequence: number, wires: readonly string[]): Promise<unknown> }) => {
    const { since = 0, until = Infinity, ids, limit } = q.filter;
    const result = (async () => {
      const wires = events.filter((e) => e.kind === 1059 && e.tags.some((t) => t[0] === 'p' && q.filter['#p'].includes(t[1]!)) && (!ids || ids.includes(e.id)) && e.created_at >= since && e.created_at <= until)
        .sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1)).slice(0, limit).map(wireJson);
      if (wires.length > 0) await callbacks.batch(1, wires);
      return { stop: { kind: 'eose' as const }, receivedEvents: wires.length, receivedBytes: 0, deliveredEvents: wires.length, relayComplete: 'unverified' as const };
    })();
    return { result, settled: result.then(() => undefined), cancel() {} };
  };
  type Attached = { authenticate: NonNullable<Ask> } | undefined;
  const ofReader = (args: readonly unknown[]): Ask => { const c = args[1] as { authenticate(challenge: string, signal: AbortSignal): ReturnType<NonNullable<Ask>> }; return (i, s) => c.authenticate(i.challenge, s); };
  /** The lane's two owned channels for wraps, as the app's own transport has them: the device's, which signs in with its key where asked, and the identity's, which never signs in. */
  const publish = (role: 'device' | 'identity', attached: Attached, mine: boolean) => (input: { endpoint: { id: string }; payload: { kind: string; wire?: string } }) => {
    const endpoint = input.endpoint.id;
    const result = answers().then(async () => {
      if (net === 'down' || dead.has(endpoint)) return { kind: 'error', code: 'connection' };
      if (role === 'identity' ? asks.has(endpoint) : !(await letIn(endpoint, 'send', attached && ((i, s) => attached.authenticate(i, s)), mine))) return { kind: 'unavailable', reason: 'authorization-unavailable' };
      const event = verifySignedEvent(JSON.parse(input.payload.wire!) as unknown)!;
      if (!events.some((e) => e.id === event.id)) events.push(event);
      if (mine) log.push('sent');
      return { kind: 'accepted' };
    });
    return { result, settled: result.then(() => undefined) };
  };
  /** `mine`: the phone being restored, the only one whose uses are noted in `log` and `signedIn`. */
  const transport = (attached?: Attached, mine = false): OutboxTransport => ({
    ...{ beginFactPublication: publish('device', attached, mine), beginIdentityPublication: publish('identity', attached, mine) },
    async send(input) {
      if (net === 'down' || !(await letIn((input as unknown as { endpoint: string }).endpoint, 'send', attached && ((i, s) => attached.authenticate(i, s)), mine))) return { kind: 'error', code: 'connection' };
      if (mine) { sent.push(input.payload.kind); log.push('sent'); }
      if (input.payload.kind === 'event') {
        const event = verifySignedEvent(JSON.parse(input.payload.wire) as unknown)!;
        if (!events.some((e) => e.id === event.id)) events.push(event);
      }
      return { kind: 'accepted' };
    },
    pause() {}, close: async () => {}, subscribeConnection: () => () => {},
    ...{ receive: through('receive', ((q, c, x) => at(q.endpoint).receive(q, c, x)) as Read, mine, ofReader), negentropy: through('compare', ((q: { endpoint: string }, i: never, c: never, x: never) => at(q.endpoint).negentropy(q as never, i, c, x)) as never, mine, () => attached && ((i, s) => attached.authenticate(i, s))), receiveIdentity: through('identity', identity as unknown as Read, mine, () => undefined), live: fakeRelay(events, nowMs).transport.live },
  });
  // What matches is kept back, both what is here already and what comes, until `letGo`.
  const kept: VerifiedEvent[] = []; let keep: ((e: VerifiedEvent) => boolean) | null = null;
  events.push = (...more: VerifiedEvent[]) => { for (const e of more) if (!keep?.(e)) Array.prototype.push.call(events, e); else if (!kept.some((x) => x.id === e.id)) kept.push(e); return events.length; };
  const holdBack = (test: (e: VerifiedEvent) => boolean): void => { keep = test; for (let i = events.length - 1; i >= 0; i--) if (test(events[i]!)) kept.push(...events.splice(i, 1)); };
  const letGo = (): void => { keep = null; events.push(...kept.splice(0)); };
  return { holdBack, letGo, kept, events, log, sent, dead, lost, asks, signedIn, hidesInbox, /** `byCounter` false: nor does it answer a question by counter. */ pagesOnly(byCounter = true) { refusesNip77 = true; counters = byCounter ? undefined : 'refuses'; }, cutPage(n: number) { cutPages = n; }, has: (id: string) => events.some((e) => e.id === id), transport,
    set(next: Net) { net = next; if (next !== 'slow') for (const go of waiting.splice(0)) go(); } };
}

const entryItem = (n: number): string => n.toString(16).padStart(32, '0');
const entry = (owner: string, n: number) => ({ vaultOwner: owner, tierName: 'family' as const, content: { type: 'entry' as const, item: entryItem(n), op: 'create' as const, set: { date: '2026-01-01', mode: 'write', text: `entry ${n}` } } });

/** The next record version, signed by Mum, in the scenario's chain. */
function pushRecord(sc: ReturnType<typeof scenario>, change: (last: Record<string, unknown>) => Record<string, unknown>): void {
  const last = JSON.parse(sc.fx.recordEvents.at(-1)!.content) as Record<string, unknown>;
  sc.fx.recordEvents.push(sc.fx.signAs('mum', { kind: 4464, created_at: 1_700_000_000, tags: [], content: JSON.stringify({ ...last, ...change(last), version: (last['version'] as number) + 1 }) }));
}
function addGran(sc: ReturnType<typeof scenario>): void {
  const key = (hex: string) => ({ secretKey: fromHex(hex.repeat(32), 32), pubkey: getPublicKey(fromHex(hex.repeat(32), 32)) }), person = key('9a'), phone = key('9b');
  const vault = { owner: person.pubkey, vaultId: '9c'.repeat(16), root: '9d'.repeat(32), tiers: { private: '9e'.repeat(16), family: '9f'.repeat(16) } };
  Object.assign(sc.fx.people, { gran: { name: 'gran', key: person, pubkey: person.pubkey } }); Object.assign(sc.fx.devices, { granPhone: phone });
  Object.assign(sc.fx.ownerOfDevice, { granPhone: 'gran' }); Object.assign(sc.fx.vaults, { gran: vault });
  pushRecord(sc, (last) => ({ guardians: [...(last['guardians'] as unknown[]), { pubkey: person.pubkey, name: 'Gran', colour: 'red' }],
    vaults: [...(last['vaults'] as unknown[]), { pubkey: person.pubkey, vault_id: vault.vaultId, root_fp: rootFingerprint(vault.root), root_n: 1, tiers: vault.tiers }] }));
  pushRecord(sc, (last) => ({ devices: { ...(last['devices'] as object), [person.pubkey]: [phone.pubkey] } }));
  sc.selfBind('granPhone' as 'dadPhone', 3);
}

/** Mum's phone and Dad's phone, each its own device in sync mode over one relay, and a new device (`w`) with only Mum's signer. Mum manages the family. */
type Adult = 'mum' | 'dad' | 'gran';
const PHONE = { mum: 'mumPhone', dad: 'dadPhone', gran: 'granPhone' } as const;
/** `who`: the parent whose phone is lost and restored (Mum unless said). `third`: a third guardian, Gran, with a phone of her own. `seed`: what the family did before all this. */
/** `kids`: whose phone set up the children's devices (Mum's unless said). `joins`: Gran's phone starts without the other parents' keys. */
async function family(o: { who?: 'mum' | 'dad'; third?: boolean; kids?: 'mum' | 'dad'; joins?: boolean; /** A second device of Dad's, bound and listed. */ dadLaptop?: DeviceKey; seed?: (sc: ReturnType<typeof scenario>) => void } = {}) {
  const sc = scenario(o.dadLaptop ? { dadLaptop: { key: o.dadLaptop, owner: 'dad' } } : {});
  sc.selfBind('mumPhone'); sc.selfBind('dadPhone');
  for (const d of ['samPhone', 'tabletSam', 'tabletAda'] as const) sc.bindChild(o.kids === 'dad' ? 'dadPhone' : 'mumPhone', d);
  if (o.third) addGran(sc);
  if (o.dadLaptop) {
    sc.bindChild('dadPhone', o.dadLaptop);
    const last = JSON.parse(sc.fx.recordEvents.at(-1)!.content) as { version: number; devices: Record<string, string[]> }, his = sc.fx.people.dad.pubkey;
    sc.fx.recordEvents.push(sc.fx.signAs('mum', { kind: 4464, created_at: 1_700_000_100, tags: [], content: JSON.stringify({ ...last, version: last.version + 1, devices: { ...last.devices, [his]: [...new Set([...(last.devices[his] ?? []), sc.fx.devices.dadPhone.pubkey, o.dadLaptop.pubkey])] } }) }));
  }
  o.seed?.(sc);
  // The family record travels as `family` facts too (06 §4), as a real family's does.
  for (const ev of sc.fx.recordEvents) sc.fact('mumPhone', 'mum', 'family', familyFact(ev).content);
  sc.batch('mumPhone');
  const { mum, dad } = sc.fx.people, me = sc.fx.people[o.who ?? 'mum'], other = o.who === 'dad' ? mum : dad;
  const w = familyWorld({ identity: me.key, outboxEndpoints: browserEndpointCodec });
  const relay = familyRelay(() => w.clock.nowMs());
  relay.events.push(...sc.events);
  const errors: unknown[] = [];
  /** The children's devices the restore asked about (02 §2), once each. Here the answer is that they go with the lost phone; child-phone-kept.test.ts has the phones that stay. */
  const kidsAsked: string[] = [], open = w.open;
  w.open = async (...a) => { const s = await open(...a); s.subscribe(() => { const x = readRestoreWait(stopOf(s)); if (x?.kind === 'child' && !kidsAsked.includes(x.device)) { kidsAsked.push(x.device); void goOnWithRestore(s, { db: w.db }, { ...x, remove: true }); } }); return s; };

  async function phone(name: Adult) {
    const person = sc.fx.people[name as 'mum'], key = sc.fx.devices[PHONE[name] as 'mumPhone'], store = memoryStore(), keys = memoryKeyStore(), db = memoryDeviceDb(), env = fakeEnv();
    const rng = insecureSeededRng(`recovery ${name}`), own = [sc.fx.vaults[name as 'mum'], ...(name === 'gran' ? [] : [sc.fx.vaults.sam, sc.fx.vaults.ada])];
    for (const v of own) await keys.put(rootKeyName(v.vaultId, rootFingerprint(v.root)), fromHex(v.root, 32));
    // The other parent's family tier is read with the epoch key they gave (04 §5), never with their root.
    for (const adult of ['mum', 'dad', ...(o.third ? ['gran'] : [])].filter((x) => x !== name && !(name === 'gran' && o.joins))) {
      const other = sc.fx.vaults[adult as 'mum'], tier = other.tiers.family!, epoch = epochId(1, other.root);
      await keys.put(epochKeyName(tier, epoch), tierKey(other.root, epoch, tier));
      await keys.put(epochIndexName(tier), utf8(JSON.stringify([epoch])));
    }
    await writeDeviceKey(keys, key);
    await keys.put(SIGNER_KEY_NAME, utf8('bunker://' + 'ab'.repeat(32) + '?relay=wss%3A%2F%2Frelay.primal.net'));
    await keys.put(SESSION_KEY_NAME, utf8(({ mum: '7a', dad: '7b', gran: '7c' })[name].repeat(32)));
    const rowOf = (e: VerifiedEvent, authored: boolean) => { const t = readFactTags(e); return { id: e.id, wire: wireJson(e), kind: e.kind, author: e.pubkey, v: t?.tierId ?? null, c: t?.counter ?? null, authored, storedAt: 0 }; };
    const locks = own.map((v) => buildRootLock({ device: key, recipient: person.pubkey, vaultId: v.vaultId, root: v.root, rng, clock: w.clock }));
    await store.commit({ events: { put: [...sc.events.map((e) => rowOf(e, e.pubkey === key.pubkey)), ...locks.map((e) => rowOf(e, false))] },
      meta: await sealedMeta(keys, { [META.anchor]: mum.pubkey, [META.familyId]: sc.fx.familyId, [META.records]: JSON.stringify(sc.fx.recordEvents.map(wireJson)),
        [META.counter]: String(Math.max(...sc.events.filter((e) => e.pubkey === key.pubkey).map((e) => readFactTags(e)!.counter))) }) });
    const row = await db.addProfile({ id: ({ mum: 'a', dad: 'd', gran: 'e' })[name].repeat(32), person: person.pubkey, device: key.pubkey, role: 'guardian', name, colour: 'blue', lock: 'none', lockRequired: false, setup: null, familyId: sc.fx.familyId, anchor: mum.pubkey, createdAt: 1 });
    const ports: RuntimePorts = { db, locks: inProcessLocks(), clock: w.clock, timers: w.clock, rng, env, writerChannel: channelHub().endpoint(), style: { set: () => undefined }, outboxEndpoints: browserEndpointCodec,
      loadOutboxTransport: async (attached) => relay.transport(attached) as never, openStore: async () => store, keyStoreFor: () => sessionKeys(keys), reconnectSigner: async () => fakeSigner({ key: person.key, clock: w.clock }),
      openChildKeyStore: async () => { throw new Error('no child profiles here'); }, onError: (e) => errors.push(e) };
    const runtime = createRuntime(ports);
    const opened = await runtime.openProfile(row);
    if (!opened.ok) throw new Error(opened.reason);
    cleanup.push(() => runtime.closeProfile());
    await opened.session.ready();
    return { session: opened.session, store, runtime, key, row, keys };
  }
  /** Runs before each request the new phone's signer answers; may throw, as a signer that doesn't answer does. */
  const signer: { on: ((what: 'sign' | 'decrypt', kind: number) => Promise<void>) | null; wrapped: boolean } = { on: null, wrapped: false };
  return { sc, mum, dad, me, other, who: o.who ?? 'mum' as const, w, relay, errors, kidsAsked, phone, signer };
}
type Family = Awaited<ReturnType<typeof family>>;

async function save(session: ProfileSession, owner: string, from: number, to: number): Promise<string[]> {
  const ids: string[] = [];
  for (let n = from; n <= to; n++) {
    const r = await session.fathom().save(entry(owner, n));
    if (!r.ok) throw new Error(`save refused: ${JSON.stringify(r)}`);
    ids.push(r.event.id);
  }
  return ids;
}
const statusOf = (s: ProfileSession, id: string): string => { const st = s.snapshot()!.ledger.status.get(id); return st === undefined ? 'not held' : st.kind === 'refused' ? `refused: ${st.reason}` : st.kind; };
const shown = (s: ProfileSession, from: number, to: number): number => Array.from({ length: to - from + 1 }, (_, i) => entryItem(from + i)).filter((item) => [...s.snapshot()!.model.items.values()].some((x) => x.item === item)).length;

/** Mum exports, then writes ten more entries, five a later batch covers and five none does; all of it reaches the relay and Dad's phone. Then her phone is gone. */
async function exportedThenWroteTen(f: Family, between?: (old: ProfileSession, other: ProfileSession) => Promise<unknown>, o: { later?: (old: ProfileSession) => Promise<unknown>; tail?: (old: ProfileSession) => Promise<unknown> } = {}) {
  const old = await f.phone(f.who), dad = await f.phone(f.who === 'mum' ? 'dad' : 'mum');
  await save(old.session, f.me.pubkey, 1, 3);
  await old.session.settled();
  const made = await old.session.withHost((host) => makeExport(host, { clock: f.w.clock, rng: f.w.rng, app: 'fathom test' }));
  if (!made.ok) throw new Error(made.reason);
  const chain = () => old.session.snapshot()!.ledger.chainFor(old.key.pubkey, f.me.pubkey);
  const batchesInFile = chain().length, inFile = new Set((await old.store.events()).map((e) => e.id));
  await between?.(old.session, dad.session);
  const batched = await save(old.session, f.me.pubkey, 11, 15);
  await f.w.clock.advance(86_400_000 + 60_000);
  await until(() => chain().length > batchesInFile, 'a later batch');
  await o.later?.(old.session);
  const loose = await save(old.session, f.me.pubkey, 16, 20);
  await o.tail?.(old.session);
  await old.session.settled();
  const counterOf = (id: string) => old.session.snapshot()!.ledger.facts.get(id)!.counter;
  expect(batched.every((id) => counterOf(id) <= chain().at(-1)!.range[1])).toBe(true);
  // Where `between` moves the clock, the daily batch may fall after these five and cover them too.
  if (!between) expect(loose.every((id) => counterOf(id) > chain().at(-1)!.range[1])).toBe(true);
  const last = Math.max(...[...old.session.snapshot()!.ledger.facts.values()].filter((x) => x.author === old.key.pubkey).map((x) => x.counter));
  // Closing the app signs one more batch, over the five, and it may sign it by itself before that: this phone was lost before that one left it. So it is kept from the relay from here on. Taken off afterwards, the
  // other phone may have read it already, and whatever a test then writes as the lost phone uses that batch's counter a second time, which the other phone refuses.
  f.relay.holdBack((e) => e.kind === 4460 && e.pubkey === old.key.pubkey && readFactTags(e)!.counter > last);
  const ten = [...batched, ...loose];
  await until(async () => (await old.store.events()).filter((r) => r.authored && r.kind === 4460 && r.c! <= last).every((r) => f.relay.has(r.id)) || (await f.w.clock.advance(1000), false), 'everything of the old phone on the relay');
  let turns = 0;
  await until(async () => { if (++turns % 400 === 1) await f.w.clock.advance(60_000); return ten.every((id) => statusOf(dad.session, id) === 'accepted'); }, 'the ten accepted on the other phone');
  await old.runtime.closeProfile(); f.relay.kept.splice(0); f.relay.letGo();
  return { file: made.bytes, ten, batched, loose, old, dad, batchesInFile, inFile };
}

/** The new device: Mum signs in, says she used Fathom before, and restores the file. Its recovery has not run yet. */
async function restored(f: Family, file: Uint8Array, stop?: string, carryOn = false) {
  const { w, relay } = f;
  w.main.ports.loadOutboxTransport = async (attached) => { relay.log.push('relay opened'); return relay.transport(attached, true) as never; };
  relay.log.length = 0;
  if (f.signer.on && !f.signer.wrapped) {
    f.signer.wrapped = true;
    const plain = w.main.ports.reconnectSigner;
    w.main.ports.reconnectSigner = async (...args) => {
      const s = await plain(...args);
      return { ...s, pubkey: s.pubkey, signEvent: async (t: Parameters<typeof s.signEvent>[0]) => { await f.signer.on?.('sign', t.kind); return s.signEvent(t); }, nip44: { encrypt: s.nip44.encrypt.bind(s.nip44), decrypt: async (...a: Parameters<typeof s.nip44.decrypt>) => { await f.signer.on?.('decrypt', 0); return s.nip44.decrypt(...a); } } } as typeof s;
    };
  }
  let id = (await w.db.profiles())[0]?.id;
  if (!carryOn) {
    const r = await signIn(w.signInPorts, { onUri: () => undefined });
    if (!r.ok) throw new Error(r.reason);
    id = r.profile.id;
    await answerUsedBefore(w.db, id, true);
  }
  const before = (await w.db.profile(id!))!;
  // Closed after the setup was `done`: the open profile only has its recovery left.
  const out = carryOn && before.familyId !== undefined ? { ok: true as const, profile: before, damaged: 0 } : await restoreFromFile(before, file, { db: w.db, locks: w.locks, clock: w.clock, rng: w.rng, keyStoreFor: w.keyStoreFor, openStore: w.familyPorts.openStore, deleteStore: w.familyPorts.deleteStore, reconnectSigner: w.main.ports.reconnectSigner, onError: (e) => w.errors.push(e), checkpoint: (at) => { if (at === stop) throw new Error('closed here'); } },
    { confirmAnchor: async () => true, deviceLabel: 'New phone', platform: 'web' });
  if (stop !== undefined) throw new Error(out.ok ? 'not stopped' : 'closed here');
  if (!out.ok) throw new Error(JSON.stringify(out));
  const session = await w.open(w.main.runtime, out.profile);
  cleanup.push(() => w.main.runtime.closeProfile());
  return { session, row: out.profile, out };
}
const stopOf = (session: ProfileSession): string | undefined => session.state().scheduler.waiting.find((x) => x.what === RECOVERY_ID)?.detail;
/** What the banner would say the restore waits for; null while nothing needs the person. The questions about the children's devices are answered as they come (`family`). */
const waitOf = (session: ProfileSession): Exclude<RestoreWait, { kind: 'child' }> | null => { const w = readRestoreWait(stopOf(session)); return w?.kind === 'child' ? null : w; };
const wake = (f: Family) => ({ db: f.w.db, clock: f.w.clock, rng: f.w.rng, onError: (e: unknown) => void f.w.errors.push(e), checkpoint: (at: string) => void (at === 'after-effect:recovered' && f.relay.log.push('old phone cut')) });
/** Runs the recovery until it asks the person something. */
async function untilAsked(f: Family, session: ProfileSession, kind: string): Promise<NonNullable<ReturnType<typeof waitOf>>> {
  let turns = 0;
  await until(async () => { if (++turns % 100 === 0) await f.w.clock.advance(30_000); return waitOf(session)?.kind === kind; }, `asked about ${kind}`).catch((e: unknown) => { throw new Error(`${String(e)} ${JSON.stringify(session.state().scheduler)} ${f.w.errors.map(String).join(';')}`); });
  return waitOf(session)!;
}
async function finishRecovery(f: Family, session: ProfileSession, row: ProfileRow, begun = false): Promise<void> {
  const { w, relay } = f;
  if (!begun) expect(await resumeRecovery(session, { db: w.db, clock: w.clock, onError: (e) => w.errors.push(e), checkpoint: (at) => void (at === 'after-effect:recovered' && relay.log.push('old phone cut')) })).toBe(true);
  let turns = 0;
  await until(async () => {
    if ((await w.db.setting(restoreRecoverKey(row.id))) === null) return true;
    if (++turns % 200 === 0) await w.clock.advance(10_000); // a request nobody answered is asked again on a later tick
    return false;
  }, 'the recovery finished').catch((e: unknown) => {
    throw new Error(`${String(e)}: ${JSON.stringify(session.state().scheduler)} ${w.errors.map(String).join('; ')}`);
  });
}

/** Lets the live lane's catch-up run: its passes are five minutes apart, so a relay that comes back late is read on the next one. */
async function catchUp(f: Family, done: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 6 && !done(); i++) {
    await f.w.clock.advance(300_000);
    for (let k = 0; k < 200 && !done(); k++) await setImmediate();
  }
  await until(done, what);
}
/** Turns the loop, a minute of the clock at a time, until `done`. */
async function catchUpTurns(f: Family, done: () => boolean | Promise<boolean>, what: string): Promise<void> {
  let turns = 0;
  await until(async () => { if (++turns % 100 === 0) await f.w.clock.advance(60_000); return done(); }, what);
}
const factsOn = (f: Family): unknown[] => f.relay.events.filter((e) => e.kind === 4460).map((e) => JSON.parse(wireJson(e)) as unknown);
/** Lets both phones run until `done`, over the relay alone: nothing is handed to either. False when it doesn't come in some hours of the clock. */
/** Rounds of five minutes, a minute at a time: a phone that hasn't read the family's facts yet looks each minute, and the relay takes a look that a longer step falls into for one that timed out. */
async function inTime(f: Family, done: () => boolean, rounds = 40): Promise<boolean> {
  for (let i = 0; i < rounds * 5 && !done(); i++) {
    await f.w.clock.advance(60_000); for (const w of alongside) if (w !== f.w) await w.clock.advance(60_000);
    for (let k = 0; k < 200 && !done(); k++) await setImmediate();
  }
  return done();
}
let next = 1000;
/** Each parent writes an entry the other's phone then has, readable and on screen: what each holds of the other's, as [on the other parent's phone, on the restored one]. */
async function bothWays(f: Family, dad: ProfileSession, session: ProfileSession, rounds?: number): Promise<string[]> {
  const n = (next += 2), [hers] = await save(session, session.profile.person, n, n), [his] = await save(dad, dad.profile.person, n + 1, n + 1);
  await inTime(f, () => statusOf(dad, hers!) === 'accepted' && statusOf(session, his!) === 'accepted', rounds);
  return [[dad, hers!, n], [session, his!, n + 1]].map(([s, id, k]) => `${statusOf(s as ProfileSession, id as string)}, ${shown(s as ProfileSession, k as number, k as number)} shown`);
}
const BOTH_WAYS = ['accepted, 1 shown', 'accepted, 1 shown'];
/** The other parent's phone learns that the old phone is gone, from the relay alone. */
async function told(f: Family, lost: Awaited<ReturnType<typeof exportedThenWroteTen>>): Promise<void> {
  expect(await inTime(f, () => lost.dad.session.snapshot()!.ledger.devices.get(lost.old.key.pubkey)?.by === 'identity'), 'the other phone knows the old one is gone').toBe(true);
}
const all = (ids: readonly string[], status: string): string[] => ids.map(() => status);
const statuses = (s: ProfileSession, ids: readonly string[]): string[] => ids.map((id) => statusOf(s, id));

const NEWER = 'the ten kept';
const bothKeep = async (f: Family, lost: Awaited<ReturnType<typeof exportedThenWroteTen>>, session: ProfileSession): Promise<void> => {
  expect(statuses(session, lost.ten), NEWER).toEqual(all(lost.ten, 'accepted'));
  await told(f, lost);
  expect(await bothWays(f, lost.dad.session, session)).toEqual(BOTH_WAYS);
  await inTime(f, () => statuses(lost.dad.session, lost.ten).every((x) => x === 'accepted'));
  expect(statuses(lost.dad.session, lost.ten)).toEqual(all(lost.ten, 'accepted'));
  expect([shown(session, 1, 3), shown(session, 11, 20), shown(lost.dad.session, 11, 20)]).toEqual([3, 10, 10]);
  expect(cutAway(session.snapshot(), f.mum.pubkey)).toEqual([]);
};
/** Writes the family's next record from the old phone, as a change made after the export. */
async function changeRecord(f: Family, session: ProfileSession, change: Parameters<typeof nextRecord>[1]): Promise<void> {
  const head = f.sc.fx.recordEvents.at(-1)!, ev = await signRecord(fakeSigner({ key: f.mum.key, clock: f.w.clock }), nextRecord(head, change), f.w.clock.nowSeconds());
  const saved = await session.fathom().saveMany([familyFact(ev)]);
  if (!saved.ok) throw new Error(JSON.stringify(saved));
}

describe('A. sync on, an older backup, and ten newer entries on the relay (02 §2 case 2, 05 §6, 05 §9)', { timeout: 120_000 }, () => {
  it.each([['compared', false], ['paged', true]] as const)('reads a reachable relay (%s) before it cuts the old phone, sends nothing until then, and keeps the ten on both phones', async (_name, paged) => {
    const f = await family();
    const lost = await exportedThenWroteTen(f);
    if (paged) f.relay.pagesOnly();
    f.relay.sent.length = 0;
    const { session, row } = await restored(f, lost.file);
    const asked: unknown[] = [];
    session.subscribe(() => { const x = waitOf(session); if (x) asked.push(x); });
    await finishRecovery(f, session, row);
    expect(f.relay.log).toContain(paged ? 'receive' : 'compare');
    expect(f.relay.log.indexOf('old phone cut')).toBeGreaterThan(f.relay.log.indexOf(paged ? 'receive' : 'compare'));
    expect(f.relay.log.slice(0, f.relay.log.indexOf('old phone cut'))).not.toContain('sent');
    expect(asked).toEqual([]);
    await bothKeep(f, lost, session);
    expect([f.errors, f.w.errors]).toEqual([[], []]);
  });

  it.each([['down'], ['slow']] as const)('waits while the relay is %s, cuts and saves nothing however long it is, names the relay, and keeps the ten once it answers', async (net) => {
    const f = await family();
    const lost = await exportedThenWroteTen(f);
    f.relay.set(net);
    const { session, row } = await restored(f, lost.file);
    await resumeRecovery(session, wake(f));
    expect(await untilAsked(f, session, 'relays')).toEqual({ kind: 'relays', relays: [expect.stringContaining('relay.example')], managing: true, others: true });
    for (let i = 0; i < 20; i++) await f.w.clock.advance(3_600_000);
    expect(f.relay.log).not.toContain('old phone cut');
    expect(f.relay.log).not.toContain('sent');
    expect((await session.withHost((h) => h.store.events())).filter((e) => e.authored)).toEqual([]);
    f.relay.set('up');
    await finishRecovery(f, session, row, true);
    await bothKeep(f, lost, session);
  });

  it('goes on with every relay gone only after a yes, which closing the app does not undo, and then cuts what only the relay had', async () => {
    const f = await family();
    const lost = await exportedThenWroteTen(f);
    f.relay.set('down');
    const { session, row } = await restored(f, lost.file);
    await resumeRecovery(session, wake(f));
    const wait = await untilAsked(f, session, 'relays');
    expect(await goOnWithRestore(session, { db: f.w.db }, wait)).toBe(true);
    await f.w.main.runtime.closeProfile();
    const again = await f.w.open(f.w.main.runtime, (await f.w.db.profile(row.id))!);
    await finishRecovery(f, again, row);
    f.relay.set('up');
    await catchUp(f, () => statuses(again, lost.ten).every((x) => x !== 'not held'), 'the ten reached the new phone');
    expect(statuses(again, lost.ten)).toEqual(all(lost.ten, 'beyond-cut'));
  });

  it('a read that ends half-way through a page is not a finished one: the next pass goes on, and the ten are kept', async () => {
    const f = await family();
    const lost = await exportedThenWroteTen(f);
    f.relay.pagesOnly();
    f.relay.cutPage(1);
    const { session, row } = await restored(f, lost.file);
    await resumeRecovery(session, wake(f));
    await untilAsked(f, session, 'relays');
    expect(f.relay.log).not.toContain('old phone cut');
    await finishRecovery(f, session, row, true);
    await bothKeep(f, lost, session);
  });

  it('more entries in one second than a page holds: a paged relay gives them all before anything is asked or cut', async () => {
    const f = await family(), lost = await exportedThenWroteTen(f, undefined, { tail: (s) => save(s, f.mum.pubkey, 100, 144) });
    f.relay.pagesOnly();
    const { session, row } = await restored(f, lost.file), asked: unknown[] = [];
    // On a busy machine the clock here outruns the reading, and then it says that it is still at it.
    session.subscribe(() => { const x = waitOf(session); if (x && (x.kind !== 'relays' || x.part)) asked.push([x, shown(session, 100, 144)]); });
    await finishRecovery(f, session, row);
    expect([asked, shown(session, 100, 144)]).toEqual([[], 45]);
    await bothKeep(f, lost, session);
  });

  it('and one that can\'t give them all is never said to be read: it says that some may be missing, cuts nothing until a yes, and goes on after it', async () => {
    const f = await family(), lost = await exportedThenWroteTen(f, undefined, { tail: (s) => save(s, f.mum.pubkey, 100, 144) });
    f.relay.pagesOnly(false);
    const { session, row } = await restored(f, lost.file);
    await resumeRecovery(session, wake(f));
    const wait = await untilAsked(f, session, 'relays');
    expect(wait).toMatchObject({ relays: [expect.stringContaining('relay.example')], part: true });
    expect(finishingView(session.state().scheduler.waiting.find((x) => x.what === RECOVERY_ID))).toMatchObject({ id: 'restore.finishing.part' });
    for (let i = 0; i < 20; i++) await f.w.clock.advance(3_600_000);
    expect(f.relay.log).not.toContain('old phone cut');
    expect(await goOnWithRestore(session, { db: f.w.db }, wait)).toBe(true);
    for (let i = 0; i < 3 && waitOf(session)?.kind !== 'missing'; i++) await f.w.clock.advance(60_000);
    const holes = waitOf(session); if (holes) await goOnWithRestore(session, { db: f.w.db }, holes);
    await finishRecovery(f, session, row, true);
  });

  it('more entries than one comparison fetches: it compares again until it has them all, and asks nothing', async () => {
    const f = await family(), lost = await exportedThenWroteTen(f, undefined, { tail: (s) => save(s, f.mum.pubkey, 100, 259) });
    const { session, row } = await restored(f, lost.file), asked: unknown[] = [];
    session.subscribe(() => { const x = waitOf(session); if (x && (x.kind !== 'relays' || x.part)) asked.push(x); });
    await finishRecovery(f, session, row);
    expect([asked, shown(session, 100, 259)]).toEqual([[], 160]);
  });

  it('asks the relay a newer record names as well, and waits for it alone when it is dead', async () => {
    const f = await family();
    const old = 'wss://relay.example', second = 'wss://second.example';
    const lost = await exportedThenWroteTen(f, (s) => changeRecord(f, s, { storage: { mode: 2, relays: [old, second], media: ['https://media.example'] } } as never));
    f.relay.dead.add(second);
    const { session, row } = await restored(f, lost.file);
    await resumeRecovery(session, wake(f));
    const wait = await untilAsked(f, session, 'relays');
    expect(wait).toMatchObject({ relays: [expect.stringContaining('second.example')] });
    expect(session.snapshot()!.records.at(-1)!.storage).toMatchObject({ relays: [old, second] });
    expect(await goOnWithRestore(session, { db: f.w.db }, wait)).toBe(true);
    await finishRecovery(f, session, row, true);
    await bothKeep(f, lost, session);
    // The managing guardian's own new version stands on the newer record, not on the file's.
    expect(session.snapshot()!.records.at(-1)!.storage).toMatchObject({ relays: [old, second] });
  });

  it.each([['compared', false], ['paged', true]] as const)('reads a relay that asks for a sign-in (%s) with the new device\'s own key, asks nothing, sends it nothing before the cut, and keeps the ten', async (_name, paged) => {
    const f = await family();
    const lost = await exportedThenWroteTen(f);
    if (paged) f.relay.pagesOnly();
    f.relay.asks.set('wss://relay.example', true);
    const { session, row } = await restored(f, lost.file);
    const me = await session.withHost(async (h) => h.device.pubkey);
    const asked: unknown[] = [];
    session.subscribe(() => { const x = waitOf(session); if (x) asked.push(x); });
    // The messages to the person's identity are asked for with no sign-in, ever, and that relay refuses them: nothing that was read needs one.
    await finishRecovery(f, session, row);
    expect(asked).toEqual([]);
    expect(f.relay.log.slice(0, f.relay.log.indexOf('old phone cut'))).not.toContain('sent');
    expect(f.relay.signedIn.length).toBeGreaterThan(0);
    expect(f.relay.signedIn.every((x) => x.by === me && x.for !== 'identity')).toBe(true);
    await bothKeep(f, lost, session);
  });

  it('a relay that asks for a sign-in and then still refuses is asked about like one that could not be read', async () => {
    const f = await family();
    const lost = await exportedThenWroteTen(f);
    f.relay.asks.set('wss://relay.example', false);
    const { session } = await restored(f, lost.file);
    await resumeRecovery(session, wake(f));
    expect(await untilAsked(f, session, 'relays')).toMatchObject({ relays: [expect.stringContaining('relay.example')] });
    expect(f.relay.log).not.toContain('old phone cut');
    expect(statuses(session, lost.ten)).toEqual(all(lost.ten, 'not held'));
  });

  it('a relay that gives the facts but refuses the messages to the identity is read through, the other parent\'s unreadable entries or not', async () => {
    const f = await family(), lost = await exportedThenWroteTen(f), theirs = await save(lost.dad.session, f.dad.pubkey, 70, 70);
    expect(await inTime(f, () => f.relay.has(theirs[0]!))).toBe(true);
    f.relay.hidesInbox.add('wss://relay.example');
    const { session, row } = await restored(f, lost.file);
    const asked: unknown[] = [];
    session.subscribe(() => { const x = waitOf(session); if (x) asked.push(x); });
    await finishRecovery(f, session, row);
    expect(asked).toEqual([]);
    f.relay.hidesInbox.clear();
    await bothKeep(f, lost, session);
  });

  it('but not while an old entry is under a root that only such a message brings: it names the relay, and goes on by itself once it answers', async () => {
    const f = await family();
    const lost = await exportedThenWroteTen(f, undefined, { later: async (s) => { await newRootOf(f, s); await put(s, { ...entry(f.mum.pubkey, 31), tierName: 'private' }); } });
    f.relay.hidesInbox.add('wss://relay.example');
    const { session, row } = await restored(f, lost.file);
    await resumeRecovery(session, wake(f));
    const wait = await untilAsked(f, session, 'relays');
    expect(wait).toMatchObject({ relays: [expect.stringContaining('relay.example')] });
    expect(f.relay.log).not.toContain('old phone cut');
    f.relay.hidesInbox.clear();
    await finishRecovery(f, session, row, true);
    await bothKeep(f, lost, session);
  });

  it('a relay that lost some of it: says how many are known to be missing; the other phone\'s Check and repair puts them back, and Try again keeps them', async () => {
    const f = await family();
    const lost = await exportedThenWroteTen(f);
    const at = lost.dad.session.syncStatus() && (await lost.dad.session.fathom().outbox().read()).configuration.relays[0]!.id;
    const gone = lost.ten.slice(5, 8);
    for (const id of gone) f.relay.events.splice(f.relay.events.findIndex((e) => e.id === id), 1);
    expect(at).toContain('relay.example');
    const { session, row } = await restored(f, lost.file);
    await resumeRecovery(session, wake(f));
    expect(await untilAsked(f, session, 'missing')).toEqual({ kind: 'missing', count: 3, unsure: false, others: true });
    expect(f.relay.log).not.toContain('old phone cut');
    let repairing = true;
    const repaired = repairNow(lost.dad.session, new AbortController().signal).finally(() => { repairing = false; });
    while (repairing) await setImmediate();
    // The lost phone's facts are not in this phone's queue until the press puts them there; its publish lane then sends them.
    expect(await repaired).toMatchObject({ relays: 1, checked: 1, endedEarly: false });
    let turns = 0;
    await until(async () => { if (++turns % 100 === 0) await f.w.clock.advance(1000); return gone.every((id) => f.relay.has(id)); }, 'the relay got them back from the other phone after one press');
    session.retry();
    await finishRecovery(f, session, row, true);
    await bothKeep(f, lost, session);
  });

  it('what arrives while the signer is asked moves the cut on, and the closing batches follow the old phone\'s own later batch', async () => {
    const f = await family();
    const lost = await exportedThenWroteTen(f);
    f.relay.set('down');
    const { session, row } = await restored(f, lost.file);
    const asleep = () => Promise.reject(Object.assign(new Error('no answer'), { name: 'TimeoutError' }));
    const first = await session.fathom().recover({ pubkey: f.mum.pubkey, signEvent: asleep, nip44: { encrypt: asleep, decrypt: asleep } }, { label: 'New phone', platform: 'web', replaces: [lost.old.key.pubkey] });
    expect(first).toEqual({ ok: false, reason: 'waiting-for-signer' });
    f.relay.set('up');
    await finishRecovery(f, session, row);
    await bothKeep(f, lost, session);
    const chain = session.snapshot()!.ledger.chainFor(lost.old.key.pubkey, f.mum.pubkey);
    expect(chain.length).toBe(lost.batchesInFile + 2); // the old phone's later batch, then the one closing batch
  });

  it('ends though more keeps arriving at every request: the person is asked, and on a yes the cut stands', async () => {
    const f = await family();
    const lost = await exportedThenWroteTen(f);
    f.relay.set('down'); // the test hands over each fact itself
    const { session } = await restored(f, lost.file);
    const facts = factsOn(f) as { id: string }[], drip = lost.loose.map((id) => facts.find((x) => x.id === id)!);
    await session.fathom().receive(facts.filter((x) => !lost.loose.includes(x.id)));
    const person = fakeSigner({ key: f.mum.key, clock: f.w.clock });
    const dripping = { pubkey: f.mum.pubkey, nip44: person.nip44, signEvent: async (t: Parameters<typeof person.signEvent>[0]) => { const next = drip.shift(); if (next) await session.fathom().receive([next]); return person.signEvent(t); } };
    const opts = { label: 'New phone', platform: 'web', replaces: [lost.old.key.pubkey] };
    expect(await session.fathom().recover(dripping, opts)).toEqual({ ok: false, reason: 'waiting-for-signer', moved: true });
    expect(await session.fathom().recover(dripping, { ...opts, dropLater: true })).toMatchObject({ ok: true });
  });

  it.each(['after-persist:importing', 'after-persist:imported', 'after-persist:recover-note', 'after-persist:done'])('the app closed at %s: the restore goes on from there and keeps the ten', async (stop) => {
    const f = await family();
    const lost = await exportedThenWroteTen(f);
    await expect(restored(f, lost.file, stop)).rejects.toThrow('closed here');
    const { session, row } = await restored(f, lost.file, undefined, true);
    await finishRecovery(f, session, row);
    await bothKeep(f, lost, session);
  });

  it('with nothing newer on the relay it asks nothing and finishes', async () => {
    const f = await family();
    const lost = await exportedThenWroteTen(f);
    for (const id of lost.ten) f.relay.events.splice(f.relay.events.findIndex((e) => e.id === id), 1);
    const later = new Set(f.relay.events.filter((e) => e.kind === 4460 && e.pubkey === lost.old.key.pubkey && !lost.inFile.has(e.id)).map((e) => e.id));
    for (const id of later) f.relay.events.splice(f.relay.events.findIndex((e) => e.id === id), 1);
    const { session, row } = await restored(f, lost.file);
    const asked: unknown[] = [];
    session.subscribe(() => { const x = waitOf(session); if (x) asked.push(x); });
    const from = f.w.clock.nowSeconds();
    await finishRecovery(f, session, row);
    expect(asked).toEqual([]);
    // Nothing but whether the children still use the devices the lost phone had set up for them, once each.
    expect([...f.kidsAsked].sort()).toEqual([f.sc.fx.devices.samPhone, f.sc.fx.devices.tabletSam, f.sc.fx.devices.tabletAda].map((d) => d.pubkey).sort());
    expect(f.w.clock.nowSeconds() - from).toBeLessThan(180);
  });
});

describe('A2. the person had a second device when the backup was made (02 §2)', { timeout: 180_000 }, () => {
  const second = () => newDeviceKey(insecureSeededRng('second device'));
  const by = (s: ProfileSession, device: string) => s.snapshot()!.ledger.devices.get(device)?.by;
  it('and removed it since: the relays are read first, so nothing is asked', async () => {
    const laptop = second(), f = await family({ who: 'dad', dadLaptop: laptop });
    const lost = await exportedThenWroteTen(f, async (old, other) => {
      const removal = await old.fathom().confirmRemovals([{ device: laptop.pubkey, person: f.dad.pubkey, cut: currentCut(old.snapshot()!, laptop.pubkey, f.dad.pubkey) }]);
      expect(removal.ok).toBe(true); await old.fathom().requestBatch();
      await catchUp(f, () => by(other, laptop.pubkey) === 'identity', 'the other parent knows the laptop is removed');
    });
    const { session, row } = await restored(f, lost.file), asked: unknown[] = [];
    expect(by(session, laptop.pubkey)).toBeNull(); // the file is older than the removal
    session.subscribe(() => { const x = waitOf(session); if (x) asked.push(x); });
    await finishRecovery(f, session, row);
    expect(asked).toEqual([]); expect([by(session, laptop.pubkey), by(session, lost.old.key.pubkey)]).toEqual(['identity', 'identity']);
  });
  it('and lost it too: the restore names it, and removes both once the person says it is gone', async () => {
    const laptop = second(), f = await family({ who: 'dad', dadLaptop: laptop }), lost = await exportedThenWroteTen(f);
    const { session, row } = await restored(f, lost.file);
    await resumeRecovery(session, wake(f));
    const wait = await untilAsked(f, session, 'device');
    expect(wait).toEqual({ kind: 'device', device: laptop.pubkey, label: expect.any(String), children: [], others: true });
    expect(f.relay.log.some((x) => x === 'compare' || x === 'receive')).toBe(true); expect(f.relay.log).not.toContain('old phone cut');
    expect(by(session, laptop.pubkey)).toBeNull();
    expect(await goOnWithRestore(session, { db: f.w.db }, wait)).toBe(true);
    await finishRecovery(f, session, row, true);
    expect([by(session, laptop.pubkey), by(session, lost.old.key.pubkey)]).toEqual(['identity', 'identity']);
    expect(statuses(session, lost.ten), NEWER).toEqual(all(lost.ten, 'accepted'));
    await told(f, lost); await inTime(f, () => by(lost.dad.session, laptop.pubkey) === 'identity'); expect(by(lost.dad.session, laptop.pubkey)).toBe('identity');
  });
});

/** One saved item of Mum's old phone, or the reason it was refused. */
async function put(session: ProfileSession, req: Parameters<ReturnType<ProfileSession['fathom']>['save']>[0]): Promise<string> {
  const r = await session.fathom().save(req);
  if (!r.ok) throw new Error(`save refused: ${JSON.stringify(r)}`);
  return r.event.id;
}
/** Takes the relay's copies of these facts away, and gives them back in the order the old phone wrote them. */
function withhold(f: Family, test: (e: VerifiedEvent) => boolean): VerifiedEvent[] {
  const out: VerifiedEvent[] = [];
  for (let i = f.relay.events.length - 1; i >= 0; i--) if (test(f.relay.events[i]!)) out.push(...f.relay.events.splice(i, 1));
  return out.sort((a, b) => readFactTags(a)!.counter - readFactTags(b)!.counter);
}
/** Mum's vault gets a new root on the old phone, as after a device of hers is removed (04 §6): stored, locked to her identity, then named by the vault's note. */
async function newRootOf(f: Family, session: ProfileSession): Promise<void> {
  const vaultId = f.sc.fx.vaults.mum.vaultId, root = newRoot(f.w.rng), fp = rootFingerprint(root);
  await session.withHost(async (host) => {
    await storeRoot(host.keyStore, vaultId, root);
    const locks = await host.fathom().storeRerootLocks({ vaultId, rootFp: fp, exclude: [] });
    if (!locks.ok) throw new Error(JSON.stringify(locks));
    const snap = host.fathom().snapshot()!, entry = snap.ledger.record.vaults.find((v) => v.vaultId === vaultId)!;
    await put(session, successorConfig(snap, entry, fp, 2, new Date(f.w.clock.nowSeconds() * 1000).toISOString()).req);
  });
  // The record names it too, as the managing guardian's phone signs it at the end of that flow; its copy to her identity is what tells a restored phone.
  await changeRecord(f, session, { vaults: session.snapshot()!.records.at(-1)!.vaults.map((v) => (v.vaultId === vaultId ? { ...v, rootFp: fp, rootN: 2 } : v)) } as never);
}
const identityLocks = (f: Family): number => f.relay.events.filter((e) => e.kind === 1059 && e.tags.some((t) => t[0] === 'p' && t[1] === f.mum.pubkey)).length;

/** A root that no device has, as only the lost phone names it. */
const NOBODYS = rootFingerprint('e7'.repeat(32));
const vaultOf = (s: ProfileSession, owner: string) => s.snapshot()!.records.at(-1)!.vaults.find((v) => v.pubkey === owner)!;
/** Each kind of question asked, once. That the relays aren't read yet is said after two minutes of the clock, which this one can reach before a slow machine has read them, and passes by itself. */
const kinds = (session: ProfileSession): string[] => { const out: string[] = []; session.subscribe(() => { const k = waitOf(session)?.kind; if (k !== undefined && k !== 'relays' && !out.includes(k)) out.push(k); }); return out; };
/** The key an event lies under. The lost phone has the vault's first root alone, so it opens nothing that lies under a later one. */
const underOf = (f: Family, id: string): string => readFactHeader(f.relay.events.find((e) => e.id === id)!.content).epochId;

describe('B2. the newest root of the person\'s own vault is one that nobody has (02 §2, 04 §6 "A root nobody stands behind")', { timeout: 240_000 }, () => {
  /** After its last entries the lost phone names that root in the way `how` says. */
  const tells = (f: Family): void => void f.relay.events.push(buildRootHello({ device: f.sc.fx.devices.dadPhone, recipient: f.mum.pubkey, vaultId: f.sc.fx.vaults.dad.vaultId, rootFp: NOBODYS, n: 2, rng: insecureSeededRng('nobody'), clock: f.w.clock }));
  const notes = async (f: Family, old: ProfileSession): Promise<void> => { await put(old, successorConfig(old.snapshot()!, vaultOf(old, f.me.pubkey), NOBODYS, 2, '2026-01-01T00:00:00.000Z').req); };
  const listed = async (f: Family, other: ProfileSession): Promise<void> => { expect(await inTime(f, () => vaultOf(other, f.me.pubkey).rootFp === NOBODYS && [...other.snapshot()!.ledger.facts.values()].some((x) => x.content.type === 'family' && JSON.stringify(x.content).includes(NOBODYS) && f.relay.has(x.id))), 'the record names it, on the relay too').toBe(true); };
  /** The vault has its next root, the parents read each other, the other one has the lost phone's last entries, and what the new phone writes lies under none of the roots before. */
  const comesRight = async (f: Family, lost: Awaited<ReturnType<typeof exportedThenWroteTen>>, session: ProfileSession): Promise<void> => {
    const other = lost.dad.session, me = f.me.pubkey, before = [NOBODYS, rootFingerprint(f.sc.fx.vaults[f.who].root)];
    await told(f, lost); expect(statuses(session, lost.ten), NEWER).toEqual(all(lost.ten, 'accepted'));
    // For the parent who doesn't manage the family it waits for the other one's yes to the new phone, as after any restore.
    expect(await inTime(f, () => !before.includes(currentRootOf(session.snapshot()!, vaultOf(session, me)))), 'the next root').toBe(true);
    expect(await bothWays(f, other, session, 60)).toEqual(BOTH_WAYS);
    await inTime(f, () => statuses(other, lost.ten).every((x) => x === 'accepted')); expect(statuses(other, lost.ten)).toEqual(all(lost.ten, 'accepted'));
    const [after] = await save(session, me, 900, 900); await inTime(f, () => f.relay.has(after!));
    expect(before.map((fp) => fp.slice(0, 8))).not.toContain(underOf(f, after!).split('-')[1]);
    expect([f.errors, f.w.errors]).toEqual([[], []]);
  };
  /** Fathom itself refuses to save a version whose root it hasn't got, so whoever has the lost phone writes it past it. */
  const byRecord = async (f: Family, key: DeviceKey): Promise<void> => {
    const head = f.sc.fx.recordEvents.at(-1)!, vaults = (JSON.parse(head.content) as { vaults: { pubkey: string }[] }).vaults.map((v) => (v.pubkey === f.me.pubkey ? { ...v, root_fp: NOBODYS, root_n: 2 } : v));
    const ev = f.sc.fx.signAs('mum', { kind: 4464, created_at: f.w.clock.nowSeconds(), tags: [], content: JSON.stringify({ ...JSON.parse(head.content) as object, version: (JSON.parse(head.content) as { version: number }).version + 1, vaults }) });
    const last = Math.max(...f.relay.events.filter((e) => e.kind === 4460 && e.pubkey === key.pubkey).map((e) => readFactTags(e)!.counter));
    f.relay.events.push(f.sc.fx.sealWith(key, 'mum', 'family', { v: 1, l: '1000000', ...familyFact(ev).content } as never, last + 1));
  };
  it.each([['a version of the record', 'mum', 'record'], ['the vault\'s own configuration', 'mum', 'config'], ['the configuration of the parent who doesn\'t manage the family, and in a message to the one who does', 'dad', 'both']] as const)('named in %s: asked once, then the restore finishes, the lost phone reads nothing written afterwards, and both parents read each other', async (_name, who, how) => {
    const f = await family({ who }), lost = await exportedThenWroteTen(f, undefined, how === 'record' ? {} : { tail: (old) => notes(f, old) }), other = lost.dad.session, me = f.me.pubkey;
    if (how === 'record') await byRecord(f, lost.old.key); else if (how === 'both') tells(f);
    if (how !== 'config') await listed(f, other);
    if (who === 'dad') other.wantListDevices({ clock: f.w.clock, confirm: async () => true } as never);
    const { session, row } = await restored(f, lost.file), asked = kinds(session);
    await resumeRecovery(session, wake(f));
    const wait = await untilAsked(f, session, 'keys');
    expect(f.relay.log).not.toContain('old phone cut'); expect(currentRootOf(session.snapshot()!, vaultOf(session, me))).toBe(NOBODYS);
    // Without a yes it waits, however long that is, and has stored nothing.
    for (let i = 0; i < 5; i++) await f.w.clock.advance(3_600_000);
    expect(waitOf(session)).toEqual(wait); expect((await session.withHost((h) => h.store.events())).filter((e) => e.authored)).toEqual([]);
    expect(await goOnWithRestore(session, { db: f.w.db }, wait)).toBe(true);
    await finishRecovery(f, session, row, true);
    expect(asked).toEqual(['keys']); await comesRight(f, lost, session);
  });

  it('named only in a message to the managing parent: the other one\'s new phone can\'t read that parent\'s record yet, so it may or may not be asked; either way the restore finishes and all comes right', async () => {
    const f = await family({ who: 'dad' }), lost = await exportedThenWroteTen(f); tells(f); await listed(f, lost.dad.session);
    lost.dad.session.wantListDevices({ clock: f.w.clock, confirm: async () => true } as never);
    const { session, row } = await restored(f, lost.file), asked = kinds(session);
    session.subscribe(() => { const x = waitOf(session); if (x?.kind === 'keys') void goOnWithRestore(session, { db: f.w.db }, x); });
    await finishRecovery(f, session, row); expect(asked.filter((x) => x !== 'keys')).toEqual([]);
    await comesRight(f, lost, session);
  });

  it('is no such root while another device in use has written under it: nothing is asked about it, and the restore finishes once it comes', async () => {
    const tablet = newDeviceKey(insecureSeededRng('second device')), f = await family({ who: 'dad', dadLaptop: tablet }), root = newRoot(insecureSeededRng('late root')), fp = rootFingerprint(root), { vaultId, tiers } = f.sc.fx.vaults.dad;
    const lost = await exportedThenWroteTen(f, undefined, { tail: async (old) => {
      await put(old, successorConfig(old.snapshot()!, vaultOf(old, f.dad.pubkey), fp, 2, '2026-01-01T00:00:00.000Z').req);
    } });
    const lock = buildRootLock({ device: lost.old.key, recipient: f.dad.pubkey, vaultId, root, rng: insecureSeededRng('late lock'), clock: f.w.clock });
    const epoch = epochId(1, root), tier = tiers.family!, hers = sealFact({ key: tablet, tierId: tier, epochId: epoch, tierKey: tierKey(root, epoch, tier), counter: 1, createdAt: f.w.clock.nowSeconds(), rng: insecureSeededRng('tablet'), content: { v: 1, l: '5000', ...entry(f.dad.pubkey, 700).content } as never });
    f.relay.events.push(hers);
    const { session, row } = await restored(f, lost.file), asked = kinds(session);
    await resumeRecovery(session, wake(f));
    // The question about that device itself comes as ever; it is answered only once the root is here.
    const wait = await untilAsked(f, session, 'device');
    for (let i = 0; i < 5; i++) await f.w.clock.advance(3_600_000);
    expect(asked).toEqual(['device']); expect(f.relay.log).not.toContain('old phone cut');
    f.relay.events.push(lock); await catchUp(f, () => asked.length > 0 && session.fathom().canReadEpoch(tier, epoch), 'the root came');
    expect(await goOnWithRestore(session, { db: f.w.db }, wait)).toBe(true); await finishRecovery(f, session, row, true);
    expect(asked).toEqual(['device']); expect(statuses(session, lost.ten)).toEqual(all(lost.ten, 'accepted'));
  });
});

describe('B3. a parent with one phone, backed up once their own vault names a root whose keys reached no relay (02 §2, 04 §6)', { timeout: 300_000 }, () => {
  /** The family has one parent, from its first version on: no other parent's vault, device, link or fact. */
  const alone = (sc: ReturnType<typeof scenario>): void => {
    const dad = sc.fx.people.dad.pubkey, versions = sc.fx.recordEvents.map((e) => JSON.parse(e.content) as { guardians: { pubkey: string }[]; vaults: { pubkey: string }[]; children: { links: { tags: string[][] }[] }[]; devices?: Record<string, string[]> });
    sc.fx.recordEvents.splice(0, Infinity, ...versions.map((v) => sc.fx.signAs('mum', { kind: 4464, created_at: 1_700_000_000, tags: [], content: JSON.stringify({ ...v, guardians: v.guardians.filter((g) => g.pubkey !== dad), vaults: v.vaults.filter((x) => x.pubkey !== dad),
      children: v.children.map((c) => ({ ...c, links: c.links.filter((l) => !l.tags.some((t) => t[0] === 'p' && t[1] === dad)) })), ...(v.devices ? { devices: Object.fromEntries(Object.entries(v.devices).filter(([who]) => who !== dad)) } : {}) }) })));
    for (let i = sc.events.length - 1; i >= 0; i--) if (sc.events[i]!.pubkey === sc.fx.devices.dadPhone.pubkey) sc.events.splice(i, 1);
  };
  /**
   * The phone names its vault's next root, is backed up at once, and is lost. `made`: it made that root itself, as after a device of the person's is removed, and goes on writing under it; the relay takes its
   * messages and loses them all. Else the root is one it never had itself, as where a second device of theirs named it and was lost.
   */
  async function lostAfterBackup(f: Family, made: boolean, solo: boolean) {
    const old = await f.phone(f.who), other = solo ? null : await f.phone(f.who === 'mum' ? 'dad' : 'mum'), me = f.me.pubkey, vaultId = f.sc.fx.vaults[f.who].vaultId, first = rootFingerprint(f.sc.fx.vaults[f.who].root);
    const wrote = await save(old.session, me, 1, 3); await old.session.settled();
    const passed = new Set(f.relay.events.map((e) => e.id)); let last = Infinity, fp = NOBODYS;
    f.relay.holdBack((e) => e.kind === 1059 && !passed.has(e.id) || e.kind === 4460 && e.pubkey === old.key.pubkey && readFactTags(e)!.counter > last);
    if (made) {
      const root = newRoot(f.w.rng); fp = rootFingerprint(root);
      await old.session.withHost(async (host) => { await storeRoot(host.keyStore, vaultId, root); expect(await host.fathom().storeRerootLocks({ vaultId, rootFp: fp, exclude: [] })).toMatchObject({ ok: true }); });
    }
    await put(old.session, successorConfig(old.session.snapshot()!, vaultOf(old.session, me), fp, 2, '2026-01-01T00:00:00.000Z').req);
    if (made && f.who === 'mum' && !solo) await changeRecord(f, old.session, { vaults: old.session.snapshot()!.records.at(-1)!.vaults.map((v) => (v.vaultId === vaultId ? { ...v, rootFp: fp, rootN: 2 } : v)) } as never);
    const file = await old.session.withHost((host) => makeExport(host, { clock: f.w.clock, rng: f.w.rng, app: 'fathom test' })); if (!file.ok) throw new Error(file.reason);
    if (made) wrote.push(...await save(old.session, me, 11, 13));
    await old.session.settled();
    last = Math.max(...[...old.session.snapshot()!.ledger.facts.values()].filter((x) => x.author === old.key.pubkey).map((x) => x.counter));
    await until(async () => wrote.every((id) => f.relay.has(id)) || (await f.w.clock.advance(1000), false), 'what it wrote on the relay');
    const snap = old.session.snapshot(); await old.runtime.closeProfile(); f.relay.kept.splice(0); f.relay.letGo();
    // `phone` puts the first root in without its place in the index, by which `canOpen` finds what a device has.
    await storeRoot(old.keys, vaultId, f.sc.fx.vaults[f.who].root);
    return { file: file.bytes, wrote, other, before: [fp, first], fp, vaultId, old: { key: old.key, keys: old.keys, session: { snapshot: () => snap } as unknown as ProfileSession } };
  }
  /** What the person and the family are left with, once nothing is owed any more: one next root for each vault the lost phone had, and nothing written since opens with anything it has. */
  async function rightAfter(f: Family, lost: Awaited<ReturnType<typeof lostAfterBackup>>, session: ProfileSession): Promise<void> {
    const me = f.me.pubkey, mine = () => session.snapshot()!, kids = [f.sc.fx.vaults.sam, f.sc.fx.vaults.ada], rootOf = (owner: string) => currentRootOf(mine(), vaultOf(session, owner));
    const under = async (): Promise<boolean> => await session.withHost((h) => readDeviceRemoval(h.keyStore)) !== null;
    const settled = (): boolean => rootsOwed(mine(), me, session.profile.device) === null && [me, ...kids.map((k) => k.owner)].every((owner) => ![...lost.before, ...kids.map((k) => rootFingerprint(k.root))].includes(rootOf(owner)));
    expect(await inTime(f, settled, 60), 'every vault has its next root').toBe(true);
    for (let i = 0; i < 20 && await under(); i++) await inTime(f, () => false, 1);
    expect(await under(), 'a removal left under way').toBe(false);
    for (const [whose, s] of [['the restored phone', session], ['the other parent\'s', lost.other?.session ?? session]] as const) expect(await inTime(f, () => [me, ...kids.map((k) => k.owner)].every((owner) => vaultOf(s, owner).rootFp === rootOf(owner)), 60), `the record names them on ${whose}`).toBe(true);
    expect([me, ...kids.map((k) => k.owner)].map((owner) => vaultOf(session, owner).rootN), 'one new root each').toEqual([3, 2, 2]);
    expect(statuses(session, lost.wrote)).toEqual(all(lost.wrote, 'accepted'));
    if (lost.other) {
      expect(await bothWays(f, lost.other.session, session, 60)).toEqual(BOTH_WAYS);
      await inTime(f, () => statuses(lost.other!.session, lost.wrote).every((x) => x === 'accepted')); expect(statuses(lost.other.session, lost.wrote)).toEqual(all(lost.wrote, 'accepted'));
    }
    const [after] = await save(session, me, 900, 900); expect(await inTime(f, () => f.relay.has(after!)), 'sent').toBe(true);
    expect([await canOpen(f as never, lost.old, lost.wrote.at(-1)!), await canOpen(f as never, lost.old, after!)], 'what the lost phone opens: its own last entry, and nothing since').toEqual([true, false]);
    expect([f.errors, f.w.errors]).toEqual([[], []]);
  }
  const WHO = [['the managing parent', 'mum', false], ['the other parent', 'dad', false], ['a parent alone in Fathom', 'mum', true]] as const;
  const start = async (who: 'mum' | 'dad', solo: boolean, made: boolean) => {
    const f = await family({ who, ...(solo ? { seed: alone } : {}) }), lost = await lostAfterBackup(f, made, solo);
    if (who === 'dad') lost.other!.session.wantListDevices({ clock: f.w.clock, confirm: async () => true } as never);
    return { f, lost };
  };

  it.each(WHO)('%s: the backup holds that root, since the phone that made it had it, so the restore finishes without a question', async (_name, who, solo) => {
    const { f, lost } = await start(who, solo, true), { session, row } = await restored(f, lost.file), asked = kinds(session);
    expect(currentRootOf(session.snapshot()!, vaultOf(session, f.me.pubkey))).toBe(lost.fp);
    expect(await session.withHost((h) => h.fathom().holdsRoot(lost.vaultId, lost.fp, true)), 'from the file alone, to write with').toBe(true);
    await resumeRecovery(session, wake(f)); await finishRecovery(f, session, row, true); expect(asked).toEqual([]);
    await rightAfter(f, lost, session);
  });

  it.each(WHO)('%s: where the phone never had that root itself, the restore asks once and finishes after the yes', async (_name, who, solo) => {
    const { f, lost } = await start(who, solo, false), { session, row } = await restored(f, lost.file), asked = kinds(session);
    expect(await session.withHost((h) => h.fathom().holdsRoot(lost.vaultId, lost.fp))).toBe(false);
    await resumeRecovery(session, wake(f)); const wait = await untilAsked(f, session, 'keys'); expect(f.relay.log).not.toContain('old phone cut');
    expect(await goOnWithRestore(session, { db: f.w.db }, wait)).toBe(true); await finishRecovery(f, session, row, true); expect(asked).toEqual(['keys']);
    await rightAfter(f, lost, session);
  });

  it('the same root in a child\'s vault: where the person says that the children\'s phones stay, the restore asks nothing about it, finishes, and the child\'s vault gets its next root', async () => {
    const f = await family({ seed: alone }), old = await f.phone('mum'), sam = f.sc.fx.people.sam.pubkey, kids = (['samPhone', 'tabletSam', 'tabletAda'] as const).map((d) => f.sc.fx.devices[d].pubkey);
    await save(old.session, f.me.pubkey, 1, 3); await put(old.session, successorConfig(old.session.snapshot()!, vaultOf(old.session, sam), NOBODYS, 2, '2026-01-01T00:00:00.000Z').req);
    const file = await old.session.withHost((host) => makeExport(host, { clock: f.w.clock, rng: f.w.rng, app: 'fathom test' })); if (!file.ok) throw new Error(file.reason);
    await old.session.settled(); await old.runtime.closeProfile();
    f.kidsAsked.push(...kids); // so that `family` doesn't answer that they go
    const { session, row } = await restored(f, file.bytes), asked = kinds(session), stays: string[] = [];
    session.subscribe(() => { const x = readRestoreWait(stopOf(session)); if (x?.kind === 'child' && !stays.includes(x.device)) { stays.push(x.device); void goOnWithRestore(session, { db: f.w.db }, x); } });
    await resumeRecovery(session, wake(f)); await finishRecovery(f, session, row, true); expect([asked, [...stays].sort()]).toEqual([[], [...kids].sort()]);
    expect(await inTime(f, () => rootsOwed(session.snapshot()!, f.me.pubkey, session.profile.device) === null && vaultOf(session, sam).rootN === 3, 60), 'Sam\'s vault has its next root').toBe(true);
    expect(await session.fathom().save({ vaultOwner: sam, tierName: 'own', content: { type: 'todo', item: entryItem(901), op: 'create', set: { title: 'since', owner: sam, deadline: { kind: 'none' } } } })).toMatchObject({ ok: true });
    expect([f.errors, f.w.errors]).toEqual([[], []]);
  });
  // The recovery closes the child's phone in the child's own tier, whose key is under that root, and stops as `child-tier-missing` at every try.
  it.todo('and where the person says that such a child\'s phone goes with the lost one: the restore finishes');

  it('the signer doesn\'t answer when the managing parent\'s next root is to go into the record: the restore still finishes, and no second root is made', async () => {
    const { f, lost } = await start('mum', false, false); let silent = 1, stopped = 0;
    f.signer.on = async (what, kind) => { if (what === 'sign' && kind === 4464 && silent > 0) { silent--; stopped++; throw Object.assign(new Error('no answer'), { name: 'TimeoutError' }); } };
    const { session, row } = await restored(f, lost.file);
    // Settings looks for a removal under way once the restore is done, as `family-host.svelte.ts` does.
    await resumeRecovery(session, wake(f), () => void session.withHost(async (h) => { if (await readDeviceRemoval(h.keyStore) !== null) session.addHostPending(DEVICE_REMOVAL_FLOW, (host, s) => runRemoveDevice(host, { clock: f.w.clock, rng: f.w.rng, onError: (e: unknown) => void f.w.errors.push(e), confirm: async () => { throw new Error('asked again'); } } as never, s)); }));
    const wait = await untilAsked(f, session, 'keys'); expect(await goOnWithRestore(session, { db: f.w.db }, wait)).toBe(true);
    await finishRecovery(f, session, row, true); expect(stopped).toBe(1);
    await rightAfter(f, lost, session);
  });
});

describe('B. what else the newer work can be (02 §2, 04 §6, 06 §4)', { timeout: 120_000 }, () => {
  it('keeps newer items of the private tier and of the tier a child\'s guardians share', async () => {
    const f = await family(), more: string[] = [], sam = f.sc.fx.people.sam.pubkey;
    const both = async (s: ProfileSession, n: number) => {
      more.push(await put(s, { ...entry(f.mum.pubkey, n), tierName: 'private' }), await put(s, { vaultOwner: sam, tierName: 'own', content: { type: 'todo', item: entryItem(n + 1), op: 'create', set: { title: 'Pack a bag', owner: sam, deadline: { kind: 'soft', date: '2026-10-15' } } } }));
    };
    const lost = await exportedThenWroteTen(f, (s) => both(s, 30), { later: (s) => both(s, 40) });
    const { session, row } = await restored(f, lost.file);
    await finishRecovery(f, session, row);
    await bothKeep(f, lost, session);
    expect(statuses(session, more)).toEqual(all(more, 'accepted'));
    // The other parent reads the child's, never the private ones.
    expect(statuses(lost.dad.session, more.filter((_, i) => i % 2 === 1))).toEqual(['accepted', 'accepted']);
  });

  it('keeps entries written under a root made after the export, whose lock is on the relay', async () => {
    const f = await family();
    let more: string[] = [];
    const lost = await exportedThenWroteTen(f, undefined, { later: async (s) => { await newRootOf(f, s); more = [await put(s, { ...entry(f.mum.pubkey, 31), tierName: 'private' })]; } });
    await until(() => identityLocks(f) > 0, 'the new root\'s lock on the relay');
    const { session, row } = await restored(f, lost.file);
    await finishRecovery(f, session, row);
    expect(statuses(session, [...lost.ten, ...more])).toEqual(all([...lost.ten, ...more], 'accepted'));
  });

  it('cuts nothing while it lacks the root the newer entries are under, even after a yes, and keeps them once the root comes', async () => {
    const f = await family();
    let more: string[] = [];
    const lost = await exportedThenWroteTen(f, undefined, { later: async (s) => { await newRootOf(f, s); more = [await put(s, { ...entry(f.mum.pubkey, 31), tierName: 'private' })]; } });
    f.relay.hidesInbox.add('wss://relay.example');
    const { session, row } = await restored(f, lost.file);
    await resumeRecovery(session, wake(f));
    const wait = await untilAsked(f, session, 'relays');
    expect(await goOnWithRestore(session, { db: f.w.db }, wait)).toBe(true);
    await catchUpTurns(f, () => session.state().scheduler.waiting.some((x) => x.detail === 'own-root-missing'), 'refused for want of the root');
    expect(f.relay.log).not.toContain('old phone cut');
    f.relay.hidesInbox.clear();
    for (let i = 0; i < 3; i++) await f.w.clock.advance(300_000);
    session.retry();
    await finishRecovery(f, session, row, true);
    await catchUp(f, () => statuses(session, [...lost.loose, ...more]).every((x) => x === 'accepted'), 'read once the root came').catch((e: unknown) => { throw new Error(`${String(e)} ${statuses(session, [...lost.ten, ...more]).join()}`); });
    expect(statuses(session, lost.ten)).toEqual(all(lost.ten, 'accepted'));
  });

  it('waits for the signer to answer for a message to the identity before it cuts', async () => {
    const f = await family();
    let more: string[] = [], asleep = true;
    const lost = await exportedThenWroteTen(f, undefined, { later: async (s) => { await newRootOf(f, s); more = [await put(s, { ...entry(f.mum.pubkey, 31), tierName: 'private' })]; } });
    let opening = false;
    f.signer.on = async (what) => { if (opening && asleep && what === 'decrypt') throw Object.assign(new Error('no answer'), { name: 'TimeoutError' }); };
    const { session, row } = await restored(f, lost.file);
    opening = true;
    await resumeRecovery(session, wake(f));
    await untilAsked(f, session, 'relays');
    expect(f.relay.log).not.toContain('old phone cut');
    asleep = false;
    await finishRecovery(f, session, row, true);
    expect(statuses(session, [...lost.ten, ...more])).toEqual(all([...lost.ten, ...more], 'accepted'));
  });

  it('a child added after the export is still in the family, on both phones', async () => {
    const f = await family(), key = fromHex('c1'.repeat(32), 32), child = getPublicKey(key);
    const link = signDeterministic({ kind: 4465, created_at: 1_700_000_000, tags: [['p', f.mum.pubkey], ['app', 'fathom'], ['family', f.sc.fx.familyId]], content: '' }, key);
    const lost = await exportedThenWroteTen(f, (s) => changeRecord(f, s, { children: [...childrenOnWire(f.sc.fx.recordEvents.at(-1)!), { pubkey: child, name: 'Eve', birth: '2022-03', colour: 'pink', links: [link] }] } as never));
    const { session, row } = await restored(f, lost.file);
    await finishRecovery(f, session, row);
    await bothKeep(f, lost, session);
    for (const s of [session, lost.dad.session]) expect(s.snapshot()!.records.at(-1)!.children.map((c) => c.pubkey)).toContain(child);
    expect(session.snapshot()!.records.at(-1)!.devices[f.mum.pubkey]).toContain(await session.withHost(async (h) => h.device.pubkey));
  });

  it('a child\'s device removed after the export stays removed, at the same cut', async () => {
    const f = await family(), phone = f.sc.fx.devices.samPhone.pubkey;
    let cut: string | null = null;
    const lost = await exportedThenWroteTen(f, async (s) => {
      const closed = await s.withHost((h) => h.fathom().closeChildDevice(h.signer, phone));
      if (!closed.ok) throw new Error(JSON.stringify(closed));
      cut = s.snapshot()!.ledger.devices.get(phone)!.cut;
    });
    expect(cut).not.toBeNull();
    const { session, row } = await restored(f, lost.file);
    await finishRecovery(f, session, row);
    // The other phone may have written the newest configuration of the child's vault, which section E sets up every time.
    await bothKeep(f, lost, session);
    for (const s of [session, lost.dad.session]) expect(s.snapshot()!.ledger.devices.get(phone)).toMatchObject({ by: 'identity', cut });
  });

  it('a newer record that comes in once the listing is signed: the listing is built again on it, on both phones', async () => {
    const f = await family();
    const lost = await exportedThenWroteTen(f, undefined, { tail: (s) => changeRecord(f, s, { storage: { mode: 2, relays: ['wss://relay.example'], media: ['https://second-media.example'] } } as never) });
    const last = Math.max(...f.relay.events.filter((e) => e.kind === 4460 && e.pubkey === lost.old.key.pubkey).map((e) => readFactTags(e)!.counter));
    const [record] = withhold(f, (e) => e.kind === 4460 && e.pubkey === lost.old.key.pubkey && readFactTags(e)!.counter === last);
    const { session, row } = await restored(f, lost.file);
    let came = false;
    await resumeRecovery(session, { ...wake(f), checkpoint: async (at) => { if (at === 'after-sign:restore-list' && !came) { came = true; f.relay.events.push(record!); await session.fathom().receive([JSON.parse(wireJson(record!)) as unknown]); } } });
    await finishRecovery(f, session, row, true);
    expect(came).toBe(true);
    await told(f, lost);
    const heads = [session, lost.dad.session].map((s) => s.snapshot()!.records.at(-1)!), me = await session.withHost(async (h) => h.device.pubkey);
    expect(heads.map((h) => [h.eventId === heads[0]!.eventId, h.storage.mode === 2 && h.storage.media, h.devices[f.mum.pubkey]?.includes(me)])).toEqual([[true, ['https://second-media.example'], true], [true, ['https://second-media.example'], true]]);
    expect(statuses(session, lost.ten)).toEqual(all(lost.ten, 'accepted'));
  });

  it('a child\'s device the old phone set up after the export: what it wrote is kept, and the device is removed after it', async () => {
    const f = await family(), ada = f.sc.fx.people.ada.pubkey;
    const fresh = { secretKey: fromHex('5d'.repeat(32), 32), pubkey: getPublicKey(fromHex('5d'.repeat(32), 32)) };
    const lost = await exportedThenWroteTen(f, async (s) => {
      await put(s, { vaultOwner: ada, tierName: 'own', content: { type: 'device', item: deviceItemId(fresh.pubkey), op: 'create', set: { device: fresh.pubkey, label: 'New tablet', platform: 'web' } } });
      const head = f.sc.fx.recordEvents.at(-1)!, devices = (JSON.parse(head.content) as { devices: Record<string, string[]> }).devices;
      await changeRecord(f, s, { devices: { ...devices, [ada]: [...(devices[ada] ?? []), fresh.pubkey] } } as never);
    });
    const written = f.sc.fx.sealWith(fresh, 'ada', 'own', { ...entry(ada, 51).content, l: '900' } as never, 1);
    f.relay.events.push(written);
    const { session, row } = await restored(f, lost.file);
    await finishRecovery(f, session, row);
    expect(f.kidsAsked).toContain(fresh.pubkey); // the person says that it goes too
    await bothKeep(f, lost, session);
    expect(statusOf(session, written.id)).toBe('accepted');
    expect(session.snapshot()!.ledger.devices.get(fresh.pubkey)?.by).toBe('identity');
  });
});

describe('C. the recovery stopped or kept moving, through the app (02 §2)', { timeout: 180_000 }, () => {
  it.each(['after-effect:recovered', 'after-persist:restore-list-template', 'after-sign:restore-list', 'after-effect:recovery-done'])('the app closed at %s: opened again it finishes, and the ten are kept', async (stop) => {
    const f = await family();
    const lost = await exportedThenWroteTen(f);
    const { session, row } = await restored(f, lost.file);
    let stopped = false;
    await resumeRecovery(session, { ...wake(f), checkpoint: async (at) => { if (at === stop && !stopped) { stopped = true; throw new Error('closed here'); } } });
    await catchUpTurns(f, () => stopped, `reached ${stop}`);
    await f.w.main.runtime.closeProfile();
    const again = await f.w.open(f.w.main.runtime, (await f.w.db.profile(row.id))!);
    await finishRecovery(f, again, row, (await f.w.db.setting(restoreRecoverKey(row.id))) === null);
    await bothKeep(f, lost, again);
  });

  it.each([1, 2, 3, 4, 5])('the app closed as the signer is asked for signature %i: the ten are kept', async (nth) => {
    const f = await family();
    const lost = await exportedThenWroteTen(f);
    let asked = 0, counting = false, stopped = false;
    f.signer.on = async (what) => { if (counting && !stopped && what === 'sign' && ++asked === nth) { stopped = true; throw Object.assign(new Error('closed'), { name: 'TimeoutError' }); } };
    const { session, row } = await restored(f, lost.file);
    counting = true;
    await resumeRecovery(session, wake(f));
    await catchUpTurns(f, async () => stopped || (await f.w.db.setting(restoreRecoverKey(row.id))) === null, `signature ${nth}`);
    await f.w.main.runtime.closeProfile();
    const again = await f.w.open(f.w.main.runtime, (await f.w.db.profile(row.id))!);
    await finishRecovery(f, again, row, (await f.w.db.setting(restoreRecoverKey(row.id))) === null);
    await bothKeep(f, lost, again);
  });
});

/** How many sealed messages the relay has for this key. */
const wrapsTo = (f: Family, key: string): number => f.relay.events.filter((e) => e.kind === 1059 && e.tags.some((t) => t[0] === 'p' && t[1] === key)).length;
const recordChange = async (f: Family, session: ProfileSession, media: string): Promise<void> => {
  const head = latestRecordEvent(session.snapshot()!)!, ev = await signRecord(fakeSigner({ key: f.mum.key, clock: f.w.clock }), nextRecord(head, { storage: { mode: 2, relays: ['wss://relay.example'], media: [media] } } as never), f.w.clock.nowSeconds());
  const saved = await session.fathom().saveMany([familyFact(ev)]);
  if (!saved.ok) throw new Error(JSON.stringify(saved));
};
/** "Forgotten your PIN?" on the closed phone: the same person signs in again, and the phone gets a new key. */
async function signsInAgain(f: Family, row: ProfileRow): Promise<ProfileSession> {
  const { w } = f;
  const gone = () => Promise.reject(Object.assign(new Error('the profile key is gone'), { name: 'KeyLost' }));
  const ports: RekeyPorts = { db: w.db, locks: w.locks, clock: w.clock, rng: w.rng, openStore: w.familyPorts.openStore, deleteStore: w.familyPorts.deleteStore, reconnectSigner: w.main.ports.reconnectSigner, pairSigner: w.signInPorts.pairSigner, checkAllowAlways: async () => undefined, onError: (e) => w.errors.push(e),
    keyStoreFor: (id) => { const ks = w.keyStoreFor(id); return id !== row.id ? ks : Object.assign(ks, { unlockGrace: gone, unlockPin: gone, keyState: async () => 'lost' as const }); } };
  const made = await rekeyProfile(row, ports, { onUri: () => undefined, deviceLabel: 'Phone', platform: 'web' });
  if (!made.ok) throw new Error(JSON.stringify(made));
  return w.open(w.main.runtime, made.profile);
}
/** The other phone never asks for the new one's facts; the new one asks for the other's, and has no key for them. */
const NOTHING = ['not held, 0 shown', 'parked, 0 shown'];
async function restoredAll(f: Family, goOn = false) {
  const lost = await exportedThenWroteTen(f);
  if (goOn) f.relay.set('down');
  const { session, row } = await restored(f, lost.file);
  if (goOn) {
    await resumeRecovery(session, wake(f));
    expect(await goOnWithRestore(session, { db: f.w.db }, await untilAsked(f, session, 'relays'))).toBe(true);
  }
  await finishRecovery(f, session, row, goOn);
  f.relay.set('up');
  return { lost, session, row };
}

describe('D. the parents\' phones find each other again after a restore, over the relay alone (05 §5, 06 §5)', { timeout: 180_000 }, () => {
  it('though the person went on without everything', async () => {
    const f = await family(), { lost, session } = await restoredAll(f, true);
    expect(await bothWays(f, lost.dad.session, session)).toEqual(BOTH_WAYS);
  });

  it('though the other phone was away for nine days, and both apps are opened again', async () => {
    const f = await family(), lost = await exportedThenWroteTen(f);
    await lost.dad.runtime.closeProfile();
    const { session, row } = await restored(f, lost.file);
    await finishRecovery(f, session, row);
    for (let i = 0; i < 9; i++) { await f.w.clock.advance(86_400_000); for (let k = 0; k < 100; k++) await setImmediate(); }
    await f.w.main.runtime.closeProfile();
    const back = await lost.dad.runtime.openProfile(lost.dad.row), again = await f.w.open(f.w.main.runtime, (await f.w.db.profile(row.id))!);
    if (!back.ok) throw new Error(back.reason);
    expect(await bothWays(f, back.session, again)).toEqual(BOTH_WAYS);
  });

  it('a family already stuck that then gets this version', async () => {
    before.on = true;
    const f = await family(), { lost, session, row } = await restoredAll(f);
    expect(await bothWays(f, lost.dad.session, session, 15)).toEqual(NOTHING);
    before.on = false;
    await f.w.main.runtime.closeProfile();
    const again = await f.w.open(f.w.main.runtime, (await f.w.db.profile(row.id))!);
    expect(await bothWays(f, lost.dad.session, again)).toEqual(BOTH_WAYS);
  });

  it('and one whose record has changed since: the version between is sent as well, so the other phone takes the newest', async () => {
    before.on = true;
    const f = await family(), { lost, session, row } = await restoredAll(f), had = lost.dad.session.snapshot()!.records.at(-1)!.version, root = vaultOf(lost.dad.session, f.me.pubkey).rootFp;
    await recordChange(f, session, 'https://second-media.example');
    await inTime(f, () => false, 5);
    before.on = false;
    await f.w.main.runtime.closeProfile();
    const again = await f.w.open(f.w.main.runtime, (await f.w.db.profile(row.id))!);
    expect(await bothWays(f, lost.dad.session, again)).toEqual(BOTH_WAYS);
    // The one that lists her new phone, the change, and once the phones have heard from each other the one with the new roots after the restore (04 §6).
    const newest = () => [lost.dad.session, again].map((x) => ({ version: x.snapshot()!.records.at(-1)!.version, newRoot: vaultOf(x, f.me.pubkey).rootFp !== root }));
    await inTime(f, () => newest().every((x) => x.newRoot)); expect(newest()).toEqual([{ version: had + 3, newRoot: true }, { version: had + 3, newRoot: true }]);
  });

  it('over a relay that asks for a sign-in', async () => {
    const f = await family(), lost = await exportedThenWroteTen(f);
    f.relay.asks.set('wss://relay.example', true);
    const { session, row } = await restored(f, lost.file);
    await resumeRecovery(session, wake(f));
    await finishRecovery(f, session, row, true);
    expect(await bothWays(f, lost.dad.session, session)).toEqual(BOTH_WAYS);
  });

  it('with three adults, each pair of them', async () => {
    const f = await family({ third: true }), gran = await f.phone('gran'), { lost, session } = await restoredAll(f);
    expect([await bothWays(f, lost.dad.session, session), await bothWays(f, gran.session, session), await bothWays(f, gran.session, lost.dad.session)]).toEqual([BOTH_WAYS, BOTH_WAYS, BOTH_WAYS]);
  });

  it('after a forgotten PIN too, when the phone gets a new key', async () => {
    const f = await family(), { lost, session, row } = await restoredAll(f);
    expect(await bothWays(f, lost.dad.session, session)).toEqual(BOTH_WAYS);
    await f.w.main.runtime.closeProfile(); const again = await signsInAgain(f, row);
    expect(await bothWays(f, lost.dad.session, again)).toEqual(BOTH_WAYS);
  });

  it('a phone the other parent replaced before gets nothing, nor does the one in use: nothing here tells which is which, so these two stay apart', async () => {
    const gone = { secretKey: fromHex('6d'.repeat(32), 32), pubkey: getPublicKey(fromHex('6d'.repeat(32), 32)) };
    const f = await family({ seed(sc) {
      sc.fact('dadPhone', 'dad', 'family', { type: 'device', item: deviceItemId(gone.pubkey), op: 'create', set: { device: gone.pubkey, label: 'Old phone', platform: 'web' } });
      sc.fact('dadPhone', 'dad', 'family', { type: 'device', item: deviceItemId(gone.pubkey), op: 'edit', set: { removal: { by: 'device', cut: '0' } } });
      sc.batch('dadPhone');
      pushRecord(sc, (last) => { const devices = last['devices'] as Record<string, string[]>, dad = sc.fx.people.dad.pubkey; return { devices: { ...devices, [dad]: [gone.pubkey, ...devices[dad]!] } }; });
    } });
    const { lost, session } = await restoredAll(f), inUse = wrapsTo(f, lost.dad.key.pubkey);
    expect(lost.dad.session.snapshot()!.ledger.devices.get(gone.pubkey)?.by).toBe('device');
    expect(await bothWays(f, lost.dad.session, session, 15)).toEqual(NOTHING);
    expect([wrapsTo(f, gone.pubkey), wrapsTo(f, lost.dad.key.pubkey) - inUse]).toEqual([0, 0]);
  });
});

/** Dad doesn't manage the family; his phone is lost, and he restores on a new one. Mum's phone, which does, counts the times it asks her to list a device. Both wrote before that. */
async function dadIsLost() {
  const f = await family({ who: 'dad' }), asked: string[] = [];
  const lost = await exportedThenWroteTen(f, async (_dad, mum) => { await save(mum, f.mum.pubkey, 31, 33); });
  const listens = (mum: ProfileSession): void => void mum.wantListDevices({ clock: f.w.clock, confirm: async () => { asked.push('asked'); return true; } } as never);
  /** Everything his new phone writes, kept from the relay until `letGo`: only its message about itself gets there. */
  const heldFacts = (): void => { const old = new Set(f.relay.events.map((e) => e.pubkey)); f.relay.holdBack((e) => e.kind === 4460 && !old.has(e.pubkey)); };
  const newKey = (dad: ProfileSession): Promise<string> => dad.withHost(async (h) => h.device.pubkey);
  /** Both read each other, old and new; Mum was asked once; the lost phone is out at one cut on both, and the record lists the new one. */
  const together = async (mum: ProfileSession, dad: ProfileSession): Promise<void> => {
    expect(await bothWays(f, mum, dad)).toEqual(BOTH_WAYS);
    expect(asked).toEqual(['asked']);
    await inTime(f, () => shown(dad, 31, 33) === 3 && shown(mum, 11, 20) === 10);
    expect([shown(dad, 1, 3), shown(dad, 11, 20), shown(dad, 31, 33), shown(mum, 1, 3), shown(mum, 11, 20)]).toEqual([3, 10, 3, 3, 10]);
    const cuts = [mum, dad].map((s) => s.snapshot()!.ledger.devices.get(lost.old.key.pubkey)!);
    expect(cuts.map((x) => x.by)).toEqual(['identity', 'identity']);
    expect(cuts[0]!.cut).toBe(cuts[1]!.cut);
    expect(mum.snapshot()!.records.at(-1)!.devices[f.dad.pubkey]).toEqual([lost.old.key.pubkey, await newKey(dad)]);
    expect(mum.fathom().followedKeys()).toEqual([]);
  };
  return { f, lost, asked, listens, heldFacts, newKey, together };
}
/** Days of the clock, with both phones running on. */
async function days(f: Family, n: number): Promise<void> {
  for (let i = 0; i < n * 4; i++) { await f.w.clock.advance(21_600_000); for (let k = 0; k < 400; k++) await setImmediate(); }
}

/** What the inbox saved for a message it had stopped trying, put as the version before wrote it: it waited for the removal of `listed` alone, with no word on whether the key named is followed. */
const leaveAsBefore = (phone: ProfileSession, member: string, listed: string): Promise<number> => phone.withHost(async (h) => {
  const text = `m:${member}${JSON.stringify([[listed, false]])}`;
  let a = 0x811c9dc5, b = 0x01000193, changed = 0;
  for (let i = 0; i < text.length; i++) { const c = text.charCodeAt(i); a = Math.imul(a ^ c, 0x01000193) >>> 0; b = Math.imul(b ^ c, 0x5bd1e995) >>> 0; }
  const saved = (await readSealedJson(h.keyStore, IDENTITY_INBOX_NAME))! as unknown as { v: number; tries: unknown[][] };
  for (const one of saved.tries) if (one[4] === `m:${member}` && one[5] !== '') { one[5] = `${a.toString(36)}.${b.toString(36)}.${text.length.toString(36)}`; changed++; }
  await writeSealedJson(h.keyStore, IDENTITY_INBOX_NAME, saved);
  return changed;
});

describe('D3. the parents\' phones find each other again when the other parent has two devices (05 §5)', { timeout: 180_000 }, () => {
  const parted = async () => {
    const laptop = newDeviceKey(insecureSeededRng('the second device of the other parent'));
    const f = await family({ dadLaptop: laptop }), { lost, session } = await restoredAll(f, true), devices = [lost.dad.key.pubkey, laptop.pubkey];
    // What the old phone sent them while it was in use isn't the new one's: that one reaches the relay only from here on.
    const inUse = devices.map((d) => wrapsTo(f, d));
    return { f, session, dad: lost.dad.session, toDevices: () => devices.map((d, i) => wrapsTo(f, d) - inUse[i]!) };
  };
  const versionOf = (s: ProfileSession): number => s.snapshot()!.records.at(-1)!.version;
  /** The other parent presses to have what waits for them opened. The clock goes slowly: the signer's own work takes real time, and a minute of the clock is all it is given. */
  const opens = async (f: Family, dad: ProfileSession, upTo: number): Promise<number> => {
    dad.openMessages();
    for (let n = 0; n < 150 && versionOf(dad) < upTo; n++) { await f.w.clock.advance(200); await new Promise((yes) => setTimeout(yes, 20)); }
    return versionOf(dad);
  };

  it('once the other parent has opened their own messages in My Signet, and not before', async () => {
    const { f, session, dad, toDevices } = await parted(), was = versionOf(dad);
    expect(await bothWays(f, dad, session, 6)).toEqual(NOTHING);
    // Nothing goes to a device whose binding the new phone can't read: only to the person.
    expect({ is: versionOf(dad), toDevices: toDevices() }).toEqual({ is: was, toDevices: [0, 0] });
    expect(await opens(f, dad, was + 1)).toBe(was + 1); expect(await bothWays(f, dad, session)).toEqual(BOTH_WAYS);
  });

  it('and with one press when the family\'s details have changed since the restore', async () => {
    const { f, session, dad } = await parted(), was = versionOf(dad);
    await inTime(f, () => false, 3); await recordChange(f, session, 'https://media.example'); await inTime(f, () => false, 3); expect([versionOf(session), versionOf(dad)]).toEqual([was + 2, was]);
    expect(await opens(f, dad, was + 2)).toBe(was + 2); expect(await bothWays(f, dad, session)).toEqual(BOTH_WAYS);
  });
});

describe('D2. the parent who doesn\'t manage the family restores: the other phone fetches what the new one wrote as soon as its message names it (02 §2, 05 §6)', { timeout: 180_000 }, () => {
  it('with the other phone on', async () => {
    const g = await dadIsLost(), { f, lost } = g, mum = lost.dad.session;
    g.listens(mum);
    const { session, row } = await restored(f, lost.file);
    await finishRecovery(f, session, row);
    await g.together(mum, session);
  });

  it('with the other phone off until days later', async () => {
    const g = await dadIsLost(), { f, lost } = g;
    await lost.dad.runtime.closeProfile();
    const { session, row } = await restored(f, lost.file);
    await finishRecovery(f, session, row);
    await days(f, 5);
    const back = await lost.dad.runtime.openProfile(lost.dad.row);
    if (!back.ok) throw new Error(back.reason);
    g.listens(back.session);
    await g.together(back.session, session);
  });

  it.each([['at once', 0], ['after nine days, when it has stopped trying the message', 9]] as const)('with the message there before the facts, and the other app opened again in between, %s', async (_name, wait) => {
    const g = await dadIsLost(), { f, lost } = g, mum = lost.dad.session, { session, row } = await restored(f, lost.file);
    g.heldFacts();
    await finishRecovery(f, session, row);
    const wanted = [{ member: f.dad.pubkey, device: await g.newKey(session) }];
    expect(await inTime(f, () => mum.fathom().followedKeys().length > 0), 'the message is read').toBe(true);
    expect(mum.fathom().followedKeys()).toEqual(wanted);
    await days(f, wait);
    expect(mum.fathom().followedKeys()).toEqual(wanted);
    await lost.dad.runtime.closeProfile();
    expect(g.asked, 'nobody was asked before the reopening').toEqual([]);
    const back = await lost.dad.runtime.openProfile(lost.dad.row);
    if (!back.ok) throw new Error(back.reason);
    g.listens(back.session);
    expect(back.session.fathom().followedKeys(), 'nothing of it is kept over an opening').toEqual([]);
    // Read again shows as the key being followed or as the question: with the removal here already she is asked at once, says yes, and a listed key isn't a followed one any more.
    expect(await inTime(f, () => back.session.fathom().followedKeys().length > 0 || g.asked.length > 0, 3), 'the message is read again').toBe(true);
    f.relay.letGo();
    await g.together(back.session, session);
  });

  it('in a family already apart, once the other phone gets this version', async () => {
    deaf.on = true;
    const g = await dadIsLost(), { f, lost } = g, { session, row } = await restored(f, lost.file);
    g.listens(lost.dad.session);
    await finishRecovery(f, session, row);
    expect(await bothWays(f, lost.dad.session, session, 15)).toEqual(NOTHING);
    await days(f, 9);
    expect(g.asked).toEqual([]);
    expect(await leaveAsBefore(lost.dad.session, f.dad.pubkey, lost.old.key.pubkey), 'it has stopped trying the message').toBe(1);
    await lost.dad.runtime.closeProfile();
    deaf.on = false;
    const back = await lost.dad.runtime.openProfile(lost.dad.row);
    if (!back.ok) throw new Error(back.reason);
    g.listens(back.session);
    await g.together(back.session, session);
  });

  it('her answer decides whether the family lists the new phone and hers goes on fetching from it; her new keys wait for a yes (04 §5)', async () => {
    const g = await dadIsLost(), { f, lost } = g, mum = lost.dad.session, answers: string[] = [];
    let answer: (yes: boolean) => void = () => undefined;
    mum.wantListDevices({ clock: f.w.clock, confirm: () => { answers.push('asked'); return new Promise<boolean>((yes) => { answer = yes; }); } } as never);
    const { session, row } = await restored(f, lost.file), listed = () => mum.snapshot()!.records.at(-1)!.devices[f.dad.pubkey];
    await finishRecovery(f, session, row);
    expect(await bothWays(f, mum, session), 'she hasn\'t answered').toEqual(['accepted, 1 shown', 'parked, 0 shown']);
    expect(answers).toEqual(['asked']);
    answer(false);
    expect(await inTime(f, () => mum.fathom().followedKeys().length === 0, 3), 'she said no').toBe(true);
    expect(await bothWays(f, mum, session, 15)).toEqual(['not held, 0 shown', 'parked, 0 shown']);
    expect(answers, 'one no answers the message as well').toEqual(['asked']);
    expect(listed()).toEqual([lost.old.key.pubkey]);
  });

  it('after days without an answer, a yes is enough: each reads the other, what was written meanwhile too', async () => {
    const g = await dadIsLost(), { f, lost } = g, mum = lost.dad.session;
    let answer: (yes: boolean) => void = () => undefined;
    mum.wantListDevices({ clock: f.w.clock, confirm: () => new Promise<boolean>((yes) => { answer = yes; }) } as never);
    const { session, row } = await restored(f, lost.file);
    await finishRecovery(f, session, row);
    expect(await bothWays(f, mum, session)).toEqual(['accepted, 1 shown', 'parked, 0 shown']);
    const n = next + 1; await days(f, 3);
    answer(true);
    expect(await inTime(f, () => shown(session, n, n) === 1), 'what she wrote before her yes').toBe(true);
    expect(await bothWays(f, mum, session)).toEqual(BOTH_WAYS);
  });

  it('before her answer no key or root goes to the new phone and none is taken from it, also over an opening; what it wrote is fetched meanwhile, and after her yes its keys are taken', async () => {
    const g = await dadIsLost(), { f, lost } = g, mum = lost.dad.session, answers: string[] = [], v = f.sc.fx.vaults.dad, tier = v.tiers.family!, first = epochId(1, v.root), later = epochId(7, v.root);
    let answer: (yes: boolean) => void = () => undefined;
    const says = (at: ProfileSession): void => void at.wantListDevices({ clock: f.w.clock, confirm: () => { answers.push('asked'); return new Promise<boolean>((yes) => { answer = yes; }); } } as never);
    const { session, row } = await restored(f, lost.file);
    g.heldFacts(); says(mum);
    await finishRecovery(f, session, row);
    const his = await session.withHost(async (h) => h.device), knows = (at: ProfileSession): boolean => at.snapshot()!.ledger.devices.has(his.pubkey);
    expect(await inTime(f, () => answers.length > 0), 'she is asked on the message and the notice alone').toBe(true);
    expect([knows(mum), mum.fathom().followedKeys().map((x) => x.device)]).toEqual([false, [his.pubkey]]);
    const offers = async (at: ProfileSession): Promise<unknown> => {
      const me = await at.withHost(async (h) => h.device.pubkey);
      f.relay.events.push(keyMessage({ from: his, to: me, binding: at.snapshot()!.ledger.devices.get(me)!.bindingFactId, vaultId: v.vaultId, tier, keys: { [first]: toHex(tierKey(v.root, first, tier)), [later]: OTHER_KEY }, at: f.w.clock.nowSeconds() }));
      await inTime(f, () => false, 6);
      return { sent: wrapsTo(f, his.pubkey), taken: await at.withHost(async (h) => h.fathom().canReadEpoch(tier, later)) };
    };
    expect(await offers(mum), 'its facts aren\'t here').toEqual({ sent: 0, taken: false });
    await lost.dad.runtime.closeProfile();
    const back = await lost.dad.runtime.openProfile(lost.dad.row);
    if (!back.ok) throw new Error(back.reason);
    says(back.session);
    expect(await inTime(f, () => answers.length > 1), 'the question comes back').toBe(true);
    f.relay.letGo();
    expect(await inTime(f, () => knows(back.session)), 'its facts are fetched before the answer').toBe(true);
    expect(await offers(back.session), 'its facts are here').toEqual({ sent: 0, taken: false });
    answer(true);
    expect(await inTime(f, () => wrapsTo(f, his.pubkey) > 0), 'her keys go once it is listed').toBe(true);
    const taken = async (): Promise<boolean> => back.session.withHost(async (h) => h.fathom().canReadEpoch(tier, later));
    for (let n = 0; n < 20 && !await taken(); n++) await inTime(f, () => false, 1);
    expect([await taken(), answers.length], 'the keys it had sent before are taken now, with nothing sent again').toEqual([true, 2]);
  });

  it('her no holds for good, though her app is closed before it has read the message again: nothing follows the new phone, and nobody asks', async () => {
    const g = await dadIsLost(), { f, lost } = g, mum = lost.dad.session, answers: string[] = [];
    let answer: (yes: boolean) => void = () => undefined;
    const { session, row } = await restored(f, lost.file);
    g.heldFacts();
    mum.wantListDevices({ clock: f.w.clock, confirm: () => { answers.push('asked'); return new Promise<boolean>((yes) => { answer = yes; }); } } as never);
    await finishRecovery(f, session, row);
    const device = await g.newKey(session);
    expect(await inTime(f, () => answers.length > 0), 'she is asked').toBe(true);
    expect(mum.fathom().followedKeys().map((x) => x.device)).toEqual([device]);
    answer(false);
    // The clock stands still, so the inbox makes no pass between her no and the closing.
    for (let k = 0; k < 5000 && mum.fathom().followedKeys().length > 0; k++) await setImmediate();
    expect(mum.fathom().followedKeys()).toEqual([]);
    await lost.dad.runtime.closeProfile();
    const back = await lost.dad.runtime.openProfile(lost.dad.row);
    if (!back.ok) throw new Error(back.reason);
    back.session.wantListDevices({ clock: f.w.clock, confirm: async () => { answers.push('asked again'); return true; } } as never);
    f.relay.letGo();
    const followed: string[] = [];
    await inTime(f, () => { followed.push(...back.session.fathom().followedKeys().map((x) => x.device)); return followed.length > 0 || answers.length > 1; }, 30);
    await days(f, 2);
    expect({ answers, followed, now: back.session.fathom().followedKeys() }).toEqual({ answers: ['asked'], followed: [], now: [] });
    expect([back.session.snapshot()!.ledger.devices.has(device), back.session.snapshot()!.records.at(-1)!.devices[f.dad.pubkey]]).toEqual([false, [lost.old.key.pubkey]]);
  });

  it('but not a message about a device that the lost phone, or anyone outside the family, sends: nothing is fetched and nobody is asked', async () => {
    const g = await dadIsLost(), { f, lost } = g, mum = lost.dad.session, { mum: me, dad } = f, rng = insecureSeededRng('false messages');
    g.listens(mum);
    const tier = f.sc.fx.vaults.dad.tiers.family!;
    const evidence = (device: DeviceKey, signer: DeviceKey) => {
      const deviceFact = signDeterministic({ kind: 4460, created_at: f.w.clock.nowSeconds(), tags: [['v', tier], ['c', '1']], content: 'sealed' }, device.secretKey);
      return { deviceFact, batch: signDeterministic(buildBatchTemplate({ device: device.pubkey, n: 1, prev: null, range: [1, 1], factIds: [deviceFact.id], saltHex: '6b'.repeat(16), createdAt: f.w.clock.nowSeconds() }), signer.secretKey) };
    };
    const say = (device: DeviceKey, add: string, selfBinding?: ReturnType<typeof evidence>) => f.relay.events.push(buildDevicesHello({ device, recipient: me.pubkey, member: dad.pubkey, add, ...(selfBinding ? { selfBinding } : {}), rng, clock: f.w.clock }));
    say(lost.old.key, UNHEARD.pubkey);
    say(UNHEARD, UNHEARD.pubkey, evidence(UNHEARD, OUTSIDER));
    say(UNHEARD, UNHEARD.pubkey, evidence(UNHEARD, lost.old.key));
    say(lost.old.key, lost.old.key.pubkey, evidence(lost.old.key, dad.key));
    const followed: string[] = [];
    await inTime(f, () => { followed.push(...mum.fathom().followedKeys().map((x) => x.device)); return followed.length > 0; }, 20);
    expect([followed, g.asked]).toEqual([[], []]);
    // The same message with his own signature is followed, so what was missing is that.
    say(UNHEARD, UNHEARD.pubkey, evidence(UNHEARD, dad.key));
    expect(await inTime(f, () => mum.fathom().followedKeys().length > 0)).toBe(true);
    expect(mum.fathom().followedKeys()).toEqual([{ member: dad.pubkey, device: UNHEARD.pubkey }]);
  });
});

type Child = 'sam' | 'ada';
const childEntry = (sc: ReturnType<typeof scenario>, child: Child) => sc.fx.records.at(-1)!.vaults.find((v) => v.vaultId === sc.fx.vaults[child].vaultId)!;
/** The children's configurations as a guardian's phone writes them when it makes the child. */
const configuredBy = (by: 'mum' | 'dad') => (sc: ReturnType<typeof scenario>): void => {
  const device = PHONE[by] as 'mumPhone', guardians = [sc.fx.people.mum.pubkey, sc.fx.people.dad.pubkey];
  for (const child of ['sam', 'ada'] as const) {
    const at = childEntry(sc, child);
    sc.fact(device, child, 'keepers', vaultConfigFact(at, { own: [at.pubkey, ...guardians], keepers: guardians }, at.rootFp, '2026-01-01T00:00:00.000Z').content as never);
  }
  sc.batch(device);
};
/** Who wrote what this phone holds as the child's configuration. */
const configuredFor = (f: Family, s: ProfileSession, child: Child): string[] => {
  const snap = s.snapshot()!, state = foldedConfigItems(snap).get(f.sc.fx.vaults[child].vaultId)?.result.state as unknown as { factIds: string[] } | undefined;
  return [...new Set((state?.factIds ?? []).map((id) => snap.ledger.facts.get(id)?.author ?? '?'))];
};
/** Both phones run on; what each then reads of the other's, and on the restored phone what the Core says to each message to it that is a key delivery, to name the reason where one fails. */
async function apartOrNot(f: Family, other: ProfileSession, session: ProfileSession, rounds = 20): Promise<{ got: string[]; why: string }> {
  const got = await bothWays(f, other, session, rounds), me = await session.withHost(async (h) => h.device.pubkey), said: string[] = [];
  if (JSON.stringify(got) !== JSON.stringify(BOTH_WAYS)) for (const e of f.relay.events.filter((x) => x.kind === 1059 && x.tags.some((t) => t[0] === 'p' && t[1] === me))) {
    const r = await session.fathom().acceptDeviceEpochEnvelope(wireJson(e), { expectedRecord: session.snapshot()!.ledger.record.eventId }) as { kind: string; reason?: string };
    if (r.reason !== 'unsupported-inner' && r.reason !== 'invalid-envelope') said.push(`${r.kind} ${r.reason ?? ''}`);
  }
  return { got, why: `the keys: ${said.join(', ')}; the children's configurations here by ${JSON.stringify([configuredFor(f, session, 'sam'), configuredFor(f, session, 'ada')])}, there by ${JSON.stringify([configuredFor(f, other, 'sam'), configuredFor(f, other, 'ada')])}` };
}
/** Sam's phone is removed after the export, and Dad's phone alone answers it. After the restore it answers again, and the restored phone gets that configuration before any of his keys. */
async function answeredByDad() {
  const f = await family(), phone = f.sc.fx.devices.samPhone.pubkey, dadKey = f.sc.fx.devices.dadPhone.pubkey;
  let cut: string | null = null;
  const lost = await exportedThenWroteTen(f, async (s, dad) => {
    quiet.person = f.mum.pubkey;
    const closed = await s.withHost((h) => h.fathom().closeChildDevice(h.signer, phone));
    if (!closed.ok) throw new Error(JSON.stringify(closed));
    cut = s.snapshot()!.ledger.devices.get(phone)!.cut;
    expect(await inTime(f, () => [s, dad].every((x) => configuredFor(f, x, 'sam').join() === dadKey)), 'his answer on both phones').toBe(true);
    expect(quiet.times).toBeGreaterThan(0);
    quiet.person = null;
  });
  const { session, row } = await restored(f, lost.file), me = await session.withHost(async (h) => h.device.pubkey), dad = lost.dad.session;
  const his = (e: VerifiedEvent): boolean => e.kind === 4460 && e.pubkey === dadKey && readFactTags(e)?.tierId === f.sc.fx.vaults.sam.tiers.keepers, old = new Set(f.relay.events.filter(his).map((e) => e.id));
  f.relay.holdBack((e) => e.kind === 1059 && e.tags.some((t) => t[0] === 'p' && t[1] === me));
  await finishRecovery(f, session, row);
  expect(await inTime(f, () => { const last = f.relay.events.filter((e) => his(e) && !old.has(e.id)).at(-1); return last !== undefined && statusOf(session, last.id) !== 'not held' && f.relay.kept.length > 0; }), 'his later configuration here, his keys sent').toBe(true);
  f.relay.letGo();
  return { f, lost, session, row, me, dad, phone, cut };
}
/** An ordinary restore by `who`, nothing removed after the export: the other parent's phone set up the children's devices and wrote their configurations. */
async function configuredByTheOther(who: 'mum' | 'dad') {
  const other = who === 'mum' ? 'dad' : 'mum', f = await family({ who, kids: other, seed: configuredBy(other) }), lost = await exportedThenWroteTen(f), asked: string[] = [];
  if (who === 'dad') lost.dad.session.wantListDevices({ clock: f.w.clock, confirm: async () => { asked.push('asked'); return true; } } as never);
  const { session, row } = await restored(f, lost.file);
  await finishRecovery(f, session, row);
  if (who === 'dad') expect(await inTime(f, () => asked.length > 0), 'the managing guardian is asked').toBe(true);
  return { f, lost, session, row, dad: lost.dad.session };
}

describe('D4. a guardian is invited, has not joined, and the managing guardian invites them again (01 §6)', { timeout: 180_000 }, () => {
  const secretKey = fromHex('9a'.repeat(32), 32), gran = { secretKey, pubkey: getPublicKey(secretKey) }, hers = fakeSigner({ key: gran }), signal = new AbortController().signal;
  /** The family's record names her, without a vault. */
  const invitedFamily = () => family({ seed: (sc) => pushRecord(sc, (last) => ({ guardians: [...(last['guardians'] as unknown[]), { pubkey: gran.pubkey, name: 'Gran', colour: 'red' }] })) });
  const toHer = (e: VerifiedEvent): boolean => e.kind === 1059 && e.tags.some((t) => t[0] === 'p' && t[1] === gran.pubkey);
  /** The relay loses what was sent to her so far. */
  const lose = (f: Family): void => { for (let i = f.relay.events.length - 1; i >= 0; i--) if (toHer(f.relay.events[i]!)) f.relay.events.splice(i, 1); };
  /** Whether every version of the record is on the relay for her, from the family's first on: what her phone needs to find the family. */
  const findsFamily = async (f: Family, session: ProfileSession): Promise<boolean> => {
    const found = new Set((await Promise.all(f.relay.events.filter(toHer).map((wrap) => openIdentityWrap({ wrap, signer: hers })))).flatMap((o) => (o.ok && o.kind === 'record' ? [o.record.id] : [])));
    return session.snapshot()!.records.every((r) => found.has(r.eventId));
  };
  const again = async (f: Family, session: ProfileSession): Promise<void> => {
    expect(await session.withHost((h) => beginAddGuardian(h, f.w.rng, { guardian: gran.pubkey, name: 'Gran', colour: 'red' }))).toEqual({ ok: true });
    expect(await session.withHost((h) => runAddGuardian(h, f.w.familyPorts, signal))).toEqual({ status: 'done' });
  };

  it('on the same phone after the 7 days, with the first copies of the record gone from the relay: they are sent again with the new invitation, and not before', async () => {
    const f = await invitedFamily(), { session } = await f.phone('mum'), { clock } = f.w;
    await session.withHost((h) => writeIssuedInvites(h, clock, [{ guardian: gran.pubkey, code: 'c0'.repeat(16), issuedAt: clock.nowSeconds() - 7 * 86_400 - 1, spent: false }]));
    await catchUpTurns(f, () => findsFamily(f, session), 'every version on the relay for her');
    lose(f);
    for (let i = 0; i < 10; i++) { await clock.advance(60_000); for (let k = 0; k < 200; k++) await setImmediate(); }
    expect(f.relay.events.filter(toHer)).toEqual([]);
    await again(f, session);
    for (let i = 0; i < 30 && !(await findsFamily(f, session)); i++) { await clock.advance(60_000); for (let k = 0; k < 200; k++) await setImmediate(); }
    expect(await findsFamily(f, session)).toBe(true);
  });

  it('from a restored phone: they find the family, join by the new invitation and are sent the children\'s current roots; the lost phone\'s invitation opens nothing', async () => {
    const lostCode = 'c0'.repeat(16), f = await invitedFamily(), { clock, rng } = f.w;
    const old = await f.phone('mum');
    await old.session.withHost((h) => writeIssuedInvites(h, clock, [{ guardian: gran.pubkey, code: lostCode, issuedAt: clock.nowSeconds(), spent: false }]));
    expect(await old.session.withHost((h) => openInvites(h, clock))).toHaveLength(1);
    const made = await old.session.withHost((h) => makeExport(h, { clock, rng, app: 'fathom test' })); if (!made.ok) throw new Error(made.reason);
    await old.session.settled(); await old.runtime.closeProfile();
    lose(f);
    const { session, row } = await restored(f, made.bytes);
    await finishRecovery(f, session, row);
    expect(await session.withHost((h) => openInvites(h, clock)), 'an invitation is in no backup').toEqual([]);

    const version = session.snapshot()!.ledger.record.version;
    await again(f, session);
    expect(session.snapshot()!.ledger.record.version).toBe(version);
    const invites = await session.withHost((h) => openInvites(h, clock));
    expect(invites.map((i) => i.name)).toEqual(['Gran']); expect(invites[0]!.code).not.toBe(lostCode);

    /** Her device answers an invitation with `code` (06 §5 (b)), and Mum says yes to whatever is offered: how it was judged, and whether her vault is listed. */
    const answer = async (code: string): Promise<[string, boolean]> => {
      const { familyId, managing } = session.snapshot()!.ledger.record, device = newDeviceKey(rng).pubkey, offers: GuardianOffers = new Map();
      const vault = { vaultId: newId(rng), tiers: { private: newId(rng), family: newId(rng) }, rootFp: rootFingerprint(newRoot(rng)) };
      const hello: GuardianHello = { id: toHex(rng.bytes(32)), sender: device, code, vault, proof: await hers.nip44.encrypt(managing, guardianJoinPlaintext(familyId, code, vault, device)) };
      const outcome = await session.withHost((h) => judgeGuardianHello(h, clock, clock, signal, hello, offers, () => undefined));
      expect(await session.withHost((h) => runListGuardianVaults(h, f.w.familyPorts, signal, offers))).toEqual({ status: 'done' });
      return [outcome, session.snapshot()!.ledger.record.vaults.some((v) => v.pubkey === gran.pubkey && v.vaultId === vault.vaultId)];
    };
    expect(await answer(lostCode)).toEqual(['done', false]);
    expect(await answer(invites[0]!.code)).toEqual(['waiting', true]);
    const { record } = session.snapshot()!.ledger, wanted = record.vaults.filter((v) => record.children.some((c) => c.pubkey === v.pubkey)).map((v) => `${v.vaultId} ${currentRootOf(session.snapshot()!, v)}`).sort();
    const got = async (): Promise<string[]> => {
      const locks = await Promise.all(f.relay.events.filter(toHer).map((wrap) => openRootLock({ wrap, signer: hers })));
      return [...new Set(locks.flatMap((l) => (l.ok ? [`${l.vaultId} ${rootFingerprint(l.root)}`] : [])))].sort();
    };
    expect(wanted).toHaveLength(2);
    await catchUpTurns(f, async () => (await got()).length >= 2, 'the locks on the relay');
    expect(await got()).toEqual(wanted);
    await catchUpTurns(f, () => findsFamily(f, session), 'every version on the relay for her');
  });
});

describe('E. the other guardian\'s phone wrote the newest configuration of a child\'s vault (04 §5)', { timeout: 180_000 }, () => {
  it('both ways work though his later answer to a removal comes before his keys', async () => {
    const g = await answeredByDad(), { got, why } = await apartOrNot(g.f, g.dad, g.session);
    expect(got, why).toEqual(BOTH_WAYS);
    for (const s of [g.session, g.dad]) expect(s.snapshot()!.ledger.devices.get(g.phone)).toMatchObject({ by: 'identity', cut: g.cut });
  });

  it('a family already stuck is freed once the restored phone has this version, by the deliveries still on the relay', async () => {
    // As in the version that got them stuck: it also wrote a first configuration at once, where this one waits a while (04 §6) and doesn't get stuck.
    holding.on = true; eager.on = true;
    const g = await answeredByDad(), { f } = g;
    expect(await bothWays(f, g.dad, g.session)).toEqual(['parked, 0 shown', 'parked, 0 shown']);
    await f.w.main.runtime.closeProfile();
    holding.on = false; eager.on = false;
    // Nothing is sent to it anew: what was there while it was stuck is enough.
    const had = new Set(f.relay.events.map((e) => e.id));
    f.relay.holdBack((e) => e.kind === 1059 && !had.has(e.id) && e.tags.some((t) => t[0] === 'p' && t[1] === g.me));
    const again = await f.w.open(f.w.main.runtime, (await f.w.db.profile(g.row.id))!), { got, why } = await apartOrNot(f, g.dad, again);
    expect(got, why).toEqual(BOTH_WAYS);
  });

  it.each([['managing guardian', 'mum'], ['other guardian', 'dad']] as const)('both ways work after an ordinary restore by the %s', async (_name, who) => {
    const g = await configuredByTheOther(who), { got, why } = await apartOrNot(g.f, g.dad, g.session);
    expect(got, why).toEqual(BOTH_WAYS);
  });

  it('a new guardian reads the parent who wrote it, though his phone was off until she had the children\'s roots', async () => {
    const f = await family({ third: true, joins: true, seed: configuredBy('dad') }), mum = await f.phone('mum'), gran = await f.phone('gran'), sam = f.sc.fx.vaults.sam;
    let holds = false;
    const look = async (): Promise<boolean> => (holds = await gran.session.withHost(async (h) => (await h.keyStore.get(rootKeyName(sam.vaultId, rootFingerprint(sam.root)))) !== null));
    for (let i = 0; i < 40 && !(holds && gran.session.snapshot()!.ledger.devices.has(mum.key.pubkey)); i++) { await inTime(f, () => false, 1); await look(); }
    expect(holds, 'she has Sam\'s root').toBe(true);
    const dad = await f.phone('dad'), { got, why } = await apartOrNot(f, dad.session, gran.session);
    expect(got, why).toEqual(BOTH_WAYS);
    expect(await bothWays(f, mum.session, gran.session, 12)).toEqual(BOTH_WAYS);
  });
});

const keyOf = (byte: string): DeviceKey => ({ secretKey: fromHex(byte.repeat(32), 32), pubkey: getPublicKey(fromHex(byte.repeat(32), 32)) });
/** Phones the other guardian had: removed before the export, after it, and by a removal under an older root of Sam's vault that only the configuration the delivered keys open names. */
const HAD = { before: keyOf('61'), after: keyOf('62'), hidden: keyOf('63') } as const;
/** Someone who isn't in the family, a device of theirs that nothing here speaks of, and one that says it is the other guardian's. */
const OUTSIDER = keyOf('64'), UNHEARD = keyOf('65'), CLAIMS = keyOf('66'), SAMS_OLD_ROOT = '67'.repeat(32);

/**
 * `who` restores; the other guardian's phone wrote the children's configurations, and every message to the restored phone is kept back until `letGo`. `offer` hands it one made here instead,
 * with the other guardian's real `family` keys: whoever once had them can make one.
 */
async function offered(who: 'mum' | 'dad') {
  const other = who === 'mum' ? 'dad' : 'mum', phone = PHONE[other] as 'mumPhone';
  const removal = (sc: ReturnType<typeof scenario>, gone: DeviceKey) => ({ type: 'device' as const, item: deviceItemId(gone.pubkey), op: 'edit' as const,
    set: { removal: { by: 'identity', cut: '0', event: sc.fx.signAs(other, { kind: 4469, created_at: 1_700_000_000, tags: [['p', gone.pubkey], ['cut', '0'], ['app', 'fathom']], content: '' }) } } });
  const f = await family({ who, kids: other, seed(sc) {
    // Removed devices stay listed (01 §3). Not where the managing guardian restores: their record doesn't reach a guardian with several listed devices (05 §5), so nothing could follow.
    if (who === 'dad') listDevices(sc, other, ...Object.values(HAD));
    for (const gone of Object.values(HAD)) sc.fact(phone, other, 'family', { type: 'device', item: deviceItemId(gone.pubkey), op: 'create', set: { device: gone.pubkey, label: 'Old phone', platform: 'web' } });
    sc.fact(phone, other, 'family', removal(sc, HAD.before));
    configuredBy(other)(sc);
    const sam = sc.fx.vaults.sam, epoch = epochId(1, SAMS_OLD_ROOT), own = sam.tiers.own!, was = [rootFingerprint(sam.root), rootFingerprint(SAMS_OLD_ROOT)];
    sc.fact(phone, 'sam', 'keepers', { type: 'vault.config', item: sam.vaultId, op: 'edit', set: { roots: Object.fromEntries(was.map((fp) => [fp, { created: '2026-01-01T00:00:00.000Z' }])) } });
    sc.batch(phone);
    sc.events.push(sealFact({ key: keyOf('68'), tierId: own, epochId: epoch, tierKey: tierKey(SAMS_OLD_ROOT, epoch, own), content: { v: 1, ...removal(sc, HAD.hidden), l: '5' }, counter: 1, createdAt: 1_700_000_000, rng: insecureSeededRng('hidden removal') }));
    // It binds itself to the other guardian, but the batch that should confirm it is signed by the outsider.
    const claim = sc.fact(CLAIMS, other, 'family', { type: 'device', item: deviceItemId(CLAIMS.pubkey), op: 'create', set: { device: CLAIMS.pubkey, label: 'Device', platform: 'web', record_version: 1 } });
    const signed = signDeterministic(buildBatchTemplate({ device: CLAIMS.pubkey, n: 1, prev: null, range: [1, 1], factIds: [claim.id], saltHex: '6b'.repeat(16), createdAt: 1_700_000_000 }), OUTSIDER.secretKey);
    sc.fact(CLAIMS, other, 'family', { type: 'batch', item: signed.id.slice(0, 32), op: 'create', set: { batch: signed } });
  } });
  const sam = f.sc.fx.vaults.sam, keepOldRoot = (s: ProfileSession) => s.withHost((h) => storeRoot(h.keyStore, sam.vaultId, SAMS_OLD_ROOT)), asked: string[] = [];
  const lost = await exportedThenWroteTen(f, async (_old, theirs) => {
    const saved = await theirs.fathom().save({ vaultOwner: f.other.pubkey, tierName: 'family', content: removal(f.sc, HAD.after) as never });
    if (!saved.ok) throw new Error(JSON.stringify(saved));
  });
  const dad = lost.dad.session;
  await keepOldRoot(dad);
  if (who === 'dad') dad.wantListDevices({ clock: f.w.clock, confirm: async () => { asked.push('asked'); return true; } } as never);
  const { session, row } = await restored(f, lost.file), me = await session.withHost(async (h) => h.device.pubkey);
  await keepOldRoot(session);
  f.relay.holdBack((e) => e.kind === 1059 && e.tags.some((t) => t[0] === 'p' && t[1] === me));
  await finishRecovery(f, session, row);
  if (who === 'dad') expect(await inTime(f, () => asked.length > 0), 'the managing guardian is asked').toBe(true);
  const v = f.sc.fx.vaults[other], tier = v.tiers.family!, theirs = lost.dad.key;
  expect(await inTime(f, () => f.relay.kept.length > 0), 'the rightful keys are sent').toBe(true);
  let made = 0;
  /** `to`: whose device key it is made for; `cites`: the binding it names. */
  const wrap = (sender: DeviceKey, o: { to?: string; cites?: string } = {}): string => {
    const rng = insecureSeededRng(`offered ${++made}`), once = keyOf((0x70 + made % 16).toString(16)), to = o.to ?? me, epoch = epochId(1, v.root);
    const cites = o.cites ?? session.snapshot()!.ledger.devices.get(me)!.bindingFactId, key = nip44.getConversationKey(sender.secretKey, to);
    const inner = signDeterministic({ kind: 4462, created_at: 1_700_000_000, tags: [['p', to], ['e', cites]], content: nip44.encrypt(JSON.stringify({ v: 1, type: 'epochs', vault: v.vaultId, tiers: { [tier]: { [epoch]: toHex(tierKey(v.root, epoch, tier)) } } }), key, rng.bytes(32)) }, sender.secretKey);
    const seal = signDeterministic({ kind: 13, created_at: 1_700_000_000, tags: [], content: nip44.encrypt(wireJson(inner), key, rng.bytes(32)) }, sender.secretKey);
    return wireJson(signDeterministic({ kind: 1059, created_at: 1_700_000_000, tags: [['p', to]], content: nip44.encrypt(wireJson(seal), nip44.getConversationKey(once.secretKey, to), rng.bytes(32)) }, once.secretKey));
  };
  const offer = async (wire: string): Promise<string> => {
    for (let k = 0; k < 200; k++) {
      const r = await session.fathom().acceptDeviceEpochEnvelope(wire, { expectedRecord: session.snapshot()!.ledger.record.eventId });
      if (r.kind === 'refused' && ['busy', 'cancelled', 'stale-record'].includes(r.reason)) { await setImmediate(); continue; }
      return r.kind === 'accepted' ? `accepted, ${r.added} new` : `${r.kind}: ${r.reason}`;
    }
    return 'never answered';
  };
  /** The other guardian's keys this phone has stored: the accepted set, as it lies in its protected storage. */
  const stored = () => session.withHost(async (h) => { const raw = await h.keyStore.get(`epoch-set:${tier}`); return raw && toHex(raw); });
  const lostBinding = session.snapshot()!.ledger.devices.get(lost.old.key.pubkey)!.bindingFactId;
  /** Every delivery that must bring nothing, and what is said to it. One whose sender isn't known (yet) is kept and held, never taken (06 §6): the record doesn't list it, or lists it and its binding can't be read here,
   * so that it was tried and not shown live. One from a device removed here is laid by, not refused for good (04 §5). `read`: whether this phone reads the other guardian's facts by now. */
  const wrong = (read: boolean): [string, string, string][] => { const gone = read ? 'held: sender-removed' : 'held: missing-proof'; return [
    ['removed before the export', wrap(HAD.before), gone],
    ['removed after the export', wrap(HAD.after), gone],
    ['removed under a root only the new configuration names', wrap(HAD.hidden), gone],
    ['a device nothing speaks of', wrap(UNHEARD), 'held: missing-proof'],
    ['an outsider\'s device that says it is the other guardian\'s', wrap(CLAIMS), 'held: missing-proof'],
    ['Sam\'s phone, for the other guardian\'s vault', wrap(f.sc.fx.devices.samPhone), read ? 'refused: sender-not-bound' : 'held: missing-proof'],
    ['the lost phone itself, for the other guardian\'s vault', wrap(lost.old.key), 'held: sender-removed'],
    ['made for the lost phone\'s key', wrap(theirs, { to: lost.old.key.pubkey, cites: lostBinding }), 'refused: not-addressed-to-device'],
    ['made for this phone, but naming the lost phone\'s binding', wrap(theirs, { cites: lostBinding }), 'refused: recipient-not-bound'],
  ]; };
  /** Every message the relay has for the restored phone. */
  const rightful = (): string[] => f.relay.events.filter((e) => e.kind === 1059 && e.tags.some((t) => t[0] === 'p' && t[1] === me)).map(wireJson);
  return { f, session, dad, theirs, lostPhone: lost.old.key, wrap, offer, stored, wrong, rightful };
}

// On a busy computer two of these took 139 and 165 s and once passed 180 s; alone they take about 90 to 130 s. Over 250 s alone is a fault to look for, not a reason for more time.
describe('F. what a restored phone still refuses while the other guardian\'s configuration is the newest (04 §5, 06 §6)', { timeout: 400_000 }, () => {
  it.each([['managing guardian', 'mum'], ['other guardian', 'dad']] as const)('after a restore by the %s: keys from a removed device, from outside the family, and for another device; the rightful ones still work, and again bring nothing new', async (_name, who) => {
    const g = await offered(who), { session, f } = g, unread = () => ({ bound: session.snapshot()!.ledger.devices.has(g.theirs.pubkey), by: configuredFor(f, session, 'sam') });
    expect([unread(), await g.stored()]).toEqual([{ bound: false, by: [] }, null]);
    const bound = () => [HAD.before, HAD.after, HAD.hidden, f.sc.fx.devices.samPhone, g.lostPhone].map((d) => session.snapshot()!.ledger.devices.has(d.pubkey));
    expect(bound()).toEqual([false, false, false, false, true]);
    for (const [name, wire, said] of g.wrong(false)) {
      expect(await g.offer(wire), name).toBe(said);
      expect([unread(), await g.stored()], `${name}: nothing taken`).toEqual([{ bound: false, by: [] }, null]);
    }
    f.relay.letGo();
    const { got, why } = await apartOrNot(f, g.dad, session);
    expect(got, why).toEqual(BOTH_WAYS);
    // Beside it only the restored phone itself, which makes the children new roots once it has heard from the other guardian's (04 §6).
    const me = await session.withHost(async (h) => h.device.pubkey), now = unread();
    expect({ ...now, by: now.by.filter((d) => d !== me) }).toEqual({ bound: true, by: [g.theirs.pubkey] });
    // The other guardian's tier has moved on since: the lost phone was removed. An old delivery, or the same one again, is no fault of a device that is still theirs, but it changes nothing.
    const after = await g.stored();
    expect(after).not.toBeNull();
    const epochs = Object.keys((JSON.parse(new TextDecoder().decode(fromHex(after!, after!.length / 2))) as { epochs: object }).epochs).map((e) => e.split('-')[0]);
    expect(epochs).toEqual(expect.arrayContaining(['e1', 'e2']));
    expect(await g.offer(g.wrap(g.theirs)), 'only the epoch that was').toBe('accepted, 0 new');
    const again: string[] = [];
    for (const wire of g.rightful()) again.push(await g.offer(wire));
    expect(new Set(again.filter((x) => x.startsWith('accepted'))), 'the very deliveries it took, once more').toEqual(new Set(['accepted, 0 new']));
    expect(bound()).toEqual([true, true, true, true, true]);
    for (const [name, wire, said] of g.wrong(true)) expect(await g.offer(wire), `${name}, afterwards`).toBe(said);
    expect(await g.stored(), 'the stored keys are as they were').toBe(after);
    expect(await bothWays(f, g.dad, session)).toEqual(BOTH_WAYS);
  });
});

/** Settings, Devices, "Remove this device", as the screen does it, to its end. */
async function removesOwn(f: Family, s: ProfileSession, device: string): Promise<void> {
  // This file's phones hold their first roots under their names only; a phone that was set up has the index of them too.
  await s.withHost(async (h) => { for (const v of [f.sc.fx.vaults.dad, f.sc.fx.vaults.sam, f.sc.fx.vaults.ada]) await storeRoot(h.keyStore, v.vaultId, v.root); });
  expect(await s.withHost((h) => beginRemoveDevice(h, device))).toEqual({ ok: true });
  s.addHostPending(DEVICE_REMOVAL_FLOW, (h, signal) => runRemoveDevice(h, { clock: f.w.clock, rng: f.w.rng, confirm: async () => true, onError: (e) => void f.errors.push(e) }, signal)); s.retry();
  const left = () => s.withHost((h) => readDeviceRemoval(h.keyStore));
  for (let i = 0; i < 40 && await left() !== null; i++) { await inTime(f, () => false, 1); await new Promise((yes) => setTimeout(yes, 50)); }
  expect(await left(), 'the removal is done').toBeNull();
}
/** Whether both read each other, and whether it took the press in Settings, Sync that opens a person's own messages: tried without it first. */
async function inTouch(f: Family, a: ProfileSession, b: ProfileSession): Promise<{ got: string[]; pressed: boolean }> {
  const got = await bothWays(f, a, b, 8); if (JSON.stringify(got) === JSON.stringify(BOTH_WAYS)) return { got, pressed: false };
  for (const s of [a, b]) s.openMessages();
  for (let n = 0; n < 150; n++) { for (const w of new Set([f.w, ...alongside])) await w.clock.advance(200); await new Promise((yes) => setTimeout(yes, 20)); }
  return { got: await bothWays(f, a, b), pressed: true };
}
const childRoot = (f: Family, s: ProfileSession, child: Child): string => { const snap = s.snapshot()!; return currentRootOf(snap, snap.records.at(-1)!.vaults.find((v) => v.vaultId === f.sc.fx.vaults[child].vaultId)!); };
const firstRoot = (f: Family, child: Child): string => rootFingerprint(f.sc.fx.vaults[child].root);

const KIDS = ['sam', 'ada'] as const;
const inRecord = (f: Family, s: ProfileSession): string[] => KIDS.map((kid) => s.snapshot()!.records.at(-1)!.vaults.find((v) => v.vaultId === f.sc.fx.vaults[kid].vaultId)!.rootFp);
/** A new to-do in each child's vault, saved on this phone. */
const forKids = async (f: Family, s: ProfileSession): Promise<string[]> => { const out: string[] = []; for (const kid of KIDS) { const owner = f.sc.fx.people[kid].pubkey; out.push(await put(s, { vaultOwner: owner, tierName: 'own', content: { type: 'todo', item: entryItem(next++), op: 'create', set: { title: 'Pack a bag', owner, deadline: { kind: 'soft', date: '2026-10-15' } } } })); } return out; };
/** Which of these the removed laptop could open: with the roots it had and every key sent to it. */
const forLaptop = async (f: Family, laptop: DeviceKey, ids: readonly string[]): Promise<boolean[]> => { expect(await inTime(f, () => ids.every((id) => f.relay.events.some((e) => e.id === id)))).toBe(true); return ids.map((id) => opensWith(f as never, id, [laptop], ['dad', 'sam', 'ada'])); };
/**
 * Both phones and the family's record come to one root of each child's vault that isn't the laptop's, what either writes there doesn't open for it, and then nobody writes the configuration again. `roots`: exactly these;
 * `after`: the ones the other parent had made for the removal, and the next ones have to have come, as the phone that was replaced had his too (04 §6 "A removal without new roots"). `wrote`: what lies under his still shows.
 */
async function outOfReach(f: Family, laptop: DeviceKey, phones: readonly ProfileSession[], { roots, after, wrote = [] }: { roots?: readonly string[]; after?: readonly string[]; wrote?: readonly string[] } = {}): Promise<void> {
  const at = (s: ProfileSession) => KIDS.map((kid) => childRoot(f, s, kid)), named = (s: ProfileSession) => KIDS.map((kid) => s.snapshot()!.records.at(-1)!.vaults.find((v) => v.vaultId === f.sc.fx.vaults[kid].vaultId)!.rootFp), good = (fps: readonly string[]) => fps.every((fp, i) => (roots ? fp === roots[i] : fp !== firstRoot(f, KIDS[i]!) && fp !== after?.[i]));
  // The record names a root before its key has reached every phone, and until then that phone says whose key it waits for (04 §6).
  const holds = async (s: ProfileSession) => (await Promise.all(KIDS.map((kid, i) => s.fathom().holdsRoot(f.sc.fx.vaults[kid].vaultId, at(s)[i]!)))).every((x) => x), there = async () => phones.every((s) => good(at(s)) && good(named(s))) && (await Promise.all(phones.map(holds))).every((x) => x);
  for (let i = 0; i < 60 && !(await there()); i++) { await inTime(f, () => false, 1); await new Promise((yes) => setTimeout(yes, 50)); } for (const s of phones) { expect(good(at(s)), 'the root').toBe(true); expect(at(s)).toEqual(at(phones[0]!)); expect(good(named(s)), 'in the record').toBe(true); expect(await holds(s), 'and the phone has it').toBe(true); }
  for (const s of phones) { expect(await forLaptop(f, laptop, await forKids(f, s))).toEqual([false, false]); expect(statuses(s, wrote)).toEqual(all(wrote, 'accepted')); }
  await inTime(f, () => false, 5); const configs = () => f.relay.events.filter((e) => e.kind === 4460 && KIDS.some((kid) => readFactTags(e)?.tierId === f.sc.fx.vaults[kid].tiers.keepers)).length, count = configs(); await inTime(f, () => false, 20); expect(configs()).toBe(count);
}

describe('G. an adult\'s device removed after the export (02 §4, 04 §6)', { timeout: 300_000 }, () => {
  const second = () => newDeviceKey(insecureSeededRng('removed since')), standing = (s: ProfileSession, device: string) => { const b = s.snapshot()!.ledger.devices.get(device); return { by: b?.by, cut: b?.cut }; };
  it.each([
    ['the other parent\'s', 'mum', false], ['the other parent\'s, where the restored phone wrote the children\'s configurations at once, as earlier versions do', 'mum', true], ['the restoring parent\'s own', 'dad', false],
  ] as const)('stays removed, at the same cut on both phones, and can\'t read what is written in the children\'s vaults once the phones are in touch: %s', async (_name, who, atOnce) => {
    const laptop = second(), f = await family({ who, dadLaptop: laptop }); eager.on = atOnce;
    const lost = await exportedThenWroteTen(f, async (old, other) => {
      expect(await forLaptop(f, laptop, await forKids(f, other)), 'before the removal').toEqual([true, true]);
      if (who === 'mum') f.relay.hidesInbox.add('wss://relay.example'); // her lost phone gets no word of the new roots, so it never put them into the record
      await removesOwn(f, who === 'dad' ? old : other, laptop.pubkey);
      expect(await inTime(f, () => [old, other].every((s) => standing(s, laptop.pubkey).by === 'identity' && childRoot(f, s, 'sam') !== firstRoot(f, 'sam'))), 'both phones know').toBe(true);
    });
    f.relay.hidesInbox.clear(); if (who === 'mum') expect(inRecord(f, lost.dad.session)).toEqual(KIDS.map((kid) => firstRoot(f, kid)));
    const other = lost.dad.session, was = standing(other, laptop.pubkey), his = KIDS.map((kid) => childRoot(f, other, kid)), wrote = await forKids(f, other);
    if (who === 'dad') other.wantListDevices({ clock: f.w.clock, confirm: async () => true } as never);
    const { session, row } = await restored(f, lost.file); expect(standing(session, laptop.pubkey).by ?? null).toBeNull(); // the file is older than the removal
    await finishRecovery(f, session, row);
    // Until the restored phone counts the other's configuration it knows no newer root, so what it writes there meanwhile opens for the laptop (04 §6).
    const between = childRoot(f, session, 'sam') === firstRoot(f, 'sam') ? await forLaptop(f, laptop, await forKids(f, session)) : null; if (who === 'mum') expect(between).toEqual([true, true]);
    expect((await inTouch(f, other, session)).got).toEqual(BOTH_WAYS);
    await inTime(f, () => standing(session, laptop.pubkey).by === 'identity', 10);
    expect([standing(other, laptop.pubkey), standing(session, laptop.pubkey)]).toEqual([was, was]);
    // Not his roots any more: the phone that was replaced may have them, so the restored one makes the next.
    await outOfReach(f, laptop, [other, session], { after: his, wrote });
    // It waited with a configuration of its own until it counted the other's, and wrote none at all.
    const first = [...other.snapshot()!.ledger.facts.values()].filter((x) => x.author === row.device && x.content.type === 'vault.config' && x.content.op === 'create' && KIDS.some((kid) => x.content.item === f.sc.fx.vaults[kid].vaultId)).length;
    if (who === 'mum') expect(first > 0).toBe(atOnce);
  });
  it.each([false, true])('also where her lost phone had put the children\'s new roots into the record before: the restore finishes by itself (the other parent\'s phone, which sent them, gone since: %s)', async (gone) => {
    const laptop = second(), f = await family({ dadLaptop: laptop });
    const lost = await exportedThenWroteTen(f, async (old, other) => { await removesOwn(f, other, laptop.pubkey); expect(await inTime(f, () => [old, other].every((s) => inRecord(f, s).every((fp, i) => fp !== firstRoot(f, KIDS[i]!)))), 'the record names them').toBe(true); });
    const dad = lost.dad.session, roots = inRecord(f, dad); expect(KIDS.map((kid) => childRoot(f, dad, kid))).toEqual(roots); const wrote = await forKids(f, dad); await inTime(f, () => wrote.every((id) => f.relay.events.some((e) => e.id === id))); if (gone) await lost.dad.runtime.closeProfile();
    const { session, row } = await restored(f, lost.file); expect(inRecord(f, session)).toEqual(KIDS.map((kid) => firstRoot(f, kid))); await finishRecovery(f, session, row);
    for (const [i, kid] of KIDS.entries()) expect(await session.fathom().holdsRoot(f.sc.fx.vaults[kid].vaultId, roots[i]!)).toBe(true);
    if (!gone) expect((await inTouch(f, dad, session)).got).toEqual(BOTH_WAYS);
    // With his phone gone nobody gives it the key to what he wrote, so it waits its hour with a configuration of its own, and then writes one for each child.
    else expect(await inTime(f, () => KIDS.every((kid) => [...session.snapshot()!.ledger.facts.values()].some((x) => x.author === row.device && x.content.type === 'vault.config' && x.content.item === f.sc.fx.vaults[kid].vaultId)))).toBe(true);
    // In touch with him it makes the next roots, as its lost phone had his. Without him it waits: they have to have found each other first (04 §6), and what he wrote waits for his key as well.
    await outOfReach(f, laptop, gone ? [session] : [dad, session], gone ? { roots } : { after: roots, wrote });
  });
  it.each([false, true])('while the managing parent was without a phone, by a phone that had also written the children\'s configurations (the restored one writes its own at once: %s)', async (atOnce) => {
    const laptop = second(), f = await family({ dadLaptop: laptop, seed: configuredBy('dad') }), lost = await exportedThenWroteTen(f), dad = lost.dad.session; eager.on = atOnce;
    await removesOwn(f, dad, laptop.pubkey); const roots = KIDS.map((kid) => childRoot(f, dad, kid)); expect(roots[0]).not.toBe(firstRoot(f, 'sam')); const wrote = await forKids(f, dad);
    const { session, row } = await restored(f, lost.file); await finishRecovery(f, session, row);
    expect((await inTouch(f, dad, session)).got).toEqual(BOTH_WAYS);
    // The lost phone was sent his roots too, so the restored one makes the next.
    await outOfReach(f, laptop, [dad, session], { after: roots, wrote }); expect(standing(session, laptop.pubkey)).toEqual(standing(dad, laptop.pubkey));
  });
  it('and where the managing parent signs in again instead, with a new key of the phone', async () => {
    const laptop = second(), f = await family({ dadLaptop: laptop }), { lost, session, row } = await restoredAll(f), dad = lost.dad.session; eager.on = true;
    expect((await inTouch(f, dad, session)).got).toEqual(BOTH_WAYS);
    await f.w.main.runtime.closeProfile(); await removesOwn(f, dad, laptop.pubkey); const roots = KIDS.map((kid) => childRoot(f, dad, kid)), wrote = await forKids(f, dad);
    const again = await signsInAgain(f, row);
    // The key before was sent his roots too, so the new one makes the next.
    expect((await inTouch(f, dad, again)).got).toEqual(BOTH_WAYS); await outOfReach(f, laptop, [dad, again], { after: roots, wrote });
  });
  it('where the other parent\'s phone is gone since and puts nothing back, the restored one does', async () => {
    const laptop = second(), f = await family({ dadLaptop: laptop }), lost = await exportedThenWroteTen(f), dad = lost.dad.session; eager.on = true;
    await removesOwn(f, dad, laptop.pubkey); const roots = KIDS.map((kid) => childRoot(f, dad, kid)), wrote = await forKids(f, dad);
    const { session, row } = await restored(f, lost.file); quiet.person = f.dad.pubkey; await finishRecovery(f, session, row);
    expect((await inTouch(f, dad, session)).got).toEqual(BOTH_WAYS); await lost.dad.runtime.closeProfile();
    // It makes the next ones too, as the lost phone was sent his.
    await outOfReach(f, laptop, [session], { after: roots, wrote });
  });
});

describe('H. a family already stuck, and what people may have tried before this version came (05 §5, 06 §5)', { timeout: 240_000 }, () => {
  async function stuck() {
    before.on = true;
    const f = await family(), r = await restoredAll(f), dad = r.lost.dad; expect(await bothWays(f, dad.session, r.session, 8)).toEqual(NOTHING);
    /** Her phone is opened again, with this version from here on. */
    const updated = async (): Promise<ProfileSession> => { before.on = false; await f.w.main.runtime.closeProfile(); return f.w.open(f.w.main.runtime, (await f.w.db.profile(r.row.id))!); };
    return { f, session: r.session, dad, updated };
  }
  /** A new device world for the other parent, on the same relay and at the same time of day. */
  const worldOf = (f: Family, seed: string) => { const w = familyWorld({ identity: f.dad.key, outboxEndpoints: browserEndpointCodec, seed, startMs: f.w.clock.nowMs() }); alongside.push(w); return w; };
  it.each([1, 2])('the family\'s details changed meanwhile, %i times: they read each other after one press by the other parent', async (times) => {
    const { f, session, dad, updated } = await stuck();
    for (let i = 0; i < times; i++) { await recordChange(f, session, `https://media${i}.example`); await inTime(f, () => false, 5); }
    expect((await inTouch(f, dad.session, await updated())).got).toEqual(BOTH_WAYS);
  });
  it('the other parent restored on a new phone', async () => {
    const { f, dad, updated } = await stuck(), made = await dad.session.withHost((h) => makeExport(h, { clock: f.w.clock, rng: f.w.rng, app: 'fathom test' })); if (!made.ok) throw new Error(made.reason);
    await dad.runtime.closeProfile();
    const w = worldOf(f, 'the other parent restores'), g = { ...f, w }, his = await restored(g, made.bytes); await finishRecovery(g, his.session, his.row);
    const again = await updated(); again.wantListDevices({ clock: f.w.clock, confirm: async () => true } as never);
    expect((await inTouch(f, his.session, again)).got).toEqual(BOTH_WAYS);
  });
  it('the other parent signed in again after a forgotten PIN', async () => {
    const { f, dad, updated } = await stuck(); await dad.session.settled(); await dad.runtime.closeProfile();
    const w = worldOf(f, 'the other parent signs in again'); w.main.ports.loadOutboxTransport = async (attached) => f.relay.transport(attached) as never;
    await w.db.addProfile({ ...dad.row, lock: 'pin' }); w.stores.set(dad.row.device, dad.store);
    const ports: RekeyPorts = { db: w.db, locks: w.locks, clock: w.clock, rng: w.rng, openStore: w.familyPorts.openStore, deleteStore: w.familyPorts.deleteStore, reconnectSigner: w.main.ports.reconnectSigner, pairSigner: w.signInPorts.pairSigner, checkAllowAlways: async () => undefined, onError: (e) => w.errors.push(e),
      keyStoreFor: (id) => { const ks = w.keyStoreFor(id); return id !== dad.row.id ? ks : Object.assign(ks, { keyState: async () => 'lost' as const }); }, chooseLock: async () => ({ secret: '123456', kind: 'pin' as const }) } as RekeyPorts;
    const made = await rekeyProfile(dad.row, ports, { onUri: () => undefined, deviceLabel: 'Phone', platform: 'web' }); if (!made.ok) throw new Error(JSON.stringify(made));
    const his = await w.open(w.main.runtime, made.profile); cleanup.push(() => w.main.runtime.closeProfile());
    const again = await updated(); again.wantListDevices({ clock: f.w.clock, confirm: async () => true } as never);
    expect((await inTouch(f, his, again)).got).toEqual(BOTH_WAYS);
  });
});

/** What a phone reads at its next look at the relay is there after this many minutes of its clock, at the most: a look that has just begun, and the one after it. */
const NEXT_LOOK = 2 * CATCH_UP_EVERY_MS / 60_000;
/** How many minutes of the phones' clock it takes until `done`; more than an hour is never. Each minute also gets up to a second of the computer's own time: code that is loaded where it is first used needs some, and that is no delay of the app's. */
async function minutesUntil(f: Family, done: () => boolean): Promise<number> {
  let minutes = 0;
  while (!done()) {
    if (++minutes > 60) return Infinity;
    for (const w of new Set([f.w, ...alongside])) await w.clock.advance(60_000);
    const end = performance.now() + 1_000; while (!done() && performance.now() < end) await setImmediate();
  }
  return minutes;
}
/** On Dad's lost phone one more device was added for him, in a fact that no batch covers. Mum's phone asks about each new device of his: `says` is her answer, by whose it is. */
async function addedOnTheLost(says: (whose: string) => boolean | Promise<boolean> = () => true) {
  const g = await dadIsLost(), { f, lost } = g, mum = lost.dad.session, v = f.sc.fx.vaults.dad, tier = v.tiers.family!, epoch = epochId(1, v.root), asked: string[] = [], takenBack: string[] = [], him: string[] = [], key = { mine: '' };
  const last = Math.max(0, ...f.relay.events.filter((e) => e.kind === 4460 && e.pubkey === lost.old.key.pubkey).map((e) => readFactTags(e)!.counter));
  const seal = (by: DeviceKey, c: number, l: number, content: Record<string, unknown>) => sealFact({ key: by, tierId: tier, epochId: epoch, tierKey: tierKey(v.root, epoch, tier), content: { v: 1, l: String(l), ...content } as never, counter: c, createdAt: f.w.clock.nowSeconds(), rng: insecureSeededRng(`added ${by.pubkey} ${c} ${l}`) });
  const added = seal(lost.old.key, last + 1, 5001, { type: 'device', item: deviceItemId(UNHEARD.pubkey), op: 'create', set: { device: UNHEARD.pubkey, label: 'Tablet', platform: 'web' } });
  const whose = (d: string): string => (d === key.mine ? 'his new phone' : d === UNHEARD.pubkey ? 'the added one' : 'another');
  mum.wantListDevices({ clock: f.w.clock, confirm: async (c: { device: string }, signal: AbortSignal) => { asked.push(whose(c.device)); signal.addEventListener('abort', () => takenBack.push(whose(c.device))); return says(whose(c.device)); } } as never);
  const at = (s: ProfileSession, device: string): string => { const b = s.snapshot()!.ledger.devices.get(device); return s.snapshot()!.ledger.conflicts.has(device) ? 'contested' : b === undefined ? 'bound to nobody' : b.cut === null ? 'counts' : `removed by ${b.by}`; };
  const listed = (s: ProfileSession): string[] => s.snapshot()!.records.at(-1)!.devices[f.dad.pubkey]!.map(whose);
  /** Every question about a device his new phone asks is answered with "I no longer have it", after `first`, and the one whether all is there with "go on"; until `done`. */
  const answering = async (session: ProfileSession, done: () => boolean | Promise<boolean>, what: string, first?: () => Promise<unknown>): Promise<void> => {
    let turns = 0; const seen = new Set<string>(), wait = () => { const w = waitOf(session); return w !== null && !seen.has(JSON.stringify(w)) ? w : null; };
    while (!(await done())) {
      await until(async () => { if (++turns % 200 === 0) await f.w.clock.advance(10_000); return wait() !== null || await done(); }, what).catch((e: unknown) => { throw new Error(`${String(e)}: ${JSON.stringify(session.state().scheduler)} ${f.w.errors.map(String).join('; ')}`); });
      const w = wait(); if (w === null) continue;
      seen.add(JSON.stringify(w)); him.push(w.kind === 'device' ? `${whose(w.device)}${w.unconfirmed ? ', unconfirmed' : ''}${w.again ? ', again' : ''}` : w.kind === 'missing' && w.count === 0 ? 'not sure that all is there' : JSON.stringify(w));
      if (w.kind === 'device') await first?.(); await goOnWithRestore(session, { db: f.w.db }, w);
    }
  };
  const over = (id: string) => async (): Promise<boolean> => (await f.w.db.setting(restoreRecoverKey(id))) === null;
  /** His new phone finishes the restore, as the app has it do: it looks again afterwards whether it still counts. */
  const finish = async (first?: () => Promise<unknown>) => {
    const { session, row } = await restored(f, lost.file); key.mine = await g.newKey(session);
    await resumeRecovery(session, wake(f)); watchAfterRecovery(session, wake(f));
    await answering(session, over(row.id), 'the recovery finished', first);
    return { session, again: async () => { expect(await minutesUntil(f, () => waitOf(session) !== null), state(session)).toBeLessThanOrEqual(NEXT_LOOK); await answering(session, async () => him.some((x) => x.endsWith('again')) && await over(row.id)(), 'the recovery taken up again'); } };
  };
  /** How things stand, for a test that fails. */
  const state = (session: ProfileSession): string => JSON.stringify({ asked, takenBack, him, ...Object.fromEntries([['hers', mum] as const, ['his', session] as const].map(([n, s]) => [n, { listed: listed(s), mine: at(s, key.mine), added: at(s, UNHEARD.pubkey), follows: s.fathom().followedKeys().map((k) => whose(k.device)), waiting: s.state().scheduler.waiting }])), errors: f.w.errors.map(String) });
  /** Of what the added device writes, on both phones: what counts. */
  const writes = async (session: ProfileSession): Promise<string[]> => {
    const entry = seal(UNHEARD, 1, 9001, { type: 'entry', item: 'ef'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'written on it' } }); f.relay.events.push(entry);
    await inTime(f, () => statusOf(mum, entry.id) !== 'not held', 40);
    return [mum, session].map((s) => statusOf(s, entry.id)).filter((x) => x === 'accepted');
  };
  return { ...g, mum, added, asked, takenBack, him, whose, at, listed, key, finish, writes, state };
}

describe('I. a device that was added on the lost phone, and that nobody has said yes to (02 §2)', { timeout: 400_000 }, () => {
  it('his new phone asks about it, removes it with the lost one, and the other parent is asked about his new phone', async () => {
    const g = await addedOnTheLost((w) => w === 'his new phone'), { f, mum } = g; f.relay.events.push(g.added);
    const { session } = await g.finish(); expect(g.him).toEqual(['the added one, unconfirmed', 'not sure that all is there']); expect(g.at(session, UNHEARD.pubkey)).toBe('removed by identity');
    expect(await bothWays(f, mum, session), g.state(session)).toEqual(BOTH_WAYS); expect(await g.writes(session)).toEqual([]);
    expect(g.asked.filter((x) => x !== 'the added one')).toEqual(['his new phone']); expect([mum, session].map(g.listed)).toEqual([['another', 'his new phone'], ['another', 'his new phone']]);
    expect(g.at(mum, UNHEARD.pubkey)).toBe('removed by identity'); expect(g.him).toHaveLength(2); expect(wrapsTo(f, UNHEARD.pubkey)).toBe(0); // nobody sent it keys
  });

  it('a question about it that is open on the other parent\'s phone is taken back once his restore has removed it, and is no answer', async () => {
    const g = await addedOnTheLost((w) => (w === 'the added one' ? new Promise<boolean>(() => undefined) : true)), { f, mum } = g; f.relay.events.push(g.added);
    expect(await minutesUntil(f, () => g.asked.length > 0), statusOf(mum, g.added.id)).toBeLessThanOrEqual(NEXT_LOOK); expect(g.asked).toEqual(['the added one']);
    const { session } = await g.finish(); expect(await bothWays(f, mum, session), g.state(session)).toEqual(BOTH_WAYS);
    expect(g.takenBack).toEqual(['the added one']); expect(g.asked).toEqual(['the added one', 'his new phone']); expect(g.listed(mum)).toEqual(['another', 'his new phone']);
  });

  it.each(['before his restore', 'while it asks him', 'after it', 'after it, and the lost phone\'s last fact comes back later'] as const)('the other parent says yes to it %s: his new phone counts and is listed all the same, that one counts nowhere, and nothing is asked twice', async (when) => {
    let yes: (y: boolean) => void = () => undefined; const answer = new Promise<boolean>((r) => { yes = r; }), late = when.startsWith('after it,'), after = when.startsWith('after');
    const g = await addedOnTheLost((w) => (w === 'the added one' ? answer : true)), { f, mum } = g, isListed = (): boolean => g.listed(mum).includes('the added one'); f.relay.events.push(g.added);
    expect(await minutesUntil(f, () => g.asked.length > 0), statusOf(mum, g.added.id)).toBeLessThanOrEqual(NEXT_LOOK); const old = new Set(f.relay.events.map((e) => e.pubkey));
    if (when === 'before his restore') { yes(true); expect(await minutesUntil(f, isListed)).toBeLessThanOrEqual(NEXT_LOOK); }
    if (late) f.relay.events.splice(f.relay.events.findIndex((e) => e.id === g.added.id), 1);
    if (after) f.relay.holdBack((e) => e.kind !== 1059 && !old.has(e.pubkey)); // what his new phone sends reaches hers after her yes
    const { session, again } = await g.finish(when === 'while it asks him' ? async () => { yes(true); expect(await minutesUntil(f, isListed)).toBeLessThanOrEqual(NEXT_LOOK); } : undefined);
    if (after) {
      yes(true); expect(await minutesUntil(f, isListed)).toBeLessThanOrEqual(NEXT_LOOK); f.relay.letGo();
      if (late) { f.relay.events.push(g.added); await again(); } // his new phone hears of that one only from the record
    }
    expect(await bothWays(f, mum, session), g.state(session)).toEqual(BOTH_WAYS); expect([mum, session].map((s) => g.at(s, g.key.mine))).toEqual(['counts', 'counts']);
    expect([mum, session].map((s) => g.at(s, UNHEARD.pubkey))).not.toContain('counts'); expect(await g.writes(session)).toEqual([]);
    for (const s of [mum, session]) expect(g.listed(s)).toEqual(['another', 'the added one', 'his new phone']);
    expect(g.asked).toEqual(['the added one', 'his new phone']); // Whether his new phone has read her version by the time it asks is a matter of moments, so only what it asks about is judged here: that one, once.
    expect(g.him.filter((x) => x.startsWith('the added one'))).toEqual([late ? 'the added one, again' : expect.any(String)]); expect(g.him.filter((x) => !x.startsWith('the added one') && x !== 'not sure that all is there')).toEqual([]);
  });

  it('and where the other parent\'s phone gets this version only after all that', async () => {
    before.on = true; const g = await addedOnTheLost(), { f, mum } = g; f.relay.events.push(g.added); expect(await minutesUntil(f, () => g.listed(mum).includes('the added one'))).toBeLessThanOrEqual(NEXT_LOOK);
    const { session } = await g.finish(); await inTime(f, () => false, 5); before.on = false;
    await f.w.main.runtime.closeProfile(); const again = await f.w.open(f.w.main.runtime, (await f.w.db.profile(session.profile.id))!); watchAfterRecovery(again, wake(f));
    expect(await bothWays(f, mum, again), g.state(again)).toEqual(BOTH_WAYS); expect(g.at(mum, g.key.mine)).toBe('counts'); expect(g.at(mum, UNHEARD.pubkey)).not.toBe('counts');
  });
});
