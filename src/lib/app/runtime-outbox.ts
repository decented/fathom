import { worseKeysWaiting, type KeysRefused, type KeysWaiting } from './keys-waiting';
import type { MediaQueueHold } from '../views/sync-queue';
import type { BlobFetchTransport } from './blob-fetch';
import type { MediaFetchResult, MediaFetchRefusal } from './runtime-media-fetch';
import { loadRuntimeMediaFetch } from './runtime-media-fetch-loader';
import type { WantedBlob } from './media-fetch-missing';
import { createLazyRuntimeAction } from './lazy-runtime-action';
import { loadRuntimeFactRepair } from './runtime-fact-repair-loader';
import { loadRuntimeMediaRepair } from './runtime-media-repair-loader';
import { captureMediaRepairPermission, emptyMediaRepairProgress, type MediaRepairOptions, type ExplicitMediaRepairOperation, type ExplicitMediaRepairResult } from './media-repair';
import { captureFactRepairPermission, factRepairRan, type FactRepairOptions, type ExplicitFactRepairOperation, type ExplicitFactRepairResult } from './fact-repair';
import { openingAborted } from '../core/opening';
import type { FactComparisonOptions, FactComparisonTransport, ExplicitFactComparisonOperation } from './fact-comparison';
import { createRuntimeFactComparison } from './runtime-fact-comparison';
import { createRuntimeMissingFacts } from './runtime-missing-facts';
import type { MissingFactFetchOptions, ExplicitMissingFactFetchOperation } from './missing-facts';
import type { Clock, Fathom } from '../core';
import type { Held } from '../core/ports';
import type { OutboxTransport, OutboxTransportAttachment } from './outbox-driver';
import type { RemovalTransport } from './removal-publisher';
import type { WrapTransport } from './wrap-publisher';
import type { CalendarTransport } from './calendar-transport';
import type { ExplicitFiniteReceiveOperation } from './finite-receive';
import { createRuntimeFiniteReceive, type RuntimeFiniteReceivePorts, type RuntimeReceiveTransport } from './runtime-finite-receive';
import { pageStop, type PageStop } from './catch-up-stop';
import type { PagingProgress } from './catch-up-paging';
import type { NoticesRead } from './notice-reading';
import { appHidden, createSessionOutboxLifecycle } from './session-outbox-lifecycle';
import type { Environment, Timers } from './runtime-ports';
import type { LiveRelayState, RelayCheck, SyncLaneState, SyncNetworkState, SyncTransportStatus } from './sync-status';
import type { LookOperation, LookPorts, LookResult } from './look-for-sync';
import type { IdentityInboxResult, InboxLook, InboxPress, InboxProgress } from './identity-inbox';
import type { IdentityWrapHooks } from './wrap-router';
import type { EndpointCodec } from '../core/sync/outbox';
import type { OutboxMediaPolicy } from '../core/sync/outbox-session';

export type RuntimeNetworkTransport = RuntimeReceiveTransport & Partial<FactComparisonTransport> & Partial<BlobFetchTransport> & Partial<Pick<RemovalTransport, 'deleteBlob'>>;

/** Private composition services. Public session commands accept none of these. */
export interface RuntimeOutboxLeasePorts {
  current(): Fathom | null;
  /** Spec 01 §4 "Resuming, in detail": a restore is finishing. The lease then only receives (catch-up, live, the identity inbox without its hooks): nothing is published or repaired, no media moves. */
  receiveOnly?(): boolean;
  retireMedia?(): void;
  mediaChoice?(core: Fathom): boolean;
  /** Spec 05 §6 (M4 task 8): the media fetch pass's providers. Without them the lease fetches nothing. */
  mediaFetch?: {
    codec(): EndpointCodec | undefined; mediaPolicy: OutboxMediaPolicy;
    missing(core: Fathom, limit: number): Promise<WantedBlob[]>;
    arrived(hashes: readonly string[]): void; failed(sha256: string): void; done(sha256: string): void;
  };
  clock: Clock;
  /** Milliseconds on a clock nobody can set: a reading of the family's facts grows old by this one too (spec 04 §5). */
  monotonic?(): number;
  timers: Timers;
  env: Environment;
  load(attachment: OutboxTransportAttachment): Promise<RuntimeNetworkTransport>;
  /** The origin network Web Lock: a Held at once, or null while another owner holds it. */
  acquireNetwork?(): Promise<Held | null>;
  /** One queued hold of the origin network lock, kept once granted; rejects with AbortError when `signal` aborts first.
   * Without it a busy lease retries on the next visible/online/focus/record trigger. */
  holdNetwork?(signal: AbortSignal): Promise<Held>;
  /** Spec 05 §6 live lane body: one standing owner per lease (the live subscription and its catch-up). Without it the lane stays off. */
  live?(ports: LiveLanePorts): LiveLane;
  observe?(actual: Promise<void>): void;
  onError?(error: unknown): void;
  /** Spec 05 §6: start the standing lanes on their own in mode 2 (a Runtime with a sync transport). Otherwise publishing starts only on request(). */
  automatic?: boolean;
  /** This profile's device key (hex): the live lane's device-wrap filter, and what the identity inbox may open (spec 05 §6 "only when missing"). */
  device?: string;
  /** Spec 05 §6 identity inbox: its saved progress (a sealed KeyStore value), and the managing guardian's record version for a root hello (06 §5 (c)). Without
   * `identityHooks` the inbox does not run (a child's profile, or a Runtime with no signer). */
  identityProgress?: { read(): Promise<unknown>; write(value: InboxProgress): Promise<void> };
  identityHooks?(core: Fathom): IdentityWrapHooks;
  /** A pass of the identity inbox has ended with the signer answering, and a relay read (`InboxLook.read`). */
  inboxRead?(): void;
  /** The session's signer as the identity inbox sees it: connected or not (with none, nothing is counted against a wrap), and when it was last paired, and
   * last pressed for (a person's "Open My Signet"). */
  identitySigner?: { connected(): boolean; pairedAt(): number | null; pressedAt(): number | null; /** The person's press to have what waits opened. */ waitingFor?(): InboxPress | null };
  /** spec 05 §1 (2 -> 1, M4 task 11b): this device switched the family back to mode 1 and still owes the farewell to the relays it left (`wanted`); the publish
   * lane runs for that alone, and stops once `done(true)` is reported. */
  farewell?: { wanted(): boolean; done(done: boolean): void };
  /** Spec 05 §6 paged catch-up (M4 task 12a): its saved per-relay cursors (a sealed KeyStore value). Without it the live lane does not page. */
  pagingProgress?: { read(): Promise<unknown>; write(value: PagingProgress): Promise<void> };
}
/** Spec 02 §2: what a catch-up pass read while a restore is finishing, under the accepted record `record`. `through`: the relays whose every fact this device may ask for was fetched, asked
 * under the authors and tiers that still hold when the pass ends. That says what was looked at, never that a relay had everything. `reading`: relays with more pages to come, read on at once.
 * `inbox`: the wraps to this person's identity were read and opened as far as they can be. */
export interface RestoreReading { readonly record: string; readonly through: readonly string[]; readonly reading: readonly string[]; readonly inbox: boolean; readonly more: boolean;
  /** The relays that did not answer to the end for the messages to the person's identity, whether or not their facts were read. */
  readonly hidden: readonly string[];
  /** The relays that were read, but couldn't give all of what one device wrote in one second (spec 05 §6): not in `through`. */
  readonly part: readonly string[] }
/** Spec 02 §2: one pass of the identity inbox while a restore is finishing. `opened`: every wrap found was opened ('more': others wait for the next pass; false: one the signer has not answered
 * for, say). `unread`: the relays that refused or did not answer to the end. `reading`: those with pages left. */
export interface RestoreInbox { readonly opened: boolean | 'more'; readonly unread: readonly string[]; readonly reading: readonly string[] }
/** How one relay's Negentropy catch-up ended: in agreement (and its fetch at EOSE); compared but the fetch did not finish; not usable for want of NIP-77 (a refusal,
 * a protocol error or no answer); bounded by the comparison's own limits; or not run this time (busy, cancelled, a dropped connection). */
export type CatchUpVerdict = 'agreed' | 'incomplete' | 'unsupported' | 'partial' | 'skipped' | 'slow';
/** What the live lane body is given. It starts when its lease is selected, writable, visible and online in mode 2; it is closed on hide/offline,
 * a Core change, profile close and private setup, and started afresh afterwards. changed() reports a record/configuration change and "Sync now". */
export interface LiveLanePorts {
  core: Fathom;
  /** The current Core while this live owner may act, else null. */
  current(): Fathom | null;
  clock: Clock;
  timers: Timers;
  env: Environment;
  /** The coordinator's origin network lock (a facade; released by the body after its physical drain). */
  acquireNetwork(): Promise<Held>;
  /** A view on the Runtime's shared sync pool. */
  load(attachment: OutboxTransportAttachment): Promise<RuntimeNetworkTransport>;
  /** Note that a server accepted or delivered something now (the panel's last sync). */
  synced(): void;
  /** This device's key (the device-wrap filter). */
  device: string;
  /** While true the lane reads each relay right through, pass after pass, and reports each pass (`readThrough`). */
  receiveOnly?(): boolean;
  readThrough?(reading: RestoreReading): void;
  /** When the family's facts were last read up to the present, or null while they have not been since the lane started or lost every relay (spec 04 §5 "Facts before sending"). `behind`: the
   * devices whose own facts haven't come to an end, which get none of this device's keys until they have. `part`: those that were read but for the rest of a crowded second (05 §6): only said. */
  factsRead?(atSec: number | null, behind?: readonly string[], part?: readonly string[]): void;
  /** Catch-up of one configured relay on the ingress lane (queued in turn): 'agreed' when Negentropy finished with peer-reported agreement. */
  /** `named`: told how many facts the relay named, when not all of them were fetched. */
  catchUp(relayIndex: number, signal: AbortSignal, named?: (count: number) => void): Promise<CatchUpVerdict>;
  /** Spec 05 §6 paged catch-up (M4 task 12a): one page of family facts from one relay on the ingress lane (queued in turn), each wire shown to `observe` once
   * the Core took it: 'read' when the page ended at EOSE or its event limit, 'cut' when a bound (queue, bytes, frames) ended it (read down to the oldest event
   * taken, if any), null otherwise. With the cursors it resumes from. Absent: no paging. */
  paging?: {
    page(relayIndex: number, window: { since: number; until?: number; limit: number; authors?: readonly string[]; counters?: readonly number[] }, observe: (wires: readonly string[]) => void, signal: AbortSignal): Promise<PageStop>;
    progress: { read(): Promise<unknown>; write(value: PagingProgress): Promise<void> };
  };
  /** A catch-up pass over `relays` configured relays ended; `complete` when every relay finished with agreement. */
  caughtUp(complete: boolean, relays: number): void;
  /** Spec 05 §6 (task 12a): catch-up finished with one relay: when it finished reading it (null: not this time; the last time stands) and whether it is paged.
   * Relays not among `configured` are dropped from the panel. */
  checked?(endpoint: string, check: { checkedAtSec: number | null; paged: boolean; noNotices?: boolean }, configured: readonly string[]): void;
  /** Per-relay live state for the panel. */
  relays(states: ReadonlyMap<string, LiveRelayState>): void;
  /** Key deliveries this device holds but could not take in because its store is too large (05 §6); null once none is left. */
  keysRefused?(why: KeysRefused | null): void;
  /** The devices whose keys this device holds back beside different ones (04 §5); none once they are taken in or dropped. */
  keysHeld?(devices: readonly string[]): void;
  /** Device-setup material addressed to this device (task 6); the 1059 router offers a wrap no other receiver opened. */
  deviceSetupWrap?(wire: string, signal: AbortSignal): Promise<boolean>;
  /** Spec 05 §6: one pass of the identity inbox on the ingress lane (queued in turn); false when it did not run to the end (refused, or the signer stopped it), 'more' when it opened some
   * and left others for the next pass. While a restore is finishing it also names the relays not read to the end (`RestoreInbox`). */
  inbox?(signal: AbortSignal, pressed?: boolean): Promise<boolean | RestoreInbox>;
  onError(error: unknown): void;
}
/** changed() is called on every drive and must be idempotent; nudge() is Sync now (catch up again); pressed() is a person's press to ask the signer: the press's
 * own inbox pass, then a catch-up. */
export interface LiveLane { start(): void; changed(): void; nudge?(): void; pressed?(): void; close(): Promise<void>;
  /** Whether the notices of removals of every device are read on every relay, as things stand now (spec 04 §5). A lane that says nothing about them has none to wait for. */
  notices?(): NoticesRead }
/** The live lane body, imported on first start so it stays out of the initial chunk. */
export function lazyLiveLane(ports: LiveLanePorts): LiveLane {
  let inner: LiveLane | null = null, closed = false, loading: Promise<void> | null = null;
  return {
    start() {
      if (loading || closed) return;
      loading = import('./runtime-live').then(module => { if (closed) return; inner = module.createRuntimeLive(ports); inner.start(); }, error => ports.onError(error));
    },
    changed() { inner?.changed(); },
    nudge() { inner?.nudge?.(); },
    pressed() { inner?.pressed?.(); },
    notices: () => inner?.notices?.() ?? { read: false, behind: [] },
    close() { closed = true; return (loading ?? Promise.resolve()).then(() => inner?.close()); },
  };
}
export interface RuntimeOutboxLease {
  state(): SyncTransportStatus;
  mediaHolds(revision: string): readonly MediaQueueHold[];
  subscribe(listener: (status: SyncTransportStatus) => void): () => void;
  /** The last catch-up pass while a restore is finishing; null before one has ended, or once the lane has stopped or the record moved on. */
  restoreReading(): RestoreReading | null;
  /** Called after each such pass. */
  subscribeRestoreReading(listener: () => void): () => void;
  /** Publish now: clears a Settings stop and nudges a running publish lane. */
  request(): void;
  /** A person's press to ask the signer (`session.retry`, 01 §2): a running live lane runs the press's own identity inbox pass (the freed wraps it holds, before
   * any relay read), then catches up, and so runs the inbox again after it, as Sync now does. It starts nothing that is not running and clears no stop. */
  catchUpNow(): void;
  /** A device removal's own staging found a rotation's keys waiting (04 §6). The line shows at once, the worse answer stays, and the publish lane's next report settles it. */
  raiseKeysWaiting(why: KeysWaiting): void;
  /** One finite receive: an explicit one, or one page of the window given, each wire shown to `observe` once the Core took it. */
  receive(options?: RuntimeFiniteReceivePorts['options'], observe?: RuntimeFiniteReceivePorts['observe']): ExplicitFiniteReceiveOperation;
  /** Whether what the family has written was read since the live lane started or lost its relays, and lately (spec 04 §5): the rule this device's own keys wait behind. `behind`: the devices whose
   * own facts have no end. */
  familyRead(): { readonly read: boolean; readonly behind: readonly string[]; readonly part: readonly string[] };
  compare(options: FactComparisonOptions): ExplicitFactComparisonOperation;
  /** Spec 05 §1 "Look for it now": one look for a newer family record on the relays of the last version with sync on, while sync is off. Only a person's press calls it. */
  look(codec: LookPorts['codec']): LookOperation;
  fetchMissing(options: MissingFactFetchOptions): ExplicitMissingFactFetchOperation;
  /** `relay`: which configured relay, in canonical order; omitted, the first. */
  repair(options: FactRepairOptions, relay?: number): ExplicitFactRepairOperation;
  repairMedia(options: MediaRepairOptions): ExplicitMediaRepairOperation;
  /** Scheduler round: run the weekly repair pass when it is due (spec 05 §6). */
  repairIfDue(): void;
  retireMediaRepair(): Promise<void>;
  /** Spec 05 §6 (M4 task 8): one fetch pass on the media lane for blobs received entries name and this device lacks. At most one is queued or running per lease. */
  fetchMedia(): Promise<MediaFetchResult>;
  changed(): void;
  /** Stop this lease's publish lane until the next request (or a mode change); retain Core and join its physical work.
   * A request() made while the stop retires takes effect once it has finished. */
  stop(): Promise<void>;
  close(): Promise<void>;
}
function deferred<T = void>() {
  let resolve!: (value: T) => void, reject!: (cause: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  void promise.catch(() => {});
  return { promise, resolve, reject };
}
type Deferred = ReturnType<typeof deferred<void>>;
/** Spec 05 §6 sync lanes: they run at once under one origin network lock; each runs one owner at a time and queues the rest.
 * publish and live are standing owners; ingress and media run queued one-shot operations. */
type LaneName = 'publish' | 'live' | 'ingress' | 'media';
const LANES: readonly LaneName[] = ['publish', 'live', 'ingress', 'media'];
type Kind = 'outbox' | 'live' | 'receive' | 'compare' | 'fetch' | 'repair' | 'media-repair' | 'media-fetch' | 'inbox' | 'look';
type Actual = LiveLane & { mediaHolds?(revision: string): readonly MediaQueueHold[]; repairLocks?(answered: Set<string>): Promise<boolean> };
/** How long the live lane's last reading of the family's facts counts: three of its five-minute rounds. After that (a computer that slept, say) keys wait for the next (spec 04 §5). */
const FACTS_FRESH_SEC = 15 * 60;
interface State {
  ports: RuntimeOutboxLeasePorts;
  closed: boolean;
  /** Settings "stop": the publish lane stays down until request() or the record leaves mode 2. */
  halted: boolean;
  /** The origin network lock is held elsewhere; waiting for it. */
  busy: boolean;
  /** request() was called (needed only when the lease is not automatic). */
  requested: boolean;
  /** Cached by attempt(): the publish lane should run (status reads no providers). */
  wanted: boolean;
  /** Cached by attempt(): the live lane should run. */
  liveWanted: boolean;
  /** request() arrived while a stop was retiring: applied once the stop has finished. */
  resume: boolean;
  /** When a server last accepted something for this lease (seconds), for the panel's last sync. */
  lastSyncAtSec: number | null;
  /** The shared sync pool failed (uncertain Worker cleanup): network work is held until the next trigger (Sync now, visible,
   * online or a new accepted record), which starts a fresh pool. Unlike `held` this does not last for good. */
  poolHeld: boolean;
  poolRecord: string | null;
  /** Dropped pools in a row whose Worker's native termination failed, this session (spec 05 §6). A termination that succeeds sets it back to 0. */
  failedTerminations: number;
  /** One function per lease, so the pool keeps one per lease however many views it hands out. */
  terminated(clean: boolean): void;
  /** The live lane's per-relay state and catch-up/repair times (spec 05 §6). */
  relays: Map<string, LiveRelayState>;
  lastCatchUpAtSec: number | null;
  /** What the live lane last said of the family's facts (`factsRead`); it counts only while that lane runs, so a pause or a return is a gap. */
  factsRead: { readonly owner: Owner; readonly atSec: number; readonly atMs: number; readonly behind: ReadonlySet<string>; readonly part: readonly string[] } | null;
  /** `familyRead` said no since: whoever asked looks again at the next yes. */
  askedInVain: boolean;
  /** Spec 05 §6 (task 12a): per relay, the last finished catch-up read and whether it is paged (this session). */
  checks: Map<string, { checkedAtSec: number | null; paged: boolean; noNotices: boolean }>;
  lastRepairAtSec: number | null;
  /** The weekly repair's root locks (spec 05 §6): when every relay had last answered for each, what has been answered for since, and whether the publish lane is at it. */
  lastLockRepairAtSec: number | null;
  locksAnswered: Set<string>;
  repairingLocks: boolean;
  /** The publish lane's gift-wrap staging blocker for the panel (spec 05 §5). */
  wrapBlocker: 'record-too-large' | null;
  /** A rotation's keys may not have reached the family's devices (04 §6), for the panel. */
  keysWaiting: KeysWaiting | null;
  /** Keys sent to this device it could not take in, for its own size (05 §6): the live lane's to say, as `keysWaiting` is the publish lane's. For the panel. */
  keysRefused: KeysRefused | null;
  /** Every configured relay asks an identity connection for AUTH (spec 05 §6), for the panel. */
  identityRefused: boolean;
  /** The identity inbox's "Opening {opened} of {total}" while it opens wraps through the signer (spec 05 §6). */
  inbox: { opened: number; total: number } | null;
  /** Messages waiting there until the person presses to have them opened (05 §5). */
  messagesWaiting: number;
  /** The devices whose keys are held back here (04 §5): the live lane's to say. */
  keysHeld: readonly string[];
  /** This device's own keys wait until the family's facts are read (04 §5): the publish lane's to say. */
  ownKeysWait: boolean;
  /** Some keys are left out of what this device sends, as a device takes 256 of a tier (04 §5): the publish lane's to say. */
  keysLeftOut: boolean;
  /** Keys or copies for other devices that this one can send aren't on enough relays yet (05 §5): the publish lane's to say. */
  wrapsUnsent: boolean;
  /** The identity inbox's wires of wraps the signer gave no answer for (`IdentityInboxPorts.kept`), kept for this lease's life. */
  kept: Map<string, string>;
  reading: RestoreReading | null;
  readers: Set<() => void>;
  /** Configured relays covered by the last finished catch-up pass (complete or not); the repair pass waits for one. */
  caughtUpRelays: number;
  owners: Set<Owner>;
  entries: Set<object>;
  offEnv: (() => void) | null;
  lifetime: Deferred | null;
  closing: Deferred | null;
  stopping: Deferred | null;
  status: SyncTransportStatus;
  statusKey: string;
  emission: number;
  listeners: Set<(status: SyncTransportStatus) => void>;
}
interface Owner {
  state: State;
  lane: LaneName;
  kind: Kind;
  /** Waiting in acquireNetwork for the coordinator's origin lock. */
  waiting: { resolve(held: Held): void; reject(cause: unknown): void } | null;
  /** Holds a facade of the origin lock (released by the owner after its physical drain). */
  holding: boolean;
  core: Fathom | null;
  actual: Actual;
  started: boolean;
  retiring: Deferred | null;
}
interface Network { state: State; held: Held; users: number }
const standing = (kind: Kind): boolean => kind === 'outbox' || kind === 'live';
interface Acquisition { state: State; abort: AbortController; done: Promise<void> }

const abortError = (message: string): Error => Object.assign(Error(message), { name: 'AbortError' });
/** Spec 05 §6: a Worker whose termination failed may keep the pool's whole budget of four sockets. Automatic starts leave at most two of them behind in a row, so at
 * most eight sockets, twice one pool's budget; a termination that succeeds starts the count again, so one odd failure never adds to another. After that only Sync now starts a Worker. */
const FAILED_TERMINATION_LIMIT = 2;

/** One origin network lease per Runtime, shared by the profiles/Core versions it opens.
 * The selected lease publishes automatically while its record is mode 2, the tab is the
 * writer, visible and online; explicit operations queue in their lane. */
export function createRuntimeOutboxCoordinator() {
  const states = new WeakMap<RuntimeOutboxLease, State>(), observed = new Set<State>(), watched = new Set<State>();
  const running: Record<LaneName, Owner | null> = { publish: null, live: null, ingress: null, media: null };
  const queues: Record<LaneName, Owner[]> = { publish: [], live: [], ingress: [], media: [] };
  let selected: State | null = null, networkRecord: Network | null = null, acquiring: Acquisition | null = null;
  let releasing: { state: State; promise: Promise<void> } | null = null;
  let suspended = false, suspending: Deferred | null = null;
  let held = false, failure: unknown, driving = false, again = false, scheduled = false;
  const report = (state: State, error: unknown): void => { try { state.ports.onError?.call(undefined, error); } catch { /* Reporting grants no authority. */ } };
  const receiveOnly = (state: State): boolean => state.ports.receiveOnly?.() === true;
  const usable = (state: State): boolean => !held && !suspended && selected === state && !state.closed;
  const keepsFailing = (state: State): boolean => state.failedTerminations >= FAILED_TERMINATION_LIMIT;
  /** An owner may act only while it is its lane's running owner of the selected lease. */
  const liveOwner = (owner: Owner): boolean => usable(owner.state) && !owner.retiring && running[owner.lane] === owner;
  const networked = (owner: Owner): boolean => !owner.retiring && (standing(owner.kind) || owner.holding || owner.waiting !== null);
  const mine = (state: State): Owner[] => LANES.map(name => running[name]).filter((owner): owner is Owner => owner?.state === state);
  const lane = (state: State, name: 'ingress' | 'media'): SyncLaneState =>
    running[name]?.state === state && !running[name]!.retiring ? 'running' : queues[name].some(owner => owner.state === state) ? 'queued' : 'idle';
  function network(state: State): SyncNetworkState {
    if (held || state.poolHeld) return 'held';
    if (state.busy) return 'busy';
    const owners = mine(state);
    if (networkRecord?.state === state && owners.some(networked)) return 'running';
    const wanted = selected === state && (state.wanted || state.liveWanted) || lane(state, 'ingress') !== 'idle' || lane(state, 'media') !== 'idle';
    if (state.stopping || !wanted && owners.length > 0) return 'stopping';
    return wanted ? 'waiting' : 'off';
  }
  /** Local intent and physical ownership per lane; no connectivity or delivery claim. Reads no providers. */
  const status = (state: State): SyncTransportStatus => state.closed
    ? Object.freeze({ network: held ? 'held' as const : 'off' as const, publish: 'off' as const, live: 'off' as const, ingress: 'idle' as const, media: 'idle' as const, lastSyncAtSec: state.lastSyncAtSec, poolFailed: false, poolKeepsFailing: false, relays: [], lastCatchUpAtSec: state.lastCatchUpAtSec, checks: checksOf(state), wrapBlocker: state.wrapBlocker, keysWaiting: state.keysWaiting, keysRefused: state.keysRefused, identityRefused: state.identityRefused, inbox: null })
    : Object.freeze({
      network: network(state),
      publish: state.halted ? 'stopped' as const : selected === state && state.wanted ? 'on' as const : 'off' as const,
      live: running.live?.state === state && !running.live.retiring ? 'on' as const : 'off' as const,
      ingress: lane(state, 'ingress'), media: lane(state, 'media'), lastSyncAtSec: state.lastSyncAtSec, poolFailed: !held && state.poolHeld, poolKeepsFailing: !held && state.poolHeld && keepsFailing(state),
      relays: Object.freeze([...state.relays].map(([endpoint, value]) => Object.freeze({ endpoint, state: value }))), lastCatchUpAtSec: state.lastCatchUpAtSec, checks: checksOf(state),
      wrapBlocker: state.wrapBlocker, keysWaiting: state.keysWaiting, keysRefused: state.keysRefused, identityRefused: state.identityRefused, inbox: state.inbox,
      ...(state.keysHeld.length ? { keysHeld: state.keysHeld } : {}), ...(state.ownKeysWait ? { ownKeysWait: true as const } : {}), ...(state.keysLeftOut ? { keysLeftOut: true as const } : {}), ...(state.wrapsUnsent ? { wrapsUnsent: true as const } : {}),
      ...(state.messagesWaiting ? { messagesWaiting: state.messagesWaiting } : {}),
      ...(state.factsRead?.behind.size ? { readingDevices: Object.freeze([...state.factsRead.behind].sort()) } : {}), ...(state.factsRead?.part.length ? { partDevices: state.factsRead.part } : {}),
    });
  const keyOf = (value: SyncTransportStatus): string => `${value.network}|${value.wrapsUnsent === true}|${value.publish}|${value.live}|${value.ingress}|${value.media}|${value.lastSyncAtSec}|${value.poolFailed}|${value.poolKeepsFailing}|${value.lastCatchUpAtSec}|${value.wrapBlocker}|${value.keysWaiting}|${value.keysRefused}|${value.identityRefused}|${value.inbox ? `${value.inbox.opened}/${value.inbox.total}` : ''}|${value.relays.map(relay => relay.endpoint + '=' + relay.state).join(',')}|${value.checks.map(check => `${check.endpoint}=${check.checkedAtSec}/${check.paged}/${check.noNotices === true}`).join(',')}|${value.readingDevices?.join(',') ?? ''}|${value.partDevices?.join(',') ?? ''}|${value.messagesWaiting ?? 0}|${value.keysHeld?.join(',') ?? ''}|${value.ownKeysWait === true}|${value.keysLeftOut === true}`;
  function checksOf(state: State): readonly RelayCheck[] {
    return Object.freeze([...state.checks].map(([endpoint, value]) => Object.freeze({ endpoint, checkedAtSec: value.checkedAtSec, paged: value.paged, ...(value.noNotices ? { noNotices: true as const } : {}) })));
  }
  /** Every view on the shared pool reports a poisoned pool to its lease (spec 05 §6). */
  function watching(state: State, attachment: OutboxTransportAttachment): OutboxTransportAttachment {
    return Object.freeze({ ...attachment, poisoned: () => poolFailed(state), terminated: state.terminated });
  }
  function poolFailed(state: State): void {
    if (state.closed || state.poolHeld) return;
    let record: string | null = null;
    try { record = current(state)?.snapshot()?.ledger.record.eventId ?? null; } catch { /* The next record change still recovers. */ }
    state.poolHeld = true; state.poolRecord = record;
    // Nothing is known about the relays now: the panel must not go on saying connected once a trigger has the network running again and before this lane has retired (spec 05 §6).
    state.relays.clear(); state.caughtUpRelays = 0;
    report(state, Error('sync pool failed'));
    drive();
  }
  /** A trigger (Sync now, visible, online) clears a pool failure; the next load starts a fresh Worker. */
  function recover(state: State): void { if (state.poolHeld) { state.poolHeld = false; state.poolRecord = null; } }
  /** An automatic trigger (visible, online, a new accepted record) stops recovering once terminations keep failing: only Sync now then starts a Worker (spec 05 §6). */
  function recoverAutomatically(state: State): void { if (!keepsFailing(state)) recover(state); }
  /** The pool tells every lease that used it how each native termination went, also once its last view has closed. */
  function terminated(state: State, clean: boolean): void {
    if (state.closed) return;
    if (clean) { if (state.failedTerminations) { state.failedTerminations = 0; publish(); } return; }
    state.failedTerminations++;
    if (selected === state) poolFailed(state);
    publish();
  }
  function publish(): void {
    for (const state of [...watched]) {
      const next = status(state), key = keyOf(next);
      if (state.statusKey === key) continue;
      state.status = next; state.statusKey = key;
      const emission = ++state.emission;
      for (const listener of [...state.listeners]) {
        if (state.emission !== emission) break;
        if (!state.listeners.has(listener)) continue;
        try { listener(next); } catch { /* A view grants no authority over cleanup. */ }
      }
    }
  }
  const networkSettled = (state: State): boolean => networkRecord?.state !== state && releasing?.state !== state && acquiring?.state !== state;
  function finishCoordinator(): void {
    if (!suspending) return;
    if (held) { suspending.reject(failure); suspending = null; return; }
    if (LANES.some(name => running[name] || queues[name].length) || networkRecord || releasing || acquiring) return;
    suspending.resolve(); suspending = null;
  }
  function finish(state: State): void {
    if (held) {
      state.closing?.reject(failure); state.stopping?.reject(failure); state.lifetime?.reject(failure); observed.delete(state);
      finishCoordinator(); return;
    }
    if (state.entries.size) return;
    // A stop joins its publish owner and any release it caused; other lanes keep the lock.
    if (state.stopping && running.publish?.state !== state && releasing?.state !== state && !(acquiring?.state === state && acquiring.abort.signal.aborted)) {
      state.stopping.resolve(); state.stopping = null;
      // A request made while the stop retired takes effect now.
      if (state.resume) { state.resume = false; state.halted = false; state.requested = true; if (selected === state) drive(); }
    }
    if (!state.owners.size && networkSettled(state)) {
      state.lifetime?.resolve(); state.lifetime = null; observed.delete(state);
      if (state.closed) state.closing?.resolve();
    }
    finishCoordinator();
  }
  function fail(state: State, error: unknown): void {
    if (!held) { held = true; failure = error; }
    report(state, error);
    // Uncertain cleanup holds the lock for good: every waiting, queued and running operation settles with a refusal.
    for (const name of LANES) {
      for (const queued of [...queues[name]]) void retire(queued);
      const owner = running[name];
      if (!owner) continue;
      const waiting = owner.waiting; owner.waiting = null;
      waiting?.reject(abortError('network held'));
      void retire(owner);
    }
    for (const value of [...observed]) finish(value);
    finish(state);
    publish();
  }
  function observe(state: State): void {
    if (state.lifetime) return;
    state.lifetime = deferred(); observed.add(state);
    // Lifetime and entry reservation exist before the observer getter/callback.
    const method = state.ports.observe;
    method?.call(undefined, state.lifetime.promise);
  }
  function current(state: State): Fathom | null {
    if (!usable(state)) return null;
    const method = state.ports.current;
    if (!usable(state)) return null;
    const value = method.call(undefined);
    return usable(state) ? value : null;
  }
  function retire(owner: Owner): Promise<void> {
    if (owner.retiring) return owner.retiring.promise;
    const done = deferred(); owner.retiring = done;
    const queue = queues[owner.lane], index = queue.indexOf(owner);
    if (index >= 0) queue.splice(index, 1);
    const waiting = owner.waiting; owner.waiting = null;
    waiting?.reject(abortError('network acquisition retired'));
    // Publish before actual close can abort/reenter selection or lease closure.
    let actual: Promise<void>;
    try { actual = owner.actual.close(); }
    catch (error) { fail(owner.state, error); done.reject(error); return done.promise; }
    void actual.then(() => {
      if (owner.kind === 'live') { owner.state.reading = null; owner.state.relays.clear(); owner.state.caughtUpRelays = 0; }
      if (running[owner.lane] === owner) running[owner.lane] = null;
      owner.state.owners.delete(owner);
      drive(); finish(owner.state); done.resolve(); publish();
    }, error => { fail(owner.state, error); done.reject(error); });
    publish();
    return done.promise;
  }
  /** Lane owners share the coordinator's one origin lock. A facade's release never releases the lock itself. */
  function grant(owner: Owner, record: Network): Held {
    record.users++; owner.holding = true; let released = false;
    return Object.freeze({ release() { if (!released) { released = true; record.users--; owner.holding = false; } } });
  }
  /** An owner asks for the network once it has checked its own permission; it waits while the coordinator takes the lock. */
  function facade(owner: Owner): Promise<Held> {
    if (!liveOwner(owner) || owner.waiting) return Promise.reject(abortError('network acquisition retired'));
    if (networkRecord?.state === owner.state) return Promise.resolve(grant(owner, networkRecord));
    const wait = deferred<Held>(); owner.waiting = { resolve: wait.resolve, reject: wait.reject };
    drive();
    return wait.promise;
  }
  function abortAcquisition(): void {
    const record = acquiring; if (!record) return;
    record.state.busy = false; record.abort.abort();
  }
  function ensureNetwork(state: State): void {
    if (networkRecord || held) return;
    if (acquiring) { if (acquiring.state !== state) abortAcquisition(); return; }
    if (releasing) return; // The settled release drives again.
    const method = state.ports.acquireNetwork;
    if (!usable(state)) return; // The provider getter retired this lease.
    // A standalone coordinator has no origin claim; the actual Runtime always supplies its native Locks binding.
    if (!method) { networkRecord = { state, held: { release() {} }, users: 0 }; return; }
    const abort = new AbortController(), body = deferred();
    const record: Acquisition = { state, abort, done: body.promise };
    acquiring = record;
    const stale = (): boolean => acquiring !== record || abort.signal.aborted;
    let retry = true;
    void (async () => {
      try {
        let value = await method.call(undefined);
        if (stale()) { if (value) await value.release(); return; }
        if (!value) {
          state.busy = true; publish();
          const hold = state.ports.holdNetwork;
          if (!hold) { retry = false; return; } // Retried on the next visible/online/focus/record trigger.
          // One queued request in the browser's lock queue: once granted it is kept, so waiting roots never race each other.
          value = await hold.call(undefined, abort.signal);
          if (stale()) { await value.release(); return; }
        }
        state.busy = false; networkRecord = { state, held: value, users: 0 };
      } catch (error) {
        // A lease retired while acquiring (its signal, or a provider getter that closed it) is not a failure.
        if (!((abort.signal.aborted || !usable(state)) && (error as { name?: unknown } | null)?.name === 'AbortError')) fail(state, error);
      } finally {
        if (acquiring === record) acquiring = null;
        if (abort.signal.aborted) state.busy = false;
        body.resolve(); finish(state); publish(); if (retry) drive();
      }
    })();
  }
  /** Release the origin lock once no owner (running or retiring) and no facade remains. */
  function release(): void {
    abortAcquisition();
    const record = networkRecord;
    // Standing owners (publish, live) and any waiting owner keep the lock; other owners hold facades until their physical drain.
    if (!record || held || record.users > 0 || LANES.some(name => running[name] && (standing(running[name]!.kind) || running[name]!.waiting))) return;
    // A poisoned pool's Worker may still have sockets: the selected lease keeps the lock until it recovers into a fresh pool (which then
    // holds it as usual). Closing the lease, private setup or selecting another lease still releases it (spec 05 §6).
    if (record.state.poolHeld && usable(record.state)) return;
    networkRecord = null;
    let actual: Promise<void>;
    try { actual = Promise.resolve(record.held.release()); }
    catch (error) { fail(record.state, error); return; }
    const settled = actual.then(() => {
      if (releasing?.promise === settled) releasing = null;
      finish(record.state); publish(); drive();
    }, error => { fail(record.state, error); });
    releasing = { state: record.state, promise: settled };
  }
  function dispatch(owner: Owner): void {
    queues[owner.lane].shift(); running[owner.lane] = owner; owner.started = true;
    try { owner.actual.start(); } catch (error) { fail(owner.state, error); void retire(owner); }
  }
  function synced(state: State): void {
    if (state.closed) return;
    const clock = state.ports.clock, now = clock.nowSeconds();
    if (Number.isSafeInteger(now) && now !== state.lastSyncAtSec) { state.lastSyncAtSec = now; publish(); }
  }
  /** The publish lane's transport view notes each accepted send for the panel's last sync. */
  function noting(state: State, transport: OutboxTransport & Partial<WrapTransport> & Partial<Pick<RemovalTransport, 'deleteBlob'>> & Partial<CalendarTransport>): OutboxTransport & Partial<WrapTransport> & Partial<Pick<RemovalTransport, 'deleteBlob'>> & Partial<CalendarTransport> {
    // The gift-wrap lane's owned channels pass through, so the panel's last sync notes a wrap a relay accepted too.
    const owned = (name: 'beginFactPublication' | 'beginIdentityPublication') => {
      const method = transport[name];
      return typeof method !== 'function' ? {} : { [name](input: Parameters<WrapTransport['beginFactPublication']>[0], signal: AbortSignal) {
        const operation = method.call(transport, input, signal);
        return { result: operation.result.then(outcome => { if (outcome.kind === 'accepted') synced(state); return outcome; }), settled: operation.settled };
      } };
    };
    // The removal half's Blossom delete passes through too (spec 05 §7): without it the lane reports the transport closed and no blob is ever deleted.
    const remove = transport.deleteBlob;
    // The calendar channel passes through as it is (spec 09 B.4): a private calendar publication is not family sync, so it never counts as the panel's last sync.
    const grant = transport.setCalendarGrants, protect = transport.protectCalendarKeys, calendar = transport.beginCalendarPublication, read = transport.readCalendar;
    return Object.freeze({ ...owned('beginFactPublication'), ...owned('beginIdentityPublication'),
      ...(typeof remove === 'function' ? { deleteBlob: (input: Parameters<NonNullable<RemovalTransport['deleteBlob']>>[0], signal: AbortSignal) => remove.call(transport, input, signal) } : {}),
      ...(typeof grant === 'function' ? { setCalendarGrants: (grants: Parameters<CalendarTransport['setCalendarGrants']>[0]) => grant.call(transport, grants) } : {}),
      ...(typeof protect === 'function' ? { protectCalendarKeys: (keys: Parameters<CalendarTransport['protectCalendarKeys']>[0]) => protect.call(transport, keys) } : {}),
      ...(typeof calendar === 'function' ? { beginCalendarPublication: (input: Parameters<CalendarTransport['beginCalendarPublication']>[0], signal: AbortSignal) => calendar.call(transport, input, signal) } : {}),
      ...(typeof read === 'function' ? { readCalendar: (input: Parameters<CalendarTransport['readCalendar']>[0], signal: AbortSignal) => read.call(transport, input, signal) } : {}),
      send(input: Parameters<OutboxTransport['send']>[0], signal: AbortSignal) {
        const method = transport.send;
        return method.call(transport, input, signal).then(outcome => { if (outcome.kind === 'accepted') synced(state); return outcome; });
      },
      pause() { const method = transport.pause; method.call(transport); },
      close() { const method = transport.close; return method.call(transport); },
      subscribeConnection(fn: Parameters<OutboxTransport['subscribeConnection']>[0]) { const method = transport.subscribeConnection; return method.call(transport, fn); },
    });
  }
  const runningMs = (state: State): number => state.ports.monotonic?.() ?? 0;
  /** Spec 04 §5, asked whenever a key is about to go: what the live lane last said of the family's facts still counts, by the wall clock and by the running one, and the notices of removals
   * are read as things stand now. `device`: and that one's own facts and notices came to their end. */
  function familyRead(state: State, device?: string): boolean {
    const read = state.factsRead;
    if (read !== null && liveOwner(read.owner) && state.ports.clock.nowSeconds() - read.atSec < FACTS_FRESH_SEC && (read.atSec === Number.MAX_SAFE_INTEGER || runningMs(state) - read.atMs < FACTS_FRESH_SEC * 1000)) {
      const notices = read.owner.actual.notices?.();
      if (!notices || notices.read) return device === undefined || !read.behind.has(device) && notices?.behind.includes(device) !== true;
    }
    state.askedInVain = true; return false;
  }
  /** Start a standing owner (publish or live) for the selected lease's current Core. */
  function startStanding(state: State, core: Fathom, name: 'publish' | 'live'): void {
    const clock = state.ports.clock, timers = state.ports.timers, env = state.ports.env;
    if (!usable(state) || current(state) !== core) return;
    let owner!: Owner;
    const live = () => liveOwner(owner) && current(state) === core;
    const load = (attachment: OutboxTransportAttachment): Promise<RuntimeNetworkTransport> => {
      if (!live()) return Promise.reject(abortError(`${name} session retired`));
      const method = state.ports.load;
      if (!live()) return Promise.reject(abortError(`${name} session retired`));
      return method.call(undefined, watching(state, attachment));
    };
    const shared = { core, current: () => liveOwner(owner) ? current(state) : null, clock, timers, env, acquireNetwork: () => facade(owner), onError: (error: unknown) => report(state, error) };
    let actual: Actual;
    if (name === 'publish') actual = createSessionOutboxLifecycle({ ...shared, load: attachment => load(attachment).then(transport => noting(state, transport)),
      wrapBlocked: reason => { if (!state.closed && state.wrapBlocker !== reason) { state.wrapBlocker = reason; publish(); } },
      ...(state.ports.live && state.ports.automatic === true ? { factsRead: () => familyRead(state), readingStill: (device: string) => !familyRead(state, device) } : {}),
      wrapsUnsent: some => { if (!state.closed && state.wrapsUnsent !== some) { state.wrapsUnsent = some; publish(); } },
      keysLeftOut: some => { if (!state.closed && state.keysLeftOut !== some) { state.keysLeftOut = some; publish(); } },
      ownKeysWait: waits => { if (!state.closed && state.ownKeysWait !== waits) { state.ownKeysWait = waits; publish(); } },
      keysWaiting: why => { if (!state.closed && state.keysWaiting !== why) { state.keysWaiting = why; publish(); } },
      identityRefused: refused => { if (!state.closed && state.identityRefused !== refused) { state.identityRefused = refused; publish(); } },
      farewell: () => wantsFarewell(state),
      farewellDone: done => { if (state.closed) return; try { state.ports.farewell?.done(done); } catch (error) { report(state, error); } if (done) drive(); } });
    else {
      const body = state.ports.live; if (!body || !usable(state)) return;
      const ingress = { discloseHeldFactIdsAndTimes: true, receiveMissingFactCiphertext: true } as const;
      try { actual = body.call(undefined, { ...shared, load, device: state.ports.device ?? '', synced: () => { if (liveOwner(owner)) synced(state); },
        catchUp(relayIndex, signal, named) {
          if (!liveOwner(owner) || signal.aborted) return Promise.resolve('skipped' as const);
          const operation = fetchMissingIn(state, ingress, relayIndex);
          const cancel = (): void => operation.cancel(); signal.addEventListener('abort', cancel, { once: true });
          // Caught up only when the comparison finished with agreement and the fetch of what was missing ended at EOSE:
          // a fetch that timed out, was refused or stopped at a bound still comes back `finished` and is not a catch-up.
          // Spec 05 §6: a fetch stopped at a bound (its 128 attempts, 16 MiB, the Worker's queue) leaves facts unread that the next comparison may never reach, when what
          // it spent them on is dropped again, so the relay is paged this pass, like a comparison past its own limits.
          return operation.result.then((result): CatchUpVerdict => {
            if (result.kind === 'finished') {
              // Spec 02 §2: a relay that named more than it then sent has not been read through.
              const short = result.progress.attempted < result.counts.need; if (short) named?.(result.counts.need);
              if (receiveOnly(state) && short) return result.receive?.stop.kind === 'bounded' ? 'partial' : 'incomplete';
              if (result.receive === null || result.receive.stop.kind === 'eose') return 'agreed';
              return result.receive.stop.kind === 'bounded' ? 'partial' : 'incomplete';
            }
            // Spec 05 §6: a comparison past its own limits (more differences than it can take, more held than it can name) pages the relay this pass, without the mark.
            if (result.kind === 'refused') return result.reason === 'scope-too-large' || result.reason === 'budget-exhausted' ? 'partial' : 'skipped';
            // spec 05 §6 (task 12a): a relay that refuses NIP-77, answers it with a protocol error or not at all is paged instead. A timeout after the relay
            // answered a NEG-MSG is a slow comparison, not a missing one: it does not run this pass, and the relay is not marked at once ('slow': the lane counts
            // them and pages the relay after three in a row).
            const stop = result.comparison.stop;
            if (stop.kind === 'refused' || stop.kind === 'error' && stop.code === 'protocol') return 'unsupported';
            if (stop.kind === 'error' && stop.code === 'timeout') return result.comparison.receivedFrames === 0 ? 'unsupported' : 'slow';
            return stop.kind === 'bounded' ? 'partial' : 'skipped';
          }).finally(() => signal.removeEventListener('abort', cancel));
        },
        ...(state.ports.pagingProgress ? { paging: { progress: state.ports.pagingProgress, page(relayIndex, window, observe, signal) {
          if (!liveOwner(owner) || signal.aborted) return Promise.resolve(null);
          const operation = receiveIn(state, { relayIndex, ...window }, observe);
          const cancel = (): void => operation.cancel(); signal.addEventListener('abort', cancel, { once: true });
          return operation.result.then(result => result.kind === 'finished' ? pageStop(result.summary.stop) : null)
            .finally(() => signal.removeEventListener('abort', cancel));
        } } satisfies LiveLanePorts['paging'] } : {}),
        ...(state.ports.identityHooks ? { inbox(signal: AbortSignal, pressed?: boolean) {
          if (!liveOwner(owner) || signal.aborted) return Promise.resolve(false);
          let look: InboxLook | null = null;
          const operation = inboxIn(state, core, pressed === true, value => { look = value; if (liveOwner(owner) && state.messagesWaiting !== value.quiet) { state.messagesWaiting = value.quiet; publish(); } });
          const cancel = (): void => operation.cancel(); signal.addEventListener('abort', cancel, { once: true });
          return operation.result.then((result): boolean | RestoreInbox => {
            const ended = result.kind === 'finished' && result.stopped === null;
            if (!receiveOnly(state)) { if (ended && look?.read && liveOwner(owner)) state.ports.inboxRead?.(); return ended; }
            if (result.kind !== 'finished') return false;
            return { opened: !ended || look?.held ? false : result.opened > 0 && result.remaining > 0 ? 'more' : true, unread: look?.unread ?? [], reading: look?.reading ?? [] };
          }).finally(() => signal.removeEventListener('abort', cancel));
        } } : {}),
        receiveOnly: () => receiveOnly(state),
        readThrough(reading) { if (!liveOwner(owner)) return; state.reading = reading; for (const fn of [...state.readers]) { try { fn(); } catch (error) { report(state, error); } } },
        factsRead(atSec, behind = [], part = []) {
          if (!liveOwner(owner)) return;
          const before = state.factsRead;
          const fewer = before !== null && [...before.behind].some(device => !behind.includes(device)), other = fewer || behind.some(device => !before?.behind.has(device)) || part.join() !== (before?.part.join() ?? '');
          state.factsRead = atSec === null ? null : { owner, atSec, atMs: runningMs(state), behind: new Set(behind), part }; if (other) publish();
          // The keys that waited for it go now.
          const publisher = running.publish; if (atSec !== null && (state.askedInVain || fewer)) { state.askedInVain = false; if (publisher?.state === state && !publisher.retiring) publisher.actual.changed(); }
        },
        caughtUp(complete, relays) {
          if (!liveOwner(owner)) return;
          state.caughtUpRelays = relays;
          const now = state.ports.clock.nowSeconds(); if (complete && Number.isSafeInteger(now)) { state.lastCatchUpAtSec = now; publish(); }
        },
        keysHeld(devices) { if (liveOwner(owner) && state.keysHeld.join() !== devices.join()) { state.keysHeld = Object.freeze([...devices]); publish(); } },
        keysRefused(why) { if (liveOwner(owner) && state.keysRefused !== why) { state.keysRefused = why; publish(); } },
        relays(states) {
          if (!liveOwner(owner) || state.poolHeld) return;
          state.relays = new Map(states); publish();
        },
        checked(endpoint, check, configured) {
          if (!liveOwner(owner)) return;
          for (const known of [...state.checks.keys()]) if (!configured.includes(known)) state.checks.delete(known);
          state.checks.set(endpoint, { checkedAtSec: check.checkedAtSec ?? state.checks.get(endpoint)?.checkedAtSec ?? null, paged: check.paged, noNotices: check.noNotices === true }); publish();
        } }); }
      catch (error) { fail(state, error); return; }
    }
    owner = { state, lane: name, kind: name === 'publish' ? 'outbox' : 'live', core, actual, started: true, retiring: null, waiting: null, holding: false };
    running[name] = owner; state.owners.add(owner); observe(state);
    if (!live()) { void retire(owner); return; }
    try { actual.start(); } catch (error) { fail(state, error); void retire(owner); }
  }
  function attempt(): void {
    if (held) return;
    const state = selected;
    // Owners of another (or closed/stopped) lease retire; their queued operations are refused.
    for (const name of LANES) {
      const owner = running[name];
      // A held pool refuses the rest of its lease's work too, so none of it reaches the kept lock and starts a Worker: only a trigger does (spec 05 §6).
      if (owner && !owner.retiring && (!usable(owner.state) || owner.state.poolHeld || name === 'publish' && owner.state.halted)) void retire(owner);
      for (const queued of [...queues[name]]) if (!usable(queued.state) || queued.state.poolHeld) void retire(queued);
    }
    if (!state || !usable(state)) { if (state) { state.wanted = false; state.liveWanted = false; } release(); return; }
    // An admission in progress (observer callbacks may reenter) drives again when it has finished.
    if (state.entries.size) return;
    // Explicit operations start in admission order once their lane is free: each checks its own
    // permission, environment and Core before asking for the network.
    for (const name of LANES) if (!running[name] && queues[name][0] && usable(state) && !state.poolHeld) dispatch(queues[name][0]);
    if (!usable(state)) return;
    // An idle lease with nothing to start reads no provider.
    if (state.ports.automatic !== true && !state.requested && !mine(state).some(networked)) { state.wanted = false; state.liveWanted = false; state.busy = false; release(); return; }
    watchEnv(state);
    const core = current(state);
    let ready = false, mode: number | undefined;
    if (core) {
      const writable = core.writable, env = state.ports.env, snapshot = core.snapshot();
      mode = snapshot?.ledger.record.storage.mode;
      if (state.poolHeld && snapshot && snapshot.ledger.record.eventId !== state.poolRecord) recoverAutomatically(state);
      ready = writable && env.visible() && env.online() && !state.poolHeld;
    }
    if (!usable(state)) return;
    // A stop lasts until the accepted record leaves mode 2; a Core without a snapshot yet (opening) does not clear it.
    if (mode !== undefined && mode !== 2) state.halted = false;
    const synchronising = !!core && mode === 2 && core.writable;
    const farewell = !!core && mode === 1 && core.writable && wantsFarewell(state);
    // A look may take a version that turns sync on and a later one that turns it off again: the lanes wait until it has taken them all.
    const looking = running.ingress?.state === state && running.ingress.kind === 'look';
    state.wanted = (synchronising || farewell) && !looking && !receiveOnly(state) && !state.halted && (state.ports.automatic === true || state.requested);
    state.liveWanted = synchronising && !looking && state.ports.automatic === true && !!state.ports.live;
    for (const [name, wanted] of [['publish', state.wanted], ['live', state.liveWanted]] as const) {
      const owner = running[name];
      if (owner && !owner.retiring && (!ready || !wanted || owner.core !== core)) void retire(owner);
    }
    for (const name of LANES) {
      const owner = running[name];
      if (!owner || owner.retiring || owner.state !== state) continue;
      // Hidden, offline or read-only pauses network work; it resumes only by a fresh start.
      if (networked(owner) && !ready) void retire(owner);
      else owner.actual.changed();
    }
    const needed = ready && (state.wanted || state.liveWanted || mine(state).some(networked));
    if (!needed) { state.busy = false; release(); return; }
    // A new lease waits for every owner of the previous one to retire physically.
    if (LANES.some(name => running[name] && running[name]!.state !== state)) return;
    if (networkRecord && networkRecord.state !== state) { release(); return; } // Its settled release drives again.
    ensureNetwork(state);
    const record = networkRecord as Network | null;
    if (record?.state !== state) return;
    for (const name of LANES) {
      const owner = running[name], waiting = owner?.waiting;
      if (owner && waiting && liveOwner(owner)) { owner.waiting = null; waiting.resolve(grant(owner, record)); }
    }
    if (state.wanted && !running.publish) startStanding(state, core!, 'publish');
    if (state.liveWanted && !running.live) startStanding(state, core!, 'live');
  }
  function wantsFarewell(state: State): boolean {
    try { return state.ports.farewell?.wanted() === true; } catch (error) { report(state, error); return false; }
  }
  function drive(): void {
    if (driving) { again = true; return; }
    driving = true;
    try { attempt(); }
    catch (error) { if (selected) fail(selected, error); }
    finally {
      driving = false;
      publish();
      if (again && !scheduled && !held) {
        again = false; scheduled = true;
        void Promise.resolve().then(() => { scheduled = false; drive(); });
      }
    }
  }
  function watchEnv(state: State | null): void {
    if (!state || state.offEnv) return;
    const env = state.ports.env;
    state.offEnv = env.subscribe(event => { if (event === 'hidden') { const core = current(state); if (core) appHidden(core); } if (event === 'visible' || event === 'online') recoverAutomatically(state); if (selected === state) drive(); });
  }
  function unwatchEnv(state: State | null): void {
    const off = state?.offEnv; if (!state || !off) return;
    state.offEnv = null;
    try { off(); } catch (error) { report(state, error); }
  }
  function stop(state: State): Promise<void> {
    if (state.closed) return state.closing!.promise;
    state.halted = true; state.requested = false; state.resume = false;
    state.stopping ??= deferred();
    const stopped = state.stopping.promise;
    // Reserve before actual close or observers can reenter. Another lease's owners are neither inspected nor retired.
    if (running.publish?.state === state) void retire(running.publish);
    if (selected === state) drive();
    finish(state); publish();
    return stopped;
  }
  /** Reserve an explicit operation in its lane. It starts when the lane is free; network work then waits for the lock in acquireNetwork. */
  function admit<Operation extends { readonly result: Promise<unknown>; readonly settled: Promise<void>; cancel(): void }>(state: State, lane: LaneName, kind: Kind,
    refused: (reason: 'closed' | 'busy') => Operation, build: (owner: Owner, active: () => boolean) => { actual: Actual; operation: Operation }): Operation {
    // Uncertain physical cleanup (held) is busy for good; a closed, unselected or suspended lease is closed.
    if (!usable(state)) return refused(held ? 'busy' : 'closed');
    // A held pool: only a trigger starts a fresh Worker, so this work is refused and its caller's next round or request runs it after one (spec 05 §6).
    if (state.poolHeld) return refused('busy');
    // Spec 01 §4: while a restore is finishing nothing is sent and no media moves.
    if (receiveOnly(state) && (lane === 'media' || kind === 'repair')) return refused('closed');
    const entry = {}; state.entries.add(entry);
    const owner: Owner = { state, lane, kind, core: null, actual: null as unknown as Actual, started: false, retiring: null, waiting: null, holding: false };
    const active = (): boolean => liveOwner(owner);
    const settled = deferred();
    try {
      const built = build(owner, active);
      owner.actual = built.actual;
      const operation = built.operation;
      state.owners.add(owner); queues[lane].push(owner);
      void operation.settled.then(() => {
        void retire(owner).then(settled.resolve, settled.reject);
      }, error => { fail(state, error); void retire(owner); settled.reject(error); });
      observe(state); publish();
      return Object.freeze({ result: operation.result, settled: settled.promise, cancel: operation.cancel }) as unknown as Operation;
    } catch (error) {
      fail(state, error); if (owner.actual) void retire(owner);
      return refused('busy');
    } finally { state.entries.delete(entry); drive(); finish(state); }
  }
  const owned = (state: State, active: () => boolean) => ({
    current(): Fathom | null {
      if (!active()) return null;
      const method = state.ports.current;
      if (!active()) return null;
      const core = method.call(undefined);
      return active() ? core : null;
    },
  });
    /** One finite receive on the ingress lane: an explicit one, or (spec 05 §6, task 12a) one page of the paged catch-up with its window and a look at its wires. */
    function receiveIn(state: State, options?: RuntimeFiniteReceivePorts['options'], observe?: RuntimeFiniteReceivePorts['observe']): ExplicitFiniteReceiveOperation {
      return admit(state, 'ingress', 'receive', reason => Object.freeze({
        result: Promise.resolve({ kind: 'refused' as const, reason, progress: { attempted: 0, attemptedBytes: 0, admitted: 0, dropped: 0 } }),
        settled: Promise.resolve(), cancel() {},
      }), (owner, active) => {
        const actual = createRuntimeFiniteReceive({
          ...owned(state, active), active,
          clock: () => state.ports.clock, timers: () => state.ports.timers, environment: () => state.ports.env,
          acquireNetwork: () => facade(owner),
          load(attachment) {
            if (!active()) return Promise.reject(Error('receive session retired'));
            const method = state.ports.load;
            if (!active()) return Promise.reject(Error('receive session retired'));
            return method.call(undefined, watching(state, attachment));
          },
          retiring() { void retire(owner); }, onError: error => report(state, error),
          ...(options ? { options, reading: true as const } : {}), ...(observe ? { observe } : {}),
        });
        return { actual, operation: actual.operation };
      });
    }
    function fetchMissingIn(state: State, options: MissingFactFetchOptions, relayIndex?: number): ExplicitMissingFactFetchOperation {
      return admit(state, 'ingress', 'fetch', reason => Object.freeze({
        result: Promise.resolve({ kind: 'refused' as const, reason, counts: { have: 0, need: 0 }, progress: { attempted: 0, attemptedBytes: 0, admitted: 0, dropped: 0 } }),
        settled: Promise.resolve(), cancel() {},
      }), (owner, active) => {
        const actual = createRuntimeMissingFacts({
          ...owned(state, active), active,
          clock: () => state.ports.clock, timers: () => state.ports.timers, environment: () => state.ports.env,
          acquireNetwork: () => facade(owner),
          load(attachment) {
            if (!active()) return Promise.reject(openingAborted());
            const method = state.ports.load;
            if (!active()) return Promise.reject(openingAborted());
            return method.call(undefined, watching(state, attachment));
          },
          retiring() { void retire(owner); }, onError: error => report(state, error),
          ...(relayIndex === undefined ? {} : { relayIndex, reading: true as const }),
        }, options);
        return { actual, operation: actual.operation };
      });
    }
    function repairIn(state: State, options: FactRepairOptions, relayIndex?: number): ExplicitFactRepairOperation {
      const result = (reason: 'closed' | 'busy' | 'cancelled' | 'permission-required' | 'storage-error' | 'no-family' | 'stale-scope'): ExplicitFactRepairResult => ({
        kind: 'refused', reason, counts: { have: 0, need: 0 }, progress: { selected: 0, prepared: 0, blocked: 0, attempted: 0, attemptedBytes: 0, accepted: 0, refused: 0, errors: 0, unavailable: 0, applied: 0, ignored: 0, receiptErrors: 0 },
      });
      return admit(state, 'ingress', 'repair', reason => Object.freeze({ result: Promise.resolve(result(reason)), settled: Promise.resolve(), cancel() {} }), (owner, active) => {
        const actual = createLazyRuntimeAction<typeof import('./runtime-fact-repair'), FactRepairOptions, ExplicitFactRepairResult>({
          ...owned(state, active), active, environment: () => state.ports.env,
          capture(input, current) { return captureFactRepairPermission(input, current) ? Object.freeze({ discloseHeldFactIdsAndTimes: true, publishMissingFactCiphertext: true }) : null; },
          load: loadRuntimeFactRepair,
          create(module, input, current, live, environment) {
            const create = module.createRuntimeFactRepair; if (!live()) return null;
            return create({
              current, active: live, environment,
              clock: () => state.ports.clock, timers: () => state.ports.timers,
              acquireNetwork: () => facade(owner),
              load(attachment) {
                if (!live()) return Promise.reject(openingAborted()); const method = state.ports.load;
                if (!live()) return Promise.reject(openingAborted()); return method.call(undefined, watching(state, attachment));
              }, retiring() { void retire(owner); }, onError: error => report(state, error),
              ...(relayIndex === undefined ? {} : { relayIndex }),
            }, input);
          }, refused: result, retiring() { void retire(owner); }, onError: error => report(state, error),
        }, options);
        return { actual, operation: actual.operation };
      });
    }
  /** Spec 05 §6 identity inbox: one pass on the ingress lane, loaded on first use. */
  function inboxIn(state: State, core: Fathom, quick = false, looked?: (look: InboxLook) => void): { readonly result: Promise<IdentityInboxResult>; readonly settled: Promise<void>; cancel(): void } {
    const refused = (reason: 'closed' | 'cancelled' | 'permission-required' | 'storage-error' | 'no-family' | 'stale-scope'): IdentityInboxResult => ({ kind: 'refused', reason });
    return admit(state, 'ingress', 'inbox', reason => Object.freeze({ result: Promise.resolve(refused(reason === 'busy' ? 'cancelled' : reason)), settled: Promise.resolve(), cancel() {} }), (owner, active) => {
      const actual = createLazyRuntimeAction<typeof import('./identity-inbox'), true, IdentityInboxResult>({
        ...owned(state, active), active, environment: () => state.ports.env,
        capture: () => true,
        load: () => import('./identity-inbox'),
        create(module, _input, current, live) {
          const create = module.createIdentityInbox; if (!live()) return null;
          const progress = state.ports.identityProgress;
          return create({
            current, clock: state.ports.clock, timers: state.ports.timers,
            acquireNetwork: () => facade(owner),
            load(attachment) {
              if (!live()) return Promise.reject(openingAborted()); const method = state.ports.load;
              if (!live()) return Promise.reject(openingAborted()); return method.call(undefined, watching(state, attachment));
            },
            ...(progress ? { progress } : {}),
            report(value) { if (!state.closed && JSON.stringify(state.inbox) !== JSON.stringify(value)) { state.inbox = value; publish(); } },
            hooks: receiveOnly(state) ? module.RECEIVE_ONLY_HOOKS : state.ports.identityHooks?.(core) ?? {},
            ...(state.ports.identitySigner ? { signer: state.ports.identitySigner } : {}),
            ...(state.ports.device ? { device: state.ports.device } : {}),
            kept: state.kept, ...(quick ? { quick } : {}), ...(looked ? { looked } : {}), ...(receiveOnly(state) ? { soon: true } : {}),
            onError: error => report(state, error),
          });
        },
        refused, retiring() { void retire(owner); }, onError: error => report(state, error),
      }, true);
      return { actual, operation: actual.operation };
    });
  }
  /** Spec 05 §1: one look, loaded at the press. Its own view of the pool asks the relays of the last version with sync on and no other. */
  function lookIn(state: State, codec: LookPorts['codec']): LookOperation {
    const refused: LookResult = { kind: 'refused', reason: 'not-now' };
    return admit(state, 'ingress', 'look', () => Object.freeze({ result: Promise.resolve(refused), settled: Promise.resolve(), cancel() {} }), (owner, active) => {
      const { current } = owned(state, active);
      let inner: ReturnType<typeof import('./look-for-sync').createLook> | null = null, answer!: (value: LookResult) => void, finish!: () => void, started = false, closed = false;
      const result = new Promise<LookResult>(yes => { answer = yes; }), settled = new Promise<void>(yes => { finish = yes; });
      const actual = {
        start() {
          if (started || closed) return; started = true;
          void import('./look-for-sync').then(module => {
            if (closed) { answer({ kind: 'stopped' }); return undefined; }
            inner = module.createLook({ current, device: state.ports.device ?? '', codec, clock: state.ports.clock, timers: state.ports.timers,
              acquireNetwork: () => facade(owner),
              load(attachment) { return active() ? state.ports.load(watching(state, attachment)) : Promise.reject(openingAborted()); },
              retiring() { void retire(owner); }, onError: error => report(state, error) });
            void inner.operation.result.then(answer); inner.start();
            return inner.operation.settled;
          }).catch(error => { report(state, error); answer({ kind: 'stopped' }); }).then(finish);
        },
        changed() { /* The versions it takes itself change the record. */ },
        close() { if (!closed) { closed = true; void inner?.close(); if (!started) { answer({ kind: 'stopped' }); finish(); } } return settled; },
      };
      return { actual, operation: { result, settled, cancel() { void retire(owner); } } };
    });
  }
  /** Spec 05 §6 weekly repair (decided here): after a catch-up pass has ended, at most every seven days per open profile,
   * re-publish to each configured relay the facts it lacks (fact repair on the ingress lane), and offer it again the root locks to guardians' identities it has
   * taken before (the publish lane: relays prune gift wraps, and no comparison covers them). Media repair stays per blob. */
  const REPAIR_EVERY_SEC = 7 * 24 * 3600;
  function repairLocksIfDue(state: State, now: number): void {
    const owner = running.publish;
    if (state.repairingLocks || state.lastLockRepairAtSec !== null && now - state.lastLockRepairAtSec < REPAIR_EVERY_SEC
      || owner?.state !== state || owner.retiring || !owner.actual.repairLocks) return;
    state.repairingLocks = true;
    // Unfinished (the lane stopped, a relay was down) it stays due, and goes on from what has been answered.
    void owner.actual.repairLocks(state.locksAnswered).then(all => {
      if (all) { state.lastLockRepairAtSec = now; state.locksAnswered.clear(); }
    }, error => report(state, error)).finally(() => { state.repairingLocks = false; });
  }
  function repairIfDue(state: State): void {
    if (!usable(state) || receiveOnly(state) || state.caughtUpRelays === 0 || running.live?.state !== state || running.live.retiring) return;
    const now = state.ports.clock.nowSeconds();
    if (Number.isSafeInteger(now)) repairLocksIfDue(state, now);
    if (!Number.isSafeInteger(now) || state.lastRepairAtSec !== null && now - state.lastRepairAtSec < REPAIR_EVERY_SEC) return;
    if (queues.ingress.some(owner => owner.state === state && owner.kind === 'repair') || running.ingress?.kind === 'repair') return;
    const options = { discloseHeldFactIdsAndTimes: true, publishMissingFactCiphertext: true } as const;
    const count = state.caughtUpRelays, results: Promise<ExplicitFactRepairResult>[] = [];
    for (let index = 0; index < count; index++) results.push(repairIn(state, options, index).result);
    // spec 05 §1: the relays a storage change left stay in repair for 30 days. They come after the configured relays (relay indices past them).
    const core = current(state);
    const previous = !core ? Promise.resolve([]) : Promise.resolve().then(() => core.outbox().read()).then(read => {
      if (!usable(state) || current(state) !== core) return [];
      const base = read.configuration.relays.length, extra = read.configuration.previous?.length ?? 0;
      return Promise.all(Array.from({ length: extra }, (_, index) => repairIn(state, options, base + index).result));
    });
    // The pass counts (and the next waits seven days) only when every relay's repair ran (`factRepairRan`). One that never did leaves it due for the next
    // scheduler round.
    void Promise.all([Promise.all(results), previous]).then(([configured, old]) => {
      const all = [...configured, ...old];
      if (state.closed || !all.every(factRepairRan)) return;
      state.lastRepairAtSec = state.lastRepairAtSec === null ? now : Math.max(state.lastRepairAtSec, now);
    }, error => report(state, error));
  }
  return Object.freeze({
    lease(ports: RuntimeOutboxLeasePorts): RuntimeOutboxLease {
      const state: State = { ports, closed: false, halted: false, busy: false, requested: false, wanted: false, liveWanted: false, resume: false, lastSyncAtSec: null, messagesWaiting: 0, keysHeld: [], ownKeysWait: false, keysLeftOut: false, wrapsUnsent: false, factsRead: null, askedInVain: false, poolHeld: false, poolRecord: null, failedTerminations: 0, terminated: clean => terminated(state, clean), relays: new Map(), lastCatchUpAtSec: null, checks: new Map(), lastRepairAtSec: null, lastLockRepairAtSec: null, locksAnswered: new Set(), repairingLocks: false, wrapBlocker: null, keysWaiting: null, keysRefused: null, identityRefused: false, inbox: null, kept: new Map(), reading: null, readers: new Set(), caughtUpRelays: 0,
        owners: new Set(), entries: new Set(), offEnv: null, lifetime: null, closing: null, stopping: null,
        status: null as unknown as SyncTransportStatus, statusKey: '', emission: 0, listeners: new Set() };
      state.status = status(state); state.statusKey = keyOf(state.status);
      const lease = Object.freeze({
        state: () => status(state),
        mediaHolds(revision: string) {
          const owner = running.publish;
          return owner?.state === state && owner.core === current(state) && liveOwner(owner)
            ? owner.actual.mediaHolds?.(revision) ?? [] : [];
        },
        subscribe(listener: (status: SyncTransportStatus) => void) {
          if (state.closed) { try { listener(status(state)); } catch { /* Isolate closed views. */ } return () => {}; }
          if (!state.listeners.size) { state.status = status(state); state.statusKey = keyOf(state.status); }
          state.listeners.add(listener); watched.add(state);
          try { listener(status(state)); } catch { /* Isolate initial views too. */ }
          return () => { state.listeners.delete(listener); if (!state.listeners.size) watched.delete(state); };
        },
        restoreReading() { return state.reading !== null && state.reading.record === current(state)?.snapshot()?.ledger.record.eventId ? state.reading : null; },
        subscribeRestoreReading(listener: () => void) { state.readers.add(listener); return () => { state.readers.delete(listener); }; },
        raiseKeysWaiting(why: KeysWaiting) {
          // A store that is too large may have been told already, about new devices only; what a removal raises says what the removed one can read too (04 §6).
          const next = state.keysWaiting === 'too-large' ? why : worseKeysWaiting(state.keysWaiting, why);
          if (!state.closed && state.keysWaiting !== next) { state.keysWaiting = next; publish(); }
        },
        request() {
          if (state.closed || held) return;
          recover(state);
          // A stop in progress finishes first; the request then takes effect.
          if (state.stopping) { state.resume = true; publish(); return; }
          state.halted = false; state.requested = true;
          for (const name of ['publish', 'live'] as const) {
            const owner = running[name];
            if (owner?.state !== state || owner.retiring) continue;
            if (name === 'publish') owner.actual.start(); // Idempotent manual trigger also releases the driver's temporary holds.
            else if (owner.actual.nudge) owner.actual.nudge();
            else owner.actual.changed();
          }
          publish(); if (selected === state) drive();
        },
        catchUpNow() {
          if (state.closed) return;
          const owner = running.live;
          if (owner?.state === state && !owner.retiring) { if (owner.actual.pressed) owner.actual.pressed(); else owner.actual.nudge?.(); }
        },
        receive(options?: RuntimeFiniteReceivePorts['options'], observe?: RuntimeFiniteReceivePorts['observe']): ExplicitFiniteReceiveOperation { return receiveIn(state, options, observe); },
        familyRead() { return { read: !(state.ports.live && state.ports.automatic === true) || familyRead(state), behind: [...(state.factsRead?.behind ?? [])], part: state.factsRead?.part ?? [] }; },
        compare(options: FactComparisonOptions): ExplicitFactComparisonOperation {
          return admit(state, 'ingress', 'compare', reason => Object.freeze({
            result: Promise.resolve({ kind: 'refused' as const, reason, counts: { have: 0, need: 0 } }),
            settled: Promise.resolve(), cancel() {},
          }), (owner, active) => {
            const actual = createRuntimeFactComparison({
              ...owned(state, active), active,
              clock: () => state.ports.clock, timers: () => state.ports.timers, environment: () => state.ports.env,
              acquireNetwork: () => facade(owner),
              load(attachment) {
                if (!active()) return Promise.reject(openingAborted());
                const method = state.ports.load;
                if (!active()) return Promise.reject(openingAborted());
                return method.call(undefined, watching(state, attachment));
              },
              retiring() { void retire(owner); }, onError: error => report(state, error),
            }, options);
            return { actual, operation: actual.operation };
          });
        },
        look(codec: LookPorts['codec']): LookOperation { return lookIn(state, codec); },
        fetchMissing(options: MissingFactFetchOptions): ExplicitMissingFactFetchOperation { return fetchMissingIn(state, options); },
        repair(options: FactRepairOptions, relay?: number): ExplicitFactRepairOperation { return repairIn(state, options, relay); },
        repairIfDue() { repairIfDue(state); },
        repairMedia(options: MediaRepairOptions): ExplicitMediaRepairOperation {
          const result = (reason: 'closed' | 'busy' | 'cancelled' | 'permission-required' | 'storage-error' | 'no-family' | 'stale-scope'): ExplicitMediaRepairResult => ({ kind: 'refused', reason, progress: emptyMediaRepairProgress() });
          return admit(state, 'media', 'media-repair', reason => Object.freeze({ result: Promise.resolve(result(reason)), settled: Promise.resolve(), cancel() {} }), (owner, active) => {
            const actual = createLazyRuntimeAction<typeof import('./runtime-media-repair'), MediaRepairOptions, ExplicitMediaRepairResult>({
              ...owned(state, active), active, environment: () => state.ports.env,
              capture: captureMediaRepairPermission, load: loadRuntimeMediaRepair,
              create(module, input, current, live, environment) {
                const create = module.createRuntimeMediaRepair; if (!live()) return null;
                return create({
                  current, active: live, environment,
                  clock: () => state.ports.clock, timers: () => state.ports.timers,
                  acquireNetwork: () => facade(owner),
                  load(attachment) {
                    if (!live()) return Promise.reject(openingAborted()); const method = state.ports.load;
                    if (!live()) return Promise.reject(openingAborted()); return method.call(undefined, watching(state, attachment));
                  }, retiring() { void retire(owner); }, onError: error => report(state, error),
                  mediaChoice(core) {
                    if (!live()) return false; const choice = state.ports.mediaChoice;
                    if (!live() || !choice) return false; const value = choice.call(undefined, core); return live() && value;
                  },
                }, input);
              }, refused: result, retiring() { void retire(owner); }, onError: error => report(state, error),
            }, options);
            return { actual, operation: actual.operation };
          });
        },
        fetchMedia(): Promise<MediaFetchResult> {
          const fetching = state.ports.mediaFetch;
          const result = (reason: MediaFetchRefusal): MediaFetchResult => ({ kind: 'refused', reason });
          if (!fetching) return Promise.resolve(result('closed'));
          const mine = (owner: Owner | null | undefined): boolean => owner?.state === state && owner.kind === 'media-fetch';
          if (queues.media.some(mine) || mine(running.media)) return Promise.resolve(result('cancelled'));
          return admit(state, 'media', 'media-fetch', reason => Object.freeze({ result: Promise.resolve(result(reason === 'busy' ? 'cancelled' : 'closed')), settled: Promise.resolve(), cancel() {} }), (owner, active) => {
            const actual = createLazyRuntimeAction<typeof import('./runtime-media-fetch'), true, MediaFetchResult>({
              ...owned(state, active), active, environment: () => state.ports.env,
              capture: () => true, load: loadRuntimeMediaFetch,
              create(module, _input, current, live) {
                const create = module.createRuntimeMediaFetch; if (!live()) return null;
                const codec = fetching.codec(); if (!codec || !live()) return null;
                return create({
                  current, active: live, clock: () => state.ports.clock, timers: () => state.ports.timers,
                  codec, mediaPolicy: fetching.mediaPolicy,
                  acquireNetwork: () => facade(owner),
                  load(attachment) {
                    if (!live()) return Promise.reject(openingAborted()); const method = state.ports.load;
                    if (!live()) return Promise.reject(openingAborted()); return method.call(undefined, watching(state, attachment));
                  },
                  missing: (core, limit) => fetching.missing(core, limit), arrived: hashes => fetching.arrived(hashes),
                  failed: hash => fetching.failed(hash), done: hash => fetching.done(hash),
                  retiring() { void retire(owner); }, onError: error => report(state, error),
                });
              }, refused: reason => result(reason), retiring() { void retire(owner); }, onError: error => report(state, error),
            }, true);
            return { actual, operation: actual.operation };
          }).result;
        },
        retireMediaRepair() {
          for (const owner of [...queues.media]) if (owner.state === state && owner.kind === 'media-repair') void retire(owner);
          const owner = running.media;
          return owner?.state === state && owner.kind === 'media-repair' ? retire(owner) : Promise.resolve();
        },
        changed() { if (!state.closed && selected === state) drive(); },
        stop: () => stop(state),
        close() {
          if (state.closing) return state.closing.promise;
          state.closing = deferred(); state.closed = true; state.wanted = false; state.liveWanted = false; state.busy = false; state.resume = false;
          if (selected === state) selected = null;
          unwatchEnv(state);
          try { state.ports.retireMedia?.(); } catch (error) { fail(state, error); }
          for (const owner of [...state.owners]) void retire(owner);
          drive(); finish(state); publish(); state.listeners.clear(); watched.delete(state); return state.closing.promise;
        },
      });
      states.set(lease, state); return lease;
    },
    /** Private Source boundary: stop every lane and release the origin lock, retaining ordinary Core. Stays stopped until resume(). */
    stop(): Promise<void> {
      suspended = true;
      suspending ??= deferred();
      const stopped = suspending.promise;
      const state = selected;
      // An automatic lease restarts on resume; an explicit request (non-automatic lease) must be made again.
      if (state) { state.wanted = false; state.liveWanted = false; state.requested = false; try { state.ports.retireMedia?.(); } catch (error) { fail(state, error); } }
      for (const name of LANES) {
        for (const owner of [...queues[name]]) void retire(owner);
        const owner = running[name]; if (owner) void retire(owner);
      }
      drive(); finishCoordinator(); publish();
      if (held) return Promise.reject(failure);
      return stopped;
    },
    /** The private ceremony has closed without renewing this Runtime: lanes restart on their own. */
    resume(): void {
      if (!suspended) return;
      suspended = false; drive();
    },
    select(lease: RuntimeOutboxLease | null): void {
      const next = lease === null ? null : states.get(lease);
      if (next === undefined) throw Error('outbox lease belongs to another Runtime');
      const value = next?.closed ? null : next;
      if (selected !== value) { unwatchEnv(selected); if (selected) { selected.wanted = false; selected.liveWanted = false; } }
      selected = value;
      drive();
    },
  });
}

export type RuntimeOutboxCoordinator = ReturnType<typeof createRuntimeOutboxCoordinator>;
