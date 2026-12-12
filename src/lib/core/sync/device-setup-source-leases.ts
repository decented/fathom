import { OpeningScope } from '../opening';
import type { Snapshot } from '../pipeline/rebuild';

declare const ceremonyBrand: unique symbol;
declare const candidateBrand: unique symbol;
export interface DeviceSetupCeremonyHandle { readonly [ceremonyBrand]: true }
export interface DeviceSetupCandidateHandle { readonly [candidateBrand]: true }
export interface SourceLeaseContext { readonly snapshot: Snapshot; readonly session: string; readonly revision: string }
export interface KnownSourceBinding {
  readonly ceremony: string; readonly sequence: number; readonly fact: string; readonly head: string; readonly frontier: string;
}
interface Candidate { readonly device: string; readonly inner: string; readonly handle: DeviceSetupCandidateHandle }
interface Lease {
  readonly id: string; readonly sequence: number; readonly context: SourceLeaseContext;
  readonly handle: DeviceSetupCeremonyHandle; readonly idle: OpeningScope;
  phase: 'issued' | 'candidate' | 'bound' | 'retired'; candidate: Candidate | null; bound: KnownSourceBinding | null;
}

function captureContext(input: SourceLeaseContext | null): SourceLeaseContext | null {
  if (!input || typeof input !== 'object') return null;
  const fields = Object.getOwnPropertyDescriptors(input);
  if (Object.keys(fields).length !== 3 || Object.getOwnPropertySymbols(input).length
    || !fields.snapshot || !Object.hasOwn(fields.snapshot, 'value') || !fields.snapshot.value || typeof fields.snapshot.value !== 'object'
    || !fields.session || !Object.hasOwn(fields.session, 'value') || typeof fields.session.value !== 'string'
    || !fields.revision || !Object.hasOwn(fields.revision, 'value') || typeof fields.revision.value !== 'string') return null;
  return Object.freeze({ snapshot: fields.snapshot.value as Snapshot, session: fields.session.value as string, revision: fields.revision.value as string });
}

/** Idle capability bookkeeping only. Durable proof/clock/commit authority belongs to the
 * source writer. No operation scope or physical resource scope is linked to an idle signal. */
export function createDeviceSetupSourceLeases(current: () => SourceLeaseContext | null) {
  const active = new Map<string, Lease>();
  let revoking = false, generation = {};
  const owned = new WeakSet<Lease>(), preparedBindings = new WeakMap<KnownSourceBinding, Lease>();
  const handles = new WeakMap<object, Lease>(), candidates = new WeakMap<object, Lease>();
  const identities = new WeakMap<object, Readonly<{ id: string; sequence: number }>>();
  const forget = (lease: Lease): void => {
    handles.delete(lease.handle); if (lease.candidate) candidates.delete(lease.candidate.handle);
  };
  const same = (left: SourceLeaseContext, right: SourceLeaseContext): boolean => left.snapshot === right.snapshot
    && left.session === right.session && left.revision === right.revision;
  const retire = (lease: Lease): void => {
    if (!owned.has(lease)) throw Error('invalid source lease');
    if (lease.phase === 'bound' || lease.phase === 'retired') return;
    lease.phase = 'retired'; if (active.get(lease.id) === lease) active.delete(lease.id);
    forget(lease);
    lease.idle.cancel();
  };
  const live = (lease: Lease): boolean => {
    if (lease.phase !== 'issued' && lease.phase !== 'candidate' || active.get(lease.id) !== lease) return false;
    try {
      const context = captureContext(current());
      if (!context || !same(context, lease.context)) { retire(lease); return false; }
      return (lease.phase === 'issued' || lease.phase === 'candidate') && active.get(lease.id) === lease && !lease.idle.signal.aborted;
    } catch { retire(lease); return false; }
  };
  const fromHandle = (handle: unknown, map: WeakMap<object, Lease>): Lease | null => {
    if (!handle || typeof handle !== 'object') return null;
    const lease = map.get(handle); return lease && live(lease) ? lease : null;
  };
  return {
    /** Only after actual issued journal/index success, followed by a still-current guard. */
    issued(id: string, sequence: number): Lease {
      if (revoking) throw Error('source leases are retiring'); const before = generation;
      const context = captureContext(current());
      if (revoking || generation !== before || !context || active.has(id) || active.size >= 4 || !/^[0-9a-f]{32}$/.test(id)
        || !Number.isSafeInteger(sequence) || sequence < 1) throw Error('invalid source lease');
      const handle = Object.freeze({}) as DeviceSetupCeremonyHandle, idle = new OpeningScope();
      const lease: Lease = { id, sequence, context, handle, idle, phase: 'issued', candidate: null, bound: null };
      if (revoking || generation !== before || active.has(id) || active.size >= 4) throw Error('source leases changed');
      owned.add(lease); active.set(id, lease); handles.set(handle, lease);
      identities.set(handle, Object.freeze({ id, sequence })); return lease;
    },
    byId(id: string, sequence: number): Lease | null {
      const lease = active.get(id); return lease && lease.sequence === sequence && live(lease) ? lease : null;
    },
    ceremony: (handle: unknown): Lease | null => fromHandle(handle, handles),
    /** Negative cancellation identity only; never restores idle or candidate authority. */
    identifyCeremony(handle: unknown): Readonly<{ id: string; sequence: number }> | null {
      return handle && typeof handle === 'object' ? identities.get(handle) ?? null : null;
    },
    candidate: (handle: unknown): Lease | null => fromHandle(handle, candidates),
    /** Only after actual first-hello journal success and current/clock checks. */
    accepted(lease: Lease, device: string, inner: string): DeviceSetupCandidateHandle {
      if (!owned.has(lease) || !live(lease)) throw Error('retired source lease');
      if (lease.candidate) {
        if (lease.candidate.device !== device || lease.candidate.inner !== inner) throw Error('competing source hello');
        return lease.candidate.handle;
      }
      const handle = Object.freeze({}) as DeviceSetupCandidateHandle;
      lease.candidate = Object.freeze({ device, inner, handle }); lease.phase = 'candidate'; candidates.set(handle, lease); return handle;
    },
    retire,
    revoke(): void {
      if (revoking) return; revoking = true; generation = {};
      try {
        // Mark every affected capability before abort listeners can reenter any operation.
        const leases = [...active.values()]; active.clear();
        for (const lease of leases) { lease.phase = 'retired'; forget(lease); }
        for (const lease of leases) lease.idle.cancel();
      } finally { revoking = false; }
    },
    /** Prepare immutable scalar bookkeeping BEFORE commit; it still grants no durable result. */
    prepareBound(lease: Lease, input: { readonly fact: string; readonly head: string; readonly frontier: string }): KnownSourceBinding {
      if (!owned.has(lease) || !live(lease) || !lease.candidate) throw Error('retired source candidate');
      const properties = Object.getOwnPropertyDescriptors(input);
      if (Object.keys(properties).length !== 3 || Object.getOwnPropertySymbols(input).length) throw Error('invalid source binding');
      const values = ['fact', 'head', 'frontier'].map(name => {
        const field = properties[name];
        if (!field || !Object.hasOwn(field, 'value') || typeof field.value !== 'string' || !/^[0-9a-f]{64}$/.test(field.value)) throw Error('invalid source binding');
        return field.value as string;
      });
      if (!live(lease)) throw Error('retired source candidate');
      const known = Object.freeze({ ceremony: lease.id, sequence: lease.sequence, fact: values[0]!, head: values[1]!, frontier: values[2]! });
      preparedBindings.set(known, lease); return known;
    },
    /** Caller FIRST records immutable known-bound immediately after actual commit success.
     * This must work even if cancellation retired this lease while that commit was in flight.
     * It grants no new delivery authority, current lease or permission to repeat the binding. */
    bound(lease: Lease, known: KnownSourceBinding): void {
      if (!owned.has(lease) || preparedBindings.get(known) !== lease || known.ceremony !== lease.id || known.sequence !== lease.sequence) throw Error('invalid source binding');
      if (lease.bound && (lease.bound.fact !== known.fact || lease.bound.head !== known.head || lease.bound.frontier !== known.frontier)) throw Error('source binding already recorded');
      lease.bound ??= known; lease.phase = 'bound'; if (active.get(lease.id) === lease) active.delete(lease.id);
      forget(lease);
      lease.idle.cancel();
    },
  };
}
