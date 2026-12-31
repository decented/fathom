import { setImmediate } from 'node:timers/promises';
import { nip19 } from 'nostr-tools';
import { IDBKeyRange } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { finalizeEvent } from 'nostr-tools/pure';
import * as sessionCore from '../core/session';
import type { EventTemplate } from '../core/ports';
import { createNip55Signers, type Nip55Answer, type Nip55Bridge, type Nip55Request } from '../platform/android/nip55';
import { sealedMeta } from '../../../test/sealed-meta';
import { scenario } from '../../../test/fixtures/scenario';
import { deviceSetupTargetSide } from '../../../test/fixtures/device-setup-pair';
import { signDeterministic } from '../../../test/deterministic-sign';
import { fakeClock, fakeSigner, type FakeSigner } from '../../../test/fake-signer';
import { channelHub, fakeEnv, type FakeEnv, type FakeSessionKeys, sessionKeys } from '../../../test/fakes/runtime-fakes';
import {
  epochId,
  epochIndexName,
  epochKeyName,
  type EventRow,
  type Fathom,
  clientKeyFromSecret,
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
  type Snapshot,
  type Store,
  storeEpochKey,
  storeRoot,
  tierKey,
  utf8,
  type VerifiedEvent,
  wireJson,
} from '../core';
import { insecureSeededRng } from '../core/ports';
import { createStyleSource } from '../ui/style';
import { convertToSignerOnly } from './signer-only';
import * as savePipeline from '../core/pipeline/save';
import * as eventModule from '../core/events/event';
import { memoryDeviceDb } from './device-db-memory';
import { familyMakingKey } from './device-db';
import { deviceItemId, itemKey } from '../core';
import { childLocksName, childProfileKeyName, DEVICE_KEY_NAME, DEVICE_REMOVAL_NAME, readDeviceKey, readSignerConnection, SESSION_KEY_NAME, SIGNER_KEY_NAME, writeDeviceKey } from './key-names';
import { SIGNER_RELAYS } from './signer-relays';
import { npubShort } from '../views';
import * as keyNames from './key-names';
import { childSessionLockName, withChildSession } from './child-profile';
import { clearFlow, noteFlow } from './family-making';
import { createProfile, type ProfileRow } from './profiles';
import { CHILD_BUDGET_MS, CHILD_DRAIN_EVERY_SEC, CLOSE_WAIT_MS, createRuntime, openProfile, type PendingOutcome, type ProfileSession, REFRESH_MS, type Runtime, WRITER_RETRY_MS, writerLockName } from './runtime';
import type { RuntimePorts, SessionSigner } from './runtime-ports';
import { TICK_MS } from './scheduler';
import { NOW as OUTBOX_NOW, runtimeOutboxFixture } from '../../../test/fixtures/runtime-outbox';
import { fakeRelay } from '../../../test/fixtures/catch-up-relay';
import { INBOX_BACKOFF_SEC } from './identity-inbox';

// Spec 05 §4 (one writer per profile, read-only tabs, exchange), 15 §3 (switching clears memory, child batches by the guardian's profile),
// 01 §2 (a failed reconnect is never "signed out"), 03 §3 (batch cadence, never stack, a timeout leaves the request waiting), 13 §3 (style).
// A guardian (Mum) and two children (Sam, Ada) on one device, as in the exchange tests, on in-memory stores and the fake signer.

const START_MS = 1_800_000_000_000;
const PIN = '123456'; // test PINs are 123456
const item = (n: number): string => n.toString(16).padStart(32, '0');
const BUNKER = 'bunker://' + 'ab'.repeat(32) + '?relay=' + encodeURIComponent(SIGNER_RELAYS[0]!);
const SESSION_SECRET_HEX = '7a'.repeat(32);

type Name = 'mum' | 'sam' | 'ada';
const DEVICE = { mum: 'mumPhone', sam: 'tabletSam', ada: 'tabletAda' } as const;

/** Lets promises and real lazy-module IO settle without advancing the injected fake clock. */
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

async function world(o: { mumBatchedRecently?: boolean; mumEntries?: number; samUnlinkedFromMum?: boolean; signer?: Partial<Parameters<typeof fakeSigner>[0]> } = {}) {
  const s = scenario();
  s.standardFamily();
  // This device has already said which session key is its own (02 §1), so opening it writes nothing unless a test changes the key.
  s.fact('mumPhone', 'mum', 'private', { type: 'device.session', item: deviceItemId(s.fx.devices.mumPhone.pubkey), op: 'create', set: { session: clientKeyFromSecret(fromHex(SESSION_SECRET_HEX, 32)).pubkey } });
  for (let i = 0; i < (o.mumEntries ?? 0); i++) s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: i.toString(16).padStart(32, 'a'), op: 'create', set: { date: '2026-10-20', mode: 'write', text: `entry ${i}` } });
  const clock = fakeClock(START_MS);
  const locks = inProcessLocks();
  const db = memoryDeviceDb();
  const rng = insecureSeededRng('runtime-test');
  const people = s.fx.people;
  const hub = channelHub();
  const signer = fakeSigner({ key: people.mum.key, clock, ...(o.signer ?? {}) });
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
        [META.records]: JSON.stringify((name === 'sam' && o.samUnlinkedFromMum ? unlinkedRecords(s, people.mum.key.secretKey) : s.fx.recordEvents).map(wireJson)),
        ...(name === 'mum' && o.mumBatchedRecently ? { [META.lastBatchAt]: String(clock.nowSeconds()) } : {}),
      }),
    });
    stores[name] = store;
    await writeDeviceKey(ks, s.fx.devices[DEVICE[name]]);
    if (name === 'mum') {
      for (const v of Object.values(s.fx.vaults)) await ks.put(rootKeyName(v.vaultId, rootFingerprint(v.root)), fromHex(v.root, 32));
      await ks.put(SIGNER_KEY_NAME, utf8(BUNKER));
      await ks.put(SESSION_KEY_NAME, utf8(SESSION_SECRET_HEX));
    } else {
      // spec 15 §3: a child's profile holds the epoch keys of its own tier and each guardian's family tier, never a root.
      for (const [owner, tier] of [[name, 'own'], ['mum', 'family'], ['dad', 'family']] as const) {
        const v = s.fx.vaults[owner];
        const epoch = epochId(1, v.root);
        await storeEpochKey(ks, v.tiers[tier]!, epoch, tierKey(v.root, epoch, v.tiers[tier]!));
      }
    }
    inner[name] = ks;
    rows[name] = await createProfile(db, { rng, clock }, { person: people[name].pubkey, device: s.fx.devices[DEVICE[name]].pubkey, role: name === 'mum' ? 'guardian' : 'child', name, colour: 'blue' });
  }
  // spec 15 §3 escrow: the guardian's KeyStore holds each child's profile key.
  for (const name of ['sam', 'ada'] as const) {
    escrow[name] = rng.bytes(32);
    await inner.mum.put(childProfileKeyName(rows[name].id), escrow[name]!);
  }
  const byId = new Map(Object.entries(rows).map(([n, r]) => [r.id, n as Name]));
  const storeByDevice = new Map(Object.entries(stores).map(([n, st]) => [s.fx.devices[DEVICE[n as Name]].pubkey, st]));

  const keyStores: FakeSessionKeys[] = [];
  const childOpens: { child: Pick<ProfileRow, 'id'>; profileKey: Uint8Array; keys: FakeSessionKeys }[] = [];
  const pins = new Map<string, string>();

  /** One tab: its own environment and channel endpoint, the device's shared database, locks and stores. */
  function tab(t: { visible?: boolean; online?: boolean; reconnect?: () => Promise<SessionSigner>; rememberDisconnect?: (shortNpub: string) => Promise<void>; connectNip55?: RuntimePorts['connectNip55'] } = {}) {
    const env: FakeEnv = fakeEnv(t);
    const channel = hub.endpoint();
    const style = createStyleSource();
    const reconnects: { client: string; secret: Uint8Array; bunkerUri: string; timeoutMs: number }[] = [];
    const ports: RuntimePorts = {
      db,
      locks,
      clock,
      timers: clock,
      rng,
      env,
      writerChannel: channel,
      style,
      openStore: async (dev) => storeByDevice.get(dev)!,
      keyStoreFor: (id) => {
        const ks = sessionKeys(inner[byId.get(id)!], pins.has(id) ? { pin: pins.get(id)! } : {});
        keyStores.push(ks);
        return ks;
      },
      reconnectSigner: async (a) => {
        reconnects.push({ client: a.client.pubkey, secret: a.client.secretKey, bunkerUri: a.bunkerUri, timeoutMs: a.timeoutMs });
        return t.reconnect ? t.reconnect() : signer;
      },
      openChildKeyStore: async ({ child, profileKey }) => {
        const keys = sessionKeys(inner[byId.get(child.id)!]);
        // The guardian's escrowed key opens the child's store (fake: it must be the right bytes).
        if (!profileKey.every((b, i) => b === escrow[byId.get(child.id)!]![i])) throw new Error('wrong profile key');
        childOpens.push({ child, profileKey, keys });
        await keys.unlockGrace();
        return keys;
      },
      onError: (e) => errors.push(e),
      ...(t.rememberDisconnect ? { rememberDisconnect: t.rememberDisconnect } : {}),
      ...(t.connectNip55 ? { connectNip55: t.connectNip55 } : {}),
    };
    return { ports, env, channel, style, runtime: createRuntime(ports), reconnects, signer };
  }

  /** A second Fathom on Sam's or Ada's store, outside any runtime, to author a child's fact or to read what the pass did. */
  async function openChild(name: 'sam' | 'ada'): Promise<Fathom> {
    return openFathom({
      store: stores[name],
      keyStore: inner[name],
      locks,
      clock,
      rng,
      device: s.fx.devices[DEVICE[name]],
      person: people[name].pubkey,
      signer: null,
    });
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

  return { s, clock, locks, db, rng, hub, signer, errors, stores, inner, rows, escrow, tab, keyStores, childOpens, pins, openChild, childEntry, batchN, people };
}

/** The fixture's record chain with Sam's link to Mum (4465) taken out of the newest version, as Sam's profile would hold it before he links her. */
function unlinkedRecords(s: ReturnType<typeof scenario>, mumKey: Uint8Array): VerifiedEvent[] {
  const [v1, v2] = s.fx.recordEvents;
  const body = JSON.parse(v2!.content) as { children: { pubkey: string; links: { tags: string[][] }[] }[] };
  for (const c of body.children) if (c.pubkey === s.fx.people.sam.pubkey) c.links = c.links.filter((l) => !l.tags.some((t) => t[0] === 'p' && t[1] === s.fx.people.mum.pubkey));
  return [v1!, signDeterministic({ kind: v2!.kind, created_at: v2!.created_at, tags: [], content: JSON.stringify(body) }, mumKey)];
}

/** Whether the person reads a seeded event's tier by the record (a child profile starts with only what it reads, spec 05 §4). */
function readership(s: ReturnType<typeof scenario>, name: 'sam' | 'ada', e: VerifiedEvent): boolean {
  const tier = readFactTags(e)!.tierId;
  const v = s.fx.vaults;
  return [v[name].tiers.own, v.mum.tiers.family, v.dad.tiers.family].includes(tier);
}

/**
 * Moves the fake clock to the next 30 s tick and lets the round it starts finish before time moves again. The fake clock lets only a few
 * promise turns pass between timers, so a long advance would fire a child session's 15 s budget timer in the middle of its (instant) open.
 */
async function nextTick(w: Awaited<ReturnType<typeof world>>, session: ProfileSession): Promise<void> {
  const into = (w.clock.nowSeconds() - START_MS / 1000) % (TICK_MS / 1000);
  await w.clock.advance(TICK_MS - into * 1000);
  await session.settled();
}

const open = async (r: Runtime, row: ProfileRow, opts?: { pin?: string }): Promise<ProfileSession> => {
  const res = await r.openProfile(row, opts);
  if (!res.ok) throw new Error(`open refused: ${res.reason}`);
  return res.session;
};

describe('settled remote signer failures do not offer the phone-only recovery control', () => {
  it.each(['TimeoutError', 'SignerUnavailable'])('an existing NIP46 link keeps a settled %s waiting without a phone hint', async (name) => {
    const w = await world({ mumBatchedRecently: true });
    const t = w.tab(), session = await open(t.runtime, w.rows.mum);
    const original = w.signer.nip44.decrypt;
    let end: ((error: Error) => void) | null = null;
    let running = false;
    try {
      await session.ready(); await session.settled();
      expect(session.state()).toMatchObject({ signer: 'connected', signerLink: null, signerNeedsTap: false });
      w.signer.nip44.decrypt = (peer, text) => text === 'TEST ciphertext'
        ? new Promise<string>((_, reject) => { end = reject; })
        : original(peer, text);
      session.addHostPending('remote-no-answer', async ({ signer }) => {
        running = true;
        try { await signer.nip44.decrypt(w.people.dad.pubkey, 'TEST ciphertext'); return { status: 'done' }; }
        catch (error) {
          if ((error as { name?: string }).name !== name) throw error;
          return { status: 'waiting', cause: 'signer' };
        }
      });
      t.env.emit('focus');
      await until(() => running && end !== null, 'the remote real-call stand-in is held');
      expect(session.state().signerNeedsTap).toBe(false);
      const reject = end as ((error: Error) => void) | null;
      if (!reject) throw Error('TEST remote request missing');
      reject(Object.assign(new Error('TEST remote request ended'), { name })); end = null;
      await session.settled();
      expect(session.state().scheduler.waiting).toEqual(expect.arrayContaining([expect.objectContaining({ what: 'remote-no-answer', reason: 'signer-asleep' })]));
      expect(session.state()).toMatchObject({ signerLink: null, signerNeedsTap: false });
      const link = await w.inner.mum.get(SIGNER_KEY_NAME), expectedLink = utf8(BUNKER);
      try { expect(link !== null && link.length === expectedLink.length && link.every((byte, i) => byte === expectedLink[i])).toBe(true); }
      finally { link?.fill(0); expectedLink.fill(0); }
      expect(w.errors).toEqual([]);
    } finally {
      const reject = end as ((error: Error) => void) | null;
      reject?.(Object.assign(new Error('TEST cleanup'), { name: 'AbortError' }));
      try { await t.runtime.closeProfile(); }
      finally { w.signer.nip44.decrypt = original; }
    }
  });
});

describe('no switch with no tap (the owner\'s ruling, spec 01 §2; the real adapter over a fake plugin, no phone)', () => {
  const realSleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });
  /** My Signet with no "Allow always" for Fathom, as far as a provider call shows: no silent answer. A screen stays up until the test answers it. */
  function mySignet(secret: Uint8Array) {
    const screens: { args: Nip55Request; answer(): void; back(): void; deny(): void }[] = [];
    const held: (() => void)[] = [];
    const state = { grant: false, hold: false, latencyMs: 0 };
    let requests = 0;
    /** Every request, in order: what was asked and whether a person asked for it. */
    const calls: Nip55Request[] = [];
    const failed = (code: string): Error => Object.assign(new Error(code), { code });
    const answerFor = (args: Nip55Request, via: 'provider' | 'intent'): Nip55Answer => {
      if (args.method !== 'sign_event') return { result: 'x', via };
      const t = JSON.parse(args.payload!) as EventTemplate;
      return { event: JSON.stringify(signDeterministic({ kind: t.kind, created_at: t.created_at, tags: t.tags, content: t.content }, secret)), via };
    };
    const bridge: Nip55Bridge = {
      status: async () => ({ state: 'ok' }),
      reset: async () => undefined,
      cancel: async () => undefined,
      request: async (args) => {
        requests++;
        calls.push(args);
        // A real bridge call is a plugin round trip, never a microtask: a later round can reach a step while its ask is out.
        await (state.latencyMs > 0 ? realSleep(state.latencyMs) : setImmediate());
        if (state.hold && args.method === 'sign_event') await new Promise<void>((resolve) => { held.push(resolve); });
        if (state.grant) return answerFor(args, 'provider');
        if (args.asked !== true) throw failed('SignerDeferred');
        return new Promise<Nip55Answer>((resolve, reject) => {
          screens.push({ args, answer: () => resolve(answerFor(args, 'intent')), back: () => reject(failed('SignerDeferred')), deny: () => reject(failed('SignerRejected')) });
        });
      },
    };
    return { bridge, screens, held, state, calls, asked: () => requests };
  }

  async function due() {
    const w = await world();
    await w.inner.mum.delete(SESSION_KEY_NAME);
    await keyNames.writeNip55Link(w.inner.mum, w.people.mum.pubkey);
    const phone = mySignet(w.people.mum.key.secretKey);
    const signers = createNip55Signers(phone.bridge, { monotonic: () => w.clock.nowSeconds() * 1000, wall: () => w.clock.nowSeconds() * 1000 });
    const t = w.tab({ connectNip55: ({ person }) => signers.connect({ person }) });
    return { w, t, phone };
  }
  const batches = (w: Awaited<ReturnType<typeof world>>, mum: ProfileSession): number => mum.snapshot()!.ledger.chainFor(w.s.fx.devices.mumPhone.pubkey, w.people.mum.pubkey).length;

  it('two family steps waiting on My Signet, which gives no silent answer, ask once a round each and no faster', async () => {
    // Add child with "make a profile on this device" runs two such steps at once (the add-a-child and the child's profile). On the OnePlus 8T, 5 November 2026,
    // that was 381 `sign_event SignerDeferred` in under two minutes, about 20 a second, where the doc says one a round and a round is 30 seconds.
    const w = await world({ mumBatchedRecently: true });
    await w.inner.mum.delete(SESSION_KEY_NAME);
    await keyNames.writeNip55Link(w.inner.mum, w.people.mum.pubkey);
    const phone = mySignet(w.people.mum.key.secretKey);
    const signers = createNip55Signers(phone.bridge, { monotonic: () => w.clock.nowSeconds() * 1000, wall: () => w.clock.nowSeconds() * 1000 });
    const t = w.tab({ connectNip55: ({ person }) => signers.connect({ person }) });
    const mum = await open(t.runtime, w.rows.mum);
    await mum.ready();
    await mum.settled();
    // A run away would starve the timers of this test, so each step ends itself at the cap, and the count says what happened.
    const CAP = 60;
    const runs = { a: 0, b: 0 };
    const total = (): number => runs.a + runs.b;
    const step = (which: 'a' | 'b') => async ({ signer }: { signer: { signEvent(t: { kind: number; created_at: number; tags: string[][]; content: string }): Promise<unknown> } }) => {
      runs[which]++;
      if (total() >= CAP) return { status: 'done' as const };
      try {
        await signer.signEvent({ kind: 4464, created_at: w.clock.nowSeconds(), tags: [], content: '{}' });
        return { status: 'done' as const };
      } catch (e) {
        if ((e as Error).name === 'SignerUnavailable') return { status: 'waiting' as const, cause: 'signer' as const }; // runGuarded's answer to a signer with no answer
        throw e;
      }
    };
    mum.addHostPending('family-step', step('a'));
    mum.addHostPending('family-step-2', step('b'));
    await mum.settled();
    expect(phone.screens).toEqual([]);
    // The clock has not moved, so no 30-second tick has come: each step has asked once.
    await realSleep(100);
    expect(runs).toEqual({ a: 1, b: 1 });
    await nextTick(w, mum);
    await realSleep(100);
    expect(runs).toEqual({ a: 2, b: 2 }); // and one tick asks each again, once
    await t.runtime.closeProfile();
    expect(w.errors).toEqual([]);
  });

  describe('signing work cannot keep itself asking (03 §3; every case on a frozen clock, so no tick comes unless the test sends one)', () => {
    /** A run away ends itself here, so it shows as a count rather than a hung test. */
    const CAP = 60;
    type Runs = Record<string, number>;
    type Host = Parameters<Parameters<ProfileSession['addHostPending']>[1]>[0];
    type Outcome = Awaited<ReturnType<Parameters<ProfileSession['addHostPending']>[1]>>;
    /** The session's `addPending` options are wider than its type says: `wantListDevices` and `wantListGuardianVaults` are the recurring steps. */
    const addRecurring = (mum: ProfileSession, id: string, run: (host: Host) => Promise<Outcome>): (() => void) =>
      mum.addHostPending(id, run, { recurring: { when: () => true } } as Parameters<ProfileSession['addHostPending']>[2]);

    async function slowPhone(latencyMs: number) {
      const w = await world({ mumBatchedRecently: true });
      await w.inner.mum.delete(SESSION_KEY_NAME);
      await keyNames.writeNip55Link(w.inner.mum, w.people.mum.pubkey);
      const phone = mySignet(w.people.mum.key.secretKey);
      phone.state.latencyMs = latencyMs;
      const signers = createNip55Signers(phone.bridge, { monotonic: () => w.clock.nowSeconds() * 1000, wall: () => w.clock.nowSeconds() * 1000 });
      const t = w.tab({ connectNip55: ({ person }) => signers.connect({ person }) });
      const mum = await open(t.runtime, w.rows.mum);
      await mum.ready();
      await mum.settled();
      return { w, t, phone, mum };
    }
    type World = Awaited<ReturnType<typeof world>>;
    const ask = (w: World, host: Host, name: string): Promise<unknown> => host.signer.signEvent({ kind: 4464, created_at: w.clock.nowSeconds(), tags: [], content: JSON.stringify({ s: name }) });
    const noAnswer = (e: unknown): boolean => ['SignerUnavailable', 'TimeoutError'].includes((e as Error).name);
    /** A step that asks and, given no answer, goes on waiting. */
    const silentStep = (w: World, name: string, runs: Runs) => async (host: Host): Promise<Outcome> => {
      runs[name] = (runs[name] ?? 0) + 1;
      if (runs[name]! >= CAP) return { status: 'done' };
      try {
        await ask(w, host, name);
        return { status: 'done' };
      } catch (e) {
        if (noAnswer(e)) return { status: 'waiting', cause: 'signer' };
        throw e;
      }
    };
    /** Long enough for a loop to show at this latency, once what is due has been asked. */
    const windowMs = (latencyMs: number, tailMs = 0): number => 8 * (latencyMs + tailMs) + 60;
    const allAsked = (runs: Runs, names: readonly string[], least = 1): Promise<void> => vi.waitFor(() => { for (const n of names) expect(runs[n] ?? 0).toBeGreaterThanOrEqual(least); }, { timeout: 8000, interval: 5 });

    // The sweep. Latencies with no round tail at each step count, then probe I's tails (a round's other reads, which on a phone are IndexedDB) at three steps.
    const sweep: { latencyMs: number; tailMs: number; steps: number }[] = [
      ...[0, 1, 5, 20, 50].flatMap((latencyMs) => [2, 3, 4].map((steps) => ({ latencyMs, tailMs: 0, steps }))),
      ...[10, 30, 60].flatMap((tailMs) => [5, 20, 50, 100].map((latencyMs) => ({ latencyMs, tailMs, steps: 3 }))),
    ];
    it.each(sweep)('$steps waiting steps, asks of $latencyMs ms, round tail $tailMs ms: each asked once per outside event, and every one asked', async ({ latencyMs, tailMs, steps }) => {
      const { w, t, mum } = await slowPhone(latencyMs);
      const runs: Runs = {};
      const names = Array.from({ length: steps }, (_, i) => `step-${i}`);
      if (tailMs > 0) mum.addPending('tail', async () => { await realSleep(tailMs); return { status: 'waiting', cause: 'working' }; }, { needsSigner: false });
      for (const name of names) mum.addHostPending(name, silentStep(w, name, runs));
      await allAsked(runs, names);
      await realSleep(windowMs(latencyMs, tailMs));
      expect(names.map((n) => runs[n])).toEqual(names.map(() => 1)); // registering them was one event
      await w.clock.advance(TICK_MS);
      await allAsked(runs, names, 2);
      await realSleep(windowMs(latencyMs, tailMs));
      expect(names.map((n) => runs[n])).toEqual(names.map(() => 2));
      await t.runtime.closeProfile();
      expect(w.errors).toEqual([]);
    }, 30_000);

    it('three quiet steps, the first answered at a tick, and nothing else happens: the other two ask once and stop', async () => {
      const { w, t, mum } = await slowPhone(5);
      const runs: Runs = {};
      let approved = false;
      const first = silentStep(w, 'first', runs);
      mum.addHostPending('first', async (host) => {
        if (!approved) return first(host);
        runs.first!++;
        await realSleep(5);
        return { status: 'done' };
      });
      await allAsked(runs, ['first']);
      await realSleep(windowMs(5));
      mum.addHostPending('second', silentStep(w, 'second', runs));
      await allAsked(runs, ['second']);
      await realSleep(windowMs(5));
      mum.addHostPending('third', silentStep(w, 'third', runs));
      await allAsked(runs, ['third']);
      await realSleep(windowMs(5));
      expect(runs).toEqual({ first: 1, second: 1, third: 1 });
      approved = true;
      await w.clock.advance(TICK_MS);
      await allAsked(runs, ['second', 'third'], 2);
      await realSleep(300);
      expect(runs).toEqual({ first: 2, second: 2, third: 2 });
      await t.runtime.closeProfile();
      expect(w.errors).toEqual([]);
    }, 20_000);

    it('a recurring step that alternates an answer and silence, with one silent step: the answer lets it go on, the silence stops it, and neither runs on', async () => {
      const { w, t, phone, mum } = await slowPhone(5);
      const runs: Runs = {};
      const off = addRecurring(mum, 'alternating', async (host) => {
        runs.alternating = (runs.alternating ?? 0) + 1;
        if (runs.alternating >= CAP) return { status: 'done' };
        phone.state.grant = runs.alternating % 2 === 0;
        try {
          await ask(w, host, 'alternating');
          return { status: 'done' };
        } catch (e) {
          if (noAnswer(e)) return { status: 'waiting', cause: 'signer' };
          throw e;
        } finally {
          phone.state.grant = false;
        }
      });
      await allAsked(runs, ['alternating']);
      await realSleep(windowMs(5));
      mum.addHostPending('silent', silentStep(w, 'silent', runs));
      await allAsked(runs, ['silent']);
      await realSleep(windowMs(5));
      for (let i = 0; i < 6; i++) {
        const before = { ...runs };
        await w.clock.advance(TICK_MS);
        await allAsked(runs, ['silent'], before.silent! + 1);
        await realSleep(windowMs(5));
        expect(runs.silent! - before.silent!).toBe(1);
        expect(runs.alternating! - before.alternating!).toBeGreaterThanOrEqual(1);
        expect(runs.alternating! - before.alternating!).toBeLessThanOrEqual(2); // an answer, then the silence that stops it
      }
      off();
      await t.runtime.closeProfile();
      expect(w.errors).toEqual([]);
    }, 20_000);

    const quietPair = async (latencyMs: number) => {
      const made = await slowPhone(latencyMs);
      const runs: Runs = {};
      made.mum.addHostPending('a', silentStep(made.w, 'a', runs));
      await allAsked(runs, ['a']);
      await realSleep(windowMs(latencyMs));
      made.mum.addHostPending('b', silentStep(made.w, 'b', runs));
      await allAsked(runs, ['b']);
      await realSleep(windowMs(latencyMs));
      return { ...made, runs, before: { ...runs } };
    };

    it.each([1, 5, 20, 50])('a return to the app, visible then focus 1 ms later, asks of %i ms: at most once per event', async (latencyMs) => {
      const { w, t, mum, runs, before } = await quietPair(latencyMs);
      t.env.set({ visible: false });
      await realSleep(5);
      t.env.set({ visible: true });
      await realSleep(1);
      t.env.emit('focus');
      await allAsked(runs, ['a', 'b'], 2);
      await realSleep(windowMs(latencyMs));
      // Two events: at most two asks each, and at least one.
      expect(runs.a! - before.a!).toBeLessThanOrEqual(2);
      expect(runs.b! - before.b!).toBeLessThanOrEqual(2);
      expect(runs.b! - before.b!).toBeGreaterThanOrEqual(1);
      void mum;
      await t.runtime.closeProfile();
      expect(w.errors).toEqual([]);
    }, 20_000);

    it.each([5, 20])('an unrelated recheckPending during an ask, asks of %i ms, gets no step asked again', async (latencyMs) => {
      const { w, t, mum, runs, before } = await quietPair(latencyMs);
      void w.clock.advance(TICK_MS);
      await realSleep(1);
      mum.recheckPending('unrelated');
      await allAsked(runs, ['a', 'b'], 2);
      await realSleep(windowMs(latencyMs));
      expect(runs).toEqual({ a: before.a! + 1, b: before.b! + 1 });
      await t.runtime.closeProfile();
      expect(w.errors).toEqual([]);
    }, 20_000);

    it('a press during an ask opens one screen, and leaves the mark of a step that has had its ask', async () => {
      const { w, t, phone, mum, runs, before } = await quietPair(5);
      phone.state.hold = true;
      void w.clock.advance(TICK_MS);
      await vi.waitFor(() => expect(phone.held).toHaveLength(1));
      phone.held.splice(0).forEach((go) => go()); // a's ask ends with no answer, and b takes the lane
      await vi.waitFor(() => expect(phone.held).toHaveLength(1));
      const a = runs.a!;
      expect(runs.b).toBe(before.b! + 1);
      mum.retry();
      phone.state.hold = false;
      phone.held.splice(0).forEach((go) => go());
      await vi.waitFor(() => expect(phone.screens).toHaveLength(1));
      await realSleep(windowMs(5));
      expect(phone.screens).toHaveLength(1);
      expect(JSON.parse(JSON.parse(phone.screens[0]!.args.payload!).content)).toEqual({ s: 'b' }); // the step the press found out
      expect(runs).toEqual({ a, b: before.b! + 2 }); // a has had its ask: it waits for the next event
      phone.screens[0]!.back();
      await until(() => mum.state().signerNeedsTap, 'the button');
      await realSleep(windowMs(5));
      expect(phone.screens).toHaveLength(1);
      expect(runs).toEqual({ a, b: before.b! + 2 });
      await w.clock.advance(TICK_MS);
      await allAsked(runs, ['a'], a + 1);
      await realSleep(windowMs(5));
      expect(phone.screens).toHaveLength(1);
      await t.runtime.closeProfile();
    }, 20_000);

    it('a press with no ask out clears every mark, so each step gets one more ask, and one screen', async () => {
      const { w, t, phone, mum, runs, before } = await quietPair(5);
      mum.retry();
      await vi.waitFor(() => expect(phone.screens).toHaveLength(1));
      phone.screens[0]!.back();
      await allAsked(runs, ['a', 'b'], 2);
      await realSleep(windowMs(5));
      expect(runs).toEqual({ a: before.a! + 1, b: before.b! + 1 });
      expect(phone.screens).toHaveLength(1);
      await t.runtime.closeProfile();
      expect(w.errors).toEqual([]);
    }, 20_000);

    it('a body that registers its own id again on failure keeps its mark: it asks again at the next event, not at once', async () => {
      const { w, t, mum } = await slowPhone(5);
      const runs: Runs = {};
      const step = async (host: Host): Promise<Outcome> => {
        const out = await silentStep(w, 'again', runs)(host);
        if (out.status === 'waiting') mum.addHostPending('again', step);
        return out;
      };
      mum.addHostPending('again', step);
      await allAsked(runs, ['again']);
      await realSleep(windowMs(5) + 100);
      expect(runs).toEqual({ again: 1 });
      await w.clock.advance(TICK_MS);
      await allAsked(runs, ['again'], 2);
      await realSleep(windowMs(5) + 100);
      expect(runs).toEqual({ again: 2 });
      await t.runtime.closeProfile();
      expect(w.errors).toEqual([]);
    }, 20_000);

    it('a new id is asked at once, whatever marks the other steps hold', async () => {
      const { w, t, mum, runs, before } = await quietPair(5);
      mum.addHostPending('new', silentStep(w, 'new', runs));
      await allAsked(runs, ['new']);
      await realSleep(windowMs(5));
      expect(runs).toEqual({ ...before, new: 1 });
      await t.runtime.closeProfile();
      expect(w.errors).toEqual([]);
    }, 20_000);

    // A step whose body catches the failure and writes something of its own: the result differs from "waiting" at every end, and the signer has said nothing.
    it.each([1, 2])('%i silent steps that change local data, so their result differs at every end, stay bounded', async (count) => {
      const { w, t, mum } = await slowPhone(5);
      const runs: Runs = {};
      const notes: string[] = [];
      const names = Array.from({ length: count }, (_, i) => `noting-${i}`);
      const offs = names.map((name) => addRecurring(mum, name, async (host) => {
        runs[name] = (runs[name] ?? 0) + 1;
        if (runs[name]! >= CAP) return { status: 'waiting', cause: 'working' };
        try {
          await ask(w, host, name);
        } catch (e) {
          if (!noAnswer(e)) throw e;
          notes.push(name);
        }
        return { status: 'done' };
      }));
      mum.addHostPending('silent', silentStep(w, 'silent', runs));
      const all = [...names, 'silent'];
      await allAsked(runs, all);
      await realSleep(windowMs(5) + 100);
      expect(all.map((n) => runs[n])).toEqual(all.map(() => 1));
      await w.clock.advance(TICK_MS);
      await allAsked(runs, all, 2);
      await realSleep(windowMs(5) + 100);
      expect(all.map((n) => runs[n])).toEqual(all.map(() => 2));
      expect(notes).toHaveLength(2 * count);
      offs.forEach((off) => off());
      await t.runtime.closeProfile();
      expect(w.errors).toEqual([]);
    }, 20_000);

    it('a recurring step the signer answers goes again at once while it has work: an answer is not silence', async () => {
      const { w, t, phone, mum } = await slowPhone(5);
      phone.state.grant = true;
      const runs: Runs = {};
      let left = 3;
      const off = mum.addHostPending('answered', async (host) => {
        runs.answered = (runs.answered ?? 0) + 1;
        await ask(w, host, 'answered');
        left--;
        return { status: 'done' };
      }, { recurring: { when: () => left > 0 } } as Parameters<ProfileSession['addHostPending']>[2]);
      // Each result is taken by the round its end asks for; a later round that is not an outside event finds the next piece of work without waiting for a tick.
      for (const least of [1, 2, 3]) {
        await vi.waitFor(() => expect(left).toBe(3 - least), { timeout: 8000, interval: 5 });
        await realSleep(windowMs(5));
        await mum.settled();
        expect(runs.answered).toBe(least);
        if (least < 3) mum.recheckPending('answered');
      }
      await realSleep(windowMs(5));
      expect(runs).toEqual({ answered: 3 });
      off();
      await t.runtime.closeProfile();
      expect(w.errors).toEqual([]);
    }, 20_000);

    describe('over NIP-46 (a hand-written stand-in, not the real client)', () => {
      function remoteSigner(w: World, mode: 'fails-fast' | 'answers-after-45s' | 'timeout-5min') {
        const asks: { at: number; step: string }[] = [];
        const remote = {
          pubkey: w.people.mum.pubkey,
          signEvent: (tmpl: EventTemplate) => {
            asks.push({ at: w.clock.nowSeconds() - START_MS / 1000, step: (JSON.parse(tmpl.content) as { s: string }).s });
            if (mode === 'fails-fast') return realSleep(5).then(() => { throw Object.assign(new Error('relay down'), { name: 'SignerUnavailable' }); });
            if (mode === 'answers-after-45s') return new Promise((resolve) => { w.clock.schedule(45_000, () => resolve(signDeterministic({ ...tmpl }, w.people.mum.key.secretKey))); });
            return new Promise((_resolve, reject) => { w.clock.schedule(300_000, () => reject(Object.assign(new Error('nip46 timeout'), { name: 'TimeoutError' }))); });
          },
          nip44: { encrypt: async () => 'x', decrypt: async () => 'x' },
        } as unknown as SessionSigner;
        return { remote, asks };
      }
      async function remotePair(mode: Parameters<typeof remoteSigner>[1]) {
        const w = await world({ mumBatchedRecently: true });
        const { remote, asks } = remoteSigner(w, mode);
        const t = w.tab({ reconnect: async () => remote });
        const mum = await open(t.runtime, w.rows.mum);
        await mum.ready();
        await mum.settled();
        const runs: Runs = {};
        mum.addHostPending('a', silentStep(w, 'a', runs));
        mum.addHostPending('b', silentStep(w, 'b', runs));
        return { w, t, mum, runs, asks };
      }
      const walk = async (w: World, minutes: number): Promise<void> => {
        for (let i = 0; i < minutes * 4; i++) {
          await w.clock.advance(TICK_MS / 2);
          await realSleep(3);
        }
      };

      it('a signer that fails in 5 ms is bounded in the same way', async () => {
        const { w, t, runs } = await remotePair('fails-fast');
        await allAsked(runs, ['a', 'b']);
        await realSleep(windowMs(5) + 100);
        expect(runs).toEqual({ a: 1, b: 1 });
        await w.clock.advance(TICK_MS);
        await allAsked(runs, ['a', 'b'], 2);
        await realSleep(windowMs(5) + 100);
        expect(runs).toEqual({ a: 2, b: 2 });
        await t.runtime.closeProfile();
        expect(w.errors).toEqual([]);
      }, 20_000);

      it('a slow answer lets the next step go when it comes', async () => {
        const { w, t, asks } = await remotePair('answers-after-45s');
        await vi.waitFor(() => expect(asks).toHaveLength(1));
        await walk(w, 2);
        expect(asks).toEqual([{ at: 0, step: 'a' }, { at: 45, step: 'b' }]);
        await t.runtime.closeProfile();
        expect(w.errors).toEqual([]);
      }, 20_000);

      it('a 5-minute timeout gives the next step its turn, then the first again', async () => {
        const { w, t, asks } = await remotePair('timeout-5min');
        await vi.waitFor(() => expect(asks).toHaveLength(1));
        await walk(w, 11);
        expect(asks).toEqual([{ at: 0, step: 'a' }, { at: 300, step: 'b' }, { at: 600, step: 'a' }]);
        await t.runtime.closeProfile();
        expect(w.errors).toEqual([]);
      }, 30_000);
    });
  });

  it('a due batch with no grant opens nothing and offers the button; a tap opens one screen; Back reopens nothing; Deny is a refusal', async () => {
    const { w, t, phone } = await due();
    const mum = await open(t.runtime, w.rows.mum);
    await mum.ready();
    await mum.settled();
    // Fathom is on screen, the batch is due, and My Signet gave no silent answer: nothing opens, the work waits, the button is offered.
    expect(t.env.visible()).toBe(true);
    expect(phone.screens).toEqual([]);
    expect(mum.state()).toMatchObject({ signer: 'connected', signerNeedsTap: true });
    expect(mum.state().scheduler.waiting).toMatchObject([{ what: 'batch', reason: 'signer-asleep' }]);
    for (let i = 0; i < 12; i++) await nextTick(w, mum);
    expect(phone.screens).toEqual([]);
    const before = batches(w, mum);

    // The tap: one screen, for that work.
    mum.retry();
    await until(() => phone.screens.length === 1, 'the screen');
    expect(phone.screens[0]!.args).toMatchObject({ method: 'sign_event', asked: true });
    expect(mum.state().signerNeedsTap).toBe(false);

    // Back: nothing reopens, past the 5-minute window too, and the button is offered again.
    phone.screens[0]!.back();
    await until(() => mum.state().signerNeedsTap, 'the button again');
    await mum.settled();
    for (let i = 0; i < 12; i++) await nextTick(w, mum);
    expect(phone.screens).toHaveLength(1);
    expect(mum.state().signerNeedsTap).toBe(true);

    // Another tap, inside the window of the attempt before it: a second screen. Deny: a refusal, not retried, and no button.
    mum.retry();
    await until(() => phone.screens.length === 2, 'the second screen');
    phone.screens[1]!.deny();
    await until(() => mum.state().scheduler.waiting.some((x) => x.reason === 'signer-refused'), 'the refusal');
    for (let i = 0; i < 12; i++) await nextTick(w, mum);
    expect(phone.screens).toHaveLength(2);
    expect(mum.state().signerNeedsTap).toBe(false);

    // Asking again after the refusal, and answering: the batch is saved.
    mum.retry();
    await until(() => phone.screens.length === 3, 'the third screen');
    phone.screens[2]!.answer();
    await until(() => batches(w, mum) > before, 'the batch saved');
    expect(mum.state().signerNeedsTap).toBe(false);
    await t.runtime.closeProfile();
    expect(w.errors).toEqual([]);
  });

  it('a timer checking again is not a tap: the named work runs again, the mark stays off, nothing opens, the button stays and a refusal stays refused', async () => {
    const { w, t, phone } = await due();
    const mum = await open(t.runtime, w.rows.mum);
    await mum.ready();
    await mum.settled();
    expect(mum.state().signerNeedsTap).toBe(true);
    // As the join's refusal "the invitation isn't there yet": blocked until someone asks. A new wrap at this point would ask the signer, as this does.
    let runs = 0;
    const off = mum.addHostPending('first-run', async (host) => {
      runs++;
      await host.signer.nip44.decrypt(w.people.dad.pubkey, 'a wrap from anyone').catch(() => undefined);
      return { status: 'refused', detail: 'invite-not-found' };
    });
    t.env.emit('focus');
    await until(() => runs === 1, 'the first look');
    await mum.settled();
    await until(() => mum.state().scheduler.waiting.some((x) => x.detail === 'invite-not-found'), 'the refusal shown');
    t.env.emit('focus');
    await mum.settled();
    expect(runs).toBe(1);

    for (let i = 2; i < 5; i++) {
      mum.recheckPending('first-run');
      await until(() => runs === i, 'the check again');
      expect(mum.signer()!.screenAllowed!()).toBe(false);
      await mum.settled();
      await until(() => mum.state().scheduler.waiting.some((x) => x.detail === 'invite-not-found'), 'the refusal shown again');
    }
    expect(phone.screens).toEqual([]);
    expect(mum.state().signerNeedsTap).toBe(true);

    // Only the press sets the mark, and the press is what opens My Signet.
    mum.retry();
    expect(mum.signer()!.screenAllowed!()).toBe(true);
    await until(() => phone.screens.length === 1, 'the screen for the press');
    phone.screens[0]!.back();
    await until(() => mum.state().signerNeedsTap, 'the button again');
    off();

    // A refused batch isn't asked again by a timer.
    mum.retry();
    await until(() => phone.screens.length === 2, 'the next screen');
    phone.screens[1]!.deny();
    await until(() => mum.state().scheduler.waiting.some((x) => x.what === 'batch' && x.reason === 'signer-refused'), 'the refusal');
    await mum.settled();
    const asked = phone.asked();
    mum.recheckPending('first-run');
    await mum.settled();
    expect(phone.asked()).toBe(asked);
    await t.runtime.closeProfile();
    expect(w.errors).toEqual([]);
  });

  it('a connected link whose signer signs as another key has nothing accepted as this person', async () => {
    const w = await world();
    await w.inner.mum.delete(SESSION_KEY_NAME);
    await keyNames.writeNip55Link(w.inner.mum, w.people.mum.pubkey);
    const phone = mySignet(w.people.dad.key.secretKey);
    phone.state.grant = true;
    const signers = createNip55Signers(phone.bridge, { monotonic: () => w.clock.nowSeconds() * 1000, wall: () => w.clock.nowSeconds() * 1000 });
    const t = w.tab({ connectNip55: ({ person }) => signers.connect({ person }) });
    const mum = await open(t.runtime, w.rows.mum);
    await mum.ready();
    const before = batches(w, mum);
    await until(() => mum.state().scheduler.waiting.some((x) => x.what === 'batch' && x.reason === 'signer-refused'), 'the refusal');
    await mum.settled();
    expect(batches(w, mum)).toBe(before);
    expect(mum.state().signerNeedsTap).toBe(false);
    expect(await readSignerConnection(w.inner.mum)).toEqual({ kind: 'nip55', person: w.people.mum.pubkey });
    await t.runtime.closeProfile();
  });

  it('a tap while a silent attempt is still out still opens one screen, and only one', async () => {
    const { w, t, phone } = await due();
    phone.state.hold = true;
    const mum = await open(t.runtime, w.rows.mum);
    await mum.ready();
    await vi.waitFor(() => expect(phone.held).toHaveLength(1));
    mum.retry();
    phone.state.hold = false;
    phone.held.splice(0).forEach((go) => go());
    await vi.waitFor(() => expect(phone.screens).toHaveLength(1));
    await w.clock.advance(TICK_MS);
    expect(phone.screens).toHaveLength(1);
    phone.screens[0]!.back();
    await until(() => mum.state().signerNeedsTap, 'the button');
    await t.runtime.closeProfile();
  });

  it('with the grant nothing is shown and no button appears', async () => {
    const { w, t, phone } = await due();
    phone.state.grant = true;
    const mum = await open(t.runtime, w.rows.mum);
    await mum.ready();
    await mum.settled();
    expect(phone.screens).toEqual([]);
    expect(mum.state().signerNeedsTap).toBe(false);
    expect(batches(w, mum)).toBeGreaterThanOrEqual(1);
    await t.runtime.closeProfile();
  });

  it('a person\'s own confirmation may open the screen with no other tap', async () => {
    const { w, t, phone } = await due();
    const mum = await open(t.runtime, w.rows.mum);
    await mum.ready();
    await mum.settled();
    mum.allowSignerScreen();
    const signed = mum.withHost((host) => host.signer.signEvent({ kind: 4464, created_at: w.clock.nowSeconds(), tags: [], content: '{}' }));
    await until(() => phone.screens.length === 1, 'the screen');
    expect(phone.screens[0]!.args.asked).toBe(true);
    phone.screens[0]!.answer();
    await signed;
    await t.runtime.closeProfile();
  });

  it('NIP-46 goes on as before: a signer with no such marks is asked as ever, and no button appears', async () => {
    const w = await world();
    w.signer.asleep();
    const t = w.tab();
    const mum = await open(t.runtime, w.rows.mum);
    await until(() => w.signer.count('sign_event', 4461) === 1, 'the first request');
    await until(() => !mum.state().scheduler.busy, 'the round moves on');
    mum.retry();
    await w.clock.advance(TICK_MS);
    expect(w.signer.count('sign_event', 4461)).toBe(1);
    expect(mum.state().signerNeedsTap).toBe(false);
    w.signer.wake();
    await t.runtime.closeProfile();
  });

  describe('a press reaches the identity inbox (01 §2, 03 §3, 05 §6; mode 2 over a fake relay, the real live lane and inbox, the real adapter over a fake plugin)', () => {
    const cleanup: (() => Promise<unknown>)[] = [];
    afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close().catch(() => {}); });
    /** A pass runs real Core work and real lazy imports, so it is waited for by the wall clock, never by moving the fake one. */
    async function settles(check: () => boolean, what: string, ms = 20_000): Promise<void> {
      const end = Date.now() + ms;
      while (!check()) { if (Date.now() > end) throw new Error(`never became true: ${what}`); await setImmediate(); }
    }
    /** Lets whatever a trigger started run to its end: real time passes, the fake clock does not. */
    const quiet = (): Promise<void> => realSleep(300);
    /** A gift wrap to this identity from a throwaway key, as the Pixel's join reply is. What it holds does not matter here: only whether it is asked about. */
    const wrapTo = (person: string): string => JSON.stringify(finalizeEvent({ kind: 1059, created_at: OUTBOX_NOW - 900, tags: [['p', person]], content: 'a join reply' }, fromHex('5a'.repeat(32), 32)));
    /** Mum, the managing guardian, connected to My Signet with no grant, in mode 2 with one relay. The relay holds one gift wrap to her identity unless `empty`. No
     * batch is due, so the only thing that asks her signer is the identity inbox. */
    async function rig(options: { empty?: boolean } = {}) {
      const h = await runtimeOutboxFixture(cleanup, 2, { automatic: true, batchedRecently: true });
      const person = h.s.fx.people.mum.pubkey;
      await keyNames.writeNip55Link(h.keys.mum, person);
      const phone = mySignet(h.s.fx.people.mum.key.secretKey);
      const signers = createNip55Signers(phone.bridge, { monotonic: () => h.clock.nowMs(), wall: () => h.clock.nowMs() });
      const relay = fakeRelay([], () => h.clock.nowMs());
      const wraps = options.empty ? [] : [wrapTo(person)];
      let identityReads = 0, slowMs = 0;
      const receiveIdentity = (query: { filter: { ids?: string[]; since?: number; until?: number; limit: number } }, callbacks: { batch(sequence: number, wires: readonly string[]): Promise<unknown> }) => {
        identityReads++;
        const result = (async () => {
          // A slow relay: the read answers only once this much fake time has passed.
          if (slowMs > 0) await new Promise<void>((resolve) => { h.clock.schedule(slowMs, resolve); });
          const { ids, since, until: upTo, limit } = query.filter;
          const served = wraps.filter((wire) => {
            const event = JSON.parse(wire) as { id: string; created_at: number };
            return (!ids || ids.includes(event.id)) && (since === undefined || event.created_at >= since) && (upTo === undefined || event.created_at <= upTo);
          }).slice(0, limit);
          if (served.length) await callbacks.batch(1, served);
          return { stop: { kind: 'eose', hints: { finish: true, more: false, auth: false } }, receivedEvents: served.length, receivedBytes: 0, deliveredEvents: served.length, relayComplete: 'unverified' };
        })();
        return { result, settled: result.then(() => {}), cancel() {} };
      };
      h.setLoad(async () => ({ ...h.transport(), ...relay.transport, receiveIdentity }) as never);
      const t = h.tab();
      t.ports.connectNip55 = ({ person: who }) => signers.connect({ person: who });
      const mum = await t.open();
      const decrypts = (): Nip55Request[] => phone.calls.filter((call) => call.method === 'nip44_decrypt');
      return { h, t, mum, phone, decrypts, reads: () => identityReads, slow: (ms: number) => { slowMs = ms; } };
    }
    type Rig = Awaited<ReturnType<typeof rig>>;
    /** The open's own pass asks once, silently; My Signet gives no silent answer, so the wrap backs off and the button is offered (01 §2). */
    async function firstSilentAsk(x: Rig): Promise<void> {
      await settles(() => x.decrypts().length === 1, 'the open\'s silent ask');
      await settles(() => x.mum.state().signerNeedsTap, 'the button');
      await quiet();
      expect(x.decrypts()).toHaveLength(1);
      expect(x.decrypts()[0]!.asked).toBeUndefined();
      expect(x.phone.screens).toEqual([]);
    }
    /** Sync now, and the 30-second ticks: none of these is a press. Kept under the wrap's own 5-minute back-off, so nothing is due by time alone. */
    async function noPress(x: Rig): Promise<void> {
      for (let i = 0; i < 3; i++) { x.mum.requestOutbox(); await quiet(); }
      for (let i = 0; i < 6; i++) { await x.h.clock.advance(TICK_MS); await quiet(); }
      expect(x.h.clock.nowSeconds() - OUTBOX_NOW).toBeLessThan(INBOX_BACKOFF_SEC[0]);
    }

    it('a press reaches an identity-inbox opening that had no silent answer: its decrypt goes out with the tap, and the pass after the hide and return opens it silently', async () => {
      const x = await rig();
      await firstSilentAsk(x);
      // The press, a second later (a try and a press in the same second are not told apart: the pairing rule's strict "before").
      await x.h.clock.advance(1000);
      x.mum.retry();
      await settles(() => x.phone.screens.length === 1, 'the screen for the press');
      expect(x.phone.screens[0]!.args).toMatchObject({ method: 'nip44_decrypt', asked: true });
      expect(x.decrypts()).toHaveLength(2);

      // My Signet's screen hides Fathom, which retires the pass that asked. The person chooses "Allow always" and comes back; the clock has not moved.
      x.t.env.set({ visible: false });
      await quiet();
      x.phone.state.grant = true;
      x.phone.screens[0]!.back();
      await quiet();
      x.t.env.set({ visible: true });
      // The pass on return asks silently, inside the wrap's back-off, and My Signet answers it: the press's release lasted until this try.
      await settles(() => x.decrypts().length === 3, 'the silent ask on return');
      expect(x.decrypts()[2]!.asked).toBeUndefined();
      await settles(() => !x.mum.state().signerNeedsTap, 'the button gone');
      expect(x.phone.screens).toHaveLength(1);
      // Opened (here, to nothing usable, so settled): never asked about again.
      const asked = x.phone.asked();
      await noPress(x);
      expect(x.phone.asked()).toBe(asked);
      expect(x.h.errors).toEqual([]);
    });

    it('a relay read slower than the tap does not spend the press: the freed wrap already held is asked with the screen before any read', async () => {
      const x = await rig();
      await firstSilentAsk(x);
      await x.h.clock.advance(1000);
      // Every identity read now takes 40 seconds, past the tap's 30.
      x.slow(40_000);
      x.mum.retry();
      for (let i = 0; i < 41 && x.phone.screens.length === 0 && x.decrypts().length === 1; i++) { await quiet(); await x.h.clock.advance(1000); }
      await quiet();
      expect(x.phone.screens).toHaveLength(1);
      expect(x.phone.screens[0]!.args).toMatchObject({ method: 'nip44_decrypt', asked: true });
      expect(x.decrypts()).toHaveLength(2);
      x.phone.screens[0]!.back();
      await settles(() => x.mum.state().signerNeedsTap, 'the button again');
      expect(x.h.errors).toEqual([]);
    });

    it('a press with nothing waiting asks nothing', async () => {
      const x = await rig({ empty: true });
      await settles(() => x.reads() > 0, 'the open\'s inbox pass');
      await quiet();
      const reads = x.reads(), asked = x.phone.calls.length;
      expect(x.decrypts()).toEqual([]);
      await x.h.clock.advance(1000);
      x.mum.retry();
      // The press starts a pass at once: the inbox reads the relay again, and finds nothing to ask about.
      await settles(() => x.reads() > reads, 'the pressed pass');
      await quiet();
      expect(x.phone.calls.slice(asked)).toEqual([]);
      expect(x.phone.screens).toEqual([]);
      expect(x.h.errors).toEqual([]);
    });

    it('two presses release a waiting wrap at most once each: one ask per press, however many passes run', async () => {
      const x = await rig();
      await firstSilentAsk(x);
      await x.h.clock.advance(1000);
      // Two presses at once: one screen, for the one wrap.
      x.mum.retry();
      x.mum.retry();
      await settles(() => x.phone.screens.length === 1, 'the screen');
      await quiet();
      expect(x.decrypts()).toHaveLength(2);
      // Back, with Fathom on screen: that try is counted. Nothing asks again without a press.
      x.phone.screens[0]!.back();
      await settles(() => x.mum.state().signerNeedsTap, 'the button again');
      await noPress(x);
      expect(x.decrypts()).toHaveLength(2);
      expect(x.phone.screens).toHaveLength(1);
      // A later press: once more.
      await x.h.clock.advance(1000);
      x.mum.retry();
      await settles(() => x.phone.screens.length === 2, 'the second screen');
      expect(x.phone.screens[1]!.args).toMatchObject({ method: 'nip44_decrypt', asked: true });
      x.phone.screens[1]!.back();
      await settles(() => x.mum.state().signerNeedsTap, 'the button once more');
      await quiet();
      expect(x.decrypts()).toHaveLength(3);
      expect(x.h.errors).toEqual([]);
    });

    it('with no press, a wrap that had no silent answer is not asked about again: Sync now and the ticks ask nothing', async () => {
      const x = await rig();
      await firstSilentAsk(x);
      await noPress(x);
      expect(x.decrypts()).toHaveLength(1);
      expect(x.phone.screens).toEqual([]);
      expect(x.mum.state().signerNeedsTap).toBe(true);
      expect(x.h.errors).toEqual([]);
    });
  });

  // Plan-1 (03 §3, decided 5 November 2026: a step that ended with no answer isn't asked again until something outside the signing work happens).
  // The batch task's request drained the whole shared sign queue first, so a batch that was signed and standing aside for a device set-up (`held`, and so unmarked)
  // asked the signer, with no answer, for another step's due item at every `change` or `lane` round once that item's 5-minute window had ended. While the page is
  // hidden no tick comes, so nothing else would have asked. A signed batch is now saved, or held, without a drain.
  describe('a held batch run asks the signer for nothing else (Plan-1; the real runtime, scheduler, lane and NIP-55 adapter over a fake plugin)', () => {
    type Host = Parameters<Parameters<ProfileSession['addHostPending']>[1]>[0];
    type Outcome = Awaited<ReturnType<Parameters<ProfileSession['addHostPending']>[1]>>;
    /** Mum's batch is signed and its save is held (a device set-up's code is out), My Signet then answers nothing silently, and a step of its own has a second queued request asked once with no answer; the page is then hidden, so no tick comes. */
    async function rig() {
      const w = await world();
      await w.inner.mum.delete(SESSION_KEY_NAME);
      await keyNames.writeNip55Link(w.inner.mum, w.people.mum.pubkey);
      const phone = mySignet(w.people.mum.key.secretKey);
      phone.state.grant = true;
      phone.state.hold = true;
      const signers = createNip55Signers(phone.bridge, { monotonic: () => w.clock.nowSeconds() * 1000, wall: () => w.clock.nowSeconds() * 1000 });
      const t = w.tab({ connectNip55: ({ person }) => signers.connect({ person }) });
      const mum = await open(t.runtime, w.rows.mum);
      await mum.ready();
      const signs = (): number => phone.calls.filter((c) => c.method === 'sign_event').length;
      // The first batch request is out at the plugin. The hold is in place before its answer comes, as `answered` does for the hold block below.
      await vi.waitFor(() => expect(phone.held).toHaveLength(1));
      const release = await mum.holdSessionFact();
      phone.held.splice(0).forEach((go) => go());
      await vi.waitFor(() => expect(mum.state().scheduler.waiting.filter((x) => x.what === 'batch')).toEqual([]));
      await quiet(mum);
      phone.state.hold = false;
      const chain = (): number => batches(w, mum);
      const chain0 = chain();
      expect(signs(), 'the batch asked once and was answered').toBe(1);
      // From here My Signet answers nothing silently: each ask ends at once with SignerDeferred (no screen, as the page is hidden and no press comes).
      phone.state.grant = false;
      t.env.set({ visible: false });
      const sam = w.s.fx.devices.tabletSam.pubkey;
      const outcomes: string[] = [];
      mum.addHostPending('close-sams-device', async (host: Host): Promise<Outcome> => {
        const r = await mum.fathom().closeChildDevice(host.signer, sam);
        outcomes.push(r.ok ? 'ok' : r.reason);
        return !r.ok && r.reason === 'waiting-for-signer' ? { status: 'waiting', cause: 'signer' } : { status: 'done' };
      });
      await vi.waitFor(() => expect(outcomes).toEqual(['waiting-for-signer']));
      await quiet(mum);
      const asked = signs() - 1;
      return { w, t, phone, mum, signs, chain, chain0, release, asked, outcomes };
    }
    /** Real time for the plugin round trips of a quiet scheduler to end, then the scheduler's own settling. */
    async function quiet(mum: ProfileSession): Promise<void> {
      await realSleep(30);
      await mum.settled();
      await realSleep(30);
      await mum.settled();
    }
    type Rig = Awaited<ReturnType<typeof rig>>;
    /** Rounds that are not outside events: `change` rounds, started by a recheck of an id nothing is registered under. */
    async function changeRounds(x: Rig, n: number): Promise<void> {
      for (let i = 0; i < n; i++) { x.mum.recheckPending('unrelated'); await quiet(x.mum); }
    }

    it('with the batch signed and held and the page hidden, no number of change rounds past the other request\'s window asks the signer for it', async () => {
      const x = await rig();
      expect(x.asked, 'the second request was asked once at its own step').toBeGreaterThanOrEqual(1);
      const before = x.signs();
      for (let window = 1; window <= 3; window++) {
        await x.w.clock.advance(301_000); // its 5-minute window ends; the page is hidden, so no tick runs
        await changeRounds(x, 4);
      }
      expect(x.t.env.visible()).toBe(false);
      expect(x.signs() - before, 'the held batch run asked for another request').toBe(0);
      expect(x.phone.screens).toEqual([]);
      expect(x.chain(), 'nothing is saved during the hold').toBe(x.chain0);
      x.release();
      await vi.waitFor(() => expect(x.chain()).toBe(x.chain0 + 1));
      expect(x.signs() - before, 'the hold ending saves the signed batch: nothing is asked').toBe(0);
      await x.t.runtime.closeProfile();
      expect(x.w.errors).toEqual([]);
    }, 30_000);

    // Test 2 (the round the hold's end asks for saves the signed batch with no outside event) is pinned by 'held for the ceremony, a batch the signer answers late waits too' and 'held, the 200-facts case' in the hold block above; the first test here also ends the hold and asserts the save and no ask.

    it('pin (test 4): the other request is asked by its own step, under its own mark: not by change rounds, and again at an outside event', async () => {
      const x = await rig();
      const before = x.signs();
      await changeRounds(x, 3);
      expect(x.signs() - before, 'its own mark holds through change rounds').toBe(0);
      await x.w.clock.advance(301_000);
      x.t.env.emit('focus'); // outside the signing work: every mark is cleared and the step goes again
      await vi.waitFor(() => expect(x.outcomes.length).toBe(2));
      await quiet(x.mum);
      expect(x.signs() - before, 'each queued request of the step is asked once, by the step').toBe(x.asked);
      await changeRounds(x, 3);
      expect(x.signs() - before).toBe(x.asked);
      await x.t.runtime.closeProfile();
      expect(x.w.errors).toEqual([]);
    }, 30_000);
  });
});

describe('a changed identity in My Signet (spec 01 §2; the real adapter over a fake plugin, no phone)', () => {
  /** What My Signet's provider says to a silent `get_public_key`, naming the person or not. */
  async function reopened(whoIs: (args: Nip55Request) => Promise<Nip55Answer>, status: Nip55Bridge['status'] = async () => ({ state: 'ok' })) {
    const w = await world();
    await w.inner.mum.delete(SESSION_KEY_NAME);
    await keyNames.writeNip55Link(w.inner.mum, w.people.mum.pubkey);
    const requests: Nip55Request[] = [];
    const bridge: Nip55Bridge = {
      status, reset: async () => undefined, cancel: async () => undefined,
      request: async (args) => {
        requests.push(args);
        if (args.method === 'get_public_key') return whoIs(args);
        throw Object.assign(new Error('no answer'), { code: 'SignerDeferred' });
      },
    };
    const seen: string[] = [];
    const signers = createNip55Signers(bridge, { monotonic: () => w.clock.nowSeconds() * 1000, wall: () => w.clock.nowSeconds() * 1000 });
    const t = w.tab({ connectNip55: ({ person }) => signers.connect({ person }), rememberDisconnect: async (npub) => { seen.push(npub); } });
    const device = await w.inner.mum.get(DEVICE_KEY_NAME);
    return { w, t, requests, seen, device };
  }
  const code = (c: string): Error => Object.assign(new Error(c), { code: c });

  it.each([
    ['a guardian viewing a dependant, or routes part-loaded: refused, then no answer', async (args: Nip55Request) => { throw code(args.currentUser === undefined ? 'SignerDeferred' : 'SignerRejected'); }, null],
    ['a deny followed by a provider failure', async (args: Nip55Request) => { throw code(args.currentUser === undefined ? 'SignerUnavailable' : 'SignerRejected'); }, null],
    ['"Always deny": refused twice', async () => { throw code('SignerRejected'); }, 'refused'],
    ['My Signet answering as another key', async (args: Nip55Request) => { if (args.currentUser !== undefined) throw code('SignerRejected'); return { result: nip19.npubEncode('dd'.repeat(32)), via: 'provider' as const }; }, 'other-key'],
  ] as const)('%s: the link stays, the state is out of reach, and it stays so on later opens', async (_name, whoIs, trouble) => {
    const { w, t, requests, seen, device } = await reopened(whoIs);
    const link = await w.inner.mum.get(SIGNER_KEY_NAME);
    for (let round = 0; round < 2; round++) {
      const mum = await open(t.runtime, w.rows.mum);
      await mum.ready();
      expect(mum.state()).toMatchObject({ signer: 'unreachable', signerCleared: null, signerLink: 'nip55', signerTrouble: trouble });
      expect(mum.signer()).toBeNull();
      expect(await w.inner.mum.get(SIGNER_KEY_NAME)).toEqual(link);
      expect(await readSignerConnection(w.inner.mum)).toEqual({ kind: 'nip55', person: w.people.mum.pubkey });
      // Nothing can pair over it by itself: pairing again stays "not needed" while the link is stored.
      const pair = vi.fn();
      expect(await mum.pairAgain({ pair, checkAllowAlways: async () => undefined })).toMatchObject({ ok: false, reason: 'not-needed' });
      expect(pair).not.toHaveBeenCalled();
      await t.runtime.closeProfile();
    }
    expect(seen).toEqual([]);
    expect(requests.every((r) => r.asked === undefined)).toBe(true);
    // Nothing but who-is-there was asked: nothing was signed.
    expect(requests.every((r) => r.method === 'get_public_key')).toBe(true);
    expect(await w.inner.mum.get(DEVICE_KEY_NAME)).toEqual(device);
    expect(w.errors).toEqual([]);
  });

  it('when My Signet answers for this person again the same link connects by itself, with no tap', async () => {
    let viewing = true;
    const { w, t, requests } = await reopened(async (args) => { if (viewing) throw code(args.currentUser === undefined ? 'SignerDeferred' : 'SignerRejected'); return { result: nip19.npubEncode(w.people.mum.pubkey), via: 'provider' }; });
    const mum = await open(t.runtime, w.rows.mum);
    await mum.ready();
    expect(mum.state().signer).toBe('unreachable');
    viewing = false;
    t.env.emit('focus');
    await until(() => mum.state().signer === 'connected', 'connected');
    expect(mum.state()).toMatchObject({ signerTrouble: null, signerCleared: null, signerLink: 'nip55' });
    expect(requests.every((r) => r.asked === undefined)).toBe(true);
    await t.runtime.closeProfile();
  });

  it('a fault at the bridge is not a signer gone: the person can\'t let go of the link over it', async () => {
    const { w, t } = await reopened(async () => { throw code('SignerDeferred'); }, async () => { throw new Error('the plugin failed'); });
    const link = await w.inner.mum.get(SIGNER_KEY_NAME);
    const mum = await open(t.runtime, w.rows.mum);
    await mum.ready();
    expect(mum.state()).toMatchObject({ signer: 'unreachable', signerTrouble: 'fault', signerCleared: null, signerLink: 'nip55' });
    expect(await mum.releaseNip55Link()).toEqual({ ok: false, reason: 'cant-tell' });
    expect(await w.inner.mum.get(SIGNER_KEY_NAME)).toEqual(link);
    await t.runtime.closeProfile();
  });

  it('from any of those the person can let go of the link, behind the confirmation', async () => {
    const { w, t } = await reopened(async (args) => { if (args.currentUser !== undefined) throw code('SignerRejected'); return { result: nip19.npubEncode('dd'.repeat(32)), via: 'provider' }; });
    const mum = await open(t.runtime, w.rows.mum);
    await mum.ready();
    expect(mum.state().signerTrouble).toBe('other-key');
    expect(await mum.releaseNip55Link()).toEqual({ ok: true });
    expect(mum.state()).toMatchObject({ signer: 'none', signerCleared: 'paired-again-needed', signerLink: null, signerTrouble: null });
    expect(await w.inner.mum.get(SIGNER_KEY_NAME)).toBeNull();
    await t.runtime.closeProfile();
  });

  it('no answer changes nothing: the link stays and the session is connected', async () => {
    const { w, t } = await reopened(async () => { throw code('SignerDeferred'); });
    const link = await w.inner.mum.get(SIGNER_KEY_NAME);
    const mum = await open(t.runtime, w.rows.mum);
    await mum.ready();
    expect(mum.state()).toMatchObject({ signer: 'connected', signerCleared: null, signerLink: 'nip55' });
    expect(await w.inner.mum.get(SIGNER_KEY_NAME)).toEqual(link);
    await t.runtime.closeProfile();
  });

});

describe('a NIP-55 connection (spec 01 §2, M5 task 5; a fake port, no plugin)', () => {
  /** Mum's profile holding a NIP-55 link and, as a NIP-55 profile does, no session key. */
  async function nip55World(person?: string) {
    const w = await world();
    await w.inner.mum.delete(SESSION_KEY_NAME);
    await keyNames.writeNip55Link(w.inner.mum, person ?? w.people.mum.pubkey);
    const connects: string[] = [];
    return { w, connects, port: (async ({ person: who }) => { connects.push(who); return w.signer; }) as NonNullable<RuntimePorts['connectNip55']> };
  }

  it('connects through its own port, not NIP-46, and makes and reads no session key', async () => {
    const { w, connects, port } = await nip55World();
    const t = w.tab({ connectNip55: port });
    const mum = await open(t.runtime, w.rows.mum);
    await mum.ready();
    expect(mum.state()).toMatchObject({ signer: 'connected', signerCleared: null, signerLink: 'nip55' });
    expect(connects).toEqual([w.people.mum.pubkey]);
    expect(t.reconnects).toEqual([]);
    expect(await w.inner.mum.get(SESSION_KEY_NAME)).toBeNull();
    // No session key, so nothing to name: a NIP-55 profile writes no `device.session` fact (02 §1).
    expect(await mum.signingSessionKey()).toBeNull();
    await mum.settled();
    expect(mum.snapshot()!.model.items.get(itemKey(w.people.mum.pubkey, deviceItemId(w.rows.mum.device), 'device.session'))?.result.state?.fields['session']).toBe(clientKeyFromSecret(fromHex(SESSION_SECRET_HEX, 32)).pubkey);
    await t.runtime.closeProfile();
    expect(await w.inner.mum.get(SESSION_KEY_NAME)).toBeNull();
    expect(w.errors).toEqual([]);
  });

  it('does not go through pair-again: connected or out of reach, the attempt is not needed and the link stays', async () => {
    const { w, port } = await nip55World();
    const link = await w.inner.mum.get(SIGNER_KEY_NAME);
    const pair = vi.fn();
    const ports = { pair, checkAllowAlways: async () => undefined };

    const t = w.tab({ connectNip55: port });
    const mum = await open(t.runtime, w.rows.mum);
    await mum.ready();
    expect(await mum.pairAgain(ports)).toEqual({ ok: false, reason: 'not-needed' });
    await t.runtime.closeProfile();

    const away = w.tab({ connectNip55: async () => { throw Object.assign(new Error('gone'), { name: 'SignerUnavailable' }); } });
    const again = await open(away.runtime, w.rows.mum);
    await again.ready();
    expect(again.state()).toMatchObject({ signer: 'unreachable', signerCleared: null });
    expect(await again.pairAgain(ports)).toEqual({ ok: false, reason: 'not-needed' });
    expect(await again.pairAgain(ports, undefined, { replace: true })).toEqual({ ok: false, reason: 'not-needed' });
    await away.runtime.closeProfile();

    expect(pair).not.toHaveBeenCalled();
    expect(await w.inner.mum.get(SIGNER_KEY_NAME)).toEqual(link);
    expect(await w.inner.mum.get(SESSION_KEY_NAME)).toBeNull();
  });

  it('a signer that is gone or untrusted is out of reach, never signed out, and is tried again', async () => {
    const { w } = await nip55World();
    let answer: () => Promise<SessionSigner> = async () => { throw Object.assign(new Error('gone'), { name: 'SignerUnavailable' }); };
    const t = w.tab({ connectNip55: () => answer() });
    const mum = await open(t.runtime, w.rows.mum);
    await mum.ready();
    expect(mum.state()).toMatchObject({ signer: 'unreachable', signerCleared: null });
    expect(await readSignerConnection(w.inner.mum)).toEqual({ kind: 'nip55', person: w.people.mum.pubkey });
    answer = async () => w.signer;
    t.env.emit('focus');
    await until(() => mum.state().signer === 'connected', 'connected on a later try');
    await t.runtime.closeProfile();
  });

  describe('moving away from a signer that has gone (the person\'s deliberate action)', () => {
    const gone = async () => { throw Object.assign(new Error('gone'), { name: 'SignerUnavailable' }); };

    it('clears only the link, from "can\'t reach the signer"; the profile, its key and its data stay, and pairing is open', async () => {
      const { w } = await nip55World();
      const device = await w.inner.mum.get(DEVICE_KEY_NAME), seen: string[] = [];
      const t = w.tab({ connectNip55: gone, rememberDisconnect: async (npub) => { seen.push(npub); } });
      const mum = await open(t.runtime, w.rows.mum);
      await mum.ready();
      expect(mum.state()).toMatchObject({ signer: 'unreachable', signerCleared: null, signerLink: 'nip55', signerTrouble: null });
      expect(await mum.releaseNip55Link()).toEqual({ ok: true });
      expect(mum.state()).toMatchObject({ signer: 'none', signerCleared: 'paired-again-needed', signerLink: null });
      expect(await w.inner.mum.get(SIGNER_KEY_NAME)).toBeNull();
      expect(seen).toEqual([]);
      expect(await w.inner.mum.get(DEVICE_KEY_NAME)).toEqual(device);
      expect(await w.db.profile(w.rows.mum.id)).toMatchObject({ id: w.rows.mum.id, person: w.people.mum.pubkey });
      expect(mum.snapshot()!.records.length).toBeGreaterThan(0);
      const pair = vi.fn(async () => { throw Object.assign(new Error('stop'), { name: 'AbortError' }); });
      expect(await mum.pairAgain({ pair, checkAllowAlways: async () => undefined })).toMatchObject({ ok: false, reason: 'pairing-failed' });
      expect(pair).toHaveBeenCalledOnce();
      await t.runtime.closeProfile();
    });

    it('takes the link and not one other thing: every other slot, the row and the data are as they were', async () => {
      const { w } = await nip55World();
      // A stale value beside the link: it isn't the link, so it isn't this action's to take.
      await w.inner.mum.put(SESSION_KEY_NAME, new Uint8Array(32).fill(1));
      const t = w.tab({ connectNip55: gone });
      const mum = await open(t.runtime, w.rows.mum);
      await mum.ready();
      await mum.settled();
      // Every slot key-names.ts names.
      const NAMES = Object.entries(keyNames).filter(([name, value]) => name.endsWith('_NAME') && typeof value === 'string').map(([, value]) => value as string);
      expect(NAMES).toEqual(expect.arrayContaining([SIGNER_KEY_NAME, SESSION_KEY_NAME, DEVICE_KEY_NAME]));
      const slots = async (): Promise<Record<string, unknown>> => Object.fromEntries((await Promise.all(NAMES.map(async (k) => [k, await w.inner.mum.get(k)] as const))).filter(([, value]) => value !== null));
      const before = await slots(), row = await w.db.profile(w.rows.mum.id), records = mum.snapshot()!.records.length, rows = (await w.db.profiles()).length;
      expect(before[SIGNER_KEY_NAME]).toBeDefined();
      expect(await mum.releaseNip55Link()).toEqual({ ok: true });
      const { [SIGNER_KEY_NAME]: _link, ...others } = before;
      expect(await slots()).toEqual(others);
      expect(await w.db.profile(w.rows.mum.id)).toEqual(row);
      expect((await w.db.profiles()).length).toBe(rows);
      expect(mum.snapshot()!.records.length).toBe(records);
      await t.runtime.closeProfile();
    });

    it('after it, the profile opens again with its data, and is asked to connect', async () => {
      const { w } = await nip55World();
      const t = w.tab({ connectNip55: gone });
      const mum = await open(t.runtime, w.rows.mum);
      await mum.ready();
      const device = await w.inner.mum.get(DEVICE_KEY_NAME), records = mum.snapshot()!.records.length;
      expect(await mum.releaseNip55Link()).toEqual({ ok: true });
      await t.runtime.closeProfile();
      const again = await open(t.runtime, w.rows.mum);
      await again.ready();
      expect(again.state()).toMatchObject({ signer: 'none', signerCleared: 'paired-again-needed', signerLink: null, signerTrouble: null });
      expect(await w.inner.mum.get(DEVICE_KEY_NAME)).toEqual(device);
      expect(again.snapshot()!.records.length).toBe(records);
      await t.runtime.closeProfile();
    });

    it('a good link can\'t be deleted by it: connected, it is not needed', async () => {
      const { w, port } = await nip55World();
      const link = await w.inner.mum.get(SIGNER_KEY_NAME);
      const t = w.tab({ connectNip55: port });
      const mum = await open(t.runtime, w.rows.mum);
      await mum.ready();
      expect(await mum.releaseNip55Link()).toEqual({ ok: false, reason: 'not-needed' });
      expect(await w.inner.mum.get(SIGNER_KEY_NAME)).toEqual(link);
      expect(mum.state()).toMatchObject({ signer: 'connected', signerCleared: null });
      await t.runtime.closeProfile();
    });

    it('a signer that has come back by the time the person confirms keeps its link', async () => {
      const { w } = await nip55World();
      const link = await w.inner.mum.get(SIGNER_KEY_NAME);
      let back = false;
      const t = w.tab({ connectNip55: async () => { if (!back) await gone(); return w.signer; } });
      const mum = await open(t.runtime, w.rows.mum);
      await mum.ready();
      expect(mum.state().signer).toBe('unreachable');
      back = true;
      expect(await mum.releaseNip55Link()).toEqual({ ok: false, reason: 'not-needed' });
      expect(await w.inner.mum.get(SIGNER_KEY_NAME)).toEqual(link);
      expect(mum.state()).toMatchObject({ signer: 'connected', signerCleared: null });
      await t.runtime.closeProfile();
    });

    it('it touches no NIP-46 connection, out of reach or not', async () => {
      const w = await world();
      const link = await w.inner.mum.get(SIGNER_KEY_NAME);
      const t = w.tab({ reconnect: async () => { throw Object.assign(new Error('asleep'), { name: 'TimeoutError' }); } });
      const mum = await open(t.runtime, w.rows.mum);
      await mum.ready();
      expect(mum.state()).toMatchObject({ signer: 'unreachable', signerLink: null });
      expect(await mum.releaseNip55Link()).toEqual({ ok: false, reason: 'not-needed' });
      expect(await w.inner.mum.get(SIGNER_KEY_NAME)).toEqual(link);
      await t.runtime.closeProfile();
    });

    it('a tab that isn\'t the writer can\'t do it', async () => {
      const { w } = await nip55World();
      const first = w.tab({ connectNip55: gone }), second = w.tab({ connectNip55: gone });
      const writer = await open(first.runtime, w.rows.mum);
      await writer.ready();
      const reader = await open(second.runtime, w.rows.mum);
      await reader.ready();
      expect(reader.state().readOnly).toBe(true);
      expect(await reader.releaseNip55Link()).toEqual({ ok: false, reason: 'not-writer' });
      expect(await readSignerConnection(w.inner.mum)).toEqual({ kind: 'nip55', person: w.people.mum.pubkey });
      await second.runtime.closeProfile();
      await first.runtime.closeProfile();
    });
  });

  it('a build with no NIP-55 signer leaves the link alone and shows it out of reach', async () => {
    const { w } = await nip55World();
    const t = w.tab();
    const mum = await open(t.runtime, w.rows.mum);
    await mum.ready();
    expect(mum.state()).toMatchObject({ signer: 'unreachable', signerCleared: null });
    expect(t.reconnects).toEqual([]);
    expect(await readSignerConnection(w.inner.mum)).toEqual({ kind: 'nip55', person: w.people.mum.pubkey });
    await t.runtime.closeProfile();
  });

  it('a connection for someone else is closed and never used; the link stays and nothing is signed as this person', async () => {
    const { w } = await nip55World();
    const closed = vi.fn(), seen: string[] = [];
    const other = fakeSigner({ key: w.people.dad.key, clock: w.clock });
    const t = w.tab({ connectNip55: async () => Object.assign(other, { close: closed }), rememberDisconnect: async (npub) => { seen.push(npub); } });
    const mum = await open(t.runtime, w.rows.mum);
    await mum.ready();
    expect(mum.state()).toMatchObject({ signer: 'unreachable', signerCleared: null, signerLink: 'nip55', signerTrouble: 'other-key' });
    expect(mum.signer()).toBeNull();
    expect(closed).toHaveBeenCalled();
    expect(seen).toEqual([]);
    expect(await readSignerConnection(w.inner.mum)).toEqual({ kind: 'nip55', person: w.people.mum.pubkey });
    await t.runtime.closeProfile();
  });

  it('a link naming someone else never connects and isn\'t cleared by itself; only the person\'s action changes it', async () => {
    const { w, connects, port } = await nip55World('ee'.repeat(32));
    const t = w.tab({ connectNip55: port });
    const mum = await open(t.runtime, w.rows.mum);
    await mum.ready();
    expect(connects).toEqual([]);
    expect(mum.state()).toMatchObject({ signer: 'unreachable', signerCleared: null, signerLink: 'nip55', signerTrouble: 'other-key' });
    expect(await readSignerConnection(w.inner.mum)).toEqual({ kind: 'nip55', person: 'ee'.repeat(32) });
    expect(await mum.releaseNip55Link()).toEqual({ ok: true });
    expect(await w.inner.mum.get(SIGNER_KEY_NAME)).toBeNull();
    await t.runtime.closeProfile();
  });

  it('a port that fails with anything but a missing signer is a fault, not a signer gone', async () => {
    const { w } = await nip55World();
    const t = w.tab({ connectNip55: async () => { throw new TypeError('the signer code did not load'); } });
    const mum = await open(t.runtime, w.rows.mum);
    await mum.ready();
    expect(mum.state()).toMatchObject({ signer: 'unreachable', signerTrouble: 'fault', signerCleared: null });
    expect(await mum.releaseNip55Link()).toEqual({ ok: false, reason: 'cant-tell' });
    expect(await readSignerConnection(w.inner.mum)).toEqual({ kind: 'nip55', person: w.people.mum.pubkey });
    await t.runtime.closeProfile();
  });

  it('a connection that arrives after the session closed is closed at once', async () => {
    const { w } = await nip55World();
    const closed = vi.fn();
    let give!: (s: SessionSigner) => void;
    const t = w.tab({ connectNip55: () => new Promise<SessionSigner>((resolve) => { give = resolve; }) });
    const mum = await open(t.runtime, w.rows.mum);
    await until(() => give !== undefined, 'the connection asked for');
    await t.runtime.closeProfile();
    give(Object.assign(fakeSigner({ key: w.people.mum.key, clock: w.clock }), { close: closed }));
    await until(() => closed.mock.calls.length === 1, 'the late connection closed');
    expect(mum.state().signer).not.toBe('connected');
  });

  it('a child-role profile opens no signer connection, whatever its slot holds', async () => {
    const { w, connects, port } = await nip55World();
    await keyNames.writeNip55Link(w.inner.sam, w.people.sam.pubkey);
    const t = w.tab({ connectNip55: port });
    const sam = await open(t.runtime, w.rows.sam);
    await sam.ready();
    expect(connects).toEqual([]);
    expect(t.reconnects).toEqual([]);
    expect(await sam.signingSessionKey()).toBeNull();
    await t.runtime.closeProfile();
  });

  it('a NIP-46 profile behaves as before: the NIP-55 port is never asked', async () => {
    const w = await world();
    const connect = vi.fn();
    const t = w.tab({ connectNip55: connect });
    const mum = await open(t.runtime, w.rows.mum);
    await mum.ready();
    expect(connect).not.toHaveBeenCalled();
    expect(t.reconnects).toHaveLength(1);
    expect(mum.state()).toMatchObject({ signer: 'connected' });
    await t.runtime.closeProfile();
  });
});

describe('openProfile (spec 15 §3, 01 §2)', () => {
  it.each([['can\'t be read at all', '{'], ['lacks the list of what stays removed', JSON.stringify({ v: 1, device: 'ab'.repeat(32), confirmed: true, vaults: [], stay: ['x'] })]])('where the progress of a removal under way %s, what stays removed is held back from the start, before anything is sent (spec 02 §4)', async (_what, left) => {
    const w = await world({ mumBatchedRecently: true }), sam = w.people.sam.pubkey, phone = w.s.fx.devices.samPhone.pubkey, held = (s: ProfileSession) => [...s.snapshot()!.ledger.heldBack ?? []];
    // Mum's phone removed Sam's phone, and her identity hasn't signed that yet.
    const f = await openFathom({ store: w.stores.mum, keyStore: w.inner.mum, locks: w.locks, clock: w.clock, rng: w.rng, device: w.s.fx.devices.mumPhone, person: w.people.mum.pubkey, signer: null });
    expect(await f.save({ vaultOwner: sam, tierName: 'own', content: { type: 'device', item: deviceItemId(phone), op: 'edit', set: { removal: { cut: '0', by: 'device' } } } })).toMatchObject({ ok: true }); await f.close();
    const t = w.tab(), before = await open(t.runtime, w.rows.mum); expect(held(before), 'no removal is under way').toEqual([]); await t.runtime.closeProfile();
    await w.inner.mum.put(DEVICE_REMOVAL_NAME, utf8(left)); const seen: (readonly string[])[] = [], actual = sessionCore.openFathom;
    const opening = vi.spyOn(sessionCore, 'openFathom').mockImplementation(async (deps) => { const core = await actual(deps), real = core.holdBack.bind(core); core.holdBack = (devices) => { seen.push(devices); real(devices); }; return core; });
    try {
      const again = await open(w.tab().runtime, w.rows.mum); expect({ first: seen[0], held: held(again) }).toEqual({ first: [phone], held: [phone] });
    } finally { opening.mockRestore(); }
  });
  it('opens a grace-mode profile: unlocks, loads the device key, opens the store, runs the exchange', async () => {
    const w = await world();
    const t = w.tab();
    const mum = await open(t.runtime, w.rows.mum);
    await mum.ready();
    expect(mum.fathom().writable).toBe(true);
    expect(mum.state().readOnly).toBe(false);
    expect(mum.snapshot()).not.toBeNull();
    expect(t.runtime.current()).toBe(mum);
    expect(w.keyStores[0]!.isLocked()).toBe(false);
    // spec 05 §4: on open the profile took the exchange (its cursor is at the head).
    expect((await w.db.profile(w.rows.mum.id))!.cursor).toBe(await w.db.head());
    await t.runtime.closeProfile();
    expect(w.errors).toEqual([]);
  });

  it('asks for the PIN, says wrong for a wrong one, retries Busy and opens with the right one (spec 14 §3; PIN 123456)', async () => {
    const w = await world();
    w.pins.set(w.rows.sam.id, PIN);
    const row = { ...w.rows.sam, lock: 'pin' as const };
    await w.db.updateProfile(row.id, { lock: 'pin' });
    const t = w.tab();
    expect(await t.runtime.openProfile(row)).toEqual({ ok: false, reason: 'needs-pin' });
    expect(await t.runtime.openProfile(row, { pin: '000000' })).toEqual({ ok: false, reason: 'wrong-pin' });
    expect(w.keyStores.every((k) => k.isLocked())).toBe(true);
    // Busy is a race with another tab, never a wrong PIN: the runtime retries on its timer, so the fake clock moves it on.
    const racing = sessionKeys(w.inner.sam, { pin: PIN });
    racing.busyNext = 2;
    const p = openProfile(row, { ...t.ports, keyStoreFor: () => racing }, { pin: PIN });
    for (let i = 0; i < 4; i++) {
      await until(() => true);
      await w.clock.advance(100);
    }
    const res = await p;
    expect(res.ok).toBe(true);
    if (res.ok) await res.session.close();
    expect(racing.isLocked()).toBe(true);
  });

  it('a biometric try on a mandatory lock is refused on the row as it now is, whatever row the screen held (spec 15 §3, §4)', async () => {
    const w = await world();
    w.pins.set(w.rows.sam.id, PIN);
    const stale = { ...w.rows.sam, lock: 'pin' as const, lockRequired: false };
    await w.db.updateProfile(stale.id, { lock: 'pin', lockRequired: true });
    const t = w.tab(), unlockBiometric = vi.fn(async () => false);
    t.ports.keyStoreFor = () => Object.assign(sessionKeys(w.inner.sam, { pin: PIN }), { unlockBiometric });
    expect(await t.runtime.openProfile(stale, { biometric: true })).toEqual({ ok: false, reason: 'needs-pin' });
    expect(unlockBiometric).not.toHaveBeenCalled();
    await w.db.updateProfile(stale.id, { lockRequired: false });
    expect(await t.runtime.openProfile(stale, { biometric: true })).toEqual({ ok: false, reason: 'needs-pin' });
    expect(unlockBiometric).toHaveBeenCalledTimes(1);
  });

  it('a finger that lands after another tab made the lock mandatory is refused: locked again, needs-pin, and the PIN still opens (spec 15 §3, §4; PIN 123456)', async () => {
    const w = await world();
    w.pins.set(w.rows.sam.id, PIN);
    const row = { ...w.rows.sam, lock: 'pin' as const, lockRequired: false };
    await w.db.updateProfile(row.id, { lock: 'pin', lockRequired: false });
    const t = w.tab();
    const ks = sessionKeys(w.inner.sam, { pin: PIN });
    // The prompt is up on the optional row; tab A's add-child marks the lock mandatory; then the finger opens the store.
    const unlockBiometric = vi.fn(async () => {
      await w.db.updateProfile(row.id, { lockRequired: true });
      await ks.unlockPin(PIN);
      return true;
    });
    t.ports.keyStoreFor = () => Object.assign(ks, { unlockBiometric });
    expect(await t.runtime.openProfile(row, { biometric: true })).toEqual({ ok: false, reason: 'needs-pin' });
    expect(unlockBiometric).toHaveBeenCalledTimes(1);
    expect(ks.isLocked()).toBe(true);
    expect(ks.locksCalled).toBeGreaterThan(0);
    const res = await t.runtime.openProfile(row, { pin: PIN });
    expect(res.ok).toBe(true);
    if (res.ok) await res.session.close();
    expect(w.errors).toEqual([]);
  });

  it('a biometric prompt whose row stays optional still opens by finger', async () => {
    const w = await world();
    w.pins.set(w.rows.sam.id, PIN);
    const row = { ...w.rows.sam, lock: 'pin' as const, lockRequired: false };
    await w.db.updateProfile(row.id, { lock: 'pin', lockRequired: false });
    const t = w.tab();
    const ks = sessionKeys(w.inner.sam, { pin: PIN });
    const unlockBiometric = vi.fn(async () => (await ks.unlockPin(PIN), true));
    t.ports.keyStoreFor = () => Object.assign(ks, { unlockBiometric });
    const res = await t.runtime.openProfile(row, { biometric: true });
    expect(res.ok).toBe(true);
    if (res.ok) await res.session.close();
    expect(unlockBiometric).toHaveBeenCalledTimes(1);
  });

  it('tries a PIN it is given even when the row says there is no lock, and puts the row right (a PIN landed under a row saying none; PIN 123456)', async () => {
    const w = await world();
    w.pins.set(w.rows.sam.id, PIN);
    const t = w.tab();
    expect(w.rows.sam.lock).toBe('none');
    expect(await t.runtime.openProfile(w.rows.sam)).toEqual({ ok: false, reason: 'needs-pin' });
    expect(await t.runtime.openProfile(w.rows.sam, { pin: '000000' })).toEqual({ ok: false, reason: 'wrong-pin' });
    expect((await w.db.profile(w.rows.sam.id))!.lock).toBe('none');
    expect(w.keyStores.every((k) => k.isLocked())).toBe(true);
    const res = await t.runtime.openProfile(w.rows.sam, { pin: PIN });
    expect(res.ok).toBe(true);
    if (res.ok) await res.session.close();
    expect((await w.db.profile(w.rows.sam.id))!.lock).toBe('pin');
    expect(w.errors).toEqual([]);
  });

  it('a passphrase that opens a store under a row saying none puts the row right as a passphrase, not a PIN', async () => {
    const w = await world();
    const phrase = 'a long enough phrase';
    w.pins.set(w.rows.sam.id, phrase);
    const t = w.tab();
    const res = await t.runtime.openProfile(w.rows.sam, { pin: phrase });
    expect(res.ok).toBe(true);
    if (res.ok) await res.session.close();
    expect((await w.db.profile(w.rows.sam.id))!.lock).toBe('passphrase');
    expect(w.errors).toEqual([]);
  });

  it('a PIN given for a profile whose store is open in grace mode is not used, and the row stays as it was', async () => {
    const w = await world();
    const t = w.tab();
    const res = await t.runtime.openProfile(w.rows.sam, { pin: PIN });
    expect(res.ok).toBe(true);
    if (res.ok) await res.session.close();
    expect((await w.db.profile(w.rows.sam.id))!.lock).toBe('none');
    expect(w.errors).toEqual([]);
  });

  it('routes sealed family data that will not open (MetaSealError: the meta key gone, or an unsealed value) to the re-key, like a lost profile key, and locks the store again (spec 15 §4)', async () => {
    const w = await world();
    const t = w.tab();
    await w.inner.sam.delete('meta');
    expect(await t.runtime.openProfile(w.rows.sam)).toEqual({ ok: false, reason: 'key-lost' });
    expect(w.keyStores.every((k) => k.isLocked())).toBe(true);
    expect(t.runtime.current()).toBeNull();
    // A value planted in clear in a sealed slot (a database from before sealing) takes the same route.
    await w.inner.ada.put('meta', new Uint8Array(32).fill(1));
    await w.stores.ada.commit({ meta: { [META.records]: '[]' } });
    expect(await t.runtime.openProfile(w.rows.ada)).toEqual({ ok: false, reason: 'key-lost' });
    expect(w.keyStores.every((k) => k.isLocked())).toBe(true);
    expect(w.errors).toEqual([]);
  });

  it('refuses a profile with no device key or a device key that is not the profile\'s, and locks the store again', async () => {
    const w = await world();
    const t = w.tab();
    await w.inner.sam.delete('device');
    expect(await t.runtime.openProfile(w.rows.sam)).toEqual({ ok: false, reason: 'no-device-key' });
    await w.inner.sam.put('device', utf8('zz'));
    expect(await t.runtime.openProfile(w.rows.sam)).toEqual({ ok: false, reason: 'corrupt' });
    await writeDeviceKey(w.inner.sam, w.s.fx.devices.tabletAda);
    expect(await t.runtime.openProfile(w.rows.sam)).toEqual({ ok: false, reason: 'corrupt' });
    expect(w.keyStores.every((k) => k.isLocked())).toBe(true);
    expect(t.runtime.current()).toBeNull();
  });
});

describe('switching profiles clears memory (spec 15 §3)', () => {
  it('closes the first profile: no snapshot reference, a locked KeyStore, a released writer lock, and the style set for the next person', async () => {
    const w = await world();
    const t = w.tab();
    t.style.set('worklog'); // a previous person's style must not leak
    const mum = await open(t.runtime, w.rows.mum);
    expect(t.style.get()).toBe('journal'); // set explicitly for Mum (no settings fact yet), not left at 'worklog'
    const mumKs = w.keyStores[0]!;
    const before = mum.snapshot();
    const coreSession = mum.fathom();
    const stateSeen: unknown[] = [];
    mum.subscribe((x) => stateSeen.push(x));
    const seen: unknown[] = [];
    mum.subscribeSnapshot((x) => seen.push(x));
    expect(before).not.toBeNull();

    const sam = await open(t.runtime, w.rows.sam);
    expect(t.runtime.current()).toBe(sam);
    expect(t.style.get()).toBe('captain'); // children start in captain (13 §3)
    expect(mum.closed).toBe(true);
    expect(mum.snapshot()).toBeNull();
    expect(() => mum.fathom()).toThrow();
    expect(mum.signer()).toBeNull();
    expect(mumKs.isLocked()).toBe(true);
    // Review L2. Core's `close()` stops the session's writes and gives the lock back, but it does not clear the session's `current` (the snapshot)
    // or its `ring` (the epoch and root keys), and it zeroes nothing: they are freed only when nothing refers to the closed session. So what
    // the runtime owes is to hand out no reference after the switch: core's close has run, the accessors above refuse, and no listener or
    // task of the old session is left to call it (no state change reaches a subscriber, no write goes through).
    expect(coreSession.writable).toBe(false);
    expect(await coreSession.save({ vaultOwner: w.people.mum.pubkey, tierName: 'private', content: { type: 'entry', item: item(9), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'late' } } })).toMatchObject({ ok: false, reason: 'not-writer' });
    const stateCount = stateSeen.length;
    t.env.emit('focus');
    await w.clock.advance(TICK_MS * 2);
    expect(stateSeen).toHaveLength(stateCount);
    // The writer lock is free again, and the other tabs were told.
    const probe = await w.locks.tryHold(writerLockName(w.rows.mum.device));
    expect(probe).not.toBeNull();
    probe!.release();
    expect(t.channel.posted.filter((m) => m.type === 'writer-closed' && m.profile === w.rows.mum.id)).toEqual([{ type: 'writer-closed', profile: w.rows.mum.id }]);
    // Nothing from Mum's session reaches a subscriber any more.
    const count = seen.length;
    await w.stores.mum.commit({ meta: { x: '1' } });
    expect(seen).toHaveLength(count);

    await t.runtime.closeProfile();
    expect(sam.closed).toBe(true);
    expect(t.style.get()).toBe('journal'); // reset, not left as Sam's
    expect(w.keyStores.every((k) => k.isLocked())).toBe(true);
    expect(w.errors).toEqual([]);
  });

  it("sets the person's own style from their settings fact, and again when it changes (13 §3)", async () => {
    const w = await world();
    const t = w.tab();
    const mum = await open(t.runtime, w.rows.mum);
    const r = await mum.fathom().save({ vaultOwner: w.people.mum.pubkey, tierName: 'private', content: { type: 'settings', item: item(900), op: 'create', set: { style: 'worklog' } } });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(t.style.get()).toBe('worklog');
    await t.runtime.closeProfile();
    expect(t.style.get()).toBe('journal');
    await open(t.runtime, w.rows.mum);
    expect(t.style.get()).toBe('worklog');
    await t.runtime.closeProfile();
  });

  it('a child profile never holds a signer connection (15 §3)', async () => {
    const w = await world();
    const t = w.tab();
    const sam = await open(t.runtime, w.rows.sam);
    await sam.ready();
    expect(sam.state().signer).toBe('none');
    expect(t.reconnects).toEqual([]);
    await t.runtime.closeProfile();
  });
});

describe('the signer is reconnected lazily and never signed out (spec 01 §2)', () => {
  it('a failed reconnect leaves the profile open with no signer and a "can\'t reach your signer" state, then connects on the next trigger', async () => {
    const w = await world();
    let up = false;
    const t = w.tab({
      reconnect: async () => {
        if (!up) throw Object.assign(new Error('relay down'), { name: 'SignerUnavailable' });
        return w.signer;
      },
    });
    const mum = await open(t.runtime, w.rows.mum);
    await mum.ready();
    await mum.settled();
    expect(mum.signer()).toBeNull();
    expect(mum.state().signer).toBe('unreachable');
    expect(mum.state().scheduler.waiting.map((x) => [x.what, x.reason])).toContainEqual(['signer', 'cant-reach-signer']);
    expect(await w.inner.mum.get(SIGNER_KEY_NAME)).not.toBeNull(); // credentials are kept
    expect(t.reconnects[0]!.timeoutMs).toBe(20_000);
    up = true;
    t.env.emit('focus');
    await mum.settled();
    expect(mum.state().signer).toBe('connected');
    expect(mum.signer()).toBe(w.signer);
    expect(mum.state().scheduler.waiting.find((x) => x.what === 'signer')).toBeUndefined();
    await t.runtime.closeProfile();
  });

  it('connects with the stored session key, never the device key, and zeroes its copy once the attempt has settled (spec 01 §2)', async () => {
    const w = await world();
    const t = w.tab();
    const mum = await open(t.runtime, w.rows.mum);
    await mum.ready();
    await vi.waitFor(() => expect(mum.state().signer).toBe('connected'));
    expect(t.reconnects).toHaveLength(1);
    expect(t.reconnects[0]!.client).toBe(clientKeyFromSecret(fromHex(SESSION_SECRET_HEX, 32)).pubkey);
    expect(t.reconnects[0]!.client).not.toBe(w.rows.mum.device);
    expect(t.reconnects[0]!.bunkerUri).toBe(BUNKER);
    expect(t.reconnects[0]!.secret.every((byte) => byte === 0)).toBe(true);
    await t.runtime.closeProfile();
  });

  for (const slot of ['missing', 'unreadable'] as const) it(`the guard: a stored connection whose session key is ${slot} opens nothing, remembers the old row, clears its slot and says why`, async () => {
    const w = await world();
    if (slot === 'missing') await w.inner.mum.delete(SESSION_KEY_NAME); else await w.inner.mum.put(SESSION_KEY_NAME, utf8('nope'));
    const order: string[] = [], inner = w.inner.mum, del = inner.delete.bind(inner);
    inner.delete = (name: string) => { order.push(`delete ${name}`); return del(name); };
    const t = w.tab({ rememberDisconnect: async (npub) => { order.push(`remember ${npub}`); } });
    const mum = await open(t.runtime, w.rows.mum);
    await mum.ready();
    inner.delete = del;
    expect(mum.state()).toMatchObject({ signer: 'none', signerCleared: 'paired-again-needed' });
    expect(t.reconnects).toEqual([]);
    expect(await w.inner.mum.get(SIGNER_KEY_NAME)).toBeNull();
    // Only a missing value can be a trial profile's: its row in My Signet is the device key's. An unreadable one names nothing, and the slot goes either way.
    expect(order).toEqual(slot === 'missing' ? [`remember ${npubShort(w.rows.mum.device)}`, `delete ${SIGNER_KEY_NAME}`] : [`delete ${SIGNER_KEY_NAME}`]);
    await t.runtime.closeProfile();

    // A reload: the slot is gone, the state is not. The line stays until a new pairing.
    const t2 = w.tab();
    const again = await open(t2.runtime, w.rows.mum);
    await again.ready();
    expect(again.state()).toMatchObject({ signer: 'none', signerCleared: 'paired-again-needed' });
    expect(t2.reconnects).toEqual([]);
    await t2.runtime.closeProfile();
  });

  it('a stored link on a relay outside the build\'s list: no socket, the key it was paired with is the one to disconnect', async () => {
    const w = await world();
    await w.inner.mum.put(SIGNER_KEY_NAME, utf8('bunker://' + 'ab'.repeat(32) + '?relay=wss%3A%2F%2Fnot-on-the-list.example'));
    const seen: string[] = [];
    const t = w.tab({ rememberDisconnect: async (npub) => { seen.push(npub); } });
    const mum = await open(t.runtime, w.rows.mum);
    await mum.ready();
    expect(mum.state()).toMatchObject({ signer: 'none', signerCleared: 'paired-again-needed' });
    expect(t.reconnects).toEqual([]);
    expect(seen).toEqual([npubShort(clientKeyFromSecret(fromHex(SESSION_SECRET_HEX, 32)).pubkey)]);
    expect(await w.inner.mum.get(SIGNER_KEY_NAME)).toBeNull();
    await t.runtime.closeProfile();
  });

  it('a session key with no stored connection is a pairing that did not finish: no connection, and the person is asked to pair', async () => {
    const w = await world();
    await w.inner.mum.delete(SIGNER_KEY_NAME);
    const seen: string[] = [];
    const t = w.tab({ rememberDisconnect: async (npub) => { seen.push(npub); } });
    const mum = await open(t.runtime, w.rows.mum);
    await mum.ready();
    expect(mum.state()).toMatchObject({ signer: 'none', signerCleared: 'paired-again-needed' });
    expect(t.reconnects).toEqual([]);
    expect(seen).toEqual([]);
    await t.runtime.closeProfile();
  });

  it('waiting for a new pairing is named where signing is needed, and reading and saving go on', async () => {
    const w = await world();
    await w.inner.mum.delete(SESSION_KEY_NAME);
    const t = w.tab();
    const mum = await open(t.runtime, w.rows.mum);
    await mum.ready();
    await mum.settled();
    expect(mum.state().scheduler.waiting).toEqual(expect.arrayContaining([expect.objectContaining({ what: 'signer', reason: 'needs-signer' })]));
    expect(mum.snapshot()).not.toBeNull();
    await t.runtime.closeProfile();
  });

  describe('pairing again on an open profile (spec 01 §2)', () => {
    const SESSION_PUB = clientKeyFromSecret(fromHex(SESSION_SECRET_HEX, 32)).pubkey;
    async function needing(o: Parameters<typeof world>[0] = {}) {
      const w = await world(o);
      await w.inner.mum.delete(SESSION_KEY_NAME);
      const seen: string[] = [];
      const t = w.tab({ rememberDisconnect: async (npub) => { seen.push(npub); } });
      const mum = await open(t.runtime, w.rows.mum);
      await mum.ready();
      expect(mum.state().signerCleared).toBe('paired-again-needed');
      return { w, t, mum, seen };
    }
    const closable = (signer: SessionSigner) => { let closed = 0; return { signer: Object.assign(Object.create(signer), { pubkey: signer.pubkey, close: () => { closed++; }, logout: async () => undefined }) as SessionSigner, closed: () => closed }; };

    it('makes a new session key, checks the person, checks Allow always, stores the link and joins the session lane', async () => {
      const { w, t, mum } = await needing();
      const steps: string[] = [];
      let client = '';
      const connected = closable(t.signer);
      const r = await mum.pairAgain({
        pair: async (key) => { client = key.pubkey; steps.push('pair'); expect(await w.inner.mum.get(SIGNER_KEY_NAME)).toBeNull(); return { signer: connected.signer, bunkerUri: BUNKER }; },
        checkAllowAlways: async () => { steps.push('check'); expect(await w.inner.mum.get(SIGNER_KEY_NAME)).toBeNull(); },
      });
      expect(r).toEqual({ ok: true });
      expect(steps).toEqual(['pair', 'check']);
      expect(client).not.toBe(w.rows.mum.device);
      expect(client).not.toBe(SESSION_PUB);
      expect(mum.state()).toMatchObject({ signer: 'connected', signerCleared: null });
      const read = await readSignerConnection(w.inner.mum);
      expect(read).toMatchObject({ kind: 'connected', bunkerUri: BUNKER, client: { pubkey: client } });
      await t.runtime.closeProfile();
      expect(connected.closed()).toBe(1);
    });

    it('the wrong person: closed, nothing kept, and the connection it made is the one to disconnect', async () => {
      const { w, t, mum } = await needing();
      let client = '';
      const wrong = closable(fakeSigner({ key: w.people.dad.key, clock: w.clock }));
      const r = await mum.pairAgain({ pair: async (key) => { client = key.pubkey; return { signer: wrong.signer, bunkerUri: BUNKER }; }, checkAllowAlways: async () => { throw new Error('must not be asked'); } });
      expect(r).toEqual({ ok: false, reason: 'different-identity', disconnect: { clientPubkey: client, shortNpub: npubShort(client) } });
      expect(wrong.closed()).toBe(1);
      expect(await w.inner.mum.get(SIGNER_KEY_NAME)).toBeNull();
      expect(await w.inner.mum.get(SESSION_KEY_NAME)).toBeNull();
      expect(mum.state()).toMatchObject({ signer: 'none', signerCleared: 'paired-again-needed' });
      await t.runtime.closeProfile();
    });

    it('Allow always off, then on: retried on the same connection, and given up it leaves nothing', async () => {
      const { w, t, mum } = await needing();
      let allowed = false;
      const connected = closable(t.signer);
      const ports = { pair: async () => ({ signer: connected.signer, bunkerUri: BUNKER }), checkAllowAlways: async () => { if (!allowed) throw Object.assign(new Error('no'), { name: 'SignerRejected' }); } };
      const first = await mum.pairAgain(ports);
      if (first.ok || first.reason !== 'allow-always-off') throw new Error('expected allow-always-off');
      expect(await w.inner.mum.get(SIGNER_KEY_NAME)).toBeNull();
      expect(mum.state().signer).toBe('none');
      allowed = true;
      expect(await first.retry()).toEqual({ ok: true });
      expect(mum.state().signer).toBe('connected');
      await t.runtime.closeProfile();

      const again = await needing();
      const off = closable(again.t.signer);
      const stuck = await again.mum.pairAgain({ pair: async () => ({ signer: off.signer, bunkerUri: BUNKER }), checkAllowAlways: async () => { throw Object.assign(new Error('no'), { name: 'SignerRejected' }); } });
      if (stuck.ok || stuck.reason !== 'allow-always-off') throw new Error('expected allow-always-off');
      await stuck.cancel();
      expect(off.closed()).toBe(1);
      expect(await again.w.inner.mum.get(SIGNER_KEY_NAME)).toBeNull();
      expect(await again.w.inner.mum.get(SESSION_KEY_NAME)).toBeNull();
      await again.t.runtime.closeProfile();
    });

    it('an abort keeps nothing, and the state stays: pair-again can be tried once more', async () => {
      const { w, t, mum } = await needing();
      const r = await mum.pairAgain({ pair: async () => { throw Object.assign(new Error('stopped'), { name: 'AbortError' }); }, checkAllowAlways: async () => undefined });
      expect(r).toEqual({ ok: false, reason: 'pairing-failed', error: 'AbortError' });
      expect(await w.inner.mum.get(SIGNER_KEY_NAME)).toBeNull();
      expect(await w.inner.mum.get(SESSION_KEY_NAME)).toBeNull();
      expect(mum.state()).toMatchObject({ signer: 'none', signerCleared: 'paired-again-needed' });
      expect((await mum.pairAgain({ pair: async () => ({ signer: t.signer, bunkerUri: BUNKER }), checkAllowAlways: async () => undefined })).ok).toBe(true);
      await t.runtime.closeProfile();
    });

    it('a crash after the new session key and before the link leaves the pair-again state, and no socket', async () => {
      const { w, t, mum } = await needing();
      const inner = w.inner.mum, put = inner.put.bind(inner);
      inner.put = (name: string, value: Uint8Array) => name === SIGNER_KEY_NAME ? Promise.reject(new Error('crash')) : put(name, value);
      const connected = closable(t.signer);
      let client = '', logouts = 0;
      Object.assign(connected.signer, { logout: async () => { logouts++; } });
      const r = await mum.pairAgain({ pair: async (key) => { client = key.pubkey; return { signer: connected.signer, bunkerUri: BUNKER }; }, checkAllowAlways: async () => undefined });
      inner.put = put;
      expect(r, 'the row it made is named').toEqual({ ok: false, reason: 'pairing-failed', error: 'Unknown', disconnect: { clientPubkey: client, shortNpub: npubShort(client) } });
      expect(logouts, 'and it is given up').toBe(1);
      expect(connected.closed()).toBe(1);
      expect(await inner.get(SESSION_KEY_NAME), 'its key goes with it').toBeNull();
      await t.runtime.closeProfile();
      const t2 = w.tab();
      const again = await open(t2.runtime, w.rows.mum);
      await again.ready();
      expect(again.state()).toMatchObject({ signer: 'none', signerCleared: 'paired-again-needed' });
      expect(t2.reconnects).toEqual([]);
      await t2.runtime.closeProfile();
    });

    it('the session key is recorded by this device, at open and after a new pairing (02 §1)', async () => {
      const fold = (mum: ProfileSession, person: string, device: string) => mum.snapshot()?.model.items.get(itemKey(person, deviceItemId(device), 'device.session'))?.result.state?.fields['session'];
      const { w, t, mum } = await needing();
      await mum.settled();
      expect(fold(mum, w.rows.mum.person, w.rows.mum.device), 'no connection, nothing new to record').toBe(SESSION_PUB);
      let client = '';
      await mum.pairAgain({ pair: async (key) => { client = key.pubkey; return { signer: t.signer, bunkerUri: BUNKER }; }, checkAllowAlways: async () => undefined });
      await vi.waitFor(() => expect(fold(mum, w.rows.mum.person, w.rows.mum.device)).toBe(client));
      await t.runtime.closeProfile();
      // Opening again changes nothing: the fold agrees.
      const t2 = w.tab();
      const again = await open(t2.runtime, w.rows.mum);
      await again.ready();
      await again.settled();
      const versions = again.snapshot()?.model.items.get(itemKey(w.rows.mum.person, deviceItemId(w.rows.mum.device), 'device.session'))?.result.state?.factIds.length;
      expect(versions, 'the seeded one and the one for this pairing').toBe(2);
      expect(fold(again, w.rows.mum.person, w.rows.mum.device)).toBe(client);
      await t2.runtime.closeProfile();
    });

    describe('one attempt at a time (W1): a second ends the first and waits for it', () => {
      const deferred = <T = void>() => { let resolve!: (value: T) => void, reject!: (error: unknown) => void; const promise = new Promise<T>((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
      const aborted = (signal: AbortSignal | undefined, entered: () => void) => new Promise<never>((_, reject) => { entered(); signal?.addEventListener('abort', () => reject(Object.assign(new Error('stopped'), { name: 'AbortError' }))); });
      const uriOf = (n: number) => `${BUNKER}&secret=attempt${n}`;
      const REJECTED = () => Object.assign(new Error('no'), { name: 'SignerRejected' });
      /** A first attempt with a connection whose "Allow always" check waits, and takes no notice of a signal. */
      async function checking(mum: ProfileSession, signer: SessionSigner, parent?: AbortController) {
        const gate = deferred(), reached = deferred();
        const ports = { pair: async (key: { pubkey: string }) => { first.client = key.pubkey; return { signer, bunkerUri: uriOf(1) }; }, checkAllowAlways: () => { reached.resolve(); return gate.promise; } };
        const first = { client: '', gate, result: mum.pairAgain(ports, parent?.signal) };
        await reached.promise;
        return first;
      }
      /** A second attempt that waits on its QR until it is told, or stopped. */
      function second(mum: ProfileSession, signer: SessionSigner, ctl = new AbortController()) {
        const entered = deferred(), scan = deferred();
        const state = { client: '', entered: false };
        const result = mum.pairAgain({
          pair: async (key, signal) => { state.client = key.pubkey; state.entered = true; entered.resolve(); await Promise.race([scan.promise, aborted(signal, () => undefined)]); return { signer, bunkerUri: uriOf(2) }; },
          checkAllowAlways: async () => undefined,
        }, ctl.signal);
        return { state, entered: entered.promise, scan, ctl, result };
      }
      const turn = () => new Promise((next) => setTimeout(next, 20));

      it('(a) the first check passes late and the app closes before the second ends: nothing stored, so the next open asks again', async () => {
        const { w, t, mum } = await needing();
        const one = closable(t.signer);
        const first = await checking(mum, one.signer);
        const two = second(mum, closable(t.signer).signer);
        await two.entered;
        first.gate.resolve();
        await turn();
        expect(await w.inner.mum.get(SIGNER_KEY_NAME), 'the first attempt stored nothing').toBeNull();
        await t.runtime.closeProfile();
        const t2 = w.tab();
        const again = await open(t2.runtime, w.rows.mum);
        await again.ready();
        expect(again.state()).toMatchObject({ signer: 'none', signerCleared: 'paired-again-needed' });
        expect(t2.reconnects).toEqual([]);
        await t2.runtime.closeProfile();
      });

      it('(a) the first check passes late and the second is left: no link and no key are kept, and the state still asks', async () => {
        const { w, t, mum } = await needing();
        const one = closable(t.signer);
        const first = await checking(mum, one.signer);
        const two = second(mum, closable(t.signer).signer);
        await two.entered;
        first.gate.resolve();
        await first.result;
        two.ctl.abort();
        expect(await two.result).toEqual({ ok: false, reason: 'pairing-failed', error: 'AbortError' });
        expect(await w.inner.mum.get(SIGNER_KEY_NAME)).toBeNull();
        expect(await w.inner.mum.get(SESSION_KEY_NAME)).toBeNull();
        expect(mum.state()).toMatchObject({ signer: 'none', signerCleared: 'paired-again-needed' });
        await t.runtime.closeProfile();
      });

      it('(a) the first check passes late and the second is scanned: the link is the second\'s, on the second\'s key, and the first connection is closed', async () => {
        const { w, t, mum } = await needing();
        const one = closable(t.signer), other = closable(t.signer);
        const first = await checking(mum, one.signer);
        const two = second(mum, other.signer);
        await two.entered;
        first.gate.resolve();
        two.scan.resolve();
        expect(await two.result).toEqual({ ok: true });
        const r1 = await first.result;
        expect(r1.ok).toBe(false);
        expect(one.closed()).toBe(1);
        expect(other.closed()).toBe(0);
        expect(mum.state()).toMatchObject({ signer: 'connected', signerCleared: null });
        expect(await readSignerConnection(w.inner.mum)).toMatchObject({ kind: 'connected', bunkerUri: uriOf(2), client: { pubkey: two.state.client } });
        await t.runtime.closeProfile();
        expect(other.closed()).toBe(1);
      });

      it('(b) the first check fails late, and the second is scanned or left: the second is left alone', async () => {
        for (const ending of ['scanned', 'left'] as const) {
          const { w, t, mum } = await needing();
          const one = closable(t.signer);
          const first = await checking(mum, one.signer);
          const two = second(mum, closable(t.signer).signer);
          await two.entered;
          first.gate.reject(REJECTED());
          // The old screen gives up what it left, as it does on a stuck result.
          const r1 = await first.result;
          if (!r1.ok && 'retry' in r1) await r1.cancel();
          if (ending === 'scanned') {
            two.scan.resolve();
            expect(await two.result).toEqual({ ok: true });
            expect(await readSignerConnection(w.inner.mum), 'the second key is not deleted by the first').toMatchObject({ kind: 'connected', bunkerUri: uriOf(2), client: { pubkey: two.state.client } });
          } else {
            expect(await w.inner.mum.get(SESSION_KEY_NAME), 'the second key is not deleted by the first').not.toBeNull();
            two.ctl.abort();
            await two.result;
            expect(await w.inner.mum.get(SESSION_KEY_NAME)).toBeNull();
          }
          await t.runtime.closeProfile();
        }
      });

      it('a stuck screen is left and the person returns inside the logout wait: the new attempt waits for it, and the delayed discard does not land on the new key', async () => {
        const { w, t, mum } = await needing();
        const one = closable(t.signer), logout = deferred();
        Object.assign(one.signer, { logout: () => logout.promise });
        const stuck = await mum.pairAgain({ pair: async () => ({ signer: one.signer, bunkerUri: uriOf(1) }), checkAllowAlways: async () => { throw REJECTED(); } });
        if (stuck.ok || stuck.reason !== 'allow-always-off') throw new Error('expected allow-always-off');
        const leaving = stuck.cancel();
        const two = second(mum, closable(t.signer).signer);
        await turn();
        expect(two.state.entered, 'waits for the first to end').toBe(false);
        logout.resolve();
        await leaving;
        await two.entered;
        expect(await w.inner.mum.get(SESSION_KEY_NAME)).not.toBeNull();
        two.scan.resolve();
        expect(await two.result).toEqual({ ok: true });
        expect(await readSignerConnection(w.inner.mum)).toMatchObject({ kind: 'connected', bunkerUri: uriOf(2), client: { pubkey: two.state.client } });
        // The old screen's late give-up, again, changes nothing, and holds nothing off.
        await stuck.cancel();
        expect(await readSignerConnection(w.inner.mum)).toMatchObject({ kind: 'connected', client: { pubkey: two.state.client } });
        await t.runtime.closeProfile();
      });

      it('a second attempt ends a stuck first that nobody gave up, logs it out and closes it', async () => {
        const { w, t, mum } = await needing();
        const one = closable(t.signer);
        let logouts = 0;
        Object.assign(one.signer, { logout: async () => { logouts++; } });
        const stuck = await mum.pairAgain({ pair: async () => ({ signer: one.signer, bunkerUri: uriOf(1) }), checkAllowAlways: async () => { throw REJECTED(); } });
        if (stuck.ok || !('retry' in stuck)) throw new Error('expected stuck');
        const two = second(mum, closable(t.signer).signer);
        await two.entered;
        expect(one.closed()).toBe(1);
        expect(logouts).toBe(1);
        // Retrying what was ended stores nothing.
        const late = await stuck.retry();
        expect(late.ok).toBe(false);
        expect(await w.inner.mum.get(SIGNER_KEY_NAME)).toBeNull();
        two.scan.resolve();
        expect(await two.result).toEqual({ ok: true });
        await t.runtime.closeProfile();
      });

      describe('a new attempt arriving inside a retry\'s commit (F1): the give-up waits, and whichever came first decides', () => {
        /** An attempt stuck on "Allow always", whose retry would pass, with its signer's logouts counted. */
        async function stuckFirst(mum: ProfileSession, t: { signer: SessionSigner }) {
          const one = closable(t.signer);
          let logouts = 0, checks = 0, client = '';
          Object.assign(one.signer, { logout: async () => { logouts++; } });
          const stuck = await mum.pairAgain({ pair: async (key) => { client = key.pubkey; return { signer: one.signer, bunkerUri: uriOf(1) }; }, checkAllowAlways: async () => { if (++checks === 1) throw REJECTED(); } });
          if (stuck.ok || !('retry' in stuck)) throw new Error('expected stuck');
          return { stuck, one, logouts: () => logouts, client: () => client };
        }

        it('inside the last read: the give-up wins, the first stores nothing, and the second pairs on its own key', async () => {
          const { w, t, mum } = await needing();
          const { stuck, one, logouts, client } = await stuckFirst(mum, t);
          const inner = w.inner.mum, get = inner.get.bind(inner), entered = deferred(), held = deferred();
          let armed = true;
          inner.get = async (name: string) => {
            const value = await get(name);
            if (armed && name === SESSION_KEY_NAME) { armed = false; entered.resolve(); await held.promise; }
            return value;
          };
          const retrying = stuck.retry();
          await entered.promise;
          const two = second(mum, closable(t.signer).signer);
          await turn();
          expect(two.state.entered, 'the second waits for the first to end').toBe(false);
          held.resolve();
          expect(await retrying).toEqual({ ok: false, reason: 'pairing-failed', error: 'AbortError', disconnect: { clientPubkey: client(), shortNpub: npubShort(client()) } });
          await two.entered;
          expect(logouts()).toBe(1);
          expect(one.closed()).toBe(1);
          expect(await w.inner.mum.get(SIGNER_KEY_NAME)).toBeNull();
          two.scan.resolve();
          expect(await two.result).toEqual({ ok: true });
          expect(await readSignerConnection(w.inner.mum)).toMatchObject({ kind: 'connected', bunkerUri: uriOf(2), client: { pubkey: two.state.client } });
          expect(mum.state()).toMatchObject({ signer: 'connected', signerCleared: null });
          await t.runtime.closeProfile();
        });

        it('inside the write: the commit wins, the first ends connected and is not logged out, its link does not land on another key, and the second has nothing to do', async () => {
          const { w, t, mum } = await needing();
          const { stuck, one, logouts, client } = await stuckFirst(mum, t);
          const inner = w.inner.mum, put = inner.put.bind(inner), entered = deferred(), held = deferred();
          inner.put = async (name: string, value: Uint8Array) => {
            if (name === SIGNER_KEY_NAME) { entered.resolve(); await held.promise; }
            return put(name, value);
          };
          const retrying = stuck.retry();
          await entered.promise;
          const two = second(mum, closable(t.signer).signer);
          await turn();
          expect(two.state.entered, 'the second waits for the first to end').toBe(false);
          expect(logouts(), 'no logout under a commit').toBe(0);
          held.resolve();
          expect(await retrying).toEqual({ ok: true });
          expect(await two.result).toEqual({ ok: false, reason: 'not-needed' });
          expect(two.state.entered).toBe(false);
          expect(logouts()).toBe(0);
          expect(one.closed()).toBe(0);
          expect(await readSignerConnection(w.inner.mum), 'the link with the key it was paired with').toMatchObject({ kind: 'connected', bunkerUri: uriOf(1), client: { pubkey: client() } });
          expect(mum.state()).toMatchObject({ signer: 'connected', signerCleared: null });
          await t.runtime.closeProfile();
        });

        it('the profile closing inside the write: the link stands with its key for the next open', async () => {
          const { w, t, mum } = await needing();
          const { stuck, logouts, client } = await stuckFirst(mum, t);
          const inner = w.inner.mum, put = inner.put.bind(inner), entered = deferred(), held = deferred();
          inner.put = async (name: string, value: Uint8Array) => {
            if (name === SIGNER_KEY_NAME) { entered.resolve(); await held.promise; }
            return put(name, value);
          };
          const retrying = stuck.retry();
          await entered.promise;
          const closing = t.runtime.closeProfile();
          held.resolve();
          expect(await retrying).toEqual({ ok: false, reason: 'closed' });
          await closing;
          expect(logouts()).toBe(0);
          expect(await readSignerConnection(inner)).toMatchObject({ kind: 'connected', bunkerUri: uriOf(1), client: { pubkey: client() } });
        });
      });

      it('Cancel ends the "Allow always" check at once, however long it would wait, names the connection and keeps nothing', async () => {
        const { w, t, mum } = await needing();
        const one = closable(t.signer), ctl = new AbortController();
        const first = await checking(mum, one.signer, ctl);
        ctl.abort();
        const r = await Promise.race([first.result, turn().then(() => turn()).then(() => 'still waiting' as const)]);
        expect(r).toEqual({ ok: false, reason: 'pairing-failed', error: 'AbortError', disconnect: { clientPubkey: first.client, shortNpub: npubShort(first.client) } });
        expect(one.closed()).toBe(1);
        expect(await w.inner.mum.get(SESSION_KEY_NAME)).toBeNull();
        first.gate.resolve();
        await turn();
        expect(await w.inner.mum.get(SIGNER_KEY_NAME), 'the late answer does not count').toBeNull();
        await t.runtime.closeProfile();
      });

      it('refused unless the state asks for it: a good link that cannot be reached right now is not deleted', async () => {
        const w = await world();
        const t = w.tab({ reconnect: async () => { throw Object.assign(new Error('relay down'), { name: 'SignerUnavailable' }); } });
        const mum = await open(t.runtime, w.rows.mum);
        await mum.ready();
        await mum.settled();
        expect(mum.state()).toMatchObject({ signer: 'unreachable', signerCleared: null });
        const before = await w.inner.mum.get(SIGNER_KEY_NAME);
        expect(before).not.toBeNull();
        expect(await mum.pairAgain({ pair: async () => { throw new Error('must not pair'); }, checkAllowAlways: async () => undefined })).toEqual({ ok: false, reason: 'not-needed' });
        expect(await w.inner.mum.get(SIGNER_KEY_NAME)).toEqual(before);
        await t.runtime.closeProfile();
      });

      it('at every point a crash could fall, through two attempts: a stored link always reads with the key it was paired with', async () => {
        const { w, t, mum } = await needing();
        const inner = w.inner.mum, put = inner.put.bind(inner), remove = inner.delete.bind(inner);
        const slots = new Map<string, Uint8Array>();
        for (const name of [SIGNER_KEY_NAME, SESSION_KEY_NAME]) { const value = await inner.get(name); if (value) slots.set(name, value.slice()); }
        const paired = new Map<string, string>(), states: Awaited<ReturnType<typeof readSignerConnection>>[] = [];
        const check = async () => {
          const read = await readSignerConnection({ get: async (name) => slots.get(name)?.slice() ?? null });
          states.push(read);
          if (read.kind === 'connected') expect(read.client.pubkey, 'the key this link was paired with').toBe(paired.get(read.bunkerUri));
        };
        inner.put = async (name: string, value: Uint8Array) => { await put(name, value); if (name === SIGNER_KEY_NAME || name === SESSION_KEY_NAME) { slots.set(name, value.slice()); await check(); } };
        inner.delete = async (name: string) => { await remove(name); if (slots.delete(name)) await check(); };
        const gate = deferred(), reached = deferred();
        const first = mum.pairAgain({ pair: async (key) => { paired.set(uriOf(1), key.pubkey); return { signer: closable(t.signer).signer, bunkerUri: uriOf(1) }; }, checkAllowAlways: () => { reached.resolve(); return gate.promise; } });
        await reached.promise;
        const two = mum.pairAgain({ pair: async (key) => { paired.set(uriOf(2), key.pubkey); return { signer: closable(t.signer).signer, bunkerUri: uriOf(2) }; }, checkAllowAlways: async () => { gate.resolve(); await turn(); } });
        await Promise.all([first, two]);
        inner.put = put; inner.delete = remove;
        expect(states.at(-1)).toMatchObject({ kind: 'connected', bunkerUri: uriOf(2) });
        expect(states.slice(0, -1).every((read) => read.kind !== 'connected'), 'nothing reads as connected before the last write').toBe(true);
        await t.runtime.closeProfile();
      });
    });

    describe('the device.session save and a device set-up this device is the source of (R2)', () => {
      const fold = (mum: ProfileSession, w: Awaited<ReturnType<typeof world>>) => mum.snapshot()?.model.items.get(itemKey(w.rows.mum.person, deviceItemId(w.rows.mum.device), 'device.session'))?.result.state?.fields['session'];
      const issue = async (mum: ProfileSession) => {
        const issued = await mum.fathom().issueDeviceSetupSource();
        if (issued.kind !== 'issued') throw new Error(`no ceremony: ${JSON.stringify(issued)}`);
        return issued;
      };

      it('the cause: a save adopted after the code is issued ends the ceremony, which then waits for Back', async () => {
        const { w, t, mum } = await needing({ mumBatchedRecently: true });
        await mum.settled();
        const issued = await issue(mum);
        expect(issued.signal.aborted).toBe(false);
        await mum.pairAgain({ pair: async () => ({ signer: t.signer, bunkerUri: BUNKER }), checkAllowAlways: async () => undefined });
        await mum.settled();
        expect(fold(mum, w)).not.toBe(SESSION_PUB);
        expect(issued.signal.aborted).toBe(true);
        await t.runtime.closeProfile();
      });

      it('held for the ceremony, the save waits: the ceremony stays live, and the fact is written when the hold ends', async () => {
        const { w, t, mum } = await needing({ mumBatchedRecently: true });
        await mum.settled();
        const release = await mum.holdSessionFact();
        const issued = await issue(mum);
        let client = '';
        await mum.pairAgain({ pair: async (key) => { client = key.pubkey; return { signer: t.signer, bunkerUri: BUNKER }; }, checkAllowAlways: async () => undefined });
        await mum.settled();
        expect(issued.signal.aborted).toBe(false);
        expect(fold(mum, w)).toBe(SESSION_PUB);
        release();
        release(); // harmless twice
        await vi.waitFor(() => expect(fold(mum, w)).toBe(client));
        await t.runtime.closeProfile();
      });

      /** The first round of a file's first test also loads a module that follows it, so a quiet scheduler is waited for in real time. */
      const quiet = async (mum: ProfileSession) => { for (let i = 0; i < 1200 && mum.state().scheduler.busy; i++) await new Promise((next) => setTimeout(next, 25)); expect(mum.state().scheduler.busy, 'the round moves on').toBe(false); };
      /** The signer's request is out and the round has moved on, as after a restore with a batch due. */
      const batchOut = async (o: Parameters<typeof world>[0] = {}) => {
        const w = await world(o);
        w.signer.asleep();
        const t = w.tab();
        const mum = await open(t.runtime, w.rows.mum);
        const length = () => mum.snapshot()!.ledger.chainFor(w.rows.mum.device, w.rows.mum.person).length, from = length();
        return { w, t, mum, from, signs: () => w.signer.count('sign_event', 4461), added: () => length() - from, lastBatch: () => w.stores.mum.meta(META.lastBatchAt) };
      };
      const answered = async (h: Awaited<ReturnType<typeof batchOut>>) => {
        h.w.signer.wake();
        await until(async () => {
          const answer = await h.mum.fathom().requestBatch();
          if (answer === null || answer.state === 'signed') throw new Error('the batch was saved during the hold');
          return answer.state === 'held';
        }, 'it is signed and standing aside');
        await h.mum.settled();
      };

      it('held for the ceremony, a batch the signer answers late waits too: the ceremony stays live, and the batch is saved when the hold ends', async () => {
        const h = await batchOut();
        const { w, t, mum } = h;
        await until(() => h.signs() === 1, 'the first request');
        await until(() => !mum.state().scheduler.busy, 'the round moves on');
        const release = await mum.holdSessionFact();
        const issued = await issue(mum);
        await answered(h);
        expect(issued.signal.aborted, 'the batch save ended the ceremony').toBe(false);
        expect(await h.lastBatch()).toBeNull();
        expect(h.added()).toBe(0);
        // At rest, once it has stood aside, no batch shows as waiting. This claims nothing about what a tick shows during the hold (a tick asks again and the job's placeholder can show for its length).
        expect(mum.state().scheduler.waiting.filter((x) => x.what === 'batch')).toEqual([]);
        release();
        await until(async () => (await h.lastBatch()) !== null, 'the batch is saved after the hold');
        expect(h.added(), 'a device\'s first batch, with no press from the person').toBe(1);
        expect(h.signs(), 'nothing is signed twice').toBe(1);
        expect(mum.state().scheduler.waiting.filter((x) => x.what === 'batch')).toEqual([]);
        await t.runtime.closeProfile();
        expect(w.errors).toEqual([]);
      });

      it('held, the 200-facts case: due by count alone (the last batch is recent), it is saved when the hold ends', async () => {
        const h = await batchOut({ mumBatchedRecently: true, mumEntries: 200 });
        const { t, mum } = h, recent = await h.lastBatch();
        await until(() => h.signs() === 1, 'the request 200 facts bring');
        await until(() => !mum.state().scheduler.busy, 'the round moves on');
        const release = await mum.holdSessionFact();
        const issued = await issue(mum);
        await answered(h);
        expect(issued.signal.aborted).toBe(false);
        expect(await h.lastBatch()).toBe(recent);
        release();
        await until(() => h.added() === 1, 'the batch is saved after the hold');
        await t.runtime.closeProfile();
      }, 60_000);

      it('held, a batch no cadence asks for (a removal asked for it) still lands when the hold ends', async () => {
        const h = await batchOut({ mumBatchedRecently: true });
        const { w, t, mum } = h, recent = await h.lastBatch();
        await mum.settled();
        w.signer.wake();
        const saved = await mum.fathom().saveMany([{ vaultOwner: w.rows.mum.person, tierName: 'private', content: { type: 'entry', item: 'b'.repeat(32), op: 'create', set: { date: '2026-10-20', mode: 'write', text: 'one' } } }]);
        expect(saved.ok).toBe(true);
        const release = await mum.holdSessionFact();
        const answer = await mum.fathom().requestBatch();
        // `signed` would say it is saved, and a caller such as a removal would go on as if it were.
        expect(answer?.state).toBe('held');
        expect(answer?.signed).not.toBeNull();
        expect(h.added()).toBe(0);
        release();
        await until(() => h.added() === 1, 'the batch is saved after the hold');
        await t.runtime.closeProfile();
      });

      it('held, the batch task asks at most once a tick and does not spin', async () => {
        const h = await batchOut();
        const { w, t, mum } = h, core = mum.fathom();
        await until(() => h.signs() === 1, 'the first request');
        await until(() => !mum.state().scheduler.busy, 'the round moves on');
        const release = await mum.holdSessionFact();
        await answered(h);
        const asked = vi.spyOn(core, 'requestBatch'), rounds = mum.state().scheduler.rounds;
        await new Promise((next) => setTimeout(next, 100));
        expect(asked, 'no tick has passed').toHaveBeenCalledTimes(0);
        await nextTick(w, mum); await nextTick(w, mum); await nextTick(w, mum);
        await new Promise((next) => setTimeout(next, 50));
        await mum.settled();
        expect(asked.mock.calls.length).toBeLessThanOrEqual(3);
        expect(mum.state().scheduler.rounds - rounds).toBeLessThanOrEqual(6);
        expect(await h.lastBatch()).toBeNull();
        asked.mockRestore();
        release();
        await until(async () => (await h.lastBatch()) !== null, 'the batch is saved after the hold');
        await t.runtime.closeProfile();
      });

      it('a hold that ends as the job that met it is finishing: its "held" is not taken for the last word, and the batch lands with no tick', async () => {
        const h = await batchOut();
        const { w, t, mum } = h, core = mum.fathom(), real = core.requestBatch.bind(core);
        await until(() => h.signs() === 1, 'the first request');
        await until(() => !mum.state().scheduler.busy, 'the round moves on');
        const release = await mum.holdSessionFact();
        await answered(h);
        const held = vi.spyOn(core, 'requestBatch').mockImplementationOnce(async () => { const answer = await real(); release(); await new Promise((next) => setTimeout(next, 5)); return answer; });
        await nextTick(w, mum); // the one tick that starts the job; `until` moves no fake clock, so none rescues this
        await until(async () => (await h.lastBatch()) !== null, 'the batch is saved after the hold');
        held.mockRestore();
        await t.runtime.closeProfile();
      });

      it.each(['before', 'after'] as const)('a ceremony that really completes and adopts its change, the signer answering %s it: the batch lands afterwards, and the staged packet still reads', async (when) => {
        const h = await batchOut();
        const { w, t, mum } = h, core = mum.fathom();
        await until(() => h.signs() === 1, 'the first request');
        await until(() => !mum.state().scheduler.busy, 'the round moves on');
        const release = await mum.holdSessionFact();
        const before = mum.snapshot()!;
        const issued = await issue(mum);
        if (when === 'before') await answered(h);
        vi.stubGlobal('IDBKeyRange', IDBKeyRange);
        const side = deviceSetupTargetSide(w.s, w.clock, w.locks);
        const target = await side.target(issued.qr); target.keys.lock();
        const candidate = await core.acceptDeviceSetupSourceHello(target.original.wire);
        if (candidate.kind !== 'candidate') throw new Error(`no candidate: ${JSON.stringify(candidate)}`);
        const bound = await core.confirmDeviceSetupSource(candidate.candidate);
        if (bound.kind !== 'bound') throw new Error(`not bound: ${JSON.stringify(bound)}`);
        // The change is adopted: a new snapshot, the new device in it, this device's facts moved on, and its chain not.
        const adopted = mum.snapshot()!;
        expect(adopted).not.toBe(before);
        expect(adopted.ledger.devices.has(target.device.pubkey)).toBe(true);
        expect(adopted.records.length, 'a ceremony writes no version of the family record').toBe(before.records.length);
        expect(h.added()).toBe(0);
        if (when === 'after') await answered(h);
        const staged = await core.stageDeviceSetupSource(bound.fact, { maxWraps: 32 });
        expect(staged).toMatchObject({ kind: 'staged', pending: 0 });
        expect(await h.lastBatch()).toBeNull();
        release();
        await until(async () => (await h.lastBatch()) !== null, 'the batch is saved after the hold');
        expect(h.added()).toBe(1);
        expect(h.signs()).toBe(1);
        expect(mum.snapshot()!.ledger.devices.has(target.device.pubkey)).toBe(true);
        expect((await core.readDeviceSetupSourcePacket(bound.fact)).kind).toBe('packet');
        await t.runtime.closeProfile();
        await side.closeTarget();
        vi.unstubAllGlobals();
        expect(w.errors).toEqual([]);
      }, 60_000);

      it('a hold that cannot enter lets itself go: entering fails, nothing stays held, and the batch is saved', async () => {
        const h = await batchOut();
        const { t, mum } = h, core = mum.fathom();
        await until(() => h.signs() === 1, 'the first request');
        await until(() => !mum.state().scheduler.busy, 'the round moves on');
        vi.spyOn(core, 'writeQueuePassed').mockRejectedValueOnce(new Error('the lock manager refused'));
        await expect(mum.holdSessionFact()).rejects.toThrow('the lock manager refused');
        vi.restoreAllMocks();
        h.w.signer.wake();
        await until(async () => (await h.lastBatch()) !== null, 'nothing stays held');
        expect(h.added()).toBe(1);
        await t.runtime.closeProfile();
      });

      it('a session already closed refuses the hold, and one that closes while held needs nothing from it', async () => {
        const h = await batchOut();
        const { w, t, mum } = h;
        await until(() => h.signs() === 1, 'the first request');
        await until(() => !mum.state().scheduler.busy, 'the round moves on');
        const release = await mum.holdSessionFact();
        await t.runtime.closeProfile();
        expect(() => release()).not.toThrow();
        await expect(mum.holdSessionFact()).rejects.toMatchObject({ name: 'AbortError' });
        expect(w.errors).toEqual([]);
      });

      it('a hold is in memory and the signed item is not: a reload with the hold still on saves it on the first round, and the person is not asked again', async () => {
        const h = await batchOut();
        const { w, t, mum } = h;
        await until(() => h.signs() === 1, 'the first request');
        await until(() => !mum.state().scheduler.busy, 'the round moves on');
        await mum.holdSessionFact();
        await answered(h);
        expect(await h.lastBatch()).toBeNull();
        await t.runtime.closeProfile();
        const next = w.tab();
        const again = await open(next.runtime, w.rows.mum);
        await until(async () => (await h.lastBatch()) !== null, 'the next session saves it');
        expect(again.snapshot()!.ledger.chainFor(w.rows.mum.device, w.rows.mum.person).length).toBe(h.from + 1);
        expect(h.signs(), 'the person is not asked again').toBe(1);
        await next.runtime.closeProfile();
      });

      it("a guardian's child pass stands aside too: Mum's batch is answered during the ceremony, the lane frees, and Sam's batch is not asked for until the hold ends, then it lands with no press", async () => {
        const w = await world();
        const samFact = await w.childEntry('sam', 1);
        w.signer.asleep();
        const t = w.tab();
        const mum = await open(t.runtime, w.rows.mum);
        const h = { w, mum, signs: () => w.signer.count('sign_event', 4461) };
        await until(() => h.signs() === 1, "Mum's request, which holds the lane");
        await quiet(mum);
        const release = await mum.holdSessionFact();
        const issued = await issue(mum);
        // The signer answers Mum's batch (held) and the job's end frees the lane for the child pass that was turned away.
        w.signer.wake();
        await until(async () => (await mum.fathom().requestBatch())?.state === 'held', "Mum's batch is signed and standing aside");
        await mum.settled();
        await new Promise((next) => setTimeout(next, 300));
        await mum.settled();
        expect(issued.signal.aborted, "the child's batch reached the exchange and ended the ceremony").toBe(false);
        expect(h.signs(), "only Mum's batch has been asked for").toBe(1);
        expect(await w.stores.sam.meta(META.lastBatchAt)).toBeNull();
        release();
        await until(async () => (await w.stores.sam.meta(META.lastBatchAt)) !== null, "Sam's batch is saved after the hold");
        await until(() => mum.snapshot()!.ledger.facts.get(samFact.id)?.batchN != null, "the guardian sees Sam's fact confirmed");
        expect(h.signs(), "one request each, none repeated").toBe(2);
        await t.runtime.closeProfile();
        expect(w.errors).toEqual([]);
      }, 60_000);

      it("a guardian's child pass waits for the hold as a whole: the stopgap child lock is not moved into the database until the hold ends", async () => {
        const w = await world({ mumBatchedRecently: true });
        // The page is hidden, so the child pass has not run: the hold is in place before its first look, which is when `migrateChildLocks` would run.
        const t = w.tab({ visible: false });
        const mum = await open(t.runtime, w.rows.mum);
        await mum.settled();
        const vault = mum.snapshot()!.records.at(-1)!.vaults.find((v) => v.pubkey === w.people.sam.pubkey)!;
        const stopgap = childLocksName(vault.vaultId);
        await w.inner.mum.put(stopgap, new TextEncoder().encode('["stopgap"]'));
        const release = await mum.holdSessionFact();
        t.env.set({ visible: true });
        await mum.settled();
        await new Promise((next) => setTimeout(next, 300));
        await mum.settled();
        expect(await w.inner.mum.get(stopgap), 'the migration waits for the hold, as the rest of the pass does').not.toBeNull();
        expect(w.childOpens, 'no child session is opened during the hold').toEqual([]);
        release();
        await until(async () => (await w.inner.mum.get(stopgap)) === null, 'the stopgap is moved after the hold');
        await t.runtime.closeProfile();
        expect(w.errors).toEqual([]);
      }, 60_000);

      it('a signed item that cannot be saved is tried once in a session: after a real signer-only conversion, five ticks ask for nothing and say nothing', async () => {
        const w = await world({ mumBatchedRecently: true });
        const t = w.tab();
        const mum = await open(t.runtime, w.rows.mum);
        await mum.settled();
        const device = (await mum.withHost((host) => readDeviceKey(host.keyStore)))!.pubkey;
        const marked = await mum.fathom().save({ vaultOwner: w.rows.mum.person, tierName: 'family', content: { type: 'device', item: deviceItemId(device), op: 'edit', set: { signer_only: true } } });
        expect(marked.ok).toBe(true);
        // The conversion drops this device's keys and asks for its marker to be batched: the signer signs a template for the position the chain now reads, and the fact cannot be sealed.
        const outcome = await mum.withHost((host) => convertToSignerOnly(host, { confirm: async () => true }, 1, new AbortController().signal));
        expect(outcome).toEqual({ status: 'done' });
        await mum.settled();
        const core = mum.fathom(), signs = w.signer.count('sign_event', 4461);
        expect(signs, 'the conversion asked once').toBe(1);
        expect(await w.stores.mum.meta(META.lastBatchAt)).toBe(String(START_MS / 1000));
        const asked = vi.spyOn(core, 'requestBatch'), rounds = mum.state().scheduler.rounds;
        const seen: string[] = [];
        const off = mum.subscribe((s) => { const b = s.scheduler.waiting.filter((x) => x.what === 'batch').map((x) => x.reason).join(','); if (seen.at(-1) !== b) seen.push(b); });
        for (let i = 0; i < 5; i++) await nextTick(w, mum);
        await mum.settled();
        off();
        expect(mum.state().scheduler.rounds - rounds, 'the ticks ran their rounds').toBeGreaterThanOrEqual(5);
        expect(asked.mock.calls.length, 'a signed item that failed to save is not asked for every tick').toBe(0);
        expect(seen.filter((reason) => reason !== ''), 'no waiting state about the batch is published').toEqual([]);
        expect(w.signer.count('sign_event', 4461)).toBe(signs);
        asked.mockRestore();
        await t.runtime.closeProfile();
        expect(w.errors).toEqual([]);
      }, 60_000);

      it('a signed item whose event no longer verifies is tried once too: five ticks after the round that found it ask for nothing', async () => {
        const h = await batchOut({ mumBatchedRecently: true });
        const { w, t, mum } = h, core = mum.fathom();
        await quiet(mum);
        w.signer.wake();
        expect((await core.saveMany([{ vaultOwner: w.rows.mum.person, tierName: 'private', content: { type: 'entry', item: 'e'.repeat(32), op: 'create', set: { date: '2026-10-20', mode: 'write', text: 'one' } } }])).ok).toBe(true);
        const release = await mum.holdSessionFact(), recent = await h.lastBatch();
        expect((await core.requestBatch())?.state).toBe('held');
        // The signed event no longer verifies (the queue is sealed in the store, so this is a stand-in at the check), and the fact cannot be built from it.
        const real = eventModule.verifySignedEvent;
        const damaged = vi.spyOn(eventModule, 'verifySignedEvent').mockImplementation((x, cache) => (cache === undefined && (x as { kind?: number } | null)?.kind === 4461 ? null : real(x, cache)));
        try {
          release();
          await mum.settled();
          const asked = vi.spyOn(core, 'requestBatch'), rounds = mum.state().scheduler.rounds;
          for (let i = 0; i < 5; i++) await nextTick(w, mum);
          await mum.settled();
          expect(mum.state().scheduler.rounds - rounds).toBeGreaterThanOrEqual(5);
          expect(asked.mock.calls.length).toBe(0);
          expect(await h.lastBatch()).toBe(recent);
          asked.mockRestore();
        } finally { damaged.mockRestore(); }
        await t.runtime.closeProfile();
      }, 60_000);

      it('a save refused once and later allowed: not tried again in that session, and it lands on the next session\'s first round with no new request', async () => {
        const h = await batchOut({ mumBatchedRecently: true });
        const { w, t, mum } = h, core = mum.fathom();
        await mum.settled();
        w.signer.wake();
        const saved = await core.saveMany([{ vaultOwner: w.rows.mum.person, tierName: 'private', content: { type: 'entry', item: 'b'.repeat(32), op: 'create', set: { date: '2026-10-20', mode: 'write', text: 'one' } } }]);
        expect(saved.ok).toBe(true);
        const recent = await h.lastBatch(), real = savePipeline.saveMany;
        // The ledger refuses the batch fact once (a stand-in for a refusal that is not the person's to fix), and then lets it through.
        let refuse = true;
        const stand = vi.spyOn(savePipeline, 'saveMany').mockImplementation(async (reqs, ...rest) => (refuse && reqs[0]?.content.type === 'batch' ? { ok: false, reason: 'refused', detail: 'would-unaccept-own' } : real(reqs, ...rest)));
        expect((await core.requestBatch())?.state, 'the first try is refused').toBe('signed');
        expect(await h.lastBatch()).toBe(recent);
        refuse = false;
        const asked = vi.spyOn(core, 'requestBatch');
        for (let i = 0; i < 3; i++) await nextTick(w, mum);
        await mum.settled();
        expect(asked.mock.calls.length, 'allowed now, but the session does not try it again').toBe(0);
        expect(await h.lastBatch()).toBe(recent);
        asked.mockRestore();
        await t.runtime.closeProfile();
        const next = w.tab();
        const again = await open(next.runtime, w.rows.mum);
        await until(async () => (await h.lastBatch()) !== recent, "the next session's first round saves it");
        expect(again.snapshot()!.ledger.chainFor(w.rows.mum.device, w.rows.mum.person).length).toBe(h.from + 1);
        expect(h.signs(), 'the person is not asked again').toBe(1);
        stand.mockRestore();
        await next.runtime.closeProfile();
      }, 60_000);

      it('a hold let go twice counts once: the next hold still holds (a release that is not idempotent leaves the count at -1)', async () => {
        const h = await batchOut();
        const { t, mum } = h;
        await until(() => h.signs() === 1, 'the first request');
        await quiet(mum);
        const first = await mum.holdSessionFact();
        first();
        first();
        const second = await mum.holdSessionFact();
        const issued = await issue(mum);
        await answered(h); // throws if the batch was saved
        expect(issued.signal.aborted).toBe(false);
        expect(await h.lastBatch()).toBeNull();
        second();
        await until(async () => (await h.lastBatch()) !== null, 'the batch is saved after the hold');
        await t.runtime.closeProfile();
      });

      it('the count is up before the wait is over: a batch save queued behind the wait is held even when the lock goes to it before the wait\'s caller resumes', async () => {
        const h = await batchOut();
        const { w, t, mum } = h;
        await until(() => h.signs() === 1, 'the first request');
        await quiet(mum);
        // Web Locks do not promise that the caller of a finished lock resumes before the next waiter is granted; in-process locks happen to. Here the caller resumes a whole turn late.
        const real = w.locks.withLock.bind(w.locks), names: string[] = [];
        w.locks.withLock = (async (name: string, fn: () => Promise<unknown>) => {
          names.push(name);
          try { return await real(name, fn as never); } finally { await setImmediate(); }
        }) as never;
        await mum.fathom().writeQueuePassed();
        const writeLock = names[0]!;
        let letGo = (): void => undefined;
        const blocker = real(writeLock, () => new Promise<void>((open) => { letGo = open; }));
        const hold = mum.holdSessionFact(); // its wait queues behind the blocker
        await new Promise((next) => setTimeout(next, 20));
        w.signer.wake(); // the answer's save queues behind the wait
        await new Promise((next) => setTimeout(next, 100));
        letGo();
        await blocker;
        const release = await hold;
        await mum.settled();
        expect(await h.lastBatch(), 'the batch was saved inside the hold').toBeNull();
        w.locks.withLock = real as never;
        release();
        await until(async () => (await h.lastBatch()) !== null, 'the batch is saved after the hold');
        await t.runtime.closeProfile();
      });

      it('a template built during a hold, after the ceremony\'s own facts, covers them; the batch after it starts where that one ended and nothing is left out', async () => {
        const h = await batchOut({ mumBatchedRecently: true });
        const { w, t, mum } = h, core = mum.fathom();
        await mum.settled();
        w.signer.wake();
        const entry = (n: number) => ({ vaultOwner: w.rows.mum.person, tierName: 'private' as const, content: { type: 'entry' as const, item: n.toString(16).padStart(32, 'c'), op: 'create' as const, set: { date: '2026-10-20', mode: 'write', text: `e${n}` } } });
        expect((await core.saveMany([entry(1)])).ok).toBe(true);
        const own = () => [...mum.snapshot()!.ledger.facts.values()].filter((f) => f.author === w.rows.mum.device && f.content.type !== 'batch');
        const earlier = new Set(own().map((f) => f.id));
        const release = await mum.holdSessionFact();
        const issued = await issue(mum);
        vi.stubGlobal('IDBKeyRange', IDBKeyRange);
        const side = deviceSetupTargetSide(w.s, w.clock, w.locks);
        const target = await side.target(issued.qr); target.keys.lock();
        const candidate = await core.acceptDeviceSetupSourceHello(target.original.wire);
        if (candidate.kind !== 'candidate') throw new Error(`no candidate: ${JSON.stringify(candidate)}`);
        const bound = await core.confirmDeviceSetupSource(candidate.candidate);
        if (bound.kind !== 'bound') throw new Error(`not bound: ${JSON.stringify(bound)}`);
        const ceremony = own().filter((f) => !earlier.has(f.id) && f.content.type !== 'entry');
        expect(ceremony.length, 'the ceremony wrote its own facts').toBeGreaterThan(0);
        // Built now, after them: held, and the batch is not in the ledger.
        expect((await core.requestBatch())?.state).toBe('held');
        expect(h.added()).toBe(0);
        release();
        await until(() => h.added() === 1, 'the batch is saved after the hold');
        const first = h.from + 1;
        for (const f of own().filter((x) => !earlier.has(x.id))) expect(f.batchN, `${f.content.type} is confirmed by the first batch`).toBe(first);
        // The next batch starts where this one ended.
        expect((await core.saveMany([entry(2)])).ok).toBe(true);
        expect((await core.requestBatch())?.state).toBe('signed');
        await until(() => h.added() === 2, 'the next batch is saved');
        for (const f of own()) expect(f.batchN, `${f.content.type} is confirmed`).not.toBeNull();
        expect(own().filter((f) => f.batchN === first + 1).length, 'the second batch has only the later fact').toBe(1);
        await t.runtime.closeProfile();
        await side.closeTarget();
        vi.unstubAllGlobals();
        expect(w.errors).toEqual([]);
      }, 60_000);

      it('a core swapped in during a hold is held too: a read-only tab that holds, then becomes the writer, saves no batch until the hold ends', async () => {
        const w = await world({ mumBatchedRecently: true });
        const a = w.tab(), b = w.tab();
        await open(a.runtime, w.rows.mum);
        const mumB = await open(b.runtime, w.rows.mum);
        expect(mumB.state().readOnly).toBe(true);
        const readOnlyCore = mumB.fathom(), release = await mumB.holdSessionFact();
        await a.runtime.closeProfile();
        await until(() => !mumB.state().readOnly, 'the second tab becomes the writer');
        const core = mumB.fathom();
        expect(core, 'a new core').not.toBe(readOnlyCore);
        await quiet(mumB);
        const recent = await w.stores.mum.meta(META.lastBatchAt);
        expect((await core.saveMany([{ vaultOwner: w.rows.mum.person, tierName: 'private', content: { type: 'entry', item: 'd'.repeat(32), op: 'create', set: { date: '2026-10-20', mode: 'write', text: 'one' } } }])).ok).toBe(true);
        await until(async () => { try { return (await core.requestBatch())?.state === 'held'; } catch { return false; } }, 'it is signed and standing aside');
        expect(await w.stores.mum.meta(META.lastBatchAt)).toBe(recent);
        release();
        await until(async () => (await core.requestBatch())?.state === 'signed' || (await w.stores.mum.meta(META.lastBatchAt)) !== recent, 'the batch is saved after the hold');
        await b.runtime.closeProfile();
      }, 60_000);

      it('a batch save already in the write queue is waited for before the ceremony starts: its first look is not refused stale-scope', async () => {
        const w = await world();
        w.signer.asleep();
        const t = w.tab();
        const mum = await open(t.runtime, w.rows.mum);
        await until(() => w.signer.count('sign_event', 4461) === 1, 'the first request');
        await until(() => !mum.state().scheduler.busy, 'the round moves on');
        const store = w.stores.mum, commit = store.commit.bind(store);
        let letGo = (): void => undefined;
        const gate = new Promise<void>((open) => { letGo = open; });
        const inCommit = new Promise<void>((entered) => {
          vi.spyOn(store, 'commit').mockImplementation(async (write) => { if (write.meta && META.lastBatchAt in write.meta) { entered(); await gate; } return commit(write); });
        });
        w.signer.wake();
        await inCommit;
        // As the set-up does: the hold, then the first look. The look pins the snapshot before it queues for the write lock (device-setup-source-entry.ts).
        const look = mum.holdSessionFact().then(async (release) => { const result = await mum.fathom().inspectDeviceSetupSourcePreparations(); release(); return result; });
        await new Promise((next) => setTimeout(next, 20));
        letGo();
        expect(await look).toEqual({ kind: 'preparations', items: [] });
        vi.restoreAllMocks();
        await t.runtime.closeProfile();
      });

      it('a save already under way is waited for before the ceremony starts', async () => {
        const { w, t, mum } = await needing({ mumBatchedRecently: true });
        await mum.settled();
        const core = mum.fathom();
        const saveMany = core.saveMany.bind(core);
        let letGo = (): void => undefined;
        const started = new Promise<void>((entered) => {
          const gate = new Promise<void>((open) => { letGo = open; });
          vi.spyOn(core, 'saveMany').mockImplementation(async (...args) => { entered(); await gate; return saveMany(...args); });
        });
        await mum.pairAgain({ pair: async () => ({ signer: t.signer, bunkerUri: BUNKER }), checkAllowAlways: async () => undefined });
        await started;
        let held = false;
        const holding = mum.holdSessionFact().then((release) => { held = true; return release; });
        await new Promise((next) => setTimeout(next, 20));
        expect(held, 'the save has not landed').toBe(false);
        letGo();
        const release = await holding;
        expect(fold(mum, w)).not.toBe(SESSION_PUB);
        const issued = await issue(mum);
        await mum.settled();
        expect(issued.signal.aborted).toBe(false);
        release();
        vi.restoreAllMocks();
        await t.runtime.closeProfile();
      });
    });

    it('puts a new link in the place of one that is there when the person asks for that: the old one stays until then, and a failed attempt leaves it', async () => {
      const w = await world(), closed = closable(fakeSigner({ key: w.people.mum.key, clock: w.clock })), t = w.tab({ reconnect: async () => closed.signer });
      const mum = await open(t.runtime, w.rows.mum); await mum.ready(); await vi.waitFor(() => expect(mum.state().signer).toBe('connected'));
      const slots = async () => [await w.inner.mum.get(SIGNER_KEY_NAME), await w.inner.mum.get(SESSION_KEY_NAME)], old = await slots(); expect(old).not.toContain(null);
      expect(await mum.pairAgain({ pair: async () => { throw Object.assign(new Error('no answer'), { name: 'TimeoutError' }); }, checkAllowAlways: async () => undefined }, undefined, { replace: true })).toMatchObject({ ok: false, reason: 'pairing-failed' });
      expect({ slots: await slots(), closed: closed.closed(), signer: mum.state().signer }).toEqual({ slots: old, closed: 0, signer: 'connected' });
      let client = '', during: unknown = null; const next = closable(fakeSigner({ key: w.people.mum.key, clock: w.clock }));
      expect(await mum.pairAgain({ pair: async (key) => { client = key.pubkey; during = await slots(); return { signer: next.signer, bunkerUri: BUNKER }; }, checkAllowAlways: async () => undefined }, undefined, { replace: true })).toEqual({ ok: true });
      expect(during).toEqual(old); expect(closed.closed()).toBe(1); expect(await readSignerConnection(w.inner.mum)).toMatchObject({ kind: 'connected', bunkerUri: BUNKER, client: { pubkey: client } }); expect(mum.state()).toMatchObject({ signer: 'connected', signerCleared: null });
      await t.runtime.closeProfile(); expect(next.closed()).toBe(1);
    });

    it('refused while connected, and from a read-only tab', async () => {
      const w = await world();
      const t = w.tab();
      const mum = await open(t.runtime, w.rows.mum);
      await mum.ready();
      await vi.waitFor(() => expect(mum.state().signer).toBe('connected'));
      const never = { pair: async () => { throw new Error('must not pair'); }, checkAllowAlways: async () => undefined };
      expect(await mum.pairAgain(never)).toEqual({ ok: false, reason: 'not-needed' });
      const t2 = w.tab();
      const reader = await open(t2.runtime, w.rows.mum);
      await reader.ready();
      expect(reader.state().readOnly).toBe(true);
      expect(await reader.pairAgain(never)).toEqual({ ok: false, reason: 'not-writer' });
      await t2.runtime.closeProfile();
      await t.runtime.closeProfile();
    });
  });

  it('clears stored credentials only when they are corrupt or the signer answers with a different key', async () => {
    const w = await world();
    await w.inner.mum.put(SIGNER_KEY_NAME, utf8('not a bunker uri'));
    const t = w.tab();
    const mum = await open(t.runtime, w.rows.mum);
    await mum.ready();
    expect(mum.state()).toMatchObject({ signer: 'none', signerCleared: 'corrupt' });
    expect(await w.inner.mum.get(SIGNER_KEY_NAME)).toBeNull();
    await t.runtime.closeProfile();

    await w.inner.mum.put(SIGNER_KEY_NAME, utf8(BUNKER));
    const other = fakeSigner({ key: w.people.dad.key, clock: w.clock });
    const t2 = w.tab({ reconnect: async () => other });
    const mum2 = await open(t2.runtime, w.rows.mum);
    await mum2.ready();
    expect(mum2.state()).toMatchObject({ signer: 'none', signerCleared: 'different-signer' });
    expect(await w.inner.mum.get(SIGNER_KEY_NAME)).toBeNull();
    expect(other.count()).toBe(0);
    await t2.runtime.closeProfile();
  });
});

describe('two tabs: one writer per profile (spec 05 §4)', () => {
  it('the second tab is read-only, takes over when the first announces its close, and an editor open defers it ("never mid-entry")', async () => {
    const w = await world({ mumBatchedRecently: true });
    const a = w.tab();
    const b = w.tab();
    const mumA = await open(a.runtime, w.rows.mum);
    const mumB = await open(b.runtime, w.rows.mum);
    expect(mumA.state().readOnly).toBe(false);
    expect(mumB.state().readOnly).toBe(true);
    expect(mumB.fathom().writable).toBe(false);
    const refused = await mumB.fathom().save({ vaultOwner: w.people.mum.pubkey, tierName: 'private', content: { type: 'entry', item: item(1), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'x' } } });
    expect(refused).toMatchObject({ ok: false, reason: 'not-writer' });
    // A read-only tab talks to no signer (the writer tab does).
    expect(mumB.state().signer).toBe('none');

    const editorDone = mumB.beginEditing();
    expect(mumB.state().editing).toBe(true);
    await a.runtime.closeProfile(); // announces on the channel
    expect(a.channel.posted.filter((m) => m.type === 'writer-closed' && m.profile === w.rows.mum.id)).toEqual([{ type: 'writer-closed', profile: w.rows.mum.id }]);
    for (let i = 0; i < 50; i++) await Promise.resolve();
    await w.clock.advance(WRITER_RETRY_MS * 3);
    expect(mumB.state().readOnly).toBe(true); // an editor is open: the swap waits

    const staleFathom = mumB.fathom();
    const promotedSeen: unknown[] = [];
    mumB.subscribeSnapshot((x) => promotedSeen.push(x));
    editorDone();
    await until(() => !mumB.state().readOnly, 'the second tab becomes the writer');
    expect(mumB.fathom()).not.toBe(staleFathom);
    expect(mumB.fathom().writable).toBe(true);
    // Review L6: subscribers are told the new session's snapshot at the swap, not only at its next commit (core's `subscribe` never calls at once).
    expect(promotedSeen.at(0)).toBe(mumB.snapshot());
    const saved = await mumB.fathom().save({ vaultOwner: w.people.mum.pubkey, tierName: 'private', content: { type: 'entry', item: item(1), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'x' } } });
    expect(saved.ok).toBe(true);
    // Snapshot subscribers survive the swap.
    const seen: unknown[] = [];
    mumB.subscribeSnapshot((x) => seen.push(x));
    await mumB.fathom().save({ vaultOwner: w.people.mum.pubkey, tierName: 'private', content: { type: 'entry', item: item(2), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'y' } } });
    expect(seen.length).toBeGreaterThan(0);
    await b.runtime.closeProfile();
    expect(w.errors).toEqual([]);
  });

  it('takes over at once on the writer\'s announcement, with no timer', async () => {
    const w = await world({ mumBatchedRecently: true });
    const a = w.tab();
    const b = w.tab();
    await open(a.runtime, w.rows.mum);
    const mumB = await open(b.runtime, w.rows.mum);
    expect(mumB.state().readOnly).toBe(true);
    await a.runtime.closeProfile();
    await until(() => !mumB.state().readOnly, 'the announcement is enough');
    expect(mumB.fathom().writable).toBe(true);
    await b.runtime.closeProfile();
    expect(w.errors).toEqual([]);
  });

  it('a read-only tab of a profile whose re-key is under way does not become its writer (spec 15 §4 "the old profile can\'t be opened"; M2 final review L5)', async () => {
    const w = await world({ mumBatchedRecently: true });
    const a = w.tab();
    const b = w.tab();
    await open(a.runtime, w.rows.mum);
    const mumB = await open(b.runtime, w.rows.mum);
    expect(mumB.state().readOnly).toBe(true);
    // A re-key of Mum's profile begins (its new row carries the old profile's id), then the writer tab closes between two runs of it.
    await w.db.addProfile({
      id: 'cd'.repeat(16),
      person: w.rows.mum.person,
      device: 'ef'.repeat(32),
      role: 'guardian',
      name: 'Mum',
      colour: 'teal',
      lock: 'none',
      lockRequired: false,
      setup: { v: 1, seq: 0, state: 'usedBefore', rekey: { step: 'importing', oldId: w.rows.mum.id, oldDevice: w.rows.mum.device } },
      createdAt: 1,
    });
    await a.runtime.closeProfile();
    for (let i = 0; i < 50; i++) await Promise.resolve();
    await w.clock.advance(WRITER_RETRY_MS * 3);
    for (let i = 0; i < 50; i++) await Promise.resolve();
    expect(mumB.state().readOnly).toBe(true);
    await b.runtime.closeProfile();
    expect(w.errors).toEqual([]);
  });

  it.each([false, true])('resumes one pending promotion after discarded-session cleanup without spinning on another writer (busy=%s)', async busy => {
    const w = await world({ mumBatchedRecently: true }), a = w.tab(), b = w.tab();
    let openGate!: () => void, gate: Promise<void> | null = null, reached = false;
    let releaseClose!: () => void, enterClose!: () => void;
    const closing = new Promise<void>(done => { enterClose = done; }), closeGate = new Promise<void>(done => { releaseClose = done; });
    const realStore = b.ports.openStore;
    b.ports.openStore = async dev => new Proxy(await realStore(dev), {
      get(target, key) {
        const method: unknown = Reflect.get(target, key);
        if (key === 'readAll' && typeof method === 'function') return async () => { if (gate !== null) { reached = true; await gate; } return method.call(target); };
        return typeof method === 'function' ? method.bind(target) : method;
      },
    });
    const actual = sessionCore.openFathom; let armed = false, blockNextClose = true, promotionOpens = 0, followupProbes = 0;
    const competing = { held: null as Awaited<ReturnType<typeof w.locks.tryHold>> }, hold = w.locks.tryHold.bind(w.locks);
    const holding = vi.spyOn(w.locks, 'tryHold').mockImplementation(async name => { if (competing.held && name === writerLockName(w.rows.mum.device)) followupProbes++; return hold(name); });
    const opening = vi.spyOn(sessionCore, 'openFathom').mockImplementation(async deps => {
      const f = await actual(deps);
      if (armed && deps.device.pubkey === w.rows.mum.device) {
        promotionOpens++;
        if (blockNextClose) { blockNextClose = false; const close = f.close.bind(f); f.close = async () => { enterClose(); await closeGate; await close(); if (busy) competing.held = await hold(writerLockName(w.rows.mum.device)); }; }
      }
      return f;
    });
    const rt = createRuntime(b.ports);
    try {
      await open(a.runtime, w.rows.mum); const mumB = await open(rt, w.rows.mum); expect(mumB.state().readOnly).toBe(true); const originalCore = mumB.fathom();
      gate = new Promise<void>(done => { openGate = done; }); armed = true;
      const now = w.clock.nowSeconds(); await a.runtime.closeProfile(); await until(() => reached, 'the promotion is reading the database');
      const done = mumB.beginEditing(); openGate(); gate = null;
      await closing; expect(mumB.state().readOnly).toBe(true); expect(promotionOpens).toBe(1);
      done(); expect(mumB.state().readOnly).toBe(true); releaseClose();
      if (busy) {
        await until(() => mumB.fathom() !== originalCore, 'one follow-up refreshes the stale read-only view'); await setImmediate();
        expect(followupProbes).toBe(2); expect(mumB.state().readOnly).toBe(true); expect(promotionOpens).toBe(2);
        competing.held!.release(); competing.held = null; b.env.emit('visible');
      }
      await until(() => !mumB.state().readOnly, 'the swap after the editor closes');
      expect(promotionOpens).toBe(busy ? 3 : 2); expect(w.clock.nowSeconds()).toBe(now); expect(w.errors).toEqual([]);
    } finally { openGate?.(); releaseClose(); opening.mockRestore(); competing.held?.release(); holding.mockRestore(); await rt.closeProfile(); await a.runtime.closeProfile(); }
  });

  it('without a message (a crashed tab) it retries every 5 s, only while visible, and asks the lock before it reads the database', async () => {
    const w = await world({ mumBatchedRecently: true });
    // The first tab's lock is held directly, as a crashed tab's would be until the browser frees it.
    const crashed = await w.locks.tryHold(writerLockName(w.rows.mum.device));
    const b = w.tab();
    const mumB = await open(b.runtime, w.rows.mum);
    expect(mumB.state().readOnly).toBe(true);
    let tries = 0;
    const origTry = w.locks.tryHold;
    w.locks.tryHold = async (name) => {
      if (name === writerLockName(w.rows.mum.device)) tries++;
      return origTry(name);
    };
    await w.clock.advance(WRITER_RETRY_MS);
    await w.clock.advance(WRITER_RETRY_MS);
    expect(tries).toBe(2);
    expect(mumB.state().readOnly).toBe(true);
    b.env.set({ visible: false });
    await w.clock.advance(WRITER_RETRY_MS * 4);
    expect(tries).toBe(2); // hidden: no retry
    crashed!.release();
    b.env.set({ visible: true });
    await until(() => !mumB.state().readOnly, 'takes over when visible again');
    await b.runtime.closeProfile();
    expect(w.errors).toEqual([]);
  });
});

describe('the scheduler on a profile (spec 03 §3, 02 §2)', () => {
  const unbatched = (w: Awaited<ReturnType<typeof world>>) => w.stores.mum;

  it('asks for a batch at open when one is due, silently, and the facts become confirmed', async () => {
    const w = await world();
    const t = w.tab();
    const mum = await open(t.runtime, w.rows.mum);
    await mum.ready();
    await mum.settled();
    expect(w.signer.count('sign_event', 4461)).toBe(1);
    const chain = mum.snapshot()!.ledger.chainFor(w.s.fx.devices.mumPhone.pubkey, w.people.mum.pubkey);
    expect(chain.length).toBeGreaterThanOrEqual(1);
    expect(mum.state().scheduler.waiting).toEqual([]);
    expect(await unbatched(w).meta(META.lastBatchAt)).toBe(String(w.clock.nowSeconds()));
    await t.runtime.closeProfile();
    expect(w.errors).toEqual([]);
  });

  it('with an asleep signer it neither stacks nor counts attempts, and a late answer is accepted', async () => {
    const w = await world();
    w.signer.asleep();
    const t = w.tab();
    const mum = await open(t.runtime, w.rows.mum);
    await until(() => w.signer.count('sign_event', 4461) === 1, 'the first request');
    // 15 §3 Sessions: background work never waits on the signer lane. The request is out, and the round has moved on with the batch shown as waiting.
    await until(() => !mum.state().scheduler.busy, 'the round moves on'); // settled() would wait for the signer
    expect(mum.state().scheduler).toMatchObject({ busy: false, waiting: [{ what: 'batch', reason: 'signer-asleep' }] });
    // Twenty triggers and several 30 s ticks while the request is out: nothing more is asked.
    for (let i = 0; i < 10; i++) t.env.emit('focus');
    for (let i = 0; i < 10; i++) t.env.emit('online');
    for (let i = 0; i < 5; i++) await w.clock.advance(TICK_MS);
    expect(w.signer.count('sign_event', 4461)).toBe(1);
    expect(w.signer.count()).toBe(1);
    // The signer wakes and answers the one request: the late answer is saved as the batch.
    const lastBefore = await w.stores.mum.meta(META.lastBatchAt);
    expect(lastBefore).toBeNull();
    w.signer.wake();
    await mum.settled();
    expect(w.signer.count('sign_event', 4461)).toBe(1);
    expect(await w.stores.mum.meta(META.lastBatchAt)).not.toBeNull();
    expect(mum.state().scheduler.waiting).toEqual([]);
    await t.runtime.closeProfile();
  });

  it('after the signer window the same request goes again, and nothing in between (a timeout leaves it waiting)', async () => {
    const w = await world();
    w.signer.asleep();
    const t = w.tab();
    const mum = await open(t.runtime, w.rows.mum);
    await until(() => w.signer.count('sign_event', 4461) === 1);
    await w.clock.advance(300_000); // the signer's own 5-minute cap: TimeoutError, the request stays waiting
    await until(() => mum.state().scheduler.waiting.some((x) => x.what === 'batch'), 'waiting state');
    expect(mum.state().scheduler.waiting).toMatchObject([{ what: 'batch', reason: 'signer-asleep' }]);
    // Past the window the byte-identical template is sent again, once.
    await until(() => w.signer.count('sign_event', 4461) === 2, 'the resend');
    expect(w.signer.count('sign_event', 4461)).toBe(2);
    w.signer.wake();
    await mum.settled();
    expect(mum.state().scheduler.waiting).toEqual([]);
    await t.runtime.closeProfile();
  });

  it('shows a refusal once, does not retry it, and retries only when the person asks (03 §3)', async () => {
    let allow = false;
    const w = await world({ signer: { approve: () => allow } });
    const t = w.tab();
    const mum = await open(t.runtime, w.rows.mum);
    await mum.settled();
    expect(w.signer.count('sign_event', 4461)).toBe(1);
    expect(mum.state().scheduler.waiting).toMatchObject([{ what: 'batch', reason: 'signer-refused' }]);
    for (let i = 0; i < 3; i++) t.env.emit('focus');
    await w.clock.advance(TICK_MS * 3);
    await mum.settled();
    expect(w.signer.count('sign_event', 4461)).toBe(1);
    allow = true;
    mum.retry();
    await mum.settled();
    expect(w.signer.count('sign_event', 4461)).toBe(2);
    expect(mum.state().scheduler.waiting).toEqual([]);
    await t.runtime.closeProfile();
  });

  it('waits while offline and asks when the connection returns', async () => {
    const w = await world();
    const t = w.tab({ online: false });
    const mum = await open(t.runtime, w.rows.mum);
    await mum.settled();
    expect(w.signer.count()).toBe(0);
    expect(mum.state().scheduler.offline).toBe(true);
    expect(mum.state().scheduler.waiting.map((x) => [x.what, x.reason])).toContainEqual(['batch', 'offline']);
    t.env.set({ online: true });
    await mum.settled();
    expect(w.signer.count('sign_event', 4461)).toBe(1);
    expect(mum.state().scheduler.waiting).toEqual([]);
    await t.runtime.closeProfile();
  });

  it('retries pending work (self-binding, recovery and first run use this) until it is done, and a refusal waits for the person', async () => {
    const w = await world({ mumBatchedRecently: true });
    const t = w.tab();
    const mum = await open(t.runtime, w.rows.mum);
    await mum.settled();
    const outcomes: PendingOutcome[] = [{ status: 'waiting', cause: 'signer' }, { status: 'waiting', cause: 'signer' }, { status: 'done' }];
    let runs = 0;
    mum.addPending('first-run', async () => outcomes[runs++]!);
    for (let i = 0; i < 4; i++) {
      t.env.emit('focus');
      await mum.settled();
    }
    expect(runs).toBe(3);
    expect(mum.state().scheduler.waiting).toEqual([]);

    let refusals = 0, rearmed = 0;
    // Review G1-01: only the press re-arms the refused recovery items (core `retryRefusedSigning`), before the work runs again.
    const core = mum.fathom(), rearm = core.retryRefusedSigning.bind(core);
    const finishing: (boolean | undefined)[] = [];
    core.retryRefusedSigning = async (signer, more) => { rearmed++; finishing.push(more); await rearm(signer, more); };
    mum.addPending('recover', async () => (refusals++, { status: 'refused', detail: `signer-refused after ${rearmed}` }));
    for (let i = 0; i < 3; i++) {
      t.env.emit('focus');
      await mum.settled();
    }
    expect(refusals).toBe(1); expect(rearmed).toBe(0);
    expect(mum.state().scheduler.waiting).toMatchObject([{ what: 'recover', reason: 'signer-refused', detail: 'signer-refused after 0' }]);
    mum.retry();
    await mum.settled();
    expect(refusals).toBe(2); expect(rearmed).toBe(1);
    expect(mum.state().scheduler.waiting).toMatchObject([{ what: 'recover', detail: 'signer-refused after 1' }]);
    // While a restore isn't over, the press says so, so that what it signs besides is asked for again too (spec 03 §3).
    mum.setFinishingRestore(true); mum.retry(); await mum.settled(); mum.setFinishingRestore(false);
    expect(refusals).toBe(3); expect(finishing).toEqual([false, true]);
    await t.runtime.closeProfile();
  });
});

describe('a flow registered again while its last run is finishing', () => {
  // Storage: the record is accepted and the Storage screen offers the next change while the last run is still seeding. The new change's registration must not end on the old run's result.
  const held = () => { let open!: () => void; const gate = new Promise<void>((yes) => { open = yes; }); return { gate, open }; };

  it('runs the new registration after the old run ends, and does not take the old result as its own', async () => {
    const w = await world({ mumBatchedRecently: true }), t = w.tab(), mum = await open(t.runtime, w.rows.mum);
    await mum.settled();
    const first = held(); let firstRuns = 0, secondRuns = 0, secondStarted!: () => void;
    const started = new Promise<void>((yes) => { secondStarted = yes; });
    mum.addHostPending('flow', async () => { firstRuns++; await first.gate; return { status: 'done' }; });
    await vi.waitFor(() => expect(firstRuns).toBe(1));
    mum.addHostPending('flow', async () => { secondRuns++; secondStarted(); return { status: 'done' }; });
    mum.retry();
    await new Promise((yes) => setTimeout(yes, 50));
    expect(secondRuns).toBe(0); // never stacked over the run still holding the lane
    first.open();
    await started;
    await mum.settled();
    expect([firstRuns, secondRuns]).toEqual([1, 1]);
    expect(mum.state().scheduler.waiting).toEqual([]);
    await t.runtime.closeProfile();
  });

  it('does the same when the old run has ended but its result has not been taken yet', async () => {
    const w = await world({ mumBatchedRecently: true }), t = w.tab(), mum = await open(t.runtime, w.rows.mum);
    await mum.settled();
    let secondRuns = 0, ended!: () => void;
    const end = new Promise<void>((yes) => { ended = yes; });
    mum.addHostPending('flow', async () => { queueMicrotask(ended); return { status: 'done' }; });
    await end; // registered again in the gap between the old run's end and the round that takes its result
    mum.addHostPending('flow', async () => (secondRuns++, { status: 'done' }));
    await mum.settled();
    for (let i = 0; i < 2 && secondRuns === 0; i++) { t.env.emit('focus'); await mum.settled(); }
    expect(secondRuns).toBe(1);
    await t.runtime.closeProfile();
  });
});

describe("a guardian's child batch pass (spec 15 §3, 05 §4 quiet profiles)", () => {
  it('holds a fresh marked child row before escrow/key lookup even when the picker snapshot was ordinary', async () => {
    const w = await world({ mumBatchedRecently: true }), t = w.tab(), read = w.db.profile.bind(w.db);
    vi.spyOn(w.db, 'profile').mockImplementation(async id => {
      const row = await read(id); return id === w.rows.sam.id && row ? { ...row, deviceSetup: '11'.repeat(16) } : row;
    });
    const get = vi.spyOn(w.inner.mum, 'get');
    const mum = await open(t.runtime, w.rows.mum); await mum.settled();
    expect(w.childOpens.some(child => child.child.id === w.rows.sam.id)).toBe(false);
    expect(w.childOpens.some(child => child.child.id === w.rows.ada.id)).toBe(true);
    expect(get).not.toHaveBeenCalledWith(childProfileKeyName(w.rows.sam.id));
    await t.runtime.closeProfile();
  });

  it("confirms a child's facts with the guardian's signer while the child's profile has none, then closes the child's session", async () => {
    const w = await world({ mumBatchedRecently: true });
    const samFact = await w.childEntry('sam', 1);
    expect(await w.batchN('sam', samFact.id)).toBeNull();
    const t = w.tab();
    const mum = await open(t.runtime, w.rows.mum);
    // Mum publishes a family fact; the children's rows are waiting in the exchange.
    await mum.fathom().save({ vaultOwner: w.people.mum.pubkey, tierName: 'family', content: { type: 'entry', item: item(7), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'for the family' } } });
    await mum.settled();
    await until(async () => (await w.stores.sam.meta(META.lastBatchAt)) !== null, "Sam's batch is saved");
    expect(await w.batchN('sam', samFact.id)).not.toBeNull();
    await mum.settled();

    // The guardian's signer signed it; the child's profile never had a signer.
    expect(w.signer.count('sign_event', 4461)).toBe(1);
    expect(w.childOpens.map((c) => c.child.id).sort()).toEqual([w.rows.sam.id, w.rows.ada.id].sort());
    // The children's sessions are gone: each KeyStore is locked again, and the key bytes each was given are zeroed.
    for (const c of w.childOpens) {
      expect(c.keys.isLocked()).toBe(true);
      expect(c.profileKey.every((b) => b === 0)).toBe(true);
    }
    // The quiet profile was drained: Sam's cursor is at the head, and holds Mum's family fact without Sam having opened.
    const head = await w.db.head();
    expect((await w.db.profile(w.rows.sam.id))!.cursor).toBe(head);
    expect((await w.stores.sam.events()).some((e) => e.v === w.s.fx.vaults.mum.tiers.family && e.authored === false && e.kind === 4460)).toBe(true);
    // The batch fact reached the exchange, and the guardian's own profile sees Sam's fact confirmed.
    await until(() => mum.snapshot()!.ledger.facts.get(samFact.id)?.batchN != null, "the guardian sees Sam's fact confirmed");
    // Ada has nothing due: her session opened once to drain, asked for no signature.
    expect(w.signer.count()).toBe(1);
    await t.runtime.closeProfile();
    expect(w.errors).toEqual([]);
  });

  it("does not open a child's session again when nothing can have changed, and does when the child publishes", async () => {
    const w = await world({ mumBatchedRecently: true });
    const t = w.tab();
    const mum = await open(t.runtime, w.rows.mum);
    await mum.settled();
    const first = w.childOpens.length;
    expect(first).toBe(2); // one look at each child on open
    for (let i = 0; i < 4; i++) {
      t.env.emit('focus');
      await w.clock.advance(TICK_MS);
      await mum.settled();
    }
    expect(w.childOpens).toHaveLength(first);
    // Sam writes in his own profile (a new fact and a published counter): the next trigger looks at him.
    const samStore = w.stores.sam;
    const f = await w.openChild('sam');
    await f.save({ vaultOwner: w.people.sam.pubkey, tierName: 'own', content: { type: 'entry', item: item(3), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'new' } } });
    const { publishOwn } = await import('./exchange');
    await publishOwn(w.db, w.rows.sam, f, samStore);
    await f.close();
    t.env.emit('focus');
    await mum.settled();
    expect(w.childOpens.length).toBeGreaterThan(first);
    expect(w.signer.count('sign_event', 4461)).toBe(1);
    await t.runtime.closeProfile();
  });

  it('skips a child whose writer lock another tab holds, a hidden page, and a child the guardian holds no key for', async () => {
    const w = await world({ mumBatchedRecently: true });
    const heldSam = await w.locks.tryHold(writerLockName(w.rows.sam.device));
    await w.inner.mum.delete(childProfileKeyName(w.rows.ada.id));
    const t = w.tab({ visible: false });
    const mum = await open(t.runtime, w.rows.mum);
    await mum.settled();
    expect(w.childOpens).toEqual([]); // hidden: not in front
    t.env.set({ visible: true });
    await mum.settled();
    expect(w.childOpens).toEqual([]); // Sam's lock is held elsewhere, Ada's key is not here
    heldSam!.release();
    t.env.emit('focus');
    await mum.settled();
    expect(w.childOpens.map((c) => c.child.id)).toEqual([w.rows.sam.id]);
    const head = await w.db.head();
    await w.inner.mum.put(childProfileKeyName(w.rows.ada.id), w.escrow.ada!);
    expect(await w.db.head()).toBe(head); // Keeping escrow does not need exchange traffic.
    t.env.emit('focus');
    await mum.settled();
    expect(w.childOpens.map((c) => c.child.id)).toContain(w.rows.ada.id);
    await t.runtime.closeProfile();
    expect(w.errors).toEqual([]);
  });

  it("with an asleep signer the child's session is closed after its budget, the request stays waiting, and the next look resends the same template", async () => {
    const w = await world({ mumBatchedRecently: true });
    const samFact = await w.childEntry('sam', 1);
    w.signer.asleep();
    const t = w.tab();
    const mum = await open(t.runtime, w.rows.mum);
    await until(() => w.signer.count('sign_event', 4461) === 1, "the child's batch request");
    const samOpen = () => w.childOpens.find((c) => c.child.id === w.rows.sam.id)!;
    expect(samOpen().keys.isLocked()).toBe(false); // open while it waits, briefly
    await w.clock.advance(CHILD_BUDGET_MS);
    await mum.settled();
    expect(samOpen().keys.isLocked()).toBe(true);
    expect(mum.state().scheduler.waiting.map((x) => [x.what, x.reason, x.profile])).toContainEqual(['child-batch', 'signer-asleep', w.rows.sam.id]);
    expect(await w.batchN('sam', samFact.id)).toBeNull();
    // Inside the queue's window nothing is asked again; the abandoned wait released its lock, so nothing blocks the next look.
    for (let i = 0; i < 3; i++) await w.clock.advance(TICK_MS);
    await mum.settled();
    expect(w.signer.count('sign_event', 4461)).toBe(1);
    // After the window the same template goes again; the signer is awake. Its answer to the first send arrived late, after the budget gave up on
    // it, and the lane kept it (03 §3 a late answer to an earlier send is accepted): the resend is answered from it, so the signer is asked once.
    w.signer.wake();
    for (let i = 0; i < 12; i++) await nextTick(w, mum);
    await until(async () => (await w.stores.sam.meta(META.lastBatchAt)) !== null, 'the resend is recorded');
    expect(await w.batchN('sam', samFact.id)).not.toBeNull();
    expect(w.signer.count('sign_event', 4461)).toBe(1);
    await t.runtime.closeProfile();
    expect(w.errors).toEqual([]);
  });

  it("closing the guardian's profile while a child's session is open closes the child's session too", async () => {
    const w = await world({ mumBatchedRecently: true });
    await w.childEntry('sam', 1);
    w.signer.asleep();
    const t = w.tab();
    const mum = await open(t.runtime, w.rows.mum);
    await until(() => w.signer.count('sign_event', 4461) === 1);
    const samOpen = w.childOpens.find((c) => c.child.id === w.rows.sam.id)!;
    expect(samOpen.keys.isLocked()).toBe(false);
    await mum.close();
    expect(samOpen.keys.isLocked()).toBe(true);
    expect(samOpen.profileKey.every((b) => b === 0)).toBe(true);
    expect(w.keyStores.every((k) => k.isLocked())).toBe(true);
  });
});

describe('device key helpers', () => {
  it('round-trip, and refuse a value that is not 64 hex characters', async () => {
    const ks = memoryKeyStore();
    const w = await world();
    await writeDeviceKey(ks, w.s.fx.devices.mumPhone);
    expect((await readDeviceKey(ks))!.pubkey).toBe(w.s.fx.devices.mumPhone.pubkey);
    // Review L5: read from the bytes (no string copy of the secret); the same rules as before.
    for (const bad of ['abc', 'A'.repeat(64), 'g'.repeat(64), '0'.repeat(63), '0'.repeat(65), '0'.repeat(64)]) {
      await ks.put('device', utf8(bad));
      await expect(readDeviceKey(ks)).rejects.toMatchObject({ name: 'Corrupt' });
    }
    expect(await readDeviceKey(memoryKeyStore())).toBeNull();
  });
});

describe('closing the guardian wins over a child pass in flight (review H1; spec 15 §3 "ends at once ... child\'s lock released")', () => {
  type GateAt = 'openChildKeyStore' | 'openStore';
  it.each<GateAt>(['openChildKeyStore', 'openStore'])('close while %s is in flight: no unlocked child KeyStore, no key left, the child writer lock free', async (at) => {
    const w = await world({ mumBatchedRecently: true });
    const t = w.tab();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let reached = false;
    let calls = 0;
    const wrapped = t.ports[at] as (a: never) => Promise<unknown>;
    (t.ports as unknown as Record<string, unknown>)[at] = async (a: never) => {
      // The guardian's own openStore call is the first; the gate is on the first CHILD call.
      const isChild = at === 'openChildKeyStore' || ++calls > 1;
      if (isChild && !reached) {
        reached = true;
        await gate;
      }
      return wrapped(a);
    };
    const mum = await open(t.runtime, w.rows.mum);
    await until(() => reached, 'the child pass reached the gate');
    const closing = t.runtime.closeProfile();
    for (let i = 0; i < 50; i++) await Promise.resolve(); // close() gets as far as it can while the child's open is still in flight
    release();
    await closing;
    expect(mum.closed).toBe(true);
    for (let i = 0; i < 20; i++) await w.clock.advance(1000);
    for (let i = 0; i < 2000; i++) await Promise.resolve();
    expect(w.keyStores.every((k) => k.isLocked())).toBe(true);
    for (const c of w.childOpens) {
      expect(c.keys.isLocked()).toBe(true);
      expect(c.profileKey.every((b) => b === 0)).toBe(true);
    }
    for (const row of [w.rows.sam, w.rows.ada]) {
      const probe = await w.locks.tryHold(writerLockName(row.device));
      expect(probe, `the writer lock of ${row.device} is free`).not.toBeNull();
      probe?.release();
    }
    expect(w.errors).toEqual([]);
  });
});

describe('quiet and explicit child-session ownership', () => {
  it('defers a row whose explicit provisioning is pending before any escrow or child key access', async () => {
    const w = await world({ mumBatchedRecently: true });
    await w.inner.mum.delete(childProfileKeyName(w.rows.ada.id));
    await noteFlow(w.db, w.rows.mum.id, { kind: 'child-profile', step: 'rowed', profile: w.rows.sam.id, device: w.rows.sam.device, child: w.rows.sam.person, vault: null });
    const get = vi.spyOn(w.inner.mum, 'get');
    const t = w.tab();
    try {
      const mum = await open(t.runtime, w.rows.mum);
      await mum.settled();
      expect(get.mock.calls.some(([name]) => name === childProfileKeyName(w.rows.sam.id))).toBe(false);
      expect(w.childOpens).toEqual([]);
      await clearFlow(w.db, w.rows.mum.id, { kind: 'child-profile', profile: w.rows.sam.id });
      t.env.emit('focus');
      await mum.settled();
      expect(w.childOpens.map((child) => child.child.id)).toEqual([w.rows.sam.id]);
      await t.runtime.closeProfile();
      expect(w.errors).toEqual([]);
    } finally { get.mockRestore(); }
  });

  it('a delayed provisioning-metadata read never holds the child operation lease', async () => {
    const w = await world({ mumBatchedRecently: true });
    await w.db.removeProfile(w.rows.ada.id);
    await noteFlow(w.db, w.rows.mum.id, { kind: 'child-profile', step: 'rowed', profile: w.rows.sam.id, device: w.rows.sam.device, child: w.rows.sam.person, vault: null });
    const name = familyMakingKey(w.rows.mum.id), original = w.db.setting.bind(w.db);
    const stored = await original(name);
    let release!: (value: string | null) => void;
    w.db.setting = (key) => key === name ? new Promise((done) => { release = done; }) : original(key);
    const t = w.tab();
    const mum = await open(t.runtime, w.rows.mum);
    await until(() => !!release);
    const lease = await w.locks.tryHold(childSessionLockName(w.rows.sam.id));
    expect(lease).not.toBeNull();
    lease?.release();
    release(stored);
    await mum.settled();
    expect(w.childOpens).toEqual([]);
    await t.runtime.closeProfile();
    expect(w.errors).toEqual([]);
  });

  it('cannot unlock a child while an explicit operation owns its app lease, and retries after release', async () => {
    const w = await world({ mumBatchedRecently: true });
    await w.inner.mum.delete(childProfileKeyName(w.rows.ada.id));
    const lease = await w.locks.tryHold(childSessionLockName(w.rows.sam.id));
    expect(lease).not.toBeNull();
    const t = w.tab();
    const mum = await open(t.runtime, w.rows.mum);
    await mum.settled();
    expect(w.childOpens).toEqual([]);
    lease!.release();
    t.env.emit('focus');
    await mum.settled();
    expect(w.childOpens.map((child) => child.child.id)).toEqual([w.rows.sam.id]);
    await t.runtime.closeProfile();
    expect(w.errors).toEqual([]);
  });

  it('quiet ownership rejects an explicit unlock until cancellation has cleaned known resources', async () => {
    const w = await world({ mumBatchedRecently: true });
    await w.inner.mum.delete(childProfileKeyName(w.rows.ada.id));
    const t = w.tab(), originalOpen = t.ports.openStore;
    let release!: (value: Store) => void;
    let first = true;
    t.ports.openStore = (device) => {
      if (device === w.rows.sam.device && first) {
        first = false;
        return new Promise((done) => { release = done; });
      }
      return originalOpen(device);
    };
    const mum = await open(t.runtime, w.rows.mum);
    await until(() => !!release);
    const profileKey = w.escrow.sam!.slice(), fn = vi.fn(async () => true);
    try {
      const count = w.childOpens.length;
      expect(await withChildSession(t.ports, w.rows.sam, profileKey, null, fn)).toEqual({ ok: false, reason: 'busy' });
      expect(w.childOpens).toHaveLength(count);
      expect(fn).not.toHaveBeenCalled();
      t.env.set({ visible: false });
      await mum.settled();
      expect(await withChildSession(t.ports, w.rows.sam, profileKey, null, fn)).toEqual({ ok: true, value: true });
      expect(fn).toHaveBeenCalledOnce();
      const lateClose = vi.fn(async () => {});
      release({ ...w.stores.sam, close: lateClose });
      await until(() => lateClose.mock.calls.length === 1);
      await t.runtime.closeProfile();
      expect(w.errors).toEqual([]);
    } finally { profileKey.fill(0); }
  });
});

describe('quiet child family and accepted-record boundary', () => {
  it('skips an explicitly foreign registry family before reading escrow or opening the profile', async () => {
    const w = await world({ mumBatchedRecently: true });
    await w.inner.mum.delete(childProfileKeyName(w.rows.ada.id));
    await w.db.updateProfile(w.rows.sam.id, { familyId: '11'.repeat(16) });
    const get = vi.spyOn(w.inner.mum, 'get');
    const t = w.tab();
    try {
      await open(t.runtime, w.rows.mum);
      await t.runtime.current()!.settled();
      expect(get.mock.calls.some(([name]) => name === childProfileKeyName(w.rows.sam.id))).toBe(false);
      expect(w.childOpens.some((child) => child.child.id === w.rows.sam.id)).toBe(false);
      await t.runtime.closeProfile();
      expect(w.errors).toEqual([]);
    } finally { get.mockRestore(); }
  });

  it.each(['foreign', 'fork', 'newer', 'empty'] as const)('matching registry metadata cannot authorize grants or exchange work for an authoritative %s target', async (kind) => {
    const w = await world({ mumBatchedRecently: true });
    await w.inner.mum.delete(childProfileKeyName(w.rows.ada.id));
    await storeRoot(w.inner.mum, w.s.fx.vaults.sam.vaultId, w.s.fx.vaults.sam.root);
    await w.db.updateProfile(w.rows.sam.id, { familyId: w.s.fx.familyId, anchor: w.people.mum.pubkey });
    const foreignId = '11'.repeat(16);
    let records: VerifiedEvent[] = w.s.fx.recordEvents;
    if (kind === 'empty') records = [];
    else if (kind === 'foreign') records = records.map((record) => {
      const body = JSON.parse(record.content);
      body.family_id = foreignId;
      for (const child of body.children) child.links = [];
      return signDeterministic({ kind: 4464, created_at: record.created_at, tags: [], content: JSON.stringify(body) }, w.people.mum.key.secretKey);
    });
    else {
      const current = records.at(-1)!;
      const body = JSON.parse(current.content);
      body.guardians[0].name = 'Changed family record';
      if (kind === 'newer') body.version++;
      const changed = signDeterministic({ kind: 4464, created_at: current.created_at, tags: [], content: JSON.stringify(body) }, w.people.mum.key.secretKey);
      records = kind === 'newer' ? [...records, changed] : [records[0]!, changed];
    }
    await w.stores.sam.commit({ meta: await sealedMeta(w.inner.sam, {
      [META.familyId]: kind === 'foreign' ? foreignId : w.s.fx.familyId,
      [META.records]: JSON.stringify(records.map(wireJson)),
    }) });
    const probe = await w.openChild('sam');
    const target = probe.snapshot()?.records.at(-1);
    if (kind === 'empty') expect(target).toBeUndefined();
    else {
      expect(target?.eventId).toBe(records.at(-1)!.id);
      expect(target?.familyId).toBe(kind === 'foreign' ? foreignId : w.s.fx.familyId);
    }
    await probe.close();
    const put = vi.spyOn(w.inner.sam, 'put');
    const before = await w.db.profile(w.rows.sam.id);
    const t = w.tab();
    try {
      const mum = await open(t.runtime, w.rows.mum);
      await mum.settled();
      expect(put).not.toHaveBeenCalled();
      expect(await w.db.profile(w.rows.sam.id)).toMatchObject({ cursor: before!.cursor, published: before!.published });
      expect(w.signer.count()).toBe(0);
      await t.runtime.closeProfile();
      expect(w.errors).toEqual([]);
    } finally { put.mockRestore(); }
  });

  it('permits an older target head that belongs to the guardian accepted chain', async () => {
    const w = await world({ mumBatchedRecently: true });
    await w.inner.mum.delete(childProfileKeyName(w.rows.ada.id));
    await storeRoot(w.inner.mum, w.s.fx.vaults.sam.vaultId, w.s.fx.vaults.sam.root);
    await w.stores.sam.commit({ meta: await sealedMeta(w.inner.sam, { [META.records]: JSON.stringify([wireJson(w.s.fx.recordEvents[0]!)]) }) });
    const put = vi.spyOn(w.inner.sam, 'put');
    const t = w.tab();
    try {
      const mum = await open(t.runtime, w.rows.mum);
      await mum.settled();
      const vault = w.s.fx.vaults.sam;
      expect(put.mock.calls.some(([name]) => name === epochKeyName(vault.tiers.own!, epochId(1, vault.root)))).toBe(true);
      await t.runtime.closeProfile();
      expect(w.errors).toEqual([]);
    } finally { put.mockRestore(); }
  });
});

describe('quiet child opening cancellation owns provisional resources', () => {
  it.each(['close', 'hidden', 'budget'] as const)('%s cancels a nested core opening and wipes its device copies before the blocked read returns', async (why) => {
    const w = await world({ mumBatchedRecently: true });
    await w.inner.mum.delete(childProfileKeyName(w.rows.ada.id));
    const t = w.tab();
    const originalOpen = t.ports.openStore;
    const expectedKey = w.s.fx.devices.tabletSam.secretKey;
    const privateCopies: Uint8Array[] = [];
    const actualRead = keyNames.readDeviceKey;
    const read = vi.spyOn(keyNames, 'readDeviceKey').mockImplementation(async (keyStore) => {
      const value = await actualRead(keyStore);
      if (value?.pubkey === w.rows.sam.device) privateCopies.push(value.secretKey);
      return value;
    });
    const realSlice = Uint8Array.prototype.slice;
    const copy = vi.spyOn(Uint8Array.prototype, 'slice').mockImplementation(function (this: Uint8Array, start?: number, end?: number) {
      const result = realSlice.call(this, start, end);
      if (result.length === 32 && result.every((b, i) => b === expectedKey[i])) privateCopies.push(result);
      return result;
    });
    let reached = false;
    let release!: (value: string | null) => void;
    const close = vi.fn(async () => {});
    t.ports.openStore = async (device) => {
      const value = await originalOpen(device);
      if (device !== w.rows.sam.device) return value;
      return { ...value, close, meta: (name) => {
        // Metadata is opened first; by records loading core owns a private device copy.
        if (name === META.records && !reached) {
          reached = true;
          return new Promise((done) => { release = done; });
        }
        return value.meta(name);
      } };
    };
    try {
      const mum = await open(t.runtime, w.rows.mum);
      await until(() => reached, 'nested core records read');
      expect(privateCopies.length).toBeGreaterThanOrEqual(2); // runtime and nested core device arrays
      let closed: Promise<void> | undefined;
      if (why === 'close') closed = mum.close();
      else if (why === 'hidden') t.env.set({ visible: false });
      else await w.clock.advance(CHILD_BUDGET_MS);
      // No promise turns are needed to invalidate known arrays on hide/close.
      expect(privateCopies.every((key) => key.every((b) => b === 0))).toBe(true);
      expect(w.childOpens[0]!.keys.isLocked()).toBe(true);
      expect(w.childOpens[0]!.profileKey.every((b) => b === 0)).toBe(true);
      await mum.settled();
      await closed;
      expect(close).toHaveBeenCalledTimes(1);
      const hold = await w.locks.tryHold(writerLockName(w.rows.sam.device));
      expect(hold).not.toBeNull();
      hold?.release();
      expect(w.signer.count()).toBe(0);
      const before = (await w.stores.sam.events()).length;
      release(await w.stores.sam.meta(META.records));
      for (let i = 0; i < 100; i++) await Promise.resolve();
      expect((await w.stores.sam.events()).length).toBe(before);
      expect(close).toHaveBeenCalledTimes(1);
      await t.runtime.closeProfile();
      expect(w.errors).toEqual([]);
    } finally {
      copy.mockRestore();
      read.mockRestore();
    }
  });

  it('hiding abandons an escrow read, wipes its late bytes and never opens a child keystore', async () => {
    const w = await world({ mumBatchedRecently: true });
    await w.inner.mum.delete(childProfileKeyName(w.rows.ada.id));
    const t = w.tab();
    const get = w.inner.mum.get.bind(w.inner.mum);
    let release!: (value: Uint8Array | null) => void;
    w.inner.mum.get = (name) => name === childProfileKeyName(w.rows.sam.id)
      ? new Promise((done) => { release = done; }) : get(name);
    const mum = await open(t.runtime, w.rows.mum);
    await until(() => !!release);
    t.env.set({ visible: false });
    await mum.settled();
    expect(w.childOpens).toEqual([]);
    const late = w.escrow.sam!.slice();
    release(late);
    await until(() => late.every((b) => b === 0), 'late escrow bytes wiped');
    expect(w.childOpens).toEqual([]);
    await t.runtime.closeProfile();
    expect(w.errors).toEqual([]);
  });

  it.each(['close', 'hidden'] as const)('%s wipes a helper-held first root while its second root read is blocked', async (why) => {
    const w = await world({ mumBatchedRecently: true });
    await w.inner.mum.delete(childProfileKeyName(w.rows.ada.id));
    const vault = w.s.fx.vaults.sam, otherRoot = '22'.repeat(32);
    await storeRoot(w.inner.mum, vault.vaultId, vault.root);
    await storeRoot(w.inner.mum, vault.vaultId, otherRoot);
    const firstName = rootKeyName(vault.vaultId, rootFingerprint(vault.root));
    const secondName = rootKeyName(vault.vaultId, rootFingerprint(otherRoot));
    const t = w.tab();
    let armed = false;
    const originalChild = t.ports.openChildKeyStore;
    t.ports.openChildKeyStore = async (args) => { const value = await originalChild(args); armed = true; return value; };
    const originalGet = w.inner.mum.get.bind(w.inner.mum);
    let firstRoot: Uint8Array | null = null;
    let release!: (value: Uint8Array | null) => void;
    w.inner.mum.get = async (name) => {
      if (armed && name === secondName) return new Promise((done) => { release = done; });
      const value = await originalGet(name);
      if (armed && name === firstName) firstRoot = value;
      return value;
    };
    const mum = await open(t.runtime, w.rows.mum);
    await until(() => !!release);
    expect(firstRoot).not.toBeNull();
    expect(firstRoot!.some((b) => b !== 0)).toBe(true);
    const put = vi.spyOn(w.inner.sam, 'put');
    try {
      const closing = why === 'close' ? mum.close() : undefined;
      if (why === 'hidden') t.env.set({ visible: false });
      expect(firstRoot!.every((b) => b === 0)).toBe(true);
      await mum.settled();
      await closing;
      const late = fromHex(otherRoot, 32);
      release(late);
      await until(() => late.every((b) => b === 0));
      expect(put).not.toHaveBeenCalled();
      await t.runtime.closeProfile();
      expect(w.errors).toEqual([]);
    } finally { put.mockRestore(); }
  });

  it('an epoch-index wait cannot write into a newer session using the same cached child keystore', async () => {
    const w = await world({ mumBatchedRecently: true });
    await w.inner.mum.delete(childProfileKeyName(w.rows.ada.id));
    const vault = w.s.fx.vaults.sam, tier = vault.tiers.own!, epoch = epochId(1, vault.root);
    await storeRoot(w.inner.mum, vault.vaultId, vault.root);
    const t = w.tab();
    const cached = sessionKeys(w.inner.sam), keyStoreFor = t.ports.keyStoreFor;
    t.ports.keyStoreFor = (id) => id === w.rows.sam.id ? cached : keyStoreFor(id);
    let childUnlocked = false, deliveryPreflight = false;
    const originalChild = t.ports.openChildKeyStore;
    t.ports.openChildKeyStore = async (args) => {
      if (args.child.id !== w.rows.sam.id) return originalChild(args);
      await cached.unlockGrace(); childUnlocked = true;
      return cached;
    };
    const originalGet = cached.get.bind(cached), guardianGet = w.inner.mum.get.bind(w.inner.mum);
    const rootRead = vi.spyOn(w.inner.mum, 'get').mockImplementation(async name => {
      const value = await guardianGet(name);
      // The source root read follows the child's nested open and begins actual delivery.
      if (childUnlocked && name === rootKeyName(vault.vaultId, rootFingerprint(vault.root))) deliveryPreflight = true;
      return value;
    });
    const put = vi.spyOn(cached, 'put'); let blocked = false;
    let release!: (value: Uint8Array | null) => void;
    cached.get = (name) => {
      if (deliveryPreflight && !blocked && name === epochIndexName(tier)) {
        blocked = true;
        return new Promise((done) => { release = done; });
      }
      return originalGet(name);
    };
    const mum = await open(t.runtime, w.rows.mum);
    await until(() => !!release);
    expect(put.mock.calls.some(([name]) => name === epochKeyName(tier, epoch))).toBe(false);
    t.env.set({ visible: false });
    await mum.settled();
    await t.runtime.closeProfile();
    const sam = await open(t.runtime, w.rows.sam);
    const marker = JSON.stringify([epochId(99, vault.root)]);
    await w.inner.sam.put(epochIndexName(tier), utf8(marker));
    put.mockClear();
    try {
      release(null); // The abandoned index read must not replace the newer index.
      for (let i = 0; i < 100; i++) await Promise.resolve();
      expect(put).not.toHaveBeenCalled();
      const raw = await cached.get(epochIndexName(tier));
      expect(new TextDecoder().decode(raw!)).toBe(marker);
      raw?.fill(0);
      expect(t.runtime.current()).toBe(sam);
      expect(cached.isLocked()).toBe(false);
      await t.runtime.closeProfile();
      expect(w.errors).toEqual([]);
    } finally { put.mockRestore(); rootRead.mockRestore(); }
  });

  it('an abandoned exchange publish read cannot dispatch an append after the page hides', async () => {
    const w = await world({ mumBatchedRecently: true });
    await w.childEntry('sam', 1);
    await w.inner.mum.delete(childProfileKeyName(w.rows.ada.id));
    const t = w.tab({ online: false });
    const originalOpen = t.ports.openStore;
    let release!: () => void;
    const gate = new Promise<void>((done) => { release = done; });
    let reached = false;
    t.ports.openStore = async (device) => {
      const value = await originalOpen(device);
      if (device !== w.rows.sam.device) return value;
      return { ...value, events: async () => {
        const rows = await value.events();
        reached = true;
        await gate;
        return rows;
      } };
    };
    const mum = await open(t.runtime, w.rows.mum);
    await until(() => reached, 'the child exchange publication read');
    t.env.set({ visible: false });
    await mum.settled();
    const append = vi.spyOn(w.db, 'append');
    const before = await w.db.profile(w.rows.sam.id);
    try {
      release();
      for (let i = 0; i < 100; i++) await Promise.resolve();
      expect(append).not.toHaveBeenCalled();
      expect(await w.db.profile(w.rows.sam.id)).toEqual(before);
      await t.runtime.closeProfile();
      expect(w.errors).toEqual([]);
    } finally {
      append.mockRestore();
    }
  });

  it('a blocked child device-key read does not hold close, and its late secret is wiped', async () => {
    const w = await world({ mumBatchedRecently: true });
    await w.inner.mum.delete(childProfileKeyName(w.rows.ada.id));
    const t = w.tab();
    const actualRead = keyNames.readDeviceKey;
    let release!: (value: Awaited<ReturnType<typeof readDeviceKey>>) => void;
    let reads = 0;
    const read = vi.spyOn(keyNames, 'readDeviceKey').mockImplementation((keyStore) => {
      if (++reads === 2) return new Promise((done) => { release = done; });
      return actualRead(keyStore);
    });
    try {
      const mum = await open(t.runtime, w.rows.mum);
      await until(() => !!release);
      await t.runtime.closeProfile();
      expect(mum.closed).toBe(true);
      expect(w.childOpens[0]!.keys.isLocked()).toBe(true);
      expect(w.clock.nowSeconds()).toBe(START_MS / 1000);
      const late = w.s.fx.devices.tabletSam.secretKey.slice();
      release({ pubkey: w.rows.sam.device, secretKey: late });
      await until(() => late.every((b) => b === 0));
      expect(w.signer.count()).toBe(0);
      expect(w.errors).toEqual([]);
    } finally {
      read.mockRestore();
    }
  });

  it('locks the cached child keystore during blocked unlock and a late result cannot relock a newer child session', async () => {
    const w = await world({ mumBatchedRecently: true });
    const t = w.tab();
    const cached = sessionKeys(w.inner.sam);
    const keyStoreFor = t.ports.keyStoreFor;
    t.ports.keyStoreFor = (id) => id === w.rows.sam.id ? cached : keyStoreFor(id);
    let release!: (value: typeof cached) => void;
    let escrow: Uint8Array | undefined;
    const originalChild = t.ports.openChildKeyStore;
    t.ports.openChildKeyStore = ({ child, profileKey }) => {
      if (child.id !== w.rows.sam.id) return originalChild({ child, profileKey });
      escrow = profileKey;
      // Model the adapter having opened its cached object before a delayed return.
      void cached.unlockGrace();
      return new Promise((done) => { release = done; });
    };
    const mum = await open(t.runtime, w.rows.mum);
    await until(() => !!release);
    expect(cached.isLocked()).toBe(false);
    t.env.set({ visible: false });
    expect(cached.isLocked()).toBe(true);
    expect(escrow!.every((b) => b === 0)).toBe(true);
    await mum.settled();
    await t.runtime.closeProfile();
    const sam = await open(t.runtime, w.rows.sam);
    const locksBefore = cached.locksCalled;
    release(cached);
    for (let i = 0; i < 100; i++) await Promise.resolve();
    expect(cached.isLocked()).toBe(false);
    expect(cached.locksCalled).toBe(locksBefore);
    expect(t.runtime.current()).toBe(sam);
    await t.runtime.closeProfile();
    expect(w.errors).toEqual([]);
  });

  it('a late child store closes its own handle without reading it or closing a replacement child connection', async () => {
    const w = await world({ mumBatchedRecently: true });
    const t = w.tab();
    const originalOpen = t.ports.openStore;
    let release!: (value: Store) => void;
    let first = true;
    const lateClose = vi.fn(async () => {}), currentClose = vi.fn(async () => {}), lateMeta = vi.fn(w.stores.sam.meta);
    t.ports.openStore = async (device) => {
      if (device !== w.rows.sam.device) return originalOpen(device);
      if (first) { first = false; return new Promise((done) => { release = done; }); }
      return { ...w.stores.sam, close: currentClose };
    };
    const mum = await open(t.runtime, w.rows.mum);
    await until(() => !!release);
    t.env.set({ visible: false });
    await mum.settled();
    await t.runtime.closeProfile();
    const sam = await open(t.runtime, w.rows.sam);
    release({ ...w.stores.sam, close: lateClose, meta: lateMeta });
    await until(() => lateClose.mock.calls.length === 1);
    expect(lateMeta).not.toHaveBeenCalled();
    expect(currentClose).not.toHaveBeenCalled();
    expect(t.runtime.current()).toBe(sam);
    await t.runtime.closeProfile();
    expect(currentClose).toHaveBeenCalledTimes(1);
    expect(w.errors).toEqual([]);
  });
});

describe('close locks the keys first and waits a bounded time (review N1; spec 15 §3 closing clears memory, locking drops keys)', () => {
  /** Records every Uint8Array zeroed while `track` is on, by its value just before, so a test can ask whether a given secret was wiped. */
  function zeroedSecrets() {
    const zeroed = new Set<string>();
    const real = Uint8Array.prototype.fill;
    const spy = vi.spyOn(Uint8Array.prototype, 'fill').mockImplementation(function (this: Uint8Array, ...a: [number, number?, number?]) {
      if (a[0] === 0 && this.length === 32) zeroed.add(Buffer.from(this).toString('hex'));
      return real.apply(this, a);
    });
    return { zeroed, restore: () => spy.mockRestore() };
  }
  const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');

  it.each<'openChildKeyStore' | 'openStore'>(['openChildKeyStore', 'openStore'])(
    'with %s held for ever: known keys wipe at once, close returns without the timeout, and the abandoned pass writes nothing',
    async (at) => {
      const w = await world({ mumBatchedRecently: true });
      await w.childEntry('sam', 1);
      const t = w.tab();
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let reached = false;
      let calls = 0;
      const wrapped = t.ports[at] as (a: never) => Promise<unknown>;
      (t.ports as unknown as Record<string, unknown>)[at] = async (a: never) => {
        const isChild = at === 'openChildKeyStore' || ++calls > 1; // the guardian's own openStore is the first call
        if (isChild && !reached) {
          reached = true;
          await gate;
        }
        return wrapped(a);
      };
      const spy = zeroedSecrets();
      try {
        const mum = await open(t.runtime, w.rows.mum);
        await until(() => reached, 'the child pass reached the gate');
        const guardianKeys = w.keyStores[0]!;
        expect(guardianKeys.isLocked()).toBe(false);
        let done = false;
        const closing = t.runtime.closeProfile().then(() => void (done = true));
        for (let i = 0; i < 50; i++) await Promise.resolve();
        // Cancellation abandons the acquisition; no five-second close timer is needed.
        await until(() => done, 'close finishes while the acquisition is blocked');
        expect(guardianKeys.isLocked()).toBe(true);
        expect(spy.zeroed.has(hex(w.s.fx.devices.mumPhone.secretKey))).toBe(true);
        await closing;
        expect(w.clock.nowSeconds()).toBe(START_MS / 1000);
        expect(mum.closed).toBe(true);
        // The blocked open comes back late: it finds a closed session and writes nothing.
        release();
        for (let i = 0; i < 20; i++) await w.clock.advance(1000);
        for (let i = 0; i < 2000; i++) await Promise.resolve();
        expect(w.signer.count()).toBe(0);
        expect(await w.stores.sam.meta(META.lastBatchAt)).toBeNull();
        expect(w.keyStores.every((k) => k.isLocked())).toBe(true);
        for (const c of w.childOpens) expect(c.profileKey.every((b) => b === 0)).toBe(true);
        for (const row of [w.rows.sam, w.rows.ada]) {
          const probe = await w.locks.tryHold(writerLockName(row.device));
          expect(probe, `the writer lock of ${row.device} is free`).not.toBeNull();
          probe?.release();
        }
        expect(w.errors).toEqual([]);
      } finally {
        spy.restore();
      }
    },
  );

  it('a pending body gets a signal that close aborts; one that ignores it is abandoned at the limit and cannot write afterwards', async () => {
    const w = await world({ mumBatchedRecently: true });
    const t = w.tab();
    const mum = await open(t.runtime, w.rows.mum);
    await mum.settled();

    // A body that honours the signal: close does not need the limit.
    let sawAbort = false;
    mum.addPending('honours', (signal) => new Promise((resolve) => signal.addEventListener('abort', () => ((sawAbort = signal.aborted), resolve({ status: 'waiting', cause: 'working' })), { once: true })));
    // A body that ignores it, and tries to write once it is let go.
    const f = mum.fathom();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started = false;
    let afterRelease: unknown = 'not run';
    mum.addPending(
      'ignores',
      async () => {
        started = true;
        await gate;
        afterRelease = await f
          .save({ vaultOwner: w.people.mum.pubkey, tierName: 'own', content: { type: 'entry', item: item(7), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'late' } } })
          .then((r) => r, (e: unknown) => ({ threw: e }));
        return { status: 'done' };
      },
      { needsSigner: false },
    );
    t.env.emit('focus');
    await until(() => started, 'the ignoring body started');
    const before = (await w.stores.mum.events()).length;
    let done = false;
    const closing = t.runtime.closeProfile().then(() => void (done = true));
    for (let i = 0; i < 100; i++) await Promise.resolve();
    expect(sawAbort).toBe(true);
    expect(done).toBe(false); // the ignoring body holds the round
    expect(w.keyStores[0]!.isLocked()).toBe(true);
    await w.clock.advance(CLOSE_WAIT_MS);
    await closing;
    expect(done).toBe(true);
    release();
    for (let i = 0; i < 500; i++) await Promise.resolve();
    expect(afterRelease).not.toBe('not run');
    expect(afterRelease).not.toMatchObject({ ok: true });
    expect((await w.stores.mum.events()).length).toBe(before);
    expect(w.errors).toEqual([]);
  });
});

describe('closing, locking or hiding ends a child pass at once (spec 15 §3 child pass; review H1, L3)', () => {
  it("close while the guardian's KeyStore is being asked for the child's key (the second route): nothing of the child is opened", async () => {
    const w = await world({ mumBatchedRecently: true });
    const t = w.tab();
    const real = w.inner.mum.get.bind(w.inner.mum);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let reached = false;
    w.inner.mum.get = async (name) => {
      if (name.startsWith('profile:') && !reached) {
        reached = true;
        await gate;
      }
      return real(name);
    };
    const mum = await open(t.runtime, w.rows.mum);
    await until(() => reached, 'the pass is asking for a profile key');
    const closing = t.runtime.closeProfile();
    for (let i = 0; i < 50; i++) await Promise.resolve();
    release();
    await closing;
    for (let i = 0; i < 500; i++) await Promise.resolve();
    expect(mum.closed).toBe(true);
    expect(w.childOpens).toEqual([]); // no child KeyStore was opened for a guardian that had closed
    for (const row of [w.rows.sam, w.rows.ada]) {
      const probe = await w.locks.tryHold(writerLockName(row.device));
      expect(probe).not.toBeNull();
      probe?.release();
    }
    expect(w.errors).toEqual([]);
  });

  it('a guardian KeyStore that locks while a child is being opened ends the pass before it asks the signer or writes', async () => {
    const w = await world({ mumBatchedRecently: true });
    await w.childEntry('sam', 1);
    const t = w.tab();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let reached = false;
    const orig = t.ports.openChildKeyStore;
    t.ports.openChildKeyStore = async (a) => {
      if (!reached) {
        reached = true;
        await gate;
      }
      return orig(a);
    };
    const mum = await open(t.runtime, w.rows.mum);
    await until(() => reached, 'the pass reached the gate');
    w.keyStores[0]!.lock(); // the app lock
    release();
    await until(() => w.childOpens.length > 0 && w.childOpens.every((c) => c.keys.isLocked()), 'the child is closed again');
    await mum.settled();
    expect(w.signer.count()).toBe(0);
    expect(await w.stores.sam.meta(META.lastBatchAt)).toBeNull();
    const probe = await w.locks.tryHold(writerLockName(w.rows.sam.device));
    expect(probe).not.toBeNull();
    probe?.release();
    await t.runtime.closeProfile();
  });

  it("a hidden page ends an open child session at once: keys locked and zeroed, the child's lock free, the request left waiting", async () => {
    const w = await world({ mumBatchedRecently: true });
    await w.childEntry('sam', 1);
    w.signer.asleep();
    const t = w.tab();
    const mum = await open(t.runtime, w.rows.mum);
    await until(() => w.signer.count('sign_event', 4461) === 1, "the child's batch request");
    const samOpen = w.childOpens.find((c) => c.child.id === w.rows.sam.id)!;
    expect(samOpen.keys.isLocked()).toBe(false);
    t.env.set({ visible: false });
    await until(() => samOpen.keys.isLocked(), 'the child session ends when the page is hidden');
    expect(samOpen.profileKey.every((b) => b === 0)).toBe(true);
    await mum.settled(); // Keys lock synchronously; core releases its writer lease while unwinding.
    const probe = await w.locks.tryHold(writerLockName(w.rows.sam.device));
    expect(probe).not.toBeNull();
    probe?.release();
    await t.runtime.closeProfile();
    expect(mum.closed).toBe(true);
  });
});

describe('the signer lane: one real request out in total, background never waits (spec 15 §3 Sessions, 03 §3; review M2)', () => {
  it("two due children, a sleeping signer: one request in all; the budget's abort leaves it out, so the second child waits; when the signer answers, the second is asked", async () => {
    const w = await world({ mumBatchedRecently: true });
    const samFact = await w.childEntry('sam', 1);
    const adaFact = await w.childEntry('ada', 1);
    w.signer.asleep();
    const t = w.tab();
    const mum = await open(t.runtime, w.rows.mum);
    await until(() => w.signer.count('sign_event', 4461) === 1, "the first child's batch request");
    await w.clock.advance(CHILD_BUDGET_MS);
    await mum.settled(); // the round is not waiting on the signer: the pass went on to the second child and finished
    // The budget gave up on the first request, but the signer has not answered it: the second child is not asked on top of it.
    expect(w.signer.count()).toBe(1);
    const waiting = mum.state().scheduler.waiting.filter((x) => x.what === 'child-batch');
    expect(waiting.map((x) => [x.reason, x.profile]).sort()).toEqual([['signer-asleep', w.rows.sam.id], ['signer-asleep', w.rows.ada.id]].sort());
    for (let i = 0; i < 3; i++) {
      await w.clock.advance(TICK_MS);
      await mum.settled();
    }
    expect(w.signer.count()).toBe(1);
    expect(w.childOpens.every((c) => c.keys.isLocked())).toBe(true);
    // The signer answers the one request. The lane is free: the other child is asked at once, and the first child's late answer is kept.
    w.signer.wake();
    await until(() => w.signer.count('sign_event', 4461) === 2, 'the second child is asked once the lane is free');
    // The awake answer still needs promise turns to persist; do not jump the
    // fake clock straight to this pass's budget while its instant work settles.
    await mum.settled();
    for (let i = 0; i < 12; i++) await nextTick(w, mum);
    await until(async () => (await w.stores.sam.meta(META.lastBatchAt)) !== null && (await w.stores.ada.meta(META.lastBatchAt)) !== null, 'both batches are recorded');
    expect(await w.batchN('sam', samFact.id)).not.toBeNull();
    expect(await w.batchN('ada', adaFact.id)).not.toBeNull();
    expect(w.signer.count('sign_event', 4461)).toBe(2); // the first child's resend was answered from the kept late answer
    await t.runtime.closeProfile();
    expect(w.errors).toEqual([]);
  });

  it('a child pass turned away by the lane looks again as soon as it frees, also when a second step that ends waiting held it in between (ledger H8)', async () => {
    const w = await world(); // Mum's own batch is due as well
    await w.childEntry('sam', 1);
    w.signer.asleep();
    const t = w.tab();
    const mum = await open(t.runtime, w.rows.mum);
    await until(() => w.signer.count('sign_event', 4461) === 1, "Mum's own batch request");
    await until(() => !mum.state().scheduler.busy, 'the round has moved on');
    // A second adult step, waiting its turn for the lane, that ends without an answer (so it starts no round of its own).
    let open2!: () => void, entered = false;
    const gate = new Promise<void>((yes) => { open2 = yes; });
    mum.addPending('second-step', async () => { entered = true; await gate; return { status: 'waiting', cause: 'signer' }; });
    w.signer.wake();
    await until(() => entered, "the second step takes the lane once Mum's batch is answered");
    open2();
    await mum.settled();
    // Sam's batch is asked once the lane is free, not at the next 30 s tick.
    expect(w.signer.count('sign_event', 4461)).toBe(2);
    await t.runtime.closeProfile();
    expect(w.errors).toEqual([]);
  });

  it('while the lane is held by a step waiting on the person\'s answer, what it turns away says so, not "waiting for the signer" (R5-04)', async () => {
    const w = await world({ mumBatchedRecently: true });
    const t = w.tab();
    const mum = await open(t.runtime, w.rows.mum);
    await mum.settled();
    // A step that takes the lane and then waits on a confirmation the person leaves open (list-device, storage mode, signer-only).
    let answer!: () => void, asked = false;
    const answered = new Promise<void>((yes) => { answer = yes; });
    let ask!: () => void, holding = false;
    const asking = new Promise<void>((yes) => { ask = yes; });
    // It holds the lane first (local work), then opens the confirmation.
    mum.addPending('confirming-step', async () => { holding = true; await asking; const done = mum.askingPerson(); asked = true; try { await answered; } finally { done(); } return { status: 'done' }; });
    mum.recheckPending('confirming-step');
    await until(() => holding, 'the step holds the lane');
    await w.childEntry('sam', 1);
    const reasons = () => mum.state().scheduler.waiting.map((x) => [x.what, x.reason]);
    // The person presses Sync now, which looks at the child at once (not `settled()`: the step is still out). Nobody is asked yet: the signer line is right.
    mum.retry();
    await until(() => reasons().some(([what]) => what === 'child-batch'), "Sam's batch is turned away by the held lane");
    expect(reasons()).toContainEqual(['child-batch', 'signer-asleep']);
    // The confirmation opens: the child turned away before it now says so too, without waiting for its next look.
    ask();
    await until(() => asked && reasons().some(([what, reason]) => what === 'child-batch' && reason === 'needs-answer'), 'the child line follows the open confirmation');
    expect(reasons()).toContainEqual(['child-batch', 'needs-answer']);
    expect(reasons()).toContainEqual(['confirming-step', 'needs-answer']);
    expect(reasons().some(([, reason]) => reason === 'signer-asleep')).toBe(false);
    expect(w.signer.count()).toBe(0);
    answer();
    await until(() => w.signer.count('sign_event', 4461) === 1, "Sam's batch is asked once the person answered");
    await mum.settled();
    await t.runtime.closeProfile();
    expect(w.errors).toEqual([]);
  });

  it("the guardian's own request in flight keeps the child pass from asking (it drains and shows the child waiting)", async () => {
    const w = await world(); // Mum's own batch is due as well
    await w.childEntry('sam', 1);
    w.signer.asleep();
    const t = w.tab();
    const mum = await open(t.runtime, w.rows.mum);
    await until(() => w.signer.count('sign_event', 4461) === 1, "Mum's own batch request");
    await until(() => !mum.state().scheduler.busy, 'the round has moved on');
    expect(w.signer.count()).toBe(1);
    expect(mum.state().scheduler.waiting.map((x) => [x.what, x.reason])).toEqual(expect.arrayContaining([['batch', 'signer-asleep'], ['child-batch', 'signer-asleep']]));
    expect((await w.db.profile(w.rows.sam.id))!.cursor).toBe(await w.db.head()); // the quiet profile was still drained
    w.signer.wake();
    await until(() => w.signer.count('sign_event', 4461) === 2, "Sam's batch is asked once Mum's is answered");
    await mum.settled();
    await until(async () => (await w.stores.sam.meta(META.lastBatchAt)) !== null, "Sam's batch is recorded");
    expect(w.signer.count('sign_event', 4461)).toBe(2);
    await t.runtime.closeProfile();
    expect(w.errors).toEqual([]);
  });

  it('three batches due together: one child’s refusal leaves the other child and guardian confirmed, and retry signs only the refused batch', async () => {
    let batchRequests = 0;
    const w = await world({ signer: { approve(request) {
      if (request.method !== 'sign_event' || request.kind !== 4461) return true;
      batchRequests++;
      return batchRequests !== 2;
    } } });
    const entries = { sam: await w.childEntry('sam', 1), ada: await w.childEntry('ada', 1) };
    const t = w.tab();
    const mum = await open(t.runtime, w.rows.mum);
    await mum.settled();
    expect(batchRequests).toBe(3);
    const guardianBatch = await w.stores.mum.meta(META.lastBatchAt);
    expect(guardianBatch).not.toBeNull();
    const waiting = mum.state().scheduler.waiting.filter((step) => step.what === 'child-batch');
    expect(waiting).toHaveLength(1);
    expect(waiting[0]?.reason).toBe('signer-refused');
    const refused = waiting[0]?.profile === w.rows.sam.id ? 'sam' : 'ada';
    expect(waiting[0]?.profile).toBe(w.rows[refused].id);
    const confirmed = refused === 'sam' ? 'ada' : 'sam';
    const confirmedBatch = await w.batchN(confirmed, entries[confirmed].id);
    expect(confirmedBatch).not.toBeNull();
    expect(await w.batchN(refused, entries[refused].id)).toBeNull();
    await nextTick(w, mum);
    expect(batchRequests).toBe(3);
    mum.retry();
    await mum.settled();
    expect(batchRequests).toBe(4);
    expect(await w.batchN(refused, entries[refused].id)).not.toBeNull();
    expect(await w.batchN(confirmed, entries[confirmed].id)).toBe(confirmedBatch);
    expect(await w.stores.mum.meta(META.lastBatchAt)).toBe(guardianBatch);
    expect(mum.state().scheduler.waiting).toEqual([]);
    await t.runtime.closeProfile();
    expect(w.errors).toEqual([]);
  });

  it("a refused child batch is retried when the person asks, with a new template, and not before (03 §3; review M1)", async () => {
    let allow = false;
    const w = await world({ mumBatchedRecently: true, signer: { approve: () => allow } });
    const samFact = await w.childEntry('sam', 1);
    const t = w.tab();
    const mum = await open(t.runtime, w.rows.mum);
    await mum.settled();
    expect(w.signer.count('sign_event', 4461)).toBe(1);
    expect(mum.state().scheduler.waiting).toMatchObject([{ what: 'child-batch', reason: 'signer-refused', profile: w.rows.sam.id }]);
    for (let i = 0; i < 3; i++) {
      t.env.emit('focus');
      await w.clock.advance(TICK_MS);
      await mum.settled();
    }
    expect(w.signer.count('sign_event', 4461)).toBe(1); // shown once, not retried
    allow = true;
    mum.retry();
    await mum.settled();
    expect(w.signer.count('sign_event', 4461)).toBe(2);
    expect(await w.batchN('sam', samFact.id)).not.toBeNull();
    expect(mum.state().scheduler.waiting).toEqual([]);
    await t.runtime.closeProfile();
    expect(w.errors).toEqual([]);
  });
});

describe("a guardian's child pass: bounds and waiting reasons (spec 15 §3 child pass)", () => {
  it('a child whose only news is exchange rows is reopened at most once a minute; the person asking, or a batch due, is not limited', async () => {
    const w = await world({ mumBatchedRecently: true });
    const t = w.tab();
    const mum = await open(t.runtime, w.rows.mum);
    await mum.settled();
    const base = w.childOpens.length;
    const opensOf = () => w.childOpens.filter((c) => c.child.id === w.rows.sam.id).length;
    const first = opensOf();
    const save = async (n: number) =>
      mum.fathom().save({ vaultOwner: w.people.mum.pubkey, tierName: 'family', content: { type: 'entry', item: item(n), op: 'create', set: { date: '2026-01-01', mode: 'write', text: `row ${n}` } } });
    // Rows arrive in the exchange again and again; a trigger each time.
    for (let i = 0; i < 4; i++) {
      await save(20 + i);
      t.env.emit('focus');
      await mum.settled();
    }
    expect(opensOf()).toBe(first); // inside the minute: not reopened
    await w.clock.advance(CHILD_DRAIN_EVERY_SEC * 1000);
    await mum.settled();
    await save(30);
    t.env.emit('focus');
    await mum.settled();
    expect(opensOf()).toBe(first + 1); // past the minute: once
    await save(31);
    mum.retry(); // the person asks: no floor
    await mum.settled();
    expect(opensOf()).toBe(first + 2);
    expect(w.childOpens.length).toBeGreaterThan(base);
    await t.runtime.closeProfile();
    expect(w.errors).toEqual([]);
  });

  it('a child pass that opens the child\'s session and then stops without an outcome is not opened again on every round, only after the minute (spec 15 §3; R5-03)', async () => {
    const w = await world({ mumBatchedRecently: true });
    // The child's session opens fully and then cannot go on (here: it is not the writer; likewise a head the guardian cannot attest).
    const actual = sessionCore.openFathom;
    const opening = vi.spyOn(sessionCore, 'openFathom').mockImplementation(async (deps) => {
      const f = await actual(deps);
      return deps.device.pubkey === w.rows.sam.device ? new Proxy(f, { get: (target, key) => (key === 'writable' ? false : Reflect.get(target, key)) }) : f;
    });
    try {
      const t = w.tab();
      const mum = await open(t.runtime, w.rows.mum);
      await mum.settled();
      const opens = () => w.childOpens.filter((c) => c.child.id === w.rows.sam.id).length, first = opens();
      expect(first).toBeGreaterThan(0);
      for (let i = 0; i < 5; i++) { t.env.emit('focus'); await mum.settled(); }
      expect(opens()).toBe(first);
      // Looked at again once the minute is up (the 30 s ticks: not at the first, at the second).
      await nextTick(w, mum);
      expect(opens()).toBe(first);
      await nextTick(w, mum);
      expect(opens()).toBe(first + 1);
      await t.runtime.closeProfile();
      expect(w.errors).toEqual([]);
    } finally { opening.mockRestore(); }
  });

  it('a child whose sealed family data will not open shows as waiting for the re-key, and is not looked at again on every trigger (spec 15 §4)', async () => {
    const w = await world({ mumBatchedRecently: true });
    await w.childEntry('sam', 1);
    await w.inner.sam.delete('meta');
    const t = w.tab();
    const mum = await open(t.runtime, w.rows.mum);
    await mum.settled();
    expect(mum.state().scheduler.waiting.filter((x) => x.what === 'child-batch')).toMatchObject([{ reason: 'key-lost', profile: w.rows.sam.id }]);
    const opens = w.childOpens.filter((c) => c.child.id === w.rows.sam.id).length;
    for (let i = 0; i < 6; i++) await nextTick(w, mum);
    expect(w.childOpens.filter((c) => c.child.id === w.rows.sam.id).length).toBe(opens);
    expect(w.errors).toEqual([]);
    await t.runtime.closeProfile();
  });

  it('a child with no guardian link shows as waiting for one, not as an asleep signer, and is not asked on the signer window', async () => {
    const w = await world({ mumBatchedRecently: true, samUnlinkedFromMum: true });
    await w.childEntry('sam', 1);
    const t = w.tab();
    const mum = await open(t.runtime, w.rows.mum);
    await mum.settled();
    expect(w.signer.count()).toBe(0); // 4465 from Sam to Mum is missing: a batch could not be signed here
    expect(mum.state().scheduler.waiting.filter((x) => x.what === 'child-batch')).toMatchObject([{ reason: 'no-guardian-link', profile: w.rows.sam.id }]);
    // Not looked at again on every trigger or on the 5-minute window (a setup gap, not a signer fault).
    const opens = w.childOpens.filter((c) => c.child.id === w.rows.sam.id).length;
    for (let i = 0; i < 12; i++) await nextTick(w, mum);
    expect(w.childOpens.filter((c) => c.child.id === w.rows.sam.id).length).toBe(opens);
    expect(mum.state().scheduler.waiting.some((x) => x.reason === 'no-guardian-link')).toBe(true);
    await t.runtime.closeProfile();
    expect(w.errors).toEqual([]);
  });

  it('on open, erased ids named by the child\'s barrier are cleared from the exchange (spec 05 §4), even for a quiet profile', async () => {
    const w = await world({ mumBatchedRecently: true });
    const held = await w.locks.tryHold(writerLockName(w.rows.ada.device)); // Ada is not drained, so her cursor keeps every row
    const barred = 'ef'.repeat(32);
    await w.stores.sam.commit({ deleted: { put: [{ id: barred, type: 'event', author: null, c: null, at: 1 }] } });
    await w.db.append([
      { kind: 'event', id: barred, wire: '{}', tier: 't', by: 'x' },
      { kind: 'event', id: 'keep', wire: '{}', tier: 't', by: 'x' },
    ]);
    const t = w.tab();
    const mum = await open(t.runtime, w.rows.mum);
    await mum.settled();
    const ids = (await w.db.after(0)).map((r) => r.id);
    expect(ids).not.toContain(barred);
    expect(ids).toContain('keep');
    held!.release();
    await t.runtime.closeProfile();
  });

  it("tells the child's own tabs that the lock is free again when the pass ends (review L7)", async () => {
    const w = await world({ mumBatchedRecently: true });
    const t = w.tab();
    const mum = await open(t.runtime, w.rows.mum);
    await mum.settled();
    const closed = t.channel.posted.filter((m) => m.type === 'writer-closed').map((m) => m.profile);
    expect(closed).toEqual(expect.arrayContaining([w.rows.sam.id, w.rows.ada.id]));
    await t.runtime.closeProfile();
  });
});

describe('a read-only tab refreshes after the writer commits (spec 15 §3 Sessions)', () => {
  const saveFamily = (f: Fathom, who: string, n: number) =>
    f.save({ vaultOwner: who, tierName: 'private', content: { type: 'entry', item: item(n), op: 'create', set: { date: '2026-01-01', mode: 'write', text: `row ${n}` } } });

  async function twoTabs() {
    const w = await world({ mumBatchedRecently: true });
    const a = w.tab();
    const b = w.tab();
    const mumA = await open(a.runtime, w.rows.mum);
    await mumA.settled();
    const mumB = await open(b.runtime, w.rows.mum);
    expect(mumB.state().readOnly).toBe(true);
    const seen: (Snapshot | null)[] = [];
    mumB.subscribeSnapshot((x) => seen.push(x));
    return { w, a, b, mumA, mumB, seen };
  }
  const hasItem = (snap: Snapshot | null, n: number): boolean => snap !== null && [...snap.model.items.keys()].some((k) => k.includes(item(n)));

  it('reopens its view after the writer commits, at most every 2 s, and tells snapshot subscribers', async () => {
    const { w, a, b, mumA, mumB, seen } = await twoTabs();
    const before = mumB.snapshot();
    for (const n of [1, 2, 3]) await saveFamily(mumA.fathom(), w.people.mum.pubkey, n);
    await mumA.settled();
    await w.clock.advance(REFRESH_MS - 1);
    expect(seen).toHaveLength(0); // trailing edge: nothing before the 2 s are up
    await w.clock.advance(1);
    await until(() => seen.length > 0, 'the read-only view is refreshed');
    expect(seen).toHaveLength(1); // three commits, one reopen
    expect(mumB.snapshot()).toBe(seen[0]);
    expect(mumB.snapshot()).not.toBe(before);
    expect(hasItem(mumB.snapshot(), 3)).toBe(true);
    expect(mumB.state().readOnly).toBe(true);
    expect(mumB.fathom().writable).toBe(false);
    // A later commit is a later refresh.
    await saveFamily(mumA.fathom(), w.people.mum.pubkey, 4);
    await w.clock.advance(REFRESH_MS);
    await until(() => seen.length === 2, 'the next commit is refreshed too');
    expect(hasItem(mumB.snapshot(), 4)).toBe(true);
    await a.runtime.closeProfile();
    await b.runtime.closeProfile();
    expect(w.errors).toEqual([]);
  });

  it('a refresh that finds sealed family data it cannot open marks the profile for the re-key (keyLost) instead of reporting an error (spec 15 §4)', async () => {
    const { w, a, b, mumA, mumB } = await twoTabs();
    expect(mumB.state().keyLost).toBe(false);
    await w.inner.mum.delete('meta'); // the key goes; the writer tab keeps its copy in memory
    await saveFamily(mumA.fathom(), w.people.mum.pubkey, 1);
    await mumA.settled();
    await w.clock.advance(REFRESH_MS);
    for (let i = 0; i < 8 && !mumB.state().keyLost; i++) await w.clock.advance(100); // the reader's short wait for a key that is not coming
    await until(() => mumB.state().keyLost, 'the view is marked for the re-key');
    expect(mumB.fathom().writable).toBe(false); // the old view stays
    expect(w.errors).toEqual([]);
    await a.runtime.closeProfile();
    await b.runtime.closeProfile();
  });

  it('a hidden tab waits and reopens when shown; an open editor defers it until it closes', async () => {
    const { w, a, b, mumA, mumB, seen } = await twoTabs();
    b.env.set({ visible: false });
    await saveFamily(mumA.fathom(), w.people.mum.pubkey, 1);
    await mumA.settled();
    await w.clock.advance(REFRESH_MS * 3);
    expect(seen).toHaveLength(0);
    const done = mumB.beginEditing();
    b.env.set({ visible: true });
    await w.clock.advance(REFRESH_MS * 3);
    expect(seen).toHaveLength(0); // visible, but an editor is open
    done();
    await until(() => seen.length > 0, 'the stale view is reopened once the editor closes');
    expect(hasItem(mumB.snapshot(), 1)).toBe(true);
    expect(mumB.state().readOnly).toBe(true);
    await a.runtime.closeProfile();
    await b.runtime.closeProfile();
    expect(w.errors).toEqual([]);
  });

  it('a commit message for another profile, and the writer tab itself, change nothing', async () => {
    const { w, a, b, mumA, seen } = await twoTabs();
    a.channel.post({ type: 'commit', profile: 'someone-else' });
    await w.clock.advance(REFRESH_MS * 2);
    expect(seen).toHaveLength(0);
    const own: unknown[] = [];
    mumA.subscribeSnapshot((x) => own.push(x));
    b.channel.post({ type: 'commit', profile: w.rows.mum.id }); // reaches the writer: it has no view to refresh
    await w.clock.advance(REFRESH_MS * 2);
    expect(own).toHaveLength(0);
    await a.runtime.closeProfile();
    await b.runtime.closeProfile();
  });
});

describe('initial opening cancellation', () => {
  it('cancels a blocked store immediately, wipes the provisional key and closes only its late handle', async () => {
    const w = await world();
    const t = w.tab({ online: false });
    const key = w.s.fx.devices.mumPhone.secretKey.slice();
    const read = vi.spyOn(keyNames, 'readDeviceKey').mockResolvedValueOnce({ pubkey: w.rows.mum.device, secretKey: key });
    let release!: (value: Store) => void;
    const originalOpen = t.ports.openStore;
    const lateClose = vi.fn(async () => {});
    const lateMeta = vi.fn(w.stores.mum.meta);
    t.ports.openStore = (device) => device === w.rows.mum.device ? new Promise((done) => { release = done; }) : originalOpen(device);
    try {
      const first = t.runtime.openProfile(w.rows.mum);
      const cancelled = expect(first).rejects.toMatchObject({ name: 'AbortError' });
      await until(() => !!release);
      const stale = new AbortController();
      stale.abort();
      await expect(t.runtime.openProfile(w.rows.ada, { signal: stale.signal })).rejects.toMatchObject({ name: 'AbortError' });
      expect(key).toEqual(w.s.fx.devices.mumPhone.secretKey);
      expect(w.keyStores[0]!.isLocked()).toBe(false);
      const closing = t.runtime.closeProfile();
      expect(key).toEqual(new Uint8Array(32));
      expect(w.keyStores[0]!.isLocked()).toBe(true);
      await cancelled;
      await closing;
      const sam = await open(t.runtime, w.rows.sam);
      release({ ...w.stores.mum, close: lateClose, meta: lateMeta });
      await until(() => lateClose.mock.calls.length === 1);
      expect(lateMeta).not.toHaveBeenCalled();
      expect(t.runtime.current()).toBe(sam);
      expect(w.errors).toEqual([]);
      await t.runtime.closeProfile();
    } finally {
      read.mockRestore();
    }
  });

  it('a late failure cannot relock a newer open of the exact same cached keystore', async () => {
    const w = await world();
    const t = w.tab({ online: false });
    const cached = sessionKeys(w.inner.sam);
    t.ports.keyStoreFor = () => cached;
    let reject!: (error: unknown) => void;
    let opens = 0;
    t.ports.openStore = async () => {
      if (++opens === 1) return new Promise<Store>((_done, fail) => { reject = fail; });
      return { ...w.stores.sam, close: async () => {} };
    };
    const first = t.runtime.openProfile(w.rows.sam);
    const cancelled = expect(first).rejects.toMatchObject({ name: 'AbortError' });
    await until(() => !!reject);
    // A replacement open must invalidate the old attempt before entering its serial queue.
    const second = t.runtime.openProfile(w.rows.sam);
    await cancelled;
    const result = await second;
    expect(result.ok).toBe(true);
    expect(cached.isLocked()).toBe(false);
    const locks = cached.locksCalled;
    reject(new Error('old database request failed'));
    for (let i = 0; i < 30; i++) await Promise.resolve();
    expect(cached.isLocked()).toBe(false);
    expect(cached.locksCalled).toBe(locks);
    expect(t.runtime.current()).toBe(result.ok ? result.session : null);
    await t.runtime.closeProfile();
  });

  it('disposes a late device key and can close while its key read never settles', async () => {
    const w = await world();
    const t = w.tab();
    let release!: (value: Awaited<ReturnType<typeof readDeviceKey>>) => void;
    const read = vi.spyOn(keyNames, 'readDeviceKey').mockImplementationOnce(() => new Promise((done) => { release = done; }));
    const store = vi.spyOn(t.ports, 'openStore');
    try {
      const abort = new AbortController();
      const p = t.runtime.openProfile(w.rows.sam, { signal: abort.signal });
      const cancelled = expect(p).rejects.toMatchObject({ name: 'AbortError' });
      await until(() => !!release);
      abort.abort();
      await cancelled;
      await t.runtime.closeProfile();
      const late = w.s.fx.devices.tabletSam.secretKey.slice();
      release({ pubkey: w.rows.sam.device, secretKey: late });
      await until(() => late.every((b) => b === 0));
      expect(store).not.toHaveBeenCalled();
      expect(t.env.listeners()).toBe(0);
      expect(t.runtime.current()).toBeNull();
    } finally {
      read.mockRestore();
      store.mockRestore();
    }
  });

  it('does no work for a pre-aborted open and removes a Busy retry timer on cancellation', async () => {
    const w = await world();
    const t = w.tab();
    const abort = new AbortController();
    abort.abort();
    await expect(t.runtime.openProfile(w.rows.mum, { signal: abort.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(w.keyStores).toHaveLength(0);
    const ks = sessionKeys(w.inner.mum, { pin: PIN });
    ks.busyNext = 99;
    t.ports.keyStoreFor = () => ks;
    await w.db.updateProfile(w.rows.mum.id, { lock: 'pin' });
    let cancelledTimer = 0;
    let scheduled = 0;
    t.ports.timers = { schedule: () => { scheduled++; return () => { cancelledTimer++; }; } };
    const p = t.runtime.openProfile({ ...w.rows.mum, lock: 'pin' }, { pin: PIN });
    const cancelled = expect(p).rejects.toMatchObject({ name: 'AbortError' });
    await until(() => scheduled === 1);
    await t.runtime.closeProfile();
    await cancelled;
    expect(cancelledTimer).toBe(1);
    expect(ks.busyNext).toBe(98);
    expect(ks.isLocked()).toBe(true);
  });

  it('invalidates a blocked unlock before its late completion and allows a different profile to open', async () => {
    const w = await world();
    const t = w.tab();
    const ks = sessionKeys(w.inner.sam);
    let epoch = 0;
    let release!: () => void;
    const originalLock = ks.lock;
    ks.lock = () => { epoch++; originalLock(); };
    ks.unlockGrace = () => {
      const started = epoch;
      return new Promise<boolean>((resolve, reject) => {
        release = () => {
          if (epoch !== started) reject(Object.assign(new Error('locked meanwhile'), { name: 'Locked' }));
          else resolve(true);
        };
      });
    };
    const originalKeys = t.ports.keyStoreFor;
    t.ports.keyStoreFor = (id) => id === w.rows.sam.id ? ks : originalKeys(id);
    const p = t.runtime.openProfile(w.rows.sam);
    const cancelled = expect(p).rejects.toMatchObject({ name: 'AbortError' });
    await until(() => !!release);
    const ada = await open(t.runtime, w.rows.ada);
    await cancelled;
    expect(ks.isLocked()).toBe(true);
    const locks = ks.locksCalled;
    release();
    for (let i = 0; i < 30; i++) await Promise.resolve();
    expect(ks.locksCalled).toBe(locks);
    expect(t.runtime.current()).toBe(ada);
    await t.runtime.closeProfile();
  });

  it('cancels a blocked restore-setting read before opening any store', async () => {
    const w = await world();
    const t = w.tab();
    let release!: (value: string | null) => void;
    const setting = vi.spyOn(w.db, 'setting').mockImplementation(() => new Promise((done) => { release = done; }));
    const store = vi.spyOn(t.ports, 'openStore');
    try {
      const p = t.runtime.openProfile(w.rows.mum);
      const cancelled = expect(p).rejects.toMatchObject({ name: 'AbortError' });
      await until(() => !!release);
      await t.runtime.closeProfile();
      await cancelled;
      release(null);
      for (let i = 0; i < 20; i++) await Promise.resolve();
      expect(store).not.toHaveBeenCalled();
      expect(w.keyStores[0]!.isLocked()).toBe(true);
    } finally {
      setting.mockRestore();
      store.mockRestore();
    }
  });

  it('does not cancel a successfully handed-off session when its original opening signal later aborts', async () => {
    const w = await world();
    const t = w.tab();
    const abort = new AbortController();
    const result = await t.runtime.openProfile(w.rows.sam, { signal: abort.signal });
    expect(result.ok).toBe(true);
    abort.abort();
    expect(t.runtime.current()).toBe(result.ok ? result.session : null);
    expect(w.keyStores[0]!.isLocked()).toBe(false);
    await t.runtime.closeProfile();
  });

  it('refuses publication when a style subscriber cancels during the final attach', async () => {
    const w = await world();
    const t = w.tab();
    const abort = new AbortController();
    const set = t.ports.style.set.bind(t.ports.style);
    t.ports.style.set = (value) => { set(value); abort.abort(); };
    const published: (ProfileSession | null)[] = [];
    t.runtime.subscribe((session) => published.push(session));
    await expect(t.runtime.openProfile(w.rows.sam, { signal: abort.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(published).toEqual([]);
    expect(t.runtime.current()).toBeNull();
    expect(w.keyStores[0]!.isLocked()).toBe(true);
    expect(t.env.listeners()).toBe(0);
    await t.runtime.closeProfile();
    const held = await w.locks.tryHold(writerLockName(w.rows.sam.device));
    expect(held).not.toBeNull();
    held?.release();
  });
});

describe('opening a profile fails cleanly (review L1, L4)', () => {
  it('a PIN unlock that stays Busy rejects with the KeyStore locked', async () => {
    const w = await world();
    w.pins.set(w.rows.mum.id, PIN); // test PINs are 123456
    const t = w.tab();
    const orig = t.ports.keyStoreFor;
    t.ports.keyStoreFor = (id) => {
      const ks = orig(id) as FakeSessionKeys;
      ks.busyNext = 99;
      return ks;
    };
    const lockedRow = { ...w.rows.mum, lock: 'pin' as const };
    await w.db.updateProfile(lockedRow.id, { lock: 'pin' });
    const p = t.runtime.openProfile(lockedRow, { pin: PIN });
    for (let i = 0; i < 8; i++) await w.clock.advance(150);
    await expect(p).rejects.toMatchObject({ name: 'Busy' });
    expect(w.keyStores.every((k) => k.isLocked())).toBe(true);
    expect(w.keyStores.some((k) => k.locksCalled > 0)).toBe(true);
  });

  it("an openFathom that throws closes the profile's database again and locks the KeyStore", async () => {
    const w = await world();
    const t = w.tab();
    let closes = 0;
    t.ports.openStore = async (dev) => {
      const real = w.stores.mum;
      void dev;
      return {
        ...real,
        close: async () => {
          closes++;
        },
        readAll: async () => {
          throw new Error('the database cannot be read');
        },
        events: async () => {
          throw new Error('the database cannot be read');
        },
        meta: async () => {
          throw new Error('the database cannot be read');
        },
      } as Store;
    };
    await expect(t.runtime.openProfile(w.rows.mum)).rejects.toThrow('cannot be read');
    expect(closes).toBe(1);
    expect(w.keyStores.every((k) => k.isLocked())).toBe(true);
  });
});

describe('drafts on a session (spec 07 §7, 05 §4 one writer, 05 §7; M2 Task 16)', () => {
  const body = (text: string, kind: 'new' | 'edit', owner: string) => ({ kind, owner, fields: { text }, media: [] });

  it('the writer makes the drafts key, writes an editor when the page is hidden, and writes it again when the session closes', async () => {
    const w = await world({ mumBatchedRecently: true });
    const t = w.tab();
    const mum = await open(t.runtime, w.rows.mum);
    expect(await mum.drafts.open()).toBe(true);
    expect(await w.inner.mum.get('drafts')).toHaveLength(32);
    let text = 'first';
    mum.drafts.track(item(1), () => body(text, 'new', w.people.mum.pubkey));
    expect(await w.stores.mum.drafts()).toEqual([]); // nothing until the 3 s debounce, a flush or a hide
    t.env.set({ visible: false });
    await until(async () => (await w.stores.mum.drafts()).length === 1, 'the hidden page saved the draft');
    t.env.set({ visible: true });
    // Typed after the last save, then the session closes under the editor (lock, user switch): the last words are kept.
    text = 'last words';
    const ks = w.keyStores[0]!;
    await t.runtime.closeProfile();
    expect(ks.isLocked()).toBe(true);
    const rows = await w.stores.mum.drafts();
    expect(rows.map((r) => r.id)).toEqual([item(1)]);
    // A later session opens it with the stored key.
    const t2 = w.tab();
    const again = await open(t2.runtime, w.rows.mum);
    const read = await again.drafts.read(item(1));
    expect(read?.body.fields).toEqual({ text: 'last words' });
    await t2.runtime.closeProfile();
    expect(w.errors).toEqual([]);
  });

  it('a read-only tab writes no draft and makes no key', async () => {
    const w = await world({ mumBatchedRecently: true });
    const a = w.tab();
    const b = w.tab();
    const mumA = await open(a.runtime, w.rows.mum);
    await mumA.settled();
    const mumB = await open(b.runtime, w.rows.mum);
    expect(mumB.state().readOnly).toBe(true);
    expect(await mumB.drafts.open()).toBe(false);
    mumB.drafts.track(item(2), () => body('typed in the wrong tab', 'new', w.people.mum.pubkey));
    mumB.drafts.touch(item(2));
    await w.clock.advance(10_000);
    await mumB.drafts.flush();
    await b.runtime.closeProfile();
    expect(await w.stores.mum.drafts()).toEqual([]);
    expect(await w.inner.mum.get('drafts')).toBeNull();
    await a.runtime.closeProfile();
  });

  it('the draft of an edit goes when its entry is erased (spec 05 §7), and one for another entry stays', async () => {
    const w = await world({ mumBatchedRecently: true });
    const t = w.tab();
    const mum = await open(t.runtime, w.rows.mum);
    await mum.settled();
    const owner = w.people.mum.pubkey;
    const f = mum.fathom();
    const entry = (n: number, text: string) => ({ vaultOwner: owner, tierName: 'private' as const, content: { type: 'entry' as const, item: item(n), op: 'create' as const, set: { date: '2026-01-01', mode: 'write', text } } });
    expect((await f.save(entry(60, 'doomed'))).ok).toBe(true);
    expect((await f.save(entry(61, 'kept'))).ok).toBe(true);
    await mum.drafts.open();
    mum.drafts.track(item(60), () => body('edit of 60', 'edit', owner));
    mum.drafts.track(item(61), () => body('edit of 61', 'edit', owner));
    await mum.drafts.flush();
    expect((await w.stores.mum.drafts()).length).toBe(2);
    expect((await f.save({ vaultOwner: owner, tierName: 'private', content: { type: 'entry', item: item(60), op: 'tombstone' } })).ok).toBe(true);
    // Past the 7-day hold: the next settle erases. The page is hidden meanwhile, so the scheduler's 30 s ticks don't run 23,000 rounds.
    t.env.set({ visible: false });
    await w.clock.advance(8 * 24 * 3600 * 1000);
    t.env.set({ visible: true });
    expect((await f.save(entry(62, 'trigger'))).ok).toBe(true);
    await until(async () => (await w.stores.mum.drafts()).length === 1, 'the erased entry\'s draft was removed');
    expect((await w.stores.mum.drafts()).map((r) => r.id)).toEqual([item(61)]);
    await t.runtime.closeProfile();
    expect(w.errors).toEqual([]);
  });
  it('on open, the drafts of an erased entry are swept, whether the erasure came in the opening settle or its callback was lost (spec 07 §7, review M2)', async () => {
    const w = await world({ mumBatchedRecently: true });
    const t = w.tab();
    const mum = await open(t.runtime, w.rows.mum);
    await mum.settled();
    const owner = w.people.mum.pubkey;
    const f = mum.fathom();
    const entry = (n: number, text: string) => ({ vaultOwner: owner, tierName: 'private' as const, content: { type: 'entry' as const, item: item(n), op: 'create' as const, set: { date: '2026-01-01', mode: 'write', text } } });
    expect((await f.save(entry(70, 'doomed'))).ok).toBe(true);
    expect((await f.save(entry(71, 'kept'))).ok).toBe(true);
    expect((await f.save({ vaultOwner: owner, tierName: 'private', content: { type: 'entry', item: item(70), op: 'tombstone' } })).ok).toBe(true);
    const editDrafts = async (tab: ReturnType<typeof w.tab>) => {
      const s = await open(tab.runtime, w.rows.mum);
      await s.drafts.open();
      s.drafts.track(item(70), () => body('edit of 70', 'edit', owner));
      s.drafts.track(item(71), () => body('edit of 71', 'edit', owner));
      await s.drafts.flush();
      return s;
    };
    await editDrafts(t);
    await t.runtime.closeProfile(); // closed with both drafts written, before the 7-day hold has run out
    expect((await w.stores.mum.drafts()).length).toBe(2);
    // Eight days on, with the profile closed: the erasure comes at the next opening, where no callback is waiting for it.
    await w.clock.advance(8 * 24 * 3600 * 1000);
    const t2 = w.tab();
    const second = await open(t2.runtime, w.rows.mum);
    await second.settled();
    await until(async () => (await w.stores.mum.drafts()).length === 1, 'the erased entry\'s draft was swept');
    expect((await w.stores.mum.drafts()).map((r) => r.id)).toEqual([item(71)]);
    await t2.runtime.closeProfile();
    // A callback lost to a crash: a draft for the long-erased entry turns up again (as if written before the crash); the next opening sweeps it.
    const t3 = w.tab();
    await editDrafts(t3);
    await t3.runtime.closeProfile();
    expect((await w.stores.mum.drafts()).length).toBe(2);
    const t4 = w.tab();
    await open(t4.runtime, w.rows.mum);
    await until(async () => (await w.stores.mum.drafts()).length === 1, 'the draft of the long-erased entry was swept on open');
    expect((await w.stores.mum.drafts()).map((r) => r.id)).toEqual([item(71)]);
    await t4.runtime.closeProfile();
    expect(w.errors).toEqual([]);
  });

  it('on open, a draft citing a blob in the deletion barrier goes, and an event id of the same value does not touch it (spec 07 §7, review M2)', async () => {
    const w = await world({ mumBatchedRecently: true });
    const t = w.tab();
    const mum = await open(t.runtime, w.rows.mum);
    await mum.settled();
    const owner = w.people.mum.pubkey;
    const f = mum.fathom();
    const entry = (n: number) => ({ vaultOwner: owner, tierName: 'private' as const, content: { type: 'entry' as const, item: item(n), op: 'create' as const, set: { date: '2026-01-01', mode: 'write', text: 'x' } } });
    expect((await f.save(entry(80))).ok).toBe(true);
    expect((await f.save(entry(81))).ok).toBe(true);
    const barred = 'cd'.repeat(32);
    const withCite = (hash: string) => () => ({ kind: 'edit' as const, owner, fields: { text: 'e' }, media: [{ ref: {}, blobs: [], cites: [hash] }] });
    await mum.drafts.open();
    mum.drafts.track(item(80), withCite(barred));
    mum.drafts.track(item(81), withCite('ef'.repeat(32)));
    await t.runtime.closeProfile();
    expect((await w.stores.mum.drafts()).length).toBe(2);
    // A callback that was lost: the barrier holds the blob (and an event with the draft's other hash, a different key space).
    const store = w.stores.mum;
    const real = store.deletedRows.bind(store);
    store.deletedRows = async (author?: string) => [...(await real(author)), { id: barred, type: 'blob' as const, author: null, c: null, at: 1 }, { id: 'ef'.repeat(32), type: 'event' as const, author: null, c: null, at: 1 }];
    const t2 = w.tab();
    await open(t2.runtime, w.rows.mum);
    await until(async () => (await w.stores.mum.drafts()).length === 1, 'the draft citing the barred blob was swept on open');
    expect((await w.stores.mum.drafts()).map((r) => r.id)).toEqual([item(81)]);
    store.deletedRows = real;
    await t2.runtime.closeProfile();
  });
});

describe('read-only local sync status integration', () => {
  it('does not read the outbox at startup/ticks until observed, reads actual scalar batch time, and performs no transport work', async () => {
    const w = await world({ mumBatchedRecently: true });
    const t = w.tab();
    // No sync transport: status reads alone. Automatic publishing has its own tests (runtime-outbox.test.ts).
    delete t.ports.loadOutboxTransport;
    const child = await open(t.runtime, w.rows.sam);
    await child.ready(); await child.settled();
    const reads = vi.spyOn(w.stores.sam, 'readAll');
    const writes = vi.spyOn(w.stores.sam, 'commit');
    const signCount = w.signer.count();
    await nextTick(w, child);
    expect(reads).not.toHaveBeenCalled();
    const knownBatchAt = '1799999000';
    await w.stores.sam.commit({ meta: { [META.lastBatchAt]: knownBatchAt } });
    writes.mockClear();
    const off = child.subscribeSyncStatus(() => {});
    await until(() => child.syncStatus().kind === 'ready', 'local child queue status');
    expect(child.syncStatus()).toMatchObject({ kind: 'ready', recordId: child.snapshot()!.records.at(-1)!.eventId,
      mode: 2, readOnly: false, lastBatchAtSec: Number(knownBatchAt), transport: { network: 'off', publish: 'off', lastSyncAtSec: null } });
    child.refreshSyncStatus();
    await until(() => reads.mock.calls.length === 2);
    await child.settled();
    expect(writes).not.toHaveBeenCalled(); expect(w.signer.count()).toBe(signCount);
    off(); await t.runtime.closeProfile(); expect(child.syncStatus()).toEqual({ kind: 'closed' }); expect(w.errors).toEqual([]);
  });

  it('clears hidden/closed state synchronously and discards a blocked late scalar read', async () => {
    const w = await world({ mumBatchedRecently: true }), t = w.tab();
    const child = await open(t.runtime, w.rows.sam); await child.ready(); await child.settled();
    const actualMeta = w.stores.sam.meta.bind(w.stores.sam);
    let release!: (value: string | null) => void;
    const blocked = new Promise<string | null>((resolve) => { release = resolve; });
    let first = true;
    vi.spyOn(w.stores.sam, 'meta').mockImplementation((key) => key === META.lastBatchAt && first
      ? (first = false, blocked) : actualMeta(key));
    const seen: string[] = [];
    child.subscribeSyncStatus((status) => { seen.push(status.kind); });
    expect(child.syncStatus().kind).toBe('loading');
    await until(() => !first, 'scalar read is actually pending');
    t.env.set({ visible: false }); expect(child.syncStatus()).toEqual({ kind: 'closed' });
    release('111'); for (let i = 0; i < 50; i++) await Promise.resolve();
    expect(child.syncStatus()).toEqual({ kind: 'closed' }); expect(seen).not.toContain('ready');
    t.env.set({ visible: true });
    await until(() => child.syncStatus().kind === 'ready', 'shown status refresh');
    const close = child.close(); expect(child.syncStatus()).toEqual({ kind: 'closed' }); await close;
    expect(w.errors).toEqual([]);
  });

  it('shows readonly status and reattaches after promotion without loading transport or signing', async () => {
    const w = await world({ mumBatchedRecently: true }), a = w.tab(), b = w.tab();
    const codec = { normalize: vi.fn(() => ({ mode: 2 as const,
      relays: [{ id: 'wss://relay.example/', url: 'wss://relay.example/', aliases: ['wss://relay.example'] }],
      media: [{ id: 'https://media.example/', url: 'https://media.example/', aliases: ['https://media.example'] }], invalid: [] })) };
    a.ports.outboxEndpoints = codec; b.ports.outboxEndpoints = codec;
    const writer = await open(a.runtime, w.rows.sam); await writer.ready(); await writer.settled();
    const observer = await open(b.runtime, w.rows.sam); await observer.ready(); await observer.settled();
    observer.subscribeSyncStatus(() => {});
    await until(() => observer.syncStatus().kind === 'ready', 'readonly local status');
    expect(observer.syncStatus()).toMatchObject({ kind: 'ready', readOnly: true, queue: { servers: [
      { endpoint: 'wss://relay.example/', role: 'relay' }, { endpoint: 'https://media.example/', role: 'media' },
    ] } });
    codec.normalize.mockClear();
    const actualMeta = w.stores.sam.meta.bind(w.stores.sam);
    let release!: (value: string | null) => void;
    const oldScalar = new Promise<string | null>((resolve) => { release = resolve; });
    let first = true;
    vi.spyOn(w.stores.sam, 'meta').mockImplementation((key) => key === META.lastBatchAt && first
      ? (first = false, oldScalar) : actualMeta(key));
    observer.refreshSyncStatus();
    await until(() => !first, 'old readonly facade scalar read is pending');
    await a.runtime.closeProfile();
    await until(() => !observer.state().readOnly, 'writer promotion');
    await until(() => { const status = observer.syncStatus(); return status.kind === 'ready' && !status.readOnly; }, 'promoted local status');
    expect(codec.normalize).toHaveBeenCalled();
    expect(observer.syncStatus()).toMatchObject({ kind: 'ready', queue: { servers: [
      { endpoint: 'wss://relay.example/', role: 'relay' }, { endpoint: 'https://media.example/', role: 'media' },
    ] } });
    release('5');
    for (let i = 0; i < 40; i++) await Promise.resolve();
    expect(observer.syncStatus()).toMatchObject({ kind: 'ready', readOnly: false, lastBatchAtSec: null });
    expect(w.signer.count()).toBe(0);
    await b.runtime.closeProfile(); expect(w.errors).toEqual([]);
  });
});

describe('a profile made by add-a-device takes the family id and anchor from its store (spec 05 §4 registry)', () => {
  it('writes both onto an ordinary row that has none, and the label sync then follows the record', async () => {
    const w = await world({ mumBatchedRecently: true });
    expect((await w.db.profile(w.rows.mum.id))?.familyId).toBeUndefined();
    const t = w.tab();
    await open(t.runtime, w.rows.mum);
    await t.runtime.current()!.settled();
    await vi.waitFor(async () => {
      const row = await w.db.profile(w.rows.mum.id);
      expect(row).toMatchObject({ familyId: w.s.fx.familyId, anchor: w.people.mum.pubkey });
      expect(row?.name).not.toBe('mum');
    });
    await t.runtime.closeProfile();
    expect(w.errors).toEqual([]);
  });

  it('a guardian\'s further device added by camera (its row made `adult`) takes the role a restore gives, so the children\'s spaces show (R11-00)', async () => {
    const w = await world({ mumBatchedRecently: true });
    await w.db.updateProfile(w.rows.mum.id, { role: 'adult' });
    const t = w.tab();
    await open(t.runtime, w.rows.mum);
    await t.runtime.current()!.settled();
    await vi.waitFor(async () => expect(await w.db.profile(w.rows.mum.id)).toMatchObject({ familyId: w.s.fx.familyId, role: 'guardian' }));
    await t.runtime.closeProfile();
    expect(w.errors).toEqual([]);
  });

  it('a child\'s device added by camera keeps the child role when it adopts the family (R11-00 negative)', async () => {
    const w = await world({ mumBatchedRecently: true });
    const t = w.tab();
    await open(t.runtime, w.rows.sam);
    await t.runtime.current()!.settled();
    await vi.waitFor(async () => expect(await w.db.profile(w.rows.sam.id)).toMatchObject({ familyId: w.s.fx.familyId, role: 'child' }));
    await t.runtime.closeProfile();
    expect(w.errors).toEqual([]);
  });

  it('tries the write again at the next snapshot when it failed, without waiting for a record change', async () => {
    const w = await world({ mumBatchedRecently: true });
    const real = w.db.updateProfile.bind(w.db); let failed = false;
    vi.spyOn(w.db, 'updateProfile').mockImplementation(async (id, patch) => { if (!failed) { failed = true; throw new Error('storage unavailable'); } return real(id, patch); });
    const t = w.tab();
    await open(t.runtime, w.rows.mum);
    await t.runtime.current()!.settled();
    await vi.waitFor(() => expect(failed).toBe(true));
    expect((await w.db.profile(w.rows.mum.id))?.familyId).toBeUndefined();
    // Another snapshot of the same accepted record (an entry saved here).
    const saved = await t.runtime.current()!.fathom().save({ vaultOwner: w.people.mum.pubkey, tierName: 'private', content: { type: 'entry', item: item(77), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'again' } } });
    expect(saved.ok).toBe(true);
    await vi.waitFor(async () => expect(await w.db.profile(w.rows.mum.id)).toMatchObject({ familyId: w.s.fx.familyId, anchor: w.people.mum.pubkey }));
    await t.runtime.closeProfile();
    expect(w.errors).toHaveLength(1);
  });

  it('leaves a row that already names a family alone', async () => {
    const w = await world({ mumBatchedRecently: true });
    await w.db.updateProfile(w.rows.mum.id, { familyId: '11'.repeat(16), anchor: w.people.dad.pubkey });
    const t = w.tab();
    await open(t.runtime, w.rows.mum);
    await t.runtime.current()!.settled();
    await t.runtime.closeProfile();
    expect(await w.db.profile(w.rows.mum.id)).toMatchObject({ familyId: '11'.repeat(16), anchor: w.people.dad.pubkey });
    expect(w.errors).toEqual([]);
  });
});

// Wait ruling C1 to C8 (read37-wait.md): a waiting state names what it waits for. A body that returns `waiting` says why (`cause`), the entry of a body that is
// running or that ended marked is read from the lane when the state is published, and none of it asks the signer sooner or later than before (03 §3).
describe('a waiting state names what it waits for (wait ruling C1 to C8)', () => {
  type World = Awaited<ReturnType<typeof world>>;
  type Host = Parameters<Parameters<ProfileSession['addHostPending']>[1]>[0];
  const reasons = (s: ProfileSession, id: string): string[] => s.state().scheduler.waiting.filter((x) => x.what === id).map((x) => x.reason);
  /** Wait ruling §7 C10, `LIVE_SIGNER_AFTER_MS`: a request has to be out this long before a label says the signer. */
  const LIVE_MS = 1000;
  const gate = () => { let open!: () => void; const wait = new Promise<void>((resolve) => { open = resolve; }); return { wait, open }; };
  async function started() {
    const w = await world({ mumBatchedRecently: true });
    const t = w.tab();
    const mum = await open(t.runtime, w.rows.mum);
    await mum.settled();
    return { w, t, mum };
  }
  /** What the session publishes for one id, in order: a label that moves while a run is out must be pushed, not only readable. */
  const published = (s: ProfileSession, id: string): string[] => {
    const seen: string[] = [];
    s.subscribe((state) => { const r = state.scheduler.waiting.filter((x) => x.what === id).map((x) => x.reason); seen.push(r.length === 0 ? 'none' : r.join('+')); });
    return seen;
  };
  /** The signer's decrypt, held until the test ends it with no answer: a real request on the lane (as the NIP-46 stand-in at the top of this file). */
  function holdDecrypt(w: World) {
    const original = w.signer.nip44.decrypt;
    // The lane sends one real call at a time, so a second `ask` reaches the signer only after the first has settled.
    const ends: ((error: Error) => void)[] = [];
    let asked = 0;
    w.signer.nip44.decrypt = (peer, text) => text === 'TEST ciphertext' ? new Promise<string>((_, reject) => { asked++; ends.push(reject); }) : original(peer, text);
    return {
      out: () => ends.length > 0,
      asked: () => asked,
      ask: (host: Host) => host.signer.nip44.decrypt(w.people.dad.pubkey, 'TEST ciphertext'),
      settle: () => { ends.shift()?.(Object.assign(new Error('TEST request ended'), { name: 'SignerUnavailable' })); },
      restore: () => { w.signer.nip44.decrypt = original; },
    };
  }

  it.each(['child-busy', 'working'] as const)('a needsSigner:false body that returns waiting with cause %s shows it, and shows it again in the next round, which runs the body again (C4: it is never marked)', async (cause) => {
    const { w, t, mum } = await started();
    let runs = 0;
    mum.addPending('inline', async () => { runs++; return { status: 'waiting', cause }; }, { needsSigner: false });
    t.env.emit('focus');
    await mum.settled();
    expect(runs).toBe(1);
    expect(reasons(mum, 'inline')).toEqual([cause]);
    t.env.emit('focus');
    await mum.settled();
    expect(runs).toBe(2);
    expect(reasons(mum, 'inline')).toEqual([cause]);
    await t.runtime.closeProfile();
    expect(w.errors).toEqual([]);
  });

  it('a needsSigner:false body that returns the signer cause shows signer-asleep, and never needs-answer: the result carries no lane adjustment (C5 v)', async () => {
    const { w, t, mum } = await started();
    mum.addPending('inline-signer', async () => ({ status: 'waiting', cause: 'signer' }), { needsSigner: false });
    t.env.emit('focus');
    await mum.settled();
    expect(reasons(mum, 'inline-signer')).toEqual(['signer-asleep']);
    await t.runtime.closeProfile();
    expect(w.errors).toEqual([]);
  });

  it.each(['signer', 'child-busy', 'working'] as const)('a body that returns waiting with cause %s is marked as before: a change round does not run it again, a tick runs it once, and the entry says the cause in both', async (cause) => {
    const { w, t, mum } = await started();
    const word = { signer: 'signer-asleep', 'child-busy': 'child-busy', working: 'working' }[cause];
    let runs = 0;
    mum.addHostPending('marked', async () => { runs++; return { status: 'waiting', cause }; });
    await mum.settled();
    expect(runs).toBe(1);
    expect(reasons(mum, 'marked')).toEqual([word]);
    // Registering another step is a `change` round, which is no outside event: the marked step is left alone.
    mum.addHostPending('other', async () => ({ status: 'done' }));
    await mum.settled();
    expect(runs).toBe(1);
    expect(reasons(mum, 'marked')).toEqual([word]);
    await w.clock.advance(TICK_MS);
    await mum.settled();
    expect(runs).toBe(2);
    expect(reasons(mum, 'marked')).toEqual([word]);
    await t.runtime.closeProfile();
    expect(w.errors).toEqual([]);
  });

  it.each(['signer', 'child-busy', 'working'] as const)('a body that heard the signer answer and then returns waiting with cause %s is marked as before: no change round asks again, a tick asks once more (read37 Q1)', async (cause) => {
    const { w, t, mum } = await started();
    let runs = 0;
    mum.addHostPending('answered', async (host) => {
      runs++;
      await host.signer.signEvent({ kind: 4464, created_at: w.clock.nowSeconds(), tags: [], content: JSON.stringify({ s: 'answered', n: runs }) });
      return { status: 'waiting', cause };
    });
    await mum.settled();
    expect(runs).toBe(1);
    expect(w.signer.count('sign_event', 4464)).toBe(1);
    mum.addHostPending('other', async () => ({ status: 'done' }));
    await mum.settled();
    mum.addHostPending('another', async () => ({ status: 'done' }));
    await mum.settled();
    expect(runs).toBe(1);
    expect(w.signer.count('sign_event', 4464)).toBe(1);
    await w.clock.advance(TICK_MS);
    await mum.settled();
    expect(runs).toBe(2);
    expect(w.signer.count('sign_event', 4464)).toBe(2);
    await t.runtime.closeProfile();
    expect(w.errors).toEqual([]);
  });

  it('while a body runs its entry is read from the lane: working with no request out, signer-asleep while one is out, working again once it settles, with no round and no extra signer call between', async () => {
    const { w, t, mum } = await started();
    const held = holdDecrypt(w);
    const local1 = gate(), local2 = gate();
    let stage = 'new';
    const seen = published(mum, 'live');
    mum.addHostPending('live', async (host) => {
      stage = 'local';
      await local1.wait;
      try { await held.ask(host); return { status: 'done' }; } catch { stage = 'asked'; }
      await local2.wait;
      return { status: 'waiting', cause: 'signer' };
    });
    await until(() => stage === 'local' && reasons(mum, 'live').length > 0, 'the body is running');
    expect(reasons(mum, 'live')).toEqual(['working']);
    const rounds = mum.state().scheduler.rounds, calls = w.signer.count();
    local1.open();
    await until(() => held.out(), 'the request is out');
    expect(reasons(mum, 'live'), 'a request out for less than a second is no wait worth naming').toEqual(['working']);
    await w.clock.advance(LIVE_MS);
    expect(reasons(mum, 'live')).toEqual(['signer-asleep']);
    expect(seen.at(-1), 'the label was pushed when the request had been out for a second').toBe('signer-asleep');
    held.settle();
    await until(() => stage === 'asked' && reasons(mum, 'live')[0] === 'working', 'the request settled');
    expect(seen.at(-1), 'and again when it settled').toBe('working');
    expect(mum.state().scheduler.rounds).toBe(rounds);
    expect(w.signer.count()).toBe(calls);
    expect(held.asked()).toBe(1);
    local2.open();
    await mum.settled();
    // The run ended with no answer and is marked: the entry is the result's, the signer.
    expect(reasons(mum, 'live')).toEqual(['signer-asleep']);
    expect(seen.at(-1)).toBe('signer-asleep');
    expect(mum.state().scheduler.rounds).toBe(rounds);
    expect(held.asked()).toBe(1);
    held.restore();
    await t.runtime.closeProfile();
    expect(w.errors).toEqual([]);
  });

  it('a running body that has the person open on a confirmation, with no request out, shows needs-answer, and working again when it closes', async () => {
    const { w, t, mum } = await started();
    const local = gate(), answered = gate();
    let stage = 'new';
    mum.addHostPending('confirming', async () => {
      stage = 'local';
      await local.wait;
      const done = mum.askingPerson();
      stage = 'asking';
      await answered.wait;
      done();
      stage = 'answered';
      return { status: 'done' };
    });
    await until(() => stage === 'local' && reasons(mum, 'confirming').length > 0, 'the body is running');
    expect(reasons(mum, 'confirming')).toEqual(['working']);
    local.open();
    await until(() => stage === 'asking' && reasons(mum, 'confirming')[0] === 'needs-answer', 'the person is asked');
    answered.open();
    await mum.settled();
    expect(reasons(mum, 'confirming')).toEqual([]);
    await t.runtime.closeProfile();
    expect(w.errors).toEqual([]);
  });

  it('the same id registered again while its first run is out (the other registration\'s run) reads the lane too, on the round that registering asks for', async () => {
    const { w, t, mum } = await started();
    const held = holdDecrypt(w);
    const local = gate(), finish = gate();
    let stage = 'new';
    mum.addHostPending('twice', async (host) => {
      stage = 'local';
      await local.wait;
      try { await held.ask(host); } catch { /* ended with no answer */ }
      stage = 'asked';
      await finish.wait;
      return { status: 'done' };
    });
    await until(() => stage === 'local' && reasons(mum, 'twice').length > 0, 'the first run is working');
    let second = 0;
    const roundsBefore = mum.state().scheduler.rounds;
    mum.addHostPending('twice', async () => { second++; return { status: 'done' }; });
    await until(() => mum.state().scheduler.rounds > roundsBefore && !mum.state().scheduler.busy, 'the round that registering asked for has run');
    expect(reasons(mum, 'twice'), 'local work: working').toEqual(['working']);
    const person = mum.askingPerson();
    await until(() => !mum.state().scheduler.busy && reasons(mum, 'twice')[0] === 'needs-answer', 'the person is asked');
    person();
    local.open();
    await until(() => held.out(), 'the request is out');
    const roundsNow = mum.state().scheduler.rounds;
    mum.addHostPending('twice-nudge', async () => ({ status: 'done' }));
    await until(() => mum.state().scheduler.rounds > roundsNow && !mum.state().scheduler.busy, 'the nudging round has run');
    expect(reasons(mum, 'twice'), 'a request out for less than a second: working').toEqual(['working']);
    await w.clock.advance(LIVE_MS);
    expect(reasons(mum, 'twice'), 'a request out for a second: signer-asleep').toEqual(['signer-asleep']);
    held.settle();
    await until(() => stage === 'asked', 'the first run has its answer');
    finish.open();
    await until(() => second === 1, 'the second registration runs after the first ended');
    await mum.settled();
    held.restore();
    await t.runtime.closeProfile();
    expect(w.errors).toEqual([]);
  });

  it('work the lane turns away shows what the holder is doing, with no round between: working, signer-asleep while its request is out, working again, needs-answer while the person is asked; and the lane round runs it when the lane frees', async () => {
    const { w, t, mum } = await started();
    const held = holdDecrypt(w);
    const g = { local: gate(), after: gate(), person: gate() };
    let stage = 'new', ran = 0;
    const seen = published(mum, 'turned');
    mum.addHostPending('holder', async (host) => {
      stage = 'local';
      await g.local.wait;
      try { await held.ask(host); } catch { stage = 'asked'; }
      await g.after.wait;
      const person = mum.askingPerson();
      stage = 'person';
      await g.person.wait;
      person();
      return { status: 'done' };
    });
    mum.addHostPending('turned', async () => { ran++; return { status: 'done' }; });
    await until(() => stage === 'local' && reasons(mum, 'turned').length > 0, 'the second step is turned away');
    expect(ran).toBe(0);
    expect(reasons(mum, 'turned')).toEqual(['working']);
    const rounds = mum.state().scheduler.rounds;
    g.local.open();
    await until(() => held.out(), "the holder's request is out");
    expect(reasons(mum, 'turned')).toEqual(['working']);
    await w.clock.advance(LIVE_MS);
    expect(reasons(mum, 'turned')).toEqual(['signer-asleep']);
    expect(seen.at(-1)).toBe('signer-asleep');
    held.settle();
    await until(() => stage === 'asked' && reasons(mum, 'turned')[0] === 'working', "the holder's request settled");
    expect(seen.at(-1)).toBe('working');
    expect(mum.state().scheduler.rounds).toBe(rounds);
    g.after.open();
    await until(() => stage === 'person' && reasons(mum, 'turned')[0] === 'needs-answer', 'the holder asks the person');
    expect(ran).toBe(0);
    g.person.open();
    await until(() => ran === 1, 'the round the free lane asks for runs it');
    await mum.settled();
    held.restore();
    await t.runtime.closeProfile();
    expect(w.errors).toEqual([]);
  });

  describe('the live signer label waits a second, and the lane publishes only a change (wait ruling §7 C10)', () => {
    /** A tracked body that runs until the test lets it end, and hands its host out for the test's own requests. */
    async function running(id: string) {
      const base = await started();
      const held = holdDecrypt(base.w);
      const end = gate();
      let host: Host | null = null;
      base.mum.addHostPending(id, async (h) => { host = h; await end.wait; return { status: 'done' }; });
      await until(() => host !== null && reasons(base.mum, id).length > 0, 'the body is running');
      const seen = published(base.mum, id);
      return { ...base, held, end, seen, host: host as unknown as Host };
    }

    it('(a) three requests, each answered inside a second, publish no state from the lane, and the label stays working throughout', async () => {
      const { w, t, mum, held, end, seen, host } = await running('quick');
      const before = seen.length;
      for (let i = 0; i < 3; i++) {
        const asked = held.ask(host).catch(() => undefined);
        await until(() => held.out(), 'the request is out');
        expect(reasons(mum, 'quick')).toEqual(['working']);
        await w.clock.advance(LIVE_MS - 1);
        held.settle();
        await asked;
        expect(reasons(mum, 'quick')).toEqual(['working']);
      }
      expect(seen.length, 'the lane published nothing').toBe(before);
      end.open();
      await mum.settled();
      held.restore();
      await t.runtime.closeProfile();
      expect(w.errors).toEqual([]);
    });

    it('(b) a request held past a second publishes once, as signer-asleep, and its answer publishes once, back to working', async () => {
      const { w, t, mum, held, end, seen, host } = await running('slow');
      const before = seen.length;
      const asked = held.ask(host).catch(() => undefined);
      await until(() => held.out(), 'the request is out');
      await w.clock.advance(LIVE_MS - 1);
      expect(reasons(mum, 'slow')).toEqual(['working']);
      expect(seen.length).toBe(before);
      await w.clock.advance(1);
      expect(reasons(mum, 'slow')).toEqual(['signer-asleep']);
      expect(seen.slice(before)).toEqual(['signer-asleep']);
      held.settle();
      await asked;
      expect(reasons(mum, 'slow')).toEqual(['working']);
      expect(seen.slice(before)).toEqual(['signer-asleep', 'working']);
      end.open();
      await mum.settled();
      held.restore();
      await t.runtime.closeProfile();
      expect(w.errors).toEqual([]);
    });

    it('(c) the count of requests out going 1, 2, 1 while the label stands publishes nothing', async () => {
      const { w, t, mum, held, end, seen, host } = await running('queued');
      const first = held.ask(host).catch(() => undefined);
      await until(() => held.out(), 'the first request is out');
      await w.clock.advance(LIVE_MS);
      expect(seen.at(-1)).toBe('signer-asleep');
      const published1 = seen.length;
      const second = held.ask(host).catch(() => undefined); // queued behind the first: two are out
      held.settle();
      await first;
      await until(() => held.out(), 'the second request has its turn');
      expect(reasons(mum, 'queued')).toEqual(['signer-asleep']);
      expect(seen.length, 'neither step published').toBe(published1);
      held.settle();
      await second;
      expect(seen.slice(published1)).toEqual(['working']);
      end.open();
      await mum.settled();
      held.restore();
      await t.runtime.closeProfile();
      expect(w.errors).toEqual([]);
    });

    it('(d) with no id that reads the lane, requests publish nothing, whether they are quick or long', async () => {
      const { w, t, mum } = await started();
      const held = holdDecrypt(w);
      let host: Host | null = null;
      mum.addHostPending('once', async (h) => { host = h; return { status: 'done' }; });
      await mum.settled();
      expect(reasons(mum, 'once')).toEqual([]);
      let states = 0;
      mum.subscribe(() => { states++; });
      for (const wait of [0, 2 * LIVE_MS]) {
        const asked = held.ask(host as unknown as Host).catch(() => undefined);
        await until(() => held.out(), 'the request is out');
        await w.clock.advance(wait);
        held.settle();
        await asked;
      }
      expect(states).toBe(0);
      held.restore();
      await t.runtime.closeProfile();
      expect(w.errors).toEqual([]);
    });

    it('(e) a quick request after a long one starts its own second: the count returned to 0 in between, so the label stays working and nothing is published for it (review 39 finding 6)', async () => {
      const { w, t, mum, held, end, seen, host } = await running('after-long');
      const long = held.ask(host).catch(() => undefined);
      await until(() => held.out(), 'the long request is out');
      await w.clock.advance(LIVE_MS);
      expect(reasons(mum, 'after-long')).toEqual(['signer-asleep']);
      held.settle();
      await long;
      expect(reasons(mum, 'after-long')).toEqual(['working']);
      const before = seen.length;
      const quick = held.ask(host).catch(() => undefined);
      await until(() => held.out(), 'the quick request is out');
      expect(reasons(mum, 'after-long'), 'it has been out for no time').toEqual(['working']);
      await w.clock.advance(LIVE_MS - 1);
      expect(reasons(mum, 'after-long'), 'and for less than its own second').toEqual(['working']);
      held.settle();
      await quick;
      expect(reasons(mum, 'after-long')).toEqual(['working']);
      expect(seen.length, 'nothing was published for it').toBe(before);
      end.open();
      await mum.settled();
      held.restore();
      await t.runtime.closeProfile();
      expect(w.errors).toEqual([]);
    });
  });

  it('an ended id whose mark an outside event cleared reads the lane before its task returns: working unless a request has been out for a second (C5 iii, as the 02:26 edit and review 38 finding 4 read it)', async () => {
    const { w, t, mum } = await started();
    const held = holdDecrypt(w);
    const g = { local: gate(), late: gate(), early: gate() };
    const stand = { early: false, late: false }; // the step stands open in the round it is in
    const inside = { early: false, late: false }; // the step is standing open now
    let stage = 'new', runs = 0;
    // Three steps in the order they run: `early`, `x`, `late`. The two inline ones stand open in a round only when the test says so.
    const inline = (name: 'early' | 'late') => async () => {
      if (stand[name]) { inside[name] = true; await g[name].wait; }
      return { status: 'done' } as const;
    };
    const recurring = (extra: object) => ({ needsSigner: false, recurring: { when: () => true }, ...extra }) as Parameters<ProfileSession['addHostPending']>[2];
    mum.addHostPending('early', inline('early'), recurring({}));
    let hostX: Host | null = null;
    mum.addHostPending('x', async (host) => {
      runs++;
      hostX = host;
      if (runs > 1) return { status: 'done' };
      stage = 'local';
      await g.local.wait;
      try { await held.ask(host); } catch { stage = 'asked'; }
      return { status: 'waiting', cause: 'working' };
    });
    mum.addHostPending('late', inline('late'), recurring({}));
    await until(() => stage === 'local' && reasons(mum, 'x').length > 0, 'x is running');
    g.local.open();
    await until(() => held.out(), 'its request is out');
    await w.clock.advance(LIVE_MS);
    expect(reasons(mum, 'x')).toEqual(['signer-asleep']);
    // A round that passes x while its request has been out a second, and stays open at `late`: the raw entry of x is now signer-asleep.
    stand.late = true;
    mum.addHostPending('nudge', async () => ({ status: 'waiting', cause: 'working' }), { needsSigner: false });
    await until(() => inside.late, 'the round stands open at the late step');
    held.settle();
    await until(() => stage === 'asked', 'the request ended');
    await setImmediate();
    expect(reasons(mum, 'x'), 'the run ended marked, and shows its own result').toEqual(['working']);
    // The person presses Try again: the manual round clears every mark, and stands open at `early`, before x's task has returned.
    mum.retry();
    stand.late = false;
    stand.early = true;
    g.late.open();
    await until(() => inside.early, 'the manual round stands open at the early step');
    expect(runs).toBe(1);
    expect(reasons(mum, 'x'), 'the mark is gone and the old raw entry says signer-asleep, which nothing now supports').toEqual(['working']);
    // The other side: a request out, whoever holds it, shows the signer once it has been out for a second.
    const other = held.ask(hostX as unknown as Host).catch(() => undefined);
    await until(() => held.out(), 'a request is out');
    expect(reasons(mum, 'x'), 'out for no time').toEqual(['working']);
    await w.clock.advance(LIVE_MS);
    expect(reasons(mum, 'x'), 'out for a second').toEqual(['signer-asleep']);
    held.settle();
    await other;
    expect(reasons(mum, 'x')).toEqual(['working']);
    stand.early = false;
    g.early.open();
    await mum.settled();
    expect(runs).toBe(2);
    expect(reasons(mum, 'x')).toEqual([]);
    held.restore();
    await t.runtime.closeProfile();
    expect(w.errors).toEqual([]);
  });

  it('a marked id whose body threw shows working, right after the run and in the marked round after it', async () => {
    const { w, t, mum } = await started();
    mum.addHostPending('thrower', async () => { throw new Error('TEST body threw'); });
    await mum.settled();
    expect(w.errors).toHaveLength(1); // reported once, and the id is marked
    expect(reasons(mum, 'thrower')).toEqual(['working']);
    mum.addHostPending('nudge', async () => ({ status: 'done' }));
    await mum.settled();
    expect(w.errors).toHaveLength(1); // not run again
    expect(reasons(mum, 'thrower')).toEqual(['working']);
    w.errors.length = 0;
    await t.runtime.closeProfile();
  });

  it('a recurring body that ends with nothing to wait for and no answer heard shows no entry, in the marked round after it too', async () => {
    const { w, t, mum } = await started();
    let runs = 0;
    mum.addHostPending('recurring', async () => { runs++; return { status: 'done' }; }, { recurring: { when: () => true } } as Parameters<ProfileSession['addHostPending']>[2]);
    await mum.settled();
    expect(runs).toBe(1);
    expect(reasons(mum, 'recurring')).toEqual([]);
    mum.addHostPending('nudge', async () => ({ status: 'done' }));
    await mum.settled();
    expect(runs).toBe(1);
    expect(reasons(mum, 'recurring')).toEqual([]); // it used to read signer-asleep here, from the placeholder
    await t.runtime.closeProfile();
    expect(w.errors).toEqual([]);
  });

  it('the batch keeps its own words: signer-asleep while its request is out (the lane rewrite never touches it)', async () => {
    const w = await world();
    w.signer.asleep();
    const t = w.tab();
    const res = await t.runtime.openProfile(w.rows.mum);
    if (!res.ok) throw new Error('open refused');
    const mum = res.session;
    await until(() => w.signer.count('sign_event', 4461) === 1, "Mum's own batch is asked");
    await until(() => reasons(mum, 'batch').length > 0, 'the batch is shown waiting');
    expect(reasons(mum, 'batch')).toEqual(['signer-asleep']);
    w.signer.wake();
    await mum.settled();
    await t.runtime.closeProfile();
    expect(w.errors).toEqual([]);
  });
});
