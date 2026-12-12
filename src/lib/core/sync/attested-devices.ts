import { HEX64 } from '../bytes';
import { batchHash, parseBatch } from '../batches/batch';
import type { VerifiedEvent } from '../events/event';
import { allowedSigners, type FamilyRecord } from '../family/record';
import { GUARDIAN_ATTEST_META_NAME } from '../keys/meta-seal';
import type { Ledger } from '../model/ledger';
import type { Snapshot } from '../pipeline/rebuild';

// The second guardian's join, step 3 (spec 01 §6, 04 §5; M4 task 11c, the two-step join approved by the owner on 31 October 2026).
//
// A new guardian's first device binds itself in its own vault, whose `family` tier the managing guardian cannot read yet; and the new guardian's device cannot read
// the managing guardian's device bindings (under the managing guardian's `family` tier) to fan its own keys out. Neither side can go first from folded bindings
// alone. The managing guardian's device breaks the tie on the evidence the self-binding `devices` hello carries: the device's own `device` fact and a batch signed
// by the guardian's identity covering it. Once the person has confirmed listing that device (02 §2), the device is **attested**: the managing guardian's device
// delivers its `family`-tier epochs to exactly that device, citing exactly that `device` fact, until the binding folds here (then the ordinary fan-out, with
// the same recipient binding, takes over). The attestation is local evidence, sealed in the store's `meta`, never exported and never a publication grant: the
// epoch staging and the publish lane judge it again against the current record and ledger every time (`attestedRecipient`).

/** One attested device: the guardian, the device, its `device` fact (the binding the delivery cites) and the identity batch that covers it. */
export interface AttestedDevice { person: string; device: string; binding: string; batch: string }
export const ATTESTED_MAX = 16;
export { GUARDIAN_ATTEST_META_NAME };

const hex64 = (value: unknown): value is string => typeof value === 'string' && value.length === 64 && HEX64.test(value);

/** The sealed list as stored (opened by the meta vault); malformed entries are dropped, never trusted. */
export function readAttested(plain: string | null): AttestedDevice[] {
  if (plain === null) return [];
  let value: unknown;
  try { value = JSON.parse(plain); } catch { return []; }
  if (!Array.isArray(value)) return [];
  const out: AttestedDevice[] = [];
  for (const entry of value.slice(0, ATTESTED_MAX)) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const { person, device, binding, batch } = entry as Record<string, unknown>;
    if (hex64(person) && hex64(device) && hex64(binding) && hex64(batch) && person !== device) out.push({ person, device, binding, batch });
  }
  return out;
}

/**
 * Whether the record let `member` bind `device` to itself (02 §2), judged on the accepted chain up to, not including, the first version that lists `device` for
 * them: in each of those versions no device was listed for the member, or every one listed has an identity removal here. The new device is listed by then (the
 * person confirmed it), so judging only the head would always find it listed and unremoved.
 */
export function selfBindingWasAllowed(records: readonly FamilyRecord[], ledger: Pick<Ledger, 'identityCuts'>, member: string, device: string): boolean {
  for (const record of records) {
    const listed = record.devices[member] ?? [];
    if (listed.includes(device)) return true;
    if (!listed.every(other => ledger.identityCuts(other, member).length > 0)) return false;
  }
  return false;
}

export type AttestRefusal = 'not-managing' | 'not-a-guardian' | 'not-listed' | 'bad-evidence' | 'not-self-binding' | 'removed' | 'bound-elsewhere' | 'full';

/**
 * Judges a self-binding `devices` hello's evidence for attestation, on the managing guardian's device (`me`): the member is another guardian of the record (never a
 * child: a child's devices get keys from the guardian who set them up), the record lists the device for them (the person confirmed it), the `device` fact is a
 * kind-4460 fact signed by that device, the batch is signed by an identity allowed for the member and covers the fact, the chain let the member self-bind
 * (`selfBindingWasAllowed`), and nothing here removes, contests or binds the device to anyone else.
 */
export function judgeAttestation(snapshot: Snapshot, me: string, member: string, deviceFact: VerifiedEvent, batchEvent: VerifiedEvent): { ok: true; value: AttestedDevice } | { ok: false; reason: AttestRefusal } {
  const record = snapshot.ledger.record, ledger = snapshot.ledger, device = deviceFact.pubkey;
  if ((record.handoverTo ?? record.managing) !== me) return { ok: false, reason: 'not-managing' };
  if (member === me || !record.guardians.some(guardian => guardian.pubkey === member)) return { ok: false, reason: 'not-a-guardian' };
  if (!(record.devices[member] ?? []).includes(device)) return { ok: false, reason: 'not-listed' };
  const batch = parseBatch(batchEvent);
  if (deviceFact.kind !== 4460 || !hex64(device) || device === member || !batch || batch.device !== device || !allowedSigners(record, member).has(batchEvent.pubkey)
    || !batch.hashes.includes(batchHash(batch.salt, deviceFact.id))) return { ok: false, reason: 'bad-evidence' };
  if (!selfBindingWasAllowed(snapshot.records, ledger, member, device)) return { ok: false, reason: 'not-self-binding' };
  if (ledger.identityCuts(device, member).length > 0) return { ok: false, reason: 'removed' };
  const bound = ledger.devices.get(device);
  if (ledger.conflicts.has(device) || bound && (bound.person !== member || bound.bindingFactId !== deviceFact.id || bound.cut !== null || bound.cuts.length > 0)) return { ok: false, reason: 'bound-elsewhere' };
  return { ok: true, value: { person: member, device, binding: deviceFact.id, batch: batchEvent.id } };
}

/**
 * Whether an attested device is a delivery target now, for the `family` tier of `source` (the managing guardian's own): the source still manages the family, the
 * person is still another guardian, the record lists the device for them, and nothing here removes, contests, cuts or binds it to anyone else. A binding of
 * exactly this `device` fact that has folded is the ordinary fan-out's (the caller checks `liveEpochBinding` first); a pending one keeps the attestation going.
 * `removing` and `signerOnly` are the ledger's removal-named and signer-only devices (04 §6, 02 §3).
 */
export function attestedRecipient(ledger: Ledger, source: string, value: AttestedDevice, removing: ReadonlySet<string>, signerOnly: ReadonlySet<string>): boolean {
  const record = ledger.record;
  if ((record.handoverTo ?? record.managing) !== source || value.person === source || !record.guardians.some(guardian => guardian.pubkey === value.person)) return false;
  if (!(record.devices[value.person] ?? []).includes(value.device)) return false;
  if (ledger.conflicts.has(value.device) || ledger.identityCuts(value.device, value.person).length > 0 || removing.has(value.device) || signerOnly.has(value.device)) return false;
  const bound = ledger.devices.get(value.device);
  return !bound || bound.person === value.person && bound.bindingFactId === value.binding && bound.cut === null && bound.cuts.length === 0;
}
