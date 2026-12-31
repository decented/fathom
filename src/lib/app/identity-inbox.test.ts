import { describe, expect, it, vi } from 'vitest';
// The flood tests stand in for the signature check (20,000 signatures would take a minute); every other test checks real ones.
const verify = vi.hoisted(() => ({ cheap: false }));
vi.mock('../core', async importOriginal => {
  const real = await importOriginal<typeof import('../core')>();
  return { ...real, verifySignedEvent: (value: unknown) => verify.cheap ? value as never : real.verifySignedEvent(value) };
});
import { finalizeEvent } from 'nostr-tools/pure';
import { fakeClock } from '../../../test/fake-signer/clock';
import { createNegentropyResponder } from '../../../test/e2e/fixtures/negentropy-responder';
import { itemKey, type Fathom } from '../core';
import type { FiniteFactReceiveSummary } from './finite-receive';
import { createIdentityInbox, RECEIVE_ONLY_HOOKS, INBOX_BACKOFF_SEC, INBOX_EARLIER_PER_DAY, INBOX_ROOT_GRACE_SEC, INBOX_GONE_KEPT, INBOX_JUNK_KEPT, INBOX_NEWEST_PER_PASS, INBOX_SETTLED_MAX, INBOX_SHELF_KEPT, INBOX_UNPARKED_PER_PASS, pruneSettled, INBOX_MAX_TRIES, INBOX_NEG_RETRY_SEC, INBOX_OPEN_PER_PASS, INBOX_PAGE, INBOX_PAGES, INBOX_SIGNER_PARK_SEC, INBOX_SIGNER_WAIT_MS, INBOX_WRAP_MAX_BYTES, readInboxProgress, type InboxLook, type InboxPress, type InboxProgress } from './identity-inbox';
import { type IdentityWrapHooks, WRAP_OVERLAP_SEC } from './wrap-router';
import { buildBatchTemplate } from '../core/batches/batch';
import { wireJson } from '../core/events/wire';
import { memoryKeyStore } from '../core/ports';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { listHelloDevice, readDevicesHello } from './device-hello';
import type { DeviceOffers } from './list-device';
import type { SessionHost } from './runtime-ports';

// Spec 05 §6 identity inbox, over a fake Core and pool view: what is read where, the order wraps are opened in, progress, back-off and parking, and the signer
// stopping a pass.
const PERSON = 'a'.repeat(64), R1 = 'wss://one.example', R2 = 'wss://two.example';
const NOW = 1_800_000_000, VAULT = '7'.repeat(32), ROOT = '8'.repeat(64), ROOT2 = '4'.repeat(64), SENDER = '9'.repeat(64), OTHER = '2'.repeat(64);
const eose = (received: number): FiniteFactReceiveSummary => ({ stop: { kind: 'eose', hints: { finish: true, more: false, auth: false } }, receivedEvents: received, receivedBytes: 0, deliveredEvents: received, relayComplete: 'unverified' });
const authDemand: FiniteFactReceiveSummary = { stop: { kind: 'unavailable', reason: 'auth-unavailable' }, receivedEvents: 0, receivedBytes: 0, deliveredEvents: 0, relayComplete: 'unverified' };
let seeds = 0;
function wrap(at: number, options: { tags?: string[][]; content?: string } = {}) {
  const seed = new Uint8Array(32); seed[0] = 1; seed[30] = (++seeds >> 8) & 255; seed[31] = seeds & 255;
  return JSON.stringify(finalizeEvent({ kind: 1059, created_at: at, tags: options.tags ?? [['p', PERSON]], content: options.content ?? `w${seeds}` }, seed));
}
/** An identity removal of `device` by `person` (the ledger's `identityCuts(device, person)` finds it only for that pair). */
const cutKey = (person: string, device: string): string => `${person}:${device}`;
const idOf = (wire: string): string => (JSON.parse(wire) as { id: string }).id;
const atOf = (wire: string): number => (JSON.parse(wire) as { created_at: number }).created_at;

interface Options {
  relays?: Record<string, string[] | 'auth'>;
  /** Relays that answer the windowless comparison (NIP-77); others refuse it. Omitted: the transport offers no comparison at all. */
  negentropy?: string[];
  /** Relays that demand AUTH for the comparison only (their reads answer). */
  negAuth?: string[];
  /** A relay's own cap on a page, below the requested limit. */
  cap?: number;
  signer?: (wire: string) => 'ok' | 'refuse' | 'hang';
  adult?: boolean;
  /** A root lock's judgement: installed, `not-current`, or `sender-not-a-root-holder` (from `SENDER`, a device key no one has bound). */
  outcome?: (wire: string) => 'done' | 'retry' | 'sender' | 'unlisted';
  /** No other device of this person is bound (by default one is, so a device delivery of a missing root could be on its way). */
  alone?: boolean;
  /** Root hellos to a managing guardian who also holds the vault's roots: `root-not-held` until another wrap (its root lock) is accepted, which moves key access. */
  hello?: (wire: string) => boolean;
  /** Whether the record lists the device a root hello came from (by default it does). */
  helloListed?: () => boolean;
  /** Spec 05 §6 "only when missing": this device's key (given, the gate applies; omitted, every wrap is opened, as before), who manages the family (default this
   * person), whether the directory lists this device, whether the record names a root of this person's (`VAULT`, `ROOT`) and whether this device holds it, the
   * wraps whose root lock installs that root, and the wraps this device staged itself (its outbox rows). */
  device?: string;
  managing?: string;
  handover?: string;
  listed?: boolean;
  vault?: boolean;
  rootHeld?: boolean;
  installs?: (wire: string) => boolean;
  own?: string[];
  /** While this answers true, every fetch by id ends without an answer (offline, a timeout). */
  idsDown?: () => boolean;
  /** This device marked signer-only (its own accepted `device` fact carries `signer_only: true`, 06 §4). */
  signerOnly?: boolean;
  /** The session's signer: whether one is connected (the lane refuses without asking anyone when none is), and when one was last paired (seconds). */
  connected?: () => boolean;
  pairedAt?: () => number | null;
  /** When the person last pressed to ask the signer ("Open My Signet", seconds). */
  pressedAt?: () => number | null;
  /** The wraps this session still holds that wait on the signer (a press's pass opens them with no relay read). */
  kept?: Map<string, string>;
  /** The person's press to have what waits opened. */
  waitingFor?: () => InboxPress | null;
  /** While this gives a promise, every relay read waits for it first (a slow relay, or one Fathom hides during). */
  readGate?: () => Promise<void> | null;
  /** Wraps that carry a setup hello (06 §5 (d)): its signed inner event and sender, handed to the `setup` hook. */
  soon?: boolean;
  setupHello?: (wire: string) => { inner: string; from: string } | null;
  setup?: NonNullable<IdentityWrapHooks['setup']>;
  /** The devices the person said no to. */
  declined?: NonNullable<IdentityWrapHooks['declined']>;
  /** Other members' devices the record lists, and the identity removals the ledger holds (`ledger.identityCuts(device, person)`, keyed by `cutKey`): both may change between passes. */
  listedFor?: Record<string, string[]>;
  cuts?: Set<string>;
  /** The members whose new device this one follows because of a waiting hello (`followedKeys`); it may change between passes. */
  followed?: Set<string>;
  /** Whose facts this device can't open (`ledger.unopened`); it may change between passes. */
  shut?: Set<string>;
  /** The epochs of the vault under which something lies here that has no key (`ledger.unopenedEpochs`), and roots that an earlier version of the record names; both may change between passes. */
  keyless?: Set<string>;
  earlier?: string[];
  /** The root that a wrap brings, installed when it is opened. */
  brings?: (wire: string) => string | undefined;
}
function harness(options: Options = {}) {
  const clock = fakeClock(NOW * 1000);
  const relays = options.relays ?? { [R1]: [], [R2]: [] };
  const reads: { endpoint: string; filter: Record<string, unknown> }[] = [], compared: string[] = [], opened: string[] = [], received: unknown[] = [];
  let readWaiting = false;
  let look: InboxLook | null = null;
  let saved: InboxProgress | null = null, record = 'e'.repeat(64), access = 's:0';
  const devices = new Map<string, { device: string; person: string; bindingFactId: string; cut: string | null; cuts: never[] }>(), conflicts = new Set<string>();
  const tokens = new Map<object, string>(), indexes = new WeakMap<string[], Map<string, string>>();
  // The roots this device holds, the record's root, and the newest root named (by the record or a `vault.config` successor note): a root lock installs that one.
  const held = new Set<string>(options.rootHeld ? [ROOT] : []), items = new Map<string, unknown>(), facts = new Map<string, unknown>(), status = new Map<string, unknown>();
  let recordRoot = ROOT, recordN = 1, latest = ROOT;
  const rootHeld = (): boolean => held.has(latest);
  if (!options.alone) devices.set(OTHER, { device: OTHER, person: PERSON, bindingFactId: 'f'.repeat(64), cut: null, cuts: [] });
  if (options.signerOnly && options.device) {
    facts.set('f0', { id: 'f0', content: { type: 'device', item: 'i0', op: 'create' }, vaultOwner: PERSON, author: options.device });
    facts.set('f1', { id: 'f1', content: { type: 'device', item: 'i0', op: 'edit', set: { signer_only: true } }, vaultOwner: PERSON, author: options.device });
    status.set('f1', { kind: 'accepted' });
    devices.set(options.device, { device: options.device, person: PERSON, bindingFactId: 'f0', cut: null, cuts: [] });
  }
  const core = {
    person: PERSON, writable: true, get keyAccessRevision() { return access; }, followedKeys: () => [...options.followed ?? []].map(member => ({ member, device: '4'.repeat(64) })),
    snapshot: () => ({ records: (options.earlier ?? []).map(rootFp => ({ vaults: [{ pubkey: PERSON, vaultId: VAULT, rootFp }] })), ledger: { unopened: () => new Set(options.shut ?? []), unopenedEpochs: () => new Set(options.keyless ?? []), record: { eventId: record, storage: { mode: 2 }, guardians: options.adult === false ? [] : [{ pubkey: PERSON }], children: [],
      managing: options.managing ?? PERSON, handoverTo: options.handover ?? null, devices: { ...options.listedFor, [PERSON]: options.listed === false || !options.device ? [] : [options.device] },
      vaults: options.vault ? [{ pubkey: PERSON, vaultId: VAULT, rootFp: recordRoot, rootN: recordN, tiers: options.keyless ? { private: 'a'.repeat(32) } : {} }] : [] }, devices, conflicts, facts, status,
      identityCuts: (device: string, person: string) => options.cuts?.has(cutKey(person, device)) ? ['1:x'] : [] },
      model: { items } }),
    outbox: () => ({ read: async () => ({ configuration: { mode: 2, revision: 'c', relays: Object.keys(relays).map(id => ({ id, url: id, aliases: [id] })), media: [], invalid: [] },
      rows: (options.own ?? []).map(ref => ({ row: { id: `event:${ref}`, type: 'event', ref, relays: {}, createdAt: NOW }, source: { kind: 'blocked', reason: 'unknown-wrap-provenance' } })) }) }),
    receive: vi.fn(async (events: unknown[]) => { received.push(...events); return {}; }),
    openIdentityWrap: vi.fn(async (wire: string) => {
      opened.push(idOf(wire));
      const answer = options.signer?.(wire) ?? 'ok';
      if (answer === 'hang') return new Promise(() => {});
      if (answer === 'refuse') return { kind: 'signer-unavailable' };
      const token = Object.freeze({}); tokens.set(token, wire);
      return { kind: 'opened', token, what: 'root-lock' };
    }),
    acceptIdentityWrap: vi.fn(async (token: object) => {
      const wire = tokens.get(token)!;
      const setup = options.setupHello?.(wire);
      if (setup) return { kind: 'setup', ...setup };
      if (options.hello?.(wire)) return { kind: 'root-hello', hello: { vaultId: VAULT, rootFp: ROOT, n: 2, from: 'd'.repeat(64) },
        verdict: options.helloListed?.() === false ? { ok: false, reason: 'sender-not-listed' } : rootHeld() ? { ok: true, vaultId: VAULT, rootFp: ROOT, n: 2 } : { ok: false, reason: 'root-not-held' } };
      const outcome = options.outcome?.(wire) ?? 'done';
      if (outcome === 'sender') return { kind: 'root', lock: { vaultId: VAULT, rootFp: ROOT, from: SENDER }, result: { ok: false, reason: 'sender-not-a-root-holder' } };
      if (outcome === 'unlisted') return { kind: 'root', lock: { vaultId: VAULT, rootFp: ROOT, from: SENDER }, result: { ok: false, reason: 'sender-not-listed' } };
      if (outcome === 'retry') return { kind: 'root', lock: { vaultId: VAULT, rootFp: ROOT, from: 'd'.repeat(64) }, result: { ok: false, reason: 'not-current' } };
      const root = options.brings?.(wire); if (root) { held.add(root); access += '+'; }
      if ((options.hello || options.installs?.(wire)) && !rootHeld()) { held.add(latest); access += '+'; }
      return { kind: 'root', lock: { vaultId: VAULT, rootFp: ROOT, from: 'd'.repeat(64) }, result: { ok: true, vaultId: VAULT, rootFp: ROOT } };
    }),
    holdsRoot: vi.fn(async (vaultId: string, rootFp: string) => vaultId === VAULT && held.has(rootFp)),
  } as unknown as Fathom;
  const stored = (endpoint: string): string[] => { const content = relays[endpoint]; return content === 'auth' || !content ? [] : content; };
  const transport = {
    send: vi.fn(), pause: vi.fn(), close: vi.fn(async () => {}), subscribeConnection: () => () => {},
    receiveIdentity: vi.fn((query: { endpoint: string; filter: Record<string, unknown> }, callbacks: { batch(sequence: number, wires: readonly string[]): Promise<string> }) => {
      reads.push(query);
      const result = (async () => {
        const gate = options.readGate?.();
        if (gate) { readWaiting = true; await gate; readWaiting = false; }
        if (relays[query.endpoint] === 'auth') return authDemand;
        if ((query.filter as { ids?: unknown }).ids && options.idsDown?.()) return { ...authDemand, stop: { kind: 'unavailable', reason: 'connection' } } as unknown as FiniteFactReceiveSummary;
        const { since, until, limit, ids } = query.filter as { since?: number; until?: number; limit: number; ids?: string[] };
        // Newest first, ties by id, as relays answer (NIP-01).
        const held = stored(query.endpoint);
        let index = indexes.get(held);
        if (ids && (!index || index.size !== held.length)) { index = new Map(held.map(value => [idOf(value), value])); indexes.set(held, index); }
        const wires = (ids ? ids.flatMap(id => index!.get(id) ?? []) : held).filter(value => (since === undefined || atOf(value) >= since) && (until === undefined || atOf(value) <= until))
          .sort((a, b) => atOf(b) - atOf(a) || (idOf(a) < idOf(b) ? -1 : 1)).slice(0, Math.min(limit, options.cap ?? limit));
        if (wires.length) await callbacks.batch(1, wires);
        return eose(wires.length);
      })();
      return { result, settled: result.then(() => {}), cancel() {} };
    }),
    ...(options.negentropy ? { identityNegentropy: vi.fn((scope: { endpoint: string; filter: Record<string, unknown> }, initial: Uint8Array, callbacks: { exchange(frame: Uint8Array): Promise<{ kind: string; frame?: Uint8Array }> }) => {
      compared.push(scope.endpoint);
      expect(scope.filter).toEqual({ kinds: [1059], '#p': [PERSON] });
      const result = (async () => {
        const empty = { sentFrames: 0, receivedFrames: 0, binaryBytes: 0 };
        if (relays[scope.endpoint] === 'auth' || options.negAuth?.includes(scope.endpoint)) return { stop: { kind: 'unavailable', reason: 'auth-unavailable' }, ...empty };
        if (!options.negentropy!.includes(scope.endpoint)) return { stop: { kind: 'refused', reason: 'other' }, ...empty };
        const responder = createNegentropyResponder(stored(scope.endpoint).map(value => ({ createdAt: atOf(value), id: idOf(value) })));
        let frame = initial;
        for (let turn = 0; turn < 64; turn++) {
          const reply = await callbacks.exchange(responder.respond(frame));
          if (reply.kind === 'finished') return { stop: { kind: 'finished', agreement: 'peer-reported' }, ...empty };
          if (reply.kind !== 'continue') return { stop: { kind: 'error', code: 'local-exchange' }, ...empty };
          frame = reply.frame!;
        }
        return { stop: { kind: 'bounded', reason: 'turn-limit' }, ...empty };
      })();
      return { result, settled: result.then(() => {}), cancel() {} };
    }) } : {}),
  };
  const release = vi.fn();
  const panel: ({ opened: number; total: number } | null)[] = [];
  const run = async (during?: (inbox: ReturnType<typeof createIdentityInbox>) => Promise<void>, quick = false) => {
    const inbox = createIdentityInbox({ current: () => core, clock, timers: clock, acquireNetwork: async () => ({ release }), load: async () => transport as never,
      progress: { read: async () => saved, write: async value => { saved = structuredClone(value); } }, report: state => panel.push(state), looked: value => { look = value; }, ...(quick ? { quick } : {}), ...(options.soon ? { soon: true } : {}), hooks: { rootHello: async () => 'done', ...(options.setup ? { setup: options.setup } : {}), ...(options.declined ? { declined: options.declined } : {}) },
      ...(options.device ? { device: options.device } : {}), ...(options.connected ? { signer: { connected: options.connected, pairedAt: options.pairedAt ?? (() => null), ...(options.pressedAt ? { pressedAt: options.pressedAt } : {}), ...(options.waitingFor ? { waitingFor: options.waitingFor } : {}) } } : {}),
      ...(options.kept ? { kept: options.kept } : {}), onError: error => { throw error; } });
    inbox.start();
    if (during) await during(inbox);
    const result = await inbox.operation.result; await inbox.operation.settled;
    return result;
  };
  const tryOf = (wire: string) => saved?.tries.find(([id]) => id === idOf(wire));
  const settledIds = () => new Set(saved?.settled.map(([, id]) => id));
  return { look: () => look, relays: relays as Record<string, string[]>, now: () => clock.nowSeconds(), readWaiting: () => readWaiting, core, transport, reads, compared, opened, received, panel, release, run, clock, progress: () => saved, tryOf, settledIds,
    setProgress(value: unknown) { saved = value as InboxProgress; }, changeRecord(to = 'f') { record = to.repeat(64); }, devices, conflicts, facts,
    setAccess(value: string) { access = value; }, installRoot() { held.add(latest); access += '+'; }, dropRoot() { held.clear(); }, after: (seconds: number) => clock.advance(seconds * 1000),
    /** A re-root to `rootFp` (count 2), named by the record, or only by the accepted `vault.config` successor note (04 §6 step 4: before the record does). */
    reroot(rootFp: string, by: 'record' | 'config') {
      latest = rootFp;
      if (by === 'record') { recordRoot = rootFp; recordN = 2; record = 'f'.repeat(64); }
      else {
        const fields = { vault: VAULT, tiers: {}, roots: { [ROOT]: { current: false, n: 1 }, [rootFp]: { current: true, n: 2 } } }, id = 'c'.repeat(64);
        items.set(itemKey(PERSON, VAULT, 'vault.config'), { result: { state: { fields, tombstoned: false, factIds: [id] } } });
        facts.set(id, { id, l: '1', content: { type: 'vault.config', item: VAULT, op: 'create', set: fields }, vaultOwner: PERSON, author: OTHER });
      }
    } };
}

describe('identity inbox (spec 05 §6)', () => {
  it('reads every relay on the identity read, keeps the wraps, and opens them oldest first, reporting progress and saving it', async () => {
    const a = wrap(NOW - 300), b = wrap(NOW - 900), c = wrap(NOW - 600);
    const h = harness({ relays: { [R1]: [a, b], [R2]: [c, a] } });
    expect(await h.run()).toEqual({ kind: 'finished', opened: 3, remaining: 0, stopped: null });
    // Each relay is paged until a page brings nothing new (a short page proves nothing): the second page, back from the oldest seen, repeats only that one.
    const page = { kinds: [1059], '#p': [PERSON], limit: INBOX_PAGE, since: 0 };
    expect(h.reads.map(read => [read.endpoint, read.filter])).toEqual([[R1, page], [R1, { ...page, until: NOW - 900 }], [R2, page], [R2, { ...page, until: NOW - 600 }]]);
    expect(h.received).toHaveLength(3);
    expect(h.opened).toEqual([b, c, a].map(idOf));
    expect(h.panel).toEqual([{ opened: 0, total: 3 }, { opened: 1, total: 3 }, { opened: 2, total: 3 }, { opened: 3, total: 3 }, null]);
    expect(h.progress()!.relays).toEqual({ [R1]: { since: NOW - 300 }, [R2]: { since: NOW - 300 } });
    expect(h.settledIds()).toEqual(new Set([a, b, c].map(idOf)));
    expect(h.release).toHaveBeenCalledOnce();
    // A second pass reads from the saved point (less the wrap overlap) and opens nothing again.
    h.opened.length = 0; h.reads.length = 0;
    expect(await h.run()).toEqual({ kind: 'finished', opened: 0, remaining: 0, stopped: null });
    expect(h.reads.map(read => read.filter['since'])).toEqual(Array(4).fill(NOW - 300 - WRAP_OVERLAP_SEC));
    expect(h.opened).toEqual([]);
  });

  it('a signer refusal ends the pass and counts against that wrap, which backs off and moves behind the others', async () => {
    const a = wrap(NOW - 900), b = wrap(NOW - 600), c = wrap(NOW - 300);
    let refuse = true;
    const h = harness({ relays: { [R1]: [a, b, c] }, signer: wire => wire === a && refuse ? 'refuse' : 'ok' });
    expect(await h.run()).toEqual({ kind: 'finished', opened: 1, remaining: 3, stopped: 'signer' });
    expect(h.opened).toEqual([idOf(a)]);
    expect(h.tryOf(a)).toEqual([idOf(a), NOW - 900, 1, NOW + INBOX_BACKOFF_SEC[0], 't', '', NOW]);
    // The next pass, inside the back-off: the others are opened; the refused one waits.
    h.opened.length = 0;
    expect(await h.run()).toEqual({ kind: 'finished', opened: 2, remaining: 1, stopped: null });
    expect(h.opened).toEqual([b, c].map(idOf));
    // After the back-off it is tried again (and opens).
    refuse = false; h.opened.length = 0; await h.after(INBOX_BACKOFF_SEC[0]);
    expect(await h.run()).toEqual({ kind: 'finished', opened: 1, remaining: 0, stopped: null });
    expect(h.opened).toEqual([idOf(a)]);
    expect(h.progress()!.tries).toEqual([]);
  });

  it('with no signer connected nothing is counted: the lane refused without asking anyone, so no try is used and nothing parks (R5-02)', async () => {
    const a = wrap(NOW - 900), b = wrap(NOW - 600);
    let connected = false;
    const h = harness({ relays: { [R1]: [a, b] }, signer: () => connected ? 'ok' : 'refuse', connected: () => connected });
    for (let i = 0; i < INBOX_MAX_TRIES + 2; i++) {
      expect(await h.run()).toMatchObject({ kind: 'finished', opened: 0, stopped: 'signer' });
      await h.after(86_400);
    }
    expect(h.tryOf(a)?.[2] ?? 0).toBe(0);
    expect(h.progress()!.tries.every(([, , n, , , parked]) => n === 0 && parked === '')).toBe(true);
    // The signer connects: both open at once, nothing waits out a back-off or a park.
    connected = true; h.opened.length = 0;
    expect(await h.run()).toEqual({ kind: 'finished', opened: 2, remaining: 0, stopped: null });
    expect(h.opened).toEqual([a, b].map(idOf));
  });

  it('a signer that goes away during an opening counts nothing for that wrap (R5-02)', async () => {
    const a = wrap(NOW - 900);
    let connected = true;
    const h = harness({ relays: { [R1]: [a] }, signer: () => { connected = false; return 'refuse'; }, connected: () => connected });
    expect(await h.run()).toMatchObject({ kind: 'finished', opened: 0, stopped: 'signer' });
    expect(h.tryOf(a)?.[2] ?? 0).toBe(0);
  });

  it('pairing the signer again releases the wraps a signer refusal parked before it, for one more try each (R5-02)', async () => {
    const stuck = wrap(NOW - 900);
    let paired: number | null = null, refuse = true;
    const h = harness({ relays: { [R1]: [stuck] }, signer: () => refuse ? 'refuse' : 'ok', connected: () => true, pairedAt: () => paired });
    for (let n = 1; n <= INBOX_MAX_TRIES; n++) { await h.run(); const state = h.tryOf(stuck)!; if (n < INBOX_MAX_TRIES) await h.after(state[3] - h.clock.nowSeconds()); }
    expect(h.tryOf(stuck)![5]).not.toBe('');
    h.opened.length = 0; await h.after(60);
    await h.run(); expect(h.opened).toEqual([]);
    // Paired again: tried at the next pass, well inside the 7 days.
    paired = h.clock.nowSeconds(); refuse = false; await h.after(1);
    expect(await h.run()).toEqual({ kind: 'finished', opened: 1, remaining: 0, stopped: null });
    expect(h.opened).toEqual([idOf(stuck)]);
  });

  it('a signer that does not answer in time ends the pass, counted against the wrap', async () => {
    const a = wrap(NOW - 900), b = wrap(NOW - 600);
    const h = harness({ relays: { [R1]: [a, b] }, signer: wire => wire === a ? 'hang' : 'ok' });
    const result = await h.run(async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); await h.clock.advance(INBOX_SIGNER_WAIT_MS); });
    expect(result).toEqual({ kind: 'finished', opened: 1, remaining: 2, stopped: 'signer' });
    expect(h.opened).toEqual([idOf(a)]);
    expect(h.progress()!.settled).toEqual([]);
    expect(h.tryOf(a)?.[2]).toBe(1);
    expect(h.panel.at(-1)).toBeNull();
  });

  it('junk can slow the inbox, never block it: a wrap that keeps failing backs off (5 min, 15 min, 1 h, 6 h, then 24 h), parks after 8 tries, and is tried once more 7 days after it was parked', async () => {
    const stuck = wrap(NOW - 900), fine = wrap(NOW - 600);
    const h = harness({ relays: { [R1]: [stuck, fine] }, signer: wire => wire === stuck ? 'hang' : 'ok' });
    const hang = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); await h.clock.advance(INBOX_SIGNER_WAIT_MS); };
    const waits: number[] = [];
    for (let n = 1; n <= INBOX_MAX_TRIES; n++) {
      const before = h.clock.nowSeconds();
      await h.run(hang);
      const state = h.tryOf(stuck)!;
      expect(state[2]).toBe(n);
      if (n < INBOX_MAX_TRIES) { waits.push(state[3] - before); await h.after(state[3] - h.clock.nowSeconds()); }
      else expect(state[5]).not.toBe('');
    }
    expect(waits).toEqual([300, 900, 3_600, 21_600, 86_400, 86_400, 86_400]);
    // Each try ended its pass (the signer did not answer), so the newer wrap waited; parked, the stuck one no longer holds it up, and no pass asks the signer
    // about it again before its 7 days are up.
    expect(h.settledIds()).toEqual(new Set());
    h.opened.length = 0; await h.after(2 * 86_400);
    expect(await h.run()).toEqual({ kind: 'finished', opened: 1, remaining: 0, stopped: null });
    expect(h.opened).toEqual([idOf(fine)]);
    h.opened.length = 0;
    expect(await h.run()).toEqual({ kind: 'finished', opened: 0, remaining: 0, stopped: null });
    expect(h.opened).toEqual([]);
    // A new accepted record does not make the signer answer: not tried. Past 7 days from when it was parked: tried once more, then parked again.
    h.changeRecord();
    await h.run();
    expect(h.opened).toEqual([]);
    await h.after(6 * 86_400);
    await h.run(hang);
    expect(h.opened).toEqual([idOf(stuck)]);
    h.opened.length = 0; await h.after(86_400);
    await h.run();
    expect(h.opened).toEqual([]);
  });

  it('a wrap parked after the signer timed out is not tried again for a record change, and is tried once its 7 days are up', async () => {
    const stuck = wrap(NOW - 900);
    const h = harness({ relays: { [R1]: [stuck] }, signer: () => 'hang' });
    const hang = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); await h.clock.advance(INBOX_SIGNER_WAIT_MS); };
    let parkedAt = 0;
    for (let n = 1; n <= INBOX_MAX_TRIES; n++) {
      parkedAt = h.clock.nowSeconds();
      await h.run(hang);
      if (n < INBOX_MAX_TRIES) await h.after(h.tryOf(stuck)![3] - h.clock.nowSeconds());
    }
    // Parked on time alone, with the second it was parked kept beside its try.
    expect(h.tryOf(stuck)!.slice(2, 6)).toEqual([INBOX_MAX_TRIES, 0, 't', String(parkedAt)]);
    h.opened.length = 0;
    // Record changes, a session open and a root install, many times over, give the signer no more openings.
    for (let i = 0; i < 3; i++) { h.changeRecord(); h.setAccess(`t:${i}`); h.installRoot(); await h.run(); await h.after(86_400); }
    expect(h.opened).toEqual([]);
    // Just short of 7 days from when it was parked: still not tried, even with a record change.
    await h.after(parkedAt + INBOX_SIGNER_PARK_SEC - 1 - h.clock.nowSeconds());
    h.changeRecord(); await h.run();
    expect(h.opened).toEqual([]);
    // 7 days: tried once, and parked again (afresh) when the signer still does not answer.
    await h.after(1);
    const again = h.clock.nowSeconds();
    await h.run(hang);
    expect(h.opened).toEqual([idOf(stuck)]);
    expect(h.tryOf(stuck)!.slice(2, 6)).toEqual([INBOX_MAX_TRIES + 1, 0, 't', String(again)]);
    h.opened.length = 0; h.changeRecord(); await h.run();
    expect(h.opened).toEqual([]);
  });

  /** Runs passes a day apart until the wraps have had their 8 tries and are parked. */
  const park = async (h: ReturnType<typeof harness>) => { for (let n = 1; n <= INBOX_MAX_TRIES; n++) { await h.run(); await h.after(INBOX_BACKOFF_SEC[4]); } };

  it('a root lock from a device key no one has bound, once parked, is never tried again across restarts, root installs, other bindings or record changes; only its sender being bound does', async () => {
    const lock = wrap(NOW - 900);
    const h = harness({ relays: { [R1]: [lock] }, outcome: () => 'sender' });
    await park(h);
    expect(h.tryOf(lock)!.slice(2, 6)).toEqual([INBOX_MAX_TRIES, 0, `s:${SENDER}:${VAULT}`, expect.not.stringMatching(/^$/)]);
    h.opened.length = 0;
    // A new session (key access moves), a root installed, another device bound, a new accepted record: none is what it waits on.
    h.setAccess('t:0'); await h.run();
    h.installRoot(); await h.run();
    h.devices.set('d'.repeat(64), { device: 'd'.repeat(64), person: 'b'.repeat(64), bindingFactId: 'c'.repeat(64), cut: null, cuts: [] }); await h.run();
    h.changeRecord(); await h.run();
    expect(h.opened).toEqual([]);
    // Its sender bound: one more try, then parked again.
    h.devices.set(SENDER, { device: SENDER, person: 'b'.repeat(64), bindingFactId: 'c'.repeat(64), cut: null, cuts: [] });
    await h.run();
    expect(h.opened).toEqual([idOf(lock)]);
    h.opened.length = 0; await h.run();
    expect(h.opened).toEqual([]);
  });

  it('on a phone that isn\'t bound yet, as while a restore finishes, a root lock from a device it doesn\'t know is tried again once the record names another root for that vault', async () => {
    const lock = wrap(NOW - 900), h = harness({ relays: { [R1]: [lock] }, outcome: () => 'sender', device: '6'.repeat(64), vault: true, listed: false });
    await h.run(); expect(h.opened).toEqual([idOf(lock)]); h.opened.length = 0;
    await h.run(); expect(h.opened).toEqual([]); // backing off
    h.reroot('1'.repeat(64), 'record'); await h.run(); expect(h.opened).toEqual([idOf(lock)]);
    await park(h); h.opened.length = 0; h.changeRecord('a'); await h.run(); expect(h.opened).toEqual([]);
    h.reroot('2'.repeat(64), 'record'); await h.run(); expect(h.opened).toEqual([idOf(lock)]); // one that was parked too
  });

  it('a root lock from a removed device is tried again once a version that counts shows that it made a root of that vault itself, and not for another\'s or for a copy', async () => {
    const lock = wrap(NOW - 900);
    const h = harness({ relays: { [R1]: [lock] }, vault: true, rootHeld: true, outcome: () => 'sender' });
    h.devices.set(SENDER, { device: SENDER, person: PERSON, bindingFactId: 'c'.repeat(64), cut: '1:x', cuts: [] });
    await park(h); h.opened.length = 0; await h.run(); expect(h.opened).toEqual([]);
    const note = (id: string, author: string, more: object = {}) => h.facts.set(id, { id, l: '2', content: { type: 'vault.config', item: VAULT, op: 'edit', set: { roots: { [ROOT2]: { current: true, n: 2, ...more } } } }, vaultOwner: PERSON, author });
    note('n1', OTHER); note('n2', SENDER, { by: [OTHER] }); await h.run(); expect(h.opened).toEqual([]);
    note('n3', SENDER); await h.run(); expect(h.opened).toEqual([idOf(lock)]);
    h.opened.length = 0; await h.run(); expect(h.opened).toEqual([]);
  });

  it('a root lock from a device the record doesn\'t list is kept, parked too, and taken in once a record version lists it; nothing else makes it try again', async () => {
    const lock = wrap(NOW - 900); let listed = false;
    const h = harness({ relays: { [R1]: [lock] }, outcome: () => (listed ? 'done' : 'unlisted') });
    await park(h);
    expect(h.tryOf(lock)![2]).toBe(INBOX_MAX_TRIES);
    h.opened.length = 0;
    h.setAccess('t:0'); await h.run(); h.installRoot(); await h.run();
    expect(h.opened).toEqual([]);
    // Another change of the record first: tried once, and still kept.
    h.changeRecord(); await h.run(); expect(h.opened).toEqual([idOf(lock)]); expect(h.tryOf(lock)).toBeDefined();
    h.opened.length = 0; listed = true; h.changeRecord('e'); await h.run();
    expect(h.opened).toEqual([idOf(lock)]); expect(h.tryOf(lock)).toBeUndefined();
  });

  it('a root hello from a device the record doesn\'t list is opened eight times, then once for each change of the record, and settled once a version lists the device', async () => {
    const hello = wrap(NOW - 900); let listed = false;
    const h = harness({ relays: { [R1]: [hello] }, hello: () => true, helloListed: () => listed, rootHeld: true });
    await park(h); await h.run(); expect(h.opened.length).toBe(INBOX_MAX_TRIES); expect(h.tryOf(hello)![4]).toBe('c');
    h.opened.length = 0; h.setAccess('t:0'); await h.run(); expect(h.opened).toEqual([]);
    for (const to of ['a', 'c', 'b']) { h.changeRecord(to); await h.run(); await h.run(); } expect(h.opened.length).toBe(3);
    listed = true; h.changeRecord('9'); await h.run(); await h.run(); expect(h.opened.length).toBe(4); expect(h.tryOf(hello)).toBeUndefined();
  });

  it('a root hello from a device the person said no to is laid aside: no change and no restart opens it again, until a record version lists the device, and then once', async () => {
    const hello = wrap(NOW - 900), from = 'd'.repeat(64), dad = 'b'.repeat(64), listedFor: Record<string, string[]> = { [dad]: [] }; let no = false;
    const h = harness({ relays: { [R1]: [hello] }, hello: () => true, helloListed: () => listedFor[dad]!.includes(from), rootHeld: true, listedFor, declined: (device) => no && device === from });
    await h.run(); expect(h.opened.length).toBe(1); expect(h.tryOf(hello)![4]).toBe('c');
    no = true; h.changeRecord('a'); await h.run(); expect(h.opened.length).toBe(2); expect([h.tryOf(hello)![4], h.tryOf(hello)![5] !== '']).toEqual([`l:${from}`, true]);
    // Opened again after a restart, with the no no longer known: it still lies where it was, and is read from the saved progress.
    no = false; h.setProgress(readInboxProgress(structuredClone(h.progress())));
    for (const to of ['c', 'e', '9']) { h.setAccess(`t:${to}`); h.changeRecord(to); await h.run(); await h.after(86_400); } listedFor[dad] = ['e'.repeat(64)]; h.changeRecord('8'); await h.run();
    expect(h.opened.length).toBe(2); expect(h.settledIds().has(idOf(hello))).toBe(false);
    listedFor[dad] = [from]; h.changeRecord('7'); await h.run(); await h.run(); expect(h.opened.length).toBe(3); expect(h.tryOf(hello)).toBeUndefined(); expect(h.settledIds()).toEqual(new Set([idOf(hello)]));
  });

  it('such a hello has the usual tries once the device is listed: My Signet not answering then doesn\'t lay it aside again', async () => {
    const hello = wrap(NOW - 900), from = 'd'.repeat(64), dad = 'b'.repeat(64), listedFor: Record<string, string[]> = { [dad]: [] }; let refuses = false;
    const h = harness({ relays: { [R1]: [hello] }, hello: () => true, helloListed: () => listedFor[dad]!.includes(from), rootHeld: true, listedFor, declined: (device) => device === from, signer: () => (refuses ? 'refuse' : 'ok') });
    await h.run(); expect(h.tryOf(hello)![4]).toBe(`l:${from}`);
    refuses = true; listedFor[dad] = [from]; h.changeRecord('a'); await h.run(); expect([h.tryOf(hello)![4], h.tryOf(hello)![5]]).toEqual(['t', '']);
    refuses = false; await h.after(INBOX_BACKOFF_SEC[1]); await h.run(); expect(h.settledIds()).toEqual(new Set([idOf(hello)]));
  });

  it('a root hello parked waiting for its root\'s lock is tried again when that root is installed, not on a restart or a record change', async () => {
    const hello = wrap(NOW - 900);
    const h = harness({ relays: { [R1]: [hello] }, hello: () => true });
    await park(h);
    expect(h.tryOf(hello)![4]).toBe(`r:${VAULT}:${ROOT}`);
    h.opened.length = 0;
    h.setAccess('t:0'); await h.run();
    h.changeRecord(); await h.run();
    expect(h.opened).toEqual([]);
    h.installRoot();
    expect(await h.run()).toEqual({ kind: 'finished', opened: 1, remaining: 0, stopped: null });
    expect(h.opened).toEqual([idOf(hello)]);
    expect(h.settledIds()).toEqual(new Set([idOf(hello)]));
  });

  it('opens at most a few parked wraps a pass when what they wait on changes', async () => {
    const wires = Array.from({ length: 6 }, (_, n) => wrap(NOW - 900 + n));
    const h = harness({ relays: { [R1]: wires }, outcome: () => 'retry' });
    await park(h);
    h.opened.length = 0;
    h.installRoot();
    await h.run();
    expect(h.opened).toEqual(wires.slice(0, INBOX_UNPARKED_PER_PASS).map(idOf));
    h.opened.length = 0; await h.run();
    expect(h.opened).toEqual(wires.slice(INBOX_UNPARKED_PER_PASS).map(idOf));
    h.opened.length = 0; await h.run();
    expect(h.opened).toEqual([]);
  });

  it('past the tries kept, the first seen go, and a parked one leaves a tombstone instead of coming back as new', async () => {
    const stuck = wrap(NOW - 900), fresh = wrap(NOW - 600);
    const relays: Record<string, string[]> = { [R1]: [stuck] };
    const h = harness({ relays, outcome: () => 'sender' });
    await park(h);
    const saved = h.progress()!, entry = h.tryOf(stuck)!;
    const hex = (n: number): string => n.toString(16).padStart(16, '0').repeat(4);
    // 4,095 more parked wraps, all first seen after it: with one more, the stuck one is the first seen of 4,097.
    const others = Array.from({ length: 4_095 }, (_, n): typeof entry => [hex(n + 1), NOW, INBOX_MAX_TRIES, 0, entry[4], entry[5], entry[6] + 1]);
    h.setProgress({ ...saved, tries: [entry, ...others] });
    relays[R1]!.push(fresh);
    h.opened.length = 0;
    await h.run();
    expect(h.opened).toEqual([idOf(fresh)]);
    expect(h.progress()!.tries).toHaveLength(4_096);
    expect(h.tryOf(stuck)).toBeUndefined();
    expect(h.progress()!.gone).toContain(idOf(stuck).slice(0, 16));
    // What it waited on changes, and the relay still serves it: tombstoned, it is not opened again.
    h.devices.set(SENDER, { device: SENDER, person: 'b'.repeat(64), bindingFactId: 'c'.repeat(64), cut: null, cuts: [] });
    h.opened.length = 0; await h.after(INBOX_BACKOFF_SEC[0]);
    await h.run();
    expect(h.opened).not.toContain(idOf(stuck));
  });

  it('a root hello opened before its root lock is judged once more at the end of the same pass, from its token, once the lock is installed', async () => {
    const hello = wrap(NOW - 900), lock = wrap(NOW - 600), other = wrap(NOW - 300);
    const h = harness({ relays: { [R1]: [hello, lock, other] }, hello: wire => wire === hello });
    expect(await h.run()).toEqual({ kind: 'finished', opened: 3, remaining: 0, stopped: null });
    expect(h.opened).toEqual([hello, lock, other].map(idOf));
    // The signer opened each once; the hello was judged twice.
    expect(h.core.openIdentityWrap).toHaveBeenCalledTimes(3);
    expect(h.core.acceptIdentityWrap).toHaveBeenCalledTimes(4);
    expect(h.settledIds()).toEqual(new Set([hello, lock, other].map(idOf)));
    expect(h.progress()!.tries).toEqual([]);
  });

  it('a root hello waiting for its lock is not judged again in a pass that installed no root', async () => {
    const hello = wrap(NOW - 900), other = wrap(NOW - 600);
    const h = harness({ relays: { [R1]: [hello, other] }, hello: wire => wire === hello, outcome: wire => wire === other ? 'retry' : 'done' });
    expect(await h.run()).toEqual({ kind: 'finished', opened: 2, remaining: 2, stopped: null });
    expect(h.core.acceptIdentityWrap).toHaveBeenCalledTimes(2);
    expect(h.tryOf(hello)).toEqual([idOf(hello), NOW - 900, 1, NOW + INBOX_BACKOFF_SEC[0], `r:${VAULT}:${ROOT}`, '', NOW, expect.any(String)]);
  });

  it('a wrap backing off is tried at the next pass also once its sender, which nothing here binds, is removed here', async () => {
    const lock = wrap(NOW - 900), cuts = new Set<string>(), member = 'b'.repeat(64);
    const h = harness({ relays: { [R1]: [lock] }, outcome: () => 'sender', listedFor: { [member]: [SENDER] }, cuts });
    expect(await h.run()).toMatchObject({ opened: 1, remaining: 1 }); expect(await h.run()).toMatchObject({ opened: 0, remaining: 1 });
    cuts.add(cutKey(member, SENDER)); expect(await h.run()).toMatchObject({ opened: 1, remaining: 1 });
  });

  it('a wrap backing off is tried at the next pass once what it waits on changes (the sender\'s binding became readable), not only after its back-off', async () => {
    const lock = wrap(NOW - 900), other = wrap(NOW - 600);
    let bound = false;
    const h = harness({ relays: { [R1]: [lock, other] }, outcome: wire => wire === lock && !bound ? 'sender' : 'done' });
    expect(await h.run()).toEqual({ kind: 'finished', opened: 2, remaining: 1, stopped: null });
    expect(h.tryOf(lock)).toEqual([idOf(lock), NOW - 900, 1, NOW + INBOX_BACKOFF_SEC[0], `s:${SENDER}:${VAULT}`, '', NOW, expect.any(String)]);
    // Nothing changed: inside its back-off it waits, as before.
    h.opened.length = 0;
    expect(await h.run()).toEqual({ kind: 'finished', opened: 0, remaining: 1, stopped: null });
    expect(h.opened).toEqual([]);
    // The sender's binding is readable now (the family's epochs arrived): the next pass, well inside the back-off, opens it again and it settles.
    h.devices.set(SENDER, { device: SENDER, person: 'a'.repeat(64), bindingFactId: 'b'.repeat(64), cut: null, cuts: [] });
    bound = true;
    await h.after(30);
    expect(await h.run()).toEqual({ kind: 'finished', opened: 1, remaining: 0, stopped: null });
    expect(h.opened).toEqual([idOf(lock)]);
    expect(h.settledIds().has(idOf(lock))).toBe(true);
  });

  /** Dad recovers on a new device (02 §2): it binds itself and sends the self-binding `devices` hello to this person, the managing guardian, whose record lists `old` devices
   * for Dad. Each identity removal that reaches this device is a ledger change only (no new record version). The `setup` hook is the runtime's (`identityHooks.setup`),
   * over the real `listHelloDevice`. */
  function selfBindingScenario(old: string[], others: Record<string, string[]> = {}) {
    const dadKey = generateSecretKey(), dad = getPublicKey(dadKey), deviceKey = generateSecretKey(), device = getPublicKey(deviceKey);
    const fact = finalizeEvent({ kind: 4460, created_at: NOW - 900, tags: [['v', 'cd'.repeat(16)]], content: 'sealed' }, deviceKey);
    const batch = finalizeEvent(buildBatchTemplate({ device, n: 1, prev: null, range: [1, 1], factIds: [fact.id], saltHex: 'ee'.repeat(16), createdAt: NOW - 900 }), dadKey);
    const inner = wireJson(finalizeEvent({ kind: 4467, created_at: NOW - 900, tags: [['p', PERSON]], content: JSON.stringify({ kind: 'devices', member: dad, add: [device], device_fact: fact, batch }) }, deviceKey));
    const cuts = new Set<string>(), listedFor = { ...others, [dad]: old }, offers: DeviceOffers = new Map();
    const record = { eventId: 'e'.repeat(64), version: 3, managing: PERSON, handoverTo: null, guardians: [{ pubkey: PERSON, name: 'Mum' }, { pubkey: dad, name: 'Dad' }], children: [],
      vaults: [{ pubkey: dad, vaultId: 'ab'.repeat(16) }], devices: listedFor };
    const session = { writable: true, snapshot: () => ({ records: [record], ledger: { devices: new Map(), conflicts: new Set(), identityCuts: (d: string, person: string) => cuts.has(cutKey(person, d)) ? ['1:x'] : [] } }) };
    const host = { profile: { person: PERSON }, fathom: () => session as unknown as Fathom, keyStore: memoryKeyStore() } as unknown as SessionHost;
    const helloWire = wrap(NOW - 900);
    const h = harness({ relays: { [R1]: [helloWire] }, listedFor, cuts, setupHello: wire => wire === helloWire ? { inner, from: device } : null,
      // As the runtime's hook (runtime.ts `identityHooks.setup`): done settles; otherwise a counted retry waiting on what the judgement names, else the record.
      setup: async (value, from, signal) => {
        const outcome = await listHelloDevice(host, error => { throw error; }, signal, readDevicesHello(value, from)!, offers, () => {});
        return outcome.status === 'done' ? 'done' : outcome.on ? { on: outcome.on } : { on: { on: 'record' } };
      } });
    return { h, dad, device, cuts, offers, helloWire, cut: (device: string, person = dad) => cuts.add(cutKey(person, device)) };
  }

  it('a self-binding devices hello waiting for an old device\'s identity removal is judged at the next pass once that removal arrives, not after its back-off', async () => {
    // The record lists Dad's old device, whose identity removal has not reached this device yet, so the hello waits (`selfBindingStatus` unknown). The removal then
    // arrives by catch-up: only the ledger moves. The next pass must judge the hello again and offer the device (the list-device question).
    const old = '5'.repeat(64), { h, dad, device, offers, helloWire, cut } = selfBindingScenario([old]);
    expect(await h.run()).toEqual({ kind: 'finished', opened: 1, remaining: 1, stopped: null });
    expect(offers.size).toBe(0);
    // Nothing changed: inside its back-off it waits.
    h.opened.length = 0; await h.after(30);
    expect(await h.run()).toEqual({ kind: 'finished', opened: 0, remaining: 1, stopped: null });
    // The old device's identity removal arrives (a ledger change; the record is unchanged): the next pass, well inside the back-off, judges the hello again
    // and the device is offered.
    cut(old); await h.after(30);
    expect(await h.run()).toMatchObject({ kind: 'finished', opened: 1 });
    expect(h.opened).toEqual([idOf(helloWire)]);
    expect(offers.get(device)).toMatchObject({ person: dad, name: 'Dad', device, declined: false });
  });

  it('only the waiting member\'s own removals of the devices listed for them wake the hello: another member\'s removal, or one filed under another person, leaves it in its back-off', async () => {
    const old = '5'.repeat(64), eveOld = '6'.repeat(64), eve = '7'.repeat(64);
    const { h, offers, helloWire, cut } = selfBindingScenario([old], { [eve]: [eveOld] });
    expect(await h.run()).toEqual({ kind: 'finished', opened: 1, remaining: 1, stopped: null });
    // An unrelated member removes their own listed device, and Dad's listed device is named by a removal filed under that other member: neither is Dad's.
    cut(eveOld, eve); cut(old, eve); h.opened.length = 0; await h.after(30);
    expect(await h.run()).toEqual({ kind: 'finished', opened: 0, remaining: 1, stopped: null });
    expect(h.opened).toEqual([]);
    expect(offers.size).toBe(0);
    // Dad's own removal of his listed device does wake it.
    cut(old); await h.after(30);
    expect(await h.run()).toMatchObject({ kind: 'finished', opened: 1 });
    expect(h.opened).toEqual([idOf(helloWire)]);
    expect(offers.size).toBe(1);
  });

  it('with several old devices listed, the hello stays waiting until every removal is here, and each removal that arrives is judged at the next pass', async () => {
    const olds = ['5', '6', '4'].map(c => c.repeat(64)), { h, device, offers, helloWire, cut } = selfBindingScenario(olds);
    expect(await h.run()).toEqual({ kind: 'finished', opened: 1, remaining: 1, stopped: null });
    for (const [n, old] of olds.entries()) {
      // Nothing new: it waits inside its back-off.
      h.opened.length = 0; await h.after(30);
      expect(await h.run()).toEqual({ kind: 'finished', opened: 0, remaining: 1, stopped: null });
      cut(old); await h.after(30);
      const last = n === olds.length - 1;
      // Each removal changes the `m:` state, so it is judged again; it still waits (no offer) until the last one is here.
      expect(await h.run()).toMatchObject({ kind: 'finished', opened: 1, remaining: 1 });
      expect(h.opened).toEqual([idOf(helloWire)]);
      expect(offers.has(device)).toBe(last);
    }
  });

  it('hellos waiting for removals are read once more after the app was opened again, parked ones too, and then rest: two of one member don\'t wake each other (02 §2)', async () => {
    const dad = '9'.repeat(64), old = '5'.repeat(64), pair = [wrap(NOW - 900), wrap(NOW - 800)], followed = new Set<string>(), shut = new Set<string>();
    const h = harness({ relays: { [R1]: pair }, listedFor: { [dad]: [old] }, cuts: new Set(), followed, shut, setupHello: wire => pair.includes(wire) ? { inner: 'hello', from: 'd'.repeat(64) } : null,
      // As the Runtime's hook: the hello waits, and its key is followed from then on.
      setup: async () => { followed.add(dad); return { on: { on: 'removals', member: dad } }; } });
    const again = async (): Promise<number> => { h.opened.length = 0; await h.after(30); await h.run(); return h.opened.length; };
    await h.run(); expect(h.opened).toHaveLength(2);
    expect([await again(), await again()]).toEqual([0, 0]);
    // Opened again: nothing is followed until the hellos are read.
    followed.clear();
    expect([await again(), await again(), await again()]).toEqual([2, 0, 0]);
    for (let n = 0; n < 10; n++) { await h.after(86_400); await h.run(); }
    expect(pair.map(wire => h.tryOf(wire)?.[5])).toEqual([expect.stringMatching(/./), expect.stringMatching(/./)]);
    expect([await again(), await again()]).toEqual([0, 0]);
    followed.clear();
    expect([await again(), await again()]).toEqual([2, 0]);
    // A fact of the member's that doesn't open holds the fetching back: the hellos are read again when it comes, and when it opens.
    shut.add(old); expect([await again(), await again()]).toEqual([2, 0]);
    shut.clear(); expect([await again(), await again()]).toEqual([2, 0]);
  });

  it('a change of what wraps backing off wait on (the vault\'s config naming a successor) releases them, at most the per-pass cap of them', async () => {
    const wires = Array.from({ length: INBOX_UNPARKED_PER_PASS + 2 }, (_, n) => wrap(NOW - 1000 + n));
    let waiting = true;
    const h = harness({ vault: true, relays: { [R1]: wires }, outcome: () => (waiting ? 'retry' : 'done') });
    await h.run();
    expect(wires.every((value) => h.tryOf(value)?.[4] === `r:${VAULT}:${ROOT}` && h.tryOf(value)?.[7] !== undefined)).toBe(true);
    waiting = false;
    h.reroot(ROOT2, 'config');
    h.opened.length = 0;
    expect(await h.run()).toMatchObject({ kind: 'finished', opened: INBOX_UNPARKED_PER_PASS });
  });

  it('a wrap that cannot be acted on yet is a counted retry that moves behind the others; at most a bounded number are opened a pass', async () => {
    const wires = Array.from({ length: INBOX_OPEN_PER_PASS + 4 }, (_, n) => wrap(NOW - 1000 + n));
    const h = harness({ relays: { [R1]: wires }, outcome: wire => wire === wires[0] ? 'retry' : 'done' });
    expect(await h.run()).toEqual({ kind: 'finished', opened: INBOX_OPEN_PER_PASS, remaining: 5, stopped: null });
    // All first seen together: the 4 newest by created_at take the reserved openings, the rest go oldest first; all are opened oldest first.
    const first = [...wires.slice(0, INBOX_OPEN_PER_PASS - INBOX_NEWEST_PER_PASS), ...wires.slice(INBOX_OPEN_PER_PASS)];
    expect(h.opened).toEqual(first.map(idOf));
    expect(h.tryOf(wires[0]!)).toEqual([idOf(wires[0]!), NOW - 1000, 1, NOW + INBOX_BACKOFF_SEC[0], `r:${VAULT}:${ROOT}`, '', NOW, expect.any(String)]);
    h.opened.length = 0;
    expect(await h.run()).toEqual({ kind: 'finished', opened: 4, remaining: 1, stopped: null });
    expect(h.opened).toEqual(wires.slice(INBOX_OPEN_PER_PASS - INBOX_NEWEST_PER_PASS, INBOX_OPEN_PER_PASS).map(idOf));
  });

  it('reserves openings for the wraps first seen most recently, so a heap of older wraps cannot starve a new one', async () => {
    const old = Array.from({ length: 40 }, (_, n) => wrap(NOW - 10_000 + n));
    const relays: Record<string, string[]> = { [R1]: [...old] };
    const h = harness({ relays, outcome: () => 'retry' });
    await h.run();
    expect(h.opened).toHaveLength(INBOX_OPEN_PER_PASS);
    // A minute on (the 16 tried still backing off, 24 old ones never opened), a new wrap arrives: it is opened at once, ahead of the older ones.
    const fresh = wrap(NOW - 100);
    relays[R1]!.push(fresh);
    h.opened.length = 0; await h.after(60);
    await h.run();
    expect(h.opened).toHaveLength(INBOX_OPEN_PER_PASS);
    expect(h.opened).toContain(idOf(fresh));
  });

  it('sets aside a wrap bigger than any identity wrap Fathom sends without asking the signer, and signed junk, apart from the settled wraps, ignoring an unsigned copy of a real wrap', async () => {
    const big = wrap(NOW - 900, { content: 'x'.repeat(INBOX_WRAP_MAX_BYTES) });
    const junk = wrap(NOW - 800, { tags: [['p', PERSON], ['p', 'b'.repeat(64)]] });
    const real = wrap(NOW - 700), forged = JSON.stringify({ ...JSON.parse(real) as object, content: 'swapped' });
    const h = harness({ relays: { [R1]: [big, junk, forged], [R2]: [real] } });
    expect(await h.run()).toEqual({ kind: 'finished', opened: 1, remaining: 0, stopped: null });
    expect(h.opened).toEqual([idOf(real)]);
    expect(h.settledIds()).toEqual(new Set([idOf(real)]));
    expect(h.progress()!.junk).toEqual([[atOf(junk), idOf(junk)], [atOf(big), idOf(big)]]);
    expect(h.received.map(event => (event as { id: string }).id)).toEqual([big, real].map(idOf));
    // Set aside, neither is read into the pipeline or shown to the signer again.
    h.received.length = 0; h.opened.length = 0;
    await h.run();
    expect(h.received).toEqual([]);
    expect(h.opened).toEqual([]);
  });

  it('pages back until a page brings nothing new, when a relay caps a page below the limit and junk fills pages, and resumes where it stopped', async () => {
    const cap = 32;
    const junk = Array.from({ length: cap * INBOX_PAGES }, (_, n) => wrap(NOW - 100 - n, { tags: [['p', PERSON], ['p', 'b'.repeat(64)]] }));
    const old = wrap(NOW - 10_000);
    const h = harness({ relays: { [R1]: [...junk, old] }, cap });
    // Four short pages of junk: not the end (a short page proves nothing), so the sweep stops at its resume point.
    expect(await h.run()).toEqual({ kind: 'finished', opened: 0, remaining: 0, stopped: null });
    expect(h.reads).toHaveLength(INBOX_PAGES);
    // Pages are left, though nothing that could be opened is: the messages haven't been read yet.
    expect([h.look()!.reading, h.look()!.read]).toEqual([[R1], false]);
    const state = h.progress()!.relays[R1]!;
    // `until` is inclusive, so each page after the first repeats one wrap: 31 new a page.
    expect(state).toEqual({ since: 0, until: NOW - 100 - (cap - 1) * INBOX_PAGES, top: NOW - 100 });
    // The next pass continues from there and reaches the real wrap below the junk.
    h.reads.length = 0;
    expect(await h.run()).toEqual({ kind: 'finished', opened: 1, remaining: 0, stopped: null });
    expect(h.reads[0]!.filter['until']).toBe(state.until);
    expect(h.opened).toEqual([idOf(old)]);
    expect(h.progress()!.relays[R1]).toEqual({ since: NOW - 100 });
  });

  it('does not read a relay that demands AUTH, and still opens what the others hold', async () => {
    const a = wrap(NOW - 300);
    const h = harness({ relays: { [R1]: 'auth', [R2]: [a] } });
    expect(await h.run()).toEqual({ kind: 'finished', opened: 1, remaining: 0, stopped: null });
    expect(h.progress()!.relays).toEqual({ [R1]: { since: 0 }, [R2]: { since: NOW - 300 } });
  });

  it('compares windowlessly where a relay offers NIP-77, so a wrap published long after its back-dated created_at is still found; elsewhere it pages', async () => {
    const first = wrap(NOW - 300);
    const relays: Record<string, string[]> = { [R1]: [first], [R2]: [] };
    const h = harness({ relays, negentropy: [R1] });
    expect(await h.run()).toEqual({ kind: 'finished', opened: 1, remaining: 0, stopped: null });
    // R1 compared, then fetched what was missing by id; R2 refused the comparison and was paged, and is paged (not compared) for a day.
    expect(h.compared).toEqual([R1, R2]);
    expect(h.reads.map(read => [read.endpoint, read.filter])).toEqual([[R1, { kinds: [1059], '#p': [PERSON], ids: [idOf(first)], limit: 1 }], [R2, { kinds: [1059], '#p': [PERSON], limit: INBOX_PAGE, since: 0 }]]);
    expect(h.progress()!.relays).toEqual({ [R1]: { since: 0 }, [R2]: { since: 0, paged: NOW } });
    // A wrap built (and back-dated) 40 days ago and only now published: far below any paged window, found by the comparison.
    const late = wrap(NOW - 40 * 86_400);
    relays[R1]!.push(late);
    h.reads.length = 0; h.compared.length = 0; h.opened.length = 0;
    expect(await h.run()).toEqual({ kind: 'finished', opened: 1, remaining: 0, stopped: null });
    expect(h.opened).toEqual([idOf(late)]);
    expect(h.compared).toEqual([R1]);
    expect(h.reads.map(read => read.filter['ids'] ?? null)).toEqual([[idOf(late)], null]);
    // In agreement: nothing fetched, nothing opened; the day over, R2 is compared again.
    h.reads.length = 0; h.opened.length = 0; h.compared.length = 0; await h.after(INBOX_NEG_RETRY_SEC);
    expect(await h.run()).toEqual({ kind: 'finished', opened: 0, remaining: 0, stopped: null });
    expect(h.compared).toEqual([R1, R2]);
    expect(h.reads.map(read => read.endpoint)).toEqual([R2]);
  });

  it('pages a relay that demands AUTH for the comparison only, and compares it again after a day', async () => {
    const a = wrap(NOW - 300);
    const h = harness({ relays: { [R1]: [a] }, negentropy: [R1], negAuth: [R1] });
    expect(await h.run()).toEqual({ kind: 'finished', opened: 1, remaining: 0, stopped: null });
    expect(h.compared).toEqual([R1]);
    const page = { kinds: [1059], '#p': [PERSON], limit: INBOX_PAGE, since: 0 };
    expect(h.reads.map(read => read.filter)).toEqual([page, { ...page, until: NOW - 300 }]);
    expect(h.progress()!.relays[R1]).toEqual({ since: NOW - 300, paged: NOW });
    // Within the day it is paged without asking again; after it, compared again.
    h.compared.length = 0; h.reads.length = 0;
    await h.run();
    expect(h.compared).toEqual([]);
    expect(h.reads.map(read => read.endpoint)).toEqual([R1, R1]);
    h.compared.length = 0; await h.after(INBOX_NEG_RETRY_SEC);
    await h.run();
    expect(h.compared).toEqual([R1]);
  });

  it('reads the saved progress of earlier formats', () => {
    const id = 'c'.repeat(64);
    expect(readInboxProgress({ v: 1, since: { [R1]: 5 }, done: [[id, 4]], tries: [['d'.repeat(64), 2]] }))
      .toEqual({ v: 4, relays: { [R1]: { since: 5 } }, settled: [[4, id]], tries: [['d'.repeat(64), 0, 2, 0, 'c', '', 0]], junk: [], gone: [] });
    // Format 3's tries wait on the accepted record; one it parked is given its one more try.
    expect(readInboxProgress({ v: 3, relays: { [R1]: { since: 5 } }, settled: [[4, id]], tries: [['d'.repeat(64), 1, 8, 0, 'x.y.z'], ['e'.repeat(64), 1, 2, 9, '']] }))
      .toEqual({ v: 4, relays: { [R1]: { since: 5 } }, settled: [[4, id]], tries: [['d'.repeat(64), 1, 8, 0, 'c', 'unknown', 0], ['e'.repeat(64), 1, 2, 9, 'c', '', 0]], junk: [], gone: [] });
    expect(readInboxProgress({ v: 4, relays: {}, settled: [], tries: [['d'.repeat(64), 1, 8, 0, 'q', '', 0]] })).toEqual({ v: 4, relays: {}, settled: [], tries: [], junk: [], gone: [] });
    expect(readInboxProgress({ v: 5 })).toEqual({ v: 4, relays: {}, settled: [], tries: [], junk: [], gone: [] });
  });

  it('a flood of 20,000 junk wraps on a relay with NIP-77 leaves the comparison on and the saved progress bounded, and a real wrap is still opened', async () => {
    const hex = (n: number): string => n.toString(16).padStart(16, '0').repeat(4);
    const flood = Array.from({ length: 20_000 }, (_, n) => JSON.stringify({ id: hex(n + 1), pubkey: 'b'.repeat(64), created_at: NOW - 1_000 - n, kind: 1059,
      tags: [['p', PERSON], ['p', 'b'.repeat(64)]], content: 'junk', sig: 'c'.repeat(128) }));
    const real = wrap(NOW - 300);
    const relays: Record<string, string[]> = { [R1]: [...flood, real] };
    const h = harness({ relays, negentropy: [R1] });
    verify.cheap = true;
    try {
      expect(await h.run()).toEqual({ kind: 'finished', opened: 1, remaining: 0, stopped: null });
      expect(h.opened).toEqual([idOf(real)]);
      // The first comparison found more than the client takes (16,384 differences): what it found was fetched, the relay paged too, and not marked as paged.
      const saved = h.progress()!;
      expect(h.compared).toEqual([R1]);
      expect(saved.relays[R1]!.paged).toBeUndefined();
      expect(saved.settled).toEqual([[NOW - 300, idOf(real)]]);
      expect(saved.junk).toHaveLength(INBOX_JUNK_KEPT);
      expect(JSON.stringify(saved).length).toBeLessThan(400_000);
      // Still compared (never switched to paging), and what is new is still found and opened.
      const next = wrap(NOW - 200);
      relays[R1]!.push(next);
      h.compared.length = 0; h.opened.length = 0; h.reads.length = 0;
      expect(await h.run()).toEqual({ kind: 'finished', opened: 1, remaining: 0, stopped: null });
      expect(h.compared).toEqual([R1]);
      expect(h.opened).toEqual([idOf(next)]);
      // With the junk kept in the comparison, it agrees: only fetches by id, no paging.
      expect(h.reads.every(read => Array.isArray(read.filter['ids']))).toBe(true);
      expect(h.progress()!.relays[R1]!.paged).toBeUndefined();
      expect(h.progress()!.junk).toHaveLength(INBOX_JUNK_KEPT);
    } finally { verify.cheap = false; }
  }, 60_000);

  it('prunes the settled wraps past their bound, oldest first, to tombstones: a pruned wrap a relay still holds is not opened again, and the comparison stays on', async () => {
    const hex = (n: number): string => n.toString(16).padStart(16, '0').repeat(4);
    const old = wrap(NOW - 400 * 86_400), recent = wrap(NOW - 300);
    const many: [number, string][] = Array.from({ length: INBOX_SETTLED_MAX + 99 }, (_, n) => [NOW - 200 * 86_400 + n, hex(n + 1)]);
    const h = harness({ relays: { [R1]: [old, recent] }, negentropy: [R1] });
    h.setProgress({ v: 2, relays: {}, settled: [[atOf(old), idOf(old)], ...many], tries: [] });
    expect(await h.run()).toEqual({ kind: 'finished', opened: 1, remaining: 0, stopped: null });
    expect(h.opened).toEqual([idOf(recent)]);
    expect(h.compared).toEqual([R1]);
    const saved = h.progress()!;
    expect(saved.relays[R1]).toEqual({ since: 0 });
    expect(saved.settled).toHaveLength(INBOX_SETTLED_MAX);
    // The oldest went: the 40-day-old real wrap, then the oldest 100 synthetic ones, and the newest (just opened) stays.
    expect(saved.gone).toEqual([idOf(old), ...many.slice(0, 100).map(([, id]) => id)].map(id => id.slice(0, 16)));
    expect(saved.settled.some(([, id]) => id === idOf(recent))).toBe(true);
    // Tombstones are bounded too.
    const done = new Map(Array.from({ length: INBOX_SETTLED_MAX + INBOX_GONE_KEPT + 10 }, (_, n): [string, number] => [hex(n + 1), n]));
    const gone = new Set<string>();
    pruneSettled(done, gone);
    expect(done.size).toBe(INBOX_SETTLED_MAX);
    expect(gone.size).toBe(INBOX_GONE_KEPT);
    expect(gone.has(hex(1).slice(0, 16))).toBe(false);
    expect(gone.has(hex(INBOX_GONE_KEPT + 10).slice(0, 16))).toBe(true);
  });

  it('does nothing for a profile whose person is not a guardian of the family', async () => {
    const h = harness({ relays: { [R1]: [wrap(NOW)] }, adult: false });
    expect(await h.run()).toEqual({ kind: 'finished', opened: 0, remaining: 0, stopped: null });
    expect(h.transport.receiveIdentity).not.toHaveBeenCalled();
  });
});

describe('a person\'s press frees the wraps waiting on the signer (01 §2, 03 §3: the inbox is waiting work a press is for)', () => {
  it('a wrap backing off after no answer, tried before the press, gets one more try; the release outlasts a pass that asks nothing, and ends with that try', async () => {
    const a = wrap(NOW - 900);
    let pressed: number | null = null, connected = true, refuse = true;
    const h = harness({ relays: { [R1]: [a] }, signer: () => refuse ? 'refuse' : 'ok', connected: () => connected, pressedAt: () => pressed });
    expect(await h.run()).toMatchObject({ opened: 1, stopped: 'signer' });
    h.opened.length = 0; await h.after(60);
    await h.run(); expect(h.opened).toEqual([]);
    // The press. The pass it starts is retired before it asks (Fathom hidden behind My Signet's screen): nothing is counted, and the release stays.
    pressed = h.clock.nowSeconds(); await h.after(1);
    connected = false;
    expect(await h.run()).toMatchObject({ opened: 0, stopped: 'signer' });
    expect(h.tryOf(a)![2]).toBe(1);
    // Back on screen: the pass asks, inside the wrap's back-off. Still no answer: counted, and the release is spent.
    connected = true;
    expect(await h.run()).toMatchObject({ opened: 1, stopped: 'signer' });
    expect(h.opened).toEqual([idOf(a)]);
    expect(h.tryOf(a)![2]).toBe(2);
    // No new press: nothing more, however many passes, until the back-off ends.
    h.opened.length = 0;
    for (let i = 0; i < 4; i++) { await h.run(); await h.after(60); }
    expect(h.opened).toEqual([]);
    // A second press frees it once more; this time My Signet answers.
    pressed = h.clock.nowSeconds(); await h.after(1); refuse = false;
    expect(await h.run()).toEqual({ kind: 'finished', opened: 1, remaining: 0, stopped: null });
    expect(h.opened).toEqual([idOf(a)]);
  });

  it('a wrap the signer refusal parked before the press gets one more try, and parks again if it fails', async () => {
    const stuck = wrap(NOW - 900);
    let pressed: number | null = null;
    const h = harness({ relays: { [R1]: [stuck] }, signer: () => 'refuse', connected: () => true, pressedAt: () => pressed });
    for (let n = 1; n <= INBOX_MAX_TRIES; n++) { await h.run(); const state = h.tryOf(stuck)!; if (n < INBOX_MAX_TRIES) await h.after(state[3] - h.clock.nowSeconds()); }
    expect(h.tryOf(stuck)![5]).not.toBe('');
    h.opened.length = 0; await h.after(60);
    await h.run(); expect(h.opened).toEqual([]);
    pressed = h.clock.nowSeconds(); await h.after(1);
    await h.run();
    expect(h.opened).toEqual([idOf(stuck)]);
    expect(h.tryOf(stuck)![5]).not.toBe('');
    h.opened.length = 0;
    for (let i = 0; i < 3; i++) { await h.run(); await h.after(60); }
    expect(h.opened).toEqual([]);
  });

  it('frees at most the per-pass cap a pass; the rest stay freed for the next pass, and a press frees nothing that waits on anything but the signer', async () => {
    const waiting = Array.from({ length: INBOX_UNPARKED_PER_PASS + 2 }, (_, i) => wrap(NOW - 900 + i)), other = wrap(NOW - 2_000);
    let pressed: number | null = null, refuse = true;
    const h = harness({ relays: { [R1]: [other, ...waiting] }, signer: wire => wire !== other && refuse ? 'refuse' : 'ok', outcome: wire => wire === other ? 'retry' : 'done', connected: () => true, pressedAt: () => pressed });
    // `other` opens and cannot be acted on yet (it waits on the record); each of the others has no answer from the signer, one a pass.
    for (let i = 0; i <= waiting.length; i++) await h.run();
    expect(waiting.every(value => h.tryOf(value)?.[4] === 't' && h.tryOf(value)?.[2] === 1)).toBe(true);
    expect(h.tryOf(other)![4]).not.toBe('t');
    await h.after(1); pressed = h.clock.nowSeconds(); await h.after(1); refuse = false; h.opened.length = 0;
    await h.run();
    expect(h.opened).toEqual(waiting.slice(0, INBOX_UNPARKED_PER_PASS).map(idOf));
    h.opened.length = 0;
    await h.run();
    expect(h.opened).toEqual(waiting.slice(INBOX_UNPARKED_PER_PASS).map(idOf));
    h.opened.length = 0;
    await h.run();
    expect(h.opened).toEqual([]);
    expect(h.tryOf(other)![2]).toBe(1);
  });

  it('a press with nothing waiting on the signer opens nothing, and no press frees nothing', async () => {
    const a = wrap(NOW - 900);
    let pressed: number | null = null;
    const h = harness({ relays: { [R1]: [a] }, signer: () => 'refuse', connected: () => true, pressedAt: () => pressed });
    // Pressed before any try: the wrap's first try comes after the press, so the press does not free it again.
    pressed = h.clock.nowSeconds();
    await h.run(); expect(h.opened).toEqual([idOf(a)]);
    h.opened.length = 0;
    for (let i = 0; i < 4; i++) { await h.run(); await h.after(60); }
    expect(h.opened).toEqual([]);
  });

  it('a wall clock stepped back after a press does not free the wrap on every pass: a press later than now is spent', async () => {
    const a = wrap(NOW - 900);
    let pressed: number | null = null;
    const h = harness({ relays: { [R1]: [a] }, signer: () => 'refuse', connected: () => true, pressedAt: () => pressed });
    await h.run();
    await h.after(60); pressed = h.clock.nowSeconds();
    // The phone's clock steps back an hour before the pass the press started: each try would be stamped before the press and freed again.
    await h.after(-3_600); h.opened.length = 0;
    for (let i = 0; i < 5; i++) { await h.run(); await h.after(10); }
    expect(h.opened).toEqual([]);
  });

  it('the release is kept in memory until the try runs: a pass retired during its relay reads saves nothing, and the next pass still frees the wrap', async () => {
    const a = wrap(NOW - 900);
    let pressed: number | null = null, gate: Promise<void> | null = null, open = (): void => {};
    const h = harness({ relays: { [R1]: [a] }, signer: () => 'refuse', connected: () => true, pressedAt: () => pressed, readGate: () => gate });
    await h.run();
    h.opened.length = 0; await h.after(60);
    pressed = h.clock.nowSeconds(); await h.after(1);
    gate = new Promise<void>(resolve => { open = resolve; });
    const before = JSON.stringify(h.progress());
    // Fathom hides during the relay reads: the pass is retired before it opens or saves anything.
    const retired = await h.run(async inbox => {
      for (let i = 0; i < 1_000 && !h.readWaiting(); i++) await Promise.resolve();
      expect(h.readWaiting()).toBe(true);
      void inbox.close(); open();
    });
    expect(retired).toMatchObject({ kind: 'refused' });
    expect(JSON.stringify(h.progress())).toBe(before);
    expect(h.opened).toEqual([]);
    // Back on screen, still inside the back-off: only the press's release makes the wrap due.
    gate = null;
    await h.run();
    expect(h.opened).toEqual([idOf(a)]);
  });
});

// Spec 05 §6 "only when missing" (owner, 31 October): a device asks the signer to open a wrap to its person only when it lacks what such a wrap carries.
describe('identity inbox: only when missing (spec 05 §6)', () => {
  const DEVICE = '6'.repeat(64), MANAGER = '5'.repeat(64);
  const fetchedById = (h: ReturnType<typeof harness>): string[] => h.reads.flatMap(read => (read.filter as { ids?: string[] }).ids ?? []);

  it('a guardian\'s device that lacks nothing reads and keeps the wraps but opens none, and does not fetch them again', async () => {
    const a = wrap(NOW - 600), b = wrap(NOW - 300);
    const h = harness({ relays: { [R1]: [a, b] }, negentropy: [R1], device: DEVICE, managing: MANAGER, vault: true, rootHeld: true });
    expect(await h.run()).toEqual({ kind: 'finished', opened: 0, remaining: 0, stopped: null });
    expect(h.opened).toEqual([]);
    expect(h.panel).toEqual([null]);
    // Kept through the ordinary pipeline (05 §6), and quiet: never opened, first seen now.
    expect(h.received).toHaveLength(2);
    expect(h.tryOf(a)).toEqual([idOf(a), atOf(a), 0, 0, 'q', '', NOW]);
    expect(h.progress()!.need).toBeUndefined();
    // The next pass compares with them on the local side: nothing is fetched or opened.
    const reads = h.reads.length;
    h.after(300);
    expect(await h.run()).toEqual({ kind: 'finished', opened: 0, remaining: 0, stopped: null });
    expect(h.reads).toHaveLength(reads);
    expect(h.opened).toEqual([]);
  });

  describe('the person presses to have what waits opened (05 §5)', () => {
    const waitingFor = (n: number, o: Partial<Options> = {}) => {
      const wraps = Array.from({ length: n }, (_, k) => wrap(NOW - 9_000 + k)); let press: InboxPress | null = null;
      const h = harness({ relays: { [R1]: wraps }, negentropy: [R1], device: DEVICE, managing: MANAGER, vault: true, rootHeld: true, connected: () => true, waitingFor: () => press, ...o });
      return { h, wraps, press: (left = 16) => (press = { at: h.now(), left }) };
    };

    it('sixteen a press, those that waited then and none that came later, and nothing more without another press', async () => {
      const { h, wraps, press } = waitingFor(20);
      await h.run(); expect({ opened: h.opened, quiet: h.look()!.quiet }).toEqual({ opened: [], quiet: 20 });
      h.after(60); press(); h.after(60); const later = wrap(NOW + 100); h.relays[R1]!.push(later);
      for (let n = 0; n < 4; n++) { await h.run(); h.after(300); }
      expect(h.opened).toHaveLength(16); expect(h.opened).not.toContain(idOf(later)); expect(h.look()!.quiet).toBe(5);
      press(); await h.run(); expect(h.opened).toHaveLength(21); expect(new Set(h.opened)).toEqual(new Set([...wraps, later].map(idOf))); expect(h.look()!.quiet).toBe(0);
    });

    it('fetched by id first, before a relay is read, so that My Signet asks at once', async () => {
      const { h, wraps, press } = waitingFor(3);
      await h.run(); h.after(60); press(); const compared = h.compared.length;
      expect(await h.run(undefined, true)).toMatchObject({ opened: 3 }); expect(h.opened.sort()).toEqual(wraps.map(idOf).sort()); expect(h.compared).toHaveLength(compared);
      h.after(300); expect(await h.run(undefined, true)).toMatchObject({ opened: 0 });
    });

    it('a no in My Signet ends it: nothing else is asked until the next press', async () => {
      const { h, press } = waitingFor(3, { signer: () => 'refuse' });
      await h.run(); h.after(60); press();
      for (let n = 0; n < 5; n++) { await h.run(); h.after(3_600); }
      expect(h.opened).toHaveLength(1);
      press(); await h.run(); expect(h.opened).toHaveLength(2);
    });

    it('counts nothing while no signer is connected, and opens them once one is', async () => {
      let on = false; const { h, press } = waitingFor(2, { connected: () => on });
      await h.run(); h.after(60); const p = press(); await h.run(); expect({ opened: h.opened, left: p.left }).toEqual({ opened: [], left: 16 });
      on = true; h.after(300); await h.run(); expect(h.opened).toHaveLength(2);
    });
  });

  it('the managing guardian, and the guardian a hand-over names, still open every wrap (hellos are theirs to act on)', async () => {
    for (const options of [{ managing: PERSON }, { managing: MANAGER, handover: PERSON }]) {
      const a = wrap(NOW - 600), b = wrap(NOW - 300);
      const h = harness({ relays: { [R1]: [a, b] }, device: DEVICE, vault: true, rootHeld: true, ...options });
      expect(await h.run()).toEqual({ kind: 'finished', opened: 2, remaining: 0, stopped: null });
      expect(h.opened).toEqual([idOf(a), idOf(b)]);
    }
  });

  it('never opens a wrap this device staged itself (the managing guardian\'s own record copy), and settles it', async () => {
    const mine = wrap(NOW - 900), hello = wrap(NOW - 300);
    const h = harness({ relays: { [R1]: [mine, hello] }, device: DEVICE, own: [idOf(mine)] });
    expect(await h.run()).toEqual({ kind: 'finished', opened: 1, remaining: 0, stopped: null });
    expect(h.opened).toEqual([idOf(hello)]);
    expect(h.settledIds()).toEqual(new Set([idOf(mine), idOf(hello)]));
  });

  it('a device the directory does not list (fresh, restored or re-keyed) opens every wrap, oldest first', async () => {
    const a = wrap(NOW - 300), b = wrap(NOW - 900), c = wrap(NOW - 600);
    const h = harness({ relays: { [R1]: [a, b, c] }, device: DEVICE, managing: MANAGER, listed: false });
    expect(await h.run()).toEqual({ kind: 'finished', opened: 3, remaining: 0, stopped: null });
    expect(h.opened).toEqual([idOf(b), idOf(c), idOf(a)]);
  });

  it('a root the record names that this device lacks: after the grace, the wraps first seen by then go first, then later ones, and the inbox stops once the root is held', async () => {
    const old1 = wrap(NOW - 900), old2 = wrap(NOW - 800);
    const relays = { [R1]: [old1, old2] };
    let lock = '';
    const h = harness({ relays, negentropy: [R1], device: DEVICE, managing: MANAGER, vault: true, installs: wire => wire === lock });
    // First seen missing: nothing is opened yet (a device delivery may be on its way), and when it was first missing is saved.
    expect(await h.run()).toEqual({ kind: 'finished', opened: 0, remaining: 0, stopped: null });
    expect(h.progress()!.need).toBe(NOW);
    expect(h.tryOf(old1)![4]).toBe('q');
    // The identity root lock arrives (back-dated before the others); the device delivery does not.
    lock = wrap(NOW - 2 * 86_400);
    relays[R1].push(lock);
    h.after(INBOX_ROOT_GRACE_SEC - 1);
    expect(await h.run()).toMatchObject({ kind: 'finished', opened: 0 });
    h.after(1);
    expect(await h.run()).toEqual({ kind: 'finished', opened: 3, remaining: 0, stopped: null });
    // The wraps first seen by the time the root was missing go first (oldest `created_at` among those first seen together), then the lock, first seen later;
    // nothing more is opened once the root is held.
    expect(h.opened).toEqual([old1, old2, lock].map(idOf));
    expect(h.settledIds()).toEqual(new Set([old1, old2, lock].map(idOf)));
    expect(h.progress()!.need).toBeUndefined();
    h.after(300);
    expect(await h.run()).toMatchObject({ kind: 'finished', opened: 0 });
    expect(h.opened).toHaveLength(3);
  });

  it('a missing root with no other device of this person to deliver it (a guardian\'s first device): no grace, the lock is opened at once', async () => {
    const lock = wrap(NOW - 2 * 86_400);
    const h = harness({ relays: { [R1]: [lock] }, device: DEVICE, managing: MANAGER, vault: true, alone: true, installs: wire => wire === lock });
    expect(await h.run()).toEqual({ kind: 'finished', opened: 1, remaining: 0, stopped: null });
    expect(h.settledIds().has(idOf(lock))).toBe(true);
    // Another device of theirs, cut or contested, could not deliver either; a live one could, and then the grace applies (the test above).
  });

  it('and so where the only other device of this person is removed here', async () => {
    const lock = wrap(NOW - 2 * 86_400);
    const h = harness({ relays: { [R1]: [lock] }, device: DEVICE, managing: MANAGER, vault: true, cuts: new Set([cutKey(PERSON, OTHER)]), installs: wire => wire === lock });
    expect(await h.run()).toEqual({ kind: 'finished', opened: 1, remaining: 0, stopped: null });
  });

  it('a missing root: a flood first seen after the root went missing does not hold back the lock first seen before', async () => {
    const lock = wrap(NOW - 2 * 86_400);
    const relays = { [R1]: [lock] };
    const h = harness({ relays, device: DEVICE, managing: MANAGER, vault: true, rootHeld: true, installs: wire => wire === lock });
    // Kept quiet while nothing is missing (a re-root's identity lock goes out before anything names its root).
    expect(await h.run()).toMatchObject({ kind: 'finished', opened: 0 });
    h.after(60); h.reroot(ROOT2, 'record');
    expect(await h.run()).toMatchObject({ kind: 'finished', opened: 0 });
    expect(h.progress()!.need).toBe(NOW + 60);
    // A flood of valid wraps (more than a pass opens) arrives after: each would cost a signer opening.
    relays[R1].push(...Array.from({ length: INBOX_OPEN_PER_PASS + 4 }, (_, n) => wrap(NOW - 600 + n)));
    h.after(60);
    expect(await h.run()).toMatchObject({ kind: 'finished', opened: 0 });
    h.after(INBOX_ROOT_GRACE_SEC);
    expect(await h.run()).toMatchObject({ kind: 'finished', opened: 1, stopped: null });
    expect(h.opened).toEqual([idOf(lock)]);
    expect(h.progress()!.need).toBeUndefined();
  });

  it('the need for a root is saved as soon as it is first seen, so a cancelled pass does not start the grace again', async () => {
    const h = harness({ relays: { [R1]: [wrap(NOW - 600)] }, device: DEVICE, managing: MANAGER, vault: true });
    const read = h.transport.receiveIdentity;
    (h.transport as { receiveIdentity?: unknown }).receiveIdentity = undefined;
    expect(await h.run()).toEqual({ kind: 'refused', reason: 'cancelled' });
    expect(h.progress()!.need).toBe(NOW);
    (h.transport as { receiveIdentity?: unknown }).receiveIdentity = read;
    h.after(INBOX_ROOT_GRACE_SEC);
    expect(await h.run()).toMatchObject({ kind: 'finished', opened: 1 });
  });

  it('a device delivery that comes during the grace wins: nothing is opened', async () => {
    const lock = wrap(NOW - 600);
    const h = harness({ relays: { [R1]: [lock] }, device: DEVICE, managing: MANAGER, vault: true });
    expect(await h.run()).toMatchObject({ kind: 'finished', opened: 0 });
    h.installRoot();
    h.after(INBOX_ROOT_GRACE_SEC);
    expect(await h.run()).toMatchObject({ kind: 'finished', opened: 0 });
    expect(h.opened).toEqual([]);
    expect(h.progress()!.need).toBeUndefined();
  });

  it('a paged relay: a quiet wrap its window has moved past is fetched by id once a root is missing', async () => {
    const old = wrap(NOW - 10 * 86_400), recent = wrap(NOW - 60);
    const h = harness({ relays: { [R1]: [old, recent] }, device: DEVICE, managing: MANAGER, vault: true, rootHeld: true, installs: wire => wire === old });
    expect(await h.run()).toMatchObject({ kind: 'finished', opened: 0 });
    // Quiet wraps do not hold the paged window back.
    expect(h.progress()!.relays[R1]!.since).toBe(atOf(recent));
    h.dropRoot();
    h.after(60);
    expect(await h.run()).toMatchObject({ kind: 'finished', opened: 0 });
    h.after(INBOX_ROOT_GRACE_SEC);
    const result = await h.run();
    // `old`, fetched by id, is woken with `recent` (first seen together, so oldest first): it holds the root, and `recent` is not opened.
    expect(fetchedById(h)).toEqual([idOf(old)]);
    expect(h.opened).toEqual([idOf(old)]);
    expect(result).toEqual({ kind: 'finished', opened: 1, remaining: 1, stopped: null });
  });

  it('a quiet wrap is never settled by age: a re-root\'s lock kept quiet recovers its root when the record names it weeks later', async () => {
    const lock = wrap(NOW - 86_400), other = wrap(NOW - 600);
    const h = harness({ relays: { [R1]: [lock, other] }, negentropy: [R1], device: DEVICE, managing: MANAGER, vault: true, rootHeld: true, installs: wire => wire === lock });
    await h.run();
    expect(h.tryOf(lock)![4]).toBe('q');
    // 60 days on, still quiet and on the comparison's local side: nothing fetched or opened.
    h.after(60 * 86_400);
    const reads = h.reads.length;
    expect(await h.run()).toMatchObject({ kind: 'finished', opened: 0 });
    expect(h.reads).toHaveLength(reads);
    expect(h.tryOf(lock)![4]).toBe('q');
    expect(h.settledIds()).toEqual(new Set());
    // The record version naming the new root arrives; its device delivery never does.
    h.reroot(ROOT2, 'record');
    expect(await h.run()).toMatchObject({ kind: 'finished', opened: 0 });
    h.after(INBOX_ROOT_GRACE_SEC);
    expect(await h.run()).toMatchObject({ kind: 'finished', opened: 1 });
    expect(h.opened).toEqual([idOf(lock)]);
    expect(await h.core.holdsRoot(VAULT, ROOT2)).toBe(true);
  });

  it('an earlier root that isn\'t here is looked for while something here lies under it and has no key, after the grace, and no longer than that', async () => {
    const other = wrap(NOW - 900), lock = wrap(NOW - 86_400), keyless = new Set<string>();
    const h = harness({ relays: { [R1]: [other, lock] }, device: DEVICE, managing: MANAGER, vault: true, rootHeld: true, earlier: [ROOT2], keyless, brings: wire => wire === lock ? ROOT2 : undefined });
    await h.run(); h.after(INBOX_ROOT_GRACE_SEC); await h.run(); expect(h.opened).toEqual([]);
    keyless.add(`e2-${ROOT.slice(0, 8)}`).add('e1-00000000'); await h.run(); h.after(INBOX_ROOT_GRACE_SEC); await h.run(); expect(h.opened, 'under a root that is here, or one nothing names').toEqual([]);
    keyless.add(`e1-${ROOT2.slice(0, 8)}`); await h.run(); expect(h.opened).toEqual([]);
    h.after(INBOX_ROOT_GRACE_SEC); await h.run(); expect(h.opened).toEqual([lock, other].map(idOf).slice(0, 1)); expect(h.progress()!.need).toBeUndefined();
    h.after(86_400); await h.run(); expect(h.opened).toHaveLength(1);
  });
  it('for an earlier root that nobody brings at most sixteen messages are opened a day; a current one that is missing isn\'t held back by that', async () => {
    const all = Array.from({ length: 40 }, (_, i) => wrap(NOW - 900 - i));
    const h = harness({ relays: { [R1]: all }, device: DEVICE, managing: MANAGER, vault: true, rootHeld: true, earlier: [ROOT2], keyless: new Set([`e1-${ROOT2.slice(0, 8)}`]) });
    await h.run(); h.after(INBOX_ROOT_GRACE_SEC);
    for (let i = 0; i < 5; i++) { await h.run(); h.after(3_600); } expect(h.opened).toHaveLength(INBOX_EARLIER_PER_DAY); expect(INBOX_EARLIER_PER_DAY).toBe(16);
    h.after(86_400 - 5 * 3_600); for (let i = 0; i < 5; i++) { await h.run(); h.after(3_600); } expect(h.opened).toHaveLength(32);
    h.reroot('5'.repeat(64), 'record'); await h.run(); h.after(INBOX_ROOT_GRACE_SEC); await h.run(); expect(h.opened).toHaveLength(40);
  });

  it('a successor root the accepted vault.config names before the record does counts as missing', async () => {
    const lock = wrap(NOW - 86_400);
    const h = harness({ relays: { [R1]: [lock] }, device: DEVICE, managing: MANAGER, vault: true, rootHeld: true, installs: wire => wire === lock });
    await h.run();
    expect(h.tryOf(lock)![4]).toBe('q');
    h.reroot(ROOT2, 'config');
    await h.run();
    expect(h.progress()!.need).toBe(NOW);
    h.after(INBOX_ROOT_GRACE_SEC);
    expect(await h.run()).toMatchObject({ kind: 'finished', opened: 1 });
    expect(h.opened).toEqual([idOf(lock)]);
    expect(h.progress()!.need).toBeUndefined();
  });

  it('past the tries kept, a quiet wrap evicted goes to the shelf: no tombstone, never fetched or received again while quiet, its first-seen time kept', async () => {
    const quiet = wrap(NOW - 900), fresh = wrap(NOW - 600);
    const relays: Record<string, string[]> = { [R1]: [quiet] };
    const h = harness({ relays, negentropy: [R1], device: DEVICE, managing: MANAGER });
    await h.run();
    const saved = h.progress()!, entry = h.tryOf(quiet)!;
    expect(entry[4]).toBe('q');
    const hex = (n: number): string => n.toString(16).padStart(16, '0').repeat(4);
    // 4,095 more quiet wraps, all first seen after it (on no relay): with one more, it is the first seen of 4,097.
    h.setProgress({ ...saved, tries: [entry, ...Array.from({ length: 4_095 }, (_, n): typeof entry => [hex(n + 1), NOW, 0, 0, 'q', '', NOW + 1])] });
    relays[R1]!.push(fresh);
    h.after(60);
    await h.run();
    expect(h.progress()!.tries).toHaveLength(4_096);
    expect(h.tryOf(quiet)).toBeUndefined();
    expect(h.progress()!.gone).not.toContain(idOf(quiet).slice(0, 16));
    expect(h.progress()!.shelf).toEqual([[idOf(quiet), atOf(quiet), NOW]]);
    // On the comparison's local side: not fetched or received again.
    h.after(60); h.reads.length = 0; h.received.length = 0;
    await h.run();
    expect(fetchedById(h)).toEqual([]);
    expect(h.received).toEqual([]);
    expect(h.progress()!.shelf).toEqual([[idOf(quiet), atOf(quiet), NOW]]);
    expect(h.opened).toEqual([]);
  });

  it('a flood of valid wraps past the tries kept is not fetched again on the next pass, and a lock it pushed out is still fetched by id and opened first when its root goes missing', async () => {
    const hex = (n: number): string => n.toString(16).padStart(16, '0').repeat(4);
    const lock = wrap(NOW - 10 * 86_400);
    const relays: Record<string, string[]> = { [R1]: [lock] };
    const h = harness({ relays, negentropy: [R1], device: DEVICE, managing: MANAGER, vault: true, rootHeld: true, installs: wire => wire === lock });
    await h.run();
    expect(h.tryOf(lock)![4]).toBe('q');
    // The root goes missing (the record names a new one); then a flood of valid wraps, first seen after.
    h.after(60); h.reroot(ROOT2, 'record');
    await h.run();
    expect(h.progress()!.need).toBe(NOW + 60);
    const flood = Array.from({ length: 4_200 }, (_, n) => JSON.stringify({ id: hex(n + 1), pubkey: 'b'.repeat(64), created_at: NOW - 1_000 - n, kind: 1059,
      tags: [['p', PERSON]], content: 'flood', sig: 'c'.repeat(128) }));
    relays[R1]!.push(...flood);
    verify.cheap = true;
    try {
      h.after(60);
      await h.run();
      // The lock, first seen first, is pushed out to the shelf with its first-seen time; nothing is opened yet (the grace).
      expect(h.tryOf(lock)).toBeUndefined();
      expect(h.progress()!.shelf).toContainEqual([idOf(lock), atOf(lock), NOW]);
      expect(h.progress()!.tries).toHaveLength(4_096);
      expect(h.opened).toEqual([]);
      // The next pass (still in the grace): nothing fetched or received again.
      h.after(60); h.reads.length = 0; h.received.length = 0;
      await h.run();
      expect(fetchedById(h)).toEqual([]);
      expect(h.received).toEqual([]);
      // After the grace: the lock, first seen before the root went missing, is fetched by id and opened first; the flood is not opened.
      h.after(INBOX_ROOT_GRACE_SEC); h.reads.length = 0;
      expect(await h.run()).toMatchObject({ kind: 'finished', opened: 1, stopped: null });
      expect(fetchedById(h)).toContain(idOf(lock));
      expect(h.opened).toEqual([idOf(lock)]);
      expect(h.progress()!.need).toBeUndefined();
    } finally { verify.cheap = false; }
  }, 60_000);

  it('bounds the shelf, the first seen dropped first', async () => {
    // One more wrap found, with the tries kept full: the first seen of them goes to a full shelf.
    const h = harness({ relays: { [R1]: [wrap(NOW - 60)] }, negentropy: [R1], device: DEVICE, managing: MANAGER });
    const hex = (n: number): string => n.toString(16).padStart(16, '0').repeat(4);
    h.setProgress({ v: 4, relays: {}, settled: [], tries: [], junk: [], gone: [], shelf: Array.from({ length: INBOX_SHELF_KEPT }, (_, n) => [hex(n + 1), NOW, NOW - INBOX_SHELF_KEPT + n]) });
    expect(readInboxProgress(h.progress()).shelf).toHaveLength(INBOX_SHELF_KEPT);
    const tries = Array.from({ length: 4_096 }, (_, n): [string, number, number, number, string, string, number] => [hex(INBOX_SHELF_KEPT + n + 1), NOW, 0, 0, 'q', '', NOW + n]);
    h.setProgress({ ...h.progress()!, tries });
    await h.run();
    const shelf = h.progress()!.shelf!;
    expect(shelf).toHaveLength(INBOX_SHELF_KEPT);
    // The one try evicted (first seen at NOW) is kept; the shelf's first seen (NOW - 65,536) went.
    expect(shelf.map(([id]) => id)).toContain(hex(INBOX_SHELF_KEPT + 1));
    expect(shelf.map(([id]) => id)).not.toContain(hex(1));
  });

  it('a fetch by id that no relay answers is not a failed try: the wrap stays quiet and is asked for again', async () => {
    const lock = wrap(NOW - 10 * 86_400), recent = wrap(NOW - 60);
    let down = true;
    const h = harness({ relays: { [R1]: [lock, recent] }, device: DEVICE, managing: MANAGER, vault: true, rootHeld: true, installs: wire => wire === lock, idsDown: () => down });
    await h.run();
    // Paged only: the window moves past the lock (quiet wraps do not hold it back).
    expect(h.progress()!.relays[R1]!.since).toBe(atOf(recent));
    h.after(60); h.reroot(ROOT2, 'record');
    await h.run();
    h.after(INBOX_ROOT_GRACE_SEC);
    // Woken, the lock is fetched by id, and the relay does not answer: nothing is counted.
    expect(await h.run()).toMatchObject({ kind: 'finished', opened: 1 });
    expect(h.opened).toEqual([idOf(recent)]);
    expect(h.tryOf(lock)).toEqual([idOf(lock), atOf(lock), 0, 0, 'q', '', NOW]);
    // The relay answers again: the lock is fetched and opened.
    down = false; h.after(60);
    expect(await h.run()).toMatchObject({ kind: 'finished', opened: 1 });
    expect(h.opened).toEqual([idOf(recent), idOf(lock)]);
  });

  it('a try backing off is fetched by id once due when a paged relay\'s window has moved past it', async () => {
    const stuck = wrap(NOW - 10 * 86_400);
    let retry = true;
    const h = harness({ relays: { [R1]: [stuck] }, outcome: () => retry ? 'retry' : 'done' });
    // Kept as a counted retry, behind a window that has moved on (set here as a later sweep would).
    expect(await h.run()).toMatchObject({ kind: 'finished', opened: 1 });
    expect(h.tryOf(stuck)![2]).toBe(1);
    h.setProgress({ ...h.progress()!, relays: { [R1]: { since: NOW } } });
    retry = false; h.after(INBOX_BACKOFF_SEC[0]); h.reads.length = 0;
    expect(await h.run()).toMatchObject({ kind: 'finished', opened: 1 });
    expect(fetchedById(h)).toEqual([idOf(stuck)]);
    expect(h.opened).toEqual([idOf(stuck), idOf(stuck)]);
    expect(h.settledIds()).toEqual(new Set([idOf(stuck)]));
  });

  it('a woken quiet wrap no relay serves counts as a failed try, so it does not hold a woken slot every pass', async () => {
    const lock = wrap(NOW - 60);
    const h = harness({ relays: { [R1]: [lock] }, negentropy: [R1], device: DEVICE, managing: MANAGER, listed: true });
    await h.run();
    const saved = h.progress()!, entry = h.tryOf(lock)!;
    const hex = (n: number): string => n.toString(16).padStart(16, '0').repeat(4);
    // As many quiet wraps as a pass opens, older than the lock and on no relay any more.
    const gone = Array.from({ length: INBOX_OPEN_PER_PASS }, (_, n): typeof entry => [hex(n + 1), NOW - 86_400 + n, 0, 0, 'q', '', NOW]);
    h.setProgress({ ...saved, tries: [entry, ...gone] });
    // The directory stops listing this device (re-keyed): every wrap may be opened, oldest first.
    const unlisted = harness({ relays: { [R1]: [lock] }, negentropy: [R1], device: DEVICE, managing: MANAGER, listed: false });
    unlisted.setProgress(h.progress());
    expect(await unlisted.run()).toMatchObject({ kind: 'finished', opened: 0 });
    for (const [id] of gone) expect(unlisted.progress()!.tries.find(([value]) => value === id)).toEqual([id, expect.any(Number), 1, NOW + INBOX_BACKOFF_SEC[0], 'c', '', NOW, expect.any(String)]);
    // The next pass wakes the lock.
    expect(await unlisted.run()).toMatchObject({ kind: 'finished', opened: 1 });
    expect(unlisted.opened).toEqual([idOf(lock)]);
  });

  it('a listed signer-only device lacking the roots opens nothing (it holds none)', async () => {
    const a = wrap(NOW - 600);
    const h = harness({ relays: { [R1]: [a] }, device: DEVICE, managing: MANAGER, vault: true, signerOnly: true });
    await h.run();
    h.after(INBOX_ROOT_GRACE_SEC);
    expect(await h.run()).toMatchObject({ kind: 'finished', opened: 0 });
    expect(h.opened).toEqual([]);
    expect(h.progress()!.need).toBeUndefined();
  });

  it('says that the messages were read only once a pass has read them all: not with more waiting than it opens, and not after a press, which reads no relay', async () => {
    const all = Array.from({ length: 20 }, (_, n) => wrap(NOW - 900 + n)), h = harness({ relays: { [R1]: all, [R2]: all } });
    await h.run(); expect([h.opened.length, h.look()!.read]).toEqual([16, false]);
    await h.run(); expect([h.opened.length, h.look()!.read]).toEqual([20, true]);
    let answers = false, pressed: number | null = null;
    const some = [wrap(NOW - 900), wrap(NOW - 800), wrap(NOW - 700)], x = harness({ relays: { [R1]: some, [R2]: some }, signer: () => answers ? 'ok' : 'refuse', connected: () => true, pressedAt: () => pressed, kept: new Map() });
    await x.run(); await x.after(20); answers = true; pressed = x.now(); const reads = x.reads.length;
    await x.run(undefined, true); expect([x.opened.length, x.reads.length - reads, x.look()!.read]).toEqual([2, 0, false]);
  });

  it('says which relays refused, and that a wrap still waits on the signer after the pass that asked', async () => {
    let answers = false;
    const h = harness({ relays: { [R1]: [wrap(NOW - 900)], [R2]: 'auth' }, signer: () => answers ? 'ok' : 'refuse' });
    await h.run();
    expect(h.look()).toEqual({ unread: [R2], reading: [], held: true, quiet: 0, read: true });
    // The next pass doesn't ask for it: it is backing off, not done.
    expect(await h.run()).toMatchObject({ kind: 'finished', stopped: null });
    expect(h.look()).toMatchObject({ held: true });
    answers = true;
    await h.after(INBOX_BACKOFF_SEC[0]!);
    await h.run();
    expect(h.look()).toEqual({ unread: [R2], reading: [], held: false, quiet: 0, read: true });
  });

  it('asks the signer again at the next pass while a restore waits, twice, then backs off', async () => {
    const options: Options = { relays: { [R1]: [wrap(NOW - 900)] }, signer: () => 'refuse', soon: true }, h = harness(options);
    const asked: number[] = [];
    for (let i = 0; i < 4; i++) { h.opened.length = 0; await h.run(); asked.push(h.opened.length); }
    expect(asked).toEqual([1, 1, 1, 0]);
  });

  it('keeps a new device\'s hello while a restore is finishing, and hands it on once the record changes', async () => {
    const hello = wrap(NOW - 900), calls: string[] = [];
    const options: Options = { relays: { [R1]: [hello] }, setupHello: wire => wire === hello ? { inner: 'hello', from: 'd'.repeat(64) } : null, setup: RECEIVE_ONLY_HOOKS.setup! };
    const h = harness(options);
    await h.run();
    expect(h.settledIds().size).toBe(0);
    options.setup = async inner => { calls.push(inner); return 'done'; };
    h.changeRecord();
    await h.run();
    expect(calls).toEqual(['hello']);
  });
});
