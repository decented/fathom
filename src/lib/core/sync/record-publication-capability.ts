import { OpeningScope } from '../opening';
import type { Snapshot } from '../pipeline/rebuild';
import type { OutboxRow } from '../store/store';
import { createPublicationEntry, type RecordPublicationEntryDeps } from './record-publication-entry';
import type { CurrentPublicationEvidence, InspectRecordPublicationOptions, PublicationPurpose } from './record-publication-types';
import type { OwnedRecordRelayPublication, PrepareRecordPublicationResult, RecordCapabilityRefusal, RecordPublicationOperation, RecordPublicationRelay, RecordPublicationResult, RecordPublicationToken, RecordRelayOutcome } from './record-publication-capability-types';

export interface RecordCapabilityDeps extends RecordPublicationEntryDeps {
  subscribe(fn: () => void): () => void;
  tokenCount(): number;
  endpointBusy(endpoint: string): boolean;
  endpointGeneration(endpoint: string): number;
  readQueue(wrapId: string, scope: OpeningScope, check: () => void): Promise<OutboxRow>;
  /** `again` (repair, spec 05 §6): an accepted receipt does not refuse a root lock to a guardian's identity. */
  due(row: OutboxRow, evidence: CurrentPublicationEvidence, check: () => void, again: boolean): RecordCapabilityRefusal | null;
  queueBase(row: OutboxRow): string;
  complete(evidence: CurrentPublicationEvidence, base: string, outcome: RecordRelayOutcome, scope: OpeningScope, check: () => void): Promise<'applied' | 'ignored'>;
  /** The one slot was freed: event work on its endpoint, refused `attempt-in-flight` meanwhile, may go again. */
  released?(): void;
}
interface Slot {
  token: RecordPublicationToken; evidence: CurrentPublicationEvidence; snapshot: Snapshot | null; configuration: string;
  generation: number; endpointGeneration: number; scope: OpeningScope; base: string;
  used: boolean; revoked: boolean; poisoned: boolean; detach(): void; off(): void; answer?(value: RecordPublicationResult): void;
}
class CapabilityError extends Error {
  constructor(readonly reason: RecordCapabilityRefusal) { super(reason); }
}
function fail(reason: RecordCapabilityRefusal): never { throw new CapabilityError(reason); }
const same = (a: CurrentPublicationEvidence, b: CurrentPublicationEvidence): boolean => JSON.stringify(a) === JSON.stringify(b);
const unavailable = (reason: RecordCapabilityRefusal): RecordPublicationResult => ({ kind: 'unavailable', reason });

/** One closed capability/reservation, sharing the original outbox admission cap.
 * The host supplies physical transport ownership; no Runtime/Worker attachment. */
export function createRecordPublicationCapabilities(deps: RecordCapabilityDeps) {
  let slot: Slot | null = null, preparing = false;
  const heldSlot = (): Slot | null => slot;
  const inspect = (purpose: PublicationPurpose) => createPublicationEntry(deps, evidence => evidence, purpose);
  function current(s: Slot): void {
    if (!deps.open()) fail('closed');
    if (!deps.writable()) fail('not-writer');
    if (slot !== s || s.revoked || s.scope.signal.aborted) fail('stale-capability');
    if (deps.snapshot() !== s.snapshot || deps.generation() !== s.generation || deps.context?.keyAccessRevision() !== s.evidence.keyAccessRevision
      || deps.context.configurationKey() !== s.configuration
      || s.evidence.transportRole === 'device' && deps.endpointGeneration(s.evidence.endpoint) !== s.endpointGeneration) fail('stale-capability');
  }
  function cleanup(s: Slot): void {
    s.revoked = true; // revoke before any callback-bearing cleanup
    let failed: { reason: unknown } | null = null;
    for (const action of [s.off, s.detach, () => s.scope.cancel()]) {
      try { action(); } catch (reason) { if (!failed) failed = { reason }; }
    }
    if (failed) { s.poisoned = true; throw failed.reason; }
    deps.context?.scopes.delete(s.scope);
    if (slot === s) { slot = null; try { deps.released?.(); } catch { /* an observer never retains the slot */ } }
  }
  function revoke(s = slot): void {
    if (!s || s.revoked) return;
    s.revoked = true;
    s.answer?.(unavailable(deps.open() ? 'stale-capability' : 'closed'));
    s.scope.cancel();
    if (!s.used) { try { cleanup(s); } catch { /* unknown cleanup retains this reservation */ } }
  }
  const prepareEntry = (purpose: PublicationPurpose, again: boolean) => createPublicationEntry<PrepareRecordPublicationResult>(deps, async (evidence, options, scope, check) => {
    check();
    if (deps.tokenCount() >= 64) return { kind: 'refused', reason: 'attempt-limit' };
    if (deps.endpointBusy(evidence.endpoint)) return { kind: 'refused', reason: 'attempt-in-flight' };
    const row = await deps.readQueue(evidence.wrapId, scope, check); check();
    const due = deps.due(row, evidence, check, again); check(); if (due) return { kind: 'refused', reason: due };
    const lifetime = new OpeningScope();
    const s: Slot = { token: Object.freeze({}) as RecordPublicationToken, evidence, scope: lifetime, snapshot: deps.snapshot(),
      generation: deps.generation(), endpointGeneration: deps.endpointGeneration(evidence.endpoint), configuration: deps.context!.configurationKey(),
      base: deps.queueBase(row), used: false, revoked: false, poisoned: false, detach() {}, off() {} };
    slot = s; deps.context!.scopes.add(lifetime);
    lifetime.signal.addEventListener('abort', () => revoke(s), { once: true });
    try { s.off = deps.subscribe(() => { try { current(s); } catch { revoke(s); } }); }
    catch (error) { s.poisoned = true; s.used = true; throw error; }
    check(); current(s);
    const signal = options.signal;
    if (signal !== undefined) {
      const add = signal.addEventListener; check(); current(s); const remove = signal.removeEventListener; check(); current(s);
      const aborted = signal.aborted; check(); current(s);
      if (typeof add !== 'function' || typeof remove !== 'function' || typeof aborted !== 'boolean') fail('invalid-options');
      const abort = (): void => revoke(s);
      s.detach = () => remove.call(signal, 'abort', abort);
      if (aborted) { abort(); fail('aborted'); }
      add.call(signal, 'abort', abort, { once: true }); check(); current(s);
      const after = signal.aborted; check(); current(s); if (typeof after !== 'boolean') fail('invalid-options'); if (after) { abort(); fail('aborted'); }
    }
    check(); current(s); return { kind: 'ready', token: s.token, recipient: evidence.recipient };
  }, purpose);
  function copyOutcome(value: RecordRelayOutcome, check: () => void): RecordRelayOutcome {
    const kind = value.kind; check();
    if (kind === 'accepted') return { kind };
    if (kind === 'refused') { const note = value.note; check(); if (typeof note === 'string') return { kind, note: note.slice(0, 1024) }; }
    if (kind === 'error') { const code = value.code; check(); if (code === 'timeout' || code === 'connection' || code === 'protocol') return { kind, code }; }
    if (kind === 'unavailable') { const reason = value.reason; check(); if (['offline', 'cancelled', 'closed', 'signer-unreachable', 'authentication-required'].includes(reason)) return { kind, reason }; }
    fail('transport-unavailable');
  }
  return {
    reserved: () => preparing || slot !== null ? 1 : 0,
    endpoint: () => slot?.evidence.endpoint ?? null,
    revoke,
    revokeDeviceEndpoint(endpoint: string) { if (slot?.evidence.transportRole === 'device' && slot.evidence.endpoint === endpoint) revoke(slot); },
    async prepare(input: InspectRecordPublicationOptions, purpose: PublicationPurpose = 'family-record', again = false): Promise<PrepareRecordPublicationResult> {
      if (preparing || slot) return { kind: 'refused', reason: 'busy' };
      preparing = true;
      try {
        const result = await prepareEntry(purpose, again)(input);
        if (result.kind === 'ready') { current(heldSlot()!); return result; }
        const retained = heldSlot(); if (retained && !retained.used) revoke(retained);
        return result;
      } catch (error) {
        const retained = heldSlot(); if (retained && !retained.used) revoke(retained);
        return { kind: 'refused', reason: error instanceof CapabilityError ? error.reason : 'storage-error' };
      } finally { preparing = false; }
    },
    release(token: RecordPublicationToken): void { if (slot?.token === token) revoke(slot); },
    begin(token: RecordPublicationToken, relay: RecordPublicationRelay, purpose: PublicationPurpose = 'family-record'): RecordPublicationOperation {
      const s = slot;
      if (!s || s.token !== token || s.used || s.revoked || s.evidence.purpose !== purpose) return { result: Promise.resolve(unavailable('invalid-token')), settled: Promise.resolve() };
      s.used = true; // consume BEFORE any transport getter, proof or cancellation callback
      let answer!: (value: RecordPublicationResult) => void;
      const result = new Promise<RecordPublicationResult>(resolve => { let done = false; answer = value => { if (!done) { done = true; resolve(value); } }; });
      s.answer = answer;
      const settled = (async () => {
        let failure: { reason: unknown } | null = null;
        try {
          current(s);
          const fresh = await inspect(purpose)({ expectedRecord: s.evidence.recordId, wrapId: s.evidence.wrapId, endpoint: s.evidence.endpoint, signal: s.scope.signal });
          current(s); if (fresh.kind === 'refused' || !same(fresh, s.evidence)) fail('stale-capability');
          // inspect has physically retired the actual writer and all raw reads.
          const method = relay[s.evidence.transportRole === 'identity' ? 'publishIdentity' : 'send']; current(s);
          if (typeof method !== 'function') fail('transport-unavailable');
          let operation: OwnedRecordRelayPublication;
          try { operation = Reflect.apply(method, relay, [Object.freeze({ endpoint: s.evidence.endpoint, eventId: s.evidence.wrapId, eventWire: s.evidence.wire }), s.scope.signal]) as OwnedRecordRelayPublication; }
          catch (error) { s.poisoned = true; throw error; } // dispatch effects/retirement unknown
          let logical: Promise<RecordRelayOutcome> | undefined, terminal: Promise<void> | undefined, getterFailure: { reason: unknown } | null = null;
          try { logical = operation.result; } catch (reason) { getterFailure = { reason }; }
          try { terminal = operation.settled; } catch (reason) { if (!getterFailure) getterFailure = { reason }; s.poisoned = true; }
          try { if (!terminal || typeof terminal.then !== 'function') { s.poisoned = true; if (!getterFailure) getterFailure = { reason: new Error('Missing physical publication terminal') }; } }
          catch (reason) { s.poisoned = true; if (!getterFailure) getterFailure = { reason }; }
          const outcomes = await Promise.allSettled([Promise.resolve(logical), Promise.resolve(terminal)]);
          if (outcomes[1].status === 'rejected') { s.poisoned = true; if (!getterFailure) getterFailure = { reason: outcomes[1].reason }; }
          if (getterFailure) throw getterFailure.reason;
          if (outcomes[0].status === 'rejected') fail('transport-unavailable');
          current(s); const outcome = copyOutcome(outcomes[0].value!, () => current(s));
          if (outcome.kind === 'unavailable') { answer({ kind: 'completed', outcome, receipt: 'ignored' }); }
          else {
            let receipt: 'applied' | 'ignored' | 'storage-error' = 'ignored';
            const currentReceipt = (): 'applied' | 'ignored' | 'storage-error' => receipt;
            const complete = createPublicationEntry(deps, async (evidence, _options, scope, check) => {
              check(); current(s); if (!same(evidence, s.evidence)) fail('stale-capability');
              receipt = await deps.complete(evidence, s.base, outcome, scope, () => { check(); current(s); });
              return evidence;
            }, purpose);
            const completed = await complete({ expectedRecord: s.evidence.recordId, wrapId: s.evidence.wrapId, endpoint: s.evidence.endpoint, signal: s.scope.signal });
            if (completed.kind === 'refused' && currentReceipt() !== 'applied') receipt = completed.reason === 'storage-error' ? 'storage-error' : 'ignored';
            answer({ kind: 'completed', outcome, receipt: currentReceipt() });
          }
        } catch (error) {
          if (s.poisoned) failure = { reason: error };
          answer(unavailable(error instanceof CapabilityError ? error.reason : s.poisoned ? 'retirement-failed' : 'transport-unavailable'));
        }
        if (!s.poisoned) { try { cleanup(s); } catch (reason) { if (!failure) failure = { reason }; } }
        if (failure) throw failure.reason;
      })();
      void settled.catch(() => {});
      return Object.freeze({ result, settled });
    },
  };
}
