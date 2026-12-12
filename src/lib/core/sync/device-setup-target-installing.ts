import { sha256 } from '@noble/hashes/sha2.js';
import { deepFreeze, equalBytes, fromUtf8, HEX32, HEX64, toHex, utf8 } from '../bytes';
import { isPlainObject } from '../facts/content';
import { captureDeviceSetupChain, extendDeviceSetupChain, verifyOwnedDeviceSetupChain, type DeviceSetupChain } from './device-setup-chain';
import { captureEpochConfig } from './epoch-fanout-metadata';
import { DEVICE_SETUP_OPEN_MAX_BYTES, type createDeviceSetupMetadata, type DeviceSetupIndex, type DeviceSetupProofSlot } from './device-setup-metadata';
import { captureDeviceSetupTargetChain } from './device-setup-target-chain';
import { captureDeviceSetupTargetPending, checkDeviceSetupTargetPendingIndex, type DeviceSetupTargetReservation } from './device-setup-target-pending';
import { prepareDeviceSetupMetadataWrite, type DeviceSetupReads, type DeviceSetupStoredJournal, type DeviceSetupStoredMetadata } from './device-setup-store';
import { wireBytes, wireDigest } from './record-wrap';

type Codec = Pick<ReturnType<typeof createDeviceSetupMetadata>, 'captureJournal' | 'captureIndex'>;
export class DeviceSetupTargetInstallingError extends Error {
  constructor(readonly reason: 'invalid-local-state' | 'scope-too-large') { super(reason); }
}
function invalid(): never { throw new DeviceSetupTargetInstallingError('invalid-local-state'); }
function large(): never { throw new DeviceSetupTargetInstallingError('scope-too-large'); }
const exact = (value: unknown, fields: readonly string[]): value is Record<string, unknown> => isPlainObject(value)
  && Object.keys(value).length === fields.length && fields.every(name => Object.hasOwn(value, name));
const byteLength = (bytes: Uint8Array): number => Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!.call(bytes) as number;

/** Retained intent only. Reopening signed chains and a metadata frontier never authorizes a
 * protected write: the owner must independently repeat the complete actual rooted/negative proof.
 * Completed state is deliberately unsupported by this installing-only reader. */
export function captureDeviceSetupTargetInstalling(args: {
  stored: DeviceSetupStoredJournal; expected: DeviceSetupTargetReservation; codec: Codec; check(): void;
}) {
  const current = args.check; current();
  const raw = captureEpochConfig(args.stored.journal, current);
  if (!exact(raw, ['v', 'purpose', 'person', 'device', 'ceremony', 'role', 'proofs', 'state']) || raw.role !== 'target'
    || typeof raw.ceremony !== 'string' || !HEX32.test(raw.ceremony)) invalid();
  const codec = args.codec, capture = codec.captureJournal; current(); const journal = capture.call(codec, raw.ceremony, 'target', raw); current();
  const state = journal.state;
  if (!exact(state, ['v', 'phase', 'sequence', 'profile', 'reservation', 'qr', 'hello', 'basis']) || state.phase !== 'installing'
    || !exact(state.basis, ['head', 'chainDigest', 'sourceBinding', 'recipientBinding', 'frontierDigest'])
    || !Object.values(state.basis).every(value => typeof value === 'string' && HEX64.test(value))) invalid();
  const basis = state.basis as Readonly<Record<'head' | 'chainDigest' | 'sourceBinding' | 'recipientBinding' | 'frontierDigest', string>>;
  if (journal.proofs.length !== 3 || journal.proofs.map(proof => proof.slot).join(',') !== 'chain,hello,inventory') invalid();
  const proofs = args.stored.proofs; current();
  if (!(proofs instanceof Map) || Object.getOwnPropertyDescriptor(Map.prototype, 'size')!.get!.call(proofs) !== 3) invalid();
  const hello = Map.prototype.get.call(proofs, 'hello') as unknown;
  const pending = captureDeviceSetupTargetPending({ stored: { journal: { ...journal, proofs: [journal.proofs[1]!], state: {
    v: state.v, phase: 'pending', sequence: state.sequence, profile: state.profile, reservation: state.reservation, qr: state.qr, hello: state.hello,
  } }, proofs: new Map([['hello', hello as Uint8Array]]) }, expected: args.expected, codec, check: current });
  const read = (slot: DeviceSetupProofSlot, maximum: number): unknown => {
    current(); const descriptor = journal.proofs.find(proof => proof.slot === slot)!;
    const supplied: unknown = Map.prototype.get.call(proofs, slot); current();
    if (!(supplied instanceof Uint8Array) || byteLength(supplied) !== descriptor.bytes) invalid();
    if (descriptor.bytes > maximum) large();
    const bytes = new Uint8Array(descriptor.bytes); Uint8Array.prototype.set.call(bytes, supplied);
    let digest: Uint8Array | null = null, encoded: Uint8Array | null = null;
    try {
      current(); digest = sha256(bytes); if (toHex(digest) !== descriptor.digest) invalid();
      let text: string; try { text = fromUtf8(bytes); } catch { return invalid(); }
      encoded = utf8(text); if (!equalBytes(encoded, bytes)) invalid();
      let value: unknown; try { value = JSON.parse(text); } catch { return invalid(); }
      if (JSON.stringify(value) !== text) invalid(); current(); return value;
    } finally { bytes.fill(0); digest?.fill(0); encoded?.fill(0); }
  };
  const wires = read('chain', DEVICE_SETUP_OPEN_MAX_BYTES);
  if (!Array.isArray(wires) || !wires.length || wires.length > 16384 || !wires.every(wire => typeof wire === 'string')) invalid();
  const selected = captureDeviceSetupChain(wires, pending.qr.anchor, pending.qr.familyId, current);
  const scannedHead = selected.events.findIndex(event => event.id === pending.qr.head); if (scannedHead < 0) invalid();
  // selected already freshly verified EVERY retained canonical signed wire.
  // At the exact scanned head, check the full QR pin against that private brand;
  // an interior prefix still follows the unchanged independent extension path.
  const chain = scannedHead === selected.events.length - 1
    ? verifyOwnedDeviceSetupChain(selected, pending.qr, current)
    : captureDeviceSetupTargetChain({ original: selected.wires.slice(0, scannedHead + 1), durable: selected.wires, qr: pending.qr, check: current });
  if (chain.pin.head !== basis.head || chain.pin.chainDigest !== basis.chainDigest || journal.proofs[0]!.revision !== basis.head) invalid();
  const inventory = read('inventory', 65536); if (!Array.isArray(inventory) || !inventory.length) invalid(); if (inventory.length > 512) large();
  const frontier: { vault: string; fp: string }[] = [], vaults = new Map<string, number>(), prefixes = new Map<string, string>(); let previous = '';
  for (const tuple of inventory) {
    current(); if (!Array.isArray(tuple) || tuple.length !== 2 || typeof tuple[0] !== 'string' || !HEX32.test(tuple[0]) || typeof tuple[1] !== 'string' || !HEX64.test(tuple[1])) invalid();
    const [vault, fp] = tuple as [string, string], id = vault + ':' + fp, prefix = vault + ':' + fp.slice(0, 8);
    if (id <= previous || prefixes.has(prefix) && prefixes.get(prefix) !== fp) invalid(); previous = id; prefixes.set(prefix, fp);
    const count = (vaults.get(vault) ?? 0) + 1; vaults.set(vault, count); if (vaults.size > 64 || count > 256) large(); frontier.push({ vault, fp });
  }
  const digest = wireDigest(JSON.stringify(['fathom-device-setup-root-frontier-v1', pending.qr.familyId, basis.head, journal.person, pending.qr.device, basis.sourceBinding, inventory]));
  if (digest !== basis.frontierDigest || journal.proofs[2]!.revision !== digest) invalid();
  current(); return deepFreeze({ journal, pending, chain, frontier, basis });
}

/** Same one-ceremony index; the installing journal supplies no completion/marker-clear claim. */
export function checkDeviceSetupTargetInstallingIndex(input: DeviceSetupIndex, installing: ReturnType<typeof captureDeviceSetupTargetInstalling>, codec: Codec, check: () => void): void {
  checkDeviceSetupTargetPendingIndex(input, installing.pending, codec, check);
}

/** Prepare an installing transition against this invocation's actual complete loaded namespace.
 * Keep the immutable hello chunks/index, and admit all new sealed chunks and the changed journal
 * through the same physical-read/whole-future-namespace budget. No commit or install grant. */
export function prepareDeviceSetupTargetInstalling(args: {
  loaded: DeviceSetupStoredMetadata; reads: DeviceSetupReads; expected: DeviceSetupTargetReservation;
  basis: { readonly chain: DeviceSetupChain; readonly sourceBinding: string; readonly recipientBinding: string;
    readonly frontier: readonly { readonly vault: string; readonly fp: string }[]; readonly digest: string };
  codec: ReturnType<typeof createDeviceSetupMetadata>; check(): void;
}) {
  const current = (): void => { args.check(); args.reads.check(); }; current(); const codec = args.codec; current();
  function method<K extends keyof typeof codec>(name: K): (typeof codec)[K] { current(); const value = codec[name]; current(); return value; }
  const loaded = args.loaded; current(); if (loaded.journals.length !== 1) invalid();
  const pending = captureDeviceSetupTargetPending({ stored: loaded.journals[0]!, expected: args.expected, codec, check: current });
  checkDeviceSetupTargetPendingIndex(loaded.index, pending, codec, current);
  const index = method('captureIndex').call(codec, loaded.index), fields = Object.getOwnPropertyDescriptors(args.basis); current();
  if (Object.getOwnPropertySymbols(args.basis).length || Object.keys(fields).length !== 5
    || !['chain', 'sourceBinding', 'recipientBinding', 'frontier', 'digest'].every(name => fields[name] && Object.hasOwn(fields[name], 'value'))) invalid();
  const chain = extendDeviceSetupChain(fields.chain!.value as DeviceSetupChain, [], current);
  const frontier = captureEpochConfig(fields.frontier!.value, current); if (!Array.isArray(frontier)) invalid();
  const tuples = frontier.map(root => { current(); if (!exact(root, ['vault', 'fp'])) invalid(); return [root.vault, root.fp]; });
  const basis = { head: chain.pin.head, chainDigest: chain.pin.chainDigest, sourceBinding: fields.sourceBinding!.value as unknown,
    recipientBinding: fields.recipientBinding!.value as unknown, frontierDigest: fields.digest!.value as unknown };
  if (!Object.values(basis).every(value => typeof value === 'string' && HEX64.test(value))) invalid();
  // Each already-admitted signed wire is bounded. Charge its individually escaped JSON string
  // before allocating an aggregate string/UTF8 buffer; the owned chain itself allows32MiB.
  let chainBytes = 2;
  for (let offset = 0; offset < chain.wires.length; offset++) {
    current(); chainBytes += (offset ? 1 : 0) + wireBytes(JSON.stringify(chain.wires[offset]!));
    if (chainBytes > DEVICE_SETUP_OPEN_MAX_BYTES) large();
  }
  const contents = { chain: utf8(JSON.stringify(chain.wires)), hello: utf8(JSON.stringify({ inner: pending.hello.innerWire, wire: pending.hello.wire })), inventory: utf8(JSON.stringify(tuples)) };
  try {
    const sealedChain = method('sealProof').call(codec, pending.journal.ceremony, 'target', 'chain', basis.head, contents.chain); current();
    const sealedInventory = method('sealProof').call(codec, pending.journal.ceremony, 'target', 'inventory', basis.frontierDigest as string, contents.inventory); current();
    const proofs = [sealedChain.proof, pending.journal.proofs[0]!, sealedInventory.proof];
    const journal = method('captureJournal').call(codec, pending.journal.ceremony, 'target', { ...pending.journal, proofs, state: { ...pending.state, phase: 'installing', basis } });
    const installing = captureDeviceSetupTargetInstalling({ stored: { journal, proofs: new Map(Object.entries(contents)) }, expected: args.expected, codec, check: current });
    checkDeviceSetupTargetInstallingIndex(index, installing, codec, current);
    const journalName = method('journalName').call(codec, journal.ceremony, 'target');
    const meta = { ...sealedChain.meta, ...sealedInventory.meta, [journalName]: method('sealJournal').call(codec, journal.ceremony, 'target', journal) }; current();
    const prepared = prepareDeviceSetupMetadataWrite({ loaded, index, journals: [journal], meta, reads: args.reads, codec });
    current(); return Object.freeze({ ...prepared, index, installing });
  } finally { for (const bytes of Object.values(contents)) bytes.fill(0); }
}
