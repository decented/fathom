import { HEX64 } from '../bytes';
import type { VerifiedEvent } from '../events/event';
import type { KeyLookup, OpenResult } from '../events/seal';
import type { TierName } from '../facts/authority';
import type { Ledger } from '../model/ledger';
import type { OpeningScope } from '../opening';
import type { Snapshot } from '../pipeline/rebuild';
import type { DeletedRow } from '../store/store';
import { EpochFanoutInventoryError, type SourceEpochPlan } from './epoch-fanout-inventory';
import { buildEpochTrial, liveEpochBinding } from './epoch-trial';
import { listedDevice, removalNamedDevices, signerOnlyDevices } from '../bindings/signer-only';
import { attestedRecipient, type AttestedDevice } from './attested-devices';

export const EPOCH_RECIPIENT_MAX_OCCURRENCES = 16384;
export const EPOCH_RECIPIENT_MAX_DEVICES = 256;
export const EPOCH_RECIPIENT_MAX_TUPLES = 1280;
/** `attested`: a device of another guardian whose binding has not folded here yet, delivered to on the managing guardian's attestation (M4 task 11c,
 * attested-devices.ts); `binding` is then the `device` fact the attestation names, the same one the folded binding will be. */
export interface EpochFanoutRecipient { readonly person: string; readonly device: string; readonly binding: string; readonly attested?: true }
export interface EpochFanoutTargets {
  readonly familyId: string;
  readonly head: string;
  readonly sourcePerson: string;
  readonly sourceDevice: string;
  readonly sourceBinding: string;
  /** The plan's shape: `family` targets every other member's devices, `own` only the child's (`owner`), `audience` every other guardian's and its child members'. */
  readonly tierClass: 'family' | 'own' | 'audience';
  readonly owner: string;
  readonly readers: readonly string[] | null;
  /** Devices the tier's rotations answered (the plan's `metadata.removed`): left out even while this device's ledger still shows them bound. */
  readonly excluded: readonly string[];
  readonly recipients: readonly EpochFanoutRecipient[];
  readonly waitingForBindings: number;
  /** The managing guardian's attested devices the capture was given (`family` plans only); a re-capture in the proof is given the same. */
  readonly attested: readonly AttestedDevice[];
}
function fail(reason: EpochFanoutInventoryError['reason']): never { throw new EpochFanoutInventoryError(reason); }
const validId = (value: string): boolean => typeof value === 'string' && value.length === 64 && HEX64.test(value);
const compare = (a: EpochFanoutRecipient, b: EpochFanoutRecipient): number => a.person < b.person ? -1 : a.person > b.person ? 1 : a.device < b.device ? -1 : a.device > b.device ? 1 : 0;

/** A device becomes a disclosure target only when both hold: an independently accepted live binding, and the accepted record's listing (04 §5). Either alone waits. */
function captureTargets(ledger: Ledger, source: Pick<SourceEpochPlan, 'person' | 'device' | 'binding' | 'tierClass' | 'owner' | 'readers'> & { excluded: readonly string[]; attested: readonly AttestedDevice[] }, check: () => void): EpochFanoutTargets {
  let occurrences = 0;
  const tick = (): void => { check(); if (++occurrences > EPOCH_RECIPIENT_MAX_OCCURRENCES) fail('scope-too-large'); };
  const record = ledger.record, identities = new Set<string>(), adults = new Set<string>();
  for (const list of [record.guardians, record.children]) {
    const count = list.length;
    if (count > EPOCH_RECIPIENT_MAX_OCCURRENCES) fail('scope-too-large');
    for (let index = 0; index < count; index++) {
      tick(); const person = list[index]!.pubkey;
      if (!validId(person) || identities.has(person)) fail('invalid-local-state');
      identities.add(person); if (list === record.guardians) adults.add(person);
    }
    if (list.length !== count) fail('state-not-ready');
  }
  if (!adults.has(source.person)) fail('not-member');
  // The `own` shape: a child's `own` tier, read by the child and every guardian; guardians derive it from the child's root (04 §4), so only the child's devices get it.
  // The `audience` shape: this guardian's audience tier, to every other guardian and the children among its members (Ruling 6), never to its owner.
  const readers = source.readers === null ? null : new Set(source.readers);
  const valid = source.tierClass === 'family' ? source.owner === source.person && readers === null
    : source.tierClass === 'own' ? identities.has(source.owner) && !adults.has(source.owner) && readers !== null && readers.size === 1 && readers.has(source.owner)
    : source.owner === source.person && readers !== null && [...readers].every(person => identities.has(person) && person !== source.person);
  if (!valid) fail('invalid-local-state');
  const reads = (person: string): boolean => readers === null ? person !== source.person : readers.has(person);
  if (!validId(source.device) || identities.has(source.device)) fail('invalid-local-state');
  const binding = liveEpochBinding(ledger, source.device, source.person);
  if (!binding) fail('sender-not-bound');
  if (binding.bindingFactId !== source.binding) fail('state-not-ready');
  // Left out: a signer-only device, a device the tier's rotations answered (`excluded`), and a device a pending or in-effect removal names (04 §6; a void removal names none).
  const recipients: EpochFanoutRecipient[] = [], signerOnly = signerOnlyDevices(ledger), excluded = new Set(source.excluded), removing = removalNamedDevices(ledger);
  const deviceCount = ledger.devices.size;
  if (deviceCount > EPOCH_RECIPIENT_MAX_OCCURRENCES) fail('scope-too-large');
  for (const [device, value] of ledger.devices) {
    tick();
    // Every member reads the guardian's `family` tier (04 §1), children included: a child's devices get it from each guardian's devices (04 §5, M4 task 10).
    // A signer-only profile holds no tier keys (02 §3, M4 task 10).
    if (!identities.has(value.person) || !reads(value.person) || signerOnly.has(device) || excluded.has(device) || removing.has(device) || !liveEpochBinding(ledger, device, value.person)) continue;
    if (!validId(device) || identities.has(device) || !validId(value.bindingFactId)) fail('invalid-local-state');
    if (!listedDevice(record, value.person, device)) continue;
    if (recipients.length >= EPOCH_RECIPIENT_MAX_DEVICES) fail('scope-too-large');
    recipients.push(Object.freeze({ person: value.person, device, binding: value.bindingFactId }));
  }
  if (ledger.devices.size !== deviceCount) fail('state-not-ready');
  // M4 task 11c: the managing guardian's `family` tier also goes to another guardian's attested device whose binding has not folded here yet (the two-step join).
  // Once it folds, the device is a recipient above with the same binding; an attestation is never a reason to deliver anything but this tier.
  const attested = source.tierClass === 'family' ? source.attested : [];
  const attestedDevices = new Set<string>();
  for (const value of attested) {
    tick();
    if (!validId(value.device) || !validId(value.binding) || identities.has(value.device)) fail('invalid-local-state');
    if (attestedDevices.has(value.device) || recipients.some(target => target.device === value.device) || excluded.has(value.device) || !reads(value.person)
      || !adults.has(value.person) || !attestedRecipient(ledger, source.person, value, removing, signerOnly)) continue;
    if (recipients.length >= EPOCH_RECIPIENT_MAX_DEVICES) fail('scope-too-large');
    attestedDevices.add(value.device);
    recipients.push(Object.freeze({ person: value.person, device: value.device, binding: value.binding, attested: true as const }));
  }
  const waiting = new Set<string>();
  for (const person in record.devices) {
    if (!Object.hasOwn(record.devices, person)) continue;
    tick(); const devices = record.devices[person]!;
    if (!Array.isArray(devices)) fail('invalid-local-state');
    const count = devices.length;
    if (count > EPOCH_RECIPIENT_MAX_OCCURRENCES) fail('scope-too-large');
    for (let index = 0; index < count; index++) {
      tick(); const device = devices[index]!;
      if (!validId(device)) fail('invalid-local-state');
      if (!identities.has(person) || !reads(person)) continue;
      if (identities.has(device)) fail('invalid-local-state');
      // A known cut, conflict or another person's binding is negative knowledge, not a missing proof.
      if (ledger.devices.has(device) || ledger.conflicts.has(device) || ledger.identityCuts(device, person).length > 0 || excluded.has(device) || removing.has(device) || attestedDevices.has(device)) continue;
      waiting.add(`${person}:${device}`);
    }
    if (devices.length !== count) fail('state-not-ready');
  }
  check(); recipients.sort(compare);
  return Object.freeze({ familyId: record.familyId, head: record.eventId, sourcePerson: source.person, sourceDevice: source.device,
    sourceBinding: source.binding, tierClass: source.tierClass, owner: source.owner, readers: source.readers === null ? null : Object.freeze([...source.readers]), excluded: Object.freeze([...excluded].sort()), recipients: Object.freeze(recipients), waitingForBindings: waiting.size,
    attested: Object.freeze(attested.map(value => Object.freeze({ ...value }))) });
}

/** Capture before any fresh key read; a later private trial must preserve every exact positive proof. `attested`: the managing guardian's attested devices
 * (M4 task 11c), considered for a `family` plan only. */
export function captureEpochFanoutTargets(snapshot: Snapshot, source: SourceEpochPlan, check: () => void, attested: readonly AttestedDevice[] = []): EpochFanoutTargets {
  check();
  if (snapshot.ledger.record.eventId !== source.head || snapshot.ledger.record.familyId !== source.familyId) fail('state-not-ready');
  return captureTargets(snapshot.ledger, { ...source, excluded: source.metadata.removed, attested }, check);
}

export function checkEpochFanoutTupleCount(targets: EpochFanoutTargets, chunks: number): void {
  if (!Number.isSafeInteger(chunks) || chunks < 1 || chunks > 5) fail('invalid-local-state');
  if (targets.recipients.length * chunks > EPOCH_RECIPIENT_MAX_TUPLES) fail('scope-too-large');
}

/** Complete ordinary held-state proof; this helper never adopts its private ledger or selects new authority. One trial proves every given plan's targets. */
export function proveEpochFanout(args: {
  snapshot: Snapshot; targets: EpochFanoutTargets | readonly EpochFanoutTargets[];
  events: readonly VerifiedEvent[]; barriers: readonly DeletedRow[];
  keyFor: KeyLookup;
  tierIndex(tier: string): { vaultOwner: string; tierName: TierName } | null;
  vaultConfigs: ReadonlyMap<string, unknown>;
  caches: { verify: Set<string>; open: Map<string, OpenResult> };
  scope: OpeningScope;
  check(): void;
}): Ledger {
  const { scope, check } = args; check(); scope.check();
  const all: readonly EpochFanoutTargets[] = Array.isArray(args.targets) ? args.targets : [args.targets as EpochFanoutTargets];
  if (all.length < 1) fail('invalid-local-state');
  const barred = new Set(args.barriers.filter(row => row.type === 'event').map(row => row.id));
  for (const targets of all) {
    if (args.snapshot.ledger.record.eventId !== targets.head || args.snapshot.ledger.record.familyId !== targets.familyId) fail('state-not-ready');
    if (barred.has(targets.head) || barred.has(targets.sourceBinding) || targets.recipients.some(target => barred.has(target.binding))) fail('state-not-ready');
  }
  const { ledger } = buildEpochTrial({ ...args, listedSigners: true }); check(); scope.check();
  for (const targets of all) {
    const trial = captureTargets(ledger, { person: targets.sourcePerson, device: targets.sourceDevice, binding: targets.sourceBinding, tierClass: targets.tierClass, owner: targets.owner, readers: targets.readers, excluded: targets.excluded, attested: targets.attested }, check);
    if (trial.recipients.length !== targets.recipients.length || trial.recipients.some((target, index) => {
      const frozen = targets.recipients[index]!;
      return target.person !== frozen.person || target.device !== frozen.device || target.binding !== frozen.binding || target.attested !== frozen.attested;
    })) fail('state-not-ready');
  }
  check(); scope.check(); return ledger;
}
