import { HEX64 } from '../bytes';
import type { DeviceKey } from '../events/fact-event';
import type { KeyRing } from '../keys/keyring';
import { MetaSealError, type MetaVault } from '../keys/meta-seal';
import { configsKey } from '../keys/vault-configs';
import { OpeningScope } from '../opening';
import type { Snapshot } from '../pipeline/rebuild';
import type { Clock, KeyStore, Rng } from '../ports';
import { outboxKeyOf, type DeletedRow, type EventRow, type OutboxRow, type Store } from '../store/store';
import { DeviceEpochEnvelopeError } from './device-epoch-envelope';
import { inspectEpochHeld } from './device-epoch-held';
import { EpochProtectedReads, freshEpochBaseline, type EpochKeyPrimitives } from './device-epoch-state';
import { createEpochRetryEvidence, EpochFanoutEvidenceError } from './epoch-fanout-evidence';
import { EpochFanoutMetadataError } from './epoch-fanout-metadata';
import { buildSourceEpochInventory, captureSourceEpochPlan, childEpochScopes, EpochFanoutInventoryError, type SourceEpochPlan } from './epoch-fanout-inventory';
import { captureEpochFanoutTargets, proveEpochFanout, type EpochFanoutTargets } from './epoch-fanout-proof';
import { captureEpochFanoutRows, inspectEpochFanoutRetries } from './epoch-fanout-retry';
import { EpochFanoutStoreError, EpochFanoutStoreReads } from './epoch-fanout-store';
import type { EnsureFamilyEpochFanoutOptions, FamilyEpochFanoutRefusal, FamilyEpochFanoutResult } from './epoch-fanout-types';
import { EpochTrialHold, liveEpochBinding } from './epoch-trial';
import { buildEpochWrap, EpochWrapError } from './epoch-wrap';
import { RecordFanoutError } from './record-wrap';

export const EPOCH_FANOUT_COMMIT_MAX_BYTES = 1024 * 1024;

class EpochFanoutError extends Error {
  constructor(readonly reason: FamilyEpochFanoutRefusal) { super(reason); }
}
function fail(reason: FamilyEpochFanoutRefusal): never { throw new EpochFanoutError(reason); }
export interface EpochFanoutDeps {
  scope: OpeningScope; device: DeviceKey; person: string;
  keyStore: KeyStore; keyPrimitives: EpochKeyPrimitives;
  /** Actual raw Store: sealed provenance must never pass through the plaintext metadata facade. */
  rawStore: Store; metaVault: MetaVault; clock: Clock; rng: Rng;
  open(): boolean; writable(): boolean; snapshot(): Snapshot | null;
  ring(): KeyRing | null; configs(): ReadonlyMap<string, unknown>; keyAccessRevision(): string;
  locked<T>(fn: () => Promise<T>): Promise<T>;
  notifyOutbox(): void;
  /** The managing guardian's attested devices (M4 task 11c, attested-devices.ts), read under the writer lock; none elsewhere. */
  attested?(): Promise<readonly import('./attested-devices').AttestedDevice[]>;
}

/**
 * Private physical owner behind the session's dedicated, revocable admission. `family`: this guardian's own `family` tier to every other member's devices.
 * `children` (M4 task 10): the `own` tier of every child with a link from this guardian to that child's devices, one plan per child, skipping a child whose
 * root this device does not hold (another guardian's device delivers it) and a child with no device to deliver to.
 */
export async function stageEpochFanout(deps: EpochFanoutDeps, options: EnsureFamilyEpochFanoutOptions, shape: 'family' | 'children' = 'family'): Promise<FamilyEpochFanoutResult> {
  const { scope } = deps, work = new OpeningScope(scope.signal); scope.defer(() => work.cancel());
  let callerAborted = false, detach = (): void => {}, pinned: Snapshot | null = null, targets: EpochFanoutTargets[] | null = null;
  let access = '', configuration = '', protectedReads: EpochProtectedReads | null = null, storeReads: EpochFanoutStoreReads | null = null;
  let expectedRecord = '';
  let committed: FamilyEpochFanoutResult | null = null;
  const drain = async (): Promise<void> => { await protectedReads?.drain(); await storeReads?.drain(); };
  const base = (): Snapshot => {
    if (!deps.open()) fail('closed');
    if (!deps.writable()) fail('not-writer');
    if (callerAborted) fail('cancelled');
    if (scope.signal.aborted || deps.keyAccessRevision() !== access) fail('stale-record');
    const snapshot = deps.snapshot(); if (!snapshot) fail('no-family');
    const record = snapshot.ledger.record;
    if (record.eventId !== expectedRecord || pinned && snapshot !== pinned || configsKey(deps.configs()) !== configuration) fail('stale-record');
    if (record.storage.mode !== 2) fail('not-mode2');
    for (const set of targets ?? []) {
      if (liveEpochBinding(snapshot.ledger, set.sourceDevice, set.sourcePerson)?.bindingFactId !== set.sourceBinding) fail('sender-not-bound');
      // An attested recipient (M4 task 11c) is one whose binding has not folded here: it must not have folded to anything else meanwhile.
      for (const target of set.recipients) {
        const live = liveEpochBinding(snapshot.ledger, target.device, target.person);
        if (live ? live.bindingFactId !== target.binding : !target.attested) fail('state-not-ready');
      }
    }
    return snapshot;
  };
  const barriers = async (): Promise<DeletedRow[]> => {
    const rows = await storeReads!.barriers(); base();
    if (!Array.isArray(rows)) fail('invalid-local-state'); if (rows.length > 16384) fail('scope-too-large');
    const count = rows.length, owned: DeletedRow[] = [];
    for (let index = 0; index < count; index++) { const { id, type, author, c, l, cause, at } = rows[index]!; base(); owned.push({ id, type, author, c, l, cause, at }); }
    if (rows.length !== count) fail('invalid-local-state'); return owned;
  };
  const classify = (error: unknown): FamilyEpochFanoutRefusal => {
    if (!deps.open()) return 'closed'; if (callerAborted) return 'cancelled'; if (!deps.writable()) return 'not-writer';
    if (scope.signal.aborted) return 'stale-record';
    if (error instanceof EpochFanoutError || error instanceof EpochFanoutInventoryError || error instanceof EpochFanoutStoreError || error instanceof EpochWrapError) return error.reason;
    if (error instanceof EpochFanoutMetadataError) return error.reason;
    if (error instanceof RecordFanoutError) return 'invalid-local-state';
    if (error instanceof EpochTrialHold) return 'state-not-ready';
    if (error instanceof EpochFanoutEvidenceError || error instanceof MetaSealError) return 'invalid-local-state';
    if (error instanceof DeviceEpochEnvelopeError) return error.reason === 'scope-too-large' ? 'scope-too-large' : error.reason === 'storage-error' ? 'storage-error'
      : error.reason === 'barred' ? 'state-not-ready' : 'invalid-local-state';
    return 'storage-error';
  };
  try {
    expectedRecord = options.expectedRecord;
    if (typeof expectedRecord !== 'string' || expectedRecord.length !== 64 || !HEX64.test(expectedRecord)) fail('invalid-options');
    const requestedMax = options.maxWraps, maxWraps = requestedMax === undefined ? 8 : requestedMax;
    if (!Number.isSafeInteger(maxWraps) || maxWraps < 1 || maxWraps > 32) fail('invalid-options');
    access = deps.keyAccessRevision(); configuration = configsKey(deps.configs()); base();
    const signal = options.signal; base();
    if (signal !== undefined) {
      try {
        const add = signal.addEventListener, remove = signal.removeEventListener; base();
        if (typeof add !== 'function' || typeof remove !== 'function' || typeof signal.aborted !== 'boolean') fail('invalid-options');
        const abort = (): void => { callerAborted = true; scope.cancel(); };
        detach = () => remove.call(signal, 'abort', abort); add.call(signal, 'abort', abort, { once: true }); if (signal.aborted) abort();
      } catch (error) { if (error instanceof EpochFanoutError) throw error; fail('invalid-options'); }
    }
    base(); const locked = deps.locked; base();
    const result = await locked.call(deps, async (): Promise<FamilyEpochFanoutResult> => {
      try {
        const frozen = base(); pinned = frozen;
        const actual = deps.ring(); base(); if (!actual) fail('invalid-local-state');
        const original = deps.device, source = original.pubkey, secret = original.secretKey; base();
        if (!(secret instanceof Uint8Array) || secret.length !== 32) fail('invalid-local-state');
        const sourceDevice = { pubkey: source, secretKey: new Uint8Array(secret) };
        work.defer(() => { sourceDevice.secretKey.fill(0); }); base();
        protectedReads = new EpochProtectedReads(deps.keyStore, work, () => { base(); });
        storeReads = new EpochFanoutStoreReads(deps.rawStore, work, () => { base(); });
        const vaultConfigs = deps.configs(); base();
        const attested = shape === 'family' && deps.attested ? await deps.attested() : []; base();
        const capture = (extra: { child?: string; audience?: string } = {}): SourceEpochPlan => captureSourceEpochPlan({ snapshot: frozen, person: deps.person,
          device: sourceDevice, configs: vaultConfigs, reads: protectedReads!, ...extra, check: () => { base(); } });
        // `children`: one child's or audience scope that cannot be staged (its metadata, proof, keys or wraps) holds up only itself (as the publication proof
        // does, 772cedc). Its refusal is reported in `failed`, so the caller does not take the round as complete; a session-wide stop (closed, cancelled, a
        // moved record, a store failure) still ends the whole round.
        const failed: FamilyEpochFanoutRefusal[] = []; let leftOut = 0, lacking = 0;
        const scoped = <T>(plan: { tierClass: string } | null, run: () => T): T | null => {
          if (shape === 'family') return run();
          try { return run(); } catch (error) {
            base();
            if (!(error instanceof EpochFanoutInventoryError || error instanceof EpochFanoutMetadataError || error instanceof EpochTrialHold || error instanceof EpochWrapError
              || error instanceof DeviceEpochEnvelopeError && error.reason !== 'storage-error')) throw error;
            // Only a root holder delivers a child's tier (04 §5): without this child's root, another guardian's device does it. Not a failure.
            if (!(plan?.tierClass === 'own' && error instanceof EpochFanoutInventoryError && error.reason === 'no-root')) failed.push(error instanceof EpochFanoutMetadataError ? error.reason : classify(error));
            return null;
          }
        };
        const candidates = shape === 'family' ? [capture()] : childEpochScopes(frozen, deps.person).flatMap(extra => { const plan = scoped(null, () => capture(extra)); return plan ? [plan] : []; });
        const captured = candidates.flatMap(plan => { const value = scoped(plan, () => ({ plan, targets: captureEpochFanoutTargets(frozen, plan, () => { base(); }, attested) })); return value ? [value] : []; });
        // A child with no device yet has nothing to deliver to: its `own` plan reads no keys (its directory devices still count as waiting).
        const chosen = shape === 'family' ? captured : captured.filter(value => value.targets.recipients.length > 0);
        const waitingForBindings = captured.reduce((sum, value) => sum + value.targets.waitingForBindings, 0);
        const outcome = (value: Extract<FamilyEpochFanoutResult, { kind: 'committed' | 'unchanged' }>): FamilyEpochFanoutResult => ({ ...value, ...(failed.length ? { failed: [...failed] } : {}), ...(leftOut > 0 ? { leftOut } : {}), ...(lacking > 0 ? { lacking } : {}) });
        if (!chosen.length) { base(); return outcome({ kind: 'unchanged', recordId: frozen.ledger.record.eventId, created: 0, existing: 0, remaining: 0, waitingForBindings, dispatch: 'blocked' }); }
        targets = chosen.map(value => value.targets);
        const rows = captureEpochFanoutRows(await storeReads.rows(), () => { base(); }), held = inspectEpochHeld(rows, () => { base(); });
        const initialBarriers = await barriers(); base();
        const baseline = await freshEpochBaseline({ keyPrimitives: deps.keyPrimitives, actual, reads: protectedReads, record: frozen.ledger.record,
          records: frozen.records, vaultConfigs, person: deps.person, scope: work }); base();
        const caches = { verify: new Set<string>(), open: new Map() }; work.defer(() => { caches.verify.clear(); caches.open.clear(); });
        const prove = (sets: EpochFanoutTargets[]) => proveEpochFanout({ snapshot: frozen, targets: sets, events: held.facts, barriers: initialBarriers,
          keyFor: baseline.keyFor, tierIndex: actual.tierIndex, vaultConfigs, caches, scope: work, check: () => { base(); } });
        // One trial proves every scope's targets. For `children`, when it fails, each scope is proved alone, so one that cannot be proved holds up only itself.
        let proved: { plan: SourceEpochPlan; targets: EpochFanoutTargets; ledger: ReturnType<typeof proveEpochFanout> }[];
        try { const ledger = prove(targets); proved = chosen.map(value => ({ ...value, ledger })); }
        catch (error) {
          baseline.check();
          if (shape === 'family' || chosen.length === 1) throw error;
          proved = chosen.flatMap(value => { const ledger = scoped(value.plan, () => prove([value.targets])); return ledger ? [{ ...value, ledger }] : []; });
          targets = proved.map(value => value.targets);
          if (!proved.length) { base(); baseline.check(); return outcome({ kind: 'unchanged', recordId: frozen.ledger.record.eventId, created: 0, existing: 0, remaining: 0, waitingForBindings, dispatch: 'blocked' }); }
        }
        baseline.check(); base();
        const evidence = createEpochRetryEvidence({ device: sourceDevice, vault: deps.metaVault, scope: work, check: () => { base(); } });
        const put: EventRow[] = [], queuePut: OutboxRow[] = [], meta: Record<string, string> = {};
        let bytes = 0, existing = 0, missing = 0, full = false;
        const existingIds: string[] = [];
        for (const { plan, targets: planTargets, ledger } of proved) {
          // Each scope's wraps are kept only when the whole scope succeeds: a scope that fails midway adds nothing (`children`).
          const scopePut: EventRow[] = [], scopeQueue: OutboxRow[] = [], scopeMeta: Record<string, string> = {}, scopeIds: string[] = [];
          let scopeBytes = 0, scopeExisting = 0, scopeMissing = 0, scopeFull: boolean = full;
          const staged = await (async (): Promise<boolean> => {
            let inventory;
            try { inventory = await buildSourceEpochInventory({ plan, ledger, baseline, reads: protectedReads!, keyPrimitives: deps.keyPrimitives, scope: work, check: () => { base(); } }); }
            catch (error) { if (scoped(plan, () => { throw error; }) === null) return false; throw error; }
            leftOut += inventory.left; lacking += inventory.lacking;
            try {
              const retry = await inspectEpochFanoutRetries({ rows, barriers: initialBarriers, inventory, targets: planTargets, evidence, reads: storeReads!, check: () => { base(); baseline.check(); } });
              scopeExisting += retry.existing.length; scopeMissing += retry.missing.length; scopeIds.push(...retry.existing.map(row => row.event.id));
              for (const tuple of retry.missing) {
                if (scopeFull || put.length + scopePut.length >= maxWraps) { scopeFull = true; break; }
                base(); baseline.check();
                const built = buildEpochWrap({ inventory, chunkIndex: tuple.chunkIndex, device: sourceDevice, recipient: tuple.recipientDevice,
                  recipientBinding: tuple.recipientBinding, rng: deps.rng, clock: deps.clock, scope: work, check: () => { base(); baseline.check(); } });
                if (bytes + scopeBytes + built.bytes > EPOCH_FANOUT_COMMIT_MAX_BYTES) { scopeFull = true; break; }
                const id = built.event.id, queueId = outboxKeyOf({ type: 'event', ref: id });
                if (retry.retainedIds.has(id) || retry.queuedIds.has(queueId) || put.some(row => row.id === id) || scopePut.some(row => row.id === id)) fail('invalid-local-state');
                if (await storeReads!.meta(evidence.proofName(id)) !== null) fail('invalid-local-state'); base(); baseline.check();
                const sealed = evidence.sealCreated(tuple, built.wire); base();
                const clock = deps.clock, nowSeconds = clock.nowSeconds; base(); const now = nowSeconds.call(clock); base();
                if (!Number.isSafeInteger(now) || now < 0) fail('storage-error');
                scopePut.push({ id, wire: built.wire, author: built.event.pubkey, kind: 1059, authored: false, v: null, c: null, storedAt: now });
                scopeQueue.push({ id: queueId, type: 'event', ref: id, relays: {}, createdAt: now });
                Object.assign(scopeMeta, sealed.meta); scopeBytes += built.bytes;
              }
              return true;
            } catch (error) { if (scoped(plan, () => { throw error; }) === null) return false; throw error; }
          })();
          if (!staged) continue;
          put.push(...scopePut); queuePut.push(...scopeQueue); Object.assign(meta, scopeMeta); existingIds.push(...scopeIds);
          bytes += scopeBytes; existing += scopeExisting; missing += scopeMissing; full = scopeFull;
        }
        const finalBarriers = await barriers(); base(); baseline.check(); storeReads.check();
        const proofIds = new Set([...frozen.records.map(record => record.eventId), ...targets.flatMap(set => [set.head, set.sourceBinding, ...set.recipients.map(target => target.binding)])]);
        const outerIds = new Set([...existingIds, ...put.map(row => row.id)]);
        for (const barrier of finalBarriers) if (barrier.type === 'event') {
          if (proofIds.has(barrier.id)) fail('state-not-ready'); if (outerIds.has(barrier.id)) fail('invalid-local-state');
        }
        const result: FamilyEpochFanoutResult = outcome({ kind: put.length ? 'committed' : 'unchanged', recordId: frozen.ledger.record.eventId, created: put.length,
          existing, remaining: missing - put.length, waitingForBindings, dispatch: 'blocked' });
        if (!put.length) { base(); baseline.check(); return result; }
        const store = deps.rawStore, commit = store.commit; base(); baseline.check(); storeReads.check();
        // Store rejects atomically. Never race dispatched commit against abort, close or a scope wait.
        await commit.call(store, { events: { put }, outbox: { put: queuePut }, meta }); committed = result;
        try { deps.notifyOutbox(); } catch { /* durable creation survives observer failure */ }
        return result;
      } catch (error) {
        if (committed) return committed;
        // Capture refusal before normal retirement invalidates the work scope.
        return { kind: 'refused', reason: classify(error) };
      } finally {
        work.cancel(); await drain();
      }
    }) as FamilyEpochFanoutResult;
    if (result.kind === 'unchanged') base();
    return result;
  } catch (error) { return committed ?? { kind: 'refused', reason: classify(error) }; }
  finally {
    scope.cancel(); work.cancel(); try { detach(); } catch { /* no caller cleanup may change durability */ }
    await drain();
  }
}
