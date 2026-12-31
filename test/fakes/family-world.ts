import { setImmediate } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { type FakeSigner, fakeClock, fakeSigner, type PairedSigner } from '../fake-signer';
import { channelHub, fakeEnv, type FakeEnv, type FakeSessionKeys, sessionKeys } from './runtime-fakes';
import { type DeviceKey, inProcessLocks, type KeyStore, memoryKeyStore, memoryStore, newDeviceKey, type Store } from '../../src/lib/core';
import { insecureSeededRng } from '../../src/lib/core/ports';
import type { Confirmation } from '../../src/lib/app/confirm';
import { memoryDeviceDb } from '../../src/lib/app/device-db-memory';
import { answerUsedBefore, chooseSetup, readSetup, type SetupAnswers, signIn, type SignInPorts } from '../../src/lib/app/first-run';
import { type AddChildInput, addChildStatus, beginAddChild, type FamilyPorts, runAddChild } from '../../src/lib/app/family';
import { familyFact, latestRecordEvent, signRecord } from '../../src/lib/app/records';
import { listingContent } from '../../src/lib/app/list-device';
import { signDeterministic } from '../deterministic-sign';
import { loadKeyRing } from '../../src/lib/core/keys/keyring';
import { deviceItemId, type VerifiedEvent, wireJson } from '../../src/lib/core';
import { buildBatchTemplate } from '../../src/lib/core/batches/batch';
import { sealFact } from '../../src/lib/core/events/seal';
import { expect } from 'vitest';
import { type ProfileRow, updateProfile } from '../../src/lib/app/profiles';
import { createRuntime, type ProfileSession, type Runtime } from '../../src/lib/app/runtime';
import type { RuntimePorts, SessionHost, SessionSigner } from '../../src/lib/app/runtime-ports';
import { CHILD_SIGNER_PERMS, SIGNER_PERMS } from '../../src/lib/platform/browser/signer';

// A guardian and children on one device, over in-memory stores, the fake My Signet (the guardian's identity, and a dependant route per child persona) and the
// device database (spec 16 §1: no real timers, no browser). Used by the family and child-profile tests (M2 Task 9). Test PINs are 123456.

export const START_MS = 1_800_000_000_000;
const BUNKER = 'bunker://' + 'ab'.repeat(32) + '?relay=wss%3A%2F%2Frelay.primal.net';
export const GUARDIAN_ANSWERS: SetupAnswers = { kind: 'family', style: 'journal', name: 'Alex', colour: 'teal', deviceLabel: 'Family tablet', platform: 'web' };

/** Lets promise chains and lazy module IO settle without advancing the injected fake clock. */
export async function until(cond: () => boolean | Promise<boolean>, what = 'condition'): Promise<void> {
  const deadline = performance.now() + 15_000;
  do {
    if (await cond()) return;
    await setImmediate();
  } while (performance.now() < deadline);
  throw new Error(`never became true: ${what}`);
}

/** A KeyStore that remembers every name ever written, so a test can say what a profile ever held. `clear` is what `destroy()` does to the real thing. */
export interface RecordingKeyStore extends KeyStore {
  names: Set<string>;
  clear(): void;
}
export function recordingKeyStore(): RecordingKeyStore {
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
    clear: () => {
      inner = memoryKeyStore();
    },
  };
}

export interface Persona {
  key: DeviceKey;
  signer: FakeSigner;
  /** Closed sessions, by client key. */
  closed: string[];
}

export interface FamilyWorldOptions {
  /** The seed of the world's random bytes. Change it only where a test needs a particular order out of them, and say why there. */
  /** The guardian's answer to each request; a yes to all without it. */
  approve?: (req: { method: string; kind?: number }) => boolean;
  seed?: string;
  /** The answer the confirmation port gives (default yes). */
  confirm?: (req: Confirmation) => boolean | Promise<boolean>;
  /** The guardian's identity key (default: a seeded one). The e2e fixtures give the browser build's fake person, so a file made here opens there. */
  identity?: DeviceKey;
  /** Where the fake clock starts, in ms (default `START_MS`). */
  startMs?: number;
  /** Another world's clock, for a second device in the same minutes. */
  clock?: ReturnType<typeof fakeClock>;
  /** The endpoint codec the Runtime hands its Cores (default none: no sync configuration at all). */
  outboxEndpoints?: RuntimePorts['outboxEndpoints'];
}

type ChildKs = FakeSessionKeys & { setPin(secret: string, kind: 'pin' | 'passphrase'): Promise<void>; clearPin(): Promise<void> };

export function familyWorld(o: FamilyWorldOptions = {}) {
  const clock = o.clock ?? fakeClock(o.startMs ?? START_MS);
  const locks = inProcessLocks();
  const db = memoryDeviceDb();
  const rng = insecureSeededRng(o.seed ?? 'family-world');
  const seeded = newDeviceKey(rng);
  const identity = o.identity ?? seeded;
  const guardianSigner = fakeSigner({ key: identity, clock, ...(o.approve ? { approve: o.approve } : {}) });
  const errors: unknown[] = [];
  const stores = new Map<string, Store>();
  const inner = new Map<string, RecordingKeyStore>();
  const hub = channelHub();
  const pins = new Map<string, string>();
  /** Each child profile's key as the (fake) KeyStore knows it: the first key given to a new profile becomes its key (the real `unlockWithKey`), later ones must match. */
  const childKeys = new Map<string, Uint8Array>();
  const personas = new Map<string, Persona>();
  const deletedStores: string[] = [];
  const confirms: Confirmation[] = [];
  const pairings: { clientKey: string; uri: string }[] = [];
  const childUris: string[] = [];
  const control = { confirm: o.confirm ?? ((): boolean | Promise<boolean> => true) as (req: Confirmation) => boolean | Promise<boolean>, nextPersona: null as string | null, pairHang: false, checkpoint: null as ((point: string) => void | Promise<void>) | null };
  let paired: SessionSigner | null = null;

  const innerOf = (id: string): RecordingKeyStore => {
    if (!inner.has(id)) inner.set(id, recordingKeyStore());
    return inner.get(id)!;
  };
  /** A persona (a child's identity in the guardian's My Signet): a dependant route that signs but refuses NIP-44. */
  const persona = (name: string): Persona => {
    if (!personas.has(name)) {
      const key = newDeviceKey(rng);
      personas.set(name, { key, signer: fakeSigner({ key, clock, dependant: true }), closed: [] });
    }
    return personas.get(name)!;
  };
  const keyStoreFor = (id: string): FakeSessionKeys => {
    const ks = sessionKeys(innerOf(id), pins.has(id) ? { pin: pins.get(id)! } : {});
    const destroy = ks.destroy.bind(ks);
    // A destroyed namespace is new again, as in the real store.
    ks.destroy = async () => {
      childKeys.delete(id);
      await destroy();
    };
    return ks;
  };
  /** The page as the family flows see it (spec 15 §3: the child session limits end a session when it is hidden). */
  const familyEnv: FakeEnv = fakeEnv();
  const openStore = async (dev: string): Promise<Store> => {
    if (!stores.has(dev)) stores.set(dev, memoryStore());
    return stores.get(dev)!;
  };
  const deleteStore = async (dev: string): Promise<void> => {
    stores.delete(dev);
    deletedStores.push(dev);
  };
  const wrongKey = (): Error => Object.assign(new Error('the escrowed profile key does not open this child profile'), { name: 'WrongKey' });
  const sameKey = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);
  const childStoreOpened = async (id: string): Promise<ChildKs> => {
    // The real store opens whatever the lock (the escrowed key is the profile key): a PIN does not stop it.
    const ks = keyStoreFor(id) as ChildKs;
    await ks.unlockGrace();
    ks.setPin = async (secret, kind) => {
      if (kind === 'pin' ? !/^[0-9]{6,}$/.test(secret) : [...secret].length < 10) throw Object.assign(new Error('weak'), { name: 'WeakPin' });
      pins.set(id, secret);
    };
    ks.clearPin = async () => {
      pins.delete(id);
    };
    return ks;
  };
  /** `unlockWithKey`: an existing profile only, and the key must be its key. */
  const openChildKeyStore: RuntimePorts['openChildKeyStore'] = async ({ child, profileKey }) => {
    const known = childKeys.get(child.id);
    if (known === undefined || !sameKey(known, profileKey)) throw wrongKey();
    return childStoreOpened(child.id);
  };
  /** `createWithKey`: only a new profile takes the key as its first. */
  const createChildKeyStore: FamilyPorts['createChildKeyStore'] = async ({ child, profileKey }) => {
    if (childKeys.has(child.id)) throw wrongKey();
    childKeys.set(child.id, profileKey.slice());
    return childStoreOpened(child.id);
  };

  const signInPorts: SignInPorts = {
    db,
    rng,
    clock,
    keyStoreFor,
    deleteStore,
    pairSigner: async ({ client, onUri }) => {
      onUri(`nostrconnect://${client.pubkey}`);
      paired = await guardianSigner.pair({ clientPubkey: client.pubkey, perms: [...SIGNER_PERMS] });
      return { signer: paired, bunkerUri: BUNKER };
    },
    checkAllowAlways: async (s) => {
      const sealed = await s.nip44.encrypt(s.pubkey, 'fathom: allow-always check');
      await s.nip44.decrypt(s.pubkey, sealed);
    },
  };

  const familyPorts: FamilyPorts = {
    db,
    locks,
    clock,
    rng,
    keyStoreFor,
    openChildKeyStore,
    createChildKeyStore,
    timers: clock,
    env: familyEnv,
    openStore,
    deleteStore,
    confirm: async (req) => {
      confirms.push(req);
      return control.confirm(req);
    },
    pairChildSigner: async ({ clientKey, onUri, signal }) => {
      const name = control.nextPersona;
      if (name === null) throw new Error('no persona is waiting to be paired');
      const uri = `nostrconnect://${clientKey.pubkey}?perms=${CHILD_SIGNER_PERMS.join(',')}`;
      pairings.push({ clientKey: clientKey.pubkey, uri });
      onUri(uri);
      if (control.pairHang) await new Promise<void>((_, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
      const p = persona(name);
      const signer: PairedSigner = await p.signer.pair({ clientPubkey: clientKey.pubkey, perms: [...CHILD_SIGNER_PERMS], signal });
      return Object.assign(signer, { close: async () => void p.closed.push(clientKey.pubkey) });
    },
    onChildUri: (uri) => childUris.push(uri),
    checkpoint: (point) => control.checkpoint?.(point),
    onError: (e) => errors.push(e),
  };

  const keyStores: FakeSessionKeys[] = [];
  /** One tab: its own environment and channel endpoint over the device's shared database, locks and stores. */
  function tab(t: { visible?: boolean; online?: boolean } = {}) {
    const env: FakeEnv = fakeEnv(t);
    const ports: RuntimePorts = {
      db,
      locks,
      clock,
      timers: clock,
      rng,
      env,
      writerChannel: hub.endpoint(),
      style: { set: () => undefined },
      openStore,
      keyStoreFor: (id) => {
        const ks = keyStoreFor(id);
        keyStores.push(ks);
        return ks;
      },
      // The guardian's paired connection (the stored URI names it): no new request is logged.
      reconnectSigner: async () => {
        if (paired === null) throw new Error('nothing paired');
        return paired;
      },
      openChildKeyStore,
      persistStorage: async () => true,
      onError: (e) => errors.push(e),
      ...(o.outboxEndpoints ? { outboxEndpoints: o.outboxEndpoints } : {}),
    };
    return { env, ports, runtime: createRuntime(ports) };
  }

  const main = tab();
  const store = (p: Pick<ProfileRow, 'device'>): Store => stores.get(p.device)!;

  async function open(runtime: Runtime, row: ProfileRow, opts?: { pin?: string }): Promise<ProfileSession> {
    const r = await runtime.openProfile(row, opts);
    if (!r.ok) throw new Error(`open failed: ${r.reason}`);
    await r.session.ready();
    return r.session;
  }

  /** Signs the guardian in, runs first run for a family (spec 01 §4) and leaves the profile closed. Returns its registry row. */
  async function setUpGuardian(answers: SetupAnswers = GUARDIAN_ANSWERS, o: { lock?: boolean } = {}): Promise<ProfileRow> {
    const r = await signIn(signInPorts, { onUri: () => undefined });
    if (!r.ok) throw new Error(`sign-in failed: ${r.reason}`);
    if ((await answerUsedBefore(db, r.profile.id, false)).route !== 'continue') throw new Error('used-before');
    if (!(await chooseSetup(signInPorts, r.profile.id, answers)).ok) throw new Error('choose');
    const row = (await db.profile(r.profile.id))!;
    const s = await open(main.runtime, row);
    s.wantFirstRun();
    await until(async () => readSetup((await db.profile(row.id))!)?.state === 'done', 'first run done');
    await s.settled();
    await main.runtime.closeProfile();
    // spec 15 §3: a child profile needs the guardian's app lock first. The guardian has one by default (the row only: the fake KeyStore opens in grace mode; the test PIN is 123456).
    if (o.lock !== false) await updateProfile(db, row.id, { lock: 'pin' });
    return (await db.profile(row.id))!;
  }

  const signed = (sg: FakeSigner) => sg.requests.filter((r) => r.method !== 'connect');
  const count = (sg: FakeSigner, method: string, kind?: number) => signed(sg).filter((r) => r.method === method && (kind === undefined || r.kind === kind)).length;

  return {
    clock,
    locks,
    db,
    rng,
    identity,
    guardianSigner,
    persona,
    personas,
    errors,
    stores,
    inner,
    innerOf,
    pins,
    childKeys,
    deletedStores,
    confirms,
    pairings,
    childUris,
    control,
    signInPorts,
    familyPorts,
    familyEnv,
    keyStoreFor,
    keyStores,
    tab,
    main,
    store,
    open,
    setUpGuardian,
    signed,
    count,
  };
}
export type FamilyWorld = ReturnType<typeof familyWorld>;

export const SAM: AddChildInput = { name: 'Sam', birth: '2016-04', colour: 'teal', links: 'sign', profile: { label: 'Sam on the family tablet', platform: 'web' } };
export const ADA: AddChildInput = { name: 'Ada', birth: '2020-09', colour: 'orange', links: 'sign', profile: { label: 'Ada on the family tablet', platform: 'web' } };

/** The managing guardian has said yes to a device: the next record version lists it (spec 02 §2). */
export async function listDevice(w: FamilyWorld, s: ProfileSession, person: string, device: string): Promise<void> {
  await s.withHost(async (host) => {
    const snap = host.fathom().snapshot()!, prev = latestRecordEvent(snap);
    const saved = await host.fathom().save(familyFact(await signRecord(host.signer!, listingContent(prev, snap.records.at(-1)!, person, device), w.clock.nowSeconds())));
    if (!saved.ok) throw new Error('listing refused: ' + saved.reason);
  });
  await s.settled();
}

/** Begins adding a child on an open guardian session and registers the work. */
export async function startAdd(w: FamilyWorld, s: ProfileSession, persona: string, input: AddChildInput): Promise<void> {
  w.control.nextPersona = persona;
  const r = await s.withHost((h) => beginAddChild(h, w.familyPorts, input));
  expect(r).toEqual({ ok: true });
  s.addHostPending('add-child', (host, signal) => runAddChild(host, w.familyPorts, signal));
}

export const addFinished = (s: ProfileSession): Promise<boolean> => s.withHost(async (h) => (await addChildStatus(h.keyStore)) === null);

/** Adds a child end to end on an open guardian session. */
export async function addChild(w: FamilyWorld, s: ProfileSession, persona: string, input: AddChildInput): Promise<void> {
  await startAdd(w, s, persona, input);
  await until(() => addFinished(s), 'add a child finished');
  await s.settled();
}

/**
 * The managing guardian's other device made its own version of the accepted record's number while apart: the same content with `change` over it, signed so that it
 * wins on the lower event id (spec 01 §3). Its time is just before `from` (the accepted record's own by default). It arrives here as its `family` fact. Returns the new head's event id.
 */
export async function replaceRecordHead(w: FamilyWorld, host: Pick<SessionHost, 'fathom'>, change: (content: Record<string, unknown>) => Record<string, unknown>, from?: number, save: (other: VerifiedEvent) => Promise<void> = async (other) => {
  expect((await host.fathom().saveMany([familyFact(other)])).ok).toBe(true);
}): Promise<string> {
  const head = latestRecordEvent(host.fathom().snapshot()!)!;
  const content = JSON.stringify({ ...change(JSON.parse(head.content) as Record<string, unknown>) });
  // The highest of the lower ids found, so that a version that replaces this one in its turn can still be found.
  let other: VerifiedEvent | null = null;
  for (let i = 1; i < 2000 && (i <= 24 || other === null); i++) {
    const next = signDeterministic({ kind: 4464, tags: [], created_at: (from ?? head.created_at) - i, content }, w.identity.secretKey);
    if (next.id < head.id && (other === null || next.id > other.id)) other = next;
  }
  if (other === null) throw new Error('no lower event id found');
  await save(other);
  expect(host.fathom().snapshot()!.records.at(-1)!.eventId).toBe(other.id);
  return other.id;
}

/** The same, as it comes from another of the guardian's devices: received, so this device's facts on the record that lost don't stop it (a save would be refused, spec 05 §3). */
export async function receiveRecordHead(w: FamilyWorld, host: Pick<SessionHost, 'fathom' | 'keyStore'>, change: (content: Record<string, unknown>) => Record<string, unknown>): Promise<string> {
  const key = newDeviceKey(insecureSeededRng(`another device ${host.fathom().snapshot()!.records.at(-1)!.eventId}`)); // a new one each time: its counter starts at 1
  return replaceRecordHead(w, host, change, undefined, async (other) => {
    const f = host.fathom(), snap = f.snapshot()!, tierId = snap.records.at(-1)!.vaults.find((v) => v.pubkey === snap.records.at(-1)!.managing)!.tiers['family']!;
    const epochId = [...snap.ledger.facts.values()].find((x) => x.tierId === tierId)!.epochId;
    const ring = await loadKeyRing({ keyStore: host.keyStore, record: snap.records.at(-1)!, records: snap.records, vaultConfigs: new Map() });
    // The other device is added by this one; then come its record and the identity's batch over it.
    const add = { type: 'device' as const, item: deviceItemId(key.pubkey), op: 'create' as const, set: { device: key.pubkey, label: 'Phone', platform: 'web' } };
    expect((await f.saveMany([{ vaultOwner: snap.records.at(-1)!.managing, tierName: 'family', content: add }])).ok).toBe(true);
    let counter = 0;
    const from = BigInt(f.snapshot()!.model.devices.get(key.pubkey)!.bindingL); // its facts come after the one that bound it (spec 05 §3)
    const rng = insecureSeededRng(`another device ${other.id}`), createdAt = w.clock.nowSeconds();
    const fact = (content: object): VerifiedEvent => sealFact({ key, tierId, epochId, tierKey: ring.keyFor(tierId, epochId)!, content: { v: 1, l: String(from + 1n + BigInt(counter)), ...content } as Parameters<typeof sealFact>[0]['content'], counter: ++counter, createdAt, rng });
    const sent = [fact(familyFact(other).content)];
    const batch = signDeterministic(buildBatchTemplate({ device: key.pubkey, n: 1, prev: null, range: [1, 1], factIds: sent.map((e) => e.id), saltHex: 'ee'.repeat(16), createdAt }), w.identity.secretKey);
    sent.push(fact({ type: 'batch', item: batch.id.slice(0, 32), op: 'create', set: { batch } }));
    expect((await f.receive(sent.map((e) => JSON.parse(wireJson(e)) as unknown))).dropped).toEqual([]);
  });
}
