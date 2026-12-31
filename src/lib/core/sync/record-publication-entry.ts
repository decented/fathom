import { HEX64 } from '../bytes';
import type { VerifiedEvent } from '../events/event';
import type { DeviceKey } from '../events/fact-event';
import type { MetaVault } from '../keys/meta-seal';
import { OpeningScope } from '../opening';
import type { Snapshot } from '../pipeline/rebuild';
import type { Store } from '../store/store';
import type { OutboxConfiguration } from './outbox';
import type { KeyRing } from '../keys/keyring';
import type { KeyStore } from '../ports';
import type { EpochKeyPrimitives } from './device-epoch-state';
import type { CurrentPublicationEvidence, InspectEpochPublicationResult, PublicationPurpose } from './record-publication-types';
import type { InspectRecordPublicationOptions, InspectRecordPublicationResult, RecordPublicationRefusal } from './record-publication-types';

/** Supplied only by the actual Core owner, never by an inspection caller. */
export interface RecordPublicationContext {
  rawStore: Store; vault: MetaVault; device: DeviceKey; person: string; scopes: Set<OpeningScope>;
  keyAccessRevision(): string;
  configurationKey(): string;
  /** The accepted chain, oldest first. */
  chain(snapshot: Snapshot): readonly VerifiedEvent[] | null;
  /** Only the actual Core key owner supplies this independent epoch authority. */
  epoch?: { keyStore: KeyStore; keyPrimitives: EpochKeyPrimitives; ring(): KeyRing | null; configs(): ReadonlyMap<string, unknown> };
  /** The managing guardian's attested devices (M4 task 11c, attested-devices.ts): local evidence the epoch proof judges against the current ledger. */
  attested?(): Promise<readonly import('./attested-devices').AttestedDevice[]>;
}
export interface RecordPublicationEntryDeps {
  context?: RecordPublicationContext;
  open(): boolean; writable(): boolean; snapshot(): Snapshot | null; generation(): number;
  configuration(): OutboxConfiguration;
  locked<T>(fn: () => Promise<T>): Promise<T>;
}
class AdmissionError extends Error {
  constructor(readonly reason: RecordPublicationRefusal) { super(reason); }
}
function fail(reason: RecordPublicationRefusal): never { throw new AdmissionError(reason); }

/** Admission precedes all caller reflection. Busy and the actual writer remain
 * owned until dispatched reads and their cleanup have physically retired. */
export type CurrentRecordEvidence = Extract<InspectRecordPublicationResult, { kind: 'current-record-evidence' }>;
type Refusal = Extract<InspectRecordPublicationResult, { kind: 'refused' }>;
export function createRecordPublicationInspection(deps: RecordPublicationEntryDeps): (input: InspectRecordPublicationOptions) => Promise<InspectRecordPublicationResult> {
  return createRecordPublicationEntry(deps, evidence => evidence);
}

/** Fixed private owner callback, inside the same actual writer as the fresh proof.
 * Inspection callers cannot supply callbacks or receive this writer authority. */
export function createRecordPublicationEntry<T>(deps: RecordPublicationEntryDeps,
  use: (evidence: CurrentRecordEvidence, options: InspectRecordPublicationOptions, scope: OpeningScope, check: () => void) => T | Promise<T>,
): (input: InspectRecordPublicationOptions) => Promise<T | Refusal> {
  return createPublicationEntry(deps, (evidence, options, scope, check) => {
    if (evidence.kind !== 'current-record-evidence') fail('unsupported-purpose');
    return use(evidence, options, scope, check);
  }, 'family-record');
}
export function createEpochPublicationInspection(deps: RecordPublicationEntryDeps): (input: InspectRecordPublicationOptions) => Promise<InspectEpochPublicationResult> {
  return createPublicationEntry(deps, evidence => {
    if (evidence.kind !== 'current-epoch-evidence') fail('unsupported-purpose');
    return evidence;
  }, 'owner-family-epochs');
}
/** Purpose is fixed by the private owner, never reflected from caller options. */
export function createPublicationEntry<T>(deps: RecordPublicationEntryDeps,
  use: (evidence: CurrentPublicationEvidence, options: InspectRecordPublicationOptions, scope: OpeningScope, check: () => void) => T | Promise<T>,
  purpose: PublicationPurpose,
): (input: InspectRecordPublicationOptions) => Promise<T | Refusal> {
  let busy = false;
  return async input => {
    if (busy) return { kind: 'refused', reason: 'busy' };
    const context = deps.context;
    if (!context) return { kind: 'refused', reason: 'authority-unavailable' };
    busy = true;
    const parent = new OpeningScope(), work = new OpeningScope(parent.signal);
    let pinned = false, reading = false, callerAborted = false, snapshot: Snapshot | null = null;
    let access = '', configuration = '', generation = 0, detach = (): void => {};
    const check = (): void => {
      if (!deps.open()) fail('closed');
      if (!deps.writable()) fail('not-writer');
      if (callerAborted) fail('aborted');
      if (parent.signal.aborted) fail('stale-record');
      if (pinned && (deps.snapshot() !== snapshot || context.keyAccessRevision() !== access
        || context.configurationKey() !== configuration || deps.generation() !== generation)) fail('stale-record');
    };
    try {
      context.scopes.add(parent); check();
      snapshot = deps.snapshot(); access = context.keyAccessRevision(); configuration = context.configurationKey(); generation = deps.generation();
      pinned = true; check(); reading = true;
      if (!input || typeof input !== 'object' || Array.isArray(input)) fail('invalid-options');
      const keys = Reflect.ownKeys(input); check();
      if (keys.length < 3 || keys.length > 4 || ['expectedRecord', 'wrapId', 'endpoint'].some(key => !keys.includes(key))
        || keys.some(key => !['expectedRecord', 'wrapId', 'endpoint', 'signal'].includes(key as string))) fail('invalid-options');
      const read = <K extends keyof InspectRecordPublicationOptions>(key: K): InspectRecordPublicationOptions[K] => {
        if (!Object.hasOwn(input, key)) fail('invalid-options'); check(); const value = input[key]; check(); return value;
      };
      const expectedRecord = read('expectedRecord'), wrapId = read('wrapId'), endpoint = read('endpoint');
      const signal = keys.includes('signal') ? read('signal') : undefined;
      if (typeof expectedRecord !== 'string' || expectedRecord.length !== 64 || !HEX64.test(expectedRecord)
        || typeof wrapId !== 'string' || wrapId.length !== 64 || !HEX64.test(wrapId)
        || typeof endpoint !== 'string' || endpoint.length === 0 || endpoint.length > 4096) fail('invalid-options');
      if (signal !== undefined) {
        if (!signal || typeof signal !== 'object') fail('invalid-options');
        const add = signal.addEventListener; check(); const remove = signal.removeEventListener; check(); const aborted = signal.aborted; check();
        if (typeof add !== 'function' || typeof remove !== 'function' || typeof aborted !== 'boolean') fail('invalid-options');
        const abort = (): void => { callerAborted = true; parent.cancel(); };
        detach = () => remove.call(signal, 'abort', abort);
        if (aborted) { abort(); check(); }
        add.call(signal, 'abort', abort, { once: true }); check();
        const after = signal.aborted; check(); if (typeof after !== 'boolean') fail('invalid-options'); if (after) { abort(); check(); }
      }
      reading = false; check();
      const locked = deps.locked; check();
      const result = await locked.call(deps, async () => {
        let outcome: PromiseSettledResult<T | Refusal>;
        try {
          check();
          const proof: (deps: Parameters<typeof import('./record-publication').inspectCurrentRecordPublication>[0], options: Pick<InspectRecordPublicationOptions, 'expectedRecord' | 'wrapId' | 'endpoint'>)
            => Promise<CurrentPublicationEvidence | Refusal> = purpose === 'family-record'
            ? (await work.wait(() => import('./record-publication'))).inspectCurrentRecordPublication
            : purpose === 're-root' ? (await work.wait(() => import('./reroot-publication'))).inspectCurrentRerootPublication
            : purpose === 'record-history' ? (await work.wait(() => import('./record-history-publication'))).inspectCurrentHistoryPublication
            : purpose === 'devices-hello' ? (await work.wait(() => import('./hello-publication'))).inspectCurrentHelloPublication
            : (await work.wait(() => import('./epoch-publication'))).inspectCurrentEpochPublication; check();
          const evidence = await proof({ ...deps, context, scope: work, check }, { expectedRecord, wrapId, endpoint }); check();
          outcome = { status: 'fulfilled', value: evidence.kind === 'refused' ? evidence : await use(evidence, { expectedRecord, wrapId, endpoint, signal }, work, check) };
        } catch (reason) { outcome = { status: 'rejected', reason }; }
        work.cancel();
        const [retired] = await Promise.allSettled([work.retired()]);
        if (outcome.status === 'rejected') throw outcome.reason;
        if (retired.status === 'rejected') throw retired.reason;
        return outcome.value;
      }) as T | Refusal;
      check(); return result;
    } catch (error) {
      let reason: RecordPublicationRefusal = error instanceof AdmissionError ? error.reason : reading ? 'invalid-options' : 'storage-error';
      try { check(); } catch (current) { if (current instanceof AdmissionError) reason = current.reason; }
      return { kind: 'refused', reason };
    } finally {
      work.cancel(); parent.cancel();
      try { detach(); } catch { /* caller cleanup never retains admission */ }
      context.scopes.delete(parent); busy = false;
    }
  };
}
