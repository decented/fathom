import { setImmediate } from 'node:timers/promises';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import { fakeClock, fakeSigner } from '../../../test/fake-signer';
import { channelHub, fakeEnv, type FakeSessionKeys, sessionKeys } from '../../../test/fakes/runtime-fakes';
import { buildRootLock, type DeviceKey, type FamilyRecord, inProcessLocks, newRoot, rootFingerprint, type KeyStore, memoryKeyStore, memoryStore, newDeviceKey, type Store, type VerifiedEvent, verifySignedEvent, wireJson } from '../core';
import { readGuardianHello } from '../core/family/guardian-join';
import { OpeningScope } from '../core/opening';
import { insecureSeededRng } from '../core/ports';
import { openIdentityWrap } from '../core/sync/identity-wrap';
import { buildRecordWrap } from '../core/sync/record-wrap';
import { SIGNER_PERMS } from '../platform/browser/signer';
import { createNip55Signers, type Nip55Answer, type Nip55Bridge, type Nip55Request } from '../platform/android/nip55';
import { memoryDeviceDb } from './device-db-memory';
import { answerUsedBefore, readSetup, removeSetup, signIn, type SignInPorts } from './first-run';
import type { GuardianInvite } from './guardian-invite-link';
import { askJunkAgain, beginJoin, chooseJoin, JOIN_RESEND_SEC, joinSummary, keepJoinVersions, readJoinInvite, wholeChain } from './guardian-join';
import { readSealedJson, readSignerConnection, writeSealedJson } from './key-names';
import type { ProfileRow } from './profiles';
import { createRuntime, type ProfileSession } from './runtime';
import type { RuntimePorts, SessionSigner } from './runtime-ports';

// Only the UI's shell boundary is supplied here: its state comes from the real
// open runtime session. The component, translations, join and signer are real.
const recoveryUI = vi.hoisted(() => ({ session: null as ProfileSession | null }));
vi.mock('../ui/shell/shell.svelte', () => ({ shell: {
  get snap() { return { sessionState: recoveryUI.session?.state() ?? null }; },
  retryWork: () => recoveryUI.session?.retry(),
} }));
const { default: SignerAskLine } = await import('../ui/settings/SignerAskLine.svelte');

// The invited guardian's join (spec 01 §3, §6; M4 task 11c): the invite pins the family's version 1 (its id and the anchor), so a version 1 anyone else wraps to
// the invitee is never the anchor; only versions an author who can sign the chain made are kept, so junk cannot crowd them out; and the reply is sent again in a
// fresh wrap while the version listing the vault has not come.

const START_MS = 1_800_000_000_000, NOW = START_MS / 1000;
const familyId = 'a1'.repeat(16), RELAY = 'wss://relay.example';
type Key = { secret: Uint8Array; pubkey: string };
const keyOf = (): Key => { const secret = generateSecretKey(); return { secret, pubkey: getPublicKey(secret) }; };

interface Body { version: number; guardians: string[]; handover?: string; vaults?: { pubkey: string; vault_id: string; root_fp: string; root_n: number; tiers: Record<string, string> }[]; children?: string[] }
/** A family record version signed by `by` (its `managing`), with `at` to vary the event id. */
function version(by: Key, body: Body, at = NOW): VerifiedEvent {
  const content = { v: 1, family_id: familyId, version: body.version, storage: { mode: 2, relays: [RELAY], media: [] }, managing: by.pubkey,
    ...(body.handover ? { handover_to: body.handover } : {}),
    guardians: body.guardians.map((pubkey, i) => ({ pubkey, name: `G${i}`, colour: 'blue' })),
    children: (body.children ?? []).map((pubkey, i) => ({ pubkey, name: `C${i}`, colour: 'teal', birth: '2016-04', links: [] })), vaults: body.vaults ?? [] };
  return verifySignedEvent(finalizeEvent({ kind: 4464, created_at: at, tags: [], content: JSON.stringify(content) }, by.secret))!;
}
/** A version 1 by `by` whose id sorts below `below` (a few tries of `created_at`). */
function lowerV1(by: Key, body: Body, below: string): VerifiedEvent {
  for (let at = NOW - 1; ; at--) { const event = version(by, body, at); if (event.id < below) return event; }
}
const inviteOf = (first: VerifiedEvent, managing: string, anchor = first.pubkey): GuardianInvite => ({ relays: [RELAY], familyId, managing, code: 'c0'.repeat(16), anchor, first: first.id });
const ids = (events: readonly VerifiedEvent[]): string[] => events.map((event) => event.id);
const listsVersion = (n: number) => (record: FamilyRecord): boolean => record.version === n;

describe('the versions a joining device keeps, and the chain it anchors on', () => {
  const m = keyOf(), x = keyOf(), sam = keyOf();
  const v1 = version(m, { version: 1, guardians: [m.pubkey] });
  const v2 = version(m, { version: 2, guardians: [m.pubkey, sam.pubkey] });
  const v3 = version(m, { version: 3, guardians: [m.pubkey, sam.pubkey] });
  const invite = inviteOf(v1, m.pubkey);

  it('anchors on the invite\'s version 1 only: an injected version 1 with a lower id that hands over to the managing guardian is refused', () => {
    const forged = lowerV1(x, { version: 1, guardians: [x.pubkey, m.pubkey, sam.pubkey], handover: m.pubkey }, v1.id);
    const kept = keepJoinVersions([], [forged, v3, v2, v1], invite);
    expect(ids(kept)).toEqual(ids([v1, v2, v3]));
    // Even handed the forged one directly, the chain starts at the pinned version 1, anchored on its author.
    expect(wholeChain([forged, v1, v2, v3], invite, listsVersion(3))).toEqual({ anchor: m.pubkey, events: [v1, v2, v3] });
    // Without the pinned version 1 there is no chain, whatever else arrived.
    expect(wholeChain([forged, v2, v3], invite, listsVersion(3))).toBeNull();
    // An invite naming another anchor for that version 1 is not satisfied by it.
    expect(wholeChain([v1, v2, v3], { ...invite, anchor: x.pubkey }, listsVersion(3))).toBeNull();
  });

  it('joins a family that was handed over: version 1 by the anchor, the rest by the managing guardian the invite names, arriving out of order', () => {
    const a = keyOf();
    const h1 = version(a, { version: 1, guardians: [a.pubkey, m.pubkey], handover: m.pubkey });
    const h2 = version(m, { version: 2, guardians: [a.pubkey, m.pubkey, sam.pubkey] });
    const h3 = version(m, { version: 3, guardians: [a.pubkey, m.pubkey, sam.pubkey] });
    const handed = inviteOf(h1, m.pubkey, a.pubkey);
    let kept = keepJoinVersions([], [h3], handed);
    kept = keepJoinVersions(kept, [h2], handed);
    expect(wholeChain(kept, handed, listsVersion(3))).toBeNull();
    kept = keepJoinVersions(kept, [h1], handed);
    expect(wholeChain(kept, handed, listsVersion(3))).toEqual({ anchor: a.pubkey, events: [h1, h2, h3] });
    // A version by someone the chain hands over to through a version not arrived yet is held (bounded), not lost.
    const z = keyOf();
    const t1 = version(a, { version: 1, guardians: [a.pubkey, z.pubkey, m.pubkey], handover: z.pubkey });
    const t2 = version(z, { version: 2, guardians: [a.pubkey, z.pubkey, m.pubkey], handover: m.pubkey });
    const t3 = version(m, { version: 3, guardians: [a.pubkey, z.pubkey, m.pubkey, sam.pubkey] });
    const twice = inviteOf(t1, m.pubkey, a.pubkey);
    kept = keepJoinVersions([], [t2, t3], twice);
    kept = keepJoinVersions(kept, [t1], twice);
    expect(wholeChain(kept, twice, listsVersion(3))).toEqual({ anchor: a.pubkey, events: [t1, t2, t3] });
  });

  it('a flood of versions with the family id signed by anyone else never crowds out the chain', () => {
    const junk = Array.from({ length: 300 }, (_, i) => version(x, { version: i + 2, guardians: [x.pubkey, sam.pubkey] }));
    let kept = keepJoinVersions([], junk, invite);
    expect(kept.length).toBeLessThanOrEqual(16);
    kept = keepJoinVersions(kept, [v3, ...junk.slice(0, 50)], invite);
    kept = keepJoinVersions(kept, [v1, v2], invite);
    expect(ids(kept.filter((event) => event.pubkey === m.pubkey))).toEqual(ids([v1, v2, v3]));
    expect(wholeChain(kept, invite, listsVersion(3))).toEqual({ anchor: m.pubkey, events: [v1, v2, v3] });
    // Once the chain resolves, junk at its versions and at the next one is dropped by the record rules.
    expect(kept.filter((event) => event.pubkey === x.pubkey).every((event) => JSON.parse(event.content).version > 4)).toBe(true);
  });

  it('keeps one copy per version: a second version 2 by the managing guardian loses to the lower id once version 1 is known', () => {
    const other = version(m, { version: 2, guardians: [m.pubkey, sam.pubkey] }, NOW + 7);
    const [low, high] = [v2, other].sort((p, q) => (p.id < q.id ? -1 : 1));
    const kept = keepJoinVersions([], [high!, low!, v1], invite);
    expect(ids(kept)).toEqual(ids([v1, low!]));
  });
});

// ---- driveJoin, through the runtime's first run ------------------------------------------------------------------------------------------------------------

async function until(cond: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = performance.now() + 15_000;
  do { if (await cond()) return; await setImmediate(); } while (performance.now() < deadline);
  throw new Error(`never became true: ${what}`);
}

function world() {
  const clock = fakeClock(START_MS), rng = insecureSeededRng('guardian-join'), db = memoryDeviceDb(), locks = inProcessLocks();
  const identity = newDeviceKey(rng), signer = fakeSigner({ key: identity, clock });
  const stores = new Map<string, Store>(), inner = new Map<string, KeyStore>(), hub = channelHub(), errors: unknown[] = [];
  let paired: SessionSigner | null = null;
  // The relays the invite names: the wraps addressed to the invitee, and the replies sent.
  const wraps: string[] = [], sent: string[] = [], relay = { complete: true, ceiling: false };
  // The paired signer as the real adapters behave (`adapter`): any error the signer returns for a decrypt reaches the app as `SignerRejected`
  // (platform/browser/signer.ts, platform/android/nip55.ts); `refuse` names the error every decrypt fails with instead; `decrypts` counts the requests.
  // A crash while writing one sealed value (`failPut.name`, once): the write throws and nothing is stored.
  const failPut = { name: '' };
  const failing = (ks: KeyStore): KeyStore => ({ get: (name) => ks.get(name), delete: (name) => ks.delete(name),
    put: async (name, value) => { if (name === failPut.name) { failPut.name = ''; throw new Error(`crash writing ${name}`); } return ks.put(name, value); } });
  // `deny` holds the peers (a wrap's one-time key) whose decrypt the person declines in My Signet (`SignerRejected`); `probe` names the error the own-key round
  // trip's decrypt fails with (Ruling 1: the probe after a refusal).
  const asked = { adapter: false, refuse: '' as '' | 'SignerRejected' | 'SignerUnavailable', decrypts: 0, deny: new Set<string>(), probe: '' as '' | 'SignerRejected' | 'SignerUnavailable' | 'TimeoutError' };
  const likeAdapters = (s: SessionSigner): SessionSigner => ({ ...s, nip44: { encrypt: (peer, text) => s.nip44.encrypt(peer, text), decrypt: async (peer, text) => {
    asked.decrypts++;
    if (asked.refuse) throw Object.assign(new Error('no'), { name: asked.refuse });
    if (asked.probe && peer === s.pubkey) throw Object.assign(new Error('no'), { name: asked.probe });
    if (asked.deny.has(peer)) throw Object.assign(new Error('declined'), { name: 'SignerRejected' });
    try { return await s.nip44.decrypt(peer, text); } catch (error) { if (asked.adapter) throw Object.assign(new Error('could not decrypt'), { name: 'SignerRejected' }); throw error; }
  } } });
  const signInPorts: SignInPorts = {
    db, rng, clock,
    keyStoreFor: (id) => { if (!inner.has(id)) inner.set(id, failing(memoryKeyStore())); return sessionKeys(inner.get(id)!); },
    deleteStore: async (device) => { stores.delete(device); },
    pairSigner: async ({ client, onUri }) => {
      onUri(`nostrconnect://${client.pubkey}?perms=${SIGNER_PERMS.join(',')}`);
      paired = likeAdapters(await signer.pair({ clientPubkey: client.pubkey, perms: [...SIGNER_PERMS] }));
      return { signer: paired, bunkerUri: 'bunker://' + 'ab'.repeat(32) + '?relay=wss%3A%2F%2Frelay.primal.net' };
    },
    checkAllowAlways: async (s) => { await s.nip44.decrypt(s.pubkey, await s.nip44.encrypt(s.pubkey, 'check')); },
  };
  // The wall clock the work reads can be stepped apart from time passing (`wall.skew`, seconds: an NTP correction or the person setting it); the monotonic clock
  // (`monotonic`) moves only as time passes, and `mono.boot` stands for the page load it counts from (a reload starts a new one).
  const wall = { skew: 0 }, mono = { boot: 'boot-1' };
  const ports: RuntimePorts = {
    db, locks, clock: { nowSeconds: () => clock.nowSeconds() + wall.skew }, timers: clock, rng, env: fakeEnv(), writerChannel: hub.endpoint(), style: { set: () => undefined },
    monotonic: () => ({ boot: mono.boot, ms: clock.nowMs() }),
    openStore: async (dev) => { if (!stores.has(dev)) stores.set(dev, memoryStore()); return stores.get(dev)!; },
    keyStoreFor: (id) => signInPorts.keyStoreFor(id) as FakeSessionKeys,
    reconnectSigner: async () => { if (paired === null) throw new Error('nothing paired'); return paired; },
    openChildKeyStore: async () => { throw new Error('no children here'); },
    onError: (e) => errors.push(e),
    joinTransport: {
      readWraps: async () => ({ wires: [...wraps], complete: relay.complete && !relay.ceiling, ceiling: relay.ceiling }),
      sendHello: async ({ wire }) => { sent.push(wire); },
    },
  };
  return { clock, rng, db, identity, signer, signInPorts, ports, runtime: createRuntime(ports), wraps, sent, errors, relay, asked, failPut, wall, mono };
}

/** Wraps `record` from `device` to `recipient`'s identity (the managing guardian's chain copies, or anyone's). */
function wrapTo(w: ReturnType<typeof world>, record: VerifiedEvent, device: DeviceKey, recipient: string): string {
  const scope = new OpeningScope();
  try { return buildRecordWrap({ record, device, recipient, rng: w.rng, clock: { nowSeconds: () => NOW }, scope }).wire; } finally { scope.cancel(); }
}

describe('an unfinished NIP55 join can ask for normal recovery after its real call settles', () => {
  it.each(['TimeoutError', 'SignerUnavailable'] as const)('NIP55 join exposes Open My Signet only after a settled %s and resumes the retained invitation', async (code) => {
    const w = world(), managing = keyOf(), managingDevice = newDeviceKey(w.rng);
    const vault = { pubkey: managing.pubkey, vault_id: '11'.repeat(16), root_fp: '22'.repeat(32), root_n: 1, tiers: { private: '33'.repeat(16), family: '44'.repeat(16) } };
    const first = version(managing, { version: 1, guardians: [managing.pubkey], vaults: [vault] });
    const invited = version(managing, { version: 2, guardians: [managing.pubkey, w.identity.pubkey], vaults: [vault] });
    const invite = inviteOf(first, managing.pubkey);
    w.wraps.push(wrapTo(w, first, managingDevice, w.identity.pubkey), wrapTo(w, invited, managingDevice, w.identity.pubkey));

    type Held = { args: Nip55Request; reject(error: Error): void };
    let held: Held | null = null;
    let phase: 'sign-in' | 'hold-next-decrypt' | 'held' | 'resume' | 'closing' = 'sign-in';
    let active = 0, maximumActive = 0, recoveryScreens = 0, pairRequests = 0, resets = 0;
    const calls: { method: string; asked: boolean; currentUser: string | undefined }[] = [];
    const unexpected: string[] = [], jobs = new Set<Promise<Nip55Answer>>(), signersToClose = new Set<SessionSigner>();
    const failure = (name: string): Error => Object.assign(new Error('TEST native call ended'), { code: name });
    const bridge: Nip55Bridge = {
      status: async () => ({ state: 'ok' }),
      reset: async () => { resets++; },
      cancel: async () => { unexpected.push('unexpected-native-cancel'); },
      request(args) {
        const job = (async (): Promise<Nip55Answer> => {
          active++; maximumActive = Math.max(maximumActive, active);
          calls.push({ method: args.method, asked: args.asked === true, currentUser: args.currentUser });
          try {
            if (args.method === 'get_public_key') {
              if (args.asked) pairRequests++;
              else if (args.currentUser !== w.identity.pubkey) throw Error('TEST named identity required');
              return { result: w.identity.pubkey, via: args.asked ? 'intent' : 'provider' };
            }
            if (args.currentUser !== w.identity.pubkey || !args.peer || args.payload === undefined) throw Error('TEST identity request refused');
            if (phase === 'hold-next-decrypt' && args.method === 'nip44_decrypt') {
              phase = 'held';
              await new Promise<never>((_, reject) => { held = { args, reject }; });
            }
            if (phase === 'held' || phase === 'closing') { unexpected.push('request-during-held-or-closed-call'); throw Error('TEST unexpected overlap'); }
            let via: Nip55Answer['via'] = 'provider';
            if (phase === 'resume' && args.asked === true) { recoveryScreens++; via = 'intent'; }
            if (args.method === 'nip44_encrypt') return { result: await w.signer.nip44.encrypt(args.peer, args.payload), via };
            if (args.method === 'nip44_decrypt') return { result: await w.signer.nip44.decrypt(args.peer, args.payload), via };
            unexpected.push('unexpected-signing-method'); throw Error('TEST unexpected method');
          } finally { active--; }
        })();
        jobs.add(job);
        void job.then(() => jobs.delete(job), () => jobs.delete(job));
        return job;
      },
    };
    const adapter = createNip55Signers(bridge, { monotonic: () => w.clock.nowSeconds() * 1000, wall: () => w.clock.nowSeconds() * 1000 });
    w.signInPorts.confirmPerson = async () => true;
    w.signInPorts.pairNip55 = async (args) => {
      const paired = await adapter.pair(args); signersToClose.add(paired.signer); return { signer: paired.signer };
    };
    w.signInPorts.checkAllowAlways = async (signer) => { await (signer as SessionSigner).checkAllowAlways!(); };
    w.ports.connectNip55 = async (args) => { const signer = await adapter.connect(args); signersToClose.add(signer); return signer; };
    let session: ProfileSession | null = null;
    const button = (): string => render(SignerAskLine).body;
    try {
      const signed = await signIn(w.signInPorts, { onUri: () => { unexpected.push('unexpected-NIP46-pairing'); }, via: 'nip55' });
      if (!signed.ok) throw Error('TEST NIP55 sign-in failed');
      const profile = signed.profile;
      expect(await beginJoin({ db: w.db, keyStoreFor: (id) => w.signInPorts.keyStoreFor(id) as never }, profile.id, invite)).toEqual({ ok: true });
      const opened = await w.runtime.openProfile((await w.db.profile(profile.id))!);
      if (!opened.ok) throw Error('TEST join profile did not open');
      session = opened.session; recoveryUI.session = session;
      await session.ready(); await session.settled();
      expect(session.state()).toMatchObject({ signer: 'connected', signerLink: 'nip55', signerNeedsTap: false });
      const retained = await session.withHost(async (host) => ({ invite: await readJoinInvite(host.keyStore), link: await readSignerConnection(host.keyStore) }));
      expect(JSON.stringify(retained.invite) === JSON.stringify(invite)).toBe(true);
      expect(retained.link).toEqual({ kind: 'nip55', person: w.identity.pubkey });
      const rowsBefore = (await w.db.profiles()).map((row) => row.id);
      const callsBefore = calls.length;
      phase = 'hold-next-decrypt';
      session.wantFirstRun();
      await until(() => held !== null, 'the real adapter has an outstanding join decrypt');
      const waiting = () => session!.state().scheduler.waiting.find((entry) => entry.what === 'first-run');
      expect(waiting()?.reason, 'a request out for less than a second does not yet say the signer (wait ruling §7 C10)').toBe('working');
      await w.clock.advance(1000);
      await until(() => waiting()?.reason === 'signer-asleep', 'the in-flight waiting placeholder');
      expect(session.state().signerNeedsTap).toBe(false);
      expect(button()).not.toContain('<button');
      expect(session.signer()!.screenAllowed!()).toBe(false);
      expect(calls.length - callsBefore).toBe(1);
      expect(active).toBe(1);
      expect(maximumActive).toBe(1);
      expect(w.sent).toEqual([]);
      const pending = held as Held | null;
      if (!pending) throw Error('TEST held request missing');
      const originalRequest = pending.args;
      expect(originalRequest.asked).toBeUndefined();
      expect(originalRequest.currentUser === w.identity.pubkey).toBe(true);
      phase = 'resume'; pending.reject(failure(code)); held = null;
      await session.settled();
      expect(active).toBe(0);
      expect(waiting()).toMatchObject({ reason: 'signer-asleep' });
      // Baseline RED: the real call is settled, but 28e leaves this false and
      // therefore the actual normal Open My Signet component has no button.
      expect(session.state().signerNeedsTap).toBe(true);
      const offered = button();
      expect(offered.match(/<button\b/g)).toHaveLength(1);
      expect(offered).toContain('Open My Signet');
      expect(calls.length - callsBefore).toBe(1);
      expect(session.signer()!.screenAllowed!()).toBe(false);

      session.retry(); // The existing normal control's public handler target.
      await until(async () => readSetup((await w.db.profile(profile.id))!)?.state === 'joinFound', 'the retained invitation advances to its ordinary Join form');
      await session.settled();
      expect(recoveryScreens).toBe(1);
      expect(maximumActive).toBe(1);
      expect(active).toBe(0);
      expect(pairRequests).toBe(1);
      expect(resets).toBe(1);
      expect(session.state().signerNeedsTap).toBe(false);
      expect(button()).not.toContain('<button');
      expect((await w.db.profiles()).map((row) => row.id)).toEqual(rowsBefore);
      const after = await session.withHost(async (host) => ({ invite: await readJoinInvite(host.keyStore), link: await readSignerConnection(host.keyStore) }));
      expect(JSON.stringify(after.invite) === JSON.stringify(retained.invite)).toBe(true);
      expect(after.link).toEqual(retained.link);
      expect(w.sent).toEqual([]); // The person has not yet answered the Join form.
      expect(unexpected).toEqual([]);
      expect(w.errors).toEqual([]);
    } finally {
      phase = 'closing';
      const pending = held as Held | null;
      pending?.reject(failure('AbortError')); held = null;
      try {
        await w.runtime.closeProfile();
      } finally {
        try {
          await Promise.allSettled([...signersToClose].map((signer) => Promise.resolve().then(() => signer.close?.())));
          await Promise.allSettled([...jobs]);
        } finally {
          recoveryUI.session = null;
          w.identity.secretKey.fill(0); managing.secret.fill(0); managingDevice.secretKey.fill(0);
        }
      }
      expect(active).toBe(0);
      expect(jobs.size).toBe(0);
      expect(button()).not.toContain('<button');
    }
  });
});

describe('driveJoin (the invitee\'s join, spec 01 §6)', () => {
  it('anchors on the invite\'s version 1 though a lower-id version 1 is wrapped to the invitee too, and sends the reply again in a fresh wrap while waiting', async () => {
    const w = world(), m = keyOf(), x = keyOf(), sam = w.identity.pubkey;
    const mDevice = newDeviceKey(w.rng), xDevice = newDeviceKey(w.rng);
    const mVault = { pubkey: m.pubkey, vault_id: '11'.repeat(16), root_fp: '22'.repeat(32), root_n: 1, tiers: { private: '33'.repeat(16), family: '44'.repeat(16) } };
    const v1 = version(m, { version: 1, guardians: [m.pubkey], vaults: [mVault] });
    const v2 = version(m, { version: 2, guardians: [m.pubkey, sam], vaults: [mVault] });
    // Someone with the link wraps a version 1 of their own (lower id, handing over to the managing guardian) and versions of their own to the invitee.
    const forged = lowerV1(x, { version: 1, guardians: [x.pubkey, m.pubkey, sam], handover: m.pubkey, vaults: [] }, v1.id);
    w.wraps.push(wrapTo(w, forged, xDevice, sam), ...Array.from({ length: 20 }, (_, i) => wrapTo(w, version(x, { version: i + 2, guardians: [x.pubkey, sam] }), xDevice, sam)));
    w.wraps.push(wrapTo(w, v2, mDevice, sam), wrapTo(w, v1, mDevice, sam));

    const signed = await signIn(w.signInPorts, { onUri: () => undefined });
    if (!signed.ok) throw new Error(signed.reason);
    const profile = signed.profile;
    expect(await beginJoin({ db: w.db, keyStoreFor: (id) => w.signInPorts.keyStoreFor(id) as never }, profile.id, inviteOf(v1, m.pubkey))).toEqual({ ok: true });
    const opened = await w.runtime.openProfile((await w.db.profile(profile.id))!);
    if (!opened.ok) throw new Error(opened.reason);
    const session: ProfileSession = opened.session;
    await session.ready();
    const state = async () => readSetup((await w.db.profile(profile.id)) as ProfileRow)?.state;
    session.wantFirstRun({});
    await until(async () => (await state()) === 'joinFound', 'joinFound');
    await session.settled();
    expect(await session.withHost((host) => chooseJoin(w.db, host.keyStore, profile.id, { style: 'journal', deviceLabel: 'Sam phone', platform: 'web' }))).toEqual({ ok: true });
    session.wantFirstRun({});
    await until(async () => (await state()) === 'joinWaiting' && w.sent.length === 1, 'the reply sent');
    await session.settled();

    // The managing guardian opens the reply and signs the version that lists the vault; not delivered yet.
    const mSigner = fakeSigner({ key: { pubkey: m.pubkey, secretKey: m.secret }, clock: w.clock });
    const reply = await openIdentityWrap({ wrap: verifySignedEvent(JSON.parse(w.sent[0]!))!, signer: mSigner });
    if (!reply.ok || reply.kind !== 'hello') throw new Error('no reply');
    const hello = readGuardianHello(wireJson(reply.inner), reply.from)!;
    // Waiting: a run within the resend interval sends nothing more; past it, the same reply goes again in a fresh wrap.
    session.wantFirstRun({});
    await session.settled();
    expect(w.sent).toHaveLength(1);
    await w.clock.advance(JOIN_RESEND_SEC * 1000);
    session.wantFirstRun({});
    await until(() => w.sent.length === 2, 'the reply sent again');
    await session.settled();
    const again = await openIdentityWrap({ wrap: verifySignedEvent(JSON.parse(w.sent[1]!))!, signer: mSigner });
    expect(again.ok && again.kind === 'hello' && again.inner.id).toBe(reply.inner.id);
    expect(JSON.parse(w.sent[1]!).id).not.toBe(JSON.parse(w.sent[0]!).id);
    // Past the invite's 7 days (counted from the first send) the reply is not sent again.
    await w.clock.advance(7 * 86_400 * 1000);
    session.wantFirstRun({});
    await session.settled();
    expect(w.sent).toHaveLength(2);

    const samVault = { pubkey: sam, vault_id: hello.vault.vaultId, root_fp: hello.vault.rootFp, root_n: 1, tiers: { private: hello.vault.tiers.private, family: hello.vault.tiers.family } };
    const v3 = version(m, { version: 3, guardians: [m.pubkey, sam], vaults: [mVault, samVault] });
    w.wraps.push(wrapTo(w, v3, mDevice, sam));
    session.wantFirstRun({});
    await until(async () => (await state()) === 'done', 'joined');
    await session.settled();
    const row = (await w.db.profile(profile.id))!;
    expect(row.anchor).toBe(m.pubkey);
    const records = await session.withHost(async (host) => host.fathom().snapshot()!.records);
    expect(records.map((record) => record.eventId)).toEqual(ids([v1, v2, v3]));
  });

  it('one still waiting after an earlier invitation removes that set-up and answers the new one with its code: the space made for the first is no hindrance', async () => {
    const w = world(), m = keyOf(), sam = w.identity.pubkey, mDevice = newDeviceKey(w.rng), mSigner = fakeSigner({ key: { pubkey: m.pubkey, secretKey: m.secret }, clock: w.clock });
    const mVault = { pubkey: m.pubkey, vault_id: '11'.repeat(16), root_fp: '22'.repeat(32), root_n: 1, tiers: { private: '33'.repeat(16), family: '44'.repeat(16) } };
    const v1 = version(m, { version: 1, guardians: [m.pubkey], vaults: [mVault] }), v2 = version(m, { version: 2, guardians: [m.pubkey, sam], vaults: [mVault] });
    w.wraps.push(wrapTo(w, v2, mDevice, sam), wrapTo(w, v1, mDevice, sam));
    /** Signs in from an invitation with `code`, says yes to "Join?" and waits for the managing guardian. Returns the profile and what the answer says. */
    const answers = async (code: string) => {
      const signed = await signIn(w.signInPorts, { onUri: () => undefined }), before = w.sent.length;
      if (!signed.ok) throw new Error(signed.reason);
      const id = signed.profile.id, state = async () => readSetup((await w.db.profile(id)) as ProfileRow)?.state;
      expect(await beginJoin({ db: w.db, keyStoreFor: (p) => w.signInPorts.keyStoreFor(p) as never }, id, { ...inviteOf(v1, m.pubkey), code })).toEqual({ ok: true });
      const opened = await w.runtime.openProfile((await w.db.profile(id))!);
      if (!opened.ok) throw new Error(opened.reason);
      await opened.session.ready();
      opened.session.wantFirstRun({});
      await until(async () => (await state()) === 'joinFound', 'the invitation found');
      await opened.session.settled();
      expect(await opened.session.withHost((host) => chooseJoin(w.db, host.keyStore, id, { style: 'journal', deviceLabel: 'Sam phone', platform: 'web' }))).toEqual({ ok: true });
      opened.session.wantFirstRun({});
      await until(async () => (await state()) === 'joinWaiting' && w.sent.length === before + 1, 'the answer sent');
      await opened.session.settled();
      const reply = await openIdentityWrap({ wrap: verifySignedEvent(JSON.parse(w.sent.at(-1)!))!, signer: mSigner });
      if (!reply.ok || reply.kind !== 'hello') throw new Error('no reply');
      return { id, hello: readGuardianHello(wireJson(reply.inner), reply.from)! };
    };
    const first = await answers('c0'.repeat(16));
    await w.runtime.closeProfile();
    expect(await removeSetup({ db: w.db, keyStoreFor: (p) => w.signInPorts.keyStoreFor(p), deleteStore: w.signInPorts.deleteStore, locks: w.ports.locks, openStore: w.ports.openStore }, first.id)).toMatchObject({ removed: true });
    const second = await answers('c1'.repeat(16));
    expect([first.hello.code, second.hello.code]).toEqual(['c0'.repeat(16), 'c1'.repeat(16)]);
    expect(second.hello.id).not.toBe(first.hello.id);
    await w.runtime.closeProfile();
  });
});

describe('wraps the signer refuses while joining (spec 04 §3: a lock that could not be opened never counts as none)', () => {
  /** A kind-1059 addressed to `to` that no one can open: a real signer refuses to decrypt it (the adapters report `SignerRejected`). */
  const junkWrap = (to: string, at: number): string => wireJson(verifySignedEvent(finalizeEvent({ kind: 1059, created_at: at, tags: [['p', to]], content: 'not a nip44 payload' }, generateSecretKey()))!);
  type Vault = { pubkey: string; vault_id: string; root_fp: string; root_n: number; tiers: Record<string, string> };
  async function joining(wires: (sam: string, wrap: (record: VerifiedEvent) => string, m: Key, mVault: Vault, v1: VerifiedEvent) => string[]) {
    const w = world(), m = keyOf(), sam = w.identity.pubkey, mDevice = newDeviceKey(w.rng);
    const mVault = { pubkey: m.pubkey, vault_id: '11'.repeat(16), root_fp: '22'.repeat(32), root_n: 1, tiers: { private: '33'.repeat(16), family: '44'.repeat(16) } };
    const v1 = version(m, { version: 1, guardians: [m.pubkey], vaults: [mVault] });
    w.wraps.push(...wires(sam, (record) => wrapTo(w, record, mDevice, sam), m, mVault, v1));
    const signed = await signIn(w.signInPorts, { onUri: () => undefined });
    if (!signed.ok) throw new Error(signed.reason);
    const profile = signed.profile;
    expect(await beginJoin({ db: w.db, keyStoreFor: (id) => w.signInPorts.keyStoreFor(id) as never }, profile.id, inviteOf(v1, m.pubkey))).toEqual({ ok: true });
    const opened = await w.runtime.openProfile((await w.db.profile(profile.id))!);
    if (!opened.ok) throw new Error(opened.reason);
    const session: ProfileSession = opened.session;
    await session.ready();
    w.asked.adapter = true;
    const state = async () => readSetup((await w.db.profile(profile.id)) as ProfileRow)?.state;
    const run = async (): Promise<void> => { session.wantFirstRun({}); await session.settled(); };
    return { w, m, sam, session, state, run, id: profile.id };
  }

  const firstRunWait = (session: ProfileSession) => session.state().scheduler.waiting.find((entry) => entry.what === 'first-run');
  /** A later run after one that ended waiting: a press (the 30 s tick does the same on its own). */
  const again = async (session: ProfileSession): Promise<void> => { session.retry(); await session.settled(); };

  it('a refused wrap withholds the verdict (04 §3: a lock that could not be opened never counts as none): no vault is made beside an old one it may be (R4-01)', async () => {
    // Someone who used Fathom before: v2 opens, the old root lock behind it is refused. Joining here would make a second vault.
    const { w, state, run, session } = await joining((sam, wrap, m, mVault, v1) => {
      const v2 = version(m, { version: 2, guardians: [m.pubkey, sam], vaults: [mVault] });
      return [wrap(v2), junkWrap(sam, NOW - 1), wrap(v1)];
    });
    await run(); for (let i = 0; i < 2; i++) await again(session);
    expect(await state()).toBe('joinFinding');
    // The own-key round trip passed, so the hold is the message's, not the signer's (Ruling 1); refusals seconds apart never make it junk.
    expect(firstRunWait(session)?.detail).toBe('unopened-message');
    // What opened is still kept: once nothing is refused, the join concludes without asking for those wraps again.
    w.wraps.splice(1, 1);
    const before = w.asked.decrypts;
    await again(session);
    expect(await state()).toBe('joinFound');
    expect(w.asked.decrypts - before).toBe(0);
  });

  it('with every wrap refused (Allow always off) the join waits and asks again, never "invite not found" (R4-01)', async () => {
    const { w, state, run, session } = await joining((sam, wrap, m, mVault, v1) => [wrap(version(m, { version: 2, guardians: [m.pubkey, sam], vaults: [mVault] })), wrap(v1)]);
    w.asked.refuse = 'SignerRejected';
    await run();
    expect(await state()).toBe('joinFinding');
    expect(firstRunWait(session)?.detail).toBeUndefined();
    w.asked.refuse = '';
    await again(session);
    expect(await state()).toBe('joinFound');
  });

  it('asks new wraps first and refused ones after them, at most 3 a run; 3 refusals in a row end the asking; one own-key round trip follows the last decrypt (Ruling 1)', async () => {
    const { w, run, session } = await joining((sam, wrap, _m, _v, v1) => [junkWrap(sam, NOW), junkWrap(sam, NOW - 1), wrap(v1), junkWrap(sam, NOW - 2), junkWrap(sam, NOW - 3), junkWrap(sam, NOW - 4), junkWrap(sam, NOW - 5)]);
    let before = w.asked.decrypts;
    await run();
    expect(w.asked.decrypts - before).toBe(8); // 2 refused, v1 opens (two decrypts: wrap and seal), 3 refused in a row end the asking, then the round trip
    before = w.asked.decrypts;
    await again(session);
    expect(w.asked.decrypts - before).toBe(4); // the last new wrap, then two refused ones (3 in a row), then the round trip; v1 is not asked again
    before = w.asked.decrypts;
    await again(session);
    expect(w.asked.decrypts - before).toBe(4); // nothing new: 3 refused ones (the cap a run), then the round trip
  });

  it('a crash after the wraps are marked opened but before the versions they carried are kept loses nothing: the next run finds the record (R4-02)', async () => {
    const { w, state, run, session } = await joining((sam, wrap, m, mVault, v1) => [wrap(version(m, { version: 2, guardians: [m.pubkey, sam], vaults: [mVault] })), wrap(v1)]);
    w.failPut.name = 'join:chain';
    await run();
    expect(w.failPut.name).toBe('');
    expect(await state()).toBe('joinFinding');
    session.retry(); await session.settled();
    expect(await state()).toBe('joinFound');
  });

  // 3 wraps refused in a row, then the own-key round trip's decrypt (refused too: nothing is counted); a signer that does not answer is asked once.
  it.each([['SignerRejected', 4], ['SignerUnavailable', 1]] as const)('a signer that answers every decrypt with %s is asked %i times in a run, not once per wrap', async (name, times) => {
    const { w, state, run } = await joining((sam, wrap, _m, _v, v1) => [wrap(v1), ...Array.from({ length: 10 }, (_, i) => junkWrap(sam, NOW - i))]);
    w.asked.refuse = name;
    const before = w.asked.decrypts;
    await run();
    expect(w.asked.decrypts - before).toBe(times);
    expect(await state()).toBe('joinFinding');
  });

  // ---- Ruling 1 (10 November 2026): junk wraps cannot hold the join for good -----------------------------------------------------------------------------
  const MIN = 60_000;
  /** The invitation (v2) and v1, with a junk wrap newer than both. */
  const withJunk = (sam: string, wrap: (record: VerifiedEvent) => string, m: Key, mVault: Vault, v1: VerifiedEvent): string[] =>
    [junkWrap(sam, NOW + 5), wrap(version(m, { version: 2, guardians: [m.pubkey, sam], vaults: [mVault] })), wrap(v1)];
  const pubkeyOf = (wire: string): string => (JSON.parse(wire) as { pubkey: string }).pubkey;

  it('a wrap refused after a passing own-key round trip is junk at its third counted refusal 10 minutes after the first, and not before (Ruling 1)', async () => {
    const { w, state, run, session, id } = await joining(withJunk);
    await run(); // t = 0: one counted refusal
    expect(await state()).toBe('joinFinding');
    // Once a probe passed, the screen says the invitation is still being looked for, never that it waits for the signer.
    expect(firstRunWait(session)).toMatchObject({ reason: 'signer-refused', detail: 'unopened-message' });
    await w.clock.advance(5 * MIN); await again(session); // t = 300 s: two
    expect(await state()).toBe('joinFinding');
    expect(firstRunWait(session)?.detail).toBe('unopened-message');
    await w.clock.advance(5 * MIN + 1_000); await again(session); // t = 601 s: three, 10 minutes after the first
    expect(await state()).toBe('joinFound');
    expect(firstRunWait(session)?.detail).not.toBe('relays-unreachable');
    // Junk was settled, so "used Fathom before?" is asked before any vault: Join alone is refused; a definite no goes on (04 §3).
    const answer = { style: 'journal' as const, deviceLabel: 'Sam phone', platform: 'web' };
    expect(await session.withHost((host) => chooseJoin(w.db, host.keyStore, id, answer))).toEqual({ ok: false, reason: 'used-before-unanswered' });
    expect(await state()).toBe('joinFound');
    expect(await session.withHost((host) => chooseJoin(w.db, host.keyStore, id, { ...answer, usedBefore: false }))).toEqual({ ok: true });
    expect(await state()).toBe('joinStyled');
    // The junk wrap is never asked again.
    const before = w.asked.decrypts;
    await again(session);
    expect(w.asked.decrypts - before).toBe(0); // the reply's proof is an encrypt; the junk is not asked
  });

  it('a burst of refusals within seconds never makes a wrap junk: the join concludes only 10 minutes after the first counted refusal (Ruling 1)', async () => {
    const { w, state, run, session } = await joining(withJunk);
    await run();
    for (let i = 0; i < 4; i++) { await w.clock.advance(1_000); await again(session); }
    expect(await state()).toBe('joinFinding');
    await w.clock.advance(10 * MIN - 5_000); await again(session); // 9 min 59 s after the first
    expect(await state()).toBe('joinFinding');
    await w.clock.advance(1_000); await again(session);
    expect(await state()).toBe('joinFound');
  });

  it('a refused wrap the 3-a-run cap leaves unasked still withholds: 5 junk wraps are not settled by the time one would be (Ruling 1, V-app)', async () => {
    const { w, state, run, session } = await joining((sam, wrap, m, mVault, v1) =>
      [...Array.from({ length: 5 }, (_, i) => junkWrap(sam, NOW + 9 - i)), wrap(version(m, { version: 2, guardians: [m.pubkey, sam], vaults: [mVault] })), wrap(v1)]);
    await run(); await w.clock.advance(5 * MIN); await again(session); await w.clock.advance(5 * MIN + 1_000); await again(session);
    // With one junk wrap the join is found here (above); with five, those not asked this run still hold it.
    expect(await state()).toBe('joinFinding');
    expect(firstRunWait(session)?.detail).toBe('unopened-message');
  });

  it.each(['SignerUnavailable', 'TimeoutError', 'SignerRejected'] as const)('a probe that fails (%s) counts nothing: the run waits on the signer (Ruling 1)', async (name) => {
    const { w, state, run, session } = await joining(withJunk);
    w.asked.probe = name;
    await run();
    for (let i = 0; i < 3; i++) { await w.clock.advance(6 * MIN); await again(session); }
    expect(await state()).toBe('joinFinding');
    expect(firstRunWait(session)?.reason).not.toBe('signer-refused');
    expect(firstRunWait(session)?.detail).toBeUndefined();
    // The probe passes from now: the junk's count starts at one, so 10 more minutes and two more counted refusals are needed.
    w.asked.probe = '';
    await again(session);
    expect(firstRunWait(session)?.detail).toBe('unopened-message');
    await w.clock.advance(11 * MIN); await again(session);
    expect(await state()).toBe('joinFinding');
    await again(session);
    expect(await state()).toBe('joinFound');
  });

  it('someone who used Fathom before, who declines their old root lock in My Signet, is asked "used Fathom before?" and never given a second vault (Ruling 1, 04 §3)', async () => {
    const oldDevice = newDeviceKey(insecureSeededRng('old-device'));
    let lockWire = '';
    const { w, state, run, session, id } = await joining((sam, wrap, m, mVault, v1) => {
      lockWire = wireJson(buildRootLock({ device: oldDevice, recipient: sam, vaultId: '88'.repeat(16), root: 'ab'.repeat(32), rng: insecureSeededRng('old-lock'), clock: { nowSeconds: () => NOW - 9 } }));
      return [wrap(version(m, { version: 2, guardians: [m.pubkey, sam], vaults: [mVault] })), lockWire, wrap(v1)];
    });
    w.asked.deny.add(pubkeyOf(lockWire));
    await run(); await w.clock.advance(5 * MIN); await again(session); await w.clock.advance(5 * MIN + 1_000); await again(session);
    expect(await state()).toBe('joinFound');
    const answer = { style: 'journal' as const, deviceLabel: 'Sam phone', platform: 'web' };
    expect(await session.withHost((host) => chooseJoin(w.db, host.keyStore, id, answer))).toEqual({ ok: false, reason: 'used-before-unanswered' });
    expect(await session.withHost((host) => joinSummary(host.keyStore))).toMatchObject({ askUsedBefore: true });
    // Yes is final: the join ends as used-before, and no step makes a vault.
    expect(await answerUsedBefore(w.db, id, true)).toEqual({ route: 'restore' });
    await again(session);
    expect(await state()).toBe('usedBefore');
    expect(firstRunWait(session)?.detail).toBe('used-before');
    expect(await session.withHost(async (host) => host.fathom().snapshot())).toBeNull();
    expect(w.sent).toEqual([]);
  });

  it('2,200 junk wraps and the record on a relay end the join too-many-messages, never relays-unreachable, without asking the signer (Ruling 1)', async () => {
    const key = generateSecretKey();
    const flood = (sam: string): string[] => Array.from({ length: 2_200 }, (_, i) => wireJson(verifySignedEvent(finalizeEvent({ kind: 1059, created_at: NOW - i, tags: [['p', sam]], content: 'junk ' + i }, key))!));
    const { w, run, session, state } = await joining((sam, wrap, m, mVault, v1) => [...flood(sam), wrap(version(m, { version: 2, guardians: [m.pubkey, sam], vaults: [mVault] })), wrap(v1)]);
    // The identity read stops at its page ceiling on that relay (16 pages of 128: device-setup-relays.test.ts) and says so, apart from a relay failing.
    w.relay.ceiling = true;
    const before = w.asked.decrypts;
    await run();
    expect(await state()).toBe('joinFinding');
    expect(firstRunWait(session)?.detail).toBe('too-many-messages');
    expect(w.asked.decrypts - before).toBe(0);
  }, 60_000);

  it('past 4,096 remembered wraps (opened, junk or refused) the join ends too-many-messages (Ruling 1)', async () => {
    const { w, run, session, state } = await joining(withJunk);
    const filler = Array.from({ length: 4_096 }, (_, i) => i.toString(16).padStart(64, '0'));
    await session.withHost((host) => writeSealedJson(host.keyStore, 'join:opened', { ids: filler, locks: [] }));
    const before = w.asked.decrypts;
    await run();
    expect(await state()).toBe('joinFinding');
    expect(firstRunWait(session)?.detail).toBe('too-many-messages');
    expect(w.asked.decrypts - before).toBe(0);
  });

  it('Try again gives each junk wrap one more ask: refused again it is junk at once, opened it counts; a timer\'s check asks nothing (Ruling 1)', async () => {
    let invitation = '';
    const { w, run, session, state } = await joining((sam, wrap, m, mVault, v1) => {
      invitation = wrap(version(m, { version: 2, guardians: [m.pubkey, sam], vaults: [mVault] }));
      return [invitation, wrap(v1)];
    });
    // The person declines the invitation's wrap in My Signet: it becomes junk, and the join ends invite-not-found, which offers Try again.
    w.asked.deny.add(pubkeyOf(invitation));
    await run(); await w.clock.advance(5 * MIN); await again(session); await w.clock.advance(5 * MIN + 1_000); await again(session);
    expect(firstRunWait(session)?.detail).toBe('invite-not-found');
    // The screen's own check is not a press: the junk is not asked again.
    let before = w.asked.decrypts;
    await w.clock.advance(MIN); session.recheckPending('first-run'); await session.settled();
    expect(w.asked.decrypts - before).toBe(0);
    // Try again, still declined: one ask and the probe, and it is junk again at once. Meanwhile it is still junk for "used Fathom before?".
    before = w.asked.decrypts;
    await session.withHost((host) => askJunkAgain(host.keyStore));
    expect(await session.withHost((host) => joinSummary(host.keyStore))).toMatchObject({ askUsedBefore: true });
    await again(session);
    expect(w.asked.decrypts - before).toBe(2);
    expect(firstRunWait(session)?.detail).toBe('invite-not-found');
    before = w.asked.decrypts;
    await again(session);
    expect(w.asked.decrypts - before).toBe(0);
    // Try again with the decrypt approved: it opens, and the join finds the invitation.
    w.asked.deny.clear();
    await session.withHost((host) => askJunkAgain(host.keyStore)); await again(session);
    expect(await state()).toBe('joinFound');
    expect(await session.withHost((host) => joinSummary(host.keyStore))).toMatchObject({ askUsedBefore: false });
  });

  // ---- The independent read of the junk rule (V-join-junk, 10 November 2026) -------------------------------------------------------------------------------
  const idOf = (wire: string): string => (JSON.parse(wire) as { id: string }).id;
  const joinAnswer = { style: 'journal' as const, deviceLabel: 'Sam phone', platform: 'web' };
  /** Someone who used Fathom before: the invitation (v2), their old root lock (which they decline in My Signet), and v1. */
  const withOldLock = (wires: { lock: string; invitation: string }) => (sam: string, wrap: (record: VerifiedEvent) => string, m: Key, mVault: Vault, v1: VerifiedEvent): string[] => {
    const oldDevice = newDeviceKey(insecureSeededRng('old-device'));
    wires.lock = wireJson(buildRootLock({ device: oldDevice, recipient: sam, vaultId: '88'.repeat(16), root: 'ab'.repeat(32), rng: insecureSeededRng('old-lock'), clock: { nowSeconds: () => NOW - 9 } }));
    wires.invitation = wrap(version(m, { version: 2, guardians: [m.pubkey, sam], vaults: [mVault] }));
    return [wires.invitation, wires.lock, wrap(v1)];
  };

  it('a counted refusal that a later complete read no longer returns still leads to "used Fathom before?", never a second vault (F1)', async () => {
    const wires = { lock: '', invitation: '' };
    const { w, state, run, session, id } = await joining(withOldLock(wires));
    w.asked.deny.add(pubkeyOf(wires.lock));
    await run(); // the lock is refused once and counted: not junk
    expect(firstRunWait(session)?.detail).toBe('unopened-message');
    // Every relay stops returning the lock (pruned, or dropped) but answers to the end.
    w.wraps.splice(w.wraps.indexOf(wires.lock), 1);
    await again(session);
    expect(await state()).toBe('joinFound');
    expect(await session.withHost((host) => joinSummary(host.keyStore))).toMatchObject({ askUsedBefore: true });
    expect(await session.withHost((host) => chooseJoin(w.db, host.keyStore, id, joinAnswer))).toEqual({ ok: false, reason: 'used-before-unanswered' });
    expect(await state()).toBe('joinFound');
    expect(await answerUsedBefore(w.db, id, true)).toEqual({ route: 'restore' });
    await again(session);
    expect(await state()).toBe('usedBefore');
    expect(await session.withHost(async (host) => host.fathom().snapshot())).toBeNull();
    expect(w.sent).toEqual([]);
  });

  it.each([
    ['an unreadable value', (ks: KeyStore): Promise<void> => ks.put('join:refused', new TextEncoder().encode('{not json'))],
    ['a malformed entry', (ks: KeyStore): Promise<void> => writeSealedJson(ks, 'join:refused', { wraps: [{ id: 'ab'.repeat(32), n: 'x' }] })],
    ['no list of wraps', (ks: KeyStore): Promise<void> => writeSealedJson(ks, 'join:refused', { wrapz: [] })],
  ] as const)('%s in join:refused fails closed: "used Fathom before?" is asked before any vault (F2)', async (_what, corrupt) => {
    const { w, state, run, session, id } = await joining((sam, wrap, m, mVault, v1) => [wrap(version(m, { version: 2, guardians: [m.pubkey, sam], vaults: [mVault] })), wrap(v1)]);
    await run();
    expect(await state()).toBe('joinFound');
    await session.withHost((host) => corrupt(host.keyStore));
    expect(await session.withHost((host) => joinSummary(host.keyStore))).toMatchObject({ askUsedBefore: true });
    expect(await session.withHost((host) => chooseJoin(w.db, host.keyStore, id, joinAnswer))).toEqual({ ok: false, reason: 'used-before-unanswered' });
    expect(await state()).toBe('joinFound');
  });

  it('what an unreadable join:refused lost stays lost when the value is written again: the question is still asked (F2)', async () => {
    const wires = { lock: '', invitation: '' };
    const { w, state, run, session, id } = await joining(withOldLock(wires));
    w.asked.deny.add(pubkeyOf(wires.lock)); w.asked.deny.add(pubkeyOf(wires.invitation));
    await run(); // both refused and counted
    expect(firstRunWait(session)?.detail).toBe('unopened-message');
    w.wraps.splice(w.wraps.indexOf(wires.lock), 1);
    await session.withHost((host) => host.keyStore.put('join:refused', new TextEncoder().encode('{not json')));
    await again(session); // the invitation is refused again and counted: join:refused is written again, without the lock
    expect(firstRunWait(session)?.detail).toBe('unopened-message');
    w.asked.deny.clear();
    await again(session); // the invitation opens: nothing refused is left in the value
    expect(await state()).toBe('joinFound');
    expect(await session.withHost((host) => joinSummary(host.keyStore))).toMatchObject({ askUsedBefore: true });
    expect(await session.withHost((host) => chooseJoin(w.db, host.keyStore, id, joinAnswer))).toEqual({ ok: false, reason: 'used-before-unanswered' });
  });

  it('a wall clock stepped forward never makes a wrap junk sooner within a page load: the time there is on the monotonic clock (F4)', async () => {
    const { w, state, run, session } = await joining(withJunk);
    await run(); // one
    w.wall.skew += 3_600; await w.clock.advance(1_000); await again(session); // two: the wall clock says an hour passed; 1 s did
    await w.clock.advance(1_000); await again(session); // three
    expect(await state()).toBe('joinFinding');
    expect(firstRunWait(session)?.detail).toBe('unopened-message');
    await w.clock.advance(10 * MIN - 3_000); await again(session); // 9 min 59 s credited in all
    expect(await state()).toBe('joinFinding');
    await w.clock.advance(1_000); await again(session);
    expect(await state()).toBe('joinFound');
  });

  // Across page loads (session decision on Ruling 1 point 2): a load's first counted refusal is credited the wall-clock time since the last one, from 0 to 5 minutes.
  async function acrossLoads() {
    const joined = await joining(withJunk), { w, session } = joined, junkId = idOf(w.wraps[0]!);
    let loads = 1;
    /** A new page load `ms` later, whose run counts one more refusal. */
    const reload = async (ms: number): Promise<void> => { w.mono.boot = `load-${++loads}`; await w.clock.advance(ms); await again(session); };
    const span = async (): Promise<unknown> => {
      const raw = await session.withHost((host) => readSealedJson(host.keyStore, 'join:refused'));
      return ((raw?.['wraps'] ?? []) as { id: string; span: number }[]).find((r) => r.id === junkId)?.span;
    };
    return { ...joined, reload, span };
  }

  it('a wrap matures across page loads 4, 4 and 4 minutes apart: 8 minutes at the third counted refusal, junk at the fourth', async () => {
    const { state, run, reload, span } = await acrossLoads();
    await run();
    await reload(4 * MIN);
    await reload(4 * MIN);
    expect(await span()).toBe(8 * MIN);
    expect(await state()).toBe('joinFinding');
    await reload(4 * MIN);
    expect(await span()).toBe(12 * MIN);
    expect(await state()).toBe('joinFound');
  });

  it('a wrap matures across page loads 5 and 5 minutes apart: junk at the third counted refusal', async () => {
    const { state, run, reload, span } = await acrossLoads();
    await run();
    await reload(5 * MIN);
    expect(await state()).toBe('joinFinding');
    await reload(5 * MIN);
    expect(await span()).toBe(10 * MIN);
    expect(await state()).toBe('joinFound');
  });

  it('a burst of reloads credits nothing', async () => {
    const { state, run, reload, span } = await acrossLoads();
    await run();
    for (let i = 0; i < 4; i++) await reload(200); // four loads within the same wall-clock second, each counting a refusal
    expect(await span()).toBe(0);
    expect(await state()).toBe('joinFinding');
  });

  it('a wall clock stepped forward a day credits at most 5 minutes across a load', async () => {
    const { w, state, run, reload, span } = await acrossLoads();
    await run();
    w.wall.skew += 86_400;
    await reload(1_000);
    expect(await span()).toBe(5 * MIN);
    await reload(1_000);
    expect(await span()).toBe(5 * MIN + 1_000);
    expect(await state()).toBe('joinFinding');
  });

  it('a wall clock stepped back credits nothing across a load', async () => {
    const { w, state, run, reload, span } = await acrossLoads();
    await run();
    w.wall.skew -= 86_400;
    await reload(4 * MIN);
    expect(await span()).toBe(0);
    expect(await state()).toBe('joinFinding');
  });

  it('a wall clock stepped back never holds a wrap past its 10 minutes (F4)', async () => {
    const { w, state, run, session } = await joining(withJunk);
    await run();
    w.wall.skew -= 30 * 86_400; // a month back, after the first counted refusal
    await w.clock.advance(5 * MIN); await again(session);
    await w.clock.advance(5 * MIN + 1_000); await again(session);
    expect(await state()).toBe('joinFound');
  });

  it('Check again with 10 junk wraps: the hold never grows with them; 3 are asked a run, one still refused is junk at once, the invitation\'s opens and counts (F5)', async () => {
    let invitation = '', junk: string[] = [];
    const { w, run, session, state, id } = await joining((sam, wrap, m, mVault, v1) => {
      junk = Array.from({ length: 10 }, (_, i) => junkWrap(sam, NOW + 20 - i));
      invitation = wrap(version(m, { version: 2, guardians: [m.pubkey, sam], vaults: [mVault] }));
      return [...junk, invitation, wrap(v1)];
    });
    // All 11 were settled as junk earlier (the invitation's was declined three times over 10 minutes); it is the last to be asked again.
    const settled = [...junk, invitation].map((wire, i) => ({ id: idOf(wire), n: 3, first: NOW - 900, last: NOW - 60 + i, junk: true, again: false, span: 900_000, seq: i + 1, boot: 'earlier', at: 0, wall: NOW - 60 }));
    await session.withHost((host) => writeSealedJson(host.keyStore, 'join:refused', { wraps: settled }));
    await run();
    expect(firstRunWait(session)?.detail).toBe('invite-not-found');
    const refusedNow = async (): Promise<Map<string, { junk: boolean; again: boolean }>> => {
      const raw = await session.withHost((host) => readSealedJson(host.keyStore, 'join:refused'));
      return new Map(((raw?.['wraps'] ?? []) as { id: string; junk: boolean; again: boolean }[]).map((r) => [r.id, r]));
    };
    const press = async (): Promise<void> => { await session.withHost((host) => askJunkAgain(host.keyStore)); await again(session); };
    const timer = async (): Promise<void> => { await w.clock.advance(15_000); session.recheckPending('first-run'); await session.settled(); };
    let before = w.asked.decrypts;
    await press();
    // The re-asked junk does not hold the verdict: the invitation is still not found (and the screen checks again), never unopened-message.
    expect(firstRunWait(session)?.detail).toBe('invite-not-found');
    expect(w.asked.decrypts - before).toBe(4); // 3 junk wraps, then the round trip
    let now = await refusedNow();
    for (const wire of junk.slice(0, 3)) expect(now.get(idOf(wire))).toMatchObject({ junk: true, again: false });
    for (const wire of junk.slice(3)) expect(now.get(idOf(wire))).toMatchObject({ junk: true, again: true });
    // Pressing again meanwhile restarts nothing: the verdict still stands at once.
    before = w.asked.decrypts;
    await press();
    expect(firstRunWait(session)?.detail).toBe('invite-not-found');
    expect(w.asked.decrypts - before).toBe(4);
    before = w.asked.decrypts;
    await timer();
    expect(firstRunWait(session)?.detail).toBe('invite-not-found');
    expect(w.asked.decrypts - before).toBe(4);
    // The fourth run reaches the invitation's wrap: it opens (two decrypts) and counts as opened.
    await timer();
    expect(await state()).toBe('joinFound');
    now = await refusedNow();
    expect(now.has(idOf(invitation))).toBe(false);
    expect([...now.values()].every((r) => r.junk)).toBe(true);
    // Junk was settled, so the question is asked.
    expect(await session.withHost((host) => chooseJoin(w.db, host.keyStore, id, joinAnswer))).toEqual({ ok: false, reason: 'used-before-unanswered' });
  });

  it('while waiting for the version listing the vault, junk newer than it does not hold the join: refused wraps are tried after every other (Ruling 1)', async () => {
    const { w, m, sam, run, session, state, id } = await joining((s, wrap, mm, mVault, v1) => [wrap(version(mm, { version: 2, guardians: [mm.pubkey, s], vaults: [mVault] })), wrap(v1)]);
    await run();
    expect(await state()).toBe('joinFound');
    expect(await session.withHost((host) => chooseJoin(w.db, host.keyStore, id, { style: 'journal', deviceLabel: 'Sam phone', platform: 'web' }))).toEqual({ ok: true });
    await run();
    expect(await state()).toBe('joinWaiting');
    const mSigner = fakeSigner({ key: { pubkey: m.pubkey, secretKey: m.secret }, clock: w.clock });
    const reply = await openIdentityWrap({ wrap: verifySignedEvent(JSON.parse(w.sent[0]!))!, signer: mSigner });
    if (!reply.ok || reply.kind !== 'hello') throw new Error('no reply');
    const hello = readGuardianHello(wireJson(reply.inner), reply.from)!;
    const mVault = { pubkey: m.pubkey, vault_id: '11'.repeat(16), root_fp: '22'.repeat(32), root_n: 1, tiers: { private: '33'.repeat(16), family: '44'.repeat(16) } };
    const samVault = { pubkey: sam, vault_id: hello.vault.vaultId, root_fp: hello.vault.rootFp, root_n: 1, tiers: { private: hello.vault.tiers.private, family: hello.vault.tiers.family } };
    const v3 = version(m, { version: 3, guardians: [m.pubkey, sam], vaults: [mVault, samVault] });
    w.wraps.unshift(junkWrap(sam, NOW + 30), junkWrap(sam, NOW + 29), junkWrap(sam, NOW + 28), wrapTo(w, v3, newDeviceKey(w.rng), sam));
    await again(session);
    await again(session);
    expect(await state()).toBe('done');
  });

  it('while waiting, a read at its page ceiling without the version listing the vault ends too-many-messages, never a silent wait; within it the version still counts (F3)', async () => {
    const { w, m, sam, run, session, state, id } = await joining((s, wrap, mm, mVault, v1) => [wrap(version(mm, { version: 2, guardians: [mm.pubkey, s], vaults: [mVault] })), wrap(v1)]);
    await run();
    expect(await session.withHost((host) => chooseJoin(w.db, host.keyStore, id, joinAnswer))).toEqual({ ok: true });
    await run();
    expect(await state()).toBe('joinWaiting');
    expect(firstRunWait(session)?.detail).toBe('waiting-for-managing');
    // Record wraps are backdated up to 2 days, so more wraps than the read's ceiling newer than the version can hide it for good.
    w.relay.ceiling = true;
    await again(session);
    expect(await state()).toBe('joinWaiting');
    expect(firstRunWait(session)?.detail).toBe('too-many-messages');
    const mSigner = fakeSigner({ key: { pubkey: m.pubkey, secretKey: m.secret }, clock: w.clock });
    const reply = await openIdentityWrap({ wrap: verifySignedEvent(JSON.parse(w.sent[0]!))!, signer: mSigner });
    if (!reply.ok || reply.kind !== 'hello') throw new Error('no reply');
    const hello = readGuardianHello(wireJson(reply.inner), reply.from)!;
    const mVault = { pubkey: m.pubkey, vault_id: '11'.repeat(16), root_fp: '22'.repeat(32), root_n: 1, tiers: { private: '33'.repeat(16), family: '44'.repeat(16) } };
    const samVault = { pubkey: sam, vault_id: hello.vault.vaultId, root_fp: hello.vault.rootFp, root_n: 1, tiers: { private: hello.vault.tiers.private, family: hello.vault.tiers.family } };
    w.wraps.unshift(wrapTo(w, version(m, { version: 3, guardians: [m.pubkey, sam], vaults: [mVault, samVault] }), newDeviceKey(w.rng), sam));
    await again(session);
    await again(session);
    expect(await state()).toBe('done');
  });
});

describe('the vault rule while joining a family with children (spec 04 §3, 01 §6 step 3)', () => {
  interface Setup { m: Key; sam: string; kid: Key; mVault: Body['vaults'] extends (infer T)[] | undefined ? T : never; childVault: { pubkey: string; vault_id: string; root_fp: string; root_n: number; tiers: Record<string, string> }; childRoot: string }
  /**
   * The invitee signed in and joining. The first run (a relay not answering) opens the wraps `first` gives and stops there; then the wraps `later` gives are
   * added and the next run (every relay answering) opens them and judges them against the versions kept from the first: the cross-run path. Resolves once the
   * join stopped at `joinFound` or was refused.
   */
  async function join(first: (x: Setup, wrap: (record: VerifiedEvent) => string, lock: (vaultId: string, root: string) => string) => string[],
    later: (x: Setup, wrap: (record: VerifiedEvent) => string, lock: (vaultId: string, root: string) => string) => string[] = () => []) {
    const w = world(), m = keyOf(), sam = w.identity.pubkey, mDevice = newDeviceKey(w.rng), kid = keyOf();
    const mVault = { pubkey: m.pubkey, vault_id: '11'.repeat(16), root_fp: '22'.repeat(32), root_n: 1, tiers: { private: '33'.repeat(16), family: '44'.repeat(16) } };
    const childRoot = newRoot(w.rng), childVault = { pubkey: kid.pubkey, vault_id: '55'.repeat(16), root_fp: rootFingerprint(childRoot), root_n: 1, tiers: { own: '66'.repeat(16), keepers: '77'.repeat(16) } };
    const x: Setup = { m, sam, kid, mVault, childVault, childRoot };
    const wrap = (record: VerifiedEvent): string => wrapTo(w, record, mDevice, sam);
    const lock = (vaultId: string, root: string): string => wireJson(buildRootLock({ device: mDevice, recipient: sam, vaultId, root, rng: w.rng, clock: { nowSeconds: () => NOW } }));
    const v1 = version(m, { version: 1, guardians: [m.pubkey], vaults: [mVault] });
    w.wraps.push(...first(x, wrap, lock));
    const signed = await signIn(w.signInPorts, { onUri: () => undefined });
    if (!signed.ok) throw new Error(signed.reason);
    const profile = signed.profile;
    expect(await beginJoin({ db: w.db, keyStoreFor: (id) => w.signInPorts.keyStoreFor(id) as never }, profile.id, inviteOf(v1, m.pubkey))).toEqual({ ok: true });
    const opened = await w.runtime.openProfile((await w.db.profile(profile.id))!);
    if (!opened.ok) throw new Error(opened.reason);
    const session: ProfileSession = opened.session;
    await session.ready();
    const stopped = () => session.state().scheduler.waiting.find((y) => y.detail === 'relays-unreachable' || y.detail === 'used-before' || y.detail === 'invite-not-found');
    w.relay.complete = false;
    session.wantFirstRun({});
    await until(async () => stopped() !== undefined || readSetup((await w.db.profile(profile.id)) as ProfileRow)?.state === 'joinFound', 'the first run stopped');
    await session.settled();
    const firstDetail = stopped()?.detail;
    w.wraps.push(...later(x, wrap, lock));
    w.relay.complete = true;
    session.wantFirstRun({});
    await until(async () => readSetup((await w.db.profile(profile.id)) as ProfileRow)?.state === 'joinFound'
      || ['used-before', 'invite-not-found'].includes(stopped()?.detail ?? ''), 'the join found the record or was refused');
    await session.settled();
    return { firstDetail, state: readSetup((await w.db.profile(profile.id)) as ProfileRow)?.state, refused: stopped()?.detail };
  }
  /** Versions 1-3: the child (version 2) and then the invitee (version 3) added; each wrapped to the invitee. */
  const chain = (x: Setup, wrap: (record: VerifiedEvent) => string): string[] => {
    const v1 = version(x.m, { version: 1, guardians: [x.m.pubkey], vaults: [x.mVault] });
    const v2 = version(x.m, { version: 2, guardians: [x.m.pubkey], children: [x.kid.pubkey], vaults: [x.mVault, x.childVault] });
    const v3 = version(x.m, { version: 3, guardians: [x.m.pubkey, x.sam], children: [x.kid.pubkey], vaults: [x.mVault, x.childVault] });
    return [wrap(v3), wrap(v2), wrap(v1)];
  };

  it('a root lock for a vault the record names as a child\'s does not stop the join, judged in a later run against the versions kept from an earlier one', async () => {
    const r = await join(chain, (x, _, lock) => [lock(x.childVault.vault_id, x.childRoot)]);
    expect(r.firstDetail).toBe('relays-unreachable');
    expect(r.state).toBe('joinFound');
    expect(r.refused).toBeUndefined();
  });

  it('a root lock for a vault the record does not name as someone else\'s still stops it, across runs (the person used Fathom before)', async () => {
    const r = await join(chain, (_, __, lock) => [lock('88'.repeat(16), 'ab'.repeat(32))]);
    // The first run found the record and no lock: it stopped only because a relay did not answer, so the lock is judged in the second run.
    expect(r.firstDetail).toBe('relays-unreachable');
    expect(r.state).not.toBe('joinFound');
    expect(r.refused).toBe('used-before');
  });

  it('opens every wrap before judging: an older lock of a vault from before, behind more than one run\'s worth of wraps, still stops it (I1)', async () => {
    const strangerRng = insecureSeededRng('stranger'), stranger = keyOf(), strangerDevice = newDeviceKey(strangerRng), junkWorld = { rng: strangerRng } as ReturnType<typeof world>;
    // Read newest first: the record copies open in the first round, then 60 wraps of junk (versions signed by someone else), then the person's old lock.
    const r = await join(() => [], (x, wrap, lock) => [...chain(x, wrap),
      ...Array.from({ length: 60 }, (_, i) => wrapTo(junkWorld, version(stranger, { version: i + 2, guardians: [stranger.pubkey, x.sam] }), strangerDevice, x.sam)),
      lock('88'.repeat(16), 'ab'.repeat(32))]);
    expect(r.state).not.toBe('joinFound');
    expect(r.refused).toBe('used-before');
  });

  it('judges only versions on the chain from the pinned version 1: a later version by the managing guardian that does not chain from it vouches for nothing (M2)', async () => {
    const r = await join(chain, (x, wrap, lock) => {
      // Version 9, after a gap: it names the lock's vault as someone else's, but it is not on the chain the invite pins.
      const other = { pubkey: keyOf().pubkey, vault_id: '88'.repeat(16), root_fp: 'cd'.repeat(32), root_n: 1, tiers: { private: '99'.repeat(16), family: 'aa'.repeat(16) } };
      const v9 = version(x.m, { version: 9, guardians: [x.m.pubkey, x.sam, other.pubkey], children: [x.kid.pubkey], vaults: [x.mVault, x.childVault, other] });
      return [wrap(v9), lock('88'.repeat(16), 'ab'.repeat(32))];
    });
    expect(r.state).not.toBe('joinFound');
    expect(r.refused).toBe('used-before');
  });
});
