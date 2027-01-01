import { listedDevice } from '../bindings/signer-only';
import { equalBytes, HEX32, HEX64, toHex } from '../bytes';
import type { DeviceKey } from '../events/fact-event';
import { isPlainObject } from '../facts/content';
import { epochSetName, parseEpochSet } from '../keys/epoch-set';
import { firstEpoch, isAudienceTier, registeredAudience } from '../keys/ring-metadata';
import { parseEpochId, rootFingerprint, tierKey } from '../keys/vault';
import { oneKey } from '../events/seal';
import { firstRoot } from '../model/first-root';
import type { Ledger } from '../model/ledger';
import type { OpeningScope } from '../opening';
import type { Snapshot } from '../pipeline/rebuild';
import { captureEpochHistory } from './device-epoch-history';
import { EPOCH_INDEX_MAX_BYTES, type EpochBaseline, type EpochKeyPrimitives, type EpochProtectedReads } from './device-epoch-state';
import { chooseEpochs, EPOCHS_KNOWN_MAX, EPOCHS_SENT_MAX } from './epoch-choice';
import { captureSourceEpochMetadata, type SourceEpochMetadata } from './epoch-fanout-metadata';
import { liveEpochBinding } from './epoch-trial';
import { assertRecordSender, wireDigest } from './record-wrap';

export class EpochFanoutInventoryError extends Error {
  constructor(readonly reason: 'not-member' | 'sender-not-bound' | 'invalid-local-state' | 'state-not-ready' | 'scope-too-large' | 'no-root' | 'missing-keys') { super(reason); }
}
function fail(reason: EpochFanoutInventoryError['reason']): never { throw new EpochFanoutInventoryError(reason); }
const compareEpoch = (a: string, b: string): number => parseEpochId(a)!.n - parseEpochId(b)!.n || (a < b ? -1 : a > b ? 1 : 0);
function wipe(key: Uint8Array | null): void { try { if (key) Uint8Array.prototype.fill.call(key, 0); } catch { /* Detached owned buffers have no addressable bytes. */ } }

/**
 * Two shapes (04 §5, M4 task 10). `family`: a guardian's devices deliver that guardian's own `family` tier; the proof epoch is the epoch of the sending
 * device's binding, which lives in that tier, so every chunk lets the recipient open the sender's binding with the delivered keys. `own`: a guardian's devices
 * deliver a linked child's `own` tier to the child's devices; the sender's binding lives in the guardian's `family` tier (not the delivered one), which the
 * child's device opens with `family` keys it already holds, so the rule is inverted: the binding is never in the delivered tier, and every chunk is led by
 * the first epoch of the child vault's current root (a fixed, always-promised epoch). `audience`: a guardian's devices deliver that guardian's audience tier to
 * the devices of every other guardian and of the children among its members (Ruling 6; the inverted rule again: the sender's binding is in the guardian's
 * `family` tier).
 */
export interface SourceEpochPlan {
  familyId: string; head: string; person: string; device: string;
  tierClass: 'family' | 'own' | 'audience';
  /** The vault's owner: `person` for `family` and `audience`, the child for `own`. */
  owner: string;
  /** The tier's name in the record (`family`, `own`, or an audience's `a:<id>`). */
  tierName: string;
  /** Whose devices get it: every other member for `family` (`null`), the child for `own`, for `audience` every other guardian in the record and the children
   * among the audience's config `members`. */
  readers: readonly string[] | null;
  vault: string; tier: string;
  /** The sending device's binding, always in `person`'s `family` tier, and that binding's epoch. */
  binding: string; bindingTier: string; bindingEpoch: string;
  /** The epoch that leads every chunk. */
  proofEpoch: string;
  metadata: SourceEpochMetadata;
  roots: readonly string[];
}

/** Own the source's complete finite metadata basis before the first protected read. */
export function captureSourceEpochPlan(args: {
  snapshot: Snapshot; person: string; device: DeviceKey;
  configs: ReadonlyMap<string, unknown>; reads: EpochProtectedReads;
  /** The `own` shape for this child, who must have a link from `person`; absent for the `family` shape. */
  child?: string;
  /** The `audience` shape for this audience tier of `person`'s vault. */
  audience?: string;
  check(): void;
}): SourceEpochPlan {
  const { snapshot, person, device, reads, check } = args; check();
  const record = snapshot.ledger.record;
  const identities = new Set<string>(); let adult = false, members = 0;
  for (const list of [record.guardians, record.children]) {
    const count = list.length;
    for (let index = 0; index < count; index++) {
      check(); if (++members > 16384) fail('scope-too-large');
      const member = list[index]!;
      if (identities.has(member.pubkey)) fail('invalid-local-state'); identities.add(member.pubkey);
      if (list === record.guardians && member.pubkey === person) adult = true;
    }
    if (list.length !== count) fail('state-not-ready');
  }
  if (!adult) fail('not-member');
  if (identities.has(device.pubkey)) fail('invalid-local-state');
  assertRecordSender(device); check();
  const source = liveEpochBinding(snapshot.ledger, device.pubkey, person);
  // Spec 04 §5: a device the accepted record doesn't list yet sends no keys to devices; the version that lists it brings them out.
  if (!source || !listedDevice(record, person, device.pubkey)) fail('sender-not-bound');
  const frontier = captureEpochHistory(record, snapshot.records, reads, args.configs);
  try {
    const own = args.child !== undefined, audience = args.audience !== undefined;
    if (own && audience) fail('invalid-local-state');
    const owner = own ? args.child! : person, tierClass = own ? 'own' as const : audience ? 'audience' as const : 'family' as const;
    if (own) {
      // A guardian's devices deliver the `own` tier of a child with a link from that guardian (06 §6: the child's device refuses any other sender).
      const child = record.children.find(member => member.pubkey === owner);
      if (!child || !child.links.some(link => link.guardian === person)) fail('not-member');
    }
    const home = record.vaults.filter(value => value.pubkey === person), entries = record.vaults.filter(value => value.pubkey === owner);
    if (home.length !== 1 || entries.length !== 1) fail('invalid-local-state');
    const bindingTier = home[0]!.tiers.family, bindingPlace = bindingTier ? frontier.current.get(bindingTier) : null;
    if (!bindingTier || !bindingPlace || bindingPlace.owner !== person || bindingPlace.vault !== home[0]!.vaultId || bindingPlace.name !== 'family') fail('invalid-local-state');
    const entry = entries[0]!;
    const tierName = audience ? Object.keys(entry.tiers).find(name => entry.tiers[name] === args.audience && isAudienceTier(name)) : tierClass;
    const tier = tierName === undefined ? undefined : entry.tiers[tierName], place = tier ? frontier.current.get(tier) : null;
    if (!tier || tierName === undefined || !place || place.owner !== owner || place.vault !== entry.vaultId || place.name !== tierName) fail('invalid-local-state');
    let readers: string[] | null = null;
    if (own) readers = [owner];
    if (audience) {
      // The audience's readers (09 §3, Ruling 6): every other guardian in the accepted record, whatever the config lists (its `members` were frozen when the
      // audience was registered, so a guardian who joined later is not in them), plus the children the vault's own accepted config lists. Only a tier that
      // config holds as this very audience is sent (`registeredAudience`, U10): the record's label alone is the managing guardian's to write.
      const config: unknown = args.configs.get(entry.vaultId), tiers = isPlainObject(config) ? config.tiers : undefined;
      const value: unknown = isPlainObject(tiers) && Object.hasOwn(tiers, tier) ? tiers[tier] : undefined;
      const members: unknown = isPlainObject(value) ? value.members : undefined;
      if (!registeredAudience(config, tier, tierName) || !Array.isArray(members) || members.length > 16384 || !members.every((member: unknown) => typeof member === 'string' && HEX64.test(member))) fail('invalid-local-state');
      const children = new Set(record.children.map(child => child.pubkey));
      readers = [...new Set([...record.guardians.map(guardian => guardian.pubkey).filter(guardian => guardian !== person),
        ...(members as string[]).filter(member => children.has(member))])].sort();
    }
    const proof = snapshot.ledger.facts.get(source.bindingFactId);
    if (!proof || proof.vaultOwner !== person || proof.tierId !== bindingTier || proof.tierName !== 'family' || !parseEpochId(proof.epochId)) fail('sender-not-bound');
    const metadata = captureSourceEpochMetadata(entry, args.configs.get(entry.vaultId), check, tierName), roots = new Set(metadata.roots);
    const promised = new Set(metadata.epochs);
    const promise = (epoch: string): void => { if (!promised.has(epoch) && promised.size >= EPOCHS_KNOWN_MAX) fail('scope-too-large'); promised.add(epoch); };
    const proofEpoch = tierClass === 'family' ? proof.epochId : firstEpoch(metadata.currentRoot);
    promise(proofEpoch);
    for (const value of frontier.history.values()) if (value.tier === tier) { check(); promise(firstEpoch(value.fp)); roots.add(value.fp); }
    check();
    return { familyId: record.familyId, head: record.eventId, person, device: device.pubkey, tierClass, owner, tierName, readers,
      vault: entry.vaultId, tier, binding: source.bindingFactId, bindingTier, bindingEpoch: proof.epochId, proofEpoch, metadata, roots: [...roots].sort() };
  } finally { frontier.current.clear(); frontier.history.clear(); }
}

/**
 * What this guardian's devices deliver besides the `family` tier (04 §5, M4 task 10, Ruling 6): the `own` tier of each child with a link from this guardian
 * (to that child's devices), and each audience tier of this guardian's vault (to every other guardian's devices and its child members').
 */
export function childEpochScopes(snapshot: Snapshot, person: string): { child?: string; audience?: string }[] {
  const record = snapshot.ledger.record, out: { child?: string; audience?: string }[] = [];
  for (const child of record.children) if (child.links.some(link => link.guardian === person)) out.push({ child: child.pubkey });
  const mine = record.vaults.find(entry => entry.pubkey === person);
  if (mine) for (const name of Object.keys(mine.tiers).sort()) if (isAudienceTier(name)) out.push({ audience: mine.tiers[name]! });
  return out;
}

export interface SourceEpochInventory {
  plan: SourceEpochPlan;
  currentEpoch: string;
  keys: ReadonlyMap<string, Uint8Array>;
  chunks: readonly (readonly string[])[];
  digest: string;
  /** Epochs known here that aren't in it for want of room. */
  left: number;
  /** Epochs named here whose key this device hasn't got (04 §5): they hold nothing up, and it isn't all there is. One that comes makes another inventory. */
  lacking: number;
}

/** Fresh protected history only; this private helper authors and persists nothing. */
export async function buildSourceEpochInventory(args: {
  plan: SourceEpochPlan; ledger: Ledger; baseline: EpochBaseline;
  reads: EpochProtectedReads; keyPrimitives: EpochKeyPrimitives;
  scope: OpeningScope; check(): void;
}): Promise<SourceEpochInventory> {
  const { plan, ledger, baseline, reads, scope, check } = args;
  const keys = new Map<string, Uint8Array>(), dispose = (): void => { for (const key of keys.values()) wipe(key); keys.clear(); };
  scope.defer(dispose);
  const provisional = new Set<Uint8Array>();
  scope.defer(() => { for (const key of provisional) wipe(key); provisional.clear(); });
  const own = (key: Uint8Array | null): Uint8Array | null => {
    if (key) { provisional.add(key); if (scope.signal.aborted) { provisional.delete(key); wipe(key); scope.check(); } }
    return key;
  };
  const release = (key: Uint8Array | null): void => { if (key) provisional.delete(key); wipe(key); };
  let root: Uint8Array | null = null, selected: ReturnType<EpochBaseline['freshWriteTier']> = null;
  const current = (): void => { check(); baseline.check(); scope.check(); };
  const epochs = new Set<string>();
  const promise = (epoch: string): void => {
    current(); if (!parseEpochId(epoch)) fail('invalid-local-state');
    if (!epochs.has(epoch) && epochs.size >= EPOCHS_KNOWN_MAX) fail('scope-too-large'); epochs.add(epoch);
  };
  const roots = new Set(plan.roots), stored = new Set<string>();
  try {
    current();
    if (ledger.record.eventId !== plan.head || ledger.record.familyId !== plan.familyId) fail('state-not-ready');
    const source = liveEpochBinding(ledger, plan.device, plan.person);
    if (!source) fail('sender-not-bound');
    if (source.bindingFactId !== plan.binding) fail('state-not-ready');
    const proof = ledger.facts.get(plan.binding);
    if (!proof || proof.vaultOwner !== plan.person || proof.tierId !== plan.bindingTier || proof.tierName !== 'family' || proof.epochId !== plan.bindingEpoch) fail('state-not-ready');
    // The `family` shape delivers the binding's own tier; the `own` shape never does (the binding is in the guardian's `family` tier).
    if ((plan.tierClass === 'family') !== (plan.bindingTier === plan.tier)) fail('invalid-local-state');
    for (const epoch of plan.metadata.epochs) promise(epoch);
    for (const fp of baseline.rootFrontier(plan.tier)) roots.add(fp);
    for (const fp of roots) promise(firstEpoch(fp));
    promise(plan.proofEpoch);
    let occurrences = 0;
    for (const fact of ledger.facts.values()) {
      current(); if (++occurrences > 16384) fail('scope-too-large');
      if (fact.vaultOwner === plan.owner && fact.tierId === plan.tier && fact.tierName === plan.tierClass) promise(fact.epochId);
    }
    root = own(await reads.get(args.keyPrimitives.rootKeyName(plan.vault, plan.metadata.currentRoot))); current();
    if (root === null) fail('no-root');
    if (root.length !== 32 || rootFingerprint(toHex(root)) !== plan.metadata.currentRoot) fail('invalid-local-state');
    selected = baseline.freshWriteTier(plan.owner, plan.tierClass, plan.tier); if (selected) own(selected.key); current();
    if (!selected || selected.tierId !== plan.tier || parseEpochId(selected.epochId)?.fp8 !== plan.metadata.currentRoot.slice(0, 8)) fail('missing-keys');
    const currentEpoch = selected.epochId; promise(currentEpoch);
    let raw: Uint8Array | null = null;
    try {
      raw = own(await reads.get(args.keyPrimitives.epochIndexName(plan.tier))); current();
      if (raw !== null) {
        if (raw.length > EPOCH_INDEX_MAX_BYTES) fail('scope-too-large');
        let decoded: unknown;
        try { decoded = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)); } catch { fail('invalid-local-state'); }
        if (!Array.isArray(decoded)) fail('invalid-local-state');
        if (decoded.length > EPOCHS_KNOWN_MAX) fail('scope-too-large');
        for (let index = 0; index < decoded.length; index++) { const value: unknown = decoded[index]; if (typeof value !== 'string') fail('invalid-local-state'); promise(value); stored.add(value); }
      }
    } finally { release(raw); }
    raw = null;
    try {
      raw = own(await reads.get(epochSetName(plan.tier))); current();
      if (raw !== null) {
        const set = parseEpochSet(raw, { familyId: plan.familyId, recipientPerson: plan.person, vaultOwner: plan.owner, vaultId: plan.vault, tierId: plan.tier, tierClass: plan.tierClass }, { HEX32, HEX64, isPlainObject, parseEpochId });
        for (const epoch of Object.keys(set.epochs)) { promise(epoch); stored.add(epoch); }
      }
    } finally { release(raw); }
    // Spec 04 §5: more than a receiver takes are left out in a set order, never a reason to send none.
    // Where there are more, those without a key here take none of the room.
    const fp8 = plan.metadata.currentRoot.slice(0, 8), always = [currentEpoch, plan.proofEpoch];
    const here = (epoch: string): boolean => {
      if (always.includes(epoch) || stored.has(epoch) || parseEpochId(epoch)!.fp8 === fp8) return true;
      const key = own(baseline.freshKeyFor(plan.tier, epoch)), is = key !== null; release(key); return is;
    };
    const known = epochs.size > EPOCHS_SENT_MAX ? new Set([...epochs].filter(epoch => { current(); return here(epoch); })) : epochs;
    const sent = chooseEpochs(ledger, plan.tier, known, [...always, ...[...roots].sort().map(firstEpoch).filter(epoch => known.has(epoch))]);
    let lacking = epochs.size - known.size;
    for (const epoch of sent.epochs.sort(compareEpoch)) {
      current(); let held: Uint8Array | null = null, fresh: Uint8Array | null = null, legacy: Uint8Array | null = null, derived: Uint8Array | null = null;
      try {
        // Spec 04 §6: a reader keeps one key for an epoch, and a second that differs would hold all that comes with it. So of several it is the one that what is written there was first written under, from every
        // sender, also for the current one. Where nothing is, none goes, but for the two that always do.
        const all = baseline.keyFor.all?.(plan.tier, epoch), alike = all?.keys ?? []; for (const x of alike) own(x.key);
        if (all?.several && alike.length > 1) {
          const first = firstRoot(ledger, plan.tier, epoch), one = first === null && !always.includes(epoch) ? null : own(oneKey(baseline.keyFor, plan.tier, epoch, first)); for (const x of alike) release(x.key);
          if (one) { keys.set(epoch, new Uint8Array(one)); release(one); } else lacking++;
          current(); continue;
        }
        for (const x of alike) release(x.key);
        held = own(baseline.keyFor(plan.tier, epoch)); fresh = own(baseline.freshKeyFor(plan.tier, epoch));
        legacy = own(await reads.get(args.keyPrimitives.epochKeyName(plan.tier, epoch))); current();
        if (parseEpochId(epoch)!.fp8 === fp8) derived = own(tierKey(toHex(root), epoch, plan.tier));
        const candidate = fresh ?? legacy ?? derived;
        // The current epoch's key always goes, with every earlier one that is here (04 §5): a key that isn't holds none of them up.
        if (!candidate) { if (always.includes(epoch)) fail('missing-keys'); lacking++; continue; }
        if ([held, fresh, legacy, derived, ...(epoch === currentEpoch ? [selected.key] : [])].some(value => value && !equalBytes(value, candidate))) fail('invalid-local-state');
        keys.set(epoch, new Uint8Array(candidate)); current();
      } finally { release(held); release(fresh); release(legacy); release(derived); }
    }
    const rest = [...keys.keys()].filter(epoch => epoch !== plan.proofEpoch), chunks: string[][] = [];
    // From the top, and the last one filled up with keys that another brings too: of several every one is full, so who lacks one can tell by how many it has, whichever came first (04 §1).
    for (let end = rest.length; end > 0 || !chunks.length; end -= 63) chunks.unshift([plan.proofEpoch, ...rest.slice(Math.max(0, end - 63), Math.max(end, Math.min(63, rest.length)))]);
    current();
    // The `family` shape keeps its original digest basis; the `own` shape has its own label and names the child. The `audience` label names no class of
    // reader since other guardians read it too (Ruling 6); a new label means each audience's wraps are staged once more after the upgrade.
    const label = plan.tierClass === 'family' ? ['fathom-owner-family-epochs', 2] : plan.tierClass === 'own' ? ['fathom-child-own-epochs', 2, plan.owner]
      : ['fathom-audience-epochs', 2, plan.tierName, plan.readers];
    const digest = wireDigest(JSON.stringify([...label, plan.familyId, plan.head, plan.person, plan.device, plan.vault, plan.tier,
      plan.binding, plan.proofEpoch, plan.metadata.currentRoot, currentEpoch, [...roots].sort(), [...keys].map(([epoch, key]) => [epoch, toHex(key)]), chunks]));
    current(); return { plan, currentEpoch, keys, chunks, digest, left: sent.left, lacking };
  } catch (error) { dispose(); throw error; }
  finally { release(root); release(selected?.key ?? null); }
}
