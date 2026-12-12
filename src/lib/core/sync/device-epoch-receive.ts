import { equalBytes } from '../bytes';
import type { DeviceKey } from '../events/fact-event';
import type { KeyRing } from '../keys/keyring';
import { epochSetName } from '../keys/epoch-set';
import { configsKey } from '../keys/vault-configs';
import { OpeningScope } from '../opening';
import type { Snapshot } from '../pipeline/rebuild';
import type { KeyStore } from '../ports';
import type { DeletedRow, EventRow, Store } from '../store/store';
import { compareEpochCandidates, mergedEpochCapsule } from './device-epoch-capsule';
import { DeviceEpochEnvelopeError, openDeviceEpochEnvelope } from './device-epoch-envelope';
import type { AcceptDeviceEpochEnvelopeOptions, AcceptDeviceEpochEnvelopeResult, DeviceEpochEnvelopeRefusal } from './device-epoch-envelope-types';
import { checkEpochRetention, inspectEpochHeld } from './device-epoch-held';
import { checkEpochRefold, DeviceEpochProofHold, epochEnvelopeScope, epochRecipient, proveDeviceEpoch } from './device-epoch-proof';
import { EpochProtectedReads, freshEpochBaseline, type EpochKeyPrimitives } from './device-epoch-state';
import { openDeviceWrapSender } from './device-wrap-sender';
import type { SessionWorkGuard } from './session-work-guard';

type Rows = Awaited<ReturnType<Store['readAll']>>;
export interface DeviceEpochReceiveDeps {
  scope: OpeningScope; device: DeviceKey; person: string; keyStore: KeyStore; keyPrimitives: EpochKeyPrimitives;
  open(): boolean; writable(): boolean; snapshot(): Snapshot | null; keyAccessRevision(): string;
  ring(): KeyRing | null; configs(): ReadonlyMap<string, unknown>; nowSeconds(): number;
  locked<T>(fn: () => Promise<T>, guard: SessionWorkGuard): Promise<T>;
  rows(guard: SessionWorkGuard): Promise<Rows>; barriers(guard: SessionWorkGuard): Promise<DeletedRow[]>;
  retain(outer: EventRow, guard: SessionWorkGuard): Promise<void>;
  /** Advance and follow this invocation's revision before invoking any revocation callback. */
  accepted(follow: (revision: string) => void): void;
  refold(guard: SessionWorkGuard): Promise<void>;
}
function fail(reason: DeviceEpochEnvelopeRefusal): never { throw new DeviceEpochEnvelopeError(reason); }
function wipe(bytes: Uint8Array | null): void {
  try { if (bytes instanceof Uint8Array) Uint8Array.prototype.fill.call(bytes, 0); } catch { /* a detached provider buffer has no addressable bytes */ }
}

/** One physical session reservation; the writer callback owns actual put/readback/cleanup continuously. */
export async function receiveDeviceEpoch(wire: string, options: AcceptDeviceEpochEnvelopeOptions, deps: DeviceEpochReceiveDeps): Promise<AcceptDeviceEpochEnvelopeResult> {
  const { scope } = deps, pending = new Set<Promise<unknown>>(), work = new OpeningScope(scope.signal);
  scope.defer(() => work.cancel());
  let callerAborted = false, remove = (): void => {}, confirmed = false, added = 0;
  let pinned: Snapshot | null = null, recipientBinding: string | null = null, readFailure = false;
  let access = deps.keyAccessRevision(); const configuration = configsKey(deps.configs());
  const base = (): Snapshot => {
    if (!deps.open()) fail('closed');
    if (!deps.writable()) fail('not-writer');
    if (callerAborted) fail('cancelled');
    if (scope.signal.aborted || deps.keyAccessRevision() !== access) fail('stale-record');
    if (readFailure) fail('storage-error');
    const snap = deps.snapshot(); if (!snap) fail('no-family');
    if (snap.ledger.record.eventId !== options.expectedRecord || pinned && snap !== pinned || configsKey(deps.configs()) !== configuration) fail('stale-record');
    const recipient = epochRecipient(snap, deps.person, deps.device.pubkey);
    if (recipientBinding !== null && recipient.bindingFactId !== recipientBinding) fail('recipient-not-bound');
    return snap;
  };
  const guard: SessionWorkGuard = {
    scope, assertCurrent() { base(); },
    trackRead<T>(start: () => Promise<T>): Promise<T> {
      base(); let raw: Promise<T>; try { raw = Promise.resolve(start()); } catch (error) { raw = Promise.reject(error); }
      const observed = raw.catch(error => { readFailure = true; throw error; }).finally(() => { pending.delete(observed); });
      pending.add(observed); void observed.catch(() => {}); return observed;
    },
    afterAdopt() { pinned = deps.snapshot(); },
    caches: { verify: new Set(), open: new Map() },
  };
  scope.defer(() => { guard.caches!.verify.clear(); guard.caches!.open.clear(); });
  const detach = (): void => { const off = remove; remove = () => {}; try { off(); } catch { /* caller cleanup cannot retain authority */ } };
  const accepted = (refold: 'ready' | 'pending'): AcceptDeviceEpochEnvelopeResult => ({ kind: 'accepted', added, refold });
  try {
    base(); const signal = options.signal;
    if (signal !== undefined) {
      try {
        const add = signal.addEventListener, off = signal.removeEventListener; base();
        if (typeof add !== 'function' || typeof off !== 'function' || typeof signal.aborted !== 'boolean') fail('invalid-options');
        const abort = (): void => { callerAborted = true; scope.cancel(); };
        remove = () => off.call(signal, 'abort', abort);
        add.call(signal, 'abort', abort, { once: true }); if (signal.aborted) abort();
      } catch (error) { if (error instanceof DeviceEpochEnvelopeError) throw error; fail('invalid-options'); }
    }
    base(); const envelope = openDeviceEpochEnvelope(wire, deps.device, work); base();
    const locked = deps.locked; base();
    const result = await locked.call(deps, async (): Promise<AcceptDeviceEpochEnvelopeResult> => {
      let reads: EpochProtectedReads | null = null, prior: Uint8Array | null = null, intended: Uint8Array | null = null;
      try {
        const frozen = base(); pinned = frozen;
        const actual = deps.ring(); if (!actual) fail('invalid-local-state');
        const { recipient, context } = epochEnvelopeScope({ snapshot: frozen, person: deps.person, device: deps.device.pubkey, envelope, tierIndex: actual.tierIndex });
        recipientBinding = recipient.bindingFactId;
        const rows = await scope.wait(() => guard.trackRead(() => deps.rows(guard))); base();
        const held = inspectEpochHeld(rows, guard.assertCurrent);
        const barriers = await scope.wait(() => guard.trackRead(() => deps.barriers(guard))); base();
        if (barriers.some(row => row.type === 'event' && (row.id === envelope.outer.id || row.id === envelope.inner.id || frozen.records.some(record => record.eventId === row.id)))) fail('barred');
        reads = new EpochProtectedReads(deps.keyStore, work, guard.assertCurrent);
        const vaultConfigs = deps.configs(), baseline = await freshEpochBaseline({ keyPrimitives: deps.keyPrimitives, reads, actual, record: frozen.ledger.record, records: frozen.records, vaultConfigs, person: deps.person, scope: work }); base();
        const compared = await compareEpochCandidates({ keyPrimitives: deps.keyPrimitives, envelope, context, baseline, reads, scope: work }); prior = compared.prior; added = compared.added; base();
        const queued = new Set(rows.outbox.flatMap(row => row.type === 'event' ? [row.ref] : []));
        /** The source's sender test (02 §3): a wrap counts only if this device queued it or a device with an uncut binding sent it. */
        const mustKeep = (row: { id: string; wire: string }): boolean => {
          if (queued.has(row.id)) return true;
          const opened = openDeviceWrapSender(row.wire, deps.device, work, guard.assertCurrent);
          if (!opened) return false;
          const binding = frozen.ledger.devices.get(opened.sender);
          return !!binding && (binding.cut ?? null) === null && opened.sealSigned();
        };
        const retain = async (proved: boolean): Promise<void> => {
          if (held.known.has(envelope.outer.id)) return;
          if (!proved) checkEpochRetention(held, { id: envelope.outer.id, wire: envelope.wire }, mustKeep);
          const now = deps.nowSeconds(); base(); if (!Number.isFinite(now)) fail('storage-error');
          await deps.retain({ id: envelope.outer.id, wire: envelope.wire, kind: 1059, author: envelope.outer.pubkey, v: null, c: null, authored: false, storedAt: now }, guard); base();
        };
        let proof;
        try {
          proof = proveDeviceEpoch({ snapshot: frozen, events: held.facts, barriers, person: deps.person, device: deps.device.pubkey, envelope,
            baseline: baseline.keyFor, vaultConfigs, tierIndex: actual.tierIndex, caches: guard.caches!, scope: work });
        } catch (error) {
          baseline.check(); base();
          if (!(error instanceof DeviceEpochProofHold)) throw error;
          await retain(false); return { kind: 'held', reason: error.reason };
        }
        baseline.check(); base();
        guard.checkCandidate = (candidate, barriers) => {
          base(); checkEpochRefold({ frozen, candidate, proof, person: deps.person, device: deps.device.pubkey, envelope,
            barriers, vaultConfigs, caches: guard.caches!, scope: work });
        };
        if (added > 0) {
          intended = mergedEpochCapsule({ previous: compared.previous, context, envelope, receipt: { record: frozen.ledger.record.eventId,
            recipientBinding: recipient.bindingFactId, senderBinding: proof.source.bindingFactId, sender: envelope.sender, outer: envelope.outer.id } });
          await retain(true); baseline.check(); base();
          const target = deps.keyStore, put = target.put; base();
          try {
            try {
              // No scope ownership/abort race: the provider may keep this exact input until actual settlement.
              await put.call(target, epochSetName(envelope.tierId), intended); confirmed = true;
            } catch {
              // Readback is a fresh physical read, never the preflight snapshot cache. Closed/locked context is uncertain.
              let observed: Uint8Array | null = null;
              try {
                if (!deps.open()) return { kind: 'uncertain', reason: 'installation' };
                const get = target.get; if (!deps.open()) return { kind: 'uncertain', reason: 'installation' };
                observed = await get.call(target, epochSetName(envelope.tierId));
                if (observed !== null && !(observed instanceof Uint8Array)) return { kind: 'uncertain', reason: 'installation' };
                if (observed !== null && equalBytes(observed, intended)) confirmed = true;
                else if (observed === null && prior === null || observed !== null && prior !== null && equalBytes(observed, prior)) return { kind: 'refused', reason: 'storage-error' };
                else return { kind: 'uncertain', reason: 'installation' };
              } catch { return { kind: 'uncertain', reason: 'installation' }; }
              finally { wipe(observed); }
            }
          } finally { wipe(intended); intended = null; wipe(prior); prior = null; }
        } else {
          // Current proof and strict conflicts establish tuple replay of already durable accepted knowledge.
          base(); confirmed = true;
        }
        // A confirmed protected prefix survives every later cancellation, close, callback and refold error.
        try {
          // A replay (nothing added) changes no key access: bumping the revision would restart the live lane, which re-reads the same wrap. The refold still runs, so a failed one is repaired.
          if (added > 0) deps.accepted(revision => { access = revision; });
          base();
          await deps.refold(guard); base(); return accepted('ready');
        } catch { return accepted('pending'); }
      } catch (error) {
        if (confirmed) return accepted('pending');
        // Classify before normal retirement cancels the scope, so cleanup cannot manufacture stale-record.
        const reason: DeviceEpochEnvelopeRefusal = !deps.open() ? 'closed' : callerAborted ? 'cancelled' : scope.signal.aborted ? 'stale-record'
          : error instanceof DeviceEpochEnvelopeError ? error.reason : 'storage-error';
        throw new DeviceEpochEnvelopeError(reason);
      } finally {
        work.cancel();
        // Keep the same writer callback alive through every already-dispatched protected read and input cleanup.
        await reads?.drain(); while (pending.size) await Promise.allSettled([...pending]);
        wipe(intended); wipe(prior);
      }
    }, guard) as AcceptDeviceEpochEnvelopeResult;
    detach();
    if (result.kind === 'accepted' && result.refold === 'ready' && (scope.signal.aborted || !deps.open() || !deps.writable() || callerAborted
      || deps.keyAccessRevision() !== access || deps.snapshot() !== pinned || configsKey(deps.configs()) !== configuration)) return accepted('pending');
    return result;
  } catch (error) {
    if (confirmed) return accepted('pending');
    const reason: DeviceEpochEnvelopeRefusal = !deps.open() ? 'closed' : callerAborted ? 'cancelled' : error instanceof DeviceEpochEnvelopeError ? error.reason
      : scope.signal.aborted ? 'stale-record' : 'storage-error';
    return { kind: 'refused', reason };
  } finally {
    scope.cancel(); detach();
    while (pending.size) await Promise.allSettled([...pending]);
  }
}
