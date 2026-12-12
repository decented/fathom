import type { DeviceKey } from '../events/fact-event';
import type { Snapshot } from '../pipeline/rebuild';
import type { DeletedRow, EventRow, Store } from '../store/store';
type Rows = Awaited<ReturnType<Store['readAll']>>;
import type { OpeningScope } from '../opening';
import { openDeviceRecordEnvelope, DeviceRecordEnvelopeError, type OpenedDeviceRecordEnvelope } from './device-record-envelope';
import type { AcceptDeviceRecordEnvelopeOptions, AcceptDeviceRecordEnvelopeResult, DeviceRecordEnvelopeRefusal } from './device-record-envelope-types';
import type { SessionWorkGuard } from './session-work-guard';
import { wireBytes } from './record-wrap';

export interface DeviceRecordReceiveDeps {
  scope: OpeningScope; device: DeviceKey; person: string;
  open(): boolean; writable(): boolean; snapshot(): Snapshot | null; keyAccessRevision(): string;
  nowSeconds(): number;
  locked<T>(fn: () => Promise<T>, guard: SessionWorkGuard): Promise<T>;
  rows(guard: SessionWorkGuard): Promise<Rows>;
  barriers(guard: SessionWorkGuard): Promise<DeletedRow[]>;
  apply(rows: Rows, outer: EventRow, guard: SessionWorkGuard): Promise<void>;
  retain(outer: EventRow, guard: SessionWorkGuard): Promise<void>;
}
class Decision extends Error { constructor(readonly result: Extract<AcceptDeviceRecordEnvelopeResult, { kind: 'held' | 'unchanged' }>) { super(result.kind); } }
function fail(reason: DeviceRecordEnvelopeRefusal): never { throw new DeviceRecordEnvelopeError(reason); }

/** One already-reserved session invocation. Public facade owns the whole module/lock/read/commit lifetime. */
/** `wire` is a device-addressed envelope this device opens with its key, or an identity-addressed envelope already opened through the signer (spec 05 §6). */
export async function receiveDeviceRecord(wire: string | OpenedDeviceRecordEnvelope, options: AcceptDeviceRecordEnvelopeOptions, deps: DeviceRecordReceiveDeps): Promise<AcceptDeviceRecordEnvelopeResult> {
  const { scope } = deps, pending = new Set<Promise<unknown>>();
  let callerAborted = false, remove = (): void => {}, committed = false;
  let durableResult: AcceptDeviceRecordEnvelopeResult | null = null, pinned: Snapshot | null = null;
  let expectedRecord = options.expectedRecord;
  const access = deps.keyAccessRevision();
  const base = (): Snapshot => {
    if (!deps.open()) fail('closed');
    if (!deps.writable()) fail('not-writer');
    if (callerAborted) fail('cancelled');
    if (scope.signal.aborted || deps.keyAccessRevision() !== access) fail('stale-record');
    const snap = deps.snapshot(); if (!snap) fail('no-family');
    if (snap.ledger.record.eventId !== expectedRecord || pinned && snap !== pinned) fail('stale-record');
    const record = snap.ledger.record;
    if (![...record.guardians, ...record.children].some(member => member.pubkey === deps.person)) fail('not-member');
    return snap;
  };
  const guard: SessionWorkGuard = {
    scope,
    assertCurrent() { base(); },
    trackRead<T>(start: () => Promise<T>): Promise<T> {
      guard.assertCurrent();
      let raw: Promise<T>; try { raw = Promise.resolve(start()); } catch (error) { raw = Promise.reject(error); }
      const observed = raw.finally(() => { pending.delete(observed); });
      pending.add(observed); void observed.catch(() => {}); return observed;
    },
    // A callback-free local marker: actual durable success must survive later close/cleanup errors.
    afterCommit() { committed = true; },
    afterAdopt() { pinned = deps.snapshot(); if (pinned) expectedRecord = pinned.ledger.record.eventId; },
    caches: { verify: new Set(), open: new Map() },
  };
  scope.defer(() => { guard.caches!.verify.clear(); guard.caches!.open.clear(); });
  try {
    base();
    const external = options.signal;
    if (external !== undefined) {
      try {
        const add = external.addEventListener, off = external.removeEventListener;
        if (typeof add !== 'function' || typeof off !== 'function' || typeof external.aborted !== 'boolean') fail('invalid-options');
        const abort = (): void => { callerAborted = true; scope.cancel(); };
        remove = () => off.call(external, 'abort', abort);
        add.call(external, 'abort', abort, { once: true }); if (external.aborted) abort();
      } catch { if (!deps.open()) fail('closed'); if (callerAborted) fail('cancelled'); fail('invalid-options'); }
    }
    base();
    const opened = typeof wire === 'string' ? openDeviceRecordEnvelope(wire, deps.device, scope) : wire;
    base();
    const locked = deps.locked; guard.assertCurrent();
    const result = await locked.call(deps, async (): Promise<AcceptDeviceRecordEnvelopeResult> => {
      const before = base(); pinned = before;
      if (opened.familyId !== before.ledger.record.familyId) fail('invalid-envelope');
      const rows = await scope.wait(() => guard.trackRead(() => deps.rows(guard))); guard.assertCurrent();
      const barriers = await scope.wait(() => guard.trackRead(() => deps.barriers(guard))); guard.assertCurrent();
      if (barriers.some(row => row.type === 'event' && (row.id === opened.outer.id || row.id === opened.record.id))) fail('barred');
      const known = rows.events.some(row => row.id === opened.outer.id) || rows.parked.some(row => row.id === opened.outer.id);
      const now = deps.nowSeconds(); guard.assertCurrent(); if (!Number.isFinite(now)) fail('storage-error');
      const outer: EventRow = { id: opened.outer.id, wire: opened.wire, kind: 1059, author: opened.outer.pubkey, v: null, c: null, authored: false, storedAt: now };
      const held = async (reason: Extract<AcceptDeviceRecordEnvelopeResult, { kind: 'held' }>['reason']): Promise<AcceptDeviceRecordEnvelopeResult> => {
        const result: AcceptDeviceRecordEnvelopeResult = { kind: 'held', reason };
        if (known) return result;
        let count = 1, bytes = wireBytes(opened.wire);
        for (const row of rows.events) if (row.kind === 1059) {
          if (++count > 256 || typeof row.wire !== 'string' || row.wire.length > 8388608 - bytes) fail('scope-too-large');
          bytes += wireBytes(row.wire); if (bytes > 8388608) fail('scope-too-large');
        }
        guard.assertCurrent(); durableResult = result;
        await deps.retain(outer, guard);
        return result;
      };
      if (opened.newer) return held('newer-format');
      const candidate = opened.parsed!;
      if (before.records.some(record => record.eventId === candidate.eventId)) return { kind: 'unchanged' };
      const previous = before.records.find(record => record.version === candidate.version - 1);
      if (previous && candidate.author !== (previous.handoverTo ?? previous.managing)) fail('invalid-envelope');
      const floor = before.records[0]!;
      if (candidate.version === floor.version && candidate.author !== floor.author) fail('invalid-envelope');
      guard.recordCandidates = [opened.record];
      guard.checkCandidate = snapshot => {
        if (committed) return;
        if (!snapshot) fail('storage-error');
        if (snapshot.records.length < before.records.length) throw new Decision({ kind: 'held', reason: 'conflicting-history' });
        const unchanged = snapshot.records.length === before.records.length && snapshot.records.every((record, index) => record.eventId === before.records[index]!.eventId);
        if (unchanged || !snapshot.records.some(record => record.eventId === candidate.eventId)) {
          if (candidate.version > before.ledger.record.version) throw new Decision({ kind: 'held', reason: 'missing-record' });
          throw new Decision({ kind: 'unchanged' });
        }
        durableResult = { kind: 'accepted', change: snapshot.ledger.record.version > before.ledger.record.version ? 'advanced' : 'tie-replaced', recordId: snapshot.ledger.record.eventId };
      };
      try {
        await deps.apply(rows, outer, guard);
        if (!committed || durableResult === null) fail('storage-error');
        return durableResult;
      } catch (error) {
        if (committed && durableResult) return durableResult;
        if (error instanceof Decision) {
          delete guard.recordCandidates; delete guard.checkCandidate;
          return error.result.kind === 'held' ? held(error.result.reason) : error.result;
        }
        throw error;
      }
    }, guard) as AcceptDeviceRecordEnvelopeResult;
    if (!committed) guard.assertCurrent();
    return result;
  } catch (error) {
    if (committed && durableResult) return durableResult;
    const reason: DeviceRecordEnvelopeRefusal = !deps.open() ? 'closed' : callerAborted ? 'cancelled' : scope.signal.aborted ? 'stale-record'
      : error instanceof DeviceRecordEnvelopeError ? error.reason : 'storage-error';
    return { kind: 'refused', reason };
  } finally {
    scope.cancel(); try { remove(); } catch { /* caller cleanup cannot retain authority */ }
    while (pending.size) await Promise.allSettled([...pending]);
  }
}
