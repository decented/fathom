import { sha256 } from '@noble/hashes/sha2.js';
import { equalBytes, HEX32, HEX64, toHex, utf8 } from '../bytes';
import { verifySignedEvent } from '../events/event';
import { parseWire } from '../events/wire';
import { isPlainObject } from '../facts/content';
import { captureEpochConfig } from './epoch-fanout-metadata';
import { DEVICE_SETUP_PROOF_CHUNK_BYTES, type createDeviceSetupMetadata } from './device-setup-metadata';
import { DEVICE_SETUP_ENVELOPE_MAX_BYTES, DEVICE_SETUP_INNER_MAX_BYTES } from './device-setup-message';
import { captureDeviceSetupTargetPending, DeviceSetupTargetPendingError, type DeviceSetupTargetPending } from './device-setup-target-pending';

function invalid(): never { throw new DeviceSetupTargetPendingError('invalid-local-state'); }
const byteLength = (value: Uint8Array): number => Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!.call(value) as number;

/** Strict protected-bootstrap context only. Caller must read the actual protected value under
 * the actual target writer/key scope and supply its current immutable registry reservation.
 * Shared pending capture independently verifies the canonical signed hello; this is never
 * source binding, incoming root, native Store ownership or completion authority. */
export function captureDeviceSetupTargetBootstrap(args: {
  raw: Uint8Array; expected: { profile: string; reservation: string; person: string; device: string };
  codec: Pick<ReturnType<typeof createDeviceSetupMetadata>, 'captureJournal' | 'captureIndex'>; check(): void;
}): DeviceSetupTargetPending {
  const current = args.check; current(); const expected = captureEpochConfig(args.expected, current);
  if (!isPlainObject(expected) || Object.keys(expected).length !== 4 || !['profile', 'reservation'].every(name => typeof expected[name] === 'string' && HEX32.test(expected[name]))
    || !['person', 'device'].every(name => typeof expected[name] === 'string' && HEX64.test(expected[name]))) invalid();
  const raw = args.raw; current(); if (!(raw instanceof Uint8Array)) invalid(); const length = byteLength(raw);
  if (length > 2 * (DEVICE_SETUP_ENVELOPE_MAX_BYTES + DEVICE_SETUP_INNER_MAX_BYTES) + 16384) throw new DeviceSetupTargetPendingError('scope-too-large');
  const bytes = new Uint8Array(length); Uint8Array.prototype.set.call(bytes, raw); let text: string, encoded: Uint8Array | null = null;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); encoded = utf8(text); if (!equalBytes(encoded, bytes)) invalid(); }
  catch (error) { if (error instanceof DeviceSetupTargetPendingError) throw error; return invalid(); }
  finally { bytes.fill(0); encoded?.fill(0); }
  current(); let body: unknown; try { body = JSON.parse(text); } catch { return invalid(); }
  if (!isPlainObject(body) || Object.keys(body).length !== 10 || body.v !== 1 || body.purpose !== 'same-person-adult-device-setup-target-bootstrap'
    || ['profile', 'reservation', 'person', 'device'].some(name => body[name] !== expected[name]) || typeof body.ceremony !== 'string' || !HEX32.test(body.ceremony)
    || !['qr', 'inner', 'wire'].every(name => typeof body[name] === 'string')) invalid();
  const { profile, reservation, person, device, ceremony, qr, inner, wire } = body as { profile: string; reservation: string; person: string; device: string; ceremony: string; qr: string; inner: string; wire: string };
  if (JSON.stringify({ v: 1, purpose: 'same-person-adult-device-setup-target-bootstrap', profile, reservation, person, device, ceremony, qr, inner, wire }) !== text) invalid();
  let innerEvent, outerEvent; try { innerEvent = verifySignedEvent(parseWire(inner)); outerEvent = verifySignedEvent(parseWire(wire)); } catch { return invalid(); } current(); if (!innerEvent || !outerEvent) invalid();
  const proof = utf8(JSON.stringify({ inner, wire })), digest = sha256(proof);
  try {
    const capture = args.codec.captureJournal; current();
    const journal = capture.call(args.codec, ceremony, 'target', { v: 1, purpose: 'same-person-adult-device-setup', person, device, ceremony, role: 'target',
      proofs: [{ slot: 'hello', revision: innerEvent.id, digest: toHex(digest), bytes: proof.length, chunks: Math.ceil(proof.length / DEVICE_SETUP_PROOF_CHUNK_BYTES) }],
      state: { v: 1, phase: 'pending', sequence: 1, profile, reservation, qr, hello: { inner: innerEvent.id, outer: outerEvent.id } } });
    current(); return captureDeviceSetupTargetPending({ stored: { journal, proofs: new Map([['hello', proof]]) }, expected: { profile, reservation }, codec: args.codec, check: current });
  } finally { proof.fill(0); digest.fill(0); }
}
