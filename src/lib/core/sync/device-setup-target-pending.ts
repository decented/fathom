import { DEVICE_SETUP_INDEX_META_NAME } from '../keys/meta-seal';
import { sha256 } from '@noble/hashes/sha2.js';
import { deepFreeze, equalBytes, fromUtf8, HEX32, HEX64, toHex, utf8 } from '../bytes';
import { verifySignedEvent, type VerifiedEvent } from '../events/event';
import { parseWire, wireJson } from '../events/wire';
import { isPlainObject } from '../facts/content';
import { captureEpochConfig } from './epoch-fanout-metadata';
import type { createDeviceSetupMetadata, DeviceSetupIndex, DeviceSetupJournal } from './device-setup-metadata';
import { DEVICE_SETUP_ENVELOPE_MAX_BYTES, DEVICE_SETUP_INNER_MAX_BYTES } from './device-setup-message';
import { parseDeviceSetupQr, type DeviceSetupQr } from './device-setup-qr';
import type { DeviceSetupStoredJournal } from './device-setup-store';
import { wireBytes } from './record-wrap';

type Codec = Pick<ReturnType<typeof createDeviceSetupMetadata>, 'captureJournal' | 'captureIndex'>;
export interface DeviceSetupTargetReservation { readonly profile: string; readonly reservation: string }
export interface DeviceSetupTargetPendingState extends DeviceSetupTargetReservation {
  readonly v: 1; readonly phase: 'pending'; readonly sequence: 1; readonly qr: string;
  readonly hello: { readonly inner: string; readonly outer: string };
}
export interface DeviceSetupTargetPending {
  readonly journal: DeviceSetupJournal; readonly state: DeviceSetupTargetPendingState; readonly qr: DeviceSetupQr;
  readonly hello: { readonly inner: VerifiedEvent; readonly outer: VerifiedEvent; readonly innerWire: string; readonly wire: string };
}
export class DeviceSetupTargetPendingError extends Error {
  constructor(readonly reason: 'invalid-local-state' | 'scope-too-large') { super('Device setup target pending: ' + reason); }
}
function invalid(): never { throw new DeviceSetupTargetPendingError('invalid-local-state'); }
function large(): never { throw new DeviceSetupTargetPendingError('scope-too-large'); }
const hex = (value: unknown, size: 32 | 64): value is string => typeof value === 'string' && value.length === size && (size === 32 ? HEX32 : HEX64).test(value);
const exact = (value: unknown, fields: readonly string[]): value is Record<string, unknown> => isPlainObject(value)
  && Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
const byteLength = (value: Uint8Array): number => Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!.call(value) as number;
const pendingTargets = new WeakSet<object>();

/** Initial pending state only. The caller supplies the actual current registry reservation.
 * A signed inner and recipient-addressed outer are audited separately: the target cannot open
 * its outgoing ephemeral-to-source outer. This metadata grants no chain/root/binding authority. */
export function captureDeviceSetupTargetPending(args: {
  stored: DeviceSetupStoredJournal; expected: DeviceSetupTargetReservation; codec: Codec; check(): void;
}): DeviceSetupTargetPending {
  const current = args.check; current();
  const expected = captureEpochConfig(args.expected, current);
  if (!exact(expected, ['profile', 'reservation']) || !hex(expected.profile, 32) || !hex(expected.reservation, 32)) invalid();
  const raw = captureEpochConfig(args.stored.journal, current);
  if (!exact(raw, ['v', 'purpose', 'person', 'device', 'ceremony', 'role', 'proofs', 'state']) || raw.role !== 'target' || !hex(raw.ceremony, 32)) invalid();
  const capture = args.codec.captureJournal; current();
  const journal = capture.call(args.codec, raw.ceremony, 'target', raw); current();
  const state = journal.state;
  if (!exact(state, ['v', 'phase', 'sequence', 'profile', 'reservation', 'qr', 'hello']) || state.v !== 1 || state.phase !== 'pending' || state.sequence !== 1
    || state.profile !== expected.profile || state.reservation !== expected.reservation || typeof state.qr !== 'string'
    || !exact(state.hello, ['inner', 'outer']) || !hex(state.hello.inner, 64) || !hex(state.hello.outer, 64)) invalid();
  const qr = parseDeviceSetupQr(state.qr); current();
  if (qr.person !== journal.person || [qr.person, qr.manager, qr.device].includes(journal.device)) invalid();
  if (journal.proofs.length !== 1) invalid();
  const descriptor = journal.proofs[0]!;
  if (descriptor.slot !== 'hello' || descriptor.revision !== state.hello.inner) invalid();
  const proofs = args.stored.proofs; current();
  if (!(proofs instanceof Map) || Object.getOwnPropertyDescriptor(Map.prototype, 'size')!.get!.call(proofs) !== 1) invalid();
  const rawBytes: unknown = Map.prototype.get.call(proofs, 'hello'); current();
  if (!(rawBytes instanceof Uint8Array) || byteLength(rawBytes) !== descriptor.bytes) invalid();
  // The two bounded canonical signed wires plus their JSON escaping have a finite bound.
  if (descriptor.bytes > 2 * (DEVICE_SETUP_ENVELOPE_MAX_BYTES + DEVICE_SETUP_INNER_MAX_BYTES) + 64) large();
  const bytes = new Uint8Array(descriptor.bytes); Uint8Array.prototype.set.call(bytes, rawBytes);
  let digest: Uint8Array | null = null, encoded: Uint8Array | null = null, text: string;
  try {
    current(); digest = sha256(bytes); current(); if (toHex(digest) !== descriptor.digest) invalid();
    try { text = fromUtf8(bytes); } catch { return invalid(); }
    encoded = utf8(text); if (!equalBytes(encoded, bytes)) invalid(); current();
  } finally { bytes.fill(0); digest?.fill(0); encoded?.fill(0); }
  let transcript: unknown;
  try { transcript = JSON.parse(text); } catch { return invalid(); }
  if (!exact(transcript, ['inner', 'wire']) || typeof transcript.inner !== 'string' || typeof transcript.wire !== 'string'
    || JSON.stringify({ inner: transcript.inner, wire: transcript.wire }) !== text) invalid();
  const event = (wire: string, maximum: number): VerifiedEvent => {
    current(); if (wire.length > maximum || wireBytes(wire) > maximum) large();
    let verified: VerifiedEvent | null; try { verified = verifySignedEvent(parseWire(wire)); } catch { return invalid(); }
    current(); if (!verified || wireJson(verified) !== wire) invalid(); return verified;
  };
  const inner = event(transcript.inner, DEVICE_SETUP_INNER_MAX_BYTES), outer = event(transcript.wire, DEVICE_SETUP_ENVELOPE_MAX_BYTES);
  if (inner.id !== state.hello.inner || inner.pubkey !== journal.device || inner.kind !== 4467
    || inner.created_at < qr.issuedAt || inner.created_at >= qr.expiresAt
    || inner.tags.length !== 1 || inner.tags[0]!.length !== 2 || inner.tags[0]![0] !== 'p' || inner.tags[0]![1] !== qr.device
    || outer.id !== state.hello.outer || outer.kind !== 1059 || outer.tags.length !== 1 || outer.tags[0]!.length !== 2
    || outer.tags[0]![0] !== 'p' || outer.tags[0]![1] !== qr.device) invalid();
  let payload: unknown; try { payload = JSON.parse(inner.content); } catch { return invalid(); }
  if (!exact(payload, ['kind', 'code', 'device']) || payload.kind !== 'device' || payload.code !== qr.code || payload.device !== journal.device
    || JSON.stringify({ kind: payload.kind, code: payload.code, device: payload.device }) !== inner.content) invalid();
  const result: DeviceSetupTargetPending = deepFreeze({ journal, state: { v: 1, phase: 'pending', sequence: 1,
    profile: expected.profile, reservation: expected.reservation, qr: state.qr, hello: { inner: inner.id, outer: outer.id } }, qr,
    hello: { inner, outer, innerWire: transcript.inner, wire: transcript.wire } });
  current(); pendingTargets.add(result); return result;
}

/** A fresh target profile has exactly its one initial ceremony. No source or completion claim. */
export function checkDeviceSetupTargetPendingIndex(input: DeviceSetupIndex, pending: DeviceSetupTargetPending, codec: Codec, check: () => void): void {
  check(); if (!pendingTargets.has(pending)) invalid();
  const capture = codec.captureIndex; check(); const index = capture.call(codec, input); check();
  if (index.person !== pending.journal.person || index.device !== pending.journal.device || index.sequence !== 1 || index.highWater < pending.qr.issuedAt
    || index.entries.length !== 1 || index.entries[0]!.role !== 'target' || index.entries[0]!.id !== pending.journal.ceremony) invalid();
  check();
}

export interface DeviceSetupTargetInitialInput extends DeviceSetupTargetReservation {
  readonly person: string; readonly device: string; readonly ceremony: string; readonly qr: string;
  readonly inner: string; readonly wire: string; readonly highWater: number;
}
/** Future image validation only. Atomic native absence/creation remains the platform owner's job.
 * Reopen the whole sealed image before handing it to the fresh-only native upgrade. */
export function sealDeviceSetupTargetInitial(args: {
  input: DeviceSetupTargetInitialInput; codec: ReturnType<typeof createDeviceSetupMetadata>; check(): void;
}): { readonly meta: Readonly<Record<string, string>>; readonly pending: DeviceSetupTargetPending; readonly index: DeviceSetupIndex } {
  const current = args.check; current(); const input = captureEpochConfig(args.input, current);
  if (!exact(input, ['profile', 'reservation', 'person', 'device', 'ceremony', 'qr', 'inner', 'wire', 'highWater'])
    || !hex(input.profile, 32) || !hex(input.reservation, 32) || !hex(input.ceremony, 32) || !hex(input.person, 64) || !hex(input.device, 64)
    || typeof input.qr !== 'string' || typeof input.inner !== 'string' || typeof input.wire !== 'string') invalid();
  let inner: VerifiedEvent | null, outer: VerifiedEvent | null;
  try { inner = verifySignedEvent(parseWire(input.inner)); outer = verifySignedEvent(parseWire(input.wire)); } catch { return invalid(); }
  current(); if (!inner || !outer) invalid();
  const bytes = utf8(JSON.stringify({ inner: input.inner, wire: input.wire }));
  const codec = args.codec, expected = { profile: input.profile, reservation: input.reservation };
  try {
    const sealed = codec.sealProof(input.ceremony, 'target', 'hello', inner.id, bytes); current();
    const journal = codec.captureJournal(input.ceremony, 'target', { v: 1, purpose: 'same-person-adult-device-setup', person: input.person,
      device: input.device, ceremony: input.ceremony, role: 'target', proofs: [sealed.proof], state: { v: 1, phase: 'pending', sequence: 1,
        profile: input.profile, reservation: input.reservation, qr: input.qr, hello: { inner: inner.id, outer: outer.id } } });
    const pending = captureDeviceSetupTargetPending({ stored: { journal, proofs: new Map([['hello', bytes]]) }, expected, codec, check: current });
    const index = codec.captureIndex({ ...codec.emptyIndex(), sequence: 1, highWater: input.highWater, entries: [{ id: input.ceremony, role: 'target' }] });
    checkDeviceSetupTargetPendingIndex(index, pending, codec, current);
    const indexName = DEVICE_SETUP_INDEX_META_NAME, journalName = codec.journalName(input.ceremony, 'target');
    const meta = Object.freeze({ ...sealed.meta, [indexName]: codec.sealIndex(index), [journalName]: codec.sealJournal(input.ceremony, 'target', journal) });
    current();
    const reopenedIndex = codec.openIndex(meta[indexName]!), reopenedJournal = codec.openJournal(input.ceremony, 'target', meta[journalName]!);
    const proof = reopenedJournal.proofs[0]!; const parts: Uint8Array[] = []; let joined: Uint8Array | null = null;
    try {
      const names = new Set([indexName, journalName]);
      for (let chunk = 0; chunk < proof.chunks; chunk++) {
        const name = codec.proofName(input.ceremony, 'target', proof, chunk); current(); names.add(name);
        const stored = meta[name]; if (typeof stored !== 'string') invalid();
        parts.push(codec.openChunk(input.ceremony, 'target', proof, chunk, stored)); current();
      }
      if (Object.keys(meta).length !== names.size || Object.keys(meta).some(name => !names.has(name))) invalid();
      joined = codec.joinProof(proof, parts); current();
      const reopened = captureDeviceSetupTargetPending({ stored: { journal: reopenedJournal, proofs: new Map([['hello', joined]]) }, expected, codec, check: current });
      checkDeviceSetupTargetPendingIndex(reopenedIndex, reopened, codec, current);
      current(); return Object.freeze({ meta, pending: reopened, index: reopenedIndex });
    } finally { joined?.fill(0); for (const part of parts) part.fill(0); }
  } finally { bytes.fill(0); }
}
