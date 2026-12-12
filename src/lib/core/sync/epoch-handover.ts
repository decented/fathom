import { hkdf } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { HEX32, HEX64, toHex, utf8 } from '../bytes';
import type { DeviceKey } from '../events/fact-event';
import { isPlainObject } from '../facts/content';
import { EPOCH_HANDOVER_RECORD_META_PREFIX, type MetaVault } from '../keys/meta-seal';
import { parseEpochId } from '../keys/vault';

// Hand-over records (spec 04 §6; ruling F7, read25 changes 1 to 6): the epoch keys a child's set-up packet hands over, recorded by the device that built the
// packet as its own delivery evidence, so the rotation rule (`readDeliveredEpochs`) sees them as it sees the fan-out's staged proofs. One record per tier the
// packet carries: the source device, the tier id, the recipient device and the exact epoch ids put into the wraps (never "everything for the device").
//
// A record lives under its own namespace (`epoch-handover:p1:`), apart from the fan-out's `epoch-fanout:` evidence: it is never something to publish, retry,
// prove to a relay or retire, is never exported and is never deleted. Its name is an HMAC of its content (purpose, tier id, recipient device, epoch ids in
// epoch order) under a naming key derived from this device's key with its own purpose label, so building the same packet again writes the same name and a
// later packet carrying more epochs adds a record. Its value is sealed under the profile's meta key (AAD: the name), as the fan-out's proofs are.
// Local and pure: no store access here; the session commits what `seal` returns, and the delivered-epochs read opens what it lists.

export const EPOCH_HANDOVER_PURPOSE = 'child-setup-epochs';
/** At most this many epoch ids in one record: the packet builder's limit per tier (`child-device-setup.ts`, `scope-too-large`). */
export const EPOCH_HANDOVER_MAX_EPOCHS = 256;
/** A record's plaintext bound. 256 epoch ids of the longest form (19 characters) and the fixed fields take about 6,000 bytes. */
export const EPOCH_HANDOVER_MAX_BYTES = 8192;
/** `m1:` plus base64(12-byte nonce + `EPOCH_HANDOVER_MAX_BYTES` plaintext bytes + 16-byte tag). */
export const EPOCH_HANDOVER_MAX_SEALED_CHARS = 10_963;

export class EpochHandoverError extends Error {
  readonly reason = 'invalid-local-state';
  constructor() { super('invalid epoch hand-over record'); }
}
function invalid(): never { throw new EpochHandoverError(); }

/** What a packet carried of one tier: the epoch ids actually put into its wraps. */
export interface EpochHandoverCarried { readonly tierId: string; readonly epochs: readonly string[] }
/** One opened record. */
export interface EpochHandover { readonly sourceDevice: string; readonly tierId: string; readonly recipientDevice: string; readonly epochs: readonly string[] }

const FIELDS = ['v', 'purpose', 'sourceDevice', 'tierId', 'recipientDevice', 'epochs'];
const epochOrder = (a: string, b: string): number => parseEpochId(a)!.n - parseEpochId(b)!.n || (a < b ? -1 : a > b ? 1 : 0);
/** Valid, distinct epoch ids, 1 to 256, in epoch order. */
function epochsOf(value: unknown): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > EPOCH_HANDOVER_MAX_EPOCHS) invalid();
  const out: string[] = [], seen = new Set<string>();
  for (const epoch of value as unknown[]) {
    const parsed = typeof epoch === 'string' ? parseEpochId(epoch) : null;
    if (typeof epoch !== 'string' || !parsed || epoch !== `e${parsed.n}-${parsed.fp8}` || seen.has(epoch)) invalid();
    seen.add(epoch); out.push(epoch);
  }
  return out.sort(epochOrder);
}
const bytesOf = (text: string): number => { const bytes = utf8(text); try { return bytes.length; } finally { bytes.fill(0); } };

/** This device's hand-over records: naming, sealing and opening under its naming key and the profile's meta vault. `wipe` zeroes the naming key. */
export function epochHandoverRecords(args: { device: DeviceKey; vault: MetaVault }) {
  const { device, vault } = args;
  if (!(device.secretKey instanceof Uint8Array) || device.secretKey.length !== 32 || typeof device.pubkey !== 'string' || !HEX64.test(device.pubkey)) invalid();
  const salt = utf8('fathom-epoch-handover-v1'), info = utf8('device-local-handover-record-names');
  let key: Uint8Array | null;
  try { key = hkdf(sha256, device.secretKey, salt, info, 32); } finally { salt.fill(0); info.fill(0); }
  const live = (): Uint8Array => key ?? invalid();
  const nameOf = (tierId: string, recipient: string, epochs: readonly string[]): string => {
    const bytes = utf8(JSON.stringify(['handover-name', EPOCH_HANDOVER_PURPOSE, 1, tierId, recipient, epochs]));
    let digest: Uint8Array | undefined;
    try { digest = hmac(sha256, live(), bytes); return EPOCH_HANDOVER_RECORD_META_PREFIX + toHex(digest); }
    finally { bytes.fill(0); digest?.fill(0); }
  };
  const content = (recipient: unknown, carried: unknown) => {
    if (typeof recipient !== 'string' || !HEX64.test(recipient) || recipient === device.pubkey || !isPlainObject(carried)) invalid();
    const tierId = carried['tierId'];
    if (typeof tierId !== 'string' || !HEX32.test(tierId)) invalid();
    return { v: 1 as const, purpose: EPOCH_HANDOVER_PURPOSE, sourceDevice: device.pubkey, tierId, recipientDevice: recipient, epochs: epochsOf(carried['epochs']) };
  };
  return {
    /** The record's name for what was carried of one tier to `recipient`. */
    name(recipient: string, carried: EpochHandoverCarried): string { const value = content(recipient, carried); return nameOf(value.tierId, value.recipientDevice, value.epochs); },
    /** Record name → sealed value, one per tier carried; ready for a raw-store commit. Throws for anything a record cannot hold. */
    seal(recipient: string, carried: readonly EpochHandoverCarried[]): Record<string, string> {
      if (!Array.isArray(carried) || carried.length < 1) invalid();
      const meta: Record<string, string> = {};
      for (const one of carried) {
        const value = content(recipient, one), text = JSON.stringify(value);
        if (text.length > EPOCH_HANDOVER_MAX_BYTES || bytesOf(text) > EPOCH_HANDOVER_MAX_BYTES) invalid();
        const name = nameOf(value.tierId, value.recipientDevice, value.epochs);
        meta[name] = vault.seal(name, text);
      }
      return meta;
    },
    /** One stored record. Throws `EpochHandoverError`, or the vault's `MetaSealError`, for anything that is not a record this device wrote under this name. */
    open(name: string, stored: string): EpochHandover {
      if (typeof name !== 'string' || !name.startsWith(EPOCH_HANDOVER_RECORD_META_PREFIX) || typeof stored !== 'string' || stored.length > EPOCH_HANDOVER_MAX_SEALED_CHARS) invalid();
      const text = vault.open(name, stored);
      if (text.length > EPOCH_HANDOVER_MAX_BYTES || bytesOf(text) > EPOCH_HANDOVER_MAX_BYTES) invalid();
      let value: unknown;
      try { value = JSON.parse(text); } catch { invalid(); }
      if (!isPlainObject(value) || Object.keys(value).length !== FIELDS.length || !FIELDS.every((field) => Object.hasOwn(value as object, field))
        || value['v'] !== 1 || value['purpose'] !== EPOCH_HANDOVER_PURPOSE || value['sourceDevice'] !== device.pubkey) invalid();
      const record = content(value['recipientDevice'], value);
      // Canonical only: epochs as stored are already in epoch order, and the name is the HMAC of exactly this content.
      if (JSON.stringify(record.epochs) !== JSON.stringify(value['epochs']) || name !== nameOf(record.tierId, record.recipientDevice, record.epochs)) invalid();
      return Object.freeze({ sourceDevice: record.sourceDevice, tierId: record.tierId, recipientDevice: record.recipientDevice, epochs: Object.freeze([...record.epochs]) });
    },
    wipe(): void { key?.fill(0); key = null; },
  };
}
