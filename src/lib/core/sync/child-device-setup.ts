import { removalNamedDevices, signerOnlyDevices } from '../bindings/signer-only';
import { HEX32, HEX64, toHex } from '../bytes';
import { verifySignedEvent, type VerifiedEvent } from '../events/event';
import type { DeviceKey } from '../events/fact-event';
import { oneKey, openFact, type KeyLookup, type OpenResult } from '../events/seal';
import { parseWire, wireJson } from '../events/wire';
import type { TierName } from '../facts/authority';
import { isPlainObject } from '../facts/content';
import type { ChildMember, FamilyRecord, VaultEntry } from '../family/record';
import { firstEpoch, parseVaultConfig, tierNameOf } from '../keys/ring-metadata';
import { parseEpochId } from '../keys/vault';
import { firstRoot } from '../model/first-root';
import { buildLedger, type Ledger } from '../model/ledger';
import { buildModel } from '../model/model';
import type { OpeningScope } from '../opening';
import type { Snapshot } from '../pipeline/rebuild';
import type { Clock, Rng } from '../ports';
import { extendDeviceSetupChain, verifyDeviceSetupChain, type DeviceSetupChain } from './device-setup-chain';
import { buildDeviceSetupIndexWires } from './device-setup-index';
import { DeviceRecordEnvelopeError, openDeviceRecordEnvelope } from './device-record-envelope';
import { openDeviceEpochEnvelope } from './device-epoch-envelope';
import { EPOCH_DELIVERY_MAX_KEYS } from './device-epoch-envelope';
import type { DeviceSetupQr } from './device-setup-qr';
import type { SourceEpochInventory } from './epoch-fanout-inventory';
import { chooseEpochs, neverLeftOut } from './epoch-choice';
import { buildEpochTrialLedger, liveEpochBinding } from './epoch-trial';
import { buildEpochWrap } from './epoch-wrap';
import { buildRecordWrap, wireDigest } from './record-wrap';

// A child's device set up by a guardian's camera over relays (spec 01 §7, 02 §3, 04 §5, 06 §5 (a) and (e), 06 §6; M4 task 10).
//
// The guardian's full profile (a root holder of the child's vault, with a guardian link from the child) shows a child set-up code: the same fields as the
// adult code (02 §3), type `fathom-child-device-setup`, `person` the child and `device` the guardian's device. The child's new device scans it, makes its
// device key and sends the same hello (06 §5 (a)); both screens show the check words; the guardian confirms; the guardian's device writes the child's
// `device` fact in the child's vault (`own`, 06 §4) and sends the setup data over the code's relays like an adult's packet (02 §3 "The setup data over
// relays"): the facts the install needs (the `device` and `batch` facts of the child's `own` tier and of the guardian's own `family` tier), the family record
// chain as envelopes to the new device key, and epoch keys (never a root, never `keepers` or `private`): every epoch of the child's `own` tier and of the
// guardian's own `family` tier, then the index. The new device proves the packet (`proveChildDeviceSetup`) before it keeps anything.
//
// This module is pure: the session (source) and the set-up screens (target) own keys, storage and transport.

export type ChildDeviceSetupRefusal =
  | 'not-mode2' | 'not-a-guardian' | 'not-a-child' | 'no-link' | 'sender-not-bound' | 'no-root' | 'missing-keys'
  | 'invalid-packet' | 'unsupported-scope' | 'key-conflict' | 'recipient-not-bound' | 'chain' | 'scope-too-large';
export class ChildDeviceSetupError extends Error {
  constructor(readonly reason: ChildDeviceSetupRefusal) { super('child device setup: ' + reason); }
}
function fail(reason: ChildDeviceSetupRefusal): never { throw new ChildDeviceSetupError(reason); }

/** What a guardian's device needs to set up a device for `child` (spec 01 §7, 02 §2 "A child: a guardian's bound root-holder device"). */
export interface ChildSetupSource {
  readonly record: FamilyRecord;
  readonly child: ChildMember;
  /** The child's vault and its `own` tier (the tier the child's `device` fact goes in, 06 §4). */
  readonly vault: VaultEntry;
  readonly own: string;
  /** The guardian's own vault and its `family` tier (the guardian's device's binding is there). */
  readonly guardianVault: VaultEntry;
  readonly family: string;
  /** The guardian's device's live binding fact. */
  readonly binding: string;
}

/** Admission on the guardian's device: mode 2; this person a guardian with a link from the child; this device bound, live, to them. The caller checks it
 * holds the child's current root (a root holder, 04 §4). */
export function childSetupSource(snapshot: Snapshot, person: string, device: string, child: string): ChildSetupSource {
  const record = snapshot.ledger.record;
  if (record.storage.mode !== 2 || record.storage.relays.length === 0) fail('not-mode2');
  if (!record.guardians.some((member) => member.pubkey === person)) fail('not-a-guardian');
  const member = record.children.find((value) => value.pubkey === child);
  if (!member) fail('not-a-child');
  // A guardian's device sets up a child's device only with the child's link to that guardian (01 §5): the same link that lets it confirm the child's work.
  if (!member.links.some((link) => link.guardian === person)) fail('no-link');
  const vaults = record.vaults.filter((value) => value.pubkey === child), own = vaults[0]?.tiers['own'];
  const guardianVaults = record.vaults.filter((value) => value.pubkey === person), family = guardianVaults[0]?.tiers['family'];
  if (vaults.length !== 1 || guardianVaults.length !== 1 || !own || !family) fail('not-a-child');
  const binding = liveEpochBinding(snapshot.ledger, device, person);
  if (!binding) fail('sender-not-bound');
  const fact = snapshot.ledger.facts.get(binding.bindingFactId);
  if (!fact || fact.vaultOwner !== person || fact.tierId !== family || fact.tierName !== 'family') fail('sender-not-bound');
  return { record, child: member, vault: vaults[0]!, own, guardianVault: guardianVaults[0]!, family, binding: binding.bindingFactId };
}

/** Every epoch id this device knows for a tier (spec 04 §5 "all past epochs"): each root's first epoch, the vault config's list, and every accepted fact's. `first`: the current one and the first of
 * each root, which are never left out where there are too many. */
export function childSetupEpochs(snapshot: Snapshot, configs: ReadonlyMap<string, unknown>, entry: VaultEntry, tierId: string): { epochs: string[]; first: string[] } {
  const epochs = new Set<string>([firstEpoch(entry.rootFp)]);
  const config = parseVaultConfig(configs.get(entry.vaultId), entry.vaultId, new Set(Object.values(entry.tiers)), { HEX64, isPlainObject, parseEpochId });
  for (const fp of config?.roots ?? []) epochs.add(firstEpoch(fp));
  for (const value of config?.epochs.get(tierId) ?? []) epochs.add(value.id);
  for (const fact of snapshot.ledger.facts.values()) if (fact.tierId === tierId && parseEpochId(fact.epochId)) epochs.add(fact.epochId);
  return { epochs: [...epochs].sort(epochOrder), first: neverLeftOut(entry, config, tierId) };
}
const epochOrder = (a: string, b: string): number => parseEpochId(a)!.n - parseEpochId(b)!.n || (a < b ? -1 : a > b ? 1 : 0);

/** One tier's keys as epoch deliveries to the new device: chunks of at most 64 keys, each led by `proof` (the epoch the receiver opens a binding with). `epochs`
 * in the result are the ids actually put into the wraps, in epoch order: an epoch this device has no key for is left out. */
function epochWraps(args: {
  ledger: Ledger; vault: string; tier: string; epochs: readonly string[]; first: readonly string[]; proof: string; keyFor: KeyLookup; device: DeviceKey; recipient: string; binding: string;
  rng: Rng; clock: Clock; scope: OpeningScope; check(): void;
}): { wires: string[]; epochs: string[] } {
  const keys = new Map<string, Uint8Array>();
  try {
    // Those there is a key for, and of them no more than a device takes: the others are left out in a set order (04 §5).
    const known: string[] = [];
    for (const epoch of new Set([args.proof, ...args.epochs])) {
      const key = args.keyFor(args.tier, epoch); key?.fill(0);
      if (key !== null) known.push(epoch); else if (epoch === args.proof) fail('missing-keys');
    }
    const has = new Set(known);
    for (const epoch of chooseEpochs(args.ledger, args.tier, known, [args.proof, ...args.first.filter((id) => has.has(id))]).epochs.sort((a, b) => Number(b === args.proof) - Number(a === args.proof) || epochOrder(a, b))) {
      const key = oneKey(args.keyFor, args.tier, epoch, firstRoot(args.ledger, args.tier, epoch)); if (key === null) fail('missing-keys');
      keys.set(epoch, key);
    }
    const rest = [...keys.keys()].filter((epoch) => epoch !== args.proof), chunks: string[][] = [];
    for (let offset = 0; offset < rest.length || chunks.length === 0; offset += EPOCH_DELIVERY_MAX_KEYS - 1) chunks.push([args.proof, ...rest.slice(offset, offset + EPOCH_DELIVERY_MAX_KEYS - 1)]);
    // The wire builder reads only the vault, tier, sending device and proof epoch of its plan; the rest of an owner-family inventory has no meaning here.
    const inventory = {
      plan: { vault: args.vault, tier: args.tier, device: args.device.pubkey, proofEpoch: args.proof },
      keys, chunks, digest: wireDigest(JSON.stringify(['fathom-child-device-setup-epochs-v1', args.vault, args.tier, args.recipient, chunks])),
    } as unknown as SourceEpochInventory;
    const wires = chunks.map((_, chunkIndex) => buildEpochWrap({ inventory, chunkIndex, device: args.device, recipient: args.recipient, recipientBinding: args.binding,
      rng: args.rng, clock: args.clock, scope: args.scope, check: args.check }).wire);
    return { wires, epochs: [...keys.keys()].sort(epochOrder) };
  } finally { for (const key of keys.values()) key.fill(0); }
}

/** The guardian's setup data for a child's new device (spec 01 §7 step 5, 02 §3): the facts as themselves, the record chain and the epoch keys as wraps to the
 * new device key, and the index naming them all in order. `facts` are the wires the session chose (the `device` and `batch` facts of the child's `own` tier
 * and of the guardian's `family` tier that it may re-publish, 05 §6 Repair); `binding` is the new device's `device` fact. `carried` is, per tier (the child's
 * `own`, then the guardian's `family`), the epoch ids actually put into the wraps: what the session records as handed over before the packet leaves (04 §6;
 * ruling F7). It is not `childSetupEpochs`' list, which may name an epoch this device has no key for. */
export function buildChildSetupPacket(args: {
  snapshot: Snapshot; source: ChildSetupSource; configs: ReadonlyMap<string, unknown>; keyFor: KeyLookup; device: DeviceKey;
  target: string; binding: string; chain: readonly VerifiedEvent[]; facts: readonly string[];
  rng: Rng; clock: Clock; scope: OpeningScope; check(): void;
}): { wires: string[]; index: string[]; carried: { tierId: string; epochs: string[] }[] } {
  const { snapshot, source, device, target, binding } = args;
  const bound = liveEpochBinding(snapshot.ledger, target, source.child.pubkey);
  const fact = snapshot.ledger.facts.get(binding), proof = snapshot.ledger.facts.get(source.binding);
  if (!bound || bound.bindingFactId !== binding || !fact || fact.author !== device.pubkey || fact.tierId !== source.own || !proof) fail('recipient-not-bound');
  // 04 §6: nothing goes to a device a pending or in-effect removal names, nor to a signer-only one (02 §3), as in fan-out and re-root.
  if (removalNamedDevices(snapshot.ledger).has(target) || signerOnlyDevices(snapshot.ledger).has(target)) fail('recipient-not-bound');
  const ports = { ledger: snapshot.ledger, device, recipient: target, rng: args.rng, clock: args.clock, scope: args.scope, check: args.check };
  const own = epochWraps({ ...ports, binding, vault: source.vault.vaultId, tier: source.own, proof: fact.epochId, keyFor: args.keyFor,
    ...childSetupEpochs(snapshot, args.configs, source.vault, source.own) });
  const family = epochWraps({ ...ports, binding, vault: source.guardianVault.vaultId, tier: source.family, proof: proof.epochId, keyFor: args.keyFor,
    ...childSetupEpochs(snapshot, args.configs, source.guardianVault, source.family) });
  const wraps = [
    ...own.wires,
    ...family.wires,
    ...args.chain.map((record) => buildRecordWrap({ record, device, recipient: target, rng: args.rng, clock: args.clock, scope: args.scope }).wire),
  ];
  const wires = [...args.facts, ...wraps];
  return { wires, index: buildDeviceSetupIndexWires({ device, recipient: target, wires, rng: args.rng, clock: args.clock, scope: args.scope, check: args.check }),
    carried: [{ tierId: source.own, epochs: own.epochs }, { tierId: source.family, epochs: family.epochs }] };
}

/** What a child's new device keeps once the packet is proved. Keys are copies owned by the caller's scope. */
export interface ChildDeviceSetupProof {
  readonly child: string;
  /** The guardian whose device set this one up, and that device's binding. */
  readonly guardian: string;
  readonly binding: string;
  readonly chain: DeviceSetupChain;
  readonly facts: readonly VerifiedEvent[];
  /** Per tier id, per epoch id: the delivered key. Only the child's `own` tier and the setting-up guardian's `family` tier. */
  readonly keys: ReadonlyMap<string, ReadonlyMap<string, Uint8Array>>;
}

/**
 * The new device's proof of a guardian's setup data (spec 01 §7, 06 §6 "Acceptance", 04 §4): before anything is kept, every wire verifies; the record chain
 * matches the scanned code (its pinned prefix, then signed extensions only); the child the code names is a child of the head; the epoch deliveries all come
 * from the code's device, are addressed to this device and cite one binding; they name only the child's `own` tier and the setting-up guardian's `family`
 * tier (anything else, or two keys for one epoch, refuses the packet: a child's device never holds a root, `keepers`, `private` or another adult's tier); and,
 * with only those keys, the facts show the code's device bound, and not removed, to a guardian with a link from the child, and this device bound to the child
 * by a `device` fact that device wrote in the child's `own` tier, whose id is the binding every delivery cites.
 */
export function proveChildDeviceSetup(args: { qr: DeviceSetupQr; device: DeviceKey; wires: readonly string[]; scope: OpeningScope }): ChildDeviceSetupProof {
  const { qr, device, scope } = args;
  if (qr.type !== 'fathom-child-device-setup' || qr.device === device.pubkey || qr.person === device.pubkey) fail('invalid-packet');
  const check = (): void => scope.check();
  const facts: VerifiedEvent[] = [], records = new Map<string, VerifiedEvent>();
  const deliveries: { vault: string; tier: string; binding: string; keys: ReadonlyMap<string, Uint8Array> }[] = [];
  for (const wire of args.wires) {
    check();
    const event = typeof wire === 'string' ? verifySignedEvent(parseWire(wire)) : null;
    if (!event || wireJson(event) !== wire) fail('invalid-packet');
    if (event.kind === 4460) { facts.push(event); continue; }
    if (event.kind !== 1059) fail('invalid-packet');
    try {
      const opened = openDeviceRecordEnvelope(wire, device, scope);
      records.set(opened.record.id, opened.record);
      continue;
    } catch (error) { if (!(error instanceof DeviceRecordEnvelopeError) || error.reason !== 'unsupported-inner') fail('invalid-packet'); }
    let opened;
    try { opened = openDeviceEpochEnvelope(wire, device, scope); } catch { return fail('invalid-packet'); }
    if (opened.sender !== qr.device) fail('sender-not-bound');
    deliveries.push({ vault: opened.vaultId, tier: opened.tierId, binding: opened.recipientBinding, keys: opened.keys });
  }
  // The pinned prefix of the code, then only signed extensions of it (the managing guardian may have listed the device meanwhile).
  let chain: DeviceSetupChain;
  try {
    const ordered = [...records.values()].map((event) => ({ event, version: (JSON.parse(event.content) as { version?: unknown }).version }))
      .sort((a, b) => (a.version as number) - (b.version as number));
    if (ordered.some((value) => typeof value.version !== 'number')) fail('chain');
    const pinned = ordered.filter((value) => (value.version as number) <= qr.headVersion).map((value) => wireJson(value.event));
    const later = ordered.filter((value) => (value.version as number) > qr.headVersion).map((value) => wireJson(value.event));
    chain = extendDeviceSetupChain(verifyDeviceSetupChain(pinned, qr, check), later, check);
  } catch (error) { if (error instanceof ChildDeviceSetupError) throw error; return fail('chain'); }
  const head = chain.records.at(-1)!;
  const child = head.children.find((member) => member.pubkey === qr.person);
  if (!child) fail('not-a-child');
  const members = new Set([...head.guardians, ...head.children].map((member) => member.pubkey));
  if (members.has(qr.device) || members.has(device.pubkey)) fail('invalid-packet');
  const tiers = new Map<string, { vaultOwner: string; tierName: TierName; vault: string }>();
  for (const vault of head.vaults) for (const [name, id] of Object.entries(vault.tiers)) {
    if (tiers.has(id)) fail('invalid-packet');
    tiers.set(id, { vaultOwner: vault.pubkey, tierName: tierNameOf(name), vault: vault.vaultId });
  }
  const guardians = new Set(head.guardians.map((member) => member.pubkey));
  const keys = new Map<string, Map<string, Uint8Array>>();
  let cited: string | null = null;
  for (const delivery of deliveries) {
    check();
    const place = tiers.get(delivery.tier);
    const allowed = place && place.vault === delivery.vault
      && (place.vaultOwner === child.pubkey && place.tierName === 'own' || guardians.has(place.vaultOwner) && place.tierName === 'family');
    if (!allowed) fail('unsupported-scope');
    if (cited !== null && cited !== delivery.binding) fail('recipient-not-bound');
    cited = delivery.binding;
    const held = keys.get(delivery.tier) ?? new Map<string, Uint8Array>();
    keys.set(delivery.tier, held);
    for (const [epoch, key] of delivery.keys) {
      const previous = held.get(epoch);
      if (previous && toHex(previous) !== toHex(key)) fail('key-conflict');
      if (!previous) { const copy = new Uint8Array(key); scope.defer(() => { copy.fill(0); }); held.set(epoch, copy); }
    }
  }
  if (cited === null) fail('missing-keys');
  const keyFor: KeyLookup = (tier, epoch) => keys.get(tier)?.get(epoch)?.slice() ?? null;
  const tierIndex = (id: string): { vaultOwner: string; tierName: TierName } | null => tiers.get(id) ?? null;
  const ledger0 = buildLedger({ events: [], removals: [], records: chain.records, keyFor: () => null, tierIndex });
  const snapshot: Snapshot = { records: chain.records, ledger: ledger0, model: buildModel(ledger0), highWater: '0' };
  const caches = { verify: new Set<string>(), open: new Map<string, OpenResult>() };
  let ledger;
  try { ledger = buildEpochTrialLedger({ snapshot, events: facts, barriers: [], keyFor, tierIndex, caches, scope }).ledger; }
  catch { return fail('sender-not-bound'); }
  const sourceBinding = ledger.devices.get(qr.device), guardian = sourceBinding?.person ?? '';
  if (!guardians.has(guardian) || !liveEpochBinding(ledger, qr.device, guardian) || !child.links.some((link) => link.guardian === guardian)) fail('sender-not-bound');
  const sourceFact = ledger.facts.get(sourceBinding!.bindingFactId), sourceEvent = facts.find((event) => event.id === sourceBinding!.bindingFactId);
  if (!sourceFact || sourceFact.vaultOwner !== guardian || sourceFact.tierName !== 'family' || !sourceEvent || !openFact(sourceEvent, keyFor).ok) fail('sender-not-bound');
  // A guardian attests only its own vault's tiers (06 §6): a `family` delivery from this device is the setting-up guardian's.
  for (const tier of keys.keys()) { const place = tiers.get(tier)!; if (place.tierName === 'family' && place.vaultOwner !== guardian) fail('unsupported-scope'); }
  const recipient = liveEpochBinding(ledger, device.pubkey, child.pubkey);
  const recipientFact = recipient ? ledger.facts.get(recipient.bindingFactId) : undefined;
  if (!recipient || recipient.bindingFactId !== cited || !recipientFact || recipientFact.author !== qr.device || recipientFact.vaultOwner !== child.pubkey
    || recipientFact.tierName !== 'own') fail('recipient-not-bound');
  if (!HEX32.test(qr.familyId) || head.familyId !== qr.familyId) fail('chain');
  caches.open.clear(); caches.verify.clear();
  return Object.freeze({ child: child.pubkey, guardian, binding: cited, chain, facts: Object.freeze(facts), keys });
}
