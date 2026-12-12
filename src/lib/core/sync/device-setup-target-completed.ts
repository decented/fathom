import { sha256 } from '@noble/hashes/sha2.js';
import * as nip44 from 'nostr-tools/nip44';
import { deepFreeze, equalBytes, fromUtf8, HEX32, HEX64, toHex, utf8 } from '../bytes';
import { isPlainObject } from '../facts/content';
import { isCanonicalL } from '../facts/order';
import { META } from '../store/store';
import type { DeviceKey } from '../events/fact-event';
import { buildMetaLock, createMetaVault } from '../keys/meta-seal';
import { OpeningScope } from '../opening';
import type { Rng } from '../ports';
import type { createDeviceSetupMetadata, DeviceSetupIndex } from './device-setup-metadata';
import { prepareDeviceSetupMetadataWrite, type DeviceSetupReads, type DeviceSetupStoredJournal, type DeviceSetupStoredMetadata } from './device-setup-store';
import { captureEpochConfig } from './epoch-fanout-metadata';
import { captureDeviceSetupTargetInstalling, checkDeviceSetupTargetInstallingIndex } from './device-setup-target-installing';
import type { DeviceSetupTargetReservation } from './device-setup-target-pending';
import { assertRecordSender, wireBytes, wireDigest } from './record-wrap';
import { extendDeviceSetupChain, type DeviceSetupChain } from './device-setup-chain';

type Codec = Pick<ReturnType<typeof createDeviceSetupMetadata>, 'captureJournal' | 'captureIndex'>;
export class DeviceSetupTargetCompletedHeld extends Error {
  constructor() { super('Invalid target completion state'); }
}
function invalid(): never { throw new DeviceSetupTargetCompletedHeld(); }
const FLOOR_NAMES = [META.anchor, META.counter, META.familyId, META.highWater, META.metaLock, META.mode, META.records] as const;
const PURPOSE = 'same-person-adult-device-setup-completed-ordinary-proof';
const exact = (value: unknown, names: readonly string[]): value is Record<string, unknown> => isPlainObject(value)
  && Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
const byteLength = (value: Uint8Array): number => Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!.call(value) as number;

/** Stored completion integrity only, never ordinary-opening/marker-clear authority. A later
 * owner must independently authenticate actual protected bootstrap/context, every exact raw
 * floor, discoverable roots and ordinary proof under the actual profile/native writer. */
export function captureDeviceSetupTargetCompleted(args: {
  stored: DeviceSetupStoredJournal; expected: DeviceSetupTargetReservation; codec: Codec; check(): void;
}) {
  const current = args.check; current(); const raw = captureEpochConfig(args.stored.journal, current);
  if (!exact(raw, ['v', 'purpose', 'person', 'device', 'ceremony', 'role', 'proofs', 'state']) || raw.role !== 'target' || typeof raw.ceremony !== 'string' || !HEX32.test(raw.ceremony)) invalid();
  const codec = args.codec, capture = codec.captureJournal; current(); const journal = capture.call(codec, raw.ceremony, 'target', raw); current();
  const state = journal.state;
  if (!exact(state, ['v', 'phase', 'sequence', 'profile', 'reservation', 'qr', 'hello', 'basis', 'ordinary']) || state.phase !== 'completed'
    || !exact(state.ordinary, ['configsDigest', 'highWater', 'floorsDigest']) || typeof state.ordinary.configsDigest !== 'string' || !HEX64.test(state.ordinary.configsDigest)
    || typeof state.ordinary.highWater !== 'string' || !isCanonicalL(state.ordinary.highWater) || typeof state.ordinary.floorsDigest !== 'string' || !HEX64.test(state.ordinary.floorsDigest)) invalid();
  const ordinary = state.ordinary as { configsDigest: string; highWater: string; floorsDigest: string };
  if (journal.proofs.length !== 4 || journal.proofs.map(proof => proof.slot).join(',') !== 'chain,hello,inventory,ordinary-proof') invalid();
  const proofs = args.stored.proofs; current(); if (!(proofs instanceof Map) || Object.getOwnPropertyDescriptor(Map.prototype, 'size')!.get!.call(proofs) !== 4) invalid();
  const { ordinary: _ordinary, ...installingState } = state;
  const installing = captureDeviceSetupTargetInstalling({ stored: { journal: { ...journal, proofs: journal.proofs.slice(0, 3), state: { ...installingState, phase: 'installing' } },
    proofs: new Map(['chain', 'hello', 'inventory'].map(slot => [slot, Map.prototype.get.call(proofs, slot) as Uint8Array])) }, expected: args.expected, codec, check: current });
  const descriptor = journal.proofs[3]!, supplied: unknown = Map.prototype.get.call(proofs, 'ordinary-proof'); current();
  if (!(supplied instanceof Uint8Array) || byteLength(supplied) !== descriptor.bytes || descriptor.bytes > 65536) invalid();
  const bytes = new Uint8Array(descriptor.bytes); Uint8Array.prototype.set.call(bytes, supplied);
  let digest: Uint8Array | null = null, encoded: Uint8Array | null = null;
  try {
    current(); digest = sha256(bytes); if (toHex(digest) !== descriptor.digest) invalid();
    const text = fromUtf8(bytes); encoded = utf8(text); if (!equalBytes(encoded, bytes)) invalid();
    let proof: unknown; try { proof = JSON.parse(text); } catch { return invalid(); }
    if (JSON.stringify(proof) !== text || !exact(proof, ['v', 'purpose', 'profile', 'reservation', 'person', 'device', 'ceremony', 'basis', 'configsDigest', 'highWater', 'floors'])
      || proof.v !== 1 || proof.purpose !== PURPOSE || proof.profile !== installing.pending.state.profile || proof.reservation !== installing.pending.state.reservation
      || proof.person !== journal.person || proof.device !== journal.device || proof.ceremony !== journal.ceremony || JSON.stringify(proof.basis) !== JSON.stringify(installing.basis)
      || proof.configsDigest !== ordinary.configsDigest || proof.highWater !== ordinary.highWater || !Array.isArray(proof.floors) || proof.floors.length !== FLOOR_NAMES.length) invalid();
    const floors: { name: string; digest: string }[] = [];
    for (let index = 0; index < FLOOR_NAMES.length; index++) {
      current(); const tuple: unknown = proof.floors[index];
      if (!Array.isArray(tuple) || tuple.length !== 2 || tuple[0] !== FLOOR_NAMES[index] || typeof tuple[1] !== 'string' || !HEX64.test(tuple[1])) invalid();
      floors.push({ name: tuple[0] as string, digest: tuple[1] as string });
    }
    const floorsDigest = wireDigest(JSON.stringify(['fathom-device-setup-completed-floors-v1', proof.profile, proof.reservation, journal.person, journal.device, journal.ceremony, proof.floors]));
    if (floorsDigest !== ordinary.floorsDigest || descriptor.revision !== floorsDigest) invalid(); current();
    return deepFreeze({ journal, installing, ordinary, floors });
  } finally { bytes.fill(0); digest?.fill(0); encoded?.fill(0); }
}

export function checkDeviceSetupTargetCompletedIndex(input: DeviceSetupIndex, completed: ReturnType<typeof captureDeviceSetupTargetCompleted>, codec: Codec, check: () => void): void {
  checkDeviceSetupTargetInstallingIndex(input, completed.installing, codec, check);
}

/** Exact raw-floor integrity and ordinary seed semantics only, not completion authority. */
export function checkDeviceSetupTargetCompletedFloors(args: {
  completed: ReturnType<typeof captureDeviceSetupTargetCompleted>; floors: Readonly<Record<string, string>>;
  device: DeviceKey; metaKey: Uint8Array; check(): void;
}): void {
  const current = args.check, resources = new OpeningScope();
  const copy32 = (raw: Uint8Array): Uint8Array => {
    current(); if (!(raw instanceof Uint8Array) || byteLength(raw) !== 32) invalid();
    const owned = new Uint8Array(32); Uint8Array.prototype.set.call(owned, raw); resources.defer(() => { owned.fill(0); }); current(); return owned;
  };
  try {
    current(); const completed = args.completed, supplied = args.device; current(); const pubkey = supplied.pubkey; current(); const device = { pubkey, secretKey: copy32(supplied.secretKey) }, key = copy32(args.metaKey);
    if (device.pubkey !== completed.journal.device) invalid(); assertRecordSender(device); current();
    const fields = Object.getOwnPropertyDescriptors(args.floors); current();
    if (Object.getOwnPropertySymbols(args.floors).length || Object.keys(fields).length !== FLOOR_NAMES.length) invalid();
    const floors: Record<string, string> = Object.create(null); let bytes = 0;
    for (const expected of completed.floors) {
      current(); const property = fields[expected.name]; if (!property || !Object.hasOwn(property, 'value') || !property.enumerable || typeof property.value !== 'string') invalid();
      const value = property.value as string; if (value.length > 12 * 1024 * 1024 || (bytes += wireBytes(value)) > 32 * 1024 * 1024 || wireDigest(value) !== expected.digest) invalid(); floors[expected.name] = value;
    }
    const vault = createMetaVault(key, null); resources.defer(() => vault.wipe());
    const chain = completed.installing.chain;
    if (vault.open(META.anchor, floors[META.anchor]!) !== chain.pin.anchor || vault.open(META.familyId, floors[META.familyId]!) !== chain.pin.familyId
      || vault.open(META.records, floors[META.records]!) !== JSON.stringify(chain.wires) || floors[META.counter] !== '0' || floors[META.mode] !== '2' || floors[META.highWater] !== completed.ordinary.highWater) invalid();
    if (floors[META.metaLock]!.length > 4096) invalid(); const lock: unknown = JSON.parse(floors[META.metaLock]!);
    if (!exact(lock, ['v', 'from', 'ct']) || lock.v !== 1 || lock.from !== device.pubkey || typeof lock.ct !== 'string') invalid();
    const conversation = nip44.getConversationKey(device.secretKey, completed.journal.person); resources.defer(() => { conversation.fill(0); }); current();
    if (nip44.decrypt(lock.ct, conversation) !== JSON.stringify({ v: 1, type: 'meta', key: toHex(key) })) invalid(); current();
  } finally { resources.cancel(); }
}

/** Proposal only. Caller must independently own current actual installing/bootstrap/profile
 * authority and full rooted/ordinary trials, then re-prove AFTER all sealing callbacks and
 * actual key-port cleanup before an atomic native floor+proof+journal commit. No write here. */
export function prepareDeviceSetupTargetCompleted(args: {
  loaded: DeviceSetupStoredMetadata; reads: DeviceSetupReads; expected: DeviceSetupTargetReservation;
  ordinary: { chain: DeviceSetupChain; recipientBinding: string; configsDigest: string; highWater: string };
  device: DeviceKey; metaKey: Uint8Array; rng: Rng; codec: ReturnType<typeof createDeviceSetupMetadata>; check(): void;
}) {
  const resources = new OpeningScope(), current = (): void => { args.check(); args.reads.check(); };
  const own = (bytes: Uint8Array): Uint8Array => { resources.defer(() => { bytes.fill(0); }); return bytes; };
  const copy32 = (raw: Uint8Array): Uint8Array => {
    current(); if (!(raw instanceof Uint8Array) || byteLength(raw) !== 32) invalid(); const copy = own(new Uint8Array(32)); Uint8Array.prototype.set.call(copy, raw); current(); return copy;
  };
  try {
    current(); const codec = args.codec, loaded = args.loaded; current(); if (loaded.journals.length !== 1) invalid();
    const installing = captureDeviceSetupTargetInstalling({ stored: loaded.journals[0]!, expected: args.expected, codec, check: current });
    checkDeviceSetupTargetInstallingIndex(loaded.index, installing, codec, current);
    const fields = Object.getOwnPropertyDescriptors(args.ordinary); current();
    if (Object.getOwnPropertySymbols(args.ordinary).length || Object.keys(fields).length !== 4 || !['chain', 'recipientBinding', 'configsDigest', 'highWater'].every(name => fields[name] && Object.hasOwn(fields[name], 'value'))) invalid();
    const chain = extendDeviceSetupChain(fields.chain!.value as DeviceSetupChain, [], current), binding: unknown = fields.recipientBinding!.value, configsDigest: unknown = fields.configsDigest!.value, highWater: unknown = fields.highWater!.value;
    if (JSON.stringify(chain.wires) !== JSON.stringify(installing.chain.wires) || binding !== installing.basis.recipientBinding || typeof configsDigest !== 'string' || !HEX64.test(configsDigest)
      || typeof highWater !== 'string' || !isCanonicalL(highWater)) invalid();
    const source = args.device; current(); const pubkey = source.pubkey; current(); const device = { pubkey, secretKey: copy32(source.secretKey) }, key = copy32(args.metaKey);
    if (device.pubkey !== installing.journal.device) invalid(); assertRecordSender(device); current();
    const provider = args.rng; current(); const rng: Rng = { bytes(size) {
      current(); const draw = provider.bytes; current(); const raw = draw.call(provider, size);
      try { if (!(raw instanceof Uint8Array) || byteLength(raw) !== size) invalid(); const bytes = own(new Uint8Array(size)); Uint8Array.prototype.set.call(bytes, raw); current(); return bytes; }
      finally { if (raw instanceof Uint8Array) { try { Uint8Array.prototype.fill.call(raw, 0); } catch { /* detached nonce */ } } }
    } };
    const vault = createMetaVault(key, rng); resources.defer(() => vault.wipe());
    const floors: Readonly<Record<string, string>> = Object.freeze({
      [META.anchor]: vault.seal(META.anchor, chain.pin.anchor), [META.counter]: '0', [META.familyId]: vault.seal(META.familyId, chain.pin.familyId), [META.highWater]: highWater,
      [META.metaLock]: buildMetaLock({ device, person: installing.journal.person, key, rng }), [META.mode]: '2', [META.records]: vault.seal(META.records, JSON.stringify(chain.wires)),
    }); current();
    const floorDigests = FLOOR_NAMES.map(name => [name, wireDigest(floors[name]!)]);
    const floorsDigest = wireDigest(JSON.stringify(['fathom-device-setup-completed-floors-v1', installing.pending.state.profile, installing.pending.state.reservation, installing.journal.person, installing.journal.device, installing.journal.ceremony, floorDigests]));
    const content = own(utf8(JSON.stringify({ v: 1, purpose: PURPOSE, profile: installing.pending.state.profile, reservation: installing.pending.state.reservation,
      person: installing.journal.person, device: installing.journal.device, ceremony: installing.journal.ceremony, basis: installing.basis, configsDigest, highWater, floors: floorDigests })));
    const sealProof = codec.sealProof; current(); const proof = sealProof.call(codec, installing.journal.ceremony, 'target', 'ordinary-proof', floorsDigest, content); current();
    const capture = codec.captureJournal; current(); const journal = capture.call(codec, installing.journal.ceremony, 'target', { ...installing.journal, proofs: [...installing.journal.proofs, proof.proof],
      state: { ...installing.journal.state, phase: 'completed', ordinary: { configsDigest, highWater, floorsDigest } } }); current();
    const completed = captureDeviceSetupTargetCompleted({ stored: { journal, proofs: new Map([...loaded.journals[0]!.proofs, ['ordinary-proof', content]]) }, expected: args.expected, codec, check: current });
    checkDeviceSetupTargetCompletedIndex(loaded.index, completed, codec, current);
    checkDeviceSetupTargetCompletedFloors({ completed, floors, device, metaKey: key, check: current });
    const journalName = codec.journalName; current(); const name = journalName.call(codec, journal.ceremony, 'target'); current(); const sealJournal = codec.sealJournal; current();
    const meta = { ...proof.meta, [name]: sealJournal.call(codec, journal.ceremony, 'target', journal) }; current();
    // The actual loaded codec and the independently owned ordinary-floor key must agree.
    // A caller cannot prepare ordinary floors under a different meta key from its journal.
    if (vault.open(name, meta[name]!) !== JSON.stringify(journal)) invalid(); current();
    const prepared = prepareDeviceSetupMetadataWrite({ loaded, index: loaded.index, journals: [journal], meta, reads: args.reads, codec }); current();
    const writeMeta: Record<string, string> = Object.create(null);
    for (const [name, value] of Object.entries(prepared.meta)) { current(); if (typeof value !== 'string') invalid(); writeMeta[name] = value; }
    Object.assign(writeMeta, floors); current();
    return Object.freeze({ prepared, completed, floors, writeMeta: Object.freeze(writeMeta) });
  } finally { resources.cancel(); }
}
