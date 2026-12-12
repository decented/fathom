import type { Clock, Fathom } from '../core';
import { farewellRecord, planOutbox, type AttemptOutcome, type OutboxConfiguration, type ReservedAttempt } from '../core/sync/outbox';
import type { RecordCapabilityRefusal, RecordPublicationRelay, RecordRelayOutcome } from '../core/sync/record-publication-capability-types';
import { hasRemovedDevice, keysWaitingFor, worseKeysWaiting, type KeysWaiting } from './keys-waiting';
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
  /** Resolves when the outbox driver has no admitted fact or blob work in flight: each pass waits for it, so facts go first. */
  idle?(): Promise<void>;
  /** The facts the outbox driver holds back under this queue revision: not due for it, so they never keep a relay's wraps waiting. */
  deferred?(revision: string): readonly ReservedAttempt[];
  /** The record envelope is over the publish limit (spec 05 §5): staged nothing, shown in the Sync panel; null once staging succeeds again. */
  blocked?(reason: 'record-too-large' | null): void;
  /** A rotation's keys may not have reached the family's devices: the fan-out or a publication was refused for a reason that doesn't pass by itself (04 §6). Null once they are not refused. Shown in the Sync panel. */
  keysWaiting?(why: KeysWaiting | null): void;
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
  /** A dispatched wrap publication has not yet physically settled. */
  inFlight(): boolean;
  settled(): Promise<void>;
}

/** Local backoff after a dispatch that was not attempted (offline, cancelled, the relay asked an identity socket for AUTH). Receipts own every other retry. */
const UNAVAILABLE_BACKOFF_SEC = [30, 120, 600] as const;
/** A wrap whose proof refused for good (not this device's to publish, an older record's, a recipient no longer bound) is skipped until the basis changes or this long has passed. */
const DEAD_RETRY_SEC = 600;
/** How soon a staging round the snapshot moved under is run again. */
const STAGE_AGAIN_SEC = 5;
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
  const sentThisRun = new Set<string>();
  const report = (error: unknown): void => { try { ports.onError(error); } catch { /* A report grants nothing. */ } };
  const alive = (): boolean => !stopped && !stopping.signal.aborted && ports.live();

  /** The basis staging last finished under with nothing left to stage: a new record, key access or device binding stages again. */
  let stagedBasis = '';
  /** Why the last staging, and each wrap's last epoch proof, left a rotation's keys waiting (`KeysWaiting`). Undefined until a staging has finished under the present basis: a round
   * cut short says nothing, and what a staging found under an old basis is no answer about a new one. */
  let stageWaiting: KeysWaiting | null | undefined = undefined, stageWaitingBasis = '';
  const wrapWaiting = new Map<string, KeysWaiting>();
  /** Keys line, part 2 (R1-P): wraps whose last epoch-lane answer was `invalid-local-state`, with the staging basis it was given under. A pass whose staging was cut short
   * still proves what is staged, so an earlier delivery can be proved before its replacement exists; once staging completes under that basis, its dead mark and keys
   * answer are forgotten and it is proved again on that pass. */
  const provedInvalid = new Map<string, string>();
  /** Every pass reports, and the owner of the line ignores a repeat: a new publisher (the lifecycle makes one per record and per return) must clear what an old one left, and a removal can raise the line between passes. */
  function reportWaiting(snapshot: NonNullable<ReturnType<Fathom['snapshot']>>): void {
    if (stageWaiting === undefined) return;
    const next = hasRemovedDevice(snapshot) ? [...wrapWaiting.values()].reduce<KeysWaiting | null>(worseKeysWaiting, stageWaiting) : null;
    try { ports.keysWaiting?.(next); } catch (error) { report(error); }
  }
  /** The last staging was cut short (`stage`): a timer brings the next pass, as nothing else need. */
  let stageAgain = false;
  /** While a cut-short staging is held for its re-run: when it is due (sec). A trigger before then publishes but never stages, and leaves this unchanged, so constant
   * triggers neither bring the staging forward nor push it out; the pass schedules a wake-up for it. Null once a round was not cut short. */
  let stageHoldUntil: number | null = null;
  async function stage(recordId: string, managing: boolean, adult: boolean): Promise<boolean> {
    let complete = true, waiting: KeysWaiting | null = null;
    // `stale-record`, or `busy`, says this round did not look: the snapshot moved under it, which is often the same record and basis (a fact arriving, say), so no
    // new basis would stage it again and a new device's record copy and keys would wait for the family's next change (spec 05 §5). Staged again shortly.
    const cutShort = (reason: string): boolean => { if (reason !== 'stale-record' && reason !== 'busy') return false; complete = false; stageAgain = true; return true; };
    const recordRound = () => core.ensureRecordFanout({ expectedRecord: recordId, signal: stopping.signal });
    // Every guardian's devices also deliver the `own` tier of each child with a link from that guardian to the child's devices, and each of its audience tiers to
    // every other guardian's devices and its child members' (04 §5, M4 task 10, Ruling 6).
    const historyRound = () => core.ensureRecordHistory({ expectedRecord: recordId, signal: stopping.signal });
    const farewell = core.snapshot()?.ledger.record.storage.mode === 1;
    const rounds = [...(managing ? [...(farewell && typeof core.ensureRecordHistory === 'function' ? [historyRound] : []), recordRound] : []),
      ...(adult ? [() => core.ensureFamilyEpochFanout({ expectedRecord: recordId, signal: stopping.signal }),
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
    if (adult && typeof core.ensureGuardianRootLocks === 'function') {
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
        // A child's or audience scope that staged nothing while the others went on (M4 task 10), judged as a whole round's refusal is: a store failure keeps
        // the basis open (the next run stages again); a scope waiting on a binding or keys (`state-not-ready`, `missing-keys`) is staged again when those
        // arrive, which changes the basis, and says so meanwhile; anything else is reported once per basis.
        for (const reason of ('failed' in result ? result.failed : undefined) ?? []) {
          if (reason === 'storage-error') { complete = false; continue; }
          if (cutShort(reason)) continue;
          if (reason !== 'state-not-ready' && reason !== 'missing-keys') report(new Error(`gift-wrap staging refused for one scope: ${reason}`));
          waiting = worseKeysWaiting(waiting, keysWaitingFor(reason));
        }
        if (result.kind !== 'committed' || result.remaining === 0) break;
        if (n === MAX_STAGE_ROUNDS - 1) { complete = false; if (round === historyRound) stageAgain = true; }
      }
    }
    // A round cut short (busy, stopping) says nothing about what it didn't reach, so it keeps what the last run found.
    if (alive() && (complete || waiting !== null)) stageWaiting = waiting;
    return complete;
  }
  type Attempt = { kind: 'sent' | 'later' | 'dead' | 'busy'; at?: number };
  async function attempt(recordId: string, wrapId: string, endpoint: string): Promise<Attempt> {
    const port = core.wrapPublication();
    const lanes = {
      record: { prepare: port.prepareRecordPublication, begin: port.beginRecordPublication, release: port.releaseRecordPublication },
      epoch: { prepare: port.prepareEpochPublication, begin: port.beginEpochPublication, release: port.releaseEpochPublication },
      reroot: { prepare: port.prepareRerootPublication, begin: port.beginRerootPublication, release: port.releaseRerootPublication },
      history: { prepare: port.prepareHistoryPublication, begin: port.beginHistoryPublication, release: port.releaseHistoryPublication },
      hello: { prepare: port.prepareHelloPublication, begin: port.beginHelloPublication, release: port.releaseHelloPublication },
    };
    const known = purpose.get(wrapId);
    const order = (['record', 'epoch', 'reroot', 'hello', 'history'] as const).filter(which => typeof lanes[which].prepare === 'function').sort((a, b) => (a === known ? -1 : 0) - (b === known ? -1 : 0));
    for (const which of order) {
      if (!alive()) return { kind: 'busy' };
      const options = { expectedRecord: recordId, wrapId, endpoint, signal: stopping.signal };
      const prepared = await lanes[which].prepare(options);
      // Any lane that owns the wrap settles it: a re-root wrap is asked of the epoch lane first, and that lane's refusal says nothing about it.
      const waiting = which === 'epoch' && prepared.kind === 'refused' ? keysWaitingFor(prepared.reason) : null;
      if (waiting) wrapWaiting.set(wrapId, waiting);
      else if (prepared.kind === 'ready' || prepared.reason === 'already-accepted' || prepared.reason === 'retry-not-due' || prepared.reason === 'superseded') wrapWaiting.delete(wrapId);
      if (which === 'epoch') { if (prepared.kind === 'refused' && prepared.reason === 'invalid-local-state') provedInvalid.set(wrapId, stageWaitingBasis); else provedInvalid.delete(wrapId); }
      else if (prepared.kind === 'ready' || prepared.reason === 'superseded') provedInvalid.delete(wrapId);
      if (prepared.kind === 'refused') {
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
      const operation = lanes[which].begin(prepared.token, relay);
      inFlight++;
      let result: Awaited<typeof operation.result>;
      try {
        result = await operation.result;
        try { await operation.settled; } catch (error) { report(error); }
      } finally { inFlight--; }
      if (result.kind === 'unavailable') return { kind: 'busy' };
      if (result.outcome.kind === 'unavailable') return { kind: 'later', at: holdOff(wrapId, endpoint) };
      backoff.delete(`${wrapId}\0${endpoint}`);
      if (result.outcome.kind === 'accepted') { try { ports.synced?.(); } catch (error) { report(error); } }
      return { kind: 'sent' };
    }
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
    // Facts first: staging and wraps wait until the driver's admitted work has settled (its sends are bounded).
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
    if (!adult && !farewell) return null;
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
    const staging = JSON.stringify([basis, bound]);
    if (staging !== stageWaitingBasis) {
      // R1-P: an epoch proof's `invalid-local-state` given under the old staging basis says nothing about the new one (a device bound or removed since, with the
      // same wrap basis, so the dead marks above stay): those wraps are proved again, at most once per staging basis. No other mark is forgotten.
      for (const wrapId of provedInvalid.keys()) { dead.delete(wrapId); wrapWaiting.delete(wrapId); }
      stageWaiting = undefined; stageWaitingBasis = staging; provedInvalid.clear();
    }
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
    // Staged wraps are the queue's 1059 rows; the plain outbox leaves them blocked (no generic wrap provenance) and this lane proves each one itself.
    const wraps = read.rows.filter(row => row.row.type === 'event' && row.source.kind === 'blocked' && row.source.reason === 'unknown-wrap-provenance');
    // Facts first: while the outbox driver has a fact due for a relay, wraps for that relay wait (a wrap in flight holds its relay's event slot).
    // Facts the driver holds back (not ready, ignored, unavailable) are not due: wraps never wait behind them.
    const deferred = ports.deferred?.(read.revision) ?? [];
    const factsDue = new Set(planOutbox({ snapshot: read, nowSec: clock.nowSeconds(), active: true, reserved: [], deferred, cursors: { event: null, blob: null } })
      .dispatch.filter(candidate => candidate.key.type === 'event').map(candidate => candidate.endpoint));
    for (const row of wraps) {
      const wrapId = row.row.ref, refusedAt = dead.get(wrapId), now = clock.nowSeconds();
      if (refusedAt !== undefined && now < refusedAt + DEAD_RETRY_SEC) { soon(refusedAt + DEAD_RETRY_SEC); continue; }
      // spec 05 §1: the envelopes of the record version that changed storage also go to the relays it left (`extra`).
      for (const target of [...configuration.relays, ...(row.extra ?? []).filter(value => !configuration.relays.some(current => current.id === value.id))]) {
        if (!alive()) return null;
        const receipt = row.row.relays[target.id];
        // spec 05 §5: a relay that refused this wrap for its size (or an event at least this large before) is not sent it again.
        if (receipt?.state === 'ok' || row.tooLarge?.includes(target.id)) continue;
        if (factsDue.has(target.id)) { soon(clock.nowSeconds() + 5); continue; }
        if (receipt?.nextAt != null && receipt.nextAt > clock.nowSeconds()) { soon(receipt.nextAt); continue; }
        if (sentThisRun.has(`${wrapId}\0${target.id}`)) continue;
        const held = backoff.get(`${wrapId}\0${target.id}`);
        if (held && held[0] > clock.nowSeconds()) { soon(held[0]); continue; }
        const outcome = await attempt(record.eventId, wrapId, target.id);
        // A sent wrap has a new receipt (its retry time when not accepted): read it again in one more pass, which schedules the retry.
        // Each wrap and relay is sent at most once per run, so a receipt that did not merge can never loop.
        if (outcome.kind === 'sent') { reread = true; sentThisRun.add(`${wrapId}\0${target.id}`); }
        if (outcome.kind === 'dead') { dead.set(wrapId, clock.nowSeconds()); soon(clock.nowSeconds() + DEAD_RETRY_SEC); break; }
        if (outcome.kind === 'busy') { soon(clock.nowSeconds() + 5); return next; }
        if (outcome.at !== undefined) soon(outcome.at);
      }
    }
    reportWaiting(snapshot);
    reportIdentity(configuration.relays.map(target => target.id));
    if (farewell) reportFarewell(stagedAll, read.rows);
    // A refused or failed attempt has a receipt `nextAt`; the next read schedules it.
    return next;
  }
  /** spec 05 §1 (2 -> 1): done once staging left nothing and every row marked for the old relays (the `family` fact and the envelopes) has each one's answer. */
  function reportFarewell(stagedAll: boolean, rows: Awaited<ReturnType<ReturnType<Fathom['outbox']>['read']>>['rows']): void {
    const marked = rows.filter(row => row.row.type === 'event' && (row.extra?.length ?? 0) > 0);
    const done = stagedAll && marked.length > 0 && marked.every(row => row.extra!.every(target => ['ok', 'refused'].includes(row.row.relays[target.id]?.state ?? 'pending')));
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
        sentThisRun.clear();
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
    stop() { if (stopped) return; stopped = true; stopping.abort(); wake?.(); wake = null; },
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
