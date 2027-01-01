import type { Clock, Fathom } from '../core';
import { farewellRecord, outboxQuorum, planOutbox, reduceEndpoint, type AttemptOutcome, type OutboxConfiguration, type ReservedAttempt } from '../core/sync/outbox';
import type { RecordCapabilityRefusal, RecordPublicationRelay, RecordRelayOutcome } from '../core/sync/record-publication-capability-types';
import { hasRemovedDevice, keysWaitingFor, shownKeysWaiting, worseKeysWaiting, type KeysWaiting } from './keys-waiting';
import type { OutboxSendInput } from './outbox-driver';
import type { Timers } from './runtime-ports';
import { boundDevicesKey, wrapBasis } from './wrap-router';

/** The pool view's two owned publication channels: the device-authenticated one and the separate unauthenticated identity one (spec 05 §6). */
export interface WrapTransport {
  beginFactPublication(input: OutboxSendInput, signal: AbortSignal): { readonly result: Promise<AttemptOutcome>; readonly settled: Promise<void> };
  beginIdentityPublication?(input: OutboxSendInput, signal: AbortSignal): { readonly result: Promise<AttemptOutcome>; readonly settled: Promise<void> };
}
export interface WrapPublisherPorts {
  core: Fathom;
  /** The publish lane still owns this Core, the network lock and the transport. */
  live(): boolean;
  transport: WrapTransport;
  clock: Clock;
  timers: Timers;
  /** A relay accepted a wrap (the panel's last sync). */
  synced?(): void;
  /** Resolves when the outbox driver's event sends in flight at the call have ended (an upload is not waited for): each pass waits for it, and then passes over each relay a fact is still due on, so facts go first there. */
  idle?(): Promise<void>;
  /** The facts the outbox driver holds back under this queue revision: not due for it, so they never keep a relay's wraps waiting. */
  deferred?(revision: string): readonly ReservedAttempt[];
  /** The record envelope is over the publish limit (spec 05 §5): staged nothing, shown in the Sync panel; null once staging succeeds again. */
  blocked?(reason: 'record-too-large' | null): void;
  /** Keys may not have reached the family's devices: the fan-out or a publication was refused for a reason that doesn't pass by itself (04 §6): a rotation's keys once a device was removed, any
   * keys while this device's store is too large. Null once they are not refused. Shown in the Sync panel. */
  keysWaiting?(why: KeysWaiting | null): void;
  /** Whether this device has read the family's facts since it opened or was cut off (spec 04 §5). Until then none of its own keys are made ready or sent; the record's versions go out all the same. */
  factsRead?(): boolean;
  /** Whether a device's own facts are still being read while the others' are (spec 04 §5): it gets none of this device's keys until they are, and nobody else waits for it. */
  readingStill?(device: string): boolean;
  /** Whether they wait for that now, with another device in the family to give them to. Shown in the Sync panel. */
  ownKeysWait?(waits: boolean): void;
  /** Whether some of a tier's keys were left out because a device takes 256 of a tier (spec 04 §5). Shown in the Sync panel. */
  keysLeftOut?(some: boolean): void;
  /** Whether a staged wrap that this device can send isn't on enough relays yet (spec 05 §5). For the header. */
  unsent?(some: boolean): void;
  /** Every configured relay answered an identity-addressed wrap with an AUTH demand (spec 05 §6: identity connections never authenticate), so none can be sent from
   * here (true); false once a relay takes one again, or the relays change. */
  identityRefused?(refused: boolean): void;
  /** spec 05 §1 (2 -> 1, M4 task 11b): the farewell to the relays the switch left is complete (true): the switching version's `family` fact and every envelope staged
   * for it have an answer from each of those relays. Then nothing else is sent. */
  farewellDone?(done: boolean): void;
  /** Delay of the first pass after the lane starts (default START_DELAY_MS). */
  startDelayMs?: number;
  onError(error: unknown): void;
}
export interface WrapPublisher {
  /** A new accepted record, key access or queue change, start, or Sync now: stage, then publish what is due. */
  trigger(): void;
  stop(): void;
  /** Cancel the work in flight and resolve once its physical terminal has settled; a later trigger starts again. The transport pauses only after this, so a pause does not cancel a publication that is mid-send (a termination would retire it unconfirmed anyway, spec 05 §6). */
  pause(): Promise<void>;
  /**
   * Weekly repair (spec 05 §6): offers each queued root lock to a guardian's identity again to each configured relay that has accepted it, as relays prune gift wraps;
   * one not yet accepted is this lane's to send anyway. `answered` holds what is done (the owner keeps it, so a new publisher does not start over). Resolves true once every relay
   * has answered for every lock or been given up on for this time, false when this publisher stops first.
   */
  repairLocks(answered: Set<string>): Promise<boolean>;
  /** A dispatched wrap publication has not yet physically settled. */
  inFlight(): boolean;
  settled(): Promise<void>;
}

/** Local backoff after a dispatch that was not attempted (offline, cancelled, the relay asked an identity socket for AUTH). Receipts own every other retry. */
const UNAVAILABLE_BACKOFF_SEC = [30, 120, 600] as const;
/** A wrap whose proof refused for good (not this device's to publish, an older record's, a recipient no longer bound) is skipped until the basis changes or this long has passed. */
const DEAD_RETRY_SEC = 600;
/** How soon a staging refused because this device's store is too large is tried again under the same basis: erasing can bring the store back under the size, and each try reads all of it. */
const STAGE_LARGE_SEC = 600;
/** How soon a staging round the snapshot moved under is run again. */
const STAGE_AGAIN_SEC = 5;
/** While the family's facts aren't read yet, keys are looked at again after this long at the latest; reading them brings a pass at once. */
const FACTS_READ_AGAIN_SEC = 60;
/** The pool's Worker takes this many event publications at a time. With facts due on as many relays the driver may use them all, so no wrap is sent meanwhile. */
const PUBLICATION_SLOTS = 4;
/** Repair of root locks gives up on a relay once it has failed in this many runs, over at least this long: the pass ends, and the next week's asks it again. A relay offline for some minutes is
 * waited for. */
const LOCK_REPAIR_RUNS = 3, LOCK_REPAIR_SEC = 3600;
/** How soon a relay a fact holds is looked at again. */
const FACT_WAIT_SEC = 5;
/** Staging rounds per pass: each round makes at most eight envelopes (default), so a family with many devices takes several. */
const MAX_STAGE_ROUNDS = 8;
/** The lane's opening facts go first: the wrap half's first pass waits this long. */
export const START_DELAY_MS = 2_000;
/** Retry a proof interrupted by a snapshot change. A fact or receipt can invalidate the read without changing the record, keys or vault configs.
 * Marking that wrap dead could delay the managing guardian's prompt for a joining device by ten minutes. */
const TRANSIENT = new Set<RecordCapabilityRefusal>(['busy', 'closed', 'not-writer', 'aborted', 'attempt-limit', 'attempt-in-flight', 'stale-record', 'stale-capability', 'invalid-clock']);

/** Maps the pool's attempt outcome onto the capability's closed relay outcome. `authorization-unavailable` is an identity socket's AUTH demand, or a device AUTH failure. */
function relayOutcome(outcome: AttemptOutcome, identity: boolean): RecordRelayOutcome {
  if (outcome.kind === 'unavailable' && outcome.reason === 'authorization-unavailable') return identity ? { kind: 'unavailable', reason: 'authentication-required' } : { kind: 'unavailable', reason: 'signer-unreachable' };
  return outcome as RecordRelayOutcome;
}

/** The capability's relay port over the pool view. Identity-addressed wraps go only to the identity channel; without one they are not sent.
 * `identity` observes each identity-channel outcome by relay (the panel's "every relay asks for AUTH" line). */
export function wrapRelay(transport: WrapTransport, identityOutcome?: (endpoint: string, outcome: RecordRelayOutcome) => void): RecordPublicationRelay {
  const call = (identity: boolean) => (input: { endpoint: string; eventId: string; eventWire: string }, signal: AbortSignal) => {
    const method = identity ? transport.beginIdentityPublication : transport.beginFactPublication;
    if (typeof method !== 'function') return { result: Promise.resolve<RecordRelayOutcome>({ kind: 'unavailable', reason: 'closed' }), settled: Promise.resolve() };
    const operation = method.call(transport, { endpoint: { id: input.endpoint, url: input.endpoint, aliases: [input.endpoint] }, payload: { kind: 'event', eventId: input.eventId, wire: input.eventWire } }, signal);
    return { result: operation.result.then(outcome => {
      const mapped = relayOutcome(outcome, identity);
      if (identity && identityOutcome) { try { identityOutcome(input.endpoint, mapped); } catch { /* An observer grants nothing. */ } }
      return mapped;
    }), settled: operation.settled };
  };
  return { send: call(false), publishIdentity: call(true) };
}

/**
 * The publish lane's gift-wrap half (spec 05 §5–6, M4 task 5): after each accepted record change in mode 2 the managing guardian's device stages the record's
 * envelopes (`ensureRecordFanout`) and every adult's device its owner-family epoch history (`ensureFamilyEpochFanout`) and its linked children's `own` epochs
 * (`ensureChildEpochFanout`); then each staged wrap (those, and
 * a re-root's identity root locks, device root deliveries and root hellos) is offered to
 * each configured relay through the role-aware capability (`wrapPublication`): a fresh current proof under the writer lock, dispatch outside it on the
 * device or identity channel the proof names, receipt merged back. One wrap and relay at a time (the capability has one slot). A bare stored wrap
 * (received, imported, a child root lock) has no queue row or local origin and is never offered.
 */
export function createWrapPublisher(ports: WrapPublisherPorts): WrapPublisher {
  const { core, clock, timers } = ports;
  /** Relays whose last answer to an identity-addressed wrap was an AUTH demand. */
  const identityAuth = new Set<string>();
  const relay = wrapRelay(ports.transport, (endpoint, outcome) => {
    if (outcome.kind === 'unavailable' && outcome.reason === 'authentication-required') identityAuth.add(endpoint);
    else if (outcome.kind !== 'unavailable') identityAuth.delete(endpoint);
  });
  let identityRefused = false;
  function reportIdentity(relays: readonly string[]): void {
    for (const endpoint of [...identityAuth]) if (!relays.includes(endpoint)) identityAuth.delete(endpoint);
    const refused = relays.length > 0 && relays.every(endpoint => identityAuth.has(endpoint));
    if (refused === identityRefused) return;
    identityRefused = refused;
    try { ports.identityRefused?.(refused); } catch (error) { report(error); }
  }
  /** The current run's cancellation: `pause` aborts it (a later trigger starts afresh), `stop` for good. */
  let stopping = new AbortController(), inFlight = 0;
  /** Which purpose proved each wrap, so later passes try that one first. */
  const purpose = new Map<string, 'record' | 'epoch' | 'reroot' | 'hello' | 'history'>();
  /** Local backoff per wrap and relay: [until (sec), step]. */
  const backoff = new Map<string, [number, number]>();
  /** Wraps refused for good under `deadBasis`, with the time they were refused. */
  const dead = new Map<string, number>();
  /** The basis retirement last ran under, and whether a proof since said `superseded` (spec 05 §5: superseded wraps leave the queue). */
  let retiredBasis = '', retireWanted = false;
  let deadBasis = '', running: Promise<void> | null = null, again = false, reread = false, stopped = false, wake: (() => void) | null = null;
  /** What this run has sent, and whether its receipt was stored. */
  const sentThisRun = new Map<string, boolean>();
  /** Relays that ended an attempt in this run with a timeout or a connection error, and when the receipt that failed there is due: passed over for the rest of the run,
   * so a relay that is down costs one timeout a run and not one for each wrap (spec 05 §5). */
  const down = new Map<string, number>();
  /** Relays that failed a root lock's repair in this run: no other lock is tried there until the next. Only the repair reads it, as the other wraps may go on another connection. */
  const lockDown = new Map<string, number>();
  /** The wrap that last failed so at each relay. The next run starts there with the one after it, so one wrap does not take every try. Forgotten once the relay answers. */
  const failedAt = new Map<string, string>();
  /** The repair asked for and not yet finished. */
  let repair: { readonly answered: Set<string>; /** Per relay: the runs it failed a lock in, and when the first was. */ readonly failed: Map<string, { runs: number; since: number }>;
    readonly done: Promise<boolean>; finish(all: boolean): void } | null = null;
  const report = (error: unknown): void => { try { ports.onError(error); } catch { /* A report grants nothing. */ } };
  const factsRead = (): boolean => ports.factsRead?.() !== false;
  const alive = (): boolean => !stopped && !stopping.signal.aborted && ports.live();

  /** The basis staging last finished under with nothing left to stage: a new record, key access or device binding stages again. */
  let stagedBasis = '';
  /** Why the last staging, and each wrap's last epoch proof, left a rotation's keys waiting (`KeysWaiting`). Undefined until a staging has finished under the present basis: a round
   * cut short says nothing, and what a staging found under an old basis is no answer about a new one. */
  let stageWaiting: KeysWaiting | null | undefined = undefined, stageWaitingBasis = '';
  const wrapWaiting = new Map<string, KeysWaiting>();
  /** Keys line, part 2 (R1-P): wraps whose last epoch-lane answer was `invalid-local-state` or `scope-too-large`, with the staging basis it was given under. A pass whose staging was cut short
   * still proves what is staged, so an earlier delivery can be proved before its replacement exists; once staging completes under that basis, its dead mark and keys
   * answer are forgotten and it is proved again on that pass. */
  const provedInvalid = new Map<string, string>();
  let toldUnsent: boolean | null = null;
  /** Every pass reports, and the owner of the line ignores a repeat: a new publisher (the lifecycle makes one per record and per return) must clear what an old one left, and a removal can raise the line between passes. */
  function reportWaiting(snapshot: NonNullable<ReturnType<Fathom['snapshot']>>): void {
    if (stageWaiting === undefined) return;
    const next = shownKeysWaiting([...wrapWaiting.values()].reduce<KeysWaiting | null>(worseKeysWaiting, stageWaiting), hasRemovedDevice(snapshot));
    try { ports.keysWaiting?.(next); } catch (error) { report(error); }
  }
  /** The last staging was cut short (`stage`): a timer brings the next pass, as nothing else need. */
  let stageAgain = false;
  /** While a cut-short staging is held for its re-run: when it is due (sec). A trigger before then publishes but never stages, and leaves this unchanged, so constant
   * triggers neither bring the staging forward nor push it out; the pass schedules a wake-up for it. Null once a round was not cut short. */
  let stageHoldUntil: number | null = null;
  /** When a staging that ended refused for this device's size is run again although its basis has not changed (sec). */
  let stageLargeUntil: number | null = null;
  async function stage(recordId: string, managing: boolean, adult: boolean): Promise<boolean> {
    let complete = true, waiting: KeysWaiting | null = null; const leftOut = new Map<unknown, boolean>();
    const keys = adult && factsRead();
    // The driver of the live lane brings the next pass once the facts are read.
    if (adult && !keys) complete = false;
    // `stale-record`, or `busy`, says this round did not look: the snapshot moved under it, which is often the same record and basis (a fact arriving, say), so no
    // new basis would stage it again and a new device's record copy and keys would wait for the family's next change (spec 05 §5). Staged again shortly.
    const cutShort = (reason: string): boolean => { if (reason !== 'stale-record' && reason !== 'busy') return false; complete = false; stageAgain = true; return true; };
    const recordRound = () => core.ensureRecordFanout({ expectedRecord: recordId, signal: stopping.signal });
    // Every guardian's devices also deliver the `own` tier of each child with a link from that guardian to the child's devices, and each of its audience tiers to
    // every other guardian's devices and its child members' (04 §5, M4 task 10, Ruling 6).
    const historyRound = () => core.ensureRecordHistory({ expectedRecord: recordId, signal: stopping.signal });
    const farewell = core.snapshot()?.ledger.record.storage.mode === 1;
    const rounds = [...(managing ? [...(farewell && typeof core.ensureRecordHistory === 'function' ? [historyRound] : []), recordRound] : []),
      ...(keys ? [() => core.ensureFamilyEpochFanout({ expectedRecord: recordId, signal: stopping.signal }),
        () => core.ensureChildEpochFanout({ expectedRecord: recordId, signal: stopping.signal })] : [])];
    // Spec 06 §5 (d) (M4 task 11b): a device this one bound (a camera flow, or itself) that the record does not list yet is told to the managing guardian.
    if (adult && !managing && typeof core.ensureDevicesHellos === 'function') {
      // A failure here is reported and never stops the record and epoch fan-out below.
      try {
        const told = await core.ensureDevicesHellos({ expectedRecord: recordId });
        if (told.kind === 'refused' && told.reason !== 'sender-not-bound' && !cutShort(told.reason)) report(new Error(`devices hello not stored: ${told.reason}`));
      } catch (error) { report(error); complete = false; }
    }
    // Spec 01 §3, §6 (M4 task 11c): a guardian who is joining gets a copy of every accepted record version, so their first device starts from the first one.
    if (managing && typeof core.ensureGuardianChains === 'function') {
      try {
        const copied = await core.ensureGuardianChains({ expectedRecord: recordId });
        if (copied.kind === 'refused' && copied.reason !== 'sender-not-bound' && !cutShort(copied.reason) && copied.reason !== 'not-managing' && copied.reason !== 'not-mode2') report(new Error(`guardian chain not stored: ${copied.reason}`));
        if (copied.kind === 'stored' && copied.count > 0) complete = false;
      } catch (error) { report(error); complete = false; }
    }
    // Spec 04 §3, 01 §6 step 3 (M4 task 11c part 3): each guardian's device keeps every other guardian holding a queued or sent lock of each child's current
    // root it holds (a sweep: after a re-root, a lock retired unsent, a guardian or child added while this device could not lock). The basis includes the
    // vault configs and key access, so a successor named or a root installed sweeps again.
    if (keys && typeof core.ensureGuardianRootLocks === 'function') {
      try {
        const swept = await core.ensureGuardianRootLocks({ expectedRecord: recordId });
        if (swept.ok && swept.remaining) complete = false;
        if (!swept.ok && !cutShort(swept.reason) && swept.reason !== 'not-writer') report(new Error(`guardian root locks not stored: ${swept.reason}`));
      } catch (error) { report(error); complete = false; }
    }
    for (const round of rounds) {
      for (let n = 0; n < MAX_STAGE_ROUNDS && alive(); n++) {
        const result = await round();
        // Too large to publish: fails here, once per basis, never a retry loop on the wire; the panel says so until a staging succeeds.
        if (round === recordRound) {
          const blocker = result.kind === 'refused' && (result.reason === 'record-too-large' || result.reason === 'envelope-too-large') ? 'record-too-large' as const
            : result.kind === 'refused' ? undefined : null;
          if (blocker !== undefined) { try { ports.blocked?.(blocker); } catch (error) { report(error); } }
        }
        if (result.kind === 'refused') {
          if (round === historyRound) complete = false;
          if (round !== recordRound) waiting = worseKeysWaiting(waiting, keysWaitingFor(result.reason));
          if (result.reason === 'storage-error' || result.reason === 'invalid-local-state') report(new Error(`gift-wrap staging refused: ${result.reason}`));
          cutShort(result.reason);
          if (result.reason === 'aborted' || result.reason === 'cancelled' || result.reason === 'storage-error') complete = false;
          break;
        }
        if (round === historyRound && result.waitingForBindings > 0) complete = false;
        if (round !== recordRound && round !== historyRound) leftOut.set(round, 'leftOut' in result && (result.leftOut ?? 0) > 0);
        // A child's or audience scope that staged nothing while the others went on (M4 task 10), judged as a whole round's refusal is: a store failure keeps
        // the basis open (the next run stages again); a scope waiting on a binding or keys (`state-not-ready`, `missing-keys`) is staged again when those
        // arrive, which changes the basis, and says so meanwhile; this device's own binding or listing (`sender-not-bound`, 04 §5) does the same; anything else is reported once per basis.
        for (const reason of ('failed' in result ? result.failed : undefined) ?? []) {
          if (reason === 'storage-error') { complete = false; continue; }
          if (cutShort(reason)) continue;
          if (reason !== 'state-not-ready' && reason !== 'missing-keys' && reason !== 'sender-not-bound') report(new Error(`gift-wrap staging refused for one scope: ${reason}`));
          waiting = worseKeysWaiting(waiting, keysWaitingFor(reason));
        }
        if (result.kind !== 'committed' || result.remaining === 0) break;
        if (n === MAX_STAGE_ROUNDS - 1) { complete = false; if (round === historyRound) stageAgain = true; }
      }
    }
    // A round cut short (busy, stopping) says nothing about what it didn't reach, so it keeps what the last run found.
    if (alive() && (complete || waiting !== null)) stageWaiting = waiting;
    const some = [...leftOut.values()].includes(true);
    if (alive() && (some || complete && keys)) { try { ports.keysLeftOut?.(some); } catch (error) { report(error); } }
    stageLargeUntil = waiting === 'too-large' ? clock.nowSeconds() + STAGE_LARGE_SEC : null;
    return complete;
  }
  /** `taken`: a fact has the relay's event slot. `outcome` only with `sent`: what the relay answered, or how the attempt ended. `unavailable`: a dispatch that was not attempted, and why. */
  type Attempt = { kind: 'sent' | 'later' | 'dead' | 'busy' | 'taken'; at?: number; outcome?: RecordRelayOutcome; stored?: boolean; unavailable?: Extract<RecordRelayOutcome, { kind: 'unavailable' }>['reason'] };
  async function attempt(recordId: string, wrapId: string, endpoint: string, repairing = false): Promise<Attempt> {
    const port = core.wrapPublication();
    const lanes = {
      record: { prepare: port.prepareRecordPublication, begin: port.beginRecordPublication, release: port.releaseRecordPublication },
      epoch: { prepare: port.prepareEpochPublication, begin: port.beginEpochPublication, release: port.releaseEpochPublication },
      reroot: { prepare: repairing ? port.prepareRootLockRepair : port.prepareRerootPublication, begin: port.beginRerootPublication, release: port.releaseRerootPublication },
      history: { prepare: port.prepareHistoryPublication, begin: port.beginHistoryPublication, release: port.releaseHistoryPublication },
      hello: { prepare: port.prepareHelloPublication, begin: port.beginHelloPublication, release: port.releaseHelloPublication },
    };
    const known = purpose.get(wrapId), keys = factsRead();
    // Spec 04 §5: whoever a key was meant for may have been removed since; one made ready before a stop waits here too.
    if (!keys && repairing) return { kind: 'busy' };
    const order = (repairing ? ['reroot'] as const : ['record', 'epoch', 'reroot', 'hello', 'history'] as const).filter(which => typeof lanes[which].prepare === 'function' && (keys || which !== 'epoch' && which !== 'reroot')).sort((a, b) => (a === known ? -1 : 0) - (b === known ? -1 : 0));
    for (const which of order) {
      if (!alive()) return { kind: 'busy' };
      const options = { expectedRecord: recordId, wrapId, endpoint, signal: stopping.signal };
      const prepared = await lanes[which].prepare(options);
      // Any lane that owns the wrap settles it: a re-root wrap is asked of the epoch lane first, and that lane's refusal says nothing about it.
      const waiting = which === 'epoch' && prepared.kind === 'refused' ? keysWaitingFor(prepared.reason) : null;
      if (waiting) wrapWaiting.set(wrapId, waiting);
      else if (prepared.kind === 'ready' || prepared.reason === 'already-accepted' || prepared.reason === 'retry-not-due' || prepared.reason === 'superseded') wrapWaiting.delete(wrapId);
      if (which === 'epoch') { if (prepared.kind === 'refused' && (prepared.reason === 'invalid-local-state' || prepared.reason === 'scope-too-large')) provedInvalid.set(wrapId, stageWaitingBasis); else provedInvalid.delete(wrapId); }
      else if (prepared.kind === 'ready' || prepared.reason === 'superseded') provedInvalid.delete(wrapId);
      if (prepared.kind === 'refused') {
        if (prepared.reason === 'attempt-in-flight') return { kind: 'taken' };
        if (TRANSIENT.has(prepared.reason)) return { kind: 'busy' };
        // A local read or proof that failed for this wrap: its own backoff, and the pass goes on with the others.
        if (prepared.reason === 'storage-error') { report(new Error('gift-wrap proof could not read local state')); return { kind: 'later', at: holdOff(wrapId, endpoint) }; }
        // Never publishable again: the next pass retires its queue row and sealed origin.
        if (prepared.reason === 'superseded') { retireWanted = true; reread = true; return { kind: 'dead' }; }
        if (prepared.reason === 'already-accepted' || prepared.reason === 'retry-not-due') { purpose.set(wrapId, which); return { kind: 'later' }; }
        continue;
      }
      purpose.set(wrapId, which);
      if (!alive()) { lanes[which].release(prepared.token); return { kind: 'busy' }; }
      // Asked again at the last moment: a relay or a device can have come since.
      if ((which === 'epoch' || which === 'reroot') && (!factsRead() || ports.readingStill?.(prepared.recipient))) { lanes[which].release(prepared.token); return { kind: 'later', at: clock.nowSeconds() + FACTS_READ_AGAIN_SEC }; }
      const operation = lanes[which].begin(prepared.token, relay);
      inFlight++;
      let result: Awaited<typeof operation.result>;
      try {
        result = await operation.result;
        try { await operation.settled; } catch (error) { report(error); }
      } finally { inFlight--; }
      if (result.kind === 'unavailable') return { kind: 'busy' };
      if (result.outcome.kind === 'unavailable') return { kind: 'later', at: holdOff(wrapId, endpoint), unavailable: result.outcome.reason };
      // An accepted receipt stays as it is, so a repair that failed has only the local back-off to wait on: it is kept to lengthen.
      if (repairing && result.outcome.kind === 'error') return { kind: 'sent', outcome: result.outcome, at: holdOff(wrapId, endpoint) };
      backoff.delete(`${wrapId}\0${endpoint}`);
      if (result.outcome.kind === 'accepted') { try { ports.synced?.(); } catch (error) { report(error); } }
      return { kind: 'sent', outcome: result.outcome, stored: result.receipt === 'applied' };
    }
    if (!keys) return { kind: 'later', at: clock.nowSeconds() + FACTS_READ_AGAIN_SEC };
    // Neither proof holds: not this device's to publish (received, an older record's, a recipient no longer bound).
    return { kind: 'dead' };
  }
  function holdOff(wrapId: string, endpoint: string): number {
    const key = `${wrapId}\0${endpoint}`, step = backoff.get(key)?.[1] ?? 0;
    const until = clock.nowSeconds() + UNAVAILABLE_BACKOFF_SEC[Math.min(step, UNAVAILABLE_BACKOFF_SEC.length - 1)]!;
    backoff.set(key, [until, step + 1]);
    return until;
  }
  async function pass(): Promise<number | null> {
    // Facts first: staging and wraps wait for the driver's event sends in flight (each bounded), not for an upload or for everything due after them: a relay with a long queue, or one
    // that is down, would hold back every relay's wraps. What is due after them is passed over relay by relay below.
    // Never waited past a stop or pause: the driver's own close waits for this lane (a cycle otherwise).
    if (ports.idle) {
      const signal = stopping.signal;
      await new Promise<void>(resolve => {
        if (signal.aborted) { resolve(); return; }
        signal.addEventListener('abort', () => resolve(), { once: true });
        ports.idle!().then(() => resolve(), () => resolve());
      });
    }
    if (!alive()) return null;
    const snapshot = core.snapshot(), record = snapshot?.ledger.record;
    if (!snapshot || !record || !core.writable) return null;
    // spec 05 §1 (2 -> 1, M4 task 11b): after the switch back to mode 1 the switching device stages that version's envelopes once more, for the relays it left.
    const farewell = record.storage.mode === 1 && farewellRecord(snapshot.records);
    if (record.storage.mode !== 2 && !farewell) return null;
    const person = core.person, managing = record.managing === person, adult = !farewell && record.guardians.some(guardian => guardian.pubkey === person);
    if (farewell && !managing) return null;
    if (!adult && !farewell) { repair?.finish(true); return null; }
    // The record, key access and each vault's config (a later successor note supersedes an earlier re-root's wraps, which are then retired).
    const basis = wrapBasis(snapshot, core.keyAccessRevision);
    if (basis !== deadBasis) { dead.clear(); wrapWaiting.clear(); deadBasis = basis; }
    const retirementBasis = JSON.stringify([basis, boundDevicesKey(snapshot)]);
    if (retirementBasis !== retiredBasis || retireWanted) {
      retireWanted = false;
      const port = core.wrapPublication();
      if (typeof port.retireSuperseded === 'function') {
        const retired = await port.retireSuperseded({ expectedRecord: record.eventId });
        if (retired.kind === 'retired') retiredBasis = retirementBasis;
        else if (retired.reason === 'storage-error') report(new Error('superseded gift wraps could not be retired'));
        if (!alive()) return null;
      }
    }
    // A re-bind, a removal or a new device changes who gets envelopes, even when the number of bindings stays the same.
    const bound = boundDevicesKey(snapshot);
    // So does one that isn't held back any longer, or is from now on (`LedgerInput.heldBack`): nothing else changes when the person answers about it.
    const staging = JSON.stringify([basis, bound, ...[...snapshot.ledger.heldBack ?? []].sort()]);
    if (staging !== stageWaitingBasis) {
      // R1-P: an epoch proof's `invalid-local-state` given under the old staging basis says nothing about the new one (a device bound or removed since, with the
      // same wrap basis, so the dead marks above stay): those wraps are proved again, at most once per staging basis. No other mark is forgotten.
      for (const wrapId of provedInvalid.keys()) { dead.delete(wrapId); wrapWaiting.delete(wrapId); }
      stageWaiting = undefined; stageWaitingBasis = staging; provedInvalid.clear();
    }
    if (staging === stagedBasis && stageLargeUntil !== null && clock.nowSeconds() >= stageLargeUntil) stagedBasis = '';
    if (staging !== stagedBasis && stageHoldUntil !== null && clock.nowSeconds() < stageHoldUntil) {
      // Held: a staging cut short runs again when due, at most one per STAGE_AGAIN_SEC however often the core settles. Publication below goes on.
    } else {
      stageAgain = false; stageHoldUntil = null;
      if (staging !== stagedBasis) {
        stagedBasis = '';
        if (await stage(record.eventId, managing, adult)) {
          stagedBasis = staging;
          // R1-P: staging completed under this basis, so what an epoch proof refused `invalid-local-state` under it before (a replacement not yet staged, say) is proved again.
          for (const [wrapId, under] of provedInvalid) if (under === staging) { dead.delete(wrapId); wrapWaiting.delete(wrapId); }
          provedInvalid.clear();
        }
        if (stageAgain) stageHoldUntil = clock.nowSeconds() + STAGE_AGAIN_SEC;
      }
    }
    const stagedAll = stagedBasis === staging;
    if (!alive()) return null;
    reportWaiting(snapshot);
    const read = await core.outbox().read();
    if (!alive() || core.snapshot()?.ledger.record.eventId !== record.eventId) return null;
    const configuration: OutboxConfiguration = read.configuration;
    if ((configuration.mode !== 2 && !(farewell && configuration.farewell)) || configuration.invalid.some(issue => issue.role === 'relay')) return null;
    let next: number | null = null;
    const soon = (at: number): void => { next = next === null ? at : Math.min(next, at); };
    if (stageHoldUntil !== null) soon(stageHoldUntil);
    if (stageLargeUntil !== null) soon(stageLargeUntil);
    const unread = adult && !factsRead();
    if (unread) soon(clock.nowSeconds() + FACTS_READ_AGAIN_SEC);
    try { ports.ownKeysWait?.(unread && Object.values(record.devices).reduce((sum, keys) => sum + keys.length, 0) > 1); } catch (error) { report(error); }
    // Staged wraps are the queue's 1059 rows; the plain outbox leaves them blocked (no generic wrap provenance) and this lane proves each one itself.
    const wraps = read.rows.filter(row => row.row.type === 'event' && row.source.kind === 'blocked' && row.source.reason === 'unknown-wrap-provenance');
    const tellUnsent = (): void => {
      const relays = configuration.relays.map(target => target.id), some = wraps.some(row => !dead.has(row.row.ref) && !outboxQuorum(row.row.relays, relays).sent);
      if (some !== toldUnsent) { toldUnsent = some; try { ports.unsent?.(some); } catch (error) { report(error); } }
    };
    tellUnsent();
    // Facts first: while the outbox driver has a fact due for a relay or in flight there (its receipt says due until it ends), wraps for that relay wait (a wrap in
    // flight holds its relay's event slot).
    // Facts the driver holds back (not ready, ignored, unavailable) are not due: wraps never wait behind them.
    const deferred = ports.deferred?.(read.revision) ?? [];
    const factsDue = new Set(planOutbox({ snapshot: read, nowSec: clock.nowSeconds(), active: true, reserved: [], deferred, cursors: { event: null, blob: null } })
      .eventsDue);
    // spec 05 §1: the envelopes of the record version that changed storage also go to the relays it left (`extra`).
    const current = new Set(configuration.relays.map(target => target.id));
    const targets = [...new Map([...configuration.relays, ...wraps.flatMap(row => row.extra ?? [])].map(target => [target.id, target])).values()];
    // Where each relay's turn starts: after the wrap that last failed there, else with the first.
    const starts = targets.map(target => { const last = failedAt.get(target.id); return last === undefined ? 0 : wraps.findIndex(row => row.row.ref === last) + 1; });
    for (let i = 0; i < wraps.length; i++) {
      for (const [n, target] of targets.entries()) {
        const row = wraps[(starts[n]! + i) % wraps.length]!, wrapId = row.row.ref, refusedAt = dead.get(wrapId);
        if (!current.has(target.id) && !row.extra?.some(value => value.id === target.id)) continue;
        if (refusedAt !== undefined && clock.nowSeconds() < refusedAt + DEAD_RETRY_SEC) { soon(refusedAt + DEAD_RETRY_SEC); continue; }
        if (!alive()) return null;
        const receipt = row.row.relays[target.id];
        // spec 05 §5: a relay that refused this wrap for its size (or an event at least this large before) is not sent it again.
        if (receipt?.state === 'ok' || row.tooLarge?.includes(target.id)) continue;
        if (factsDue.has(target.id) || factsDue.size >= PUBLICATION_SLOTS) { soon(clock.nowSeconds() + FACT_WAIT_SEC); continue; }
        const downUntil = down.get(target.id);
        if (downUntil !== undefined) { soon(downUntil); continue; }
        if (receipt?.nextAt != null && receipt.nextAt > clock.nowSeconds()) { soon(receipt.nextAt); continue; }
        // Due again within the run that sent it (a long run, or its receipt was reset meanwhile): the next run's. One whose receipt was not stored waits for a trigger.
        const before = sentThisRun.get(`${wrapId}\0${target.id}`);
        if (before !== undefined) { if (before && receipt?.nextAt != null) soon(clock.nowSeconds() + FACT_WAIT_SEC); continue; }
        const held = backoff.get(`${wrapId}\0${target.id}`);
        if (held && held[0] > clock.nowSeconds()) { soon(held[0]); continue; }
        const outcome = await attempt(record.eventId, wrapId, target.id);
        // A sent wrap has a new receipt (its retry time when not accepted): read it again in one more pass, which schedules the retry.
        // Each wrap and relay is sent at most once per run, so a receipt that did not merge can never loop.
        if (outcome.kind === 'sent') { reread = true; sentThisRun.set(`${wrapId}\0${target.id}`, outcome.stored === true); }
        if (outcome.outcome?.kind === 'error' && (outcome.outcome.code === 'timeout' || outcome.outcome.code === 'connection')) {
          const at = reduceEndpoint(receipt, { kind: 'result', outcome: outcome.outcome, nowSec: clock.nowSeconds() }).nextAt ?? clock.nowSeconds() + FACT_WAIT_SEC;
          down.set(target.id, at); failedAt.set(target.id, wrapId); soon(at); continue;
        }
        if (outcome.outcome !== undefined) failedAt.delete(target.id);
        if (outcome.kind === 'dead') { dead.set(wrapId, clock.nowSeconds()); soon(clock.nowSeconds() + DEAD_RETRY_SEC); continue; }
        // A fact took this relay since the queue was read: only its wraps wait.
        if (outcome.kind === 'taken') { factsDue.add(target.id); soon(clock.nowSeconds() + FACT_WAIT_SEC); continue; }
        if (outcome.kind === 'busy') { soon(clock.nowSeconds() + 5); return next; }
        if (outcome.at !== undefined) soon(outcome.at);
      }
    }
    tellUnsent();
    reportWaiting(snapshot);
    reportIdentity(configuration.relays.map(target => target.id));
    if (farewell) reportFarewell(stagedAll, read.rows);
    else {
      // Repair that fails here (a storage read) is tried again later, and does not lose the wake-up the round above worked out.
      try { await offerLocksAgain(record.eventId, wraps, configuration.relays, factsDue, soon); }
      catch (error) { if (alive()) report(error); soon(clock.nowSeconds() + UNAVAILABLE_BACKOFF_SEC[0]!); }
    }
    // A refused or failed attempt has a receipt `nextAt`; the next read schedules it.
    return next;
  }
  /** Repair, after the ordinary round of a pass: one wrap at a time, after facts, and past a relay that is down, like any wrap. */
  async function offerLocksAgain(recordId: string, wraps: Awaited<ReturnType<ReturnType<Fathom['outbox']>['read']>>['rows'], relays: OutboxConfiguration['relays'],
    factsDue: Set<string>, soon: (at: number) => void): Promise<void> {
    const wanted = repair, port = core.wrapPublication();
    if (!wanted) return;
    if (typeof port.identityRootLocks !== 'function') { wanted.finish(true); return; }
    const locks = new Set(await port.identityRootLocks());
    let owed = false;
    const later = (at: number): void => { owed = true; soon(at); };
    const failed = (endpoint: string): void => {
      const last = wanted.failed.get(endpoint);
      wanted.failed.set(endpoint, { runs: (last?.runs ?? 0) + 1, since: last?.since ?? clock.nowSeconds() });
    };
    const givenUp = (endpoint: string): boolean => {
      const seen = wanted.failed.get(endpoint);
      return seen !== undefined && seen.runs >= LOCK_REPAIR_RUNS && clock.nowSeconds() - seen.since >= LOCK_REPAIR_SEC;
    };
    for (const row of wraps) for (const target of relays) {
      if (!alive()) return;
      const key = `${row.row.ref}\0${target.id}`;
      // One no relay has accepted yet, or that is too large for this one, is the ordinary round's business.
      if (!locks.has(row.row.ref) || wanted.answered.has(key) || row.row.relays[target.id]?.state !== 'ok' || row.tooLarge?.includes(target.id)) continue;
      if (sentThisRun.has(key) || givenUp(target.id)) { wanted.answered.add(key); continue; }
      if (factsDue.has(target.id) || factsDue.size >= PUBLICATION_SLOTS) { later(clock.nowSeconds() + FACT_WAIT_SEC); continue; }
      const held = backoff.get(key), downUntil = lockDown.get(target.id) ?? down.get(target.id);
      if (downUntil !== undefined) {
        // Found down by the ordinary round of this run, which asks first: a failed run for the repair too, or it would never end while a wrap waits there.
        if (!lockDown.has(target.id)) { lockDown.set(target.id, downUntil); failed(target.id); }
        if (givenUp(target.id)) wanted.answered.add(key); else later(downUntil);
        continue;
      }
      if (held && held[0] > clock.nowSeconds()) { later(held[0]); continue; }
      const outcome = await attempt(recordId, row.row.ref, target.id, true);
      if (outcome.kind === 'busy') { later(clock.nowSeconds() + FACT_WAIT_SEC); return; }
      if (outcome.kind === 'taken') { factsDue.add(target.id); later(clock.nowSeconds() + FACT_WAIT_SEC); continue; }
      if (outcome.at !== undefined) {
        // A proof that could not be read here says nothing of the relay. One that could not be reached, or that demands AUTH on the identity connection every lock
        // goes on, is not asked for the others in this run.
        if (!outcome.outcome && !outcome.unavailable) { later(outcome.at); continue; }
        lockDown.set(target.id, outcome.at);
        // Counted only when the relay was asked: no connection free here, or a signer that is away, says nothing of it.
        if (outcome.outcome || outcome.unavailable === 'authentication-required') failed(target.id);
        if (givenUp(target.id)) wanted.answered.add(key); else later(outcome.at);
        continue;
      }
      // Answered, or no longer this device's to send.
      wanted.answered.add(key);
    }
    if (!owed && alive()) wanted.finish(true);
  }
  /** spec 05 §1 (2 -> 1): done once staging left nothing and every row marked for the old relays (the `family` fact and the envelopes) has each one's answer. */
  function reportFarewell(stagedAll: boolean, rows: Awaited<ReturnType<ReturnType<Fathom['outbox']>['read']>>['rows']): void {
    const marked = rows.filter(row => row.row.type === 'event' && (row.extra?.length ?? 0) > 0);
    const done = stagedAll && marked.length > 0 && marked.every(row => row.extra!.every(target => row.tooLarge?.includes(target.id) || ['ok', 'refused'].includes(row.row.relays[target.id]?.state ?? 'pending')));
    try { ports.farewellDone?.(done); } catch (error) { report(error); }
  }
  /** The first pass waits a moment after the lane starts, so the outbox driver's opening round (send, socket reset, resend) goes first. */
  let started = false, delaying = false;
  function trigger(): void {
    if (stopped || delaying) return;
    // Paused (its run winding down, or not yet renewed): remembered, and run once the pause has settled.
    if (running || stopping.signal.aborted) { again = true; return; }
    if (!started) {
      started = true;
      const delay = ports.startDelayMs ?? START_DELAY_MS;
      if (delay > 0) { delaying = true; wake = timers.schedule(delay, () => { wake = null; delaying = false; trigger(); }); return; }
    }
    wake?.(); wake = null;
    running = (async () => {
      let next: number | null = null;
      try {
        sentThisRun.clear(); down.clear(); lockDown.clear();
        // A trigger during a pass, or a pass that sent something, runs one more pass (bounded).
        for (let passes = 0; passes < 4 && alive(); passes++) {
          again = false; reread = false; next = await pass();
          if (!again && !reread) break;
        }
      } catch (error) { if (alive()) report(error); }
      finally {
        running = null;
        if (alive() && next !== null) {
          const delay = Math.max(1, next - clock.nowSeconds()) * 1000;
          wake = timers.schedule(Math.min(delay, DEAD_RETRY_SEC * 1000), () => { wake = null; trigger(); });
        }
        // A trigger during the last bounded pass is not lost: it runs once more, after this run (review R5-09, the lost wake-up class of b9e8b08).
        if (alive() && again) { again = false; void Promise.resolve().then(trigger); }
      }
    })();
  }
  return {
    trigger,
    stop() { if (stopped) return; stopped = true; stopping.abort(); wake?.(); wake = null; repair?.finish(false); },
    repairLocks(answered) {
      if (stopped) return Promise.resolve(false);
      if (!repair) {
        let answer!: (all: boolean) => void;
        const done = new Promise<boolean>(resolve => { answer = resolve; });
        repair = { answered, failed: new Map(), done, finish(all) { repair = null; answer(all); } };
        trigger();
      }
      return repair!.done;
    },
    pause() {
      stopping.abort(); wake?.(); wake = null;
      // A pause inside the start delay cancels its timer: the first pass is still owed, and runs once the pause has settled (no second delay).
      if (delaying) { delaying = false; again = true; }
      const current = running ?? Promise.resolve();
      return current.then(() => {
        if (stopped || !stopping.signal.aborted) return;
        stopping = new AbortController();
        // A trigger that arrived while the aborted run wound down is not lost.
        if (again) { again = false; trigger(); }
      });
    },
    inFlight: () => inFlight > 0,
    settled: () => running ?? Promise.resolve(),
  };
}
