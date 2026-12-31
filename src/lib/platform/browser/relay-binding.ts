import { RelayPhysicalWork } from '../../core/sync/relay-physical';
import { startBoundNegentropy, unavailableNegentropy, type BoundNegentropyOperation, type NegentropyPoolConnection } from './finite-negentropy-binding';
import { isIdentityWrapScope, type NegentropyExchangeReply, type NegentropyQueryScope } from './finite-negentropy-types';
import { captureNegentropyScope } from './finite-negentropy-parser';
import { LIVE_SUBSCRIPTIONS_MAX, type SyncQuery } from '../../core/sync/finite-receive-types';
import type { FiniteFactBatchReply, FiniteFactReceiveSummary, FiniteFactReceiveTransportOperation } from '../../app/finite-receive';
import { startFiniteFactsQuery, type FiniteFactsOperation } from './finite-facts';
import { captureSyncQuery, wireBytes } from './finite-facts-parser';
import { beginRelayPublication, parseRelayFrame, type RelayPublication, type RelayPublicationOutcome, type RelayPublicationPorts } from '../../core/sync/relay-protocol';
import type { RelayConnection, RelayConnectionFactory } from './nostr-connection';
import { closedTooLargeNote, OVERSIZE_CLOSE_MIN_BYTES, SILENT_TIMEOUT_NOTE } from '../../core/sync/relay-size';
import { pickEvent } from '../../core/events/event';
import { wireJson } from '../../core/events/wire';
import { CALENDAR_READ_EVENTS_MAX, type CalendarReadFilter, type CalendarReadResult, type CalendarReadStop } from '../../app/calendar-transport';
import { CALENDAR_READ_MAX_BYTES, captureCalendarReadFilter } from './sync-worker-protocol';

export interface RelayBindingPorts extends Pick<RelayPublicationPorts, 'authenticate' | 'clock' | 'timers' | 'cancellation'> {
  /** Actual device AUTH principal for this pool. Identity publication has no signing capability. */
  principal: string;
  /** Unique host-issued nonce for this pool incarnation, including worker restarts. */
  connectionNonce: string;
  connectionFactory: RelayConnectionFactory;
  monotonicNowMs?(): number;
  yieldTask?(signal: AbortSignal): Promise<void>;
  onError?(error: unknown): void;
}
/** Per-operation device AUTH. A shared socket routes each operation's challenge to its own owner. */
export type OperationAuthenticate = NonNullable<RelayPublicationPorts['authenticate']>;
export interface RelayBinding {
  /** endpoint MUST already have passed the host conservative endpoint codec. */
  send(input: { endpoint: string; eventId: string; eventWire: string }, signal: AbortSignal, authenticate?: OperationAuthenticate): Promise<RelayPublicationOutcome>;
  negentropy?(scope: NegentropyQueryScope, initial: Uint8Array, callbacks: { exchange(frame: Uint8Array, signal: AbortSignal): Promise<NegentropyExchangeReply>; authenticate?: OperationAuthenticate }, signal: AbortSignal): BoundNegentropyOperation;
  query?(query: SyncQuery, callbacks: { batch(sequence: number, wires: readonly string[]): Promise<FiniteFactBatchReply>; authenticate?: OperationAuthenticate }, signal: AbortSignal): FiniteFactReceiveTransportOperation;
  /** Spec 05 §6 identity-addressed wraps (`kinds:[1059]`, `#p:[identity]`): one finite query on the unauthenticated identity socket, never the device socket.
   * It never authenticates (no device AUTH principal is consulted, challenges are ignored); a relay that demands AUTH ends it as `unavailable: auth-unavailable`.
   * It takes the one finite query/NEG slot. */
  identityQuery?(query: SyncQuery, callbacks: { batch(sequence: number, wires: readonly string[]): Promise<FiniteFactBatchReply> }, signal: AbortSignal): FiniteFactReceiveTransportOperation;
  /** Spec 05 §6 identity inbox: one windowless Negentropy comparison of the identity's gift wraps (`kinds:[1059]`, `#p:[identity]`) on the unauthenticated identity
   * socket, never the device one and never authenticated. It takes the one finite query/NEG slot. */
  identityNegentropy?(scope: NegentropyQueryScope, initial: Uint8Array, callbacks: { exchange(frame: Uint8Array, signal: AbortSignal): Promise<NegentropyExchangeReply> }, signal: AbortSignal): BoundNegentropyOperation;
  /** Spec 05 §6 live: a standing subscription sharing the device socket; it never takes the one finite query/NEG slot. */
  live?(query: SyncQuery, callbacks: { batch(sequence: number, wires: readonly string[]): Promise<FiniteFactBatchReply>; authenticate?: OperationAuthenticate; eose?(): void }, signal: AbortSignal): FiniteFactReceiveTransportOperation;
  pause(): void;
  /** Closes every socket to an endpoint outside `endpoints` (after a reconfiguration has cancelled its work). */
  retain?(endpoints: ReadonlySet<string>): void;
  close(): Promise<void>;
  subscribeConnection(fn: (event: { endpoint: string; connectionId: string }) => void): () => void;
}
export type IdentityPublicationOutcome = RelayPublicationOutcome | { kind: 'unavailable'; reason: 'authentication-required' };
/** Private transport prerequisite only. Core/Worker publication authority is separate. */
export interface RoleAwareRelayBinding extends RelayBinding {
  publishIdentity(input: { endpoint: string; eventId: string; eventWire: string }, signal: AbortSignal): Promise<IdentityPublicationOutcome>;
}
export interface OwnedRelayPublication<T = RelayPublicationOutcome> { readonly result: Promise<T>; readonly settled: Promise<void> }
/** Spec 09 B.8: one finite read on the calendar socket. `result` settles first; `settled` once the socket it used has retired. */
export interface CalendarReadOperation { readonly result: Promise<CalendarReadResult>; readonly settled: Promise<void>; cancel(): void }
/** Private host ownership; neither channel grants Core publication authority. */
export interface PhysicallyOwnedRelayBinding extends RoleAwareRelayBinding {
  beginSend(input: { endpoint: string; eventId: string; eventWire: string }, signal: AbortSignal, authenticate?: OperationAuthenticate): OwnedRelayPublication;
  beginIdentityPublication(input: { endpoint: string; eventId: string; eventWire: string }, signal: AbortSignal): OwnedRelayPublication<IdentityPublicationOutcome>;
  /** Spec 09 B.4: one private calendar event on the unauthenticated calendar socket, never the device or identity one. As for identity, a matching `auth-required:`
   * answer is `unavailable: authentication-required`, never answered. The Worker's grants decide what may go here; this socket checks nothing. */
  beginCalendarPublication(input: { endpoint: string; eventId: string; eventWire: string }, signal: AbortSignal): OwnedRelayPublication<IdentityPublicationOutcome>;
  /** Spec 09 B.8: `["REQ", sub, filter]` with one of the reader's two filters on the calendar socket, then `["CLOSE", sub]`; AUTH is never answered. It waits
   * (bounded) for a physical slot like an identity read, and retires its socket when done. It never rejects. */
  calendarRead(input: { endpoint: string; filter: CalendarReadFilter }, signal: AbortSignal): CalendarReadOperation;
  /** Logical close must precede actual pool retirement. Rejections retain exact causes. */
  readonly retired: Promise<void>;
}
interface Operation {
  finish(outcome: RelayPublicationOutcome): void;
  retire?(): void;
  machine?: RelayPublication;
  queryMachine?: Pick<FiniteFactsOperation, 'receive'>;
  query?: boolean;
  /** The subscription ids this operation minted (a live REQ or finite read, or a comparison). A frame naming one goes only to its owner (spec 05 §6). */
  subscriptions?: Set<string>;
  starting: boolean;
  early: string[];
  eventId?: string;
  /** A publication: the UTF-8 size of its event, and whether its EVENT frame has gone out with no answer yet (spec 05 §5 oversize close). */
  bytes?: number;
  awaiting?: boolean;
}
/** `identity-publication` is the unauthenticated identity socket: one identity publication or one identity query at a time. `calendar-publication` is the
 * unauthenticated calendar socket (spec 09 B.4): one calendar publication or one calendar read at a time. Neither ever records or answers an AUTH challenge. */
type ConnectionRole = 'device' | 'identity-publication' | 'calendar-publication';
/** The roles with no AUTH capability at all. */
const unauthenticated = (role: ConnectionRole): boolean => role !== 'device';
interface Slot {
  readonly key: string;
  readonly role: ConnectionRole;
  endpoint: string;
  connectionId: string;
  connection: RelayConnection;
  state: 'opening' | 'ready' | 'retiring' | 'closed';
  /** Device sockets carry several operations (publications plus the one query/NEG); identity sockets one. */
  operations: Set<Operation>;
  /** The one shared native handshake; every operation joining an opening socket awaits it. */
  opened?: Promise<void>;
  latestChallenge?: string;
  used: number;
  retirementRequested?: boolean;
  nativeRetired?: boolean;
  retirement?: Promise<void>;
  nativeWork: RelayPhysicalWork;
  /** An unauthenticated socket whose relay refused an event with `auth-required:`; later publications on it are refused at once. */
  authRequired?: boolean;
  /** Frames received on this socket. A timed-out operation compares it with its own start: an unchanged count means the relay said nothing at all meanwhile. */
  received: number;
}
const CONNECT_TIMEOUT_MS = 10_000;
/** A read or comparison that waits for a physical slot does so through at most this many slot changes, each within `CONNECT_TIMEOUT_MS`, then reports busy. */
const SLOT_WAKES = 16;
const MAX_CONNECTIONS = 4;
/** Stands for a scope that did not read as one: refused (`protocol`) as any malformed scope is. */
const NO_SCOPE = Object.freeze({}) as unknown as NegentropyQueryScope;
const MAX_START_FRAMES = 8;
const MAX_PUBLICATIONS = 4;
/** Spec 09 B.8: a calendar read's own deadline once its REQ has gone out. */
const CALENDAR_READ_TIMEOUT_MS = 15_000;

/** One bounded physical pool with fixed device and unauthenticated publication roles.
 * A device socket is shared. A frame that names a subscription (EVENT, EOSE, CLOSED, NEG-MSG, NEG-ERR) goes only to the operation that minted that id, so it never
 * counts against another machine's size, token or control limits (spec 05 §6). An OK for a publication's event goes only to that publication. Every other frame (AUTH, any other OK, NOTICE, anything malformed) fans out to every operation,
 * and each ignores what is not its own (other event ids and AUTH ids).
 * No identity signer, implicit reconnect,
 * persistent event queue, receipt authority, or endpoint discovery lives here. */
export function createRelayBinding(ports: RelayBindingPorts): PhysicallyOwnedRelayBinding {
  if (!ports.principal || ports.principal.length > 256 || !ports.connectionNonce || ports.connectionNonce.length > 256)
    throw new Error('A bounded device principal and unique pool nonce are required');
  let stopped = false, poisoned = false, serial = 0, use = 0, querySerial = 0, pauseRevision = 0, publications = 0, lives = 0;
  let queryOccupied: object | null = null;
  const slots = new Map<string, Slot>();
  const poolPhysical = new RelayPhysicalWork();
  const publicationReservations = new Map<string, Set<object>>();
  const listeners = new Set<(event: { endpoint: string; connectionId: string }) => void>();
  const safe = (fn: () => void): void => { try { fn(); } catch (error) { try { ports.onError?.(error); } catch { /* best effort */ } } };
  const current = (slot: Slot): boolean => !stopped && !poisoned && slots.get(slot.key) === slot && slot.state !== 'closed' && slot.state !== 'retiring';
  function physicalFailure(reason: unknown): void {
    poolPhysical.fail(reason);
    if (!poisoned) { poisoned = true; pause(); }
  }
  /** The subscription id a frame names, read from its first two elements only: `undefined` for a frame with none (it fans out), `null` for one whose id no operation
   * could own (ours are plain ASCII, at most 64 characters). It reads at most a few hundred characters and never parses the whole frame. */
  function subscriptionOf(raw: unknown): string | null | undefined {
    if (typeof raw !== 'string') return undefined;
    const head = /^\s*\[\s*"(EVENT|EOSE|CLOSED|NEG-MSG|NEG-ERR)"\s*,\s*"/.exec(raw.length > 128 ? raw.slice(0, 128) : raw);
    if (!head) return undefined;
    const start = head[0].length;
    for (let at = start; at < raw.length && at - start <= 64; at++) {
      const code = raw.charCodeAt(at);
      if (code === 0x22) return at === start ? null : raw.slice(start, at);
      if (code === 0x5c || code < 0x20) return null;
    }
    return null;
  }
  const others = (slot: Slot, operation: Operation | null): boolean => [...slot.operations].some(other => other !== operation);
  /** Waiters for a physical slot (an identity read waiting for the pool's budget, spec 05 §6), woken whenever a slot may have freed. */
  const slotWaiters = new Set<() => void>();
  function slotMayHaveFreed(): void { for (const wake of [...slotWaiters]) safe(wake); }
  function releaseNative(slot: Slot): void {
    if (slot.state === 'retiring' && slot.nativeRetired && slot.operations.size === 0) {
      slot.state = 'closed'; if (slots.get(slot.key) === slot) slots.delete(slot.key);
    }
    slotMayHaveFreed();
  }
  /** Whether `acquire` would refuse only for want of a free physical slot or a busy identity socket on this endpoint: worth waiting for, unlike a stopped pool. */
  function waitable(endpoint: string, role: ConnectionRole): boolean {
    if (stopped || poisoned) return false;
    const prior = slots.get(role + '\0' + endpoint);
    return prior ? !prior.connection || prior.state === 'retiring' || unauthenticated(role) && prior.operations.size > 0 : slots.size >= MAX_CONNECTIONS;
  }
  /** Resolves on the next slot change, or after `ms`; `false` when it timed out or `signal` aborted. */
  function nextSlotChange(ms: number, signal: AbortSignal): Promise<boolean> {
    return new Promise<boolean>(resolve => {
      let off = (): void => {};
      const done = (value: boolean): void => { slotWaiters.delete(wake); signal.removeEventListener('abort', abort); safe(off); resolve(value); };
      const wake = (): void => done(true), abort = (): void => done(false);
      slotWaiters.add(wake); signal.addEventListener('abort', abort, { once: true });
      off = ports.timers.schedule(ms, () => done(false));
      if (signal.aborted) done(false);
    });
  }
  function adoptNative(slot: Slot): void {
    const raw = slot.connection.retired;
    if (!raw || typeof raw.then !== 'function') throw Error([...slot.operations].some(operation => operation.retire) ? 'Missing actual pooled NEG retirement' : 'Missing native relay retirement terminal');
    const terminal = Promise.resolve(raw);
    void slot.nativeWork.observe(() => terminal, true);
    void terminal.then(() => { slot.nativeRetired = true; releaseNative(slot); }, physicalFailure);
  }
  function closeNative(slot: Slot, propagate = false): void {
    if (!slot.connection || slot.retirementRequested) return;
    slot.retirementRequested = true;
    try { void slot.nativeWork.observe(() => slot.connection.close(), true); }
    catch (reason) { physicalFailure(reason); if (propagate) throw reason; }
    finally { slot.nativeWork.finish(); }
  }
  function retireSlot(slot: Slot, operations = [...slot.operations]): void {
    // A NEG owner retires (and closes) the socket itself after its own cleanup frames.
    const owners = operations.filter(operation => operation.retire);
    if (owners.length) { for (const owner of owners) owner.retire!(); return; }
    closeNative(slot);
  }
  /** Spec 05 §6 (review R6-01): no ping watches a socket, and a path that dies without a close leaves it `ready` for ever. An operation that timed out with no frame
   * at all received on its socket since it started is taken as evidence that the socket is dead: the socket is dropped for every operation on it (live ends with an
   * error and resubscribes on its own backoff), and the next use opens a new one. A relay that said anything meanwhile is alive and keeps its socket, so a slow relay
   * costs at most one new socket per silent timeout, and only when the caller tries again. */
  function dropIfSilent(slot: Slot, heard: number, timedOut: Operation | null = null): void {
    if (slot.received === heard && current(slot) && slot.state === 'ready') drop(slot, { kind: 'error', code: 'connection' }, null, timedOut);
  }
  /** Socket failure or retirement finishes every operation on it; `oversize` (a relay's close) gets the too-large marker instead, and `timedOut` its own timeout:
   * on a device socket the silent-timeout marker, so the fact outbox's reconnect reset does not hurry that event (spec 05 §5; everywhere else it is a timeout). */
  function drop(slot: Slot, outcome: RelayPublicationOutcome, oversize: Operation | null = null, timedOut: Operation | null = null): void {
    if (slot.state === 'closed' || slot.state === 'retiring') return;
    slot.state = 'retiring';
    slot.latestChallenge = undefined;
    const operations = [...slot.operations];
    for (const operation of operations) operation.finish(operation === oversize ? { kind: 'refused', note: closedTooLargeNote(operation.bytes!) } : operation === timedOut
      ? slot.role === 'device' ? { kind: 'refused', note: SILENT_TIMEOUT_NOTE } : { kind: 'error', code: 'timeout' } : outcome);
    retireSlot(slot, operations);
  }
  /** Spec 05 §5 (decided here): most relays close the socket, with no OK, on an event over their limit. When the relay closes a socket on which exactly one
   * sizeable event waits for its answer, that event is marked; the outbox confirms the mark only if the relay took a smaller event (a flaky relay is not small). */
  function oversizeSuspect(slot: Slot): Operation | null {
    const waiting = [...slot.operations].filter(operation => operation.awaiting && (operation.bytes ?? 0) >= OVERSIZE_CLOSE_MIN_BYTES);
    return waiting.length === 1 ? waiting[0]! : null;
  }
  /** One native handshake per socket, shared by every operation that joins while it opens. */
  function connect(slot: Slot, admitted: () => boolean = () => true): Promise<void> {
    if (slot.opened) return slot.opened;
    const method = slot.connection.connect;
    if (!admitted()) return Promise.resolve();
    const opened = Promise.resolve(method.call(slot.connection));
    slot.opened = opened; void opened.catch(() => {});
    return opened;
  }
  function ready(slot: Slot): void {
    if (slot.state !== 'opening' || !current(slot)) return;
    slot.state = 'ready';
    // Identity and calendar sockets never notify the device receipt-reset subscriber.
    if (slot.role === 'device') for (const listener of [...listeners]) safe(() => listener({ endpoint: slot.endpoint, connectionId: slot.connectionId }));
  }
  function deliver(operation: Operation, raw: unknown, frame: ReturnType<typeof parseRelayFrame>): void {
    if (operation.queryMachine) { operation.queryMachine.receive(raw); return; }
    if (operation.query) {
      if (typeof raw !== 'string' || operation.early.length >= MAX_START_FRAMES || operation.early.reduce((sum, text) => sum + wireBytes(text), 0) + wireBytes(raw, 4194304) > 4194304) operation.finish({ kind: 'error', code: 'protocol' });
      else operation.early.push(raw);
      return;
    }
    if (!frame || typeof raw !== 'string') return;
    // An answer to the event, other than a request to authenticate first, means it is no longer waiting (a later close is not about its size).
    if (frame.kind === 'ack' && frame.eventId === operation.eventId && !frame.message.startsWith('auth-required:')) operation.awaiting = false;
    if (operation.machine) operation.machine.receive(raw);
    else if (operation.starting) {
      if (operation.early.length >= MAX_START_FRAMES) operation.finish({ kind: 'error', code: 'protocol' });
      else operation.early.push(raw);
    }
  }
  function receive(slot: Slot, raw: unknown): void {
    if (!current(slot)) return;
    slot.received++;
    const frame = parseRelayFrame(raw);
    const operation = slot.operations.values().next().value;
    if (unauthenticated(slot.role)) {
      // These roles have no AUTH capability, including during synchronous startup.
      // A matching refusal is unavailable even before any challenge arrives.
      if (frame?.kind === 'challenge') return;
      if (frame?.kind === 'ack' && operation?.eventId !== undefined && frame.eventId === operation.eventId && !frame.accepted && frame.message.startsWith('auth-required:')) {
        slot.authRequired = true;
        operation!.finish({ kind: 'unavailable', reason: 'signer-unreachable' });
        return;
      }
    } else if (frame?.kind === 'challenge' && typeof raw === 'string') slot.latestChallenge = raw;
    // A frame naming a subscription goes only to the operation that minted that id; one nobody owns (an old query's, a stranger's) is dropped. Any other frame fans out.
    // An operation finished or detached by an earlier delivery receives nothing more.
    // An OK for the event a publication on this socket sent goes only to that publication: to a live REQ it is a control frame that would count against its never-reset
    // budget (spec 05 §6, G2-02 d). Every other OK (an AUTH answer, an event no one here sent) still fans out.
    const subscription = subscriptionOf(raw);
    const answered = frame?.kind === 'ack' ? [...slot.operations].filter(each => each.eventId === frame.eventId) : [];
    for (const each of [...slot.operations]) {
      if (subscription !== undefined && (subscription === null || !each.subscriptions?.has(subscription))) continue;
      if (answered.length && !answered.includes(each)) continue;
      if (current(slot) && slot.operations.has(each)) deliver(each, raw, frame);
    }
  }
  /** Closes the least recently used socket with nothing on it, if there is one, so the budget it holds comes free. Not while another is closing: that one's slot is on its way. */
  function closeIdleSlot(): void {
    if (retiringSlot()) return;
    const idle = [...slots.values()].filter((slot) => slot.operations.size === 0 && slot.state === 'ready')
      .sort((a, b) => a.used - b.used || a.endpoint.localeCompare(b.endpoint))[0];
    if (idle) drop(idle, { kind: 'unavailable', reason: 'closed' });
  }
  const retiringSlot = (): boolean => [...slots.values()].some((slot) => slot.state === 'retiring');
  /** Spec 05 §6: whether a device read or comparison on this endpoint wants only a slot that is already on its way back: the budget is full and one of its sockets is closing
   * (an idle one it asked to close itself, `closeIdleSlot`). With work on all four sockets nothing is coming back, and it is busy at once. */
  function slotComing(endpoint: string): boolean {
    return !stopped && !poisoned && !slots.has('device\0' + endpoint) && slots.size >= MAX_CONNECTIONS && retiringSlot();
  }
  function acquire(endpoint: string, owner?: Operation, role: ConnectionRole = 'device'): Slot | null {
    const key = role + '\0' + endpoint;
    const prior = slots.get(key);
    if (prior) {
      if (!prior.connection || prior.state === 'retiring' || unauthenticated(role) && prior.operations.size) return null;
      if (owner) prior.operations.add(owner);
      return prior;
    }
    if (slots.size >= MAX_CONNECTIONS) {
      closeIdleSlot();
      // Native close is asynchronous. A retiring slot still consumes the physical budget.
      return null;
    }
    // No await between factory callback installation and map publication. Native socket
    // events are asynchronous; the factory must not emit before connect() is called.
    const nativeWork = new RelayPhysicalWork();
    const slot = { key, role, endpoint, connectionId: `${ports.connectionNonce}:${++serial}`, state: 'opening', used: ++use, received: 0,
      nativeWork, retirement: nativeWork.settled, operations: new Set(owner ? [owner] : []) } as Slot;
    // Reserve the physical budget before callback-bearing factory construction.
    slots.set(key, slot);
    void poolPhysical.observe(() => slot.retirement!, true).catch(physicalFailure);
    try { poolPhysical.call(() => {
      slot.connection = ports.connectionFactory(endpoint, {
        receive: (raw) => receive(slot, raw),
        closed: () => drop(slot, { kind: 'error', code: 'connection' }, oversizeSuspect(slot)),
      });
      adoptNative(slot);
      if (slot.state === 'retiring') retireSlot(slot);
    }); } catch (reason) { nativeWork.fail(reason); physicalFailure(reason); throw reason; }
    return slot;
  }
  function send(source: { endpoint: string; eventId: string; eventWire: string }, signal: AbortSignal, authenticate?: OperationAuthenticate): Promise<RelayPublicationOutcome> {
    // The device role never maps to `authentication-required` (only the identity role does).
    return beginInRole(source, signal, 'device', false, authenticate).result as Promise<RelayPublicationOutcome>;
  }
  function publishIdentity(source: { endpoint: string; eventId: string; eventWire: string }, signal: AbortSignal): Promise<IdentityPublicationOutcome> {
    return beginInRole(source, signal, 'identity-publication', false).result;
  }
  function beginSend(source: { endpoint: string; eventId: string; eventWire: string }, signal: AbortSignal, authenticate?: OperationAuthenticate): OwnedRelayPublication {
    return beginInRole(source, signal, 'device', true, authenticate) as OwnedRelayPublication;
  }
  function beginIdentityPublication(source: { endpoint: string; eventId: string; eventWire: string }, signal: AbortSignal): OwnedRelayPublication<IdentityPublicationOutcome> {
    return beginInRole(source, signal, 'identity-publication');
  }
  function beginCalendarPublication(source: { endpoint: string; eventId: string; eventWire: string }, signal: AbortSignal): OwnedRelayPublication<IdentityPublicationOutcome> {
    return beginInRole(source, signal, 'calendar-publication');
  }
  function beginInRole(source: { endpoint: string; eventId: string; eventWire: string }, signal: AbortSignal, role: ConnectionRole, owned = true, authenticate?: OperationAuthenticate): OwnedRelayPublication<IdentityPublicationOutcome> {
    const work = new RelayPhysicalWork();
    let resolve!: (outcome: IdentityPublicationOutcome) => void;
    // An unauthenticated role's AUTH demand is mapped as the result settles, not in a later `.then`: the logical result must settle before the physical terminal, which
    // a Worker publication reads as a protocol error when it comes first (the relay would hold the wrap while its receipt never merged).
    const result = new Promise<IdentityPublicationOutcome>(yes => { resolve = outcome => yes(unauthenticated(role) && outcome.kind === 'unavailable' && outcome.reason === 'signer-unreachable'
      ? { kind: 'unavailable', reason: 'authentication-required' } : outcome); });
    const returned = Object.freeze({ result, settled: work.settled });
    if (stopped || poisoned) { work.finish(); resolve({ kind: 'unavailable', reason: 'closed' }); return returned; }
    const releasePool = poolPhysical.reserve();
    let connection: Slot | null = null, done = false, nativeOwned = false, counted = false;
    const uncount = (): void => { if (counted) { counted = false; publications--; } };
    let reservationKey: string | null = null;
    let cancelConnectTimer: (() => void) | undefined;
    const clean = (action: () => void): void => { try { void work.observe(action, true); } catch (reason) { work.fail(reason); } };
    const ownNative = (): void => {
      if (nativeOwned || !connection) return; nativeOwned = true;
      try { void work.observe(() => connection!.retirement!, true); } catch (reason) { work.fail(reason); }
    };
    const operation: Operation = { starting: false, early: [], finish(outcome) {
      if (done) return;
      operation.awaiting = false;
      work.call(() => {
        done = true;
        clean(() => signal.removeEventListener('abort', abort));
        clean(() => cancelConnectTimer?.());
        operation.early.length = 0;
        clean(() => operation.machine?.cancel('cancelled'));
        if (connection && connection.state !== 'ready') {
          // Leaving a socket that others still open: this work keeps only its own observed handshake.
          if (connection.state === 'opening' && current(connection) && others(connection, operation)) { connection.operations.delete(operation); connection.used = ++use; }
          else ownNative();
        }
        // Legacy logical calls keep their existing prompt callback behavior.
        // Private admission also checks the independent physical reservation.
        if (!owned) { uncount(); if (connection?.operations.delete(operation)) releaseNative(connection); }
        work.finish();
      });
      resolve(outcome);
    } };
    void work.settled.then(() => {
      uncount();
      if (connection) { connection.operations.delete(operation); connection.used = ++use; releaseNative(connection); }
      if (reservationKey) { const pending = publicationReservations.get(reservationKey); pending?.delete(work); if (!pending?.size) publicationReservations.delete(reservationKey); }
      releasePool();
    }, reason => { uncount(); physicalFailure(reason); releasePool(); });
    const live = (): boolean => !done && !signal.aborted && connection !== null && current(connection) && connection.operations.has(operation);
    function abort(): void {
      operation.finish({ kind: 'unavailable', reason: 'cancelled' });
      // A healthy open socket remains pool-owned across one attempt cancellation;
      // an opening socket nobody else waits for is abandoned.
      if (connection?.state === 'opening' && !others(connection, operation)) drop(connection, { kind: 'unavailable', reason: 'cancelled' });
    }
    try { work.call(() => {
      // Own fields and factory construction before callback-bearing reflection.
      const input = { endpoint: source.endpoint, eventId: source.eventId, eventWire: source.eventWire };
      if (stopped || poisoned || signal.aborted) { operation.finish({ kind: 'unavailable', reason: stopped || poisoned ? 'closed' : 'cancelled' }); return; }
      operation.eventId = input.eventId; operation.bytes = wireBytes(input.eventWire);
      // The same event on the same endpoint is exclusive; different events share a device socket.
      const key = role + '\0' + input.endpoint + (role === 'device' ? '\0' + input.eventId : ''), pending = publicationReservations.get(key);
      if (owned && pending?.size || publications >= MAX_PUBLICATIONS) { operation.finish({ kind: 'unavailable', reason: 'cancelled' }); return; }
      reservationKey = key; counted = true; publications++;
      if (pending) pending.add(work); else publicationReservations.set(key, new Set([work]));
      connection = acquire(input.endpoint, operation, role);
      if (!connection || !current(connection)) {
        if (connection && done && connection.state !== 'ready') ownNative();
        operation.finish({ kind: 'unavailable', reason: stopped || poisoned ? 'closed' : 'cancelled' }); return;
      }
      if (done) { if (connection.state !== 'ready') ownNative(); return; }
      if (connection.authRequired) { operation.finish({ kind: 'unavailable', reason: 'signer-unreachable' }); return; }
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted || done) { abort(); return; }
      function start(): void {
        if (!live()) return;
        const heard = connection!.received;
        work.call(() => {
          operation.starting = true;
          const sendWire: RelayPublicationPorts['sendWire'] = (frame, operationSignal) => {
            if (!live() || operationSignal.aborted || connection!.state !== 'ready') throw Error('Obsolete publication');
            const sent = connection!.connection.sendWire(frame);
            // Only once the frame went out (a send that throws never did): a close before then is not about this event's size.
            if (frame.startsWith('["EVENT",')) operation.awaiting = true;
            return sent;
          };
          // Identity and calendar construction never enumerates or looks up device AUTH.
          const publicationPorts = role === 'device' ? { ...ports, sendWire, ...(authenticate ? { authenticate } : {}) } : {
            clock: ports.clock, timers: ports.timers, cancellation: () => ports.cancellation(), sendWire,
          };
          if (!live()) return;
          const machine = beginRelayPublication(input, publicationPorts);
          operation.machine = machine;
          void work.observe(() => machine.settled, true);
          operation.starting = false;
          if (!live()) { machine.cancel('cancelled'); return; }
          if (connection!.latestChallenge) machine.receive(connection!.latestChallenge);
          for (const frame of operation.early.splice(0)) machine.receive(frame);
          void machine.result.then(outcome => {
            if (!live()) return;
            // The socket is flipped first, as on every drop, so this attempt also owns the dead socket's retirement; it keeps its own timeout outcome.
            if (outcome.kind === 'error' && outcome.code === 'timeout') dropIfSilent(connection!, heard, operation);
            operation.finish(outcome);
          });
        });
      }
      if (connection.state === 'ready') { start(); return; }
      const timer = ports.timers.schedule(CONNECT_TIMEOUT_MS, () => { if (live()) drop(connection!, { kind: 'error', code: 'timeout' }); });
      if (done) { clean(timer); return; } cancelConnectTimer = timer;
      void work.observe(() => connect(connection!)).then(() => {
        if (!live()) return;
        work.call(() => {
          clean(() => cancelConnectTimer?.()); cancelConnectTimer = undefined;
          ready(connection!);
          if (live()) start();
        });
      }, () => { if (live()) drop(connection!, { kind: 'error', code: 'connection' }); }).catch(reason => {
        work.fail(reason); if (connection) drop(connection, { kind: 'error', code: 'connection' });
      });
    }); } catch (reason) {
      work.fail(reason);
      if (connection) drop(connection, { kind: 'error', code: 'connection' });
      else operation.finish({ kind: 'error', code: 'connection' });
    }
    return returned;
  }
  /** A fresh subscription id from the pool's connection-wide serial, recorded against the operation it is for so that its frames are routed to it alone. */
  function mintSubscription(operation: Operation): string {
    const id = `${ports.connectionNonce.slice(0, 16).replace(/[^a-zA-Z0-9-]/g, '0')}-${++querySerial}`;
    (operation.subscriptions ??= new Set()).add(id);
    return id;
  }
  function queryInPool(source: SyncQuery, callbacks: Parameters<NonNullable<RelayBinding['live']>>[1], signal: AbortSignal, live = false, identity = false): FiniteFactReceiveTransportOperation {
    let answer!: (value: FiniteFactReceiveSummary) => void, settle!: () => void;
    const result = new Promise<FiniteFactReceiveSummary>((done) => { answer = done; }), settled = new Promise<void>((done) => { settle = done; });
    const empty = (stop: FiniteFactReceiveSummary['stop']): FiniteFactReceiveSummary => ({ stop, receivedEvents: 0, receivedBytes: 0, deliveredEvents: 0, relayComplete: 'unverified' });
    if (!live && queryOccupied || live && lives >= LIVE_SUBSCRIPTIONS_MAX || stopped || poisoned) { answer(empty({ kind: 'unavailable', reason: stopped || poisoned ? 'closed' : 'busy' })); settle(); return { result, settled, cancel() {} }; }
    const reservation = {}; if (live) lives++; else queryOccupied = reservation;
    const input = captureSyncQuery(source);
    let slot: Slot | null = null, machine: FiniteFactsOperation | null = null, done = false, physical = false, started = false, acquiring = false;
    let timer = (): void => {}, connectTimer = (): void => {}, off = (): void => {};
    let poolOperation: Operation | null = null;
    function cleanup(): void { safe(timer); safe(connectTimer); safe(off); }
    function physicalDone(): void {
      if (physical) return; physical = true; cleanup();
      if (slot && poolOperation && slot.operations.delete(poolOperation)) releaseNative(slot);
      if (queryOccupied === reservation) queryOccupied = null;
      if (live) lives--;
      settle();
    }
    /** Before its machine starts: leave a socket others still use, else abandon it to native retirement. */
    function abandon(connection: Slot): void {
      if (poolOperation) connection.operations.delete(poolOperation);
      if (current(connection) && connection.operations.size) {
        const opened = connection.state === 'opening' ? connection.opened : undefined;
        if (opened) void opened.then(physicalDone, physicalDone); else physicalDone();
        return;
      }
      drop(connection, { kind: 'unavailable', reason: 'cancelled' }); void connection.connection.retired.then(physicalDone, () => {});
    }
    function finish(value: FiniteFactReceiveSummary): void {
      if (done) return; done = true; answer(value);
      safe(timer); safe(connectTimer); safe(off);
      if (!machine && started && !acquiring) {
        if (slot) abandon(slot);
        else physicalDone();
      }
    }
    function cancel(): void {
      if (machine) machine.cancel();
      else finish(empty({ kind: 'unavailable', reason: 'cancelled' }));
    }
    void Promise.resolve().then(() => {
      started = true;
      if (done) { physicalDone(); return; }
      if (!input || !ports.monotonicNowMs || !ports.yieldTask) { finish(empty({ kind: 'error', code: 'protocol' })); return; }
      if (signal.aborted || stopped) { finish(empty({ kind: 'unavailable', reason: stopped ? 'closed' : 'cancelled' })); return; }
      try {
        const deadline = ports.monotonicNowMs() + 90000;
        if (done) return;
        off = () => signal.removeEventListener('abort', cancel); signal.addEventListener('abort', cancel, { once: true });
        if (signal.aborted || done) { cancel(); return; }
        const role: ConnectionRole = identity ? 'identity-publication' : 'device';
        // Spec 05 §6 identity inbox: an identity read waits (bounded) for a physical slot to free rather than failing busy. The live lane holds device sockets on
        // the first three relays, so a fourth socket is all there is; each identity read retires its socket when done, and the next relay's read waits for it.
        // A device read waits only for a socket that is already closing (`slotComing`): with five relays the fourth's idle socket holds the slot the fifth needs.
        const admittedRevision = pauseRevision;
        let wakes = SLOT_WAKES;
        const take = (): void => {
          if (stopped || poisoned) { finish(empty({ kind: 'unavailable', reason: 'closed' })); return; }
          acquiring = true;
          try { slot = acquire(input.endpoint, undefined, role); } finally { acquiring = false; }
          if (done) {
            if (slot) abandon(slot);
            else physicalDone();
            return;
          }
          if (!slot && !live && wakes-- > 0 && (identity ? waitable(input.endpoint, role) : slotComing(input.endpoint))) {
            void nextSlotChange(CONNECT_TIMEOUT_MS, signal).then(changed => {
              if (done) return;
              if (!changed) { finish(empty({ kind: 'unavailable', reason: signal.aborted ? 'cancelled' : 'busy' })); return; }
              // The pool was paused meanwhile: what waited opens nothing afterwards.
              if (!identity && pauseRevision !== admittedRevision) { finish(empty({ kind: 'unavailable', reason: 'cancelled' })); return; }
              try { take(); } catch { finish(empty({ kind: 'error', code: 'connection' })); }
            });
            return;
          }
          if (!slot) { finish(empty({ kind: 'unavailable', reason: 'busy' })); return; }
          if (!current(slot)) { finish(empty({ kind: 'unavailable', reason: 'closed' })); return; }
          proceed(slot);
        };
        take();
        function proceed(connection: Slot): void {
        poolOperation = { query: true, starting: true, early: [], finish(outcome) {
          if (machine) { if (outcome.kind === 'error') machine.fail(outcome.code); else machine.cancel(outcome.kind === 'unavailable' && outcome.reason === 'closed' ? 'closed' : 'cancelled'); }
          else finish(empty(outcome.kind === 'error' ? outcome : { kind: 'unavailable', reason: 'closed' }));
        } };
        // The identity socket never records a challenge; it has nothing to answer one with.
        const priorChallenge = identity ? undefined : connection.latestChallenge;
        connection.operations.add(poolOperation);
        if (!live) {
          const removeOverall = ports.timers.schedule(90000, () => { if (machine) machine.fail('timeout'); else finish(empty({ kind: 'error', code: 'timeout' })); });
          if (done) { safe(removeOverall); return; } timer = removeOverall;
        }
        function startQuery(): void {
          if (done || !current(connection) || !connection.operations.has(poolOperation!)) return;
          const heard = connection.received;
          let timedOut = false;
          machine = startFiniteFactsQuery(input!, {
            batch: callbacks.batch,
            authenticate: (request, cancellation) => {
              // Spec 05 §6: an identity read never signs AUTH, with any key.
              if (identity) return Promise.resolve({ kind: 'unavailable', reason: 'signer-unreachable' });
              const method = callbacks.authenticate ?? ports.authenticate;
              return method ? method.call(undefined, request, cancellation) : Promise.resolve({ kind: 'unavailable', reason: 'signer-unreachable' });
            },
            ...(identity ? { identity: true } : {}),
            nextSubscription: () => mintSubscription(poolOperation!),
            monotonicNowMs: ports.monotonicNowMs!, nowSeconds: () => ports.clock.nowSeconds(), timers: ports.timers, yieldTask: ports.yieldTask!, deadlineMs: deadline,
            ...(live ? { live: true, eose: () => { const eose = callbacks.eose; if (eose) eose.call(callbacks); } } : {}),
            sendWire(frame, cancellation) { if (!current(connection) || connection.state !== 'ready' || !connection.operations.has(poolOperation!) || cancellation.aborted) throw new Error('Obsolete query'); connection.connection.sendWire(frame); },
          }, signal);
          poolOperation!.queryMachine = machine;
          void Promise.resolve().then(() => { if (priorChallenge) machine!.receive(priorChallenge); for (const raw of poolOperation!.early.splice(0)) machine!.receive(raw); });
          void machine.result.then((summary) => { timedOut = summary.stop.kind === 'error' && summary.stop.code === 'timeout'; finish(summary); });
          void machine.settled.then(() => {
            // The result settles first (finite-facts resolves it before its settled), so a silent timeout is known here.
            if (timedOut) dropIfSilent(connection, heard);
            // An identity read retires its socket when done (spec 05 §6): it settles only once the socket has closed, so the next relay's read finds its slot free.
            if (identity || machine!.requiresRetirement || connection.state !== 'ready') { drop(connection, { kind: 'unavailable', reason: 'closed' }); void connection.connection.retired.then(physicalDone, () => {}); }
            else physicalDone();
          });
        }
        if (connection.state === 'ready') startQuery();
        else {
          const removeConnect = ports.timers.schedule(10000, () => { if (!machine && !done) finish(empty({ kind: 'error', code: 'timeout' })); });
          if (done) { safe(removeConnect); return; } connectTimer = removeConnect;
          void connect(connection).then(() => {
            if (done || !current(connection)) return;
            safe(connectTimer); ready(connection);
            startQuery();
          }, () => { if (!done) finish(empty({ kind: 'error', code: 'connection' })); });
        }
        }
      } catch { acquiring = false; if (done && !machine && !slot) physicalDone(); else finish(empty({ kind: 'error', code: 'connection' })); }
    });
    return { result, settled, cancel };
  }
  function negentropyInPool(scope: NegentropyQueryScope, initial: Uint8Array, callbacks: Parameters<NonNullable<RelayBinding['negentropy']>>[2], signal: AbortSignal, identity = false): BoundNegentropyOperation {
    if (stopped || poisoned || queryOccupied) return unavailableNegentropy(stopped || poisoned ? 'closed' : 'busy');
    // Reserved before the scope is read: a getter on it could otherwise start another operation in this one's place.
    const reservation = {}, admittedRevision = pauseRevision; queryOccupied = reservation;
    // Read once, here: the scope that is judged is the scope that is asked for. Each role compares only its own: family facts on the device socket, the identity's gift
    // wraps on the identity socket (spec 05 §6).
    const captured = captureNegentropyScope(scope);
    if (!captured || isIdentityWrapScope(captured) !== identity) { queryOccupied = null; return { result: Promise.resolve({ stop: { kind: 'error', code: 'protocol' }, sentFrames: 0, receivedFrames: 0, binaryBytes: 0 }), settled: Promise.resolve(), cancel() {} }; }
    let connection: Slot | null = null, owner: Operation | null = null;
    const nativeAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;
    const owns = (): boolean => connection !== null && owner !== null && current(connection) && connection.operations.has(owner);
    return startBoundNegentropy(captured, initial, callbacks, {
      active: () => !stopped && !poisoned && queryOccupied === reservation && pauseRevision === admittedRevision,
      acquire(endpoint, events): NegentropyPoolConnection | null {
        owner = { query: true, queryMachine: events, starting: false, early: [], retire: events.retire, finish(outcome) {
          if (outcome.kind === 'error') events.fail(outcome.code);
          else events.cancel(outcome.kind === 'unavailable' && outcome.reason === 'closed' ? 'closed' : 'cancelled');
        } };
        connection = acquire(endpoint, owner, identity ? 'identity-publication' : 'device'); if (!connection) return null;
        const slot = connection, self = owner;
        let sent = false, detach!: () => void;
        const detached = new Promise<void>(resolve => { detach = resolve; });
        return {
          // The identity socket never records a challenge; it has nothing to answer one with.
          ready: slot.state === 'ready', ...(identity || slot.latestChallenge === undefined ? {} : { challenge: slot.latestChallenge }), active: owns,
          connect(scopeSignal, active) { return connect(slot, () => active() && owns() && !nativeAborted.call(scopeSignal)); },
          connected() { if (owns()) ready(slot); },
          sendWire(frame, scopeSignal, active) {
            const method = slot.connection.sendWire;
            if (!active() || !owns() || slot.state !== 'ready' || nativeAborted.call(scopeSignal)) return;
            sent = true; method.call(slot.connection, frame);
          },
          retired() {
            const native = slot.connection.retired;
            if (!native || typeof native.then !== 'function') return native;
            return Promise.race([native, detached]);
          },
          close() {
            // A NEG that never spoke on a socket others still use detaches; otherwise the socket retires for all.
            if (!sent && current(slot) && others(slot, self)) { slot.operations.delete(self); slot.used = ++use; detach(); return; }
            if (slot.state !== 'retiring' && slot.state !== 'closed') {
              slot.state = 'retiring'; slot.latestChallenge = undefined;
              for (const other of [...slot.operations]) if (other !== self) other.finish({ kind: 'unavailable', reason: 'closed' });
            }
            closeNative(slot, true);
          },
        };
      },
      release() {
        // Spec 05 §6: an identity comparison retires its socket when done, so the next relay's identity read finds its slot free once it has closed.
        if (identity && connection && owner && connection.operations.has(owner) && connection.state !== 'retiring' && connection.state !== 'closed') {
          connection.operations.delete(owner); drop(connection, { kind: 'unavailable', reason: 'closed' });
        }
        // A NEG that retired the socket already joined its native retirement; a detached one did not.
        const held = !!connection && !!owner && connection.operations.delete(owner);
        if (connection?.state === 'retiring' && connection.operations.size === 0) {
          if (held) { connection.state = 'closed'; if (slots.get(connection.key) === connection) slots.delete(connection.key); slotMayHaveFreed(); }
          else releaseNative(connection);
        }
        if (connection) connection.used = ++use;
        if (queryOccupied === reservation) queryOccupied = null;
      },
      poison() { if (!poisoned) { poisoned = true; pause(); } },
      nextSubscription: () => owner ? mintSubscription(owner) : '',
      get monotonicNowMs() { const method = ports.monotonicNowMs; return () => { if (!method) throw Error('Missing pooled NEG monotonic clock'); return method.call(ports); }; },
      nowSeconds(active) { const clock = ports.clock; if (!active()) return NaN; const method = clock.nowSeconds; if (!active()) return NaN; return method.call(clock); },
      get timers() { return ports.timers; },
      ...(identity ? { identity: true } : {}),
      authenticate(request, scopeSignal, active) {
        // Spec 05 §6: an identity comparison never signs AUTH, with any key.
        if (identity) return Promise.resolve({ kind: 'unavailable', reason: 'signer-unreachable' });
        const method = callbacks.authenticate ?? ports.authenticate;
        if (!active() || !owns() || nativeAborted.call(scopeSignal)) return Promise.resolve({ kind: 'unavailable', reason: 'cancelled' });
        return method ? method.call(undefined, request, scopeSignal) : Promise.resolve({ kind: 'unavailable', reason: 'signer-unreachable' });
      },
    }, signal);
  }
  function ownPoolOperation<T extends { settled: Promise<void> }>(start: () => T): T {
    const release = poolPhysical.reserve();
    try {
      const operation = start();
      void poolPhysical.observe(() => operation.settled, true).catch(physicalFailure);
      return operation;
    } catch (reason) { physicalFailure(reason); throw reason; }
    finally { release(); }
  }
  function query(...args: Parameters<NonNullable<RelayBinding['query']>>): FiniteFactReceiveTransportOperation {
    if (stopped || poisoned) return queryInPool(...args);
    return ownPoolOperation(() => queryInPool(...args));
  }
  function live(...args: Parameters<NonNullable<RelayBinding['live']>>): FiniteFactReceiveTransportOperation {
    if (stopped || poisoned) return queryInPool(...args, true);
    return ownPoolOperation(() => queryInPool(...args, true));
  }
  function identityQuery(source: SyncQuery, callbacks: { batch(sequence: number, wires: readonly string[]): Promise<FiniteFactBatchReply> }, signal: AbortSignal): FiniteFactReceiveTransportOperation {
    const only = { batch: callbacks.batch };
    if (stopped || poisoned) return queryInPool(source, only, signal, false, true);
    return ownPoolOperation(() => queryInPool(source, only, signal, false, true));
  }
  /** A comparison's scope, read once, for one that may have to wait. The one finite read is held meanwhile, so an operation started by a getter on the scope is refused
   * busy, as it is once the comparison runs. Null when it is no scope. */
  function readScope(scope: NegentropyQueryScope): NegentropyQueryScope | null {
    const reading = {}; queryOccupied ??= reading;
    try { return captureNegentropyScope(scope); } finally { if (queryOccupied === reading) queryOccupied = null; }
  }
  /** Spec 05 §6: as a device read (`queryInPool`), a comparison waits for a slot only while a socket that gives it one is closing. */
  function negentropy(...[scope, initial, callbacks, signal]: Parameters<NonNullable<RelayBinding['negentropy']>>): BoundNegentropyOperation {
    const begin = (source: NegentropyQueryScope): BoundNegentropyOperation => stopped || poisoned ? negentropyInPool(source, initial, callbacks, signal) : ownPoolOperation(() => negentropyInPool(source, initial, callbacks, signal));
    // Nothing to wait for: the scope is first read once the comparison has its place.
    if (stopped || poisoned || queryOccupied || slots.size < MAX_CONNECTIONS) return begin(scope);
    // What is no scope is refused as one: `begin` never reads the caller's again.
    const captured = readScope(scope), query = captured ?? NO_SCOPE;
    if (!captured || stopped || poisoned || slots.has('device\0' + captured.endpoint) || slots.size < MAX_CONNECTIONS) return begin(query);
    return beginWithSlot(captured.endpoint, 'device', () => begin(query), signal);
  }
  /** Spec 05 §6 identity inbox: a windowless comparison of the identity's gift wraps on the identity socket, never authenticated. Like an identity read, it waits
   * (bounded) for a physical slot rather than failing busy, and retires its socket when done. */
  function identityNegentropy(scope: NegentropyQueryScope, initial: Uint8Array, callbacks: { exchange(frame: Uint8Array, signal: AbortSignal): Promise<NegentropyExchangeReply> }, signal: AbortSignal): BoundNegentropyOperation {
    const only = { exchange: callbacks.exchange };
    const captured = readScope(scope), query = captured ?? NO_SCOPE;
    const begin = (): BoundNegentropyOperation => stopped || poisoned ? negentropyInPool(query, initial, only, signal, true) : ownPoolOperation(() => negentropyInPool(query, initial, only, signal, true));
    if (!captured || !isIdentityWrapScope(captured) || stopped || poisoned || !waitable(captured.endpoint, 'identity-publication')) return begin();
    return beginWithSlot(captured.endpoint, 'identity-publication', begin, signal);
  }
  /** Begins a comparison once the pool has a slot for it, or once waiting is no use (it then reports busy). */
  function beginWithSlot(at: string, role: 'device' | 'identity-publication', begin: () => BoundNegentropyOperation, signal: AbortSignal): BoundNegentropyOperation {
    let inner: BoundNegentropyOperation | null = null, over = false, answer!: (value: Awaited<BoundNegentropyOperation['result']>) => void, settle!: () => void, fail!: (cause: unknown) => void;
    const result = new Promise<Awaited<BoundNegentropyOperation['result']>>(yes => { answer = yes; }), settled = new Promise<void>((yes, no) => { settle = yes; fail = no; });
    void settled.catch(() => {});
    const waiting = new AbortController(), admittedRevision = pauseRevision, stopWaiting = (): void => waiting.abort();
    const unavailable = (reason: 'cancelled' | 'closed'): void => {
      over = true; answer({ stop: { kind: 'unavailable', reason }, sentFrames: 0, receivedFrames: 0, binaryBytes: 0 }); settle();
    };
    signal.addEventListener('abort', stopWaiting, { once: true });
    void (async () => {
      for (let wakes = SLOT_WAKES; !over && !signal.aborted && !stopped && !poisoned && wakes > 0; wakes--) {
        // As `acquire` does for a read: a socket with nothing on it gives way (a finished publication, or another relay's turn, leaves one). Otherwise an identity
        // comparison waits out the limit for a slot to change and reports busy (the inbox leaves this relay until its next pass), and a device one is busy at once.
        // One socket at a time: a retiring one is already freeing the slot, and its retirement wakes this loop.
        if (!slots.has(role + '\0' + at) && slots.size >= MAX_CONNECTIONS) closeIdleSlot();
        if (!(role === 'device' ? slotComing(at) : waitable(at, role))) break;
        if (!await nextSlotChange(CONNECT_TIMEOUT_MS, waiting.signal)) break;
      }
      signal.removeEventListener('abort', stopWaiting);
      if (over) return;
      // The pool was paused meanwhile: what waited opens nothing afterwards.
      if (role === 'device' && !stopped && !poisoned && pauseRevision !== admittedRevision) { unavailable('cancelled'); return; }
      inner = begin();
      void inner.result.then(answer); void inner.settled.then(settle, fail);
    })();
    return { result, settled, cancel(reason) {
      if (inner) { inner.cancel(reason); return; }
      if (over) return; waiting.abort(); unavailable(reason ?? 'cancelled');
    } };
  }
  /** Spec 09 B.8: the reader's finite read on the calendar socket. It never authenticates (challenges are dropped before they reach it); a relay that closes the
   * subscription with `auth-required:` ends it `auth-required`. Only events of the filter's kind and author are kept (the page verifies them). The socket is the read's
   * alone while it runs and retires when it is done, so the next read finds the slot free; the read settles once it has retired. */
  function calendarReadInPool(source: { endpoint: string; filter: CalendarReadFilter }, signal: AbortSignal): CalendarReadOperation {
    let answer!: (value: CalendarReadResult) => void, settle!: () => void;
    const result = new Promise<CalendarReadResult>(yes => { answer = yes; }), settled = new Promise<void>(yes => { settle = yes; });
    let endpoint: string | null = null, filter: CalendarReadFilter | null = null;
    try { const target: unknown = source.endpoint; endpoint = typeof target === 'string' && target.length > 0 && target.length <= 4096 ? target : null; filter = captureCalendarReadFilter(source.filter); }
    catch { endpoint = null; }
    const events: string[] = [];
    let bytes = 0, done = false, physical = false, requested = false, slot: Slot | null = null, subscription: string | null = null;
    let readTimer = (): void => {}, connectTimer = (): void => {}, off = (): void => {};
    const operation: Operation = { starting: false, early: [], queryMachine: { receive: frame },
      // The socket failed (`failed`), or the pool paused, closed or dropped this relay (`cancelled`).
      finish(outcome) { end(outcome.kind === 'error' ? 'failed' : 'cancelled'); } };
    function physicalDone(): void { if (physical) return; physical = true; settle(); }
    function retire(): void {
      const connection = slot;
      if (!connection) { physicalDone(); return; }
      connection.operations.delete(operation); connection.used = ++use;
      // A calendar socket carries this read alone: dropping it finishes nothing else.
      if (connection.state !== 'retiring' && connection.state !== 'closed') drop(connection, { kind: 'unavailable', reason: 'closed' });
      void Promise.resolve(connection.connection.retired).then(() => { releaseNative(connection); physicalDone(); }, physicalDone);
    }
    function end(stop: CalendarReadStop): void {
      if (done) return; done = true;
      safe(readTimer); safe(connectTimer); safe(off);
      const connection = slot;
      // The subscription is closed while the socket still stands, whatever ended it.
      if (connection && requested && current(connection) && connection.state === 'ready') {
        const method = connection.connection.sendWire;
        safe(() => method.call(connection.connection, JSON.stringify(['CLOSE', subscription])));
      }
      answer({ stop, events: [...events] }); events.length = 0;
      retire();
    }
    function frame(raw: unknown): void {
      if (done || subscription === null || typeof raw !== 'string' || subscriptionOf(raw) !== subscription) return;
      // An event that cannot fit what is left of the byte budget ends the read before it is parsed.
      if (raw.length > 2 * CALENDAR_READ_MAX_BYTES || wireBytes(raw, CALENDAR_READ_MAX_BYTES + 1) > CALENDAR_READ_MAX_BYTES - bytes + 256) { end('limit'); return; }
      let value: unknown;
      try { value = JSON.parse(raw); } catch { return; }
      if (!Array.isArray(value) || value[1] !== subscription) return;
      if (value[0] === 'EOSE') { end('eose'); return; }
      if (value[0] === 'CLOSED') {
        // A CLOSED that will not pass by itself (an AUTH demand, `blocked:`, `restricted:`) is told apart, so the publisher can stop asking (spec 09 B.2).
        const why = typeof value[2] === 'string' ? value[2] : '';
        end(why.startsWith('auth-required:') ? 'auth-required' : why.startsWith('blocked:') ? 'blocked' : why.startsWith('restricted:') ? 'restricted' : 'closed'); return;
      }
      if (value[0] !== 'EVENT' || value.length !== 3) return;
      const event = pickEvent(value[2]);
      if (!event || event.kind !== filter!.kinds[0] || event.pubkey !== filter!.authors[0]) return;
      const wire = wireJson(event), size = wireBytes(wire, CALENDAR_READ_MAX_BYTES + 1);
      if (events.length >= CALENDAR_READ_EVENTS_MAX || bytes + size > CALENDAR_READ_MAX_BYTES) { end('limit'); return; }
      events.push(wire); bytes += size;
    }
    function request(): void {
      const connection = slot!;
      if (done || !current(connection) || connection.state !== 'ready' || !connection.operations.has(operation)) return;
      subscription = mintSubscription(operation);
      const clear = ports.timers.schedule(CALENDAR_READ_TIMEOUT_MS, () => end('timeout'));
      if (done) { safe(clear); return; } readTimer = clear;
      try { connection.connection.sendWire(JSON.stringify(['REQ', subscription, filter])); requested = true; }
      catch { end('failed'); }
    }
    const cancel = (): void => end('cancelled');
    if (stopped || poisoned || !endpoint || !filter) { end('failed'); return { result, settled, cancel() {} }; }
    if (signal.aborted) { end('cancelled'); return { result, settled, cancel() {} }; }
    off = () => signal.removeEventListener('abort', cancel); signal.addEventListener('abort', cancel, { once: true });
    const at = endpoint;
    // As an identity read waits for the pool's budget (spec 05 §6): through at most `SLOT_WAKES` slot changes, each within `CONNECT_TIMEOUT_MS`, then `busy`.
    let wakes = SLOT_WAKES;
    function take(): void {
      if (done) return;
      if (stopped || poisoned) { end('failed'); return; }
      let acquired: Slot | null;
      try { acquired = acquire(at, operation, 'calendar-publication'); } catch { end('failed'); return; }
      if (!acquired) {
        if (wakes-- > 0 && waitable(at, 'calendar-publication')) {
          void nextSlotChange(CONNECT_TIMEOUT_MS, signal).then(changed => { if (done) return; if (changed) take(); else end(signal.aborted ? 'cancelled' : 'busy'); });
          return;
        }
        end('busy'); return;
      }
      slot = acquired;
      if (!current(acquired)) { end('failed'); return; }
      if (acquired.state === 'ready') { request(); return; }
      const clear = ports.timers.schedule(CONNECT_TIMEOUT_MS, () => end('timeout'));
      if (done) { safe(clear); return; } connectTimer = clear;
      void connect(acquired).then(() => {
        if (done || !current(acquired)) return;
        safe(connectTimer); ready(acquired); request();
      }, () => end('failed'));
    }
    take();
    return { result, settled, cancel };
  }
  function calendarRead(source: { endpoint: string; filter: CalendarReadFilter }, signal: AbortSignal): CalendarReadOperation {
    if (stopped || poisoned) return calendarReadInPool(source, signal);
    return ownPoolOperation(() => calendarReadInPool(source, signal));
  }
  function pause(): void {
    pauseRevision++;
    for (const slot of [...slots.values()]) drop(slot, { kind: 'unavailable', reason: 'cancelled' });
  }
  return {
    send, publishIdentity, beginSend, beginIdentityPublication, beginCalendarPublication, calendarRead, retired: poolPhysical.settled, query, identityQuery, identityNegentropy, live, negentropy, pause,
    retain(endpoints) { for (const slot of [...slots.values()]) if (!endpoints.has(slot.endpoint)) drop(slot, { kind: 'unavailable', reason: 'cancelled' }); },
    async close() { if (stopped) return; stopped = true; pause(); listeners.clear(); poolPhysical.finish(); },
    subscribeConnection(fn) { if (stopped) return () => {}; listeners.add(fn); return () => { listeners.delete(fn); }; },
  };
}
