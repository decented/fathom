import type { DeviceBinding } from '../bindings/bindings';
import type { KeptRemoval } from '../bindings/kept-removals';
import type { VerifiedEvent } from '../events/event';
import { joined, openFact, standsForSeveral, type KeyLookup, type OpenResult } from '../events/seal';
import type { Ledger } from '../model/ledger';
import type { OpeningScope } from '../opening';
import { configsKey, foldedConfigs } from '../keys/vault-configs';
import type { Snapshot } from '../pipeline/rebuild';
import type { DeletedRow } from '../store/store';
import type { EpochSetContext } from '../keys/epoch-set';
import { DeviceEpochEnvelopeError, type OpenedDeviceEpochEnvelope } from './device-epoch-envelope';
import type { DeviceEpochEnvelopeRefusal } from './device-epoch-envelope-types';
import { buildEpochTrial, carriersWithinCuts, checkEpochRecordKnowledge, EpochTrialHold, liveEpochBinding } from './epoch-trial';
import { isAudienceTier } from '../keys/ring-metadata';
import { listedDevice, removalNamedDevices, signerOnlyDevices } from '../bindings/signer-only';

export { EpochTrialHold as DeviceEpochProofHold } from './epoch-trial';
function refuse(reason: DeviceEpochEnvelopeRefusal): never { throw new DeviceEpochEnvelopeError(reason); }
function hold(reason: 'missing-proof' | 'missing-record'): never { throw new EpochTrialHold(reason); }
/** Only a binding accepted independently of the delivered candidates can anchor the recipient. */
export function epochRecipient(snapshot: Snapshot, person: string, device: string): DeviceBinding {
  // A guardian, or a child receiving a guardian's `family` tier from that guardian's devices (04 §5, M4 task 10).
  const record = snapshot.ledger.record;
  if (![...record.guardians, ...record.children].some(member => member.pubkey === person)) refuse('not-member');
  const binding = liveEpochBinding(snapshot.ledger, device, person);
  if (!binding) refuse('recipient-not-bound');
  return binding;
}

export interface EpochProof {
  source: DeviceBinding;
  recipient: DeviceBinding;
  ledger: Ledger;
  vaultOwner: string;
  /** The person the sending device is bound to: the vault owner for a `family` tier, a linked guardian for a child's `own` tier. */
  sourcePerson: string;
  /** The delivered tier's class, which decides whether a removal-named sender is refused (`namedSenderRefused`). */
  tierClass: EpochSetContext['tierClass'];
  /** The configurations the trial ran with and folded again unchanged: what the refold is compared with, so the two checks can't differ. */
  vaultConfigs: ReadonlyMap<string, unknown>;
}

/** Another guardian takes an audience tier only from a device named by no removal, pending or in effect (06 §6, Ruling 6): judged by the first proof and again by the refold. */
function namedSenderRefused(ledger: Ledger, tierClass: EpochSetContext['tierClass'], person: string, sender: string): boolean {
  return tierClass === 'audience' && ledger.record.guardians.some(member => member.pubkey === person) && removalNamedDevices(ledger, true).has(sender);
}

export interface EpochProofArgs {
  snapshot: Snapshot;
  events: readonly VerifiedEvent[];
  barriers: readonly DeletedRow[];
  person: string;
  device: string;
  envelope: OpenedDeviceEpochEnvelope;
  /** Actual plus freshly reloaded accepted keys. Owner must check every candidate conflict before overlay trial. */
  baseline: KeyLookup;
  vaultConfigs: ReadonlyMap<string, unknown>;
  tierIndex(tierId: string): { vaultOwner: string; tierName: import('../facts/authority').TierName } | null;
  caches: { verify: Set<string>; open: Map<string, OpenResult> };
  scope: OpeningScope;
  /** See `EpochTrialInput`. */
  removals?(found: readonly KeptRemoval[]): void;
}

/** Current scope only, before protected reads or candidate-overlay trial. */
export function epochEnvelopeScope(args: Pick<EpochProofArgs, 'snapshot' | 'person' | 'device' | 'envelope' | 'tierIndex'>): { recipient: DeviceBinding; context: EpochSetContext } {
  const { snapshot, envelope } = args;
  const recipient = epochRecipient(snapshot, args.person, args.device);
  // A signer-only profile holds no tier keys (02 §3, M4 task 10): an epoch delivery to it is refused for good, before any key is compared or stored (its
  // capsules were deleted at the conversion, so an old delivery would otherwise count as new keys). Judged on the opened envelope only, so a wrap that is
  // not an epoch delivery still goes on to its own receiver.
  if (signerOnlyDevices(snapshot.ledger).has(args.device)) refuse('signer-only');
  if (recipient.bindingFactId !== envelope.recipientBinding) refuse('recipient-not-bound');
  const record = snapshot.ledger.record, entries = record.vaults.filter(entry => entry.vaultId === envelope.vaultId);
  if (entries.length !== 1) refuse('unsupported-scope');
  const entry = entries[0]!;
  const place = args.tierIndex(envelope.tierId);
  if (entry.pubkey === args.person) {
    // A child's own `own` tier, delivered by a linked guardian's device (04 §5, 06 §6; M4 task 10). An adult never receives an `own` tier.
    if (!record.children.some(member => member.pubkey === args.person) || entry.tiers.own !== envelope.tierId || !place || place.vaultOwner !== entry.pubkey
      || place.tierName !== 'own') refuse('unsupported-scope');
    return { recipient, context: { familyId: record.familyId, recipientPerson: args.person, vaultOwner: entry.pubkey,
      vaultId: entry.vaultId, tierId: envelope.tierId, tierClass: 'own' } };
  }
  if (place && place.tierName === 'audience') {
    // A guardian's audience tier, delivered by a device bound to that vault's owner (04 §5, 06 §6; M4 task 10, Ruling 6), to a child or to another guardian in
    // the accepted record, never to the owner. Every guardian is a member of every other guardian's audience tiers (09 §3), read from the record alone. A child
    // is a member on the sender's word: neither a child's device nor another guardian's can read the owner's config, whose `members` decide only the children.
    const receiver = record.children.some(member => member.pubkey === args.person) || record.guardians.some(member => member.pubkey === args.person);
    if (entry.pubkey === args.person || !record.guardians.some(member => member.pubkey === entry.pubkey) || !receiver
      || place.vaultOwner !== entry.pubkey || !Object.entries(entry.tiers).some(([name, id]) => id === envelope.tierId && isAudienceTier(name))) refuse('unsupported-scope');
    return { recipient, context: { familyId: record.familyId, recipientPerson: args.person, vaultOwner: entry.pubkey,
      vaultId: entry.vaultId, tierId: envelope.tierId, tierClass: 'audience' } };
  }
  if (entry.pubkey === args.person || !record.guardians.some(member => member.pubkey === entry.pubkey)
    || entry.tiers.family !== envelope.tierId || !place || place.vaultOwner !== entry.pubkey || place.tierName !== 'family') refuse('unsupported-scope');
  return { recipient, context: { familyId: record.familyId, recipientPerson: args.person, vaultOwner: entry.pubkey,
    vaultId: entry.vaultId, tierId: envelope.tierId, tierClass: 'family' } };
}

/** Invocation-private trial over the frozen accepted chain. Candidate possession never selects family authority. */
export function proveDeviceEpoch(args: EpochProofArgs): EpochProof {
  const { snapshot, envelope, scope, caches } = args; scope.check();
  const { recipient, context } = epochEnvelopeScope(args);
  const barred = new Set(args.barriers.filter(row => row.type === 'event').map(row => row.id));
  if (barred.has(envelope.outer.id) || barred.has(envelope.inner.id) || snapshot.records.some(record => barred.has(record.eventId))) refuse('barred');
  const delivered: KeyLookup = (tier, epoch) => (tier === envelope.tierId ? envelope.keys.get(epoch)?.slice() ?? null : null);
  const first: KeyLookup = (tier, epoch) => delivered(tier, epoch) ?? args.baseline(tier, epoch), both = joined([delivered, args.baseline]), one = joined([first]);
  // What was sent goes before what is here, and beside it only where roots are alike (spec 04 §6).
  const keyFor: KeyLookup = Object.assign((tier: string, epoch: string) => first(tier, epoch), { all: (tier: string, epoch: string) => (standsForSeveral(args.baseline, tier, epoch) ? both : one)(tier, epoch) });
  const { ledger, events } = buildEpochTrial({ ...args, keyFor, listedSigners: true });
  const trialRecipient = liveEpochBinding(ledger, args.device, args.person);
  if (!trialRecipient || trialRecipient.bindingFactId !== recipient.bindingFactId) refuse('recipient-not-bound');
  if (signerOnlyDevices(ledger).has(args.device)) refuse('signer-only');
  const own = context.tierClass === 'own', record = ledger.record;
  let sourcePerson = context.vaultOwner;
  if (own) {
    // The sender is a device of a guardian with a link from this child, proved by its binding in that guardian's `family` tier, opened with the
    // `family` keys this device already holds, never with the delivered `own` keys (06 §6). A binding not yet readable here holds the delivery.
    // (An audience tier's sender is a device of the vault's owner, proved the same way, below, for a child or a guardian receiving it.)
    const bound = ledger.devices.get(envelope.sender);
    if (!bound) { if (ledger.conflicts.has(envelope.sender)) refuse('sender-not-bound'); hold('missing-proof'); }
    sourcePerson = bound.person;
    const child = record.children.find(member => member.pubkey === args.person);
    if (!child || !record.guardians.some(member => member.pubkey === sourcePerson) || !child.links.some(link => link.guardian === sourcePerson)) refuse('sender-not-bound');
  }
  const source = liveEpochBinding(ledger, envelope.sender, sourcePerson);
  if (!source) {
    if (ledger.conflicts.has(envelope.sender) || ledger.identityCuts(envelope.sender, sourcePerson).length > 0 || ledger.devices.has(envelope.sender)) refuse('sender-not-bound');
    hold('missing-proof');
  }
  // Only from a device the accepted record lists for that person (04 §5): a binding alone is something any of the person's devices can write.
  if (!listedDevice(record, sourcePerson, envelope.sender)) hold('missing-proof');
  // Another guardian takes an audience tier only from a device bound, live, to its owner and named by no removal, pending or in effect (06 §6, Ruling 6).
  if (namedSenderRefused(ledger, context.tierClass, args.person, envelope.sender)) refuse('sender-not-bound');
  const proof = events.find(event => event.id === source.bindingFactId);
  if (!proof) hold('missing-proof');
  if (context.tierClass !== 'family') {
    const family = record.vaults.find(entry => entry.pubkey === sourcePerson)?.tiers.family, fact = ledger.facts.get(source.bindingFactId);
    if (!family || !fact || fact.vaultOwner !== sourcePerson || fact.tierName !== 'family' || fact.tierId !== family) refuse('sender-not-bound');
    const opened = openFact(proof, args.baseline);
    if (!opened.ok || opened.fact.tierId !== family) hold('missing-proof');
  } else {
    const opened = openFact(proof, (tier, epoch) => tier === envelope.tierId ? envelope.keys.get(epoch)?.slice() ?? null : null);
    if (!opened.ok || opened.fact.tierId !== envelope.tierId || !envelope.keys.has(opened.fact.epochId)) hold('missing-proof');
  }
  scope.check(); return { source, recipient: trialRecipient, ledger, vaultOwner: context.vaultOwner, sourcePerson, tierClass: context.tierClass, vaultConfigs: args.vaultConfigs };
}

/** Recheck the same authority/configuration basis before a C2-owned refold can commit or adopt. */
export function checkEpochRefold(args: {
  frozen: Snapshot; candidate: Snapshot | null; proof: EpochProof;
  person: string; device: string; envelope: OpenedDeviceEpochEnvelope;
  barriers: readonly DeletedRow[];
  caches: { verify: Set<string>; open: Map<string, OpenResult> };
  scope: OpeningScope;
}): void {
  const { candidate, frozen, scope } = args; scope.check();
  if (!candidate) refuse('storage-error');
  if (candidate.records.length !== frozen.records.length || candidate.records.some((record, index) => record.eventId !== frozen.records[index]!.eventId)) hold('missing-record');
  const barred = new Set(args.barriers.filter(row => row.type === 'event').map(row => row.id));
  if (barred.has(args.envelope.outer.id) || barred.has(args.envelope.inner.id) || barred.has(args.proof.source.bindingFactId)
    || barred.has(args.proof.recipient.bindingFactId) || frozen.records.some(record => barred.has(record.eventId))) refuse('barred');
  // The actual refold may have opened new rows after the capsule put. Its invocation-private cache owns that knowledge too.
  checkEpochRecordKnowledge(frozen, carriersWithinCuts(candidate.ledger, args.caches.open.keys(), args.caches.open), barred, args.caches.open, args.caches.verify, true);
  if (configsKey(foldedConfigs(candidate)) !== configsKey(args.proof.vaultConfigs)) hold('missing-proof');
  const recipient = liveEpochBinding(candidate.ledger, args.device, args.person), source = liveEpochBinding(candidate.ledger, args.envelope.sender, args.proof.sourcePerson);
  if (!recipient || recipient.bindingFactId !== args.proof.recipient.bindingFactId) refuse('recipient-not-bound');
  if (signerOnlyDevices(candidate.ledger).has(args.device)) refuse('signer-only');
  if (!source || source.bindingFactId !== args.proof.source.bindingFactId) refuse('sender-not-bound');
  // A removal of the sender that folded in since the proof (a pending one counts) is judged as the proof judged it.
  if (namedSenderRefused(candidate.ledger, args.proof.tierClass, args.person, args.envelope.sender)) refuse('sender-not-bound');
  scope.check();
}
