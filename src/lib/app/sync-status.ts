import type { TrustedOutboxSnapshot } from '../core/sync/outbox';
import type { KeysRefused, KeysWaiting } from './keys-waiting';
// The queue's view alone: every start of the app loads this file, and the index would bring every other view with it.
import { localQueueView, type LocalQueueView, type MediaQueueHold } from '../views/sync-queue';

/** Spec 05 §6 origin network lease: off (no lane wants it), waiting (wanted, but the tab is hidden, offline or read-only, or earlier work is
 * still finishing), busy (another tab or profile holds it), running (this profile holds it), stopping, held (cleanup could not finish). */
export type SyncNetworkState = 'off' | 'waiting' | 'busy' | 'running' | 'stopping' | 'held';
/** A queued lane: nothing to do, operations waiting their turn, or one running. */
export type SyncLaneState = 'idle' | 'queued' | 'running';
/** Spec 05 §6 per-relay live state: connected (both live subscriptions, facts and wraps, are open and the relay sent EOSE on each), waiting (subscribing, retrying
 * or not one of the live relays), refused (the relay refused the subscription or AUTH), unreachable (no connection). Never a completeness claim. */
export type LiveRelayState = 'connected' | 'waiting' | 'refused' | 'unreachable';
/** Spec 05 §6 (task 12a): per configured relay, when catch-up last finished reading it (agreement, or a paged sweep that reached its end), and whether it is read
 * by paging (no NIP-77), which never claims completeness. `noNotices`: it gave facts in ten passes and took no question for notices of removals (spec 04 §5), so another relay has to bring those. */
export interface RelayCheck { readonly endpoint: string; readonly checkedAtSec: number | null; readonly paged: boolean; readonly noNotices?: true }
/** Local intent and physical ownership per lane only; no connectivity or delivery claim. */
export interface SyncTransportStatus {
  readonly network: SyncNetworkState;
  /** on: publishing runs whenever the network allows; stopped: a Settings stop holds it until "Sync now"; off: not mode 2 or not the writer. */
  readonly publish: 'off' | 'on' | 'stopped';
  readonly live: 'off' | 'on';
  readonly ingress: SyncLaneState;
  readonly media: SyncLaneState;
  /** When a server last accepted something from this open profile (seconds); null until then. */
  readonly lastSyncAtSec: number | null;
  /** The shared sync pool failed and network work is held until Sync now (or the tab becomes visible or online, or a new
   * record is accepted) starts a fresh one. `network` is then 'held'; unlike other holds this one recovers. */
  readonly poolFailed: boolean;
  /** With `poolFailed`: native Worker termination keeps failing, so only Sync now starts a Worker (spec 05 §6). */
  readonly poolKeepsFailing: boolean;
  /** Per configured relay while the live lane runs (empty otherwise). */
  readonly relays: readonly { readonly endpoint: string; readonly state: LiveRelayState }[];
  /** When catch-up last reached every configured relay (seconds); null until then. Peer-reported agreement, not completeness. */
  readonly lastCatchUpAtSec: number | null;
  /** Spec 05 §6 (task 12a): per relay catch-up has visited this session, when it last finished reading it and whether it is paged ('partial': while any relay is
   * paged, the panel makes no claim about being caught up with every server). */
  readonly checks: readonly RelayCheck[];
  /** Spec 05 §5: the family record's envelope would exceed the publish limit, so it is not staged (other devices do not get this version from here). */
  readonly wrapBlocker: 'record-too-large' | null;
  /** Spec 04 §6: a rotation's keys may not have reached the family's devices, because this device's fan-out or publication is refused, and the removed device can still read what's written meanwhile. */
  readonly keysWaiting: KeysWaiting | null;
  /** Keys sent to this device that it could not take in because it holds too much (05 §6). */
  readonly keysRefused: KeysRefused | null;
  /** Spec 05 §5–6: every configured relay asks for AUTH before it takes a wrap addressed to a person, which identity connections never give, so new family keys
   * and other identity-addressed wraps cannot be sent from here. */
  readonly identityRefused: boolean;
  /** Spec 05 §6 identity inbox: while it opens wraps addressed to this person through the signer, how many of this pass's it has opened. */
  readonly inbox: { readonly opened: number; readonly total: number } | null;
  /** Spec 04 §5: the devices whose own facts are still being read while the others' are; they get none of this device's keys until then. Absent when there are none. */
  readonly readingDevices?: readonly string[];
  /** Spec 05 §6: the devices of which some of what they wrote in one second can't be had from the relays that were read; absent when there are none. */
  readonly partDevices?: readonly string[];
  /** Spec 05 §5: messages sealed for this person's identity that wait until they press to have them opened (`ProfileSession.openMessages`); absent when none do. */
  readonly messagesWaiting?: number;
  /** Spec 04 §5: the devices whose keys lie here unused beside different ones until one side is removed; absent when none do. */
  readonly keysHeld?: readonly string[];
  /** Spec 04 §5 "Facts before sending": this device's own keys wait until it has read what the family wrote; absent when they don't. */
  readonly ownKeysWait?: true;
  /** Spec 04 §5: a tier has more epochs than a device takes, so this one's deliveries leave some out; absent when they don't. */
  readonly keysLeftOut?: true;
  /** Spec 05 §5: keys or copies for other devices that this one can send aren't on enough relays yet; absent when there are none. */
  readonly wrapsUnsent?: true;
}
/** Whether some keys are still to come or to go (spec 04 §5): no screen says "up to date" or "caught up" meanwhile. */
export const keysAreOpen = (transport: SyncTransportStatus): boolean => (transport.keysHeld?.length ?? 0) > 0 || transport.keysRefused !== null || transport.ownKeysWait === true;

export const SYNC_TRANSPORT_OFF: SyncTransportStatus = Object.freeze({ network: 'off', publish: 'off', live: 'off', ingress: 'idle', media: 'idle', lastSyncAtSec: null, poolFailed: false, poolKeepsFailing: false, relays: [], lastCatchUpAtSec: null, checks: [], wrapBlocker: null, keysWaiting: null, keysRefused: null, identityRefused: false, inbox: null });

/** Metadata only. Viewing or refreshing this state never starts a transport. */
export type SyncStatusState =
  | { kind: 'loading' }
  | { kind: 'failed'; reason: 'local-status-unavailable' }
  | { kind: 'closed' }
  | {
      kind: 'ready';
      recordId: string;
      transport: SyncTransportStatus;
      mode: 1 | 2 | 3;
      queue: LocalQueueView;
      lastBatchAtSec: number | null;
      readOnly: boolean;
    };

/** Runtime-owned capabilities; these never leave the status reader for UI code. */
export interface SyncStatusSource {
  recordId(): string | null;
  readOnly(): boolean;
  read(): Promise<TrustedOutboxSnapshot>;
  mediaHolds?(revision: string): readonly MediaQueueHold[];
  lastBatchAt(): Promise<string | null>;
  subscribe(listener: () => void): () => void;
}

export interface SyncStatusReader {
  state(): SyncStatusState;
  subscribe(listener: (state: SyncStatusState) => void): () => void;
  refresh(): void;
  transport(next: SyncTransportStatus): void;
  attach(source: SyncStatusSource): void;
  detach(): void;
  visible(visible: boolean): void;
  close(): void;
}

/** Lazy, bounded local reads with one in-flight read and one trailing refresh per
 * facade. Lifecycle invalidation quarantines that facade until its read settles;
 * an obsolete uncooperative read does not prevent starting a new facade read. */
export function createSyncStatus(nowSec: () => number): SyncStatusReader {
  let source: SyncStatusSource | null = null;
  let shown = true, closed = false, generation = 0, revision = 0, emission = 0;
  let state: SyncStatusState = { kind: 'closed' };
  let transport: SyncTransportStatus = SYNC_TRANSPORT_OFF;
  let dirty = false, explicit = false;
  const pending = new WeakMap<SyncStatusSource, object>();
  let off: (() => void) | null = null;
  const listeners = new Set<(state: SyncStatusState) => void>();
  const emit = (next: SyncStatusState): void => {
    const currentEmission = ++emission;
    state = next;
    for (const listener of [...listeners]) {
      if (currentEmission !== emission) break;
      if (!listeners.has(listener)) continue;
      try { listener(next); } catch { /* a view cannot break lifecycle cleanup */ }
    }
  };
  const canRead = (): boolean => !closed && shown && source !== null;
  function kick(): void {
    if (!canRead() || pending.has(source!) || !dirty || (!listeners.size && !explicit)) return;
    const current = source!, epoch = generation, stamp = revision, job = {};
    pending.set(current, job);
    dirty = false;
    explicit = false;
    void (async () => {
      try {
        const recordId = current.recordId();
        if (recordId === null) throw new Error('no accepted family');
        const start = <T>(read: () => Promise<T>): Promise<T> => Promise.resolve().then(() => {
          if (epoch !== generation || current !== source || !canRead()) throw new Error('obsolete local read');
          return read();
        });
        // Await both reads before permitting a trailing refresh, even if one fails.
        const [queue, batch] = await Promise.allSettled([start(() => current.read()), start(() => current.lastBatchAt())]);
        if (epoch !== generation || stamp !== revision || current !== source || !canRead()) return;
        if (recordId !== current.recordId()) { dirty = true; explicit = true; return; }
        if (queue.status !== 'fulfilled' || batch.status !== 'fulfilled') throw new Error('local status read failed');
        const raw = batch.value;
        const view = localQueueView(queue.value, nowSec(), current.mediaHolds?.(queue.value.revision)), readOnly = current.readOnly();
        // Metadata callbacks can reenter lifecycle or update transport status.
        // Finish those calls before choosing the status and recheck ownership.
        if (epoch !== generation || stamp !== revision || current !== source || !canRead()) return;
        emit({ kind: 'ready', recordId, transport, mode: queue.value.configuration.mode,
          queue: view, lastBatchAtSec: raw !== null && /^\d{1,16}$/.test(raw) ? Number(raw) : null, readOnly });
      } catch {
        if (epoch === generation && stamp === revision && current === source && canRead()) emit({ kind: 'failed', reason: 'local-status-unavailable' });
      } finally {
        if (pending.get(current) === job) { pending.delete(current); kick(); }
      }
    })();
  }
  function refresh(): void {
    if (!canRead()) return;
    revision++;
    dirty = true;
    kick();
  }
  function bind(): boolean {
    if (canRead() && listeners.size && off === null) {
      try { off = source!.subscribe(refresh); }
      catch { emit({ kind: 'failed', reason: 'local-status-unavailable' }); return false; }
    }
    return true;
  }
  function invalidate(): void {
    generation++;
    revision++;
    dirty = false;
    explicit = false;
    const detach = off;
    off = null;
    try { detach?.(); } catch { /* failed cleanup cannot retain visible metadata */ }
    emit({ kind: 'closed' });
  }
  function activate(): void {
    if (!canRead() || !listeners.size) return;
    emit({ kind: 'loading' });
    if (bind()) refresh();
  }
  return {
    state: () => state,
    subscribe(listener) {
      if (closed) { try { listener({ kind: 'closed' }); } catch { /* isolate views */ } return () => {}; }
      const first = listeners.size === 0;
      listeners.add(listener);
      if (first && canRead()) activate();
      else { try { listener(state); } catch { /* isolate initial views too */ } }
      let removed = false;
      return () => {
        if (removed) return;
        removed = true;
        listeners.delete(listener);
        if (!listeners.size) invalidate();
      };
    },
    refresh() { explicit = true; refresh(); },
    transport(next) {
      if (closed || transport === next) return;
      transport = next;
      // A physical-status update must not enter a Core read or invalidate one
      // already pending. Source retirement can be waiting on that same writer.
      if (state.kind === 'ready') emit({ ...state, transport });
    },
    attach(next) {
      if (closed) return;
      source = next;
      invalidate();
      activate();
    },
    detach() { source = null; invalidate(); },
    visible(next) {
      if (closed || shown === next) return;
      shown = next;
      invalidate();
      activate();
    },
    close() {
      if (closed) return;
      closed = true;
      source = null;
      invalidate();
      listeners.clear();
    },
  };
}
