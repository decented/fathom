import { hkdf } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { deepFreeze, fromBase64, HEX32, HEX64, toBase64, toHex, utf8 } from '../bytes';
import type { DeviceKey } from '../events/fact-event';
import { isPlainObject } from '../facts/content';
import { DEVICE_SETUP_INDEX_META_NAME, DEVICE_SETUP_JOURNAL_META_PREFIX, DEVICE_SETUP_PROOF_META_PREFIX, type MetaVault } from '../keys/meta-seal';
import type { OpeningScope } from '../opening';
import { captureEpochConfig } from './epoch-fanout-metadata';
import { assertRecordSender, wireBytes } from './record-wrap';

export const DEVICE_SETUP_ENTRY_MAX_BYTES = 65536;
export const DEVICE_SETUP_ENTRY_MAX_SEALED_CHARS = 87423;
export const DEVICE_SETUP_OPEN_MAX_BYTES = 8 * 1024 * 1024;
export const DEVICE_SETUP_PROOF_CHUNK_BYTES = 48000;
export const DEVICE_SETUP_MAX_PROOF_CHUNKS = 192;
export type DeviceSetupRole = 'source' | 'target';
export type DeviceSetupProofSlot = 'chain' | 'hello' | 'extensions' | 'inventory' | 'directory' | 'received' | 'ordinary-proof';
const SLOTS: readonly string[] = ['chain', 'hello', 'extensions', 'inventory', 'directory', 'received', 'ordinary-proof'];
const PURPOSE = 'same-person-adult-device-setup';

export class DeviceSetupMetadataError extends Error {
  constructor(readonly reason: 'invalid-local-state' | 'scope-too-large') { super('device setup metadata: ' + reason); }
}
function fail(reason: DeviceSetupMetadataError['reason'] = 'invalid-local-state'): never { throw new DeviceSetupMetadataError(reason); }
const hex = (value: unknown, size: 32 | 64): value is string => typeof value === 'string' && value.length === size && (size === 32 ? HEX32 : HEX64).test(value);
const integer = (value: unknown, minimum: number): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum;
const role = (value: unknown): value is DeviceSetupRole => value === 'source' || value === 'target';
const exact = (value: unknown, fields: readonly string[]): value is Record<string, unknown> => isPlainObject(value)
  && Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
function wipe(bytes: Uint8Array): void { try { Uint8Array.prototype.fill.call(bytes, 0); } catch { /* detached owned buffer */ } }
function freezeJson(value: unknown): void {
  if (value === null || typeof value !== 'object') return;
  for (const child of Object.values(value)) freezeJson(child);
  Object.freeze(value);
}

export interface DeviceSetupIndex {
  readonly v: 1; readonly purpose: typeof PURPOSE; readonly person: string; readonly device: string;
  readonly sequence: number; readonly highWater: number;
  readonly entries: readonly { readonly id: string; readonly role: DeviceSetupRole }[];
}
export interface DeviceSetupProofDescriptor {
  readonly slot: DeviceSetupProofSlot; readonly revision: string; readonly digest: string;
  readonly bytes: number; readonly chunks: number;
}
/** Storage links only. The role owner must validate its exact state schema and legal phase transitions. */
export interface DeviceSetupJournal {
  readonly v: 1; readonly purpose: typeof PURPOSE; readonly person: string; readonly device: string;
  readonly ceremony: string; readonly role: DeviceSetupRole;
  readonly proofs: readonly DeviceSetupProofDescriptor[]; readonly state: Readonly<Record<string, unknown>>;
}

/** Local codec only. A valid sealed index/proof grants no confirmation, binding, keys or dispatch. */
export function createDeviceSetupMetadata(args: { device: DeviceKey; person: string; vault: MetaVault; scope: OpeningScope; check(): void }) {
  const { scope, vault, person } = args;
  let namingKey: Uint8Array | null = null, codeKey: Uint8Array | null = null, retired = false;
  const retire = (): void => { retired = true; if (namingKey) wipe(namingKey); if (codeKey) wipe(codeKey); namingKey = codeKey = null; };
  const current = (): void => {
    try { scope.check(); if (retired) fail(); args.check(); scope.check(); }
    catch (error) { retire(); throw error; }
  };
  scope.check();
  const device = args.device.pubkey, held = args.device.secretKey;
  if (!hex(person, 64) || !hex(device, 64) || person === device || !(held instanceof Uint8Array) || held.length !== 32) fail();
  const secret = new Uint8Array(held), release = scope.defer(() => wipe(secret)); scope.defer(retire);
  const salt = utf8('fathom-adult-device-setup-v1'), nameInfo = utf8('opaque-local-metadata-names'), codeInfo = utf8('fresh-source-code');
  try {
    current(); try { assertRecordSender({ pubkey: device, secretKey: secret }); } catch { fail(); }
    namingKey = hkdf(sha256, secret, salt, nameInfo, 32); codeKey = hkdf(sha256, secret, salt, codeInfo, 32); current();
  } finally { wipe(secret); release(); wipe(salt); wipe(nameInfo); wipe(codeInfo); }

  const mac = (key: Uint8Array | null, basis: unknown): string => {
    current(); if (!key) fail();
    const bytes = utf8(JSON.stringify(basis)); let digest: Uint8Array | null = null;
    try { digest = hmac(sha256, key, bytes); const value = toHex(digest); current(); return value; }
    finally { wipe(bytes); if (digest) wipe(digest); }
  };
  const context = (id: string, side: DeviceSetupRole): void => { current(); if (!hex(id, 32) || !role(side)) fail(); };
  const journalName = (id: string, side: DeviceSetupRole): string => {
    context(id, side); return DEVICE_SETUP_JOURNAL_META_PREFIX + mac(namingKey, ['journal', person, device, side, id]);
  };
  const descriptor = (input: unknown): DeviceSetupProofDescriptor => {
    current(); const value = captureEpochConfig(input, current);
    if (!exact(value, ['slot', 'revision', 'digest', 'bytes', 'chunks']) || typeof value.slot !== 'string' || !SLOTS.includes(value.slot)
      || !hex(value.revision, 64) || !hex(value.digest, 64) || !integer(value.bytes, 1) || !integer(value.chunks, 1)) fail();
    if (value.bytes > DEVICE_SETUP_OPEN_MAX_BYTES || value.chunks > DEVICE_SETUP_MAX_PROOF_CHUNKS) fail('scope-too-large');
    if (value.chunks !== Math.ceil(value.bytes / DEVICE_SETUP_PROOF_CHUNK_BYTES)) fail();
    return deepFreeze({ slot: value.slot as DeviceSetupProofSlot, revision: value.revision, digest: value.digest, bytes: value.bytes, chunks: value.chunks });
  };
  const proofName = (id: string, side: DeviceSetupRole, proof: DeviceSetupProofDescriptor, index: number): string => {
    context(id, side); const d = descriptor(proof);
    if (!integer(index, 0) || index >= d.chunks) fail();
    return DEVICE_SETUP_PROOF_META_PREFIX + mac(namingKey, ['proof', person, device, side, id, d.slot, d.revision, d.digest, index]);
  };
  const openText = (name: string, stored: string, charge: (bytes: number) => void = () => {}): string => {
    current(); if (typeof stored !== 'string' || stored.length > DEVICE_SETUP_ENTRY_MAX_SEALED_CHARS) fail('scope-too-large');
    const method = vault.open; current(); const text = method.call(vault, name, stored); current();
    if (text.length > DEVICE_SETUP_ENTRY_MAX_BYTES) fail('scope-too-large');
    const bytes = wireBytes(text); if (bytes > DEVICE_SETUP_ENTRY_MAX_BYTES) fail('scope-too-large');
    charge(bytes); current();
    return text;
  };
  const sealText = (name: string, value: unknown): string => {
    const text = JSON.stringify(value); current();
    if (text.length > DEVICE_SETUP_ENTRY_MAX_BYTES || wireBytes(text) > DEVICE_SETUP_ENTRY_MAX_BYTES) fail('scope-too-large');
    const method = vault.seal; current(); const sealed = method.call(vault, name, text); current(); return sealed;
  };
  const indexOf = (input: unknown): DeviceSetupIndex => {
    current(); const value = captureEpochConfig(input, current);
    if (!exact(value, ['v', 'purpose', 'person', 'device', 'sequence', 'highWater', 'entries']) || value.v !== 1 || value.purpose !== PURPOSE
      || value.person !== person || value.device !== device || !integer(value.sequence, 0) || !integer(value.highWater, 0) || !Array.isArray(value.entries)) fail();
    if (value.entries.length > 64) fail('scope-too-large');
    const entries: { id: string; role: DeviceSetupRole }[] = [];
    for (const entry of value.entries) {
      current();
      if (!exact(entry, ['id', 'role']) || !hex(entry.id, 32) || !role(entry.role) || entries.length && entries.at(-1)!.id >= entry.id) fail();
      entries.push({ id: entry.id, role: entry.role });
    }
    return deepFreeze({ v: 1, purpose: PURPOSE, person, device, sequence: value.sequence, highWater: value.highWater, entries });
  };
  const journalOf = (id: string, side: DeviceSetupRole, input: unknown): DeviceSetupJournal => {
    context(id, side); const value = captureEpochConfig(input, current);
    if (!exact(value, ['v', 'purpose', 'person', 'device', 'ceremony', 'role', 'proofs', 'state']) || value.v !== 1
      || value.purpose !== PURPOSE || value.person !== person || value.device !== device || value.ceremony !== id || value.role !== side
      || !Array.isArray(value.proofs) || !isPlainObject(value.state)) fail();
    if (value.proofs.length > SLOTS.length) fail('scope-too-large');
    const proofs: DeviceSetupProofDescriptor[] = [];
    for (const raw of value.proofs) {
      const proof = descriptor(raw);
      if (proofs.length && proofs.at(-1)!.slot >= proof.slot) fail();
      proofs.push(proof);
    }
    freezeJson(value.state);
    return deepFreeze({ v: 1, purpose: PURPOSE, person, device, ceremony: id, role: side, proofs, state: value.state });
  };

  const codec = {
    journalName, proofName, descriptor, captureJournal: journalOf,
    emptyIndex(): DeviceSetupIndex { current(); return indexOf({ v: 1, purpose: PURPOSE, person, device, sequence: 0, highWater: 0, entries: [] }); },
    captureIndex: indexOf,
    sealIndex(index: DeviceSetupIndex): string { return sealText(DEVICE_SETUP_INDEX_META_NAME, indexOf(index)); },
    openIndex(stored: string, charge?: (bytes: number) => void): DeviceSetupIndex {
      const text = openText(DEVICE_SETUP_INDEX_META_NAME, stored, charge); let value: unknown;
      try { value = JSON.parse(text); } catch { fail(); }
      const index = indexOf(value); if (JSON.stringify(index) !== text) fail(); current(); return index;
    },
    sealJournal(id: string, side: DeviceSetupRole, journal: DeviceSetupJournal): string {
      const owned = journalOf(id, side, journal); return sealText(journalName(id, side), owned);
    },
    openJournal(id: string, side: DeviceSetupRole, stored: string, charge?: (bytes: number) => void): DeviceSetupJournal {
      const text = openText(journalName(id, side), stored, charge); let value: unknown;
      try { value = JSON.parse(text); } catch { fail(); }
      const journal = journalOf(id, side, value); if (JSON.stringify(journal) !== text) fail(); current(); return journal;
    },
    /** Counter reservation/durability and retained-code collision checks belong to the source owner. */
    code(sequence: number, nonce: Uint8Array): string {
      current(); if (!integer(sequence, 1) || !(nonce instanceof Uint8Array) || nonce.length !== 16) fail();
      const owned = new Uint8Array(nonce);
      try { return mac(codeKey, ['source-code', person, device, sequence, toHex(owned)]).slice(0, 32); }
      finally { wipe(owned); }
    },
    prepareProof(id: string, side: DeviceSetupRole, slot: DeviceSetupProofSlot, revision: string, bytes: Uint8Array): DeviceSetupProofDescriptor {
      context(id, side);
      if (!(bytes instanceof Uint8Array) || !bytes.length) fail();
      if (bytes.length > DEVICE_SETUP_OPEN_MAX_BYTES) fail('scope-too-large');
      const owned = new Uint8Array(bytes); let digest: Uint8Array | null = null;
      try { digest = sha256(owned); current(); return descriptor({ slot, revision, digest: toHex(digest), bytes: owned.length, chunks: Math.ceil(owned.length / DEVICE_SETUP_PROOF_CHUNK_BYTES) }); }
      finally { wipe(owned); if (digest) wipe(digest); }
    },
    sealChunk(id: string, side: DeviceSetupRole, proof: DeviceSetupProofDescriptor, index: number, bytes: Uint8Array): { name: string; sealed: string } {
      const d = descriptor(proof), name = proofName(id, side, d, index), offset = index * DEVICE_SETUP_PROOF_CHUNK_BYTES;
      const size = Math.min(DEVICE_SETUP_PROOF_CHUNK_BYTES, d.bytes - offset);
      if (!(bytes instanceof Uint8Array) || bytes.length !== size) fail();
      const owned = new Uint8Array(bytes);
      try {
        const value = { v: 1, purpose: PURPOSE, person, device, ceremony: id, role: side, slot: d.slot, revision: d.revision,
          digest: d.digest, totalBytes: d.bytes, count: d.chunks, index, offset, data: toBase64(owned) };
        return { name, sealed: sealText(name, value) };
      } finally { wipe(owned); }
    },
    /** Own the full proof before any vault callback, so every sealed chunk matches the same digest. */
    sealProof(id: string, side: DeviceSetupRole, slot: DeviceSetupProofSlot, revision: string, bytes: Uint8Array): { proof: DeviceSetupProofDescriptor; meta: Readonly<Record<string, string>> } {
      context(id, side);
      if (!(bytes instanceof Uint8Array) || !bytes.length) fail();
      if (bytes.length > DEVICE_SETUP_OPEN_MAX_BYTES) fail('scope-too-large');
      const owned = new Uint8Array(bytes);
      try {
        const proof = codec.prepareProof(id, side, slot, revision, owned), meta: Record<string, string> = Object.create(null);
        for (let index = 0; index < proof.chunks; index++) {
          const chunk = codec.sealChunk(id, side, proof, index, owned.subarray(index * DEVICE_SETUP_PROOF_CHUNK_BYTES, (index + 1) * DEVICE_SETUP_PROOF_CHUNK_BYTES));
          meta[chunk.name] = chunk.sealed;
        }
        current(); return Object.freeze({ proof, meta: Object.freeze(meta) });
      } finally { wipe(owned); }
    },
    openChunk(id: string, side: DeviceSetupRole, proof: DeviceSetupProofDescriptor, index: number, stored: string, charge?: (bytes: number) => void): Uint8Array {
      const d = descriptor(proof), name = proofName(id, side, d, index), text = openText(name, stored, charge);
      let value: unknown;
      try { value = JSON.parse(text); } catch { fail(); }
      if (JSON.stringify(value) !== text) fail();
      if (!exact(value, ['v', 'purpose', 'person', 'device', 'ceremony', 'role', 'slot', 'revision', 'digest', 'totalBytes', 'count', 'index', 'offset', 'data'])
        || value.v !== 1 || value.purpose !== PURPOSE || value.person !== person || value.device !== device || value.ceremony !== id || value.role !== side
        || value.slot !== d.slot || value.revision !== d.revision || value.digest !== d.digest || value.totalBytes !== d.bytes || value.count !== d.chunks
        || value.index !== index || value.offset !== index * DEVICE_SETUP_PROOF_CHUNK_BYTES || typeof value.data !== 'string') fail();
      let bytes: Uint8Array;
      try { bytes = fromBase64(value.data); } catch { fail(); }
      const release = scope.defer(() => wipe(bytes));
      try {
        if (bytes.length !== Math.min(DEVICE_SETUP_PROOF_CHUNK_BYTES, d.bytes - value.offset) || toBase64(bytes) !== value.data) fail();
        current(); return bytes;
      } catch (error) { wipe(bytes); release(); throw error; }
    },
    joinProof(proof: DeviceSetupProofDescriptor, parts: readonly Uint8Array[]): Uint8Array {
      const d = descriptor(proof); current();
      if (!Array.isArray(parts) || parts.length !== d.chunks) fail();
      const copies: Uint8Array[] = [];
      let joined: Uint8Array | null = null, digest: Uint8Array | null = null;
      try {
        // Validate every occurrence and own every input before allocating the aggregate output.
        let total = 0;
        for (let index = 0; index < d.chunks; index++) {
          current(); const part = parts[index]; current();
          if (!(part instanceof Uint8Array) || part.length !== Math.min(DEVICE_SETUP_PROOF_CHUNK_BYTES, d.bytes - total)) fail();
          copies.push(new Uint8Array(part)); total += part.length;
        }
        if (total !== d.bytes || parts.length !== d.chunks) fail();
        joined = new Uint8Array(total); let offset = 0;
        for (const copy of copies) { joined.set(copy, offset); offset += copy.length; }
        digest = sha256(joined); current(); if (toHex(digest) !== d.digest) fail();
        const result = joined; scope.defer(() => wipe(result)); current(); joined = null; return result;
      } finally { for (const copy of copies) wipe(copy); if (joined) wipe(joined); if (digest) wipe(digest); }
    },
  };
  return Object.freeze(codec);
}
