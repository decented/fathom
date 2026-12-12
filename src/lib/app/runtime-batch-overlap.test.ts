import { setImmediate } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import type { EventTemplate } from '../core/ports';
import { createNip55Signers, type Nip55Answer, type Nip55Bridge, type Nip55Request } from '../platform/android/nip55';
import { sealedMeta } from '../../../test/sealed-meta';
import { scenario } from '../../../test/fixtures/scenario';
import { signDeterministic } from '../../../test/deterministic-sign';
import { fakeClock, fakeSigner, type FakeClock, type FakeSigner } from '../../../test/fake-signer';
import { channelHub, fakeEnv, type FakeEnv, sessionKeys } from '../../../test/fakes/runtime-fakes';
import {
  clientKeyFromSecret,
  epochId,
  type EventRow,
  type Fathom,
  fromHex,
  inProcessLocks,
  type KeyStore,
  memoryKeyStore,
  memoryStore,
  META,
  openFathom,
  readFactTags,
  rootFingerprint,
  rootKeyName,
  type Store,
  storeEpochKey,
  tierKey,
  utf8,
  type VerifiedEvent,
  wireJson,
} from '../core';
import { insecureSeededRng } from '../core/ports';
import { createStyleSource } from '../ui/style';
import { memoryDeviceDb } from './device-db-memory';
import { deviceItemId } from '../core';
import { childProfileKeyName, SESSION_KEY_NAME, SIGNER_KEY_NAME, writeDeviceKey } from './key-names';
import { SIGNER_RELAYS } from './signer-relays';
import * as keyNames from './key-names';
import { createProfile, type ProfileRow } from './profiles';
import { createRuntime, type ProfileSession, type Runtime } from './runtime';
import type { RuntimePorts, SessionSigner } from './runtime-ports';
import { TICK_MS } from './scheduler';

// Batch 25 (ruling in night-20261123/batch25-ruling.md section 6 and read28): the real runtime, scheduler, signer lane, sign queue, child pass and NIP-55 adapter when a guardian's batch and a child's batch
// are due together and the person makes one tap on "Open My Signet" (physical Pixel 8, signed trial 21, 24 November 2026: one unlock confirmed the guardian only). Test 1 is the acceptance test; the rest are the
// ruling's tests 2 to 6 and T10 to T16. Harness copied from runtime.test.ts (world, until, nextTick, open, the My Signet fake), which this file may not edit.
//
// My Signet model (an ASSUMPTION, read from signet-app Nip55SignerProvider.kt / Nip55Requests.kt, not seen on the phone): its provider answers
// silently only while its page is up, unlocked and not frozen (`answering`); otherwise null = "ask by intent". A screen (an intent) is answered
// after the PIN with no approval prompt, because Fathom holds "Allow always". While My Signet is on screen, Fathom is hidden.

const START_MS = 1_800_000_000_000;
const item = (n: number): string => n.toString(16).padStart(32, '0');
const BUNKER = 'bunker://' + 'ab'.repeat(32) + '?relay=' + encodeURIComponent(SIGNER_RELAYS[0]!);
const SESSION_SECRET_HEX = '7a'.repeat(32);
const WINDOW_SEC = 300; // sign-queue.ts requestWindowSec default, runtime.ts QUEUE_WINDOW_SEC

type Name = 'mum' | 'sam' | 'ada';
/** A seam on the runtime's own `openChildKeyStore` port: sees each child's open and may hold it on the fake clock, as a slow open on a phone would. Set by a test, cleared by it. */
let childOpenSeam: ((name: 'sam' | 'ada', clock: { schedule(ms: number, fn: () => void): () => void }) => Promise<void>) | null = null;
const DEVICE = { mum: 'mumPhone', sam: 'tabletSam', ada: 'tabletAda' } as const;

async function until(cond: () => boolean | Promise<boolean>, what = 'condition'): Promise<void> {
  for (let i = 0; i < 4000; i++) {
    if (await cond()) return;
    if (i % 100 === 0) await setImmediate(); else await Promise.resolve();
  }
  throw new Error(`never became true: ${what}`);
}

const rowOf = (ev: VerifiedEvent, authored: boolean): EventRow => {
  const tags = readFactTags(ev)!;
  return { id: ev.id, wire: wireJson(ev), kind: ev.kind, author: ev.pubkey, v: tags.tierId, c: tags.counter, authored, storedAt: 0 };
};

function readership(s: ReturnType<typeof scenario>, name: 'sam' | 'ada', e: VerifiedEvent): boolean {
  const tier = readFactTags(e)!.tierId;
  const v = s.fx.vaults;
  return [v[name].tiers.own, v.mum.tiers.family, v.dad.tiers.family].includes(tier);
}

async function world(opts: { available?: () => boolean; wrap?: (signer: FakeSigner, s: ReturnType<typeof scenario>, clock: FakeClock) => SessionSigner } = {}) {
  const s = scenario();
  s.standardFamily();
  s.fact('mumPhone', 'mum', 'private', { type: 'device.session', item: deviceItemId(s.fx.devices.mumPhone.pubkey), op: 'create', set: { session: clientKeyFromSecret(fromHex(SESSION_SECRET_HEX, 32)).pubkey } });
  const clock = fakeClock(START_MS);
  const locks = inProcessLocks();
  const db = memoryDeviceDb();
  const rng = insecureSeededRng('runtime-test');
  const people = s.fx.people;
  const hub = channelHub();
  const signer = fakeSigner({ key: people.mum.key, clock, ...(opts.available ? { available: opts.available } : {}) });
  const connection: SessionSigner = opts.wrap ? opts.wrap(signer, s, clock) : signer;
  const errors: unknown[] = [];
  const stores = {} as Record<Name, Store>;
  const inner = {} as Record<Name, KeyStore>;
  const rows = {} as Record<Name, ProfileRow>;
  const escrow = {} as Record<string, Uint8Array>;
  for (const name of ['mum', 'sam', 'ada'] as const) {
    const store = memoryStore();
    const ks = memoryKeyStore();
    const events = name === 'mum' ? s.events : s.events.filter((e) => readership(s, name, e));
    await store.commit({
      events: { put: events.map((e) => rowOf(e, false)) },
      meta: await sealedMeta(ks, {
        [META.anchor]: people.mum.pubkey,
        [META.familyId]: s.fx.familyId,
        [META.records]: JSON.stringify(s.fx.recordEvents.map(wireJson)),
      }),
    });
    stores[name] = store;
    await writeDeviceKey(ks, s.fx.devices[DEVICE[name]]);
    if (name === 'mum') {
      for (const v of Object.values(s.fx.vaults)) await ks.put(rootKeyName(v.vaultId, rootFingerprint(v.root)), fromHex(v.root, 32));
      await ks.put(SIGNER_KEY_NAME, utf8(BUNKER));
      await ks.put(SESSION_KEY_NAME, utf8(SESSION_SECRET_HEX));
    } else {
      for (const [owner, tier] of [[name, 'own'], ['mum', 'family'], ['dad', 'family']] as const) {
        const v = s.fx.vaults[owner];
        const epoch = epochId(1, v.root);
        await storeEpochKey(ks, v.tiers[tier]!, epoch, tierKey(v.root, epoch, v.tiers[tier]!));
      }
    }
    inner[name] = ks;
    rows[name] = await createProfile(db, { rng, clock }, { person: people[name].pubkey, device: s.fx.devices[DEVICE[name]].pubkey, role: name === 'mum' ? 'guardian' : 'child', name, colour: 'blue' });
  }
  for (const name of ['sam', 'ada'] as const) {
    escrow[name] = rng.bytes(32);
    await inner.mum.put(childProfileKeyName(rows[name].id), escrow[name]!);
  }
  const byId = new Map(Object.entries(rows).map(([n, r]) => [r.id, n as Name]));
  const storeByDevice = new Map(Object.entries(stores).map(([n, st]) => [s.fx.devices[DEVICE[n as Name]].pubkey, st]));

  function tab(t: { connectNip55: RuntimePorts['connectNip55'] }) {
    const env: FakeEnv = fakeEnv({});
    const ports: RuntimePorts = {
      db,
      locks,
      clock,
      timers: clock,
      rng,
      env,
      writerChannel: hub.endpoint(),
      style: createStyleSource(),
      openStore: async (dev) => storeByDevice.get(dev)!,
      keyStoreFor: (id) => sessionKeys(inner[byId.get(id)!]),
      reconnectSigner: async () => connection,
      openChildKeyStore: async ({ child, profileKey }) => {
        const keys = sessionKeys(inner[byId.get(child.id)!]);
        await childOpenSeam?.(byId.get(child.id) as 'sam' | 'ada', clock);
        if (!profileKey.every((b, i) => b === escrow[byId.get(child.id)!]![i])) throw new Error('wrong profile key');
        await keys.unlockGrace();
        return keys;
      },
      onError: (e) => errors.push(e),
      connectNip55: t.connectNip55,
    };
    return { env, runtime: createRuntime(ports) };
  }

  async function openChild(name: 'sam' | 'ada'): Promise<Fathom> {
    return openFathom({ store: stores[name], keyStore: inner[name], locks, clock, rng, device: s.fx.devices[DEVICE[name]], person: people[name].pubkey, signer: null });
  }
  async function childEntry(name: 'sam' | 'ada', n: number): Promise<VerifiedEvent> {
    const f = await openChild(name);
    const r = await f.save({ vaultOwner: people[name].pubkey, tierName: 'own', content: { type: 'entry', item: item(n), op: 'create', set: { date: '2026-01-01', mode: 'write', text: `${name} ${n}` } } });
    await f.close();
    if (!r.ok) throw new Error(`save refused: ${r.reason}`);
    return r.event;
  }
  const batchN = async (name: 'sam' | 'ada', id: string): Promise<number | null> => {
    const f = await openChild(name);
    const n = f.snapshot()!.ledger.facts.get(id)!.batchN;
    await f.close();
    return n;
  };
  return { s, clock, errors, stores, inner, rows, tab, childEntry, batchN, people, signer };
}
type World = Awaited<ReturnType<typeof world>>;

async function nextTick(w: World, session: ProfileSession): Promise<void> {
  const into = (w.clock.nowSeconds() - START_MS / 1000) % (TICK_MS / 1000);
  await w.clock.advance(TICK_MS - into * 1000);
  await session.settled();
}

const open = async (r: Runtime, row: ProfileRow): Promise<ProfileSession> => {
  const res = await r.openProfile(row);
  if (!res.ok) throw new Error(`open refused: ${res.reason}`);
  return res.session;
};

interface Call { at: number; method: string; asked: boolean; who: 'mum' | 'sam' | 'ada' | 'other'; via: 'provider' | 'intent' | 'none' }

/**
 * My Signet as modelled above. Every bridge call is logged with the fake clock's second (relative to t0) and whose batch it is.
 * `mute` is a set of people whose silent asks get no answer even while My Signet answers (the guardian's get through). `silentUntilMs` is the time-driven "answering until return + N s, then frozen" (batch 25 test 1); `answering` is the hand switch the earlier
 * tests used. `slow` holds a silent request of one person's batch for `sec` fake seconds, then answers it (`answers`) or gives no answer.
 */
function mySignet(w: World, t0: number) {
  const secret = w.people.mum.key.secretKey;
  const screens: { args: Nip55Request; answer(): void; cancel(): void }[] = [];
  const state = { answering: false, silentUntilMs: -Infinity, slow: null as null | { who: Call['who']; sec: number; answers: boolean }, mute: new Set<Call['who']>() };
  const log: Call[] = [];
  const mumDev = w.s.fx.devices.mumPhone.pubkey;
  const samDev = w.s.fx.devices.tabletSam.pubkey;
  const adaDev = w.s.fx.devices.tabletAda.pubkey;
  const whoOf = (args: Nip55Request): Call['who'] => args.payload?.includes(samDev) ? 'sam' : args.payload?.includes(adaDev) ? 'ada' : args.payload?.includes(mumDev) ? 'mum' : 'other';
  const answerFor = (args: Nip55Request, via: 'provider' | 'intent'): Nip55Answer => {
    if (args.method !== 'sign_event') return { result: 'x', via };
    const t = JSON.parse(args.payload!) as EventTemplate;
    return { event: JSON.stringify(signDeterministic({ kind: t.kind, created_at: t.created_at, tags: t.tags, content: t.content }, secret)), via };
  };
  const isAnswering = (): boolean => state.answering || w.clock.nowMs() < state.silentUntilMs;
  const bridge: Nip55Bridge = {
    status: async () => ({ state: 'ok' }),
    reset: async () => undefined,
    cancel: async () => undefined,
    request: async (args) => {
      const entry: Call = { at: w.clock.nowSeconds() - t0, method: args.method, asked: args.asked === true, who: whoOf(args), via: 'none' };
      log.push(entry);
      // The hold starts on the fake clock at the request, before anything yields: a test that moves the clock right after seeing the request must not move it first.
      const slow = state.slow !== null && args.method === 'sign_event' && args.asked !== true && state.slow.who === entry.who ? state.slow : null;
      const held = slow === null ? null : new Promise<void>((resolve) => w.clock.schedule(slow.sec * 1000, resolve));
      await setImmediate();
      if (held !== null) await held;
      if (isAnswering() && (slow === null || slow.answers) && !(args.asked !== true && state.mute.has(entry.who))) { entry.via = 'provider'; return answerFor(args, 'provider'); }
      if (args.asked !== true) throw Object.assign(new Error('SignerDeferred'), { code: 'SignerDeferred' });
      return new Promise<Nip55Answer>((resolve, reject) => {
        screens.push({
          args,
          answer: () => { entry.via = 'intent'; resolve(answerFor(args, 'intent')); },
          cancel: () => reject(Object.assign(new Error('SignerDeferred'), { code: 'SignerDeferred' })),
        });
      });
    },
  };
  return { bridge, screens, state, log };
}

const MARK_SEC = 30; // batch 25 B1: how long a screen's signed answer leaves the connection "freshly answering"

interface SetUpOptions {
  /** Ada's batch is due too (T11). */
  ada?: boolean;
  /** My Signet answers silently from the start (T15: no screen, so no mark). */
  answering?: boolean;
  /** A silent request of one person's batch is held this long before it is answered or given no answer. With it, the open round is not waited for: the test moves the clock. */
  slow?: { who: Call['who']; sec: number; answers: boolean };
  /** People whose silent asks get no answer from the start, while My Signet answers the rest. */
  mute?: Call['who'][];
}

async function setUp(o: SetUpOptions = {}) {
  const w = await world();
  const samFact = await w.childEntry('sam', 1); // the child's batch is due (never batched); Mum's is due too (never batched)
  const adaFact = o.ada ? await w.childEntry('ada', 1) : null;
  await w.inner.mum.delete(SESSION_KEY_NAME);
  await keyNames.writeNip55Link(w.inner.mum, w.people.mum.pubkey);
  const t0 = w.clock.nowSeconds();
  const phone = mySignet(w, t0);
  if (o.answering) phone.state.answering = true;
  if (o.mute) for (const who of o.mute) phone.state.mute.add(who);
  if (o.slow) phone.state.slow = o.slow;
  const signers = createNip55Signers(phone.bridge, { monotonic: () => w.clock.nowMs(), wall: () => w.clock.nowMs() });
  let connected: SessionSigner | null = null;
  const t = w.tab({ connectNip55: async ({ person }) => (connected = await signers.connect({ person })) });
  const mum = await open(t.runtime, w.rows.mum);
  await mum.ready();
  if (!o.slow) await mum.settled();
  const now = (): number => w.clock.nowSeconds() - t0;
  const mumBatches = (): number => mum.snapshot()!.ledger.chainFor(w.s.fx.devices.mumPhone.pubkey, w.people.mum.pubkey).length;
  const samSaved = async (): Promise<boolean> => (await w.stores.sam.meta(META.lastBatchAt)) !== null;
  const adaSaved = async (): Promise<boolean> => (await w.stores.ada.meta(META.lastBatchAt)) !== null;
  const waitingRows = (): string[] => mum.state().scheduler.waiting.map((x) => `${x.what}:${x.reason}${x.profile === w.rows.sam.id ? ':sam' : ''}`);
  const signs = (who: Call['who']): Call[] => phone.log.filter((c) => c.method === 'sign_event' && c.who === who);
  const marks = { returnedAt: 0, answeredAt: 0, logAtAnswer: 0 };
  /**
   * One tap on "Open My Signet": the screen opens, Fathom is hidden behind it, the PIN takes `pinSec`, My Signet answers with no prompt and Fathom comes back.
   * `silentSec`: My Signet then answers silently for that long from its answer (batch 25 test 1: 60 s, then its page is frozen); 0 = frozen at once.
   * `noSettle`: do not wait for the session to settle (a request is held on the fake clock). `hiddenGapSec`: Fathom comes back this long after the answer (the mark has lapsed by then when it is over 30). `visibleFirst` (T12): Fathom is shown before the answer reaches the page.
   */
  async function tapAndUnlock(pinSec: number, opts: { silentSec?: number; hiddenGapSec?: number; visibleFirst?: boolean; noSettle?: boolean } = {}): Promise<Call> {
    const before = phone.screens.length;
    mum.retry();
    await until(() => phone.screens.length === before + 1, 'My Signet screen');
    const screen = phone.screens[before]!;
    const call = [...phone.log].reverse().find((c) => c.asked && c.method === 'sign_event')!;
    t.env.set({ visible: false });
    await w.clock.advance(pinSec * 1000);
    phone.state.silentUntilMs = w.clock.nowMs() + (opts.silentSec ?? 0) * 1000; // unlocked: it answers silently for a while, then its page freezes
    if (opts.visibleFirst) {
      // The guardian's ask is still out, so the session is not settled: let the foreground round run by yielding.
      t.env.set({ visible: true });
      for (let i = 0; i < 10; i++) await setImmediate();
    }
    marks.answeredAt = now();
    marks.logAtAnswer = phone.log.length;
    screen.answer();
    await setImmediate();
    if (opts.hiddenGapSec) await w.clock.advance(opts.hiddenGapSec * 1000);
    if (!opts.visibleFirst) t.env.set({ visible: true });
    marks.returnedAt = now();
    // With `noSettle` a request of the child's is held on the fake clock, so the round cannot end until the test moves it: yield instead.
    if (opts.noSettle) for (let i = 0; i < 10; i++) await setImmediate(); else await mum.settled();
    return call;
  }
  /** The 50 s before the tap (06:43:18 silent asks, 06:44:08 tap on the phone), then tap 1: one screen, and it is the guardian's batch (priority 10 runs before the child task, priority 20). */
  async function firstTap(opts: Parameters<typeof tapAndUnlock>[1] = {}): Promise<Call> {
    await nextTick(w, mum);
    await w.clock.advance(20_000);
    await mum.settled();
    const before = mumBatches();
    const call = await tapAndUnlock(44, opts);
    await until(() => mumBatches() > before, "the guardian's batch saved");
    return call;
  }
  return { w, t, mum, phone, samFact, adaFact, now, mumBatches, samSaved, adaSaved, waitingRows, signs, tapAndUnlock, firstTap, marks, connection: (): SessionSigner | null => connected };
}
type Setup = Awaited<ReturnType<typeof setUp>>;

/** Both batches are due and have been asked silently at open, with no answer, and the button is offered. */
function expectAskedAtOpen(x: Setup): void {
  expect(x.signs('mum').map((c) => [c.at, c.asked])).toEqual([[0, false]]);
  expect(x.signs('sam').map((c) => [c.at, c.asked])).toEqual([[0, false]]);
  expect(x.mum.state().signerNeedsTap).toBe(true);
  expect(x.waitingRows()).toEqual(expect.arrayContaining(['batch:signer-asleep', 'child-batch:signer-asleep:sam']));
}

async function finish(x: Setup): Promise<void> {
  await x.t.runtime.closeProfile();
  expect(x.w.errors).toEqual([]);
}

describe('batch 25: one unlock answers every batch waiting at that moment (trial 21 handset, 24 Nov 2026), local tests with a fake NIP-55 plugin', () => {
  it('1 ACCEPTANCE (handset model: My Signet answers silently for 60 s after its return, then freezes): one tap confirms the guardian and the child, the child within the mark, with one screen in all', async () => {
    const x = await setUp();
    const { w, mum, phone } = x;
    expectAskedAtOpen(x);
    const tap1 = await x.firstTap({ silentSec: 60 });
    expect(tap1.who).toBe('mum');
    expect(phone.screens).toHaveLength(1);
    const returnedAt = x.marks.returnedAt;
    // The child's request goes again on the return, silently, while My Signet still answers: within the mark, long before its 300 s window ends.
    await mum.settled();
    expect(x.signs('sam')).toHaveLength(2);
    expect(x.signs('sam')[1]).toMatchObject({ asked: false, via: 'provider' });
    expect(x.signs('sam')[1]!.at - returnedAt).toBeLessThan(MARK_SEC);
    await until(() => x.samSaved(), "the child's batch saved");
    expect(x.now() - returnedAt).toBeLessThan(MARK_SEC);
    expect(await w.batchN('sam', x.samFact.id)).not.toBeNull();
    // One screen in all: exactly one request ever asked for one.
    expect(phone.screens).toHaveLength(1);
    expect(phone.log.filter((c) => c.asked)).toHaveLength(1);
    expect(mum.state().signerNeedsTap).toBe(false);
    expect(x.waitingRows().filter((r) => r.startsWith('child-batch'))).toEqual([]);
    await finish(x);
  }, 60_000);

  // Test 2 of the ruling (section 3, with read28's T15 note), in two halves so that the second is red on its own: the old counterfactual ("My Signet kept answering") is replaced.
  it('2a frozen before return: tap 1 confirms the guardian only and brings the button back; the mark opens no second screen', async () => {
    const x = await setUp();
    const { mum, phone } = x;
    expectAskedAtOpen(x);
    const tap1 = await x.firstTap({ silentSec: 0 });
    expect(tap1.who).toBe('mum');
    // The child is asked once more, silently, under the mark; My Signet is frozen, so no answer, and the button is back (C9).
    await mum.settled();
    expect(x.signs('sam')).toHaveLength(2);
    expect(x.signs('sam')[1]).toMatchObject({ asked: false, via: 'none' });
    await until(() => mum.state().signerNeedsTap, 'the button back');
    expect(phone.screens).toHaveLength(1);
    expect(await x.samSaved()).toBe(false);
    await finish(x);
  }, 60_000);

  it('2b after tap 2 the child is saved on Fathom\'s return (B4: tap 2\'s own mark has lapsed, Fathom came back 31 s after the answer), not 300 s later', async () => {
    const x = await setUp();
    const { w, mum, phone } = x;
    await x.firstTap({ silentSec: 0 });
    for (let i = 0; i < 14 && !mum.state().signerNeedsTap; i++) await nextTick(w, mum); // the button comes back at once with the mark, or at the window end without it
    expect(mum.state().signerNeedsTap).toBe(true);
    expect(await x.samSaved()).toBe(false);
    const callsBeforeTap2 = phone.log.length;
    // Tap 2: the child's screen. The answer is signed while Fathom is hidden, and Fathom is back 31 s later.
    const tap2 = await x.tapAndUnlock(32, { silentSec: 0, hiddenGapSec: 31 });
    expect(tap2).toMatchObject({ who: 'sam', asked: true });
    expect(x.connection()?.answeringMark?.() ?? null).toBeNull(); // nothing but the kept answer can help now
    await until(() => x.samSaved(), 'the child saved on the return');
    expect(x.now()).toBe(x.marks.returnedAt); // within one round of the return: no time passed
    expect(phone.log.length).toBe(callsBeforeTap2 + 1); // no further bridge call: the answer the lane kept was used
    expect(phone.screens).toHaveLength(2);
    expect(await w.batchN('sam', x.samFact.id)).not.toBeNull();
    await finish(x);
  }, 60_000);

  it('3 no screen from the mark: every re-ask under it is a provider call, intents equal taps, and the mark neither sets nor consumes the one-screen mark', async () => {
    const x = await setUp();
    const { mum, phone } = x;
    await x.firstTap({ silentSec: 0 });
    await mum.settled();
    const after = phone.log.slice(x.marks.logAtAnswer).filter((c) => c.method === 'sign_event');
    expect(after.length).toBeGreaterThan(0); // positive control: the mark did send the child's request again
    expect(after.every((c) => !c.asked)).toBe(true);
    expect(phone.screens).toHaveLength(1);
    expect(phone.log.filter((c) => c.asked && c.method === 'sign_event')).toHaveLength(1);
    const connection = x.connection();
    expect(connection?.answeringMark?.()).toEqual(expect.any(Number)); // the mark stands
    expect(connection?.screenAllowed?.()).toBe(false); // ...and it is no tap
    await finish(x);
  }, 60_000);

  it('4 at most once: under one mark a silent re-ask with no answer is not asked again (a new foreground included), and its requestedAt is unchanged: the ordinary re-ask comes when it would have without the mark', async () => {
    const x = await setUp();
    const { w, mum, phone, t } = x;
    const samAskedAt = x.signs('sam')[0]!.at;
    await x.firstTap({ silentSec: 0 });
    await mum.settled();
    expect(x.signs('sam')).toHaveLength(2); // positive control: asked once under the mark
    expect(x.signs('sam')[1]!.at - x.marks.returnedAt).toBeLessThan(MARK_SEC);
    // Under the same mark: the page leaves and comes back (an outside event), the lane frees, a round runs: nothing more is sent for it.
    t.env.set({ visible: false });
    t.env.set({ visible: true });
    await mum.settled();
    expect(x.signs('sam')).toHaveLength(2);
    expect(phone.screens).toHaveLength(1);
    // Its ordinary re-ask: at the window end counted from its first request (not from the mark's ask), plus up to one tick.
    let third: Call | undefined;
    for (let i = 0; i < 14 && !third; i++) {
      await nextTick(w, mum);
      third = x.signs('sam')[2];
    }
    expect(third).toMatchObject({ asked: false });
    expect(third!.at).toBeGreaterThanOrEqual(samAskedAt + WINDOW_SEC);
    expect(third!.at).toBeLessThan(samAskedAt + WINDOW_SEC + TICK_MS / 1000 + 1);
    await finish(x);
  }, 60_000);

  it('5 expiry (pin): 31 s after the intent answer a requested item inside its window is not due, though My Signet would still answer silently', async () => {
    const x = await setUp();
    const { w, mum } = x;
    await x.firstTap({ silentSec: 60, hiddenGapSec: 31 });
    await mum.settled();
    expect(x.connection()?.answeringMark?.() ?? null).toBeNull();
    expect(x.signs('sam')).toHaveLength(1);
    for (let i = 0; i < 3; i++) await nextTick(w, mum); // still inside the window (about 215 s)
    expect(x.now()).toBeLessThan(WINDOW_SEC);
    expect(x.signs('sam')).toHaveLength(1);
    expect(await x.samSaved()).toBe(false);
    await finish(x);
  }, 60_000);

  it('6 non-NIP-55 signer (pin): a bunker-style signer has no mark; becoming available changes nothing inside the window, and both batches go again only at their window end, as before', async () => {
    const up = { on: false };
    const w = await world({ available: () => up.on });
    const samFact = await w.childEntry('sam', 1);
    const t0 = w.clock.nowSeconds();
    const t = w.tab({ connectNip55: async () => { throw new Error('this profile has no NIP-55 link'); } });
    const mum = await open(t.runtime, w.rows.mum);
    await mum.ready();
    await mum.settled();
    expect(w.signer.count('sign_event')).toBe(2); // both asked at open, no answer
    expect(mum.signer()).not.toBeNull();
    expect(mum.signer()?.answeringMark).toBeUndefined();
    expect(mum.signer()?.mayAskAgain).toBeUndefined();
    await nextTick(w, mum);
    up.on = true; // "unlocked"
    t.env.set({ visible: false });
    t.env.set({ visible: true });
    await mum.settled();
    expect(w.signer.count('sign_event')).toBe(2);
    expect(await w.stores.sam.meta(META.lastBatchAt)).toBeNull();
    let savedAt: number | null = null;
    for (let i = 0; i < 14 && savedAt === null; i++) {
      await nextTick(w, mum);
      if ((await w.stores.sam.meta(META.lastBatchAt)) !== null) savedAt = w.clock.nowSeconds() - t0;
    }
    expect(savedAt).not.toBeNull();
    expect(savedAt!).toBeGreaterThanOrEqual(WINDOW_SEC);
    expect(await w.batchN('sam', samFact.id)).not.toBeNull();
    await t.runtime.closeProfile();
    expect(w.errors).toEqual([]);
  }, 60_000);

  // Review 31 finding 2 (the session's ruling): B4, saving a kept answer at once, makes no signer call and saves only against an exactly equal template, so it is signer-neutral and reaches NIP-46 and every other signer.
  // B1 to B3 (the freshly answering mark and the silent re-asks it drives) are NIP-55 only. A NIP-46 style stand-in has no `answeringMark`; the real runtime, scheduler, lane proxy and child pass are used.
  it('B4 is signer-neutral (pin): with a signer that has no mark, a kept late answer is saved at once with no extra call, and nothing is asked before its ordinary window end', async () => {
    const mode = { sam: 'fail' as 'fail' | 'hold' | 'ok', ada: 'fail' as 'fail' | 'ok' };
    const calls: { who: 'mum' | 'sam' | 'ada'; at: number }[] = [];
    let t0 = 0;
    const w = await world({
      wrap: (signer, s, clock) => {
        const dev = s.fx.devices;
        return {
          pubkey: signer.pubkey,
          nip44: signer.nip44,
          async signEvent(template) {
            const text = JSON.stringify(template);
            const who = text.includes(dev.tabletSam.pubkey) ? 'sam' : text.includes(dev.tabletAda.pubkey) ? 'ada' : 'mum';
            calls.push({ who, at: clock.nowSeconds() - t0 });
            if (who !== 'mum' && mode[who] === 'fail') throw Object.assign(new Error('the signer is not answering'), { name: 'SignerUnavailable' });
            if (who === 'sam' && mode.sam === 'hold') {
              mode.sam = 'ok'; // slow once: past the pass's 15 s budget, then answered
              await new Promise<void>((resolve) => clock.schedule(18_000, resolve));
            }
            return signer.signEvent(template);
          },
        };
      },
    });
    const samFact = await w.childEntry('sam', 1);
    await w.childEntry('ada', 1);
    t0 = w.clock.nowSeconds();
    const t = w.tab({ connectNip55: async () => { throw new Error('this profile has no NIP-55 link'); } });
    const mum = await open(t.runtime, w.rows.mum);
    await mum.ready();
    await mum.settled();
    const at = (who: 'sam' | 'ada'): number[] => calls.filter((c) => c.who === who).map((c) => c.at);
    expect([at('sam'), at('ada')]).toEqual([[0], [0]]); // both children asked at open, no answer: requested, each with its window to 300 s
    expect(mum.signer()).not.toBeNull();
    expect(mum.signer()?.answeringMark).toBeUndefined(); // the connection has no mark; the runtime's work goes through the real lane proxy, which offers B4 whatever the signer is
    while (w.clock.nowSeconds() - t0 < 270) await nextTick(w, mum);
    expect([at('sam'), at('ada')]).toEqual([[0], [0]]); // nothing asked before the window end
    mode.sam = 'hold';
    await w.clock.advance((300 - (w.clock.nowSeconds() - t0)) * 1000); // the window end: Sam's request is held 18 s, no settle
    await until(() => at('sam').length === 2, "Sam asked again at his window end");
    await w.clock.advance(16_000); // the 15 s budget ends the child pass; Sam's request is still out
    await mum.settled();
    expect(await w.stores.sam.meta(META.lastBatchAt)).toBeNull();
    await w.clock.advance(3_000); // +19 s: the late answer arrives and the lane keeps it
    await until(async () => (await w.stores.sam.meta(META.lastBatchAt)) !== null, 'the child saved on the late answer');
    // (a) saved at once, not at the next window end (600 s), with no further signer call for it.
    expect(w.clock.nowSeconds() - t0).toBeLessThan(WINDOW_SEC + 30);
    expect(at('sam')).toHaveLength(2);
    expect(await w.batchN('sam', samFact.id)).not.toBeNull();
    // (b) no mark-driven ask: the signer "unlocking" and the page coming back ask nothing, and no item is asked before its ordinary window end.
    mode.ada = 'ok';
    t.env.set({ visible: false });
    t.env.set({ visible: true });
    await mum.settled();
    while (w.clock.nowSeconds() - t0 < 2 * WINDOW_SEC - TICK_MS / 1000) await nextTick(w, mum);
    expect(at('ada')).toEqual([0, WINDOW_SEC]);
    expect(await w.stores.ada.meta(META.lastBatchAt)).toBeNull();
    let adaSavedAt: number | null = null;
    for (let i = 0; i < 14 && adaSavedAt === null; i++) {
      await nextTick(w, mum);
      if ((await w.stores.ada.meta(META.lastBatchAt)) !== null) adaSavedAt = w.clock.nowSeconds() - t0;
    }
    expect(adaSavedAt).not.toBeNull();
    expect(adaSavedAt!).toBeGreaterThanOrEqual(2 * WINDOW_SEC); // at her second window end, as before
    expect(at('sam')).toHaveLength(2);
    await t.runtime.closeProfile();
    expect(w.errors).toEqual([]);
  }, 60_000);

  it('C6 one open for each mark: several rounds under one mark (the page leaving and coming back) open the child once, not on every round', async () => {
    const opens: Name[] = [];
    childOpenSeam = async (name) => { opens.push(name); };
    try {
      const x = await setUp();
      const { w, mum, t } = x;
      await x.firstTap({ silentSec: 0 });
      await mum.settled();
      expect(x.signs('sam')).toHaveLength(2); // positive control: the mark did send the child's request again, so it was opened for the mark
      expect(x.connection()?.answeringMark?.()).toEqual(expect.any(Number));
      const afterMark = opens.filter((n) => n === 'sam').length;
      for (let round = 0; round < 4; round++) {
        t.env.set({ visible: false });
        t.env.set({ visible: true });
        await mum.settled();
        await w.clock.advance(2_000);
        await mum.settled();
      }
      expect(x.connection()?.answeringMark?.()).toEqual(expect.any(Number)); // still the same mark
      expect(x.waitingRows()).toEqual(expect.arrayContaining(['child-batch:signer-asleep:sam'])); // positive control: the child still waits on the signer, so only the gate keeps it from being opened
      expect(opens.filter((n) => n === 'sam').length).toBe(afterMark);
      await finish(x);
    } finally {
      childOpenSeam = null;
    }
  }, 60_000);

  it('T10 at most once across passes: under one mark the child is opened again by another rule (turned away by the lane, then the lane frees) and no second request goes for its template', async () => {
    const x = await setUp();
    const { w, mum, phone, t } = x;
    await nextTick(w, mum);
    await w.clock.advance(20_000);
    await mum.settled();
    phone.state.slow = { who: 'sam', sec: 10, answers: false }; // from now a silent request of the child's is held 10 s, then gets no answer
    const before = x.mumBatches();
    await x.tapAndUnlock(44, { silentSec: 0, noSettle: true });
    await until(() => x.mumBatches() > before, "the guardian's batch saved");
    await until(() => x.signs('sam').length === 2, "the child's request under the mark");
    // The page goes and comes back while that request is still out: its pass ends, a new look is turned away by the lane, and the lane frees when the signer gives no answer.
    t.env.set({ visible: false });
    t.env.set({ visible: true });
    await mum.settled();
    await w.clock.advance(11_000);
    await mum.settled();
    await w.clock.advance(1_000);
    await mum.settled();
    expect(x.connection()?.answeringMark?.()).toEqual(expect.any(Number)); // still the same mark
    expect(x.signs('sam')).toHaveLength(2);
    expect(await x.samSaved()).toBe(false);
    await finish(x);
  }, 60_000);

  it('T11 two children: one tap for the guardian, and both children are asked silently within the mark, with one intent in all', async () => {
    const x = await setUp({ ada: true });
    const { w, mum, phone } = x;
    await x.firstTap({ silentSec: 60 });
    await mum.settled();
    await until(async () => (await x.samSaved()) && (await x.adaSaved()), 'both children saved');
    expect(x.now() - x.marks.returnedAt).toBeLessThan(MARK_SEC);
    expect(x.signs('sam')).toHaveLength(2);
    expect(x.signs('ada')).toHaveLength(2);
    expect([x.signs('sam')[1], x.signs('ada')[1]]).toEqual([expect.objectContaining({ asked: false, via: 'provider' }), expect.objectContaining({ asked: false, via: 'provider' })]);
    expect(phone.screens).toHaveLength(1);
    expect(phone.log.filter((c) => c.asked)).toHaveLength(1);
    expect(await w.batchN('sam', x.samFact.id)).not.toBeNull();
    expect(await w.batchN('ada', x.adaFact!.id)).not.toBeNull();
    await finish(x);
  }, 60_000);

  it('T12 order: the intent answer reaches the page after the foreground round has run; the child is still asked within the mark', async () => {
    const x = await setUp();
    const { mum, phone } = x;
    await x.firstTap({ silentSec: 60, visibleFirst: true });
    await mum.settled();
    expect(x.signs('sam')).toHaveLength(2);
    expect(x.signs('sam')[1]).toMatchObject({ asked: false, via: 'provider' });
    expect(x.signs('sam')[1]!.at - x.marks.answeredAt).toBeLessThan(MARK_SEC);
    await until(() => x.samSaved(), "the child's batch saved");
    expect(phone.screens).toHaveLength(1);
    await finish(x);
  }, 60_000);

  describe('B4 on its own: a kept late answer, with no mark at all (no screen was used)', () => {
    /** My Signet answers silently from the start; the child's request is held 18 s (past the pass's 15 s budget), then answered. */
    async function slowChild() {
      const x = await setUp({ answering: true, slow: { who: 'sam', sec: 18, answers: true } });
      await until(() => x.signs('sam').length === 1, "the child's request is out");
      await x.w.clock.advance(16_000); // the 15 s budget ends the pass; the request is still out
      await x.mum.settled();
      expect(await x.samSaved()).toBe(false);
      return x;
    }
    const expectSavedAtOnce = async (x: Setup): Promise<void> => {
      await until(() => x.samSaved(), 'the child saved on the late answer');
      expect(x.now()).toBeLessThan(WINDOW_SEC); // not at the window end
      expect(x.signs('sam')).toHaveLength(1); // the kept answer was used: no further call
      expect(x.phone.screens).toHaveLength(0);
      expect(x.connection()?.answeringMark?.() ?? null).toBeNull();
      expect(await x.w.batchN('sam', x.samFact.id)).not.toBeNull();
      await finish(x);
    };

    it('T15 answered at 18 s with the page visible: saved within one round', async () => {
      const x = await slowChild();
      await x.w.clock.advance(3_000);
      await x.mum.settled();
      await expectSavedAtOnce(x);
    }, 60_000);

    it('T15 answered at 18 s while the page is hidden: saved within one visible round', async () => {
      const x = await slowChild();
      x.t.env.set({ visible: false });
      await x.w.clock.advance(3_000);
      await x.mum.settled();
      expect(await x.samSaved()).toBe(false); // nothing looks at a child while hidden
      x.t.env.set({ visible: true });
      await x.mum.settled();
      await expectSavedAtOnce(x);
    }, 60_000);
  });

  // Review 31 finding 1. The child pass opens children in db.profiles() order (createdAt, then id); in this seeded world that is Ada, then Sam.
  // At open My Signet answers the guardian but gives the children no answer (both requested at 0 s, window end 300 s). At the 300 s round both are
  // due. Ada goes first: her request is held 18 s, past the 15 s budget, then answered, so the lane keeps it (B4). Sam is opened next in the same pass;
  // with his open held 6 s, Ada's answer lands while that pass is still running.
  describe('B4 when the kept answer lands while a later child of the same pass is still being opened', () => {
    async function story(holdSam: boolean) {
      const gate = { armed: false, entered: false };
      const x = await setUp({ ada: true, answering: true, mute: ['ada', 'sam'] });
      childOpenSeam = async (name, clock) => {
        if (name !== 'sam' || !gate.armed) return;
        gate.armed = false;
        gate.entered = true;
        await new Promise<void>((resolve) => clock.schedule(6_000, resolve));
      };
      try {
        expect(x.signs('ada')).toHaveLength(1);
        expect(x.signs('sam')).toHaveLength(1);
        while (x.now() < 270) await nextTick(x.w, x.mum);
        x.phone.state.mute.clear();
        x.phone.state.slow = { who: 'ada', sec: 18, answers: true };
        gate.armed = holdSam;
        await x.w.clock.advance((300 - x.now()) * 1000); // the window end: no settle, Ada's request is held
        await until(() => x.signs('ada').length === 2, 'Ada asked again at the window end');
        await x.w.clock.advance(16_000); // the 15 s budget ends Ada's turn; her request is still out
        if (holdSam) {
          await until(() => gate.entered, "the pass reaches Sam and his open is held");
          await x.w.clock.advance(3_000); // +19 s: Ada's answer (+18 s) arrives and the lane keeps it, while Sam's open is still held
          await until(() => x.signs('ada')[1]?.via === 'provider', "Ada's late answer");
          for (let i = 0; i < 20; i++) await setImmediate();
          expect(await x.adaSaved()).toBe(false); // positive control: it is kept, not yet saved
          await x.w.clock.advance(4_000); // +23 s: Sam's open goes on and his pass ends
        } else {
          await x.mum.settled();
          for (let i = 0; i < 50; i++) await setImmediate(); // no hold: the pass runs on through Sam and ends at the budget, before Ada's answer
          await x.w.clock.advance(7_000); // the answer at +18 s lands between rounds
        }
        await x.mum.settled();
        const immediate = await x.adaSaved();
        const samSaved = await x.samSaved();
        return { x, immediate, samSaved, adaSignCalls: x.signs('ada').length, atSec: x.now() };
      } finally {
        childOpenSeam = null;
      }
    }

    it('control (no hold): the kept answer is saved on the round the keep asks for, with no further call', async () => {
      const { x, immediate, samSaved, adaSignCalls } = await story(false);
      expect(samSaved).toBe(true);
      expect(immediate).toBe(true);
      expect(adaSignCalls).toBe(2);
      await finish(x);
    }, 60_000);

    it("Sam's open held 6 s: the keep lands inside the same pass and is still saved at once, not at a later look", async () => {
      const { x, immediate, samSaved, adaSignCalls, atSec } = await story(true);
      expect(samSaved).toBe(true); // positive control: the pass did go on to Sam and finished
      expect(immediate, `Ada's kept answer was not saved at once (settled at ${atSec} s; the answer was kept at about 318 s)`).toBe(true);
      expect(adaSignCalls).toBe(2); // the kept answer was used: no further call
      await finish(x);
    }, 60_000);
  });

  it('T16 a budget cut under the mark does not push the child\'s next look later: it comes at the item\'s own window end', async () => {
    const x = await setUp();
    const { w, mum, phone } = x;
    const samAskedAt = x.signs('sam')[0]!.at;
    await nextTick(w, mum);
    await w.clock.advance(20_000);
    await mum.settled();
    phone.state.slow = { who: 'sam', sec: 20, answers: false }; // past the 15 s budget, then no answer
    const before = x.mumBatches();
    await x.tapAndUnlock(44, { silentSec: 0, noSettle: true });
    await until(() => x.mumBatches() > before, "the guardian's batch saved");
    await until(() => x.signs('sam').length === 2, "the child's request under the mark"); // positive control
    await w.clock.advance(16_000); // the budget ends the pass
    await mum.settled();
    await w.clock.advance(5_000); // and the held request ends with no answer
    await mum.settled();
    phone.state.slow = null;
    let third: Call | undefined;
    for (let i = 0; i < 14 && !third; i++) {
      await nextTick(w, mum);
      third = x.signs('sam')[2];
    }
    expect(third).toBeDefined();
    expect(third!.at).toBeGreaterThanOrEqual(samAskedAt + WINDOW_SEC);
    expect(third!.at).toBeLessThan(samAskedAt + WINDOW_SEC + TICK_MS / 1000 + 1);
    await finish(x);
  }, 60_000);
});
