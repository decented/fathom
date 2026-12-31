import { finalizeEvent, getEventHash } from 'nostr-tools/pure';
import { setImmediate } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import { createNip55Signers, type Nip55Answer, type Nip55Bridge, type Nip55Request } from '../platform/android/nip55';
import { fakeClock, fakeSigner } from '../../../test/fake-signer';
import { channelHub, fakeEnv, type FakeSessionKeys, sessionKeys } from '../../../test/fakes/runtime-fakes';
import {
  type ClientKey,
  type DeviceKey,
  deviceItemId,
  inProcessLocks,
  type KeyStore,
  memoryKeyStore,
  memoryStore,
  META,
  newDeviceKey,
  parseWire,
  readFactTags,
  readRootsIndex,
  rootKeyName,
  type Snapshot,
  type Store,
  utf8,
  verifySignedEvent,
  wireJson,
} from '../core';
import { insecureSeededRng } from '../core/ports';
import { reconnectSigner as browserReconnectSigner, SIGNER_PERMS } from '../platform/browser/signer';
import { setupSeq } from './device-db';
import { memoryDeviceDb } from './device-db-memory';
import { answerUsedBefore, canRemoveSetup, chooseSetup, CorruptSetup, firstRunNeeds, holdsFamilyData, readSetup, type RemoveSetupPorts, removalNeedsStore, removeSetup, runFirstRun, signIn, type SignInPorts, type SetupAnswers, shortNpub, unfinishedSetups } from './first-run';
import { writerLockName } from './key-names';
import { readDeviceKey, readSessionKey, readSetupAnswers, readSetupSigned, readSetupTemplate, readSignerConnection, SESSION_KEY_NAME, SETUP_SIGNED_NAME, SETUP_TEMPLATE_NAME, writeSetupSigned, writeSetupTemplate } from './key-names';
import { createProfile, type ProfileRow } from './profiles';
import { nextRecord } from './records';
import { createRuntime, type ProfileSession, type Runtime } from './runtime';
import type { RuntimePorts, SessionSigner } from './runtime-ports';

// Spec 01 §2 (sign-in, Allow always), 01 §4 (first run "in detail"), 02 §2 (self-binding), 04 §3 (the vault), 05 §4 (the exchange),
// 03 §3 (an asleep signer waits). M2 plan Task 8. Test PINs are 123456 (none is set at first run: grace mode).

// A fake bunker stands behind signet-login's `createBunkerSigner` for the Heartwood hand-off tests at the end of this file; every other test here reconnects through the world's own port. The mock is file-wide: `createBunkerSignerFromNostrConnect` is a bare `vi.fn()` for every test in this file, so a test that wants the real library belongs in another file.
const bunker = vi.hoisted(() => ({ createBunkerSigner: vi.fn() }));
vi.mock('signet-login', async (importOriginal) => {
  const actual = await importOriginal<typeof import('signet-login')>();
  return { buildNostrConnectUri: actual.buildNostrConnectUri, createBunkerSigner: bunker.createBunkerSigner, createBunkerSignerFromNostrConnect: vi.fn() };
});

const START_MS = 1_800_000_000_000;
const BUNKER = 'bunker://' + 'ab'.repeat(32) + '?relay=wss%3A%2F%2Frelay.primal.net';
const ANSWERS: SetupAnswers = { kind: 'solo', style: 'journal', name: 'Alex', colour: 'teal', deviceLabel: 'Alex laptop', platform: 'web' };

/** Lets promise chains and actual cold module IO settle without advancing the fake clock. */
async function until(cond: () => boolean | Promise<boolean>, what = 'condition'): Promise<void> {
  const deadline = performance.now() + 15_000;
  do {
    if (await cond()) return;
    await setImmediate();
  } while (performance.now() < deadline);
  throw new Error(`never became true: ${what}`);
}

/** A KeyStore that remembers every name ever written, so a test can say "no root was ever stored". */
function recordingKeyStore(): KeyStore & { names: Set<string>; clear(): void } {
  let inner = memoryKeyStore();
  const names = new Set<string>();
  return {
    names,
    get: (n) => inner.get(n),
    put: (n, v) => {
      names.add(n);
      return inner.put(n, v);
    },
    delete: (n) => inner.delete(n),
    // What `destroy()` does to the real thing: every value goes (the names stay recorded, so a test can still say what was ever written).
    clear: () => {
      inner = memoryKeyStore();
    },
  };
}

function world(o: { allowAlways?: boolean } = {}) {
  const clock = fakeClock(START_MS);
  const locks = inProcessLocks();
  const db = memoryDeviceDb();
  const rng = insecureSeededRng('first-run');
  const identity = newDeviceKey(rng);
  // `refuse4464`: My Signet declines the record kind (a refusal, 14 §3).
  const policy = { refuse4464: false };
  const signer = fakeSigner({ key: identity, clock, approve: (req) => !(policy.refuse4464 && req.kind === 4464), ...(o.allowAlways === undefined ? {} : { allowAlways: o.allowAlways }) });
  const errors: unknown[] = [];
  const stores = new Map<string, Store>();
  const inner = new Map<string, ReturnType<typeof recordingKeyStore>>();
  const hub = channelHub();
  let paired: SessionSigner | null = null;
  const pairings: { device: string; uri: string }[] = [];
  const persistCalls = { n: 0 };
  const deletedStores: string[] = [];

  const signInPorts: SignInPorts = {
    db,
    rng,
    clock,
    keyStoreFor: (id) => {
      if (!inner.has(id)) inner.set(id, recordingKeyStore());
      return sessionKeys(inner.get(id)!);
    },
    // The in-memory form of the browser's `deleteIdbStore`: the profile's database is gone.
    deleteStore: async (device) => {
      stores.delete(device);
      deletedStores.push(device);
    },
    // The browser's pairing, with the fake My Signet behind it: the pairing is checked against the permissions Fathom asks for (01 §2).
    pairSigner: async ({ client, onUri }) => {
      const uri = `nostrconnect://${client.pubkey}?perms=${SIGNER_PERMS.join(',')}`;
      pairings.push({ device: client.pubkey, uri });
      onUri(uri);
      paired = await signer.pair({ clientPubkey: client.pubkey, perms: [...SIGNER_PERMS] });
      return { signer: paired, bunkerUri: BUNKER };
    },
    // The same round trip as the platform's checkAllowAlways (src/lib/platform/browser/signer.ts).
    checkAllowAlways: async (s) => {
      const sealed = await s.nip44.encrypt(s.pubkey, 'fathom: allow-always check');
      const opened = await s.nip44.decrypt(s.pubkey, sealed);
      if (opened !== 'fathom: allow-always check') throw Object.assign(new Error('different text'), { name: 'SignerRejected' });
    },
  };

  const keyStores: FakeSessionKeys[] = [];
  const ports: RuntimePorts = {
    db,
    locks,
    clock,
    timers: clock,
    rng,
    env: fakeEnv(),
    writerChannel: hub.endpoint(),
    style: { set: () => undefined },
    openStore: async (dev) => {
      if (!stores.has(dev)) stores.set(dev, memoryStore());
      return stores.get(dev)!;
    },
    keyStoreFor: (id) => {
      const ks = signInPorts.keyStoreFor(id) as FakeSessionKeys;
      keyStores.push(ks);
      return ks;
    },
    // Reconnects to the paired connection (the stored URI names it): no new request is logged.
    reconnectSigner: async () => {
      if (paired === null) throw new Error('nothing paired');
      return paired;
    },
    openChildKeyStore: async () => {
      throw new Error('no children here');
    },
    persistStorage: async () => {
      persistCalls.n++;
      return true;
    },
    onError: (e) => errors.push(e),
  };

  const runtime: Runtime = createRuntime(ports);
  const store = (p: ProfileRow): Store => stores.get(p.device)!;
  const innerOf = (p: ProfileRow) => inner.get(p.id)!;
  /** Requests that are not the pairing handshake itself. */
  const signed = () => signer.requests.filter((r) => r.method !== 'connect');
  const count = (method: string, kind?: number) => signed().filter((r) => r.method === method && (kind === undefined || r.kind === kind)).length;

  return { paired: (): SessionSigner => paired!, deletedStores, clock, locks, db, rng, identity, signer, policy, errors, stores, inner, signInPorts, ports, runtime, persistCalls, pairings, store, innerOf, signed, count, keyStores };
}
type World = ReturnType<typeof world>;

async function signedIn(w: World): Promise<ProfileRow> {
  const r = await signIn(w.signInPorts, { onUri: () => undefined });
  if (!r.ok) throw new Error(`sign-in failed: ${r.reason}`);
  return r.profile;
}

/** Sign in, say "not used before", choose; stop before the work starts. */
async function readyToWork(w: World): Promise<ProfileRow> {
  const profile = await signedIn(w);
  expect(await answerUsedBefore(w.db, profile.id, false)).toEqual({ route: 'continue' });
  expect(await chooseSetup(w.signInPorts, profile.id, ANSWERS)).toEqual({ ok: true });
  return (await w.db.profile(profile.id))!;
}

async function open(w: World, profile: ProfileRow): Promise<ProfileSession> {
  const r = await w.runtime.openProfile(profile);
  if (!r.ok) throw new Error(`open failed: ${r.reason}`);
  await r.session.ready();
  return r.session;
}

/** The ports `removeSetup` runs on, over the world's locks and stores. */
const removePorts = (w: World, ks: FakeSessionKeys): RemoveSetupPorts => ({ db: w.db, keyStoreFor: () => ks, deleteStore: w.signInPorts.deleteStore, locks: w.locks, openStore: w.ports.openStore });

/** Replaces a profile's saved progress with `setup`, whatever it is (a test seam: the registry only takes progress compare-and-set). */
async function corruptSetup(w: World, id: string, setup: NonNullable<ProfileRow['setup']>): Promise<void> {
  const cur = (await w.db.profile(id))!.setup;
  expect((await w.db.updateSetup(id, setupSeq(cur), { setup })).ok).toBe(true);
}

const setupOf = async (w: World, p: ProfileRow) => readSetup((await w.db.profile(p.id))!);
const stateOf = async (w: World, p: ProfileRow) => (await setupOf(w, p))?.state;

/** Runs first run in an open session until the profile's state is `done`. */
async function finish(w: World, session: ProfileSession, p: ProfileRow, opts: Parameters<ProfileSession['wantFirstRun']>[0] = {}): Promise<void> {
  session.wantFirstRun(opts);
  await until(async () => (await stateOf(w, p)) === 'done', 'first run done');
  await session.settled();
}

function counts(snap: Snapshot, person: string) {
  const by: Record<string, number> = {};
  for (const it of snap.model.items.values()) if (it.vaultOwner === person && it.result.state && !it.result.state.tombstoned) by[it.type] = (by[it.type] ?? 0) + 1;
  return by;
}

describe('signIn through the Android signer (spec 01 §2, M5 task 5; a fake port, no plugin)', () => {
  const ports = async (over: Partial<SignInPorts> = {}) => {
    const w = world();
    const signer = await w.signer.pair({ clientPubkey: 'ab'.repeat(32), perms: [...SIGNER_PERMS] });
    const pairNip55 = vi.fn(async () => ({ signer }));
    const pairSigner = vi.fn(w.signInPorts.pairSigner);
    // The person says yes unless a test says otherwise (R7-02: the first approval names a key, and the person confirms it is theirs).
    const confirmPerson = vi.fn(async (_args: { person: string; signal?: AbortSignal }) => true);
    return { w, signer, pairNip55, pairSigner, confirmPerson, ports: { ...w.signInPorts, pairNip55, pairSigner, confirmPerson, ...over } };
  };
  const noUri = () => { throw new Error('a NIP-55 sign-in has no pairing URI'); };

  it('stores the device key and the link, makes no session key, and pairs nothing over NIP-46', async () => {
    const t = await ports();
    const r = await signIn(t.ports, { onUri: noUri, via: 'nip55' });
    if (!r.ok) throw new Error(r.reason);
    expect(t.pairSigner).not.toHaveBeenCalled();
    expect(r.profile).toMatchObject({ person: t.signer.pubkey, role: 'adult' });
    const ks = t.w.inner.get(r.profile.id)!;
    expect(await readSignerConnection(ks)).toEqual({ kind: 'nip55', person: t.signer.pubkey });
    expect(await ks.get('session')).toBeNull();
    expect((await readDeviceKey(ks))!.pubkey).toBe(r.profile.device);
  });

  describe('the person confirms the key My Signet answered with (R7-02)', () => {
    /** Everything a sign-in may have made so far: rows, the stored link, and the device's database. */
    const made = async (t: Awaited<ReturnType<typeof ports>>) => ({
      rows: (await t.w.db.profiles()).length,
      link: [...t.w.inner.values()].some((ks) => ks.names.has('signer')),
    });

    it('asks with the returned key, and no row or link exists until the person says yes', async () => {
      const t = await ports(), before: unknown[] = [];
      t.confirmPerson.mockImplementation(async () => { before.push(await made(t)); return true; });
      const r = await signIn(t.ports, { onUri: noUri, via: 'nip55' });
      if (!r.ok) throw new Error(r.reason);
      expect(t.confirmPerson).toHaveBeenCalledOnce();
      expect(t.confirmPerson.mock.calls[0]![0]).toMatchObject({ person: t.signer.pubkey });
      expect(before).toEqual([{ rows: 0, link: false }]);
      expect(await made(t)).toEqual({ rows: 1, link: true });
    });

    it('a no cancels the pairing and leaves nothing: no row, no link, no keys, no database, the connection closed', async () => {
      const close = vi.fn(), logout = vi.fn();
      const t = await ports();
      Object.assign(t.signer, { close, logout });
      t.confirmPerson.mockResolvedValue(false);
      expect(await signIn(t.ports, { onUri: noUri, via: 'nip55' })).toEqual({ ok: false, reason: 'pairing-failed', error: 'AbortError' });
      expect(await made(t)).toEqual({ rows: 0, link: false });
      for (const ks of t.w.inner.values()) expect(await readDeviceKey(ks)).toBeNull();
      expect(t.w.deletedStores).toHaveLength(1);
      expect(close).toHaveBeenCalledOnce();
    });

    it('leaving the screen while the question is open is a no', async () => {
      const t = await ports(), ctl = new AbortController();
      t.confirmPerson.mockImplementation(() => new Promise<boolean>(() => { ctl.abort(); }));
      expect(await signIn(t.ports, { onUri: noUri, via: 'nip55', signal: ctl.signal })).toEqual({ ok: false, reason: 'pairing-failed', error: 'AbortError' });
      expect(await made(t)).toEqual({ rows: 0, link: false });
    });

    it('a port that throws at once is a no: the device key goes, the connection closes, nothing is stored', async () => {
      const close = vi.fn(), t = await ports();
      Object.assign(t.signer, { close });
      t.confirmPerson.mockImplementation(() => { throw new Error('the epoch is retired'); });
      expect(await signIn(t.ports, { onUri: noUri, via: 'nip55' })).toEqual({ ok: false, reason: 'pairing-failed', error: 'AbortError' });
      expect(await made(t)).toEqual({ rows: 0, link: false });
      for (const ks of t.w.inner.values()) expect(await readDeviceKey(ks)).toBeNull();
      expect(t.w.deletedStores).toHaveLength(1);
      expect(close).toHaveBeenCalledOnce();
    });

    it('a build that cannot ask does not sign in: the key is never taken unconfirmed', async () => {
      const t = await ports();
      const { confirmPerson: _none, ...without } = t.ports;
      expect(await signIn(without, { onUri: noUri, via: 'nip55' })).toEqual({ ok: false, reason: 'pairing-failed', error: 'SignerUnavailable' });
      expect(await made(t)).toEqual({ rows: 0, link: false });
    });

    it('a person already here is refused without being asked', async () => {
      const t = await ports();
      const first = await signIn(t.ports, { onUri: noUri, via: 'nip55' });
      if (!first.ok) throw new Error(first.reason);
      t.confirmPerson.mockClear();
      const second = await signIn(t.ports, { onUri: noUri, via: 'nip55' });
      if (second.ok || second.reason !== 'already-here') throw new Error('expected already-here');
      expect(t.confirmPerson).not.toHaveBeenCalled();
    });
  });

  it('writes the row before the link, as a NIP-46 sign-in does', async () => {
    const t = await ports(), seen: (string | null)[] = [];
    const real = t.w.signInPorts.keyStoreFor;
    const r = await signIn({ ...t.ports, keyStoreFor: (id) => {
      const ks = real(id);
      const put = ks.put.bind(ks);
      ks.put = async (name, value) => { if (name === 'signer') seen.push((await t.w.db.profile(id))?.id ?? null); return put(name, value); };
      return ks;
    } }, { onUri: noUri, via: 'nip55' });
    if (!r.ok) throw new Error(r.reason);
    expect(seen).toEqual([r.profile.id]);
  });

  it('a link that will not write leaves the listed row and closes the connection, reported to the caller', async () => {
    const t = await ports(), close = vi.fn();
    const real = t.w.signInPorts.keyStoreFor;
    const p = signIn({ ...t.ports, pairNip55: async () => ({ signer: Object.assign(t.signer, { close }) }), keyStoreFor: (id) => {
      const ks = real(id);
      const put = ks.put.bind(ks);
      ks.put = async (name, value) => { if (name === 'signer') throw Object.assign(new Error('closed under it'), { name: 'Locked' }); return put(name, value); };
      return ks;
    } }, { onUri: noUri, via: 'nip55' });
    await expect(p).rejects.toMatchObject({ name: 'Locked' });
    expect(close).toHaveBeenCalledOnce();
    expect((await t.w.db.profiles()).map((row) => row.person)).toEqual([t.signer.pubkey]);
  });

  it('a pairing that fails keeps nothing, and says which of the four it was', async () => {
    for (const name of ['SignerUnavailable', 'SignerRejected', 'TimeoutError', 'AbortError'] as const) {
      const t = await ports({ pairNip55: async () => { throw Object.assign(new Error('no'), { name }); } });
      expect(await signIn(t.ports, { onUri: noUri, via: 'nip55' })).toEqual({ ok: false, reason: 'pairing-failed', error: name });
      expect(await t.w.db.profiles()).toEqual([]);
    }
  });

  it('a build with no Android signer fails as unavailable', async () => {
    const t = await ports();
    const { pairNip55: _none, ...without } = t.ports;
    expect(await signIn(without, { onUri: noUri, via: 'nip55' })).toEqual({ ok: false, reason: 'pairing-failed', error: 'SignerUnavailable' });
  });

  it('"Allow always" off leaves a cancel that removes the setup and names no connection', async () => {
    const t = await ports({ checkAllowAlways: async () => { throw Object.assign(new Error('off'), { name: 'SignerRejected' }); } });
    const r = await signIn(t.ports, { onUri: noUri, via: 'nip55' });
    if (r.ok || r.reason !== 'allow-always-off') throw new Error('expected the fix screen');
    expect(await r.cancel()).toEqual({ removed: true, disconnect: null });
    expect(await t.w.db.profiles()).toEqual([]);
  });

  it('the fix screen\'s button is a person\'s tap, so it may open My Signet; the check right after the approval is not', async () => {
    const allowed: number[] = [];
    let off = true, checks = 0;
    const t = await ports({ checkAllowAlways: async () => { checks++; if (off) throw Object.assign(new Error('off'), { name: 'SignerRejected' }); } });
    Object.assign(t.signer, { allowOneScreen: () => { allowed.push(checks); } });
    const r = await signIn(t.ports, { onUri: noUri, via: 'nip55' });
    if (r.ok || r.reason !== 'allow-always-off') throw new Error('expected the fix screen');
    expect(allowed).toEqual([]);
    off = false;
    const next = await r.retry();
    expect(next.ok).toBe(true);
    // The mark comes before the check it is for.
    expect(allowed).toEqual([1]);
  });

  it('a person already here is refused, and cancelling keeps the other profile', async () => {
    const t = await ports();
    const first = await signIn(t.ports, { onUri: noUri, via: 'nip55' });
    if (!first.ok) throw new Error(first.reason);
    const second = await signIn(t.ports, { onUri: noUri, via: 'nip55' });
    if (second.ok || second.reason !== 'already-here') throw new Error('expected already-here');
    expect(await second.cancel()).toEqual({ removed: true, disconnect: null });
    expect((await t.w.db.profiles()).map((row) => row.id)).toEqual([first.profile.id]);
  });
});

describe('signIn (spec 01 §2)', () => {
  it('makes the device key and the session key first, pairs with the session key as the client key and exactly the three perms plus NIP-44, stores the URI, makes the row at `paired`, then moves it to `signedIn`', async () => {
    const w = world();
    const uris: string[] = [];
    const r = await signIn(w.signInPorts, { onUri: (u) => uris.push(u) });
    if (!r.ok) throw new Error(r.reason);
    const p = r.profile;
    // The pairing used the session key as the client key, never the device key, and what the signer logged is the Fathom perm list (01 §2).
    const client = w.signer.pairings[0]!.clientPubkey;
    expect(client).not.toBe(p.device);
    expect(w.signer.pairings).toEqual([{ clientPubkey: client, perms: ['sign_event:4461', 'sign_event:4464', 'sign_event:4469', 'nip44_encrypt', 'nip44_decrypt'] }]);
    expect(uris).toHaveLength(1);
    expect(p).toMatchObject({ person: w.identity.pubkey, role: 'adult', setup: { v: 1, seq: 1, state: 'signedIn' }, lock: 'none' });
    // Device key, session key and signer URI are in the KeyStore under the names key-names.ts owns, and the session key is the pairing's client key (decision 3).
    const ks = sessionKeys(w.innerOf(p));
    await ks.unlockGrace();
    expect((await readDeviceKey(ks))!.pubkey).toBe(p.device);
    expect(await readSignerConnection(ks)).toMatchObject({ kind: 'connected', bunkerUri: BUNKER, client: { pubkey: client } });
    // One NIP-44 round trip: the Allow-always check (01 §2).
    expect(w.count('nip44_encrypt')).toBe(1);
    expect(w.count('nip44_decrypt')).toBe(1);
    expect(w.signed()).toHaveLength(2);
    expect(firstRunNeeds(p)).toBe('used-before');
  });

  it('the row exists from the pairing, at `paired`; "Allow always" off is a typed result with a retry, and turning it on and retrying completes the sign-in (spec 01 §4 "Resuming, in detail")', async () => {
    const w = world({ allowAlways: false });
    const r = await signIn(w.signInPorts, { onUri: () => undefined });
    if (r.ok || r.reason !== 'allow-always-off') throw new Error('expected allow-always-off');
    expect(r.error).toBe('SignerRejected');
    const [row] = await w.db.profiles();
    expect(readSetup(row!)).toMatchObject({ state: 'paired', seq: 0 });
    expect(firstRunNeeds(row!)).toBe('allow-always');
    w.signer.setAllowAlways(true);
    const again = await r.retry();
    expect(again.ok).toBe(true);
    expect(await w.db.profiles()).toHaveLength(1);
    expect(readSetup((await w.db.profile(row!.id))!)).toMatchObject({ state: 'signedIn', seq: 1 });
  });

  it('cancelling after a failed check removes the setup (row and keys) and says which connection to end in My Signet', async () => {
    const w = world({ allowAlways: false });
    const r = await signIn(w.signInPorts, { onUri: () => undefined });
    if (r.ok || r.reason !== 'allow-always-off') throw new Error('expected allow-always-off');
    const [row] = await w.db.profiles();
    const gone = await r.cancel();
    const client = w.signer.pairings[0]!.clientPubkey; expect(client).not.toBe(row!.device);
    expect(gone).toEqual({ removed: true, disconnect: { clientPubkey: client, shortNpub: shortNpub(client) } });
    expect(await w.db.profiles()).toEqual([]);
    expect(w.deletedStores).toEqual([row!.device]);
    const [only] = [...w.inner.values()];
    expect(await only!.get('device')).toBeNull();
    expect(await only!.get('signer')).toBeNull();
  });

  // Spec 01 §2, §4: the person can always stop, also while the signer has gone quiet in the middle of the check.
  const quietCheck = () => {
    let calls = 0, answer!: () => void;
    const held = new Promise<void>((done) => { answer = done; });
    return { check: async (): Promise<void> => { if (++calls === 1) throw Object.assign(new Error('off'), { name: 'SignerRejected' }); await held; }, answer, calls: () => calls };
  };

  it('stopping while a retried check waits removes the set-up at once, not when the signer answers', async () => {
    const w = world(), quiet = quietCheck(), stop = new AbortController();
    const r = await signIn({ ...w.signInPorts, checkAllowAlways: quiet.check }, { onUri: () => undefined, signal: stop.signal });
    if (r.ok || r.reason !== 'allow-always-off') throw new Error('expected allow-always-off');
    const again = r.retry();
    await until(() => quiet.calls() === 2, 'asked again');
    stop.abort();
    expect(await again).toEqual({ ok: false, reason: 'pairing-failed', error: 'AbortError' });
    expect(await w.db.profiles()).toEqual([]);
    expect(w.deletedStores).toHaveLength(1);
    // A late answer brings nothing back.
    quiet.answer();
    await Promise.resolve();
    expect(await w.db.profiles()).toEqual([]);
  });

  it('stopping while the first check waits removes the set-up too', async () => {
    const w = world(), stop = new AbortController();
    let asked = false;
    const first = signIn({ ...w.signInPorts, checkAllowAlways: () => { asked = true; return new Promise<void>(() => undefined); } }, { onUri: () => undefined, signal: stop.signal });
    await until(() => asked, 'asked');
    expect(await w.db.profiles()).toHaveLength(1);
    stop.abort();
    expect(await first).toEqual({ ok: false, reason: 'pairing-failed', error: 'AbortError' });
    expect(await w.db.profiles()).toEqual([]);
  });

  it('two cancels are one removal, and one that failed part-way can be tried again', async () => {
    const w = world({ allowAlways: false });
    let broken = true, destroyed = 0;
    const ports: SignInPorts = {
      ...w.signInPorts,
      keyStoreFor: (id) => {
        const ks = w.signInPorts.keyStoreFor(id);
        // As the browser's KeyStore: a second destroy is refused.
        return { ...ks, destroy: async () => { if (++destroyed > 1) throw Object.assign(new Error('gone'), { name: 'Destroyed' }); await ks.destroy(); } };
      },
      deleteStore: async (device) => { if (broken) throw new Error('the database is held'); await w.signInPorts.deleteStore(device); },
    };
    const r = await signIn(ports, { onUri: () => undefined });
    if (r.ok || r.reason !== 'allow-always-off') throw new Error('expected allow-always-off');
    await expect(r.cancel()).rejects.toThrow('the database is held');
    expect(await w.db.profiles()).toHaveLength(1);
    broken = false;
    const [a, b] = await Promise.all([r.cancel(), r.cancel()]);
    expect(a).toEqual(b);
    expect(a).toMatchObject({ removed: true });
    expect(w.deletedStores).toHaveLength(1);
    expect(await w.db.profiles()).toEqual([]);
  });

  it('a pairing that fails leaves nothing behind (no device key, no profile)', async () => {
    const w = world();
    const ports: SignInPorts = { ...w.signInPorts, pairSigner: async () => Promise.reject(Object.assign(new Error('no'), { name: 'TimeoutError' })) };
    const r = await signIn(ports, { onUri: () => undefined });
    expect(r).toEqual({ ok: false, reason: 'pairing-failed', error: 'TimeoutError' });
    expect(await w.db.profiles()).toEqual([]);
    const [only] = [...w.inner.values()];
    expect(await only!.get('device')).toBeNull();
  });

  it('zeroes the session key it made (the adapter has its own copy) and a person already on this device is refused', async () => {
    const w = world();
    let seen: ClientKey | null = null;
    const ports: SignInPorts = { ...w.signInPorts, pairSigner: async (a) => ((seen = a.client), w.signInPorts.pairSigner(a)) };
    expect((await signIn(ports, { onUri: () => undefined })).ok).toBe(true);
    expect([...seen!.secretKey].every((b) => b === 0)).toBe(true);
    const again = await signIn(w.signInPorts, { onUri: () => undefined });
    expect(again).toMatchObject({ ok: false, reason: 'already-here' });
    if (!again.ok && again.reason === 'already-here') await again.cancel();
    expect(await w.db.profiles()).toHaveLength(1);
  });
});

describe('an unfinished setup is visible and has a way out (spec 01 §4 "Resuming, in detail", 17 S10)', () => {
  it('a tab discarded at the "Allow always" fix leaves a `paired` row: the picker lists it, Continue runs the check as part of the work, and a refusal stops until the person retries', async () => {
    const w = world({ allowAlways: false });
    const r = await signIn(w.signInPorts, { onUri: () => undefined });
    if (r.ok || r.reason !== 'allow-always-off') throw new Error('expected allow-always-off');
    // The tab goes away: neither retry nor cancel is called.
    const [row] = await w.db.profiles();
    expect(await unfinishedSetups(w.db)).toEqual([{ profileId: row!.id, name: row!.name, colour: row!.colour, state: 'paired', next: 'allow-always' }]);
    // Continue: open the profile (it reconnects with the stored URI) and ask for the work.
    const s = await open(w, row!);
    s.wantFirstRun();
    await until(() => s.state().scheduler.waiting.some((x) => x.what === 'first-run' && x.reason === 'signer-refused'), 'refused');
    expect(s.state().scheduler.waiting[0]).toMatchObject({ detail: 'allow-always-off' });
    expect(await stateOf(w, row!)).toBe('paired');
    // The person turns "Allow always" on in My Signet and asks again.
    w.signer.setAllowAlways(true);
    s.retry();
    await until(async () => (await stateOf(w, row!)) === 'signedIn', 'signedIn');
    await s.settled();
    expect(firstRunNeeds((await w.db.profile(row!.id))!)).toBe('used-before');
    expect(w.errors).toEqual([]);
    await s.close();
  });

  it('over NIP-55 a resumed check is the signer\'s own silent one: a plain round trip, which a screen could answer, proves nothing', async () => {
    const w = world({ allowAlways: false });
    const r = await signIn(w.signInPorts, { onUri: () => undefined });
    if (r.ok || r.reason !== 'allow-always-off') throw new Error('expected allow-always-off');
    const [row] = await w.db.profiles();
    // The round trip would pass, as it would by putting My Signet's screen up for each half; the connection's own check says no grant.
    w.signer.setAllowAlways(true);
    const connected = w.paired();
    let granted = false, tapped = 0;
    Object.assign(connected, {
      checkAllowAlways: async () => { if (!granted) throw Object.assign(new Error('off'), { name: 'SignerRejected' }); },
      allowOneScreen: () => { tapped++; },
    });
    const s = await open(w, row!);
    s.wantFirstRun();
    await until(() => s.state().scheduler.waiting.some((x) => x.what === 'first-run' && x.reason === 'signer-refused'), 'refused');
    expect(s.state().scheduler.waiting[0]).toMatchObject({ detail: 'allow-always-off' });
    expect(await stateOf(w, row!)).toBe('paired');
    // Try again on the fix screen is a person's tap.
    granted = true;
    s.retry();
    await until(async () => (await stateOf(w, row!)) === 'signedIn', 'signedIn');
    expect(tapped).toBe(1);
    await s.settled();
    await s.close();
  });

  it('over the real adapter, the fix screen\'s button opens My Signet once: the first half may show its screen, the second never does, and "Allow once" doesn\'t pass', async () => {
    const w = world({ allowAlways: false });
    const r = await signIn(w.signInPorts, { onUri: () => undefined });
    if (r.ok || r.reason !== 'allow-always-off') throw new Error('expected allow-always-off');
    const [row] = await w.db.profiles();
    // My Signet by reading its `planNip55`: no grant, no silent answer. A screen opens only for a call marked asked, and what the person chooses there is `choice`.
    const asked: { method: string; asked: boolean }[] = [];
    let screens = 0, granted = false, choice: 'back' | 'once' | 'always' = 'back';
    const deferred = (): Error => Object.assign(new Error('no answer'), { code: 'SignerDeferred' });
    const answer = (args: Nip55Request, via: 'provider' | 'intent'): Nip55Answer => ({ result: args.method === 'nip44_encrypt' ? `sealed:${args.payload}` : args.payload!.slice('sealed:'.length), via });
    const bridge: Nip55Bridge = {
      status: async () => ({ state: 'ok' }), reset: async () => undefined, cancel: async () => undefined,
      request: async (args) => {
        if (args.method === 'get_public_key') return { result: row!.person, via: 'provider' };
        asked.push({ method: args.method, asked: args.asked === true });
        if (granted) return answer(args, 'provider');
        if (args.asked !== true) throw deferred();
        screens++;
        if (choice === 'back') throw deferred();
        if (choice === 'always') granted = true;
        return answer(args, 'intent');
      },
    };
    const real = await createNip55Signers(bridge, { monotonic: () => w.clock.nowSeconds() * 1000, wall: () => w.clock.nowSeconds() * 1000 }).connect({ person: row!.person });
    Object.assign(w.paired(), { checkAllowAlways: real.checkAllowAlways, allowOneScreen: real.allowOneScreen, screenAllowed: real.screenAllowed });
    const s = await open(w, row!);
    const refusedAgain = (n: number) => until(() => asked.length >= n && s.state().scheduler.waiting.some((x) => x.what === 'first-run' && x.detail === 'allow-always-off'), 'the fix screen');

    // Resuming opens nothing.
    s.wantFirstRun();
    await refusedAgain(1);
    await s.settled();
    expect(asked).toEqual([{ method: 'nip44_encrypt', asked: false }]);
    expect(screens).toBe(0);

    // The button, then Back: one screen, the fix screen again, and nothing reopens.
    asked.length = 0;
    s.retry();
    await refusedAgain(1);
    await s.settled();
    expect(asked).toEqual([{ method: 'nip44_encrypt', asked: true }]);
    expect(screens).toBe(1);
    await w.clock.advance(30_000);
    await s.settled();
    expect(screens).toBe(1);

    // The button, then "Allow once": the screen answers the first half, the second has no silent answer, and it doesn't pass.
    asked.length = 0;
    choice = 'once';
    s.retry();
    await refusedAgain(2);
    await s.settled();
    expect(asked).toEqual([{ method: 'nip44_encrypt', asked: true }, { method: 'nip44_decrypt', asked: false }]);
    expect(screens).toBe(2);
    expect(await stateOf(w, row!)).toBe('paired');

    // The button, then "Allow always": it passes, on one more screen.
    asked.length = 0;
    choice = 'always';
    s.retry();
    await until(async () => (await stateOf(w, row!)) === 'signedIn', 'signedIn');
    expect(asked).toEqual([{ method: 'nip44_encrypt', asked: true }, { method: 'nip44_decrypt', asked: false }]);
    expect(screens).toBe(3);
    await s.settled();
    await s.close();
  });

  it('Remove repeated after the keys went (a native vault says `Destroyed`) finishes', async () => {
    const w = world({ allowAlways: false });
    const r = await signIn(w.signInPorts, { onUri: () => undefined });
    if (r.ok || r.reason !== 'allow-always-off') throw new Error('expected allow-always-off');
    const [row] = await w.db.profiles();
    const ks = w.signInPorts.keyStoreFor(row!.id) as FakeSessionKeys;
    ks.destroy = () => Promise.reject(Object.assign(new Error('gone'), { name: 'Destroyed' }));
    expect(await removeSetup(removePorts(w, ks), row!.id)).toMatchObject({ removed: true });
    expect(await w.db.profile(row!.id)).toBeNull();
  });

  for (const [slot, value, named] of [['missing', null, 'device'], ['unreadable', utf8('nope'), 'nothing']] as const) it(`Remove with a session key ${slot}: a trial row is the device key's, and an unreadable value names nothing`, async () => {
    const w = world({ allowAlways: false });
    const r = await signIn(w.signInPorts, { onUri: () => undefined });
    if (r.ok || r.reason !== 'allow-always-off') throw new Error('expected allow-always-off');
    const [row] = await w.db.profiles();
    const inner = w.innerOf(row!);
    if (value === null) await inner.delete(SESSION_KEY_NAME); else await inner.put(SESSION_KEY_NAME, value);
    const res = await removeSetup(removePorts(w, w.signInPorts.keyStoreFor(row!.id) as FakeSessionKeys), row!.id);
    expect(res).toEqual({ removed: true, disconnect: named === 'device' ? { clientPubkey: row!.device, shortNpub: shortNpub(row!.device) } : null });
  });

  it('Remove logs out on the session key before the keys go; a Signet that fails it stops nothing (01 §2)', async () => {
    const w = world({ allowAlways: false });
    const r = await signIn(w.signInPorts, { onUri: () => undefined });
    if (r.ok || r.reason !== 'allow-always-off') throw new Error('expected allow-always-off');
    const [row] = await w.db.profiles();
    const ks = w.signInPorts.keyStoreFor(row!.id) as FakeSessionKeys;
    const session = (await readSessionKey(w.innerOf(row!)))!.pubkey;
    const clients: string[] = [];
    const res = await removeSetup({ ...removePorts(w, ks), reconnectSigner: async (a) => { clients.push(a.client.pubkey); expect(ks.destroyed).toBe(false); throw new Error('no route'); } }, row!.id);
    expect(clients).toEqual([session]);
    expect(res).toMatchObject({ removed: true, disconnect: { clientPubkey: session } });
    expect(ks.destroyed).toBe(true);
  });

  it('Remove destroys the KeyStore and the row, and says which connection to disconnect in My Signet; a finished profile is not removable this way', async () => {
    const w = world({ allowAlways: false });
    const r = await signIn(w.signInPorts, { onUri: () => undefined });
    if (r.ok || r.reason !== 'allow-always-off') throw new Error('expected allow-always-off');
    const [row] = await w.db.profiles();
    const ks = w.signInPorts.keyStoreFor(row!.id) as FakeSessionKeys;
    const session = (await readSessionKey(w.innerOf(row!)))!.pubkey;
    expect(session).not.toBe(row!.device);
    const res = await removeSetup(removePorts(w, ks), row!.id);
    expect(res).toEqual({ removed: true, disconnect: { clientPubkey: session, shortNpub: shortNpub(session) } });
    expect(shortNpub(session)).toMatch(/^npub1[a-z0-9]{7}…[a-z0-9]{8}$/);
    expect(ks.destroyed).toBe(true);
    expect(w.deletedStores).toEqual([row!.device]);
    expect(await w.db.profile(row!.id)).toBeNull();
    expect(await unfinishedSetups(w.db)).toEqual([]);
    expect(await removeSetup(removePorts(w, ks), row!.id)).toEqual({ removed: false, reason: 'no-profile' });
    // A finished profile (setup `done`) and one with no setup are not unfinished.
    const w2 = world();
    const p2 = await readyToWork(w2);
    const s = await open(w2, p2);
    await finish(w2, s, p2);
    await s.close();
    expect(await removeSetup(removePorts(w2, ks), p2.id)).toEqual({ removed: false, reason: 'not-unfinished' });
  });

  it('after Remove no database, KeyStore rows or registry row remain for that profile, even part-way through first run (spec 01 §4)', async () => {
    const w = world();
    const p = await readyToWork(w);
    const s = await open(w, p);
    let fired = false;
    s.wantFirstRun({
      checkpoint: (point) => {
        if (point === 'after-persist:v1Signed' && !fired) {
          fired = true;
          throw new Error('crash');
        }
      },
    });
    await until(() => fired);
    await s.settled();
    await s.close();
    // Part-way: the database exists and holds the root lock, the KeyStore holds the device key, the signer URI, a root and the sealed template.
    expect(w.stores.has(p.device)).toBe(true);
    const inner = w.innerOf(p);
    expect(await inner.get('device')).not.toBeNull();
    expect(await readSetupTemplate(inner, 'v1')).not.toBeNull();
    const rootNames = [...inner.names].filter((n) => n.startsWith('root:'));
    expect(rootNames).toHaveLength(1);
    const ks = w.signInPorts.keyStoreFor(p.id) as FakeSessionKeys;
    const session = (await readSessionKey(inner))!.pubkey;
    const res = await removeSetup(removePorts(w, ks), p.id);
    expect(res).toMatchObject({ removed: true, disconnect: { clientPubkey: session } });
    expect(w.stores.has(p.device)).toBe(false);
    expect(ks.destroyed).toBe(true);
    for (const name of ['device', 'signer', 'session', 'meta', 'setup:template', 'setup:signed', ...rootNames]) expect(await inner.get(name), name).toBeNull();
    expect(await w.db.profile(p.id)).toBeNull();
    expect(await w.db.profiles()).toEqual([]);
  });

  it('unreadable progress is listed as `corrupt` (firstRunNeeds throws CorruptSetup) and Remove is the way out', async () => {
    const w = world();
    const p = await signedIn(w);
    await corruptSetup(w, p.id, { v: 1, seq: 4, state: 'rootLocked' }); // no answers, no vault
    const row = (await w.db.profile(p.id))!;
    expect(() => firstRunNeeds(row)).toThrow(CorruptSetup);
    expect(await unfinishedSetups(w.db)).toEqual([{ profileId: p.id, name: p.name, colour: p.colour, state: null, next: 'corrupt' }]);
    const ks = w.signInPorts.keyStoreFor(p.id) as FakeSessionKeys;
    expect((await removeSetup(removePorts(w, ks), p.id)).removed).toBe(true);
    expect(await w.db.profiles()).toEqual([]);
  });

  it('Remove refuses a finished profile whose progress cannot be read: a registry family id, or family data in the store, means finished (spec 01 §4, 05 §4, 05 §9)', async () => {
    const w = world();
    const p = await readyToWork(w);
    const s = await open(w, p);
    await finish(w, s, p);
    await s.close();
    const ks = w.signInPorts.keyStoreFor(p.id) as FakeSessionKeys;
    // The progress becomes unreadable: a future version, the old shape without a counter, or garbage. The family id on the row says finished.
    for (const bad of [{ v: 2, seq: 9, state: 'done' }, { v: 1, state: 'done' }, { junk: true }]) {
      await corruptSetup(w, p.id, bad);
      const row = (await w.db.profile(p.id))!;
      expect(() => firstRunNeeds(row)).toThrow(CorruptSetup);
      expect(await removeSetup(removePorts(w, ks), p.id), JSON.stringify(bad)).toEqual({ removed: false, reason: 'not-unfinished' });
    }
    expect(ks.destroyed).toBe(false);
    expect(await w.db.profile(p.id)).not.toBeNull();
    expect(w.deletedStores).toEqual([]);
    expect(w.stores.has(p.device)).toBe(true);
    // A row without the family id (a restored or edited registry) over a store that holds the family is refused too.
    const bare = await createProfile(w.db, { rng: w.rng, clock: w.clock }, { person: newDeviceKey(w.rng).pubkey, device: p.device, role: 'adult', name: 'Bare', colour: 'teal', setup: { v: 9 } });
    expect(bare.familyId).toBeUndefined();
    expect(await removeSetup(removePorts(w, ks), bare.id)).toEqual({ removed: false, reason: 'not-unfinished' });
    expect(await w.db.profile(bare.id)).not.toBeNull();
    expect(w.deletedStores).toEqual([]);
  });

  it('Remove refuses a profile whose setup is done, and a profile with no setup (spec 01 §4)', async () => {
    const w = world();
    const p = await readyToWork(w);
    const s = await open(w, p);
    await finish(w, s, p);
    await s.close();
    const ks = w.signInPorts.keyStoreFor(p.id) as FakeSessionKeys;
    expect(canRemoveSetup((await w.db.profile(p.id))!, false)).toBe(false);
    expect(await removeSetup(removePorts(w, ks), p.id)).toEqual({ removed: false, reason: 'not-unfinished' });
    expect(ks.destroyed).toBe(false);
    expect(w.deletedStores).toEqual([]);
    expect(await w.db.profile(p.id)).not.toBeNull();
    const plain = await createProfile(w.db, { rng: w.rng, clock: w.clock }, { person: newDeviceKey(w.rng).pubkey, device: newDeviceKey(w.rng).pubkey, role: 'child', name: 'Kit', colour: 'teal' });
    expect(canRemoveSetup(plain, false)).toBe(false);
    expect(await removeSetup(removePorts(w, ks), plain.id)).toEqual({ removed: false, reason: 'not-unfinished' });
  });

  it('a `usedBefore` setup can be removed until a restore has brought family data in, then only continued (spec 01 §4 "yes is final")', async () => {
    const w = world();
    const p = await signedIn(w);
    expect(await answerUsedBefore(w.db, p.id, true)).toEqual({ route: 'restore' });
    const ports = removePorts(w, w.signInPorts.keyStoreFor(p.id) as FakeSessionKeys);
    // No data yet (a root lock alone does not count): the precheck and Remove agree that it can go.
    let row = (await w.db.profile(p.id))!;
    expect(removalNeedsStore(row)).toBe(true);
    expect(await holdsFamilyData(ports, row)).toBe(false);
    expect(canRemoveSetup(row, false)).toBe(true);
    // Family data arrives in the store (the restore has begun): the precheck and Remove both refuse, and nothing is touched.
    const store = await w.ports.openStore(p.device);
    await store.commit({ meta: { [META.familyId]: 'a'.repeat(32) } });
    expect(await holdsFamilyData(ports, row)).toBe(true);
    expect(canRemoveSetup(row, true)).toBe(false);
    const ks = w.signInPorts.keyStoreFor(p.id) as FakeSessionKeys;
    expect(await removeSetup({ ...ports, keyStoreFor: () => ks }, p.id)).toEqual({ removed: false, reason: 'not-unfinished' });
    expect(ks.destroyed).toBe(false);
    expect(w.deletedStores).toEqual([]);
    expect(await w.db.profile(p.id)).not.toBeNull();
    // The registry's family id alone also says the data has arrived, whatever the store says.
    await w.db.updateProfile(p.id, { familyId: 'f'.repeat(32) });
    row = (await w.db.profile(p.id))!;
    expect(canRemoveSetup(row, false)).toBe(false);
    expect(await removeSetup(ports, p.id)).toEqual({ removed: false, reason: 'not-unfinished' });
  });

  it('a `usedBefore` setup with no data is removed: keys, database and row go, and the disconnect is reported', async () => {
    const w = world();
    const p = await signedIn(w);
    expect(await answerUsedBefore(w.db, p.id, true)).toEqual({ route: 'restore' });
    const ks = w.signInPorts.keyStoreFor(p.id) as FakeSessionKeys;
    const session = (await readSessionKey(w.innerOf(p)))!.pubkey;
    expect(await removeSetup(removePorts(w, ks), p.id)).toEqual({ removed: true, disconnect: { clientPubkey: session, shortNpub: shortNpub(session) } });
    expect(ks.destroyed).toBe(true);
    expect(w.deletedStores).toEqual([p.device]);
    expect(await w.db.profile(p.id)).toBeNull();
  });

  it('the precheck mirrors every refusal: unreadable progress with a family id or with data is refused, without either it is allowed', async () => {
    const w = world();
    const p = await signedIn(w);
    await corruptSetup(w, p.id, { junk: true });
    const row = (await w.db.profile(p.id))!;
    expect(canRemoveSetup(row, false)).toBe(true);
    expect(canRemoveSetup(row, true)).toBe(false);
    expect(canRemoveSetup({ ...row, familyId: 'f'.repeat(32) }, false)).toBe(false);
    // A readable, unfinished setup before the answer needs no look at the store.
    const w2 = world();
    const q = await signedIn(w2);
    expect(removalNeedsStore((await w2.db.profile(q.id))!)).toBe(false);
    expect(canRemoveSetup((await w2.db.profile(q.id))!, true)).toBe(true);
  });

  it('unreadable progress part-way through (only the root lock in the store) is still removable', async () => {
    const w = world();
    const p = await readyToWork(w);
    const s = await open(w, p);
    let fired = false;
    s.wantFirstRun({
      checkpoint: (point) => {
        if (point === 'after-persist:v1Signed' && !fired) {
          fired = true;
          throw new Error('crash');
        }
      },
    });
    await until(() => fired);
    await s.settled();
    await s.close();
    await corruptSetup(w, p.id, { v: 1, seq: 99, state: 'rootLocked' });
    const ks = w.signInPorts.keyStoreFor(p.id) as FakeSessionKeys;
    expect((await removeSetup(removePorts(w, ks), p.id)).removed).toBe(true);
    expect(w.stores.has(p.device)).toBe(false);
  });

  it('Remove takes the profile\'s writer lock and refuses while another tab holds it (spec 05 §4 one writer)', async () => {
    const w = world();
    const p = await readyToWork(w);
    const ks = w.signInPorts.keyStoreFor(p.id) as FakeSessionKeys;
    const other = await w.locks.tryHold(writerLockName(p.device)); // another tab has the profile open
    expect(other).not.toBeNull();
    expect(await removeSetup(removePorts(w, ks), p.id)).toEqual({ removed: false, reason: 'open-elsewhere' });
    expect(ks.destroyed).toBe(false);
    expect(await w.db.profile(p.id)).not.toBeNull();
    other!.release();
    expect((await removeSetup(removePorts(w, ks), p.id)).removed).toBe(true);
    // The lock is released afterwards.
    const again = await w.locks.tryHold(writerLockName(p.device));
    expect(again).not.toBeNull();
    again!.release();
  });

  it('a crash between the profile row and the signer URI leaves a listed, removable setup, never a paired key nobody lists (spec 01 §4)', async () => {
    const w = world();
    const crashing: SignInPorts = {
      ...w.signInPorts,
      keyStoreFor: (id) => {
        const base = w.signInPorts.keyStoreFor(id);
        return {
          ...base,
          put: async (name, value) => {
            if (name === 'signer') throw new Error('crash');
            return base.put(name, value);
          },
        };
      },
    };
    await expect(signIn(crashing, { onUri: () => undefined })).rejects.toThrow('crash');
    const [row] = await w.db.profiles();
    expect(row).toBeDefined();
    expect(await unfinishedSetups(w.db)).toEqual([{ profileId: row!.id, name: row!.name, colour: row!.colour, state: 'paired', next: 'allow-always' }]);
    expect(await readSignerConnection(w.innerOf(row!))).toEqual({ kind: 'none' });
    const ks = w.signInPorts.keyStoreFor(row!.id) as FakeSessionKeys;
    expect((await removeSetup(removePorts(w, ks), row!.id)).removed).toBe(true);
    expect(await w.db.profiles()).toEqual([]);
  });
});

describe('the answers (spec 01 §4 steps 2-3, 15 §2)', () => {
  it('"used it before: yes" is final: state usedBefore, routed to restore; no vault is ever made and a later "no" or choosing is refused', async () => {
    const w = world();
    const p = await signedIn(w);
    expect(await answerUsedBefore(w.db, p.id, true)).toEqual({ route: 'restore' });
    expect(await stateOf(w, p)).toBe('usedBefore');
    expect(firstRunNeeds((await w.db.profile(p.id))!)).toBe('restore');
    expect(await answerUsedBefore(w.db, p.id, false)).toEqual({ route: 'wrong-state' });
    expect(await answerUsedBefore(w.db, p.id, true)).toEqual({ route: 'restore' });
    expect(await chooseSetup(w.signInPorts, p.id, ANSWERS)).toEqual({ ok: false, reason: 'wrong-state' });
    // Even if the work is asked for, it makes no vault and touches no root.
    const s = await open(w, p);
    s.wantFirstRun();
    await s.settled();
    expect(await stateOf(w, p)).toBe('usedBefore');
    expect([...w.innerOf(p).names].filter((n) => n.startsWith('root'))).toEqual([]);
    expect((await s.fathom().snapshot()) ?? null).toBeNull();
    expect(s.state().scheduler.waiting.map((x) => x.what)).toEqual(['first-run']);
    expect(s.state().scheduler.waiting[0]).toMatchObject({ reason: 'signer-refused', detail: 'used-before' });
    await s.close();
  });

  it('"yes" after "no" is final too: it is taken, not skipped to a vault on the next launch (review 1a)', async () => {
    const w = world();
    const p = await signedIn(w);
    expect(await answerUsedBefore(w.db, p.id, false)).toEqual({ route: 'continue' });
    expect(await chooseSetup(w.signInPorts, p.id, ANSWERS)).toEqual({ ok: true });
    expect(await answerUsedBefore(w.db, p.id, true)).toEqual({ route: 'restore' });
    expect(firstRunNeeds((await w.db.profile(p.id))!)).toBe('restore');
    const s = await open(w, (await w.db.profile(p.id))!);
    s.wantFirstRun();
    await s.settled();
    expect([...w.innerOf(p).names].filter((n) => n.startsWith('root'))).toEqual([]);
    await s.close();
  });

  it('"no" moves to asked; choosing moves to styled and copies name, colour and role to the profile row', async () => {
    const w = world();
    const p = await signedIn(w);
    expect(await chooseSetup(w.signInPorts, p.id, ANSWERS)).toEqual({ ok: false, reason: 'wrong-state' });
    await answerUsedBefore(w.db, p.id, false);
    expect(firstRunNeeds((await w.db.profile(p.id))!)).toBe('setup');
    expect(await chooseSetup(w.signInPorts, p.id, { ...ANSWERS, kind: 'family' })).toEqual({ ok: true });
    const row = (await w.db.profile(p.id))!;
    expect(row).toMatchObject({ name: 'Alex', colour: 'teal', role: 'guardian' });
    expect(readSetup(row)).toMatchObject({ state: 'styled', answers: { kind: 'family', name: 'Alex' } });
    // The style, device label and platform are sealed in the KeyStore, not on the row (05 §4).
    expect(await readSetupAnswers(w.innerOf(p))).toEqual({ deviceLabel: ANSWERS.deviceLabel, platform: ANSWERS.platform, style: 'journal' });
    expect(firstRunNeeds(row)).toBe('work');
    // The answers can change until the vault exists; the family id and settings item do not.
    const before = readSetup(row)!.answers!;
    await chooseSetup(w.signInPorts, p.id, { ...ANSWERS, style: 'worklog' });
    const after = readSetup((await w.db.profile(p.id))!)!.answers!;
    expect((await readSetupAnswers(w.innerOf(p)))?.style).toBe('worklog');
    expect([after.familyId, after.settingsItem]).toEqual([before.familyId, before.settingsItem]);
  });

  it('progress is written compare-and-set: a changed answer is not lost to the work, and the work does not run over a changed answer (review 4)', async () => {
    const w = world();
    const p = await readyToWork(w);
    const s = await open(w, p);
    // An answer sent once the vault ids are on disk is refused (the answers are fixed from `vaultCreated`), not written over the work's state.
    let changed = false;
    s.wantFirstRun({
      checkpoint: async (point) => {
        if (point !== 'after-persist:vaultCreated' || changed) return;
        changed = true;
        expect(await chooseSetup(w.signInPorts, p.id, { ...ANSWERS, style: 'worklog' })).toEqual({ ok: false, reason: 'wrong-state' });
      },
    });
    await until(async () => (await stateOf(w, p)) === 'done', 'done');
    expect(readSetup((await w.db.profile(p.id))!)).toEqual({ v: 1, seq: expect.any(Number), state: 'done' });
    const settings = [...s.snapshot()!.model.items.values()].find((i) => i.type === 'settings')!;
    expect(settings.result.state!.fields).toEqual({ style: 'journal' });
    await s.close();
    // And the other order: an answer written between the work's read and its write makes the work's write lose, never overwrite.
    const w2 = world();
    const p2 = await readyToWork(w2);
    const raced = await w2.db.profile(p2.id);
    const seq = readSetup(raced!)!.seq;
    expect(await chooseSetup(w2.signInPorts, p2.id, { ...ANSWERS, style: 'captain' })).toEqual({ ok: true });
    const lost = await w2.db.updateSetup(p2.id, seq, { setup: { v: 1, seq: seq + 1, state: 'vaultCreated' } });
    expect(lost).toEqual({ ok: false, reason: 'conflict' });
    expect(readSetup((await w2.db.profile(p2.id))!)).toMatchObject({ state: 'styled' });
    expect((await readSetupAnswers(w2.innerOf(p2)))?.style).toBe('captain');
  });

  it('refuses answers outside the spec: unknown style, name over 40, colour off the palette', async () => {
    const w = world();
    const p = await signedIn(w);
    await answerUsedBefore(w.db, p.id, false);
    for (const bad of [{ style: 'neon' }, { name: 'x'.repeat(41) }, { name: '' }, { colour: 'mauve' }, { platform: '' }]) {
      expect(await chooseSetup(w.signInPorts, p.id, { ...ANSWERS, ...bad } as SetupAnswers)).toEqual({ ok: false, reason: 'invalid' });
    }
  });
});

describe('a clean run (spec 01 §4, 02 §2, 06 §4, 06 §6, 13 §3)', () => {
  it('finishes and can close while the persistent storage prompt is still open', async () => {
    const w = world();
    const p = await readyToWork(w);
    let decline!: () => void;
    const pending = new Promise<boolean>((resolve) => { decline = () => resolve(false); });
    const request = vi.fn(() => pending);
    w.ports.persistStorage = request;
    const session = await open(w, p);
    try {
      await finish(w, session, p);
      expect(request).toHaveBeenCalledOnce();
      await session.close();
      expect(w.errors).toEqual([]);
    } finally {
      decline();
      if (!session.closed) await session.close();
    }
  });

  it.each(['throw', 'reject'])('ignores an optional persistent storage failure (%s)', async (failure) => {
    const w = world();
    const p = await readyToWork(w);
    w.ports.persistStorage = () => {
      if (failure === 'reject') return Promise.reject(new Error('unavailable'));
      throw new Error('unavailable');
    };
    const session = await open(w, p);
    try {
      await finish(w, session, p);
      expect(w.errors).toEqual([]);
    } finally { await session.close(); }
  });

  it('ends with one vault, the record chain v1-v2, a self-bound device, the three facts and a root lock; and asks the signer for exactly 2 record signatures, 1 NIP-44 check and the batches', async () => {
    const w = world();
    const p = await readyToWork(w);
    const s = await open(w, p);
    await finish(w, s, p);
    expect(w.errors).toEqual([]);

    const snap = s.snapshot()!;
    const person = w.identity.pubkey;
    // The chain: v1 (no devices) then v2 (this device), both signed by the identity.
    expect(snap.records.map((r) => r.version)).toEqual([1, 2]);
    expect(snap.records.map((r) => r.author)).toEqual([person, person]);
    expect(snap.records[0]!.devices).toEqual({});
    expect(snap.records[1]!.devices).toEqual({ [person]: [p.device] });
    expect(snap.records[1]!.vaults).toHaveLength(1);
    expect(snap.records[0]!.storage).toEqual({ mode: 1 });
    // Self-bound, with a covering identity batch (02 §2 case 1).
    expect(snap.ledger.devices.get(p.device)).toMatchObject({ person, selfBound: true, cut: null });
    // One of each fact (06 §4), plus the device fact and its batch.
    expect(counts(snap, person)).toMatchObject({ 'vault.config': 1, family: 1, settings: 1, device: 1 });
    const settings = [...snap.model.items.values()].find((i) => i.type === 'settings')!;
    expect(settings.result.state!.fields).toEqual({ style: 'journal' });
    // One vault: one root in the KeyStore, listed once, the one the record names; and the root lock (a gift wrap to the identity) is in the store.
    const vaultId = snap.records[1]!.vaults[0]!.vaultId;
    const fps = await readRootsIndex(w.innerOf(p), vaultId);
    expect(fps).toEqual([snap.records[1]!.vaults[0]!.rootFp]);
    expect([...w.innerOf(p).names].filter((n) => n.startsWith('root:'))).toEqual([rootKeyName(vaultId, fps[0]!)]);
    expect((await w.store(p).events()).filter((e) => e.kind === 1059)).toHaveLength(1);
    // The setup is finished, the browser was asked for persistent storage once, and the profile's labels are on the row.
    expect(await setupOf(w, p)).toMatchObject({ v: 1, state: 'done' });
    expect(await w.innerOf(p).get(SETUP_TEMPLATE_NAME)).toBeNull(); // the sealed record values are dropped when done
    expect(await w.innerOf(p).get(SETUP_SIGNED_NAME)).toBeNull();
    // The registry keeps the family id and the trust anchor's public key (spec 05 §4).
    expect(await w.db.profile(p.id)).toMatchObject({ familyId: snap.records[0]!.familyId, anchor: person });
    await oneOfEach(w, p, snap);
    expect(w.persistCalls.n).toBe(1);
    expect(firstRunNeeds((await w.db.profile(p.id))!)).toBe('none');
    // The signer was asked for exactly: the Allow-always round trip, the two records and the batches, and nothing else. My Signet never
    // prompts for these kinds (01 §2). The batches: the one covering the self-bound device fact (02 §2), and one covering the facts saved
    // after it (03 §3: a device that has never batched asks at the next trigger, which comes when the first-run work gives up the signer lane).
    expect(w.count('nip44_encrypt')).toBe(1);
    expect(w.count('nip44_decrypt')).toBe(1);
    expect(w.count('sign_event', 4464)).toBe(2);
    expect(w.count('sign_event', 4461)).toBe(2);
    expect(w.signed()).toHaveLength(6);
    await s.close();
  });

  it("commits in counter order and publishes to the exchange in that order, the carrier 'family' facts among them (05 §4)", async () => {
    const w = world();
    // Another profile on the device that has not taken anything yet: its cursor keeps the rows in the exchange (05 §4 pruning).
    await createProfile(w.db, { rng: w.rng, clock: w.clock }, { person: 'b'.repeat(64), device: 'c'.repeat(64), role: 'guardian', name: 'Sam', colour: 'blue' });
    const p = await readyToWork(w);
    const s = await open(w, p);
    await finish(w, s, p);
    // The runtime's exchange publishes after each commit; wait for it to catch up.
    await until(async () => (await w.db.profile(p.id))!.published === (await maxCounter(w, p)), 'published up to the last counter');
    const rows = await w.db.after(0);
    const counters = rows.map((r) => readFactTags(verifySignedEvent(parseWire((r as { wire: string }).wire))!)!.counter);
    expect(counters).toEqual([...counters].sort((a, b) => a - b));
    expect(new Set(counters).size).toBe(counters.length);
    // device, batch, vault.config, family(v1), settings, family(v2), then the batch that covers them, and this device's own device.session (02 §1): eight facts of this device, in commit order.
    const own = (await w.store(p).events()).filter((e) => e.authored && e.kind === 4460).map((e) => e.c!).sort((a, b) => a - b);
    expect(counters).toEqual(own);
    expect(own).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    // The carrier: both versions of the record are in the exchange, in tier `family`, before anything is handed to another profile directly.
    const families = rows.filter((r) => r.kind === 'event').map((r) => verifySignedEvent(parseWire(r.wire))!).filter((e) => readFactTags(e)!.counter === 4 || readFactTags(e)!.counter === 6);
    expect(families).toHaveLength(2);
    await s.close();
  });

  it('each state is on disk before its effect, with the ids that effect needs; templates and signed records are sealed in the KeyStore, never on the row', async () => {
    const w = world();
    const p = await readyToWork(w);
    const s = await open(w, p);
    const seen: Record<string, { setup: unknown; row: ProfileRow; template: unknown; signed: unknown }> = {};
    await finish(w, s, p, {
      checkpoint: async (point) => {
        if (!point.startsWith('after-persist:')) return;
        const state = point.slice('after-persist:'.length);
        const row = (await w.db.profile(p.id))!;
        seen[state] = {
          setup: readSetup(row),
          row,
          template: { v1: await readSetupTemplate(w.innerOf(p), 'v1'), v2: await readSetupTemplate(w.innerOf(p), 'v2') },
          signed: { v1: await readSetupSigned(w.innerOf(p), 'v1'), v2: await readSetupSigned(w.innerOf(p), 'v2') },
        };
        expect(readSetup(row)?.state).toBe(state);
      },
    });
    expect(Object.keys(seen)).toEqual(['vaultCreated', 'rootLocked', 'v1Signed', 'anchored', 'selfBound', 'factsSaved', 'v2Signed', 'done']);
    // vaultCreated: the ids only, no root fingerprint yet (the root is made after this write).
    expect(seen['vaultCreated']!.setup).toMatchObject({ vault: { vaultId: expect.stringMatching(/^[0-9a-f]{32}$/) } });
    expect((seen['vaultCreated']!.setup as { vault: { rootFp?: string } }).vault.rootFp).toBeUndefined();
    // rootLocked holds the fingerprint and the lock as built (ciphertext); v1Signed has its template in the KeyStore and no signature; anchored the signed event.
    expect(seen['rootLocked']!.setup).toMatchObject({ vault: { rootFp: expect.stringMatching(/^[0-9a-f]{64}$/) }, rootLock: expect.any(String) });
    expect(seen['v1Signed']!.template).toMatchObject({ v1: { createdAt: expect.any(Number), content: expect.stringContaining('"family_id"') }, v2: null });
    expect(seen['v1Signed']!.signed).toEqual({ v1: null, v2: null });
    expect(seen['anchored']!.signed).toMatchObject({ v1: expect.any(String), v2: null });
    expect(seen['v2Signed']!.template).toMatchObject({ v2: { content: expect.stringContaining('"devices"') } });
    expect(seen['v2Signed']!.signed).toMatchObject({ v2: null });
    // The row holds the state and the ids only: no record text, no signature, nothing family-readable (spec 05 §4 "Plaintext is never written to disk").
    for (const [state, o] of Object.entries(seen)) {
      const text = JSON.stringify(o.row);
      expect(text, state).not.toContain('"family_id"');
      expect(text, state).not.toContain('"managing"');
      expect(text, state).not.toContain('"v1"');
      expect(text, state).not.toContain('"v2"');
      expect(text, state).not.toContain('"sig"');
      expect(text, state).not.toContain('"content"');
    }
    // The registry row gets the family id and the anchor once the family is anchored (after the effect of `anchored`, with the move to `selfBound`).
    expect(seen['anchored']!.row.familyId).toBeUndefined();
    expect(seen['selfBound']!.row).toMatchObject({ familyId: (seen['selfBound']!.setup as { answers: { familyId: string } }).answers.familyId, anchor: w.identity.pubkey });
    // The `seq` counts every write.
    const seqs = Object.values(seen).map((o) => (o.setup as { seq: number }).seq);
    expect(seqs).toEqual([...seqs].sort((x, y) => x - y));
    expect(new Set(seqs).size).toBe(seqs.length);
    await s.close();
  });
});

/** Spec 01 §4 "Resuming, in detail" / review 5: one create of each fact in the STORE, not only one item in the model (a repeated create would otherwise be folded away). */
async function oneOfEach(w: World, p: ProfileRow, snap: Snapshot): Promise<void> {
  const mine = [...snap.ledger.facts.values()].filter((f) => f.author === p.device);
  const stored = (await w.store(p).events()).filter((e) => e.authored && e.kind === 4460);
  expect(stored.length, 'every fact this device stored is an accepted fact').toBe(mine.length);
  expect(new Set(stored.map((e) => e.id)).size).toBe(stored.length);
  const creates = new Map<string, number>();
  for (const f of mine) if (f.content.op === 'create') creates.set(`${f.content.type}:${f.content.item}`, (creates.get(`${f.content.type}:${f.content.item}`) ?? 0) + 1);
  const rec = snap.records[snap.records.length - 1]!;
  const settings = [...snap.model.items.values()].find((i) => i.type === 'settings')!;
  for (const key of [`vault.config:${rec.vaults[0]!.vaultId}`, `family:${rec.familyId}`, `settings:${settings.item}`, `device:${deviceItemId(p.device)}`]) {
    expect(creates.get(key), key).toBe(1);
  }
  // The family fact: its create (v1) and exactly one edit (v2).
  expect(mine.filter((f) => f.content.type === 'family').map((f) => f.content.op).sort()).toEqual(['create', 'edit']);
  expect([...snap.ledger.status.values()].filter((st) => st.kind !== 'accepted')).toEqual([]);
}

async function maxCounter(w: World, p: ProfileRow): Promise<number> {
  const cs = (await w.store(p).events()).filter((e) => e.authored && e.kind === 4460).map((e) => e.c!);
  return Math.max(0, ...cs);
}

describe('a crash at any point resumes without a second vault (spec 01 §4)', () => {
  const POINTS = [
    'after-persist:vaultCreated',
    'after-effect:vaultCreated',
    'after-persist:rootLocked',
    'after-effect:rootLocked',
    'after-persist:v1Signed',
    'after-sign:v1',
    'after-persist:anchored',
    'after-effect:anchored',
    'after-persist:selfBound',
    'after-effect:selfBound',
    'after-persist:factsSaved',
    'after-effect:factsSaved',
    'after-persist:v2Signed',
    'after-sign:v2',
    'after-effect:v2Signed',
    'after-persist:done',
  ];

  for (const crashAt of POINTS) {
    it(`crash at ${crashAt}, then reopen: one vault, chain v1-v2, a self-bound device, one of each fact`, async () => {
      const w = world();
      const p = await readyToWork(w);
      let s = await open(w, p);
      let fired = false;
      s.wantFirstRun({
        checkpoint: (point) => {
          if (point === crashAt && !fired) {
            fired = true;
            throw new Error(`crash at ${point}`);
          }
        },
      });
      await until(() => fired, 'the crash point');
      await s.settled();
      expect(w.errors).toHaveLength(1);
      w.errors.length = 0;
      // The process dies: the session closes without finishing; only the device DB, the store and the KeyStore survive.
      await s.close();
      const rowBefore = (await w.db.profile(p.id))!;

      s = await open(w, rowBefore);
      await finish(w, s, rowBefore);
      expect(w.errors).toEqual([]);

      const snap = s.snapshot()!;
      const person = w.identity.pubkey;
      expect(snap.records.map((r) => r.version)).toEqual([1, 2]);
      expect(snap.records[1]!.devices).toEqual({ [person]: [p.device] });
      expect(snap.ledger.devices.get(p.device)).toMatchObject({ selfBound: true });
      expect(counts(snap, person)).toMatchObject({ 'vault.config': 1, family: 1, settings: 1, device: 1 });
      // Exactly one vault: the record names one, the KeyStore lists one fingerprint for it and holds exactly one root key.
      const vaultId = snap.records[1]!.vaults[0]!.vaultId;
      expect(await readRootsIndex(w.innerOf(p), vaultId)).toEqual([snap.records[1]!.vaults[0]!.rootFp]);
      expect([...w.innerOf(p).names].filter((n) => n.startsWith('root:'))).toHaveLength(1);
      expect((await w.store(p).events()).filter((e) => e.kind === 1059)).toHaveLength(1);
      expect(await setupOf(w, p)).toMatchObject({ v: 1, state: 'done' });
      expect(await w.innerOf(p).get(SETUP_TEMPLATE_NAME)).toBeNull();
      expect(await w.innerOf(p).get(SETUP_SIGNED_NAME)).toBeNull();
      // Exactly one create of each fact in the store, and no refused or parked fact (a repeated create would be folded away in the model, so the store is counted).
      await oneOfEach(w, p, snap);
      // Counters are one run, in order: no gaps, no repeats; six facts and this device's device.session (02 §1), plus the batch that covers them if it has been asked for yet (03 §3).
      const cs = (await w.store(p).events()).filter((e) => e.authored && e.kind === 4460).map((e) => e.c!).sort((a, b) => a - b);
      expect([7, 8]).toContain(cs.length);
      expect(cs).toEqual(cs.map((_, i) => i + 1));
      await s.close();
    });
  }

  it('a crash between the root being stored and the state being saved leaves one root and the same vault id', async () => {
    // after-effect:vaultCreated is exactly that window: the root is in the KeyStore, rootLocked is not on disk. The matrix above checks the
    // outcome; this checks the cause: the vault id on disk before the crash is the vault id after it.
    const w = world();
    const p = await readyToWork(w);
    let s = await open(w, p);
    let fired = false;
    s.wantFirstRun({
      checkpoint: (point) => {
        if (point === 'after-effect:vaultCreated' && !fired) {
          fired = true;
          throw new Error('crash');
        }
      },
    });
    await until(() => fired);
    await s.settled();
    await s.close();
    const idBefore = (await setupOf(w, p))!.vault!.vaultId;
    expect((await setupOf(w, p))!.state).toBe('vaultCreated');
    s = await open(w, (await w.db.profile(p.id))!);
    await finish(w, s, p);
    expect(s.snapshot()!.records[1]!.vaults[0]!.vaultId).toBe(idBefore);
    await s.close();
  });

  it('a crash between the root index and the root key being written is made good: the dangling name is ignored and one root is stored beside it', async () => {
    const w = world();
    const p = await readyToWork(w);
    // Simulate the half-written root: the index lists a fingerprint whose key is missing (core writes the index first).
    const s0 = await open(w, p);
    let fired = false;
    s0.wantFirstRun({
      checkpoint: (point) => {
        if (point === 'after-persist:vaultCreated' && !fired) {
          fired = true;
          throw new Error('crash');
        }
      },
    });
    await until(() => fired);
    await s0.settled();
    await s0.close();
    const vaultId = (await setupOf(w, p))!.vault!.vaultId;
    const ks = sessionKeys(w.innerOf(p));
    await ks.unlockGrace();
    await ks.put(`roots:${vaultId}`, utf8(JSON.stringify(['f'.repeat(64)])));
    const s = await open(w, (await w.db.profile(p.id))!);
    await finish(w, s, p);
    const used = s.snapshot()!.records[1]!.vaults[0]!.rootFp;
    expect(await readRootsIndex(w.innerOf(p), vaultId)).toEqual(['f'.repeat(64), used]);
    expect(s.snapshot()!.ledger.devices.get(p.device)).toMatchObject({ selfBound: true });
    await s.close();
  });

  it('a record signature that timed out is asked for again on resume, with the same template (Task 5 ruling: no re-send guard)', async () => {
    const w = world();
    const p = await readyToWork(w);
    const s = await open(w, p);
    s.wantFirstRun({ checkpoint: (point) => void (point === 'after-persist:v1Signed' && w.signer.asleep()) });
    await until(() => w.signed().some((r) => r.kind === 4464), 'the first request');
    expect(w.count('sign_event', 4464)).toBe(1);
    // Five minutes pass: the request times out (14 §3); the state stays where it was.
    await w.clock.advance(5 * 60 * 1000);
    await until(() => s.state().scheduler.waiting.some((x) => x.what === 'first-run'), 'waiting');
    expect(await stateOf(w, p)).toBe('v1Signed');
    const template = (await readSetupTemplate(w.innerOf(p), 'v1'))!;
    expect(await readSetupSigned(w.innerOf(p), 'v1')).toBeNull();
    w.signer.wake();
    s.retry();
    await until(async () => (await stateOf(w, p)) === 'done', 'done after the signer woke');
    expect(w.count('sign_event', 4464)).toBe(3); // v1 twice (the timed-out one and the repeat), v2 once
    // The chain's version 1 is the saved template, signed: same content, same time, so the same event id.
    const id = getEventHash({ kind: 4464, created_at: template.createdAt, tags: [], content: template.content, pubkey: w.identity.pubkey });
    expect(s.snapshot()!.records[0]!.eventId).toBe(id);
    await s.close();
  });

  it('a saved template that is not what the answers make is not signed: CorruptSetup (version, author and content are re-checked), and Remove is the way out', async () => {
    const w = world();
    const p = await readyToWork(w);
    const s = await open(w, p);
    s.wantFirstRun({ checkpoint: (point) => void (point === 'after-persist:v1Signed' && w.signer.asleep()) });
    await until(() => w.signed().some((r) => r.kind === 4464), 'the first request');
    await s.close();
    const asked = w.count('sign_event', 4464);
    // The sealed template is altered (here: another person as the managing guardian).
    const t = (await readSetupTemplate(w.innerOf(p), 'v1'))!;
    const sk = sessionKeys(w.innerOf(p));
    await sk.unlockGrace();
    await writeSetupTemplate(sk, 'v1', { createdAt: t.createdAt, content: t.content.replace(w.identity.pubkey, 'b'.repeat(64)) });
    w.signer.wake();
    const s2 = await open(w, (await w.db.profile(p.id))!);
    s2.wantFirstRun();
    await until(() => s2.state().scheduler.waiting.some((x) => x.what === 'first-run' && x.detail === 'corrupt-setup'), 'refused as corrupt');
    expect(w.count('sign_event', 4464)).toBe(asked); // nothing was signed
    await s2.close();
    const ks = w.signInPorts.keyStoreFor(p.id) as FakeSessionKeys;
    expect((await removeSetup(removePorts(w, ks), p.id)).removed).toBe(true);
    expect(await w.db.profile(p.id)).toBeNull();
  });
});

describe('an asleep signer leaves the profile waiting, nothing lost (spec 03 §3)', () => {
  for (const when of ['v1Signed', 'selfBound', 'v2Signed'] as const) {
    it(`asleep at ${when}: first run waits with its state kept, then finishes when the signer wakes`, async () => {
      const w = world();
      const p = await readyToWork(w);
      const s = await open(w, p);
      let hit = false, asked = 0;
      s.wantFirstRun({
        checkpoint: (point) => {
          if (point !== `after-persist:${when}`) return;
          hit = true;
          asked = w.signer.count();
          w.signer.asleep();
        },
      });
      await until(() => hit, 'the state being written');
      await until(() => w.signer.count() > asked, 'the signer is asked and holds the request');
      // A request has to be out for a second before the row says the signer (wait ruling §7 C10).
      await w.clock.advance(1000);
      await until(() => s.state().scheduler.waiting.some((x) => x.what === 'first-run' && x.reason === 'signer-asleep'), 'waiting');
      expect(await stateOf(w, p)).toBe(when);
      expect(w.errors).toEqual([]);
      w.signer.wake();
      await until(async () => (await stateOf(w, p)) === 'done', 'done');
      await s.settled();
      expect(s.state().scheduler.waiting.filter((x) => x.what === 'first-run')).toEqual([]);
      expect(s.snapshot()!.records.map((r) => r.version)).toEqual([1, 2]);
      expect(s.snapshot()!.ledger.devices.get(p.device)).toMatchObject({ selfBound: true });
      await s.close();
    });
  }

  it('a refusal (My Signet declines the record kind) is shown once and not retried until the person asks', async () => {
    const w = world();
    const p = await readyToWork(w);
    const s = await open(w, p);
    w.policy.refuse4464 = true;
    s.wantFirstRun();
    await until(() => s.state().scheduler.waiting.some((x) => x.what === 'first-run' && x.reason === 'signer-refused'), 'refused');
    expect(await stateOf(w, p)).toBe('v1Signed');
    expect(w.errors).toEqual([]);
    // A tick does not ask again (spec 03 §3: a refusal is retried only when the person asks) ...
    const asked = w.count('sign_event', 4464);
    await w.clock.advance(60_000);
    await s.settled();
    expect(w.count('sign_event', 4464)).toBe(asked);
    // ... and a manual retry does.
    w.policy.refuse4464 = false;
    s.retry();
    await until(async () => (await stateOf(w, p)) === 'done', 'done after the person retried');
    await s.close();
  });
});

describe('closing the session stops the work (spec 15 §3)', () => {
  it('a session closed while the signer is asleep closes at once, and the work writes nothing afterwards', async () => {
    const w = world();
    const p = await readyToWork(w);
    const s = await open(w, p);
    s.wantFirstRun({ checkpoint: (point) => void (point === 'after-persist:v1Signed' && w.signer.asleep()) });
    await until(() => s.state().scheduler.waiting.some((x) => x.what === 'first-run'), 'waiting');
    const before = await w.db.profile(p.id);
    // No clock is advanced: a body that ignored the abort would be abandoned only after the 5 s close wait, which never comes here.
    await s.close();
    expect(await w.db.profile(p.id)).toEqual(before);
    w.signer.wake();
    await s.settled().catch(() => undefined);
    expect(await w.db.profile(p.id)).toEqual(before);
  });
});

describe('every pending body honours the AbortSignal (M2 Task 7 hand-off)', () => {
  it('a self-bind waiting on an asleep signer does not hold the session open when it closes', async () => {
    const w = world();
    const p = await readyToWork(w);
    // Get as far as the anchored family with this device not yet bound, then crash.
    const s0 = await open(w, p);
    let fired = false;
    s0.wantFirstRun({
      checkpoint: (point) => {
        if (point === 'after-effect:anchored' && !fired) {
          fired = true;
          throw new Error('crash');
        }
      },
    });
    await until(() => fired);
    await s0.settled();
    await s0.close();
    const s = await open(w, (await w.db.profile(p.id))!);
    w.signer.asleep();
    s.wantSelfBind({ label: 'Alex laptop', platform: 'web' });
    s.retry();
    await until(() => w.signed().some((r) => r.kind === 4461) || s.state().scheduler.waiting.some((x) => x.what === 'self-bind'), 'the self-bind asking the signer');
    // No clock is advanced: the close must return without waiting out the 5 s bound for the body (which stops on the abort).
    await s.close();
    w.signer.wake();
    await s.settled().catch(() => undefined);
    expect(w.errors.filter((e) => (e as Error).message !== 'crash')).toEqual([]);
  });
});

describe('runFirstRun directly (the body the runtime registers)', () => {
  it('a wrapping image with bad bytes reads as a lost key, and refuses as corrupt set-up rather than a problem to try again (spec 15 §4)', async () => {
    const w = world(), p = await readyToWork(w), s = await open(w, p);
    const host = { profile: { id: p.id, person: p.person }, fathom: (): never => { throw Object.assign(new Error('key lost'), { name: 'KeyLost' }); }, store: w.store(p), keyStore: w.innerOf(p), device: (await readDeviceKey(w.innerOf(p)))!, signer: s.signer()! };
    const onError = vi.fn();
    expect(await runFirstRun(host as never, { db: w.db, clock: w.clock, rng: w.signInPorts.rng, onError }, new AbortController().signal)).toEqual({ status: 'refused', detail: 'corrupt-setup' });
    expect(onError).not.toHaveBeenCalled();
  });
  it('returns done for a profile with no setup and refuses one whose saved progress is unreadable', async () => {
    const w = world();
    const p = await readyToWork(w);
    const s = await open(w, p);
    const host = { profile: { id: p.id, person: p.person }, fathom: () => s.fathom(), store: w.store(p), keyStore: w.innerOf(p), device: (await readDeviceKey(w.innerOf(p)))!, signer: s.signer()! };
    const ctl = new AbortController();
    const seq = readSetup((await w.db.profile(p.id))!)!.seq;
    expect((await w.db.updateSetup(p.id, seq, { setup: { v: 1, seq: 9, state: 'vaultCreated' } })).ok).toBe(true); // no answers, no vault
    expect(await runFirstRun(host, { db: w.db, clock: w.clock, rng: w.signInPorts.rng }, ctl.signal)).toEqual({ status: 'refused', detail: 'corrupt-setup' });
    // A profile with no setup at all (a child's) has nothing to do.
    const plain = await createProfile(w.db, { rng: w.rng, clock: w.clock }, { person: newDeviceKey(w.rng).pubkey, device: newDeviceKey(w.rng).pubkey, role: 'child', name: 'Kit', colour: 'teal' });
    expect(await runFirstRun({ ...host, profile: { id: plain.id, person: plain.person } }, { db: w.db, clock: w.clock, rng: w.signInPorts.rng }, ctl.signal)).toEqual({ status: 'done' });
    await s.close();
  });

  it('an error it cannot classify stops with a setup-problem and is reported once; only the person asking again runs it, and it then carries on (review 2)', async () => {
    const w = world();
    const p = await readyToWork(w);
    const s = await open(w, p);
    let fired = false;
    s.wantFirstRun({
      checkpoint: (point) => {
        // A signature has arrived and then the write fails (a full disk).
        if (point === 'after-sign:v1' && !fired) {
          fired = true;
          throw Object.assign(new Error('the disk is full'), { name: 'QuotaExceededError' });
        }
      },
    });
    await until(() => s.state().scheduler.waiting.some((x) => x.what === 'first-run' && x.detail === 'setup-problem'), 'the setup problem');
    expect(w.errors).toHaveLength(1);
    expect(w.count('sign_event', 4464)).toBe(1);
    expect(await stateOf(w, p)).toBe('v1Signed');
    // Ticks (30 s, 60 s) do not run it again: no new request to the signer, no more errors.
    await w.clock.advance(60_000);
    await s.settled();
    expect(w.count('sign_event', 4464)).toBe(1);
    expect(w.errors).toHaveLength(1);
    // The person asks again: it resumes from v1Signed (the same template is asked for again) and finishes.
    s.retry();
    await until(async () => (await stateOf(w, p)) === 'done', 'done after the manual retry');
    expect(w.count('sign_event', 4464)).toBe(3);
    expect(w.errors).toHaveLength(1);
    await s.close();
  });

  it('an IndexedDB AbortError is waiting, not a problem: nothing reported, and the next trigger carries on', async () => {
    const w = world();
    const p = await readyToWork(w);
    const s = await open(w, p);
    let fired = false;
    s.wantFirstRun({
      checkpoint: (point) => {
        if (point === 'after-persist:rootLocked' && !fired) {
          fired = true;
          throw Object.assign(new Error('the transaction was aborted'), { name: 'AbortError' });
        }
      },
    });
    await until(() => fired, 'the abort');
    await s.settled();
    expect(w.errors).toEqual([]);
    expect(s.state().scheduler.waiting.some((x) => x.what === 'first-run' && x.reason === 'signer-refused')).toBe(false);
    await w.clock.advance(30_000);
    await until(async () => (await stateOf(w, p)) === 'done', 'done on the next trigger');
    expect(w.errors).toEqual([]);
    await s.close();
  });

  it('a progress write that loses to another writer reads the row again and carries on from it: a changed answer is never lost (spec 01 §4)', async () => {
    const w = world();
    const p = await readyToWork(w);
    const real = w.db.updateSetup.bind(w.db);
    let raced = false;
    w.db.updateSetup = async (id, exp, patch) => {
      // The person changes the style just before the work writes `vaultCreated`: the work's write is made against a `seq` that has moved.
      if (!raced && (patch.setup as { state?: string }).state === 'vaultCreated') {
        raced = true;
        expect(await chooseSetup(w.signInPorts, id, { ...ANSWERS, style: 'worklog' })).toEqual({ ok: true });
      }
      return real(id, exp, patch);
    };
    const s = await open(w, p);
    await finish(w, s, p);
    expect(raced).toBe(true);
    const settings = [...s.snapshot()!.model.items.values()].find((i) => i.type === 'settings')!;
    expect(settings.result.state!.fields).toEqual({ style: 'worklog' });
    expect(w.errors).toEqual([]);
    await s.close();
  });

  it('a store that already holds family data never gets a vault: the work lands on usedBefore and is routed to restore (review 1b)', async () => {
    const w = world();
    const p = await readyToWork(w);
    const s = await open(w, p);
    await finish(w, s, p);
    await s.close();
    const roots = [...w.innerOf(p).names].filter((n) => n.startsWith('root:'));
    // Another "no" for the same store: the row says the answers were given, but the store already has the family.
    const answers = { kind: ANSWERS.kind, name: ANSWERS.name, colour: ANSWERS.colour, familyId: 'a'.repeat(32), settingsItem: 'b'.repeat(32) };
    const seq = readSetup((await w.db.profile(p.id))!)!.seq;
    expect((await w.db.updateSetup(p.id, seq, { setup: { v: 1, seq: 100, state: 'styled', answers } })).ok).toBe(true);
    const s2 = await open(w, (await w.db.profile(p.id))!);
    s2.wantFirstRun();
    await until(() => s2.state().scheduler.waiting.some((x) => x.what === 'first-run' && x.detail === 'family-exists'), 'refused');
    expect(await stateOf(w, p)).toBe('usedBefore');
    expect(firstRunNeeds((await w.db.profile(p.id))!)).toBe('restore');
    expect([...w.innerOf(p).names].filter((n) => n.startsWith('root:'))).toEqual(roots);
    expect(s2.snapshot()!.records.map((r) => r.version)).toEqual([1, 2]);
    await s2.close();
  });

  it('a family already in the store that is not the signed version 1 is never overwritten at `anchored`', async () => {
    const w = world();
    const p = await readyToWork(w);
    const s = await open(w, p);
    let fired = false;
    s.wantFirstRun({
      checkpoint: (point) => {
        if (point === 'after-effect:anchored' && !fired) {
          fired = true;
          throw new Error('crash');
        }
      },
    });
    await until(() => fired);
    await s.settled();
    await s.close();
    const before = (await setupOf(w, p))!;
    // The sealed version 1 is swapped for another valid one (another family id, signed by the same person).
    const v = before.vault!;
    const other = finalizeEvent(
      {
        kind: 4464,
        created_at: 1_800_000_000,
        tags: [],
        content: nextRecord(null, {
          familyId: 'c'.repeat(32),
          managing: w.identity.pubkey,
          guardians: [{ pubkey: w.identity.pubkey, name: 'Alex', colour: 'teal' }],
          vaults: [{ pubkey: w.identity.pubkey, vaultId: v.vaultId, rootFp: v.rootFp!, rootN: 1, tiers: { private: v.tiers.private, family: v.tiers.family } }],
        }),
      },
      w.identity.secretKey,
    );
    const sk = sessionKeys(w.innerOf(p));
    await sk.unlockGrace();
    await writeSetupSigned(sk, 'v1', wireJson(verifySignedEvent(other)!));
    const s2 = await open(w, (await w.db.profile(p.id))!);
    const familyBefore = s2.snapshot()!.records[0]!.eventId;
    s2.wantFirstRun();
    await until(() => s2.state().scheduler.waiting.some((x) => x.what === 'first-run' && x.detail === 'family-exists'), 'refused');
    expect(s2.snapshot()!.records[0]!.eventId).toBe(familyBefore);
    expect(await stateOf(w, p)).toBe('anchored');
    await s2.close();
  });
  /** Runs first run until the state `anchored` is on disk and stops there, before the anchor is written. */
  async function stopBeforeAnchor(w: World, p: ProfileRow): Promise<void> {
    const s = await open(w, p);
    let fired = false;
    s.wantFirstRun({
      checkpoint: (point) => {
        if (point === 'after-persist:anchored' && !fired) {
          fired = true;
          throw new Error('crash');
        }
      },
    });
    await until(() => fired);
    await s.settled();
    await s.close();
    expect(await stateOf(w, p)).toBe('anchored');
  }

  it('a sealed version 1 that is not the person\'s own is never anchored: the registry gets no family id and no anchor (spec 01 §3, 05 §9)', async () => {
    const w = world();
    const p = await readyToWork(w);
    await stopBeforeAnchor(w, p);
    const v = (await setupOf(w, p))!.vault!;
    const stranger = newDeviceKey(w.rng);
    // A validly signed version 1, but by another key.
    const forged = finalizeEvent(
      {
        kind: 4464,
        created_at: 1_800_000_000,
        tags: [],
        content: nextRecord(null, {
          familyId: 'c'.repeat(32),
          managing: stranger.pubkey,
          guardians: [{ pubkey: stranger.pubkey, name: 'Eve', colour: 'teal' }],
          vaults: [{ pubkey: stranger.pubkey, vaultId: v.vaultId, rootFp: v.rootFp!, rootN: 1, tiers: { private: v.tiers.private, family: v.tiers.family } }],
        }),
      },
      stranger.secretKey,
    );
    const sk = sessionKeys(w.innerOf(p));
    await sk.unlockGrace();
    await writeSetupSigned(sk, 'v1', wireJson(verifySignedEvent(forged)!));
    const s2 = await open(w, (await w.db.profile(p.id))!);
    expect(s2.snapshot()).toBeNull();
    s2.wantFirstRun();
    await until(() => s2.state().scheduler.waiting.some((x) => x.what === 'first-run' && x.detail === 'corrupt-setup'), 'refused as corrupt');
    expect(s2.snapshot()).toBeNull();
    const after = (await w.db.profile(p.id))!;
    expect([after.familyId, after.anchor]).toEqual([undefined, undefined]);
    expect(await stateOf(w, p)).toBe('anchored');
    await s2.close();
  });

  it('the registry gets the family id and anchor only once the store has accepted version 1: a family call that took nothing is not recorded', async () => {
    const w = world();
    const p = await readyToWork(w);
    await stopBeforeAnchor(w, p);
    const s2 = await open(w, (await w.db.profile(p.id))!);
    const real = s2.fathom();
    const idle = Object.create(real, { setFamily: { value: async () => undefined } }) as typeof real;
    const host = { profile: { id: p.id, person: p.person }, fathom: () => idle, store: w.store(p), keyStore: w.innerOf(p), device: (await readDeviceKey(w.innerOf(p)))!, signer: s2.signer()! };
    const out = await runFirstRun(host, { db: w.db, clock: w.clock, rng: w.signInPorts.rng }, new AbortController().signal);
    expect(out).toEqual({ status: 'refused', detail: 'record-not-accepted' });
    expect(real.snapshot()).toBeNull();
    const row = (await w.db.profile(p.id))!;
    expect(row.familyId).toBeUndefined();
    expect(row.anchor).toBeUndefined();
    expect(readSetup(row)?.state).toBe('anchored');
    await s2.close();
  });

  it('the device label, platform and style are sealed in the KeyStore: nothing of them is in fathom-device at any state, and they still reach the device and settings facts (spec 05 §4)', async () => {
    const w = world();
    const profile = await signedIn(w);
    expect(await answerUsedBefore(w.db, profile.id, false)).toEqual({ route: 'continue' });
    const mine: SetupAnswers = { ...ANSWERS, style: 'worklog', deviceLabel: 'Zorkmid desk', platform: 'zorkos' };
    expect(await chooseSetup(w.signInPorts, profile.id, mine)).toEqual({ ok: true });
    const p = (await w.db.profile(profile.id))!;
    const scans: string[] = [];
    const scan = async (): Promise<void> => void scans.push(JSON.stringify([await w.db.profiles(), await w.db.after(0)]));
    await scan();
    const s = await open(w, p);
    await finish(w, s, p, { checkpoint: async () => scan() });
    expect(scans.length).toBeGreaterThan(8);
    for (const text of scans) for (const secret of ['Zorkmid', 'zorkos', 'worklog']) expect(text).not.toContain(secret);
    // Sealed in the KeyStore until the work is done (the name `setup:template`).
    expect(w.innerOf(p).names.has(SETUP_TEMPLATE_NAME)).toBe(true);
    // And they were used: the device fact's label and the settings fact's style.
    const snap = s.snapshot()!;
    expect([...snap.model.items.values()].find((i) => i.type === 'settings')!.result.state!.fields).toEqual({ style: 'worklog' });
    expect(JSON.stringify([...snap.model.items.values()].find((i) => i.type === 'device')!.result.state!.fields)).toContain('Zorkmid desk');
    expect(await readSetupAnswers(w.innerOf(p))).toBeNull(); // dropped with the templates at `done`
    await s.close();
  });
});

// A Heartwood hand-off (01 §2, trial 24): the signer stored a new slot secret of its own, not the pairing secret, and binds the client key it paired. A reconnect that replays the pairing secret is answered `unauthorised`, from the very key it bound.
describe('a set-up stored by a Heartwood hand-off resumes with Continue (01 §2, 01 §4)', () => {
  const PAIRING_LINK = BUNKER + '&secret=pairing-secret';

  /** The fake bunker: it refuses a `connect` that carries a secret it does not hold (it holds none), and accepts a `connect` without one from a client key it has paired. */
  function heartwood(w: World, behaviour: { refuseEverything?: boolean; silent?: boolean; localError?: string } = {}) {
    const connects: { secret: string; client: string }[] = [];
    bunker.createBunkerSigner.mockReset();
    bunker.createBunkerSigner.mockImplementation(async (input: { uri: string; clientSecretKey: Uint8Array }) => {
      connects.push({ secret: new URL(input.uri).searchParams.get('secret') ?? '', client: Buffer.from(input.clientSecretKey).toString('hex').slice(0, 8) });
      if (behaviour.silent) throw new Error('nip46-connect-timeout');
      if (behaviour.localError) throw new Error(behaviour.localError);
      if (behaviour.refuseEverything || connects[connects.length - 1]!.secret !== '') throw new Error('unauthorised');
      const live = w.paired();
      return { pubkey: live.pubkey, bunkerUri: BUNKER, signEvent: (t: never) => live.signEvent(t), nip44: live.nip44, nip46: { ping: async () => {}, logout: async () => {} }, close: async () => {} };
    });
    w.ports.reconnectSigner = (a) => browserReconnectSigner(a);
    return connects;
  }

  /** Signs in to a stored link that carries the pairing secret, with "Allow always" off so the set-up is left unfinished at `paired`: the shape trial 24 left behind. */
  async function leftUnfinished(w: World): Promise<ProfileRow> {
    const pair = w.signInPorts.pairSigner;
    w.signInPorts.pairSigner = async (a) => ({ ...(await pair(a)), bunkerUri: PAIRING_LINK });
    const r = await signIn(w.signInPorts, { onUri: () => undefined });
    if (r.ok || r.reason !== 'allow-always-off') throw new Error('expected allow-always-off');
    const [row] = await w.db.profiles();
    expect(await readSignerConnection(w.innerOf(row!))).toMatchObject({ kind: 'connected', bunkerUri: PAIRING_LINK });
    return row!;
  }

  it('Continue reconnects without the pairing secret, so the Heartwood accepts it and the set-up goes on to the end', async () => {
    const w = world({ allowAlways: false });
    const row = await leftUnfinished(w);
    const connects = heartwood(w);
    const s = await open(w, row);
    s.wantFirstRun();
    await until(() => connects.length > 0, 'a connect reached the bunker');
    expect(connects[0]!.secret, 'the reconnect must not replay the pairing secret').toBe('');
    await until(() => s.state().scheduler.waiting.some((x) => x.what === 'first-run' && x.reason === 'signer-refused'), 'refused at Allow always, so the signer was reached');
    expect(s.state()).toMatchObject({ signer: 'connected', signerTrouble: null });
    expect(connects.map((c) => c.secret)).toEqual(['']);
    w.signer.setAllowAlways(true);
    s.retry();
    await until(async () => (await stateOf(w, row)) === 'signedIn', 'signedIn');
    await s.settled();
    expect(w.errors).toEqual([]);
    await s.close();
  });

  it('a signer that answers and refuses is told apart from one that does not answer', async () => {
    const w = world({ allowAlways: false });
    const row = await leftUnfinished(w);
    heartwood(w, { refuseEverything: true });
    const refused = await open(w, row);
    refused.wantFirstRun();
    await until(() => refused.state().scheduler.waiting.some((x) => x.what === 'first-run' && x.reason === 'cant-reach-signer'), 'cant-reach-signer');
    expect(refused.state()).toMatchObject({ signer: 'unreachable', signerTrouble: 'refused', signerLink: null });
    await refused.close();
    heartwood(w, { silent: true });
    const silent = await open(w, row);
    silent.wantFirstRun();
    await until(() => silent.state().scheduler.waiting.some((x) => x.what === 'first-run' && x.reason === 'cant-reach-signer'), 'cant-reach-signer, silent');
    expect(silent.state()).toMatchObject({ signer: 'unreachable', signerTrouble: null });
    await silent.close();
  });

  it('a fault inside the library is not "your signer refused": only an answer from the signer is', async () => {
    for (const local of ['invalid-bunker-uri', 'empty-bunker-uri', 'invalid-client-secret-key', 'invalid-pubkey-from-bunker']) {
      const w = world({ allowAlways: false });
      const row = await leftUnfinished(w);
      heartwood(w, { localError: local });
      const s = await open(w, row);
      s.wantFirstRun();
      await until(() => s.state().scheduler.waiting.some((x) => x.what === 'first-run' && x.reason === 'cant-reach-signer'), `cant-reach-signer, ${local}`);
      expect(s.state(), local).toMatchObject({ signer: 'unreachable', signerTrouble: null });
      await s.close();
    }
  });
});
