import { gcm } from '@noble/ciphers/aes.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { finalizeEvent } from 'nostr-tools/pure';
import { familyDevices, familySigners, type KeptRemoval, signedRemoval } from '../bindings/kept-removals';
import { concat, fromBase64, fromHex, fromUtf8, HEX32, toBase64, utf8 } from '../bytes';
import { pickEvent, trustStored, type VerifiedEvent, type VerifyCache, verifySignedEvent } from '../events/event';
import type { DeviceKey } from '../events/fact-event';
import { KIND_REMOVAL_NOTICE, NOTICE_BYTES, NOTICE_ROOM, noticeShape } from '../events/notice-shape';
import { parseWire, wireJson } from '../events/wire';
import type { Snapshot } from '../pipeline/rebuild';
import type { Rng } from '../ports';
import { type EventRow, outboxKeyOf, type Write } from '../store/store';

// A removal's own notice (spec 02 §4 "Notices", 06 §1 kind 4470): the signed 4469, word for word, in an event of the device that sends it. Whoever belongs to the family can open it, whatever tier
// keys they have or miss, since its key is worked out from the family id alone. That keeps from a relay whose device was removed; nothing else rests on it, for the 4469 inside is signed.

const VERSION = 1, SALT = 32, HEAD = 2, INFO = utf8('fathom-removal-notice-v1');

/** The cipher for one salt. Each notice has a salt of its own, so a key and nonce are never used twice. */
function cipherOf(familyId: string, salt: Uint8Array, author: string) {
  const raw = hkdf(sha256, fromHex(familyId, 16), salt, INFO, 44);
  return { cipher: gcm(raw.subarray(0, 32), raw.subarray(32), fromHex(author, 32)), wipe: () => raw.fill(0) };
}

export function sealRemovalNotice(removal: VerifiedEvent, familyId: string, device: DeviceKey, now: number, rng: Rng): VerifiedEvent {
  const text = utf8(wireJson(removal));
  if (text.length > NOTICE_ROOM - HEAD) throw new Error('removal notice: the removal is too long');
  const padded = new Uint8Array(NOTICE_ROOM); padded[0] = text.length >> 8; padded[1] = text.length & 255; padded.set(text, HEAD);
  const salt = rng.bytes(SALT), { cipher, wipe } = cipherOf(familyId, salt, device.pubkey);
  try {
    const content = toBase64(concat(Uint8Array.of(VERSION), salt, cipher.encrypt(padded)));
    return trustStored(pickEvent(finalizeEvent({ kind: KIND_REMOVAL_NOTICE, created_at: now, tags: [], content }, device.secretKey)))!;
  } finally { wipe(); }
}

/** The removal in a notice, as from the device that signed the notice; null for anything that isn't a notice of this family. */
export function openRemovalNotice(raw: unknown, familyId: string, verify?: VerifyCache, stored = false): KeptRemoval | null {
  const event = stored ? trustStored(raw) : verifySignedEvent(raw, verify);
  if (!event || !noticeShape(event) || !HEX32.test(familyId)) return null;
  try {
    const bytes = fromBase64(event.content);
    if (bytes.length !== NOTICE_BYTES || bytes[0] !== VERSION) return null;
    const { cipher, wipe } = cipherOf(familyId, bytes.subarray(1, 1 + SALT), event.pubkey);
    try {
      const padded = cipher.decrypt(bytes.subarray(1 + SALT)), length = padded[0]! * 256 + padded[1]!;
      if (length > NOTICE_ROOM - HEAD || padded.subarray(HEAD + length).some((byte) => byte !== 0)) return null;
      return signedRemoval(parseWire(fromUtf8(padded.subarray(HEAD, HEAD + length))), event.pubkey, verify);
    } finally { wipe(); }
  } catch { return null; }
}

/**
 * The kept removals this device still has to send a notice of: each that a guardian of the family signed (in any version of the record here) and that names a device of the family, whoever it came
 * from, this device itself included. Only a guardian's device sends any. `sent`: the ids of the removals it has made a notice of.
 */
export function noticesOwed(snapshot: Pick<Snapshot, 'records' | 'ledger'>, person: string, kept: readonly KeptRemoval[], sent: ReadonlySet<string>): KeptRemoval[] {
  if (!snapshot.ledger.record.guardians.some((guardian) => guardian.pubkey === person)) return [];
  const signers = familySigners(snapshot.records), known = familyDevices(snapshot.records, snapshot.ledger.devices);
  return kept.filter((removal) => !sent.has(removal.event.id) && signers.has(removal.signer) && known.has(removal.device));
}

export interface OwedNotices {
  readonly snapshot: Snapshot; readonly person: string; readonly device: DeviceKey; readonly kept: readonly KeptRemoval[];
  /** The stored events: this device's earlier notices are among them, and say what it has sent already. */
  readonly rows: readonly EventRow[];
  /** Which removal each of those holds, so that each is opened once in a session. */
  readonly made: Map<string, string | null>;
  readonly now: number; readonly rng: Rng; readonly verify: VerifyCache;
}
/**
 * The notices this device owes, sealed, each with its place in the queue, for the write that took the removal in: so one is in the store and in the queue, or nowhere. Null with nothing owed, and in
 * mode 1, where no relay would carry one: the first write after a switch makes them. A notice is a row of this device as its gift wraps are (`authored` false): it says nothing in the person's name.
 */
export function owedNotices({ snapshot, person, device, kept, rows, made, now, rng, verify }: OwedNotices): Write | null {
  const { familyId, storage } = snapshot.ledger.record;
  if (storage.mode === 1 || noticesOwed(snapshot, person, kept, new Set()).length === 0) return null;
  const sent = new Set<string>();
  for (const row of rows) {
    if (row.kind !== KIND_REMOVAL_NOTICE || row.author !== device.pubkey) continue;
    let holds = made.get(row.id);
    if (holds === undefined) made.set(row.id, holds = openRemovalNotice(parseWire(row.wire), familyId, verify, true)?.event.id ?? null);
    if (holds !== null) sent.add(holds);
  }
  // A second apart: a relay gives a page of them, newest first, and what a page leaves out of a second is never asked for (05 §6).
  const events = noticesOwed(snapshot, person, kept, sent).map((removal, n) => sealRemovalNotice(removal.event, familyId, device, Math.floor(now) - n, rng));
  return events.length === 0 ? null : {
    events: { put: events.map((event) => ({ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey, v: null, c: null, authored: false, storedAt: now })) },
    outbox: { put: events.map((event) => ({ id: outboxKeyOf({ type: 'event', ref: event.id }), type: 'event' as const, ref: event.id, relays: {}, createdAt: now })) },
  };
}
