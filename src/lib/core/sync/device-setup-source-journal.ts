import { deepFreeze, HEX32, HEX64 } from '../bytes';
import { isPlainObject } from '../facts/content';
import { captureEpochConfig } from './epoch-fanout-metadata';
import type { createDeviceSetupMetadata, DeviceSetupIndex, DeviceSetupJournal, DeviceSetupProofDescriptor } from './device-setup-metadata';
import { parseDeviceSetupQr, type DeviceSetupQr } from './device-setup-qr';
import { wireDigest } from './record-wrap';

export type DeviceSetupSourcePhase = 'issued' | 'candidate' | 'bound' | 'aborted';
export type DeviceSetupSourceAbort = 'expired' | 'clock-rollback' | 'competing-hello' | 'retired' | 'cancelled';
export interface DeviceSetupSourceCandidate { readonly device: string; readonly inner: string }
export interface DeviceSetupSourceBinding { readonly fact: string; readonly head: string; readonly frontier: string }
export interface DeviceSetupSourceDelivery { readonly head: string; readonly frontier: string }
export interface DeviceSetupSourceState {
  readonly v: 1; readonly phase: DeviceSetupSourcePhase; readonly sequence: number; readonly qr: string;
  readonly candidate: DeviceSetupSourceCandidate | null; readonly binding: DeviceSetupSourceBinding | null;
  readonly abort: DeviceSetupSourceAbort | null; readonly delivery: DeviceSetupSourceDelivery | null;
}
export interface DeviceSetupSourceJournal {
  readonly journal: DeviceSetupJournal; readonly state: DeviceSetupSourceState; readonly qr: DeviceSetupQr;
}
export class DeviceSetupSourceJournalError extends Error {
  constructor(readonly reason: 'invalid-local-state' | 'scope-too-large') { super(reason); }
}
function invalid(): never { throw new DeviceSetupSourceJournalError('invalid-local-state'); }
const hex = (value: unknown, length: 32 | 64): value is string => typeof value === 'string' && value.length === length && (length === 32 ? HEX32 : HEX64).test(value);
const exact = (value: unknown, fields: readonly string[]): value is Record<string, unknown> => isPlainObject(value)
  && Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
const ABORTS: readonly string[] = ['expired', 'clock-rollback', 'competing-hello', 'retired', 'cancelled'];
const capturedSources = new WeakSet<object>();

/** Canonical local revision of already captured metadata; this digest grants no delivery authority. */
export function deviceSetupSourceDeliveryRevision(context: Pick<DeviceSetupJournal, 'person' | 'device' | 'ceremony'>,
  candidate: DeviceSetupSourceCandidate, binding: DeviceSetupSourceBinding, delivery: DeviceSetupSourceDelivery): string {
  return wireDigest(JSON.stringify(['fathom-device-setup-delivery-basis-v1', context.person, context.device, context.ceremony,
    candidate.device, candidate.inner, binding.fact, binding.head, binding.frontier, delivery.head, delivery.frontier]));
}

/** Exact role schema only. Stored phase claims never replace current proof, idle lease or raw commit ownership. */
export function captureDeviceSetupSourceJournal(journal: DeviceSetupJournal, codec: Pick<ReturnType<typeof createDeviceSetupMetadata>, 'captureJournal'>, check: () => void): DeviceSetupSourceJournal {
  check(); const captured = captureEpochConfig(journal, check);
  if (!exact(captured, ['v', 'purpose', 'person', 'device', 'ceremony', 'role', 'proofs', 'state']) || captured.v !== 1
    || captured.purpose !== 'same-person-adult-device-setup' || captured.role !== 'source' || !hex(captured.ceremony, 32)
    || !hex(captured.person, 64) || !hex(captured.device, 64) || !Array.isArray(captured.proofs)) invalid();
  const capture = codec.captureJournal; check(); const owned = capture.call(codec, captured.ceremony, 'source', captured); check();
  const state = owned.state;
  if (!exact(state, ['v', 'phase', 'sequence', 'qr', 'candidate', 'binding', 'abort', 'delivery']) || state.v !== 1
    || !['issued', 'candidate', 'bound', 'aborted'].includes(state.phase as string)
    || typeof state.sequence !== 'number' || !Number.isSafeInteger(state.sequence) || state.sequence < 1 || typeof state.qr !== 'string') invalid();
  const qr = parseDeviceSetupQr(state.qr); check();
  if (qr.person !== captured.person || qr.device !== captured.device) invalid();
  let candidate: DeviceSetupSourceCandidate | null = null, binding: DeviceSetupSourceBinding | null = null, delivery: DeviceSetupSourceDelivery | null = null;
  if (state.candidate !== null) {
    if (!exact(state.candidate, ['device', 'inner']) || !hex(state.candidate.device, 64) || !hex(state.candidate.inner, 64)
      || [qr.device, qr.person, qr.manager].includes(state.candidate.device)) invalid();
    candidate = Object.freeze({ device: state.candidate.device, inner: state.candidate.inner });
  }
  if (state.binding !== null) {
    if (!exact(state.binding, ['fact', 'head', 'frontier']) || !hex(state.binding.fact, 64) || state.binding.head !== qr.head || !hex(state.binding.frontier, 64)) invalid();
    binding = Object.freeze({ fact: state.binding.fact, head: state.binding.head as string, frontier: state.binding.frontier });
  }
  if (state.delivery !== null) {
    if (!exact(state.delivery, ['head', 'frontier']) || !hex(state.delivery.head, 64) || !hex(state.delivery.frontier, 64)) invalid();
    delivery = Object.freeze({ head: state.delivery.head, frontier: state.delivery.frontier });
  }
  if (state.phase === 'issued' && candidate !== null || state.phase !== 'bound' && binding !== null
    || state.phase === 'bound' && (!candidate || !binding || !delivery) || state.phase !== 'bound' && delivery !== null || state.phase === 'candidate' && !candidate
    || state.phase === 'aborted' && (typeof state.abort !== 'string' || !ABORTS.includes(state.abort))
    || state.phase !== 'aborted' && state.abort !== null) invalid();
  if (owned.proofs.length > 7) throw new DeviceSetupSourceJournalError('scope-too-large');
  // The storage codec validates the complete descriptor schema and bounds before this role parser.
  const proofs: readonly DeviceSetupProofDescriptor[] = owned.proofs;
  const bySlot = new Map(proofs.map(proof => [proof.slot, proof]));
  if (bySlot.size !== proofs.length || bySlot.get('chain')?.revision !== qr.head
    || Boolean(candidate) !== bySlot.has('hello') || candidate && bySlot.get('hello')?.revision !== candidate.inner
    || state.phase === 'bound' && !bySlot.has('inventory')
    || state.phase !== 'bound' && proofs.some(proof => proof.slot !== 'chain' && proof.slot !== 'hello')) invalid();
  if (state.phase === 'bound') {
    if (proofs.some(proof => !['chain', 'hello', 'inventory', 'extensions', 'directory'].includes(proof.slot))) invalid();
    const basis = deviceSetupSourceDeliveryRevision(owned, candidate!, binding!, delivery!);
    if (bySlot.get('inventory')?.revision !== basis || bySlot.has('directory') && bySlot.get('directory')?.revision !== basis
      || (delivery!.head !== qr.head) !== bySlot.has('extensions') || bySlot.has('extensions') && bySlot.get('extensions')?.revision !== delivery!.head) invalid();
  }
  const ownedState: DeviceSetupSourceState = deepFreeze({ v: 1, phase: state.phase as DeviceSetupSourcePhase, sequence: state.sequence, qr: state.qr,
    candidate, binding, delivery, abort: state.abort as DeviceSetupSourceAbort | null });
  check(); const result = Object.freeze({ journal: owned, state: ownedState, qr }); capturedSources.add(result); return result;
}

/** Validate every source occurrence before choosing a usable code or a favorable prune prefix. */
export function checkDeviceSetupSourceIndex(input: DeviceSetupIndex, journals: readonly DeviceSetupSourceJournal[],
  codec: Pick<ReturnType<typeof createDeviceSetupMetadata>, 'captureIndex'>, check: () => void): void {
  check(); const codes = new Set<string>(), sequences = new Set<number>(), ceremonies = new Set<string>(); let unconfirmed = 0;
  const capture = codec.captureIndex; check(); const index = capture.call(codec, input); check();
  if (!Array.isArray(journals)) invalid();
  if (journals.length > 64) throw new DeviceSetupSourceJournalError('scope-too-large');
  for (const value of journals) {
    check(); if (!value || !capturedSources.has(value)) invalid(); const { state, qr, journal } = value;
    if (journal.person !== index.person || journal.device !== index.device || ceremonies.has(journal.ceremony)
      || state.sequence > index.sequence || state.phase !== 'bound' && qr.issuedAt > index.highWater || codes.has(qr.code) || sequences.has(state.sequence)
      || !index.entries.some(entry => entry.role === 'source' && entry.id === journal.ceremony)) invalid();
    ceremonies.add(journal.ceremony); codes.add(qr.code); sequences.add(state.sequence);
    if (state.phase === 'issued' || state.phase === 'candidate') unconfirmed++;
  }
  if (unconfirmed > 4) throw new DeviceSetupSourceJournalError('scope-too-large');
  if (index.entries.filter(entry => entry.role === 'source').length !== journals.length) invalid();
  check();
}
