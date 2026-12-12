import { hkdf } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { deepFreeze, HEX32, HEX64, toHex, utf8 } from '../bytes';
import { verifySignedEvent, type VerifiedEvent } from '../events/event';
import type { DeviceKey } from '../events/fact-event';
import { parseWire, wireJson } from '../events/wire';
import { isPlainObject } from '../facts/content';
import { EPOCH_FANOUT_INTENT_META_PREFIX, EPOCH_FANOUT_PROOF_META_PREFIX, type MetaVault } from '../keys/meta-seal';
import { parseEpochId } from '../keys/vault';
import type { OpeningScope } from '../opening';
import { planOutboxV2 } from '../store/outbox-migration';
import { outboxKeyOf, SCHEMA_VERSION, type DeletedRow, type EventRow, type OutboxRow } from '../store/store';
import { EPOCH_ENVELOPE_MAX_BYTES } from './device-epoch-envelope';
import type { SourceEpochInventory } from './epoch-fanout-inventory';
import { assertRecordSender, wireBytes, wireDigest } from './record-wrap';

export const EPOCH_RETRY_MAX_BYTES = 8192;
export const EPOCH_RETRY_MAX_SEALED_CHARS = 10_963; // m1: plus base64(12-byte nonce + 8192 plaintext bytes + 16-byte tag).
export class EpochFanoutEvidenceError extends Error {
  readonly reason = 'invalid-local-state';
  constructor() { super('invalid epoch fanout evidence'); }
}
function invalid(): never { throw new EpochFanoutEvidenceError(); }
function wipe(bytes: Uint8Array): void { try { Uint8Array.prototype.fill.call(bytes, 0); } catch { /* Detached owned buffers have no addressable bytes. */ } }
const exact = (value: unknown, fields: readonly string[]): value is Record<string, unknown> => isPlainObject(value)
  && Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
const hex = (value: unknown, length: 32 | 64): value is string => typeof value === 'string' && value.length === length && (length === 32 ? HEX32 : HEX64).test(value);

/** `owner-family-epochs`: a guardian's own `family` tier; `child-own-epochs`: a linked child's `own` tier to the child's devices; `child-audience-epochs`: a
 * guardian's audience tier to every other guardian's devices and its child members' (M4 task 10, Ruling 6; the stored name stays as it was). */
export type EpochRetryPurpose = 'owner-family-epochs' | 'child-own-epochs' | 'child-audience-epochs';
export const epochRetryPurpose = (plan: Pick<SourceEpochInventory['plan'], 'tierClass'>): EpochRetryPurpose =>
  plan.tierClass === 'own' ? 'child-own-epochs' : plan.tierClass === 'audience' ? 'child-audience-epochs' : 'owner-family-epochs';
export interface EpochRetryTuple {
  purpose: EpochRetryPurpose; v: 1;
  familyId: string; head: string; sourcePerson: string; sourceDevice: string; sourceBinding: string;
  recipientPerson: string; recipientDevice: string; recipientBinding: string;
  vaultId: string; tierId: string; inventoryDigest: string; chunkIndex: number; epochs: readonly string[];
}
const tupleFields = ['purpose', 'v', 'familyId', 'head', 'sourcePerson', 'sourceDevice', 'sourceBinding', 'recipientPerson', 'recipientDevice', 'recipientBinding', 'vaultId', 'tierId', 'inventoryDigest', 'chunkIndex', 'epochs'];
const hex64Fields = ['head', 'sourcePerson', 'sourceDevice', 'sourceBinding', 'recipientPerson', 'recipientDevice', 'recipientBinding', 'inventoryDigest'];
function tupleOf(value: unknown): EpochRetryTuple {
  if (!exact(value, tupleFields) || !['owner-family-epochs', 'child-own-epochs', 'child-audience-epochs'].includes(value.purpose as string) || value.v !== 1
    || !['familyId', 'vaultId', 'tierId'].every(field => hex(value[field], 32))
    || !hex64Fields.every(field => hex(value[field], 64))
    || typeof value.chunkIndex !== 'number' || !Number.isSafeInteger(value.chunkIndex) || value.chunkIndex < 0 || value.chunkIndex > 4
    || !Array.isArray(value.epochs) || value.epochs.length < 1 || value.epochs.length > 64
    || value.sourcePerson === value.recipientPerson || value.sourceDevice === value.recipientDevice
    || [value.sourcePerson, value.recipientPerson].includes(value.sourceDevice) || [value.sourcePerson, value.recipientPerson].includes(value.recipientDevice)) invalid();
  const epochs: string[] = [], seen = new Set<string>();
  for (let index = 0; index < value.epochs.length; index++) {
    const epoch: unknown = value.epochs[index];
    const parsed = typeof epoch === 'string' ? parseEpochId(epoch) : null;
    if (typeof epoch !== 'string' || !parsed || epoch !== `e${parsed.n}-${parsed.fp8}` || seen.has(epoch)) invalid();
    if (index > 1) {
      const previous = epochs[index - 1]!, n = parseEpochId(epoch)!.n - parseEpochId(previous)!.n;
      if (n < 0 || n === 0 && epoch <= previous) invalid();
    }
    seen.add(epoch); epochs.push(epoch);
  }
  // Fixed field order is the HMAC basis, independent of parsed JSON dictionary order.
  return deepFreeze({ purpose: value.purpose as EpochRetryPurpose, v: 1, familyId: value.familyId as string, head: value.head as string,
    sourcePerson: value.sourcePerson as string, sourceDevice: value.sourceDevice as string, sourceBinding: value.sourceBinding as string,
    recipientPerson: value.recipientPerson as string, recipientDevice: value.recipientDevice as string, recipientBinding: value.recipientBinding as string,
    vaultId: value.vaultId as string, tierId: value.tierId as string, inventoryDigest: value.inventoryDigest as string, chunkIndex: value.chunkIndex, epochs });
}

/** Capture only the prepared inventory's selected description, never its key map. Recipient proof belongs to the owner. */
export function captureEpochRetryTuple(inventory: SourceEpochInventory, recipient: { person: string; device: string; binding: string }, chunkIndex: number): EpochRetryTuple {
  const plan = inventory.plan;
  const result = tupleOf({ purpose: epochRetryPurpose(plan), v: 1, familyId: plan.familyId, head: plan.head,
    sourcePerson: plan.person, sourceDevice: plan.device, sourceBinding: plan.binding, recipientPerson: recipient.person,
    recipientDevice: recipient.device, recipientBinding: recipient.binding, vaultId: plan.vault, tierId: plan.tier,
    inventoryDigest: inventory.digest, chunkIndex, epochs: inventory.chunks[chunkIndex] });
  if (result.epochs[0] !== plan.proofEpoch) invalid();
  return result;
}

interface Intent { v: 1; tuple: EpochRetryTuple; wrapId: string; proofName: string }
interface Proof { v: 1; stage: 'staged-no-dispatch'; tuple: EpochRetryTuple; wrapId: string; wireDigest: string; intentName: string }
const intentFields = ['v', 'tuple', 'wrapId', 'proofName'];
const proofFields = ['v', 'stage', 'tuple', 'wrapId', 'wireDigest', 'intentName'];
function parse(text: string, fields: readonly string[]): Record<string, unknown> {
  if (typeof text !== 'string' || text.length > EPOCH_RETRY_MAX_BYTES || wireBytes(text) > EPOCH_RETRY_MAX_BYTES) invalid();
  let value: unknown;
  try { value = JSON.parse(text); } catch { invalid(); }
  if (!exact(value, fields) || value.v !== 1 || !hex(value.wrapId, 64)) invalid();
  return value;
}
function outerOf(wire: string, recipient: string): VerifiedEvent {
  if (typeof wire !== 'string' || wire.length > EPOCH_ENVELOPE_MAX_BYTES || wireBytes(wire) > EPOCH_ENVELOPE_MAX_BYTES) invalid();
  const outer = verifySignedEvent(parseWire(wire));
  if (!outer || outer.kind !== 1059 || wireJson(outer) !== wire
    || outer.tags.length !== 1 || outer.tags[0]!.length !== 2 || outer.tags[0]![0] !== 'p' || outer.tags[0]![1] !== recipient) invalid();
  return outer;
}

/** Local provenance only. No Store reads, authority grant, row creation, repair or dispatch is performed here. */
export function createEpochRetryEvidence(args: { device: DeviceKey; vault: MetaVault; scope: OpeningScope; check(): void }) {
  const { scope, vault } = args, source = args.device.pubkey;
  let key: Uint8Array, retired = false;
  const current = (): void => {
    try { scope.check(); if (retired) invalid(); args.check(); scope.check(); }
    catch (error) { retired = true; wipe(key); throw error; }
  };
  scope.check();
  if (!(args.device.secretKey instanceof Uint8Array) || args.device.secretKey.length !== 32) invalid();
  const secret = new Uint8Array(args.device.secretKey), releaseSecret = scope.defer(() => wipe(secret));
  const salt = utf8('fathom-owner-family-epoch-fanout-v1'), info = utf8('device-local-intent-and-proof-names');
  try {
    try { assertRecordSender({ pubkey: source, secretKey: secret }); } catch { invalid(); }
    key = hkdf(sha256, secret, salt, info, 32); scope.defer(() => wipe(key));
  } finally { wipe(secret); releaseSecret(); wipe(salt); wipe(info); }
  current();
  const tuple = (value: EpochRetryTuple): EpochRetryTuple => { const result = tupleOf(value); if (result.sourceDevice !== source) invalid(); return result; };
  const mac = (value: unknown): string => {
    current(); const bytes = utf8(JSON.stringify(value)); let digest: Uint8Array | undefined;
    try { digest = hmac(sha256, key, bytes); const result = toHex(digest); current(); return result; }
    finally { wipe(bytes); if (digest) wipe(digest); }
  };
  const intentName = (value: EpochRetryTuple): string => EPOCH_FANOUT_INTENT_META_PREFIX + mac(['intent-name', tuple(value)]);
  const proofName = (id: string): string => { if (!hex(id, 64)) invalid(); return EPOCH_FANOUT_PROOF_META_PREFIX + mac(['proof-name', 'owner-family-epochs', 1, id]); };
  const open = (name: string, stored: string): string => {
    current();
    if (typeof stored !== 'string' || stored.length > EPOCH_RETRY_MAX_SEALED_CHARS) invalid();
    const method = vault.open; current();
    const result = method.call(vault, name, stored); current(); return result;
  };
  const openIntent = (name: string, stored: string): Intent => {
    const value = parse(open(name, stored), intentFields), basis = tuple(value.tuple as EpochRetryTuple), id = value.wrapId as string;
    if (name !== intentName(basis) || value.proofName !== proofName(id)) invalid();
    current(); return deepFreeze({ v: 1, tuple: basis, wrapId: id, proofName: value.proofName as string });
  };
  const openProof = (name: string, stored: string): Proof => {
    const value = parse(open(name, stored), proofFields), basis = tuple(value.tuple as EpochRetryTuple), id = value.wrapId as string;
    if (value.stage !== 'staged-no-dispatch' || name !== proofName(id) || value.intentName !== intentName(basis)
      || !hex(value.wireDigest, 64)) invalid();
    current(); return deepFreeze({ v: 1, stage: 'staged-no-dispatch', tuple: basis, wrapId: id, wireDigest: value.wireDigest, intentName: value.intentName as string });
  };
  const seal = (name: string, value: Intent | Proof): string => {
    const text = JSON.stringify(value);
    if (text.length > EPOCH_RETRY_MAX_BYTES || wireBytes(text) > EPOCH_RETRY_MAX_BYTES) invalid();
    current(); const method = vault.seal; current(); const result = method.call(vault, name, text); current(); return result;
  };
  return {
    intentName, proofName, openIntent, openProof,
    sealCreated(value: EpochRetryTuple, wire: string): { intentName: string; proofName: string; meta: Record<string, string> } {
      current(); const basis = tuple(value), outer = outerOf(wire, basis.recipientDevice), intent = intentName(basis), proof = proofName(outer.id);
      const intentValue: Intent = { v: 1, tuple: basis, wrapId: outer.id, proofName: proof };
      const proofValue: Proof = { v: 1, stage: 'staged-no-dispatch', tuple: basis, wrapId: outer.id, wireDigest: wireDigest(wire), intentName: intent };
      const meta = { [intent]: seal(intent, intentValue), [proof]: seal(proof, proofValue) }; current();
      return { intentName: intent, proofName: proof, meta };
    },
    verifyExisting(value: EpochRetryTuple, args: { intent: string; proof: string; row: EventRow | undefined; queue: OutboxRow | undefined; barriers: readonly DeletedRow[] }): { event: VerifiedEvent; wire: string } {
      current(); const basis = tuple(value), name = intentName(basis);
      const { intent: intentText, proof: proofText, row, queue, barriers } = args;
      if (!row || !queue) invalid();
      // Own the checked wire and addressing before meta-vault callbacks; never return a later row getter's value.
      const { id, wire, author, kind, authored, imported, v, c } = row;
      const { id: queueId, type: queueType, ref: queueRef } = queue;
      if (kind !== 1059 || authored !== false || (imported !== undefined && imported !== false) || v !== null || c !== null
        || queueId !== outboxKeyOf({ type: 'event', ref: id }) || queueType !== 'event' || queueRef !== id) invalid();
      try { planOutboxV2(String(SCHEMA_VERSION), [queue]); } catch { invalid(); }
      if (barriers.length > 16384) invalid();
      for (let index = 0; index < barriers.length; index++) {
        const barrier = barriers[index]!;
        if (barrier.type === 'event' && [id, basis.head, basis.sourceBinding, basis.recipientBinding].includes(barrier.id)) invalid();
      }
      const intent = openIntent(name, intentText), proof = openProof(intent.proofName, proofText);
      if (JSON.stringify(intent.tuple) !== JSON.stringify(basis) || JSON.stringify(proof.tuple) !== JSON.stringify(basis)
        || proof.wrapId !== intent.wrapId || proof.intentName !== name || id !== intent.wrapId) invalid();
      const event = outerOf(wire, basis.recipientDevice);
      if (event.id !== id || event.pubkey !== author || wireDigest(wire) !== proof.wireDigest) invalid();
      current(); return { event, wire };
    },
  };
}
