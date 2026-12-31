import { type Fathom, HEX64, itemKey, parseEpochId, type SaveRequest, type Snapshot } from '../core';
import { listedDevice, removedHere, removedUnbound } from '../core/bindings/signer-only';
import { isPlainObject } from '../core/facts/content';
import { lostRoot } from '../core/keys/lost-root';
import { copiedNotes, countedFields, versionsOf } from '../core/keys/root-notes';
import { currentRootFp, currentWriteEpoch, highestEpochNumber, isAudienceTier, parseVaultConfig, registeredAudience } from '../core/keys/ring-metadata';
import type { VaultEntry } from '../core/family/record';
import { type PendingCut, unbatchedCount } from './child-devices';

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
/** The number of an entry in a tier's list of epochs, where it is one of that root's; else 0. */
function numberOf(e: unknown, fp: string): number {
  const id = isObject(e) && typeof e['id'] === 'string' && e['root_fp'] === fp ? parseEpochId(e['id']) : null;
  return id?.fp8 === fp.slice(0, 8) ? id.n : 0;
}
/** The highest number that counts of that root's epochs in the list (04 §1). */
const topOf = (list: readonly unknown[], fp: string): number => highestEpochNumber(list.map((e) => numberOf(e, fp)));
/** Whether an entry can stay in a list that is written on: any but one with more digits than an epoch has. No key goes by such a name, and nobody sends the keys of a tier that lists one. */
const inRange = (e: unknown): boolean => !(isObject(e) && typeof e['id'] === 'string' && /^e[1-9][0-9]{9,}-/.test(e['id']));
/** The devices that these entries name as removed. */
const namedOn = (epochs: readonly unknown[]): string[] => epochs.flatMap((e) => (isObject(e) && Array.isArray(e['removed']) ? (e['removed'] as unknown[]).filter((d): d is string => typeof d === 'string') : []));
/**
 * The devices whose removal a tier's list answers under that root: none where it lists no epoch of it that counts. Of that root's epochs only the last ones in a row say anything, up to the highest that counts: one
 * beyond isn't written under, and what stands above a missing number wasn't made by moving on from the ones below it, so its key can be with a device that those name.
 */
function answeredOn(list: readonly unknown[], fp: string): string[] {
  const top = topOf(list, fp), numbers = new Set(list.map((e) => numberOf(e, fp)).filter((n) => n > 0)); let from = top;
  if (!numbers.has(top)) return [];
  while (numbers.has(from - 1)) from--;
  return namedOn(list.filter((e) => !isObject(e) || e['root_fp'] !== fp || numberOf(e, fp) >= from && numberOf(e, fp) <= top));
}

/** The vault's accepted configuration, with only the root notes that count (04 §6). */
function countedConfig(snap: Snapshot, entry: VaultEntry): unknown {
  const state = snap.model.items.get(itemKey(entry.pubkey, entry.vaultId, 'vault.config'))?.result.state;
  return state && !state.tombstoned ? countedFields(snap, entry, state.fields) : undefined;
}
/** The vault's current root, by the one rule the key ring uses (`currentRootFp`, 06 §6): the record's, or the single successor note that counts (04 §6), marked `current` with a
 * higher `n` than the record's `root_n`; two different roots tied at the highest `n` are no usable successor, so the record's root stays. */
export function currentRootOf(snap: Snapshot, entry: VaultEntry): string {
  const raw = countedConfig(snap, entry);
  return currentRootFp(entry, parseVaultConfig(raw, entry.vaultId, new Set(Object.values(entry.tiers)), { HEX64, isPlainObject, parseEpochId }));
}

/** The tier's current epoch as the accepted config names it, by the key ring's rule (`currentWriteEpoch`, 06 §6): the highest-`n` epoch of the current root that counts. */
export const currentEpochOf = (snap: Snapshot, entry: VaultEntry, tierId: string): string => newestEpochOf(snap, entry, tierId, currentRootOf(snap, entry));
/** The newest epoch of a tier under one of the vault's roots, as the accepted config names it. */
export function newestEpochOf(snap: Snapshot, entry: VaultEntry, tierId: string, rootFp: string): string {
  return currentWriteEpoch(tierId, rootFp, parseVaultConfig(countedConfig(snap, entry), entry.vaultId, new Set(Object.values(entry.tiers)), { HEX64, isPlainObject, parseEpochId }), [], parseEpochId);
}

type Note = Record<string, unknown>;
/** Every root the versions note, each as the last one that names it has it. */
const notesOf = (versions: ReturnType<typeof versionsOf>): Note => Object.assign({}, ...versions.map((v) => v.roots)) as Note;

/**
 * The configuration with that root's note back in it: every root and every epoch that any version names, nothing taken out, and each root's note says whose it is. A device that only versions without this root name as removed can have got its
 * first key, so a tier with such a one goes on to the root's next epoch in the same change. Null where nothing is lost. Worked out from the accepted versions alone, so every phone writes the same.
 */
export function rootBack(snap: Snapshot, entry: VaultEntry): { req: SaveRequest; factIds: readonly string[] | null } | null {
  const lost = lostRoot(snap, entry); if (!lost) return null;
  const versions = versionsOf(snap, entry), roots: Note = { [entry.rootFp]: { current: false, n: entry.rootN } }, tiers: Record<string, Note> = {};
  for (const [fp, info] of Object.entries(notesOf(versions))) roots[fp] = isObject(info) ? { ...info, current: fp === lost.fp } : info;
  const answered = new Map<string, Set<string>>();
  for (const v of versions) for (const [tierId, tier] of Object.entries(v.tiers)) {
    if (!isObject(tier)) continue;
    const list = Array.isArray(tier['epochs']) ? tier['epochs'] as unknown[] : [], epochs = (tiers[tierId]?.['epochs'] as unknown[] | undefined ?? []).slice();
    for (const e of list) {
      const at = isObject(e) ? epochs.findIndex((x) => isObject(x) && x['id'] === e['id'] && x['root_fp'] === e['root_fp']) : -1, names = [...new Set(namedOn([e, epochs[at]]))].sort();
      if (at < 0) epochs.push(e); else epochs[at] = { ...(epochs[at] as Note), ...(e as Note), ...(names.length > 0 ? { removed: names } : {}) };
    }
    tiers[tierId] = { ...tier, epochs };
    for (const d of answeredOn(list, lost.fp)) answered.set(tierId, (answered.get(tierId) ?? new Set()).add(d));
  }
  for (const [tierId, tier] of Object.entries(tiers)) {
    const epochs = tier['epochs'] as unknown[], left = [...new Set(namedOn(epochs))].filter((d) => !answered.get(tierId)?.has(d)).sort();
    if (left.length > 0) moveOn(epochs, lost.fp, left);
    tier['epochs'] = epochs.filter(inRange);
  }
  const factIds = snap.model.items.get(itemKey(entry.pubkey, entry.vaultId, 'vault.config'))?.result.state?.factIds ?? null;
  return { req: { vaultOwner: entry.pubkey, tierName: Object.hasOwn(entry.tiers, 'keepers') ? 'keepers' : 'private', content: { type: 'vault.config', item: entry.vaultId, op: 'edit', set: { roots: copiedNotes(snap, entry, roots), tiers } } }, factIds };
}
/** Adds the next epoch of a root to a tier's list, one above the highest that counts, after its first one where the list hasn't got it. */
function moveOn(list: unknown[], fp: string, removed: readonly string[]): string {
  const fp8 = fp.slice(0, 8);
  if (!list.some((e) => isObject(e) && e['id'] === `e1-${fp8}` && e['root_fp'] === fp)) list.push({ id: `e1-${fp8}`, root_fp: fp });
  const numbers = list.map((e) => numberOf(e, fp)), added: Record<string, unknown>[] = []; let n: number;
  // The new number can lead up to one that didn't count before, and that one's key can be with anybody: then the tier goes past it too, in the same change. The last one names the removed devices.
  do { n = highestEpochNumber(numbers) + 1; numbers.push(n); added.push({ id: `e${n}-${fp8}`, root_fp: fp }); } while (highestEpochNumber(numbers) !== n);
  if (removed.length > 0) added.at(-1)!['removed'] = [...removed].sort();
  list.push(...added);
  return `e${n}-${fp8}`;
}

/**
 * The `vault.config` change of a rotation without a re-root (spec 04 §6, "a device removed" for a device that held epoch keys but no root): each named tier
 * moves to the next epoch of the vault's current root, `e<n+1>-<first 8 hex of its fingerprint>`, after the epochs it already lists (kept, so old facts stay
 * readable). The new key is derived from the root as usual, so root holders read and write it at once; readers without the root get it by epoch delivery
 * (04 §5), which goes only to devices still bound. `removed` names the removed devices the rotation answers, on the new epoch (decided here, M4 task 10): it
 * marks the rotation done for them, and no device ever delivers an epoch of that tier to a device it names. Saved where the config lives (06 §4: `keepers` for a child, `private` for an adult). `null` when the vault
 * has none of the named tiers, or where the new epochs couldn't be read back from it as the current ones: such a configuration would change nothing and be written again and again.
 * An audience tier moves only when the config already holds it as that audience (`registeredAudience`, U10): its entry is never made here from the record's
 * label, which is the managing guardian's to write, so a relabelled `private` tier gets no audience entry and stays out of the fan-out. A fixed tier with no
 * entry gets one with the owner as its member, as before.
 */
export function rotationConfig(snap: Snapshot, entry: VaultEntry, tierNames: readonly string[], removed: readonly string[] = []): { req: SaveRequest; epochs: Readonly<Record<string, string>> } | null {
  const state = snap.model.items.get(itemKey(entry.pubkey, entry.vaultId, 'vault.config'))?.result.state ?? null;
  const live = state !== null && !state.tombstoned ? state : null;
  const fp = currentRootOf(snap, entry);
  const tiers: Record<string, unknown> = isObject(live?.fields['tiers']) ? { ...(live!.fields['tiers'] as Record<string, unknown>) } : {};
  const epochs: Record<string, string> = {};
  for (const [name, tierId] of Object.entries(entry.tiers)) {
    if (!tierNames.includes(name) || isAudienceTier(name) && !registeredAudience(live?.fields, tierId, name)) continue;
    const was = tiers[tierId];
    const t: Record<string, unknown> = isObject(was) ? { ...was } : { name, members: [entry.pubkey] };
    const list: unknown[] = Array.isArray(t['epochs']) ? (t['epochs'] as unknown[]).filter(inRange) : [];
    epochs[tierId] = moveOn(list, fp, removed);
    tiers[tierId] = { ...t, epochs: list };
  }
  const read = parseVaultConfig({ vault: entry.vaultId, ...live?.fields, tiers }, entry.vaultId, new Set(Object.values(entry.tiers)), { HEX64, isPlainObject, parseEpochId });
  if (Object.keys(epochs).length === 0 || Object.entries(epochs).some(([tierId, epoch]) => currentWriteEpoch(tierId, fp, read, [], parseEpochId) !== epoch)) return null;
  const tierName = Object.hasOwn(entry.tiers, 'keepers') ? 'keepers' : 'private';
  const content = live
    ? { type: 'vault.config' as const, item: entry.vaultId, op: 'edit' as const, set: { tiers } }
    : { type: 'vault.config' as const, item: entry.vaultId, op: 'create' as const, set: { vault: entry.vaultId, roots: copiedNotes(snap, entry, notesOf(versionsOf(snap, entry))), tiers } };
  return { req: { vaultOwner: entry.pubkey, tierName, content }, epochs };
}

/** Whether this device delivered (staged for delivery, handed over in a child's set-up packet, or gave to a child profile it hosts) epoch `epoch` of tier
 * `tierId` to `device`, by its own delivery evidence (`Fathom.deliveredEpochs`: the fan-out's staged proofs and the hand-over records, rulings F7 and F8). */
export type SentTo = (tierId: string, epoch: string, device: string) => boolean;

/** A rotation still owed (04 §6): `tierNames` of `entry`'s vault move to their next epoch, answering the removal of `removed`. */
export interface RotationStep {
  entry: VaultEntry;
  tierNames: readonly string[];
  removed: readonly string[];
}

/**
 * Every device a rotation of `tierId` already answered: the `removed` lists on the tier's epochs in the accepted `vault.config`. A list with no epoch of the vault's current root answers nothing (04 §6): the phone
 * that wrote it knew only an older root, and the current one's first key can have gone to a device it names. Nor does one on an epoch whose number doesn't count, or below a missing number (04 §1).
 */
function answered(snap: Snapshot, entry: VaultEntry, tierId: string): Set<string> {
  const state = snap.model.items.get(itemKey(entry.pubkey, entry.vaultId, 'vault.config'))?.result.state;
  const tier = state && !state.tombstoned && isObject(state.fields['tiers']) ? (state.fields['tiers'] as Record<string, unknown>)[tierId] : undefined;
  return new Set(isObject(tier) && Array.isArray(tier['epochs']) ? answeredOn(tier['epochs'] as unknown[], currentRootOf(snap, entry)) : []);
}

/**
 * The rotations a guardian's device owes after another person's device was removed (04 §6 "a device removed": every tier the device held keys for moves to the
 * next epoch; decided here, M4 tasks 10 and 11c): for a removed device of a child or of another adult (every adult the record lists is a guardian, 01 §3), this
 * guardian's own `family` tier (every member's devices get it, 04 §5) and each audience tier of this guardian's vault that the device's person reads (every other
 * guardian, from the record, Ruling 6; a child that the tier's config `members` name), when the vault's config holds it as that audience (`registeredAudience`, U10);
 * and, for each child with a link from this guardian whose vault's current root this device holds (`holdsRoot`), the child's `own` tier for that child's removed
 * devices. Each guardian rotates only tiers of its own vault (it holds that vault's root, 04 §5) and of its linked children's, never another adult's. Owed for every
 * removed device no rotation of that tier answered yet. Read from the ledger and the accepted configs alone, so any of the guardian's devices finds the same work
 * again after a crash or reload. A child's device holds no root, so nothing is re-rooted for it; an adult's removed device held its own vault's root and, for a
 * guardian, every child's, and those vaults are re-rooted by that adult's removal flow (04 §6 step 4, M4 task 9), so this guardian owes nothing for them, and
 * nothing for its own removed devices (its own removal flow re-roots its vault, which moves every tier to the new root's first epoch).
 * Removed means in effect (the device has cuts): a pending removal only withholds deliveries (`removalNamedDevices`), and a void one names nothing.
 * A tier is also owed for a removed device a rotation already answered when this device itself delivered the tier's current epoch to it (`sent`), by its
 * fan-out or in a child's set-up packet (ruling F7): two rotations at once, where this device's version lost the fold after it had delivered that epoch to a
 * device the winning version names, or another device wrote the same epoch id without having seen this device's config (04 §6, M4 task 10).
 */
export function pendingRotations(snap: Snapshot | null, person: string, holdsRoot: (entry: VaultEntry) => boolean, sent: SentTo = () => false): RotationStep[] {
  const record = snap?.ledger.record;
  if (!snap || !record || !record.guardians.some((g) => g.pubkey === person)) return [];
  const children = new Set(record.children.map((c) => c.pubkey));
  // Another adult's devices count as a child's do for this guardian's own tiers (M4 task 11c); this guardian's own removed devices never (its re-root covers them).
  const others = new Set(record.guardians.map((g) => g.pubkey).filter((p) => p !== person));
  const removed = new Map<string, string[]>();
  for (const [device, b] of snap.ledger.devices) {
    if (!children.has(b.person) && !others.has(b.person) || !removedHere(snap.ledger, device)) continue;
    removed.set(b.person, [...(removed.get(b.person) ?? []), device]);
  }
  // One whose binding can't be read here is whoever's the record lists it for (02 §4).
  for (const device of removedUnbound(snap.ledger)) for (const person of [...children, ...others]) if (listedDevice(record, person, device)) removed.set(person, [...(removed.get(person) ?? []), device]);
  const steps: RotationStep[] = [];
  const own = record.vaults.find((v) => v.pubkey === person);
  const all = [...removed.values()].flat();
  // Owed for `d` on `tierId`: no rotation answered it yet, or this device itself delivered the tier's current epoch to `d` (its own staging evidence). The
  // second case is a concurrent rotation: another device's version naming `d` won the fold, but this device had already delivered that same epoch, under its own
  // version, to `d` (keys are derived from root, epoch and tier, so both versions' epoch is one key). The next epoch, naming `d`, never reaches it.
  const owed = (entry: VaultEntry, tierId: string, devices: readonly string[]): string[] => {
    const done = answered(snap, entry, tierId);
    let epoch: string | null = null;
    return devices.filter((d) => !done.has(d) || sent(tierId, (epoch ??= currentEpochOf(snap, entry, tierId)), d)).sort();
  };
  if (own?.tiers['family'] !== undefined && holdsRoot(own)) {
    const left = owed(own, own.tiers['family'], all);
    if (left.length > 0) steps.push({ entry: own, tierNames: ['family'], removed: left });
    // Each audience tier of this guardian's vault whose readers include a person with a removed device (that device may hold it, 04 §5): every other guardian
    // in the record, whatever the config's frozen `members` list (Ruling 6, 09 §3), and the children those `members` name.
    const state = snap.model.items.get(itemKey(own.pubkey, own.vaultId, 'vault.config'))?.result.state;
    const tiers = state && !state.tombstoned && isObject(state.fields['tiers']) ? state.fields['tiers'] as Record<string, unknown> : {};
    for (const [name, tierId] of Object.entries(own.tiers).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      // Only a tier this vault's own config holds as that audience (U10): the record's label alone is the managing guardian's to write.
      if (!registeredAudience(state && !state.tombstoned ? state.fields : undefined, tierId, name)) continue;
      const tier = tiers[tierId], members = isObject(tier) && Array.isArray(tier['members']) ? (tier['members'] as unknown[]) : [];
      const reads = (p: string): boolean => others.has(p) || children.has(p) && members.includes(p);
      const left = owed(own, tierId, [...removed].filter(([p]) => reads(p)).flatMap(([, devices]) => devices));
      if (left.length > 0) steps.push({ entry: own, tierNames: [name], removed: left });
    }
  }
  // A child's `own` tier, for that child's removed devices only (an adult's removed device held the child's root, and its own removal flow re-roots that vault).
  for (const child of record.children) {
    const entry = record.vaults.find((v) => v.pubkey === child.pubkey), devices = removed.get(child.pubkey) ?? [];
    if (!entry || entry.tiers['own'] === undefined || devices.length === 0 || !child.links.some((l) => l.guardian === person) || !holdsRoot(entry)) continue;
    const left = owed(entry, entry.tiers['own'], devices);
    if (left.length > 0) steps.push({ entry, tierNames: ['own'], removed: left });
  }
  return steps;
}

/** Whether this device holds `entry`'s current root and can write under it (04 §6): it reads the tier only a root gives (`keepers` of a child, `private` of an adult) at that root's first epoch. */
function holdsCurrentRoot(f: Pick<Fathom, 'canReadEpoch' | 'writesUnderRoot'>, snap: Snapshot, entry: VaultEntry): boolean {
  const tier = entry.tiers['keepers'] ?? entry.tiers['private'];
  return tier !== undefined && f.writesUnderRoot(entry.vaultId) && f.canReadEpoch(tier, `e1-${currentRootOf(snap, entry).slice(0, 8)}`);
}

/** The first configuration that this device has to put a root's note back into. */
async function owedNote(f: Pick<Fathom, 'holdsRoot' | 'person'>, snap: Snapshot, tried: ReadonlySet<string>): Promise<NonNullable<ReturnType<typeof rootBack>> & { vaultId: string } | null> {
  const record = snap.ledger.record;
  if (!record.guardians.some((g) => g.pubkey === f.person)) return null;
  for (const entry of record.vaults) {
    if (tried.has(entry.vaultId) || entry.pubkey !== f.person && !record.children.some((c) => c.pubkey === entry.pubkey && c.links.some((l) => l.guardian === f.person))) continue;
    const lost = lostRoot(snap, entry), back = lost && await f.holdsRoot(entry.vaultId, lost.fp) ? rootBack(snap, entry) : null;
    if (back) return { ...back, vaultId: entry.vaultId };
  }
  return null;
}

/** How long a device that is new here waits with a first configuration of its own (`mayBeKnownSoon`). */
const NEW_HERE_SEC = 3600;
/** What `rotateForRemovals` needs to know when to wait: this device, the time, and whether the family's facts have been read since this device opened. Without it nothing waits. */
export interface RotationNow { device: string; now: number; read: boolean }
/**
 * Whether this device had better wait with a first configuration of its own for this vault (04 §6): none counts here, and there can be one, because the family's facts aren't read yet or one lies here that can't be
 * counted or opened yet, as after a restore or a new sign-in until the other parent's keys come. For an hour from this device's binding at most: whoever reads both puts a note back that is left out (`rootBack`).
 * `makeOwedRoots` waits by it too.
 */
export function mayBeKnownSoon(snap: Snapshot, entry: VaultEntry, at: RotationNow | undefined): boolean {
  if (!at || snap.model.items.get(itemKey(entry.pubkey, entry.vaultId, 'vault.config'))?.result.state) return false;
  const bound = snap.ledger.facts.get(snap.ledger.devices.get(at.device)?.bindingFactId ?? '');
  if (!bound || at.now - bound.createdAt >= NEW_HERE_SEC) return false;
  const tier = entry.tiers['keepers'] ?? entry.tiers['private'];
  return !at.read || tier !== undefined && [...snap.ledger.unopened(tier)].some((by) => !removedHere(snap.ledger, by))
    || [...snap.ledger.openedContent].some(([id, c]) => c.type === 'vault.config' && c.item === entry.vaultId && snap.ledger.status.get(id)?.kind === 'parked');
}

/**
 * A judgement of whether this device's evidence shows it delivered a tier's epoch to a removed device (`rotateForRemovals`). "Sent" holds for the session: proofs
 * are only ever added, and the key includes the epoch. "Not sent" holds only while the session's epoch staging generation is still the one observed before the
 * read it came from (`generation`); after any staging commit it is judged again from a fresh read (04 §6).
 */
type Judgement = { sent: true } | { sent: false; generation: number };
/** Per session (a reload or a tab promoted to the writer opens a new `Fathom`, so starts empty). */
const judged = new WeakMap<Fathom, Map<string, Judgement>>();

/**
 * Saves every rotation this guardian's device owes (`pendingRotations`: for removed devices of children and of other adults), in mode 2 only (in mode 1 nothing leaves the device, 04 §6), one `vault.config` change
 * per vault, each against the config it read. Returns how many were saved; a stale config (another device saved first) is left to the next run, which reads
 * the newer one. The ordinary fan-out then delivers the new epochs to the devices still bound. Before that, the note of a root that a later configuration left out is put back (`rootBack`), where this device holds
 * that root: its own vault's and its linked children's.
 */
export async function rotateForRemovals(f: Fathom, at?: RotationNow): Promise<number> {
  let saved = 0, unreadable = false;
  const tried = new Set<string>(), tooLong = new Set<string>();
  const known = judged.get(f) ?? new Map<string, Judgement>(); judged.set(f, known);
  for (let round = 0; round < 32; round++) {
    const snap = f.snapshot(), generation = f.epochStagingGeneration();
    if (!snap || snap.ledger.record.storage.mode !== 2 || !f.writable) return saved;
    const left = await owedNote(f, snap, tried);
    if (f.snapshot() !== snap) continue;
    if (left) {
      tried.add(left.vaultId); // one that can't be saved doesn't hold up what else is owed
      if ((await f.saveMany([left.req], { expectedItems: [{ vaultOwner: left.req.vaultOwner, item: left.vaultId, type: 'vault.config', factIds: left.factIds }] })).ok) saved++;
      continue;
    }
    const holds = (entry: VaultEntry): boolean => holdsCurrentRoot(f, snap, entry);
    // This device's staging evidence is read only when an answered, removed device's delivery is not judged, or was judged "not sent" before a staging commit
    // since (the generation moved). A judgement holds while the device stays cut the same way (the key has its binding and cuts): no device delivers to a
    // device it sees cut, and a staging commits only under the snapshot it planned from, inside the writer lock. One exception (ruling F8, read27 change 5): a
    // guardian's device records what a child profile it hosts already holds even when a removal names that profile's device (a profile given keys before its
    // removal or before the change). That record can commit after a "not sent" was cached for the same key; it is safe only because its commit raises the
    // staging generation, so `current` below drops the cached judgement and the next round reads again. On that path the generation is the guarantee.
    const keyOf = (tierId: string, epoch: string, device: string): string => { const b = snap.ledger.devices.get(device); return `${tierId}|${epoch}|${device}|${b?.bindingFactId}|${b?.cuts.map((c) => c.cut).join(',')}`; };
    const current = (key: string): Judgement | undefined => { const j = known.get(key); return j && (j.sent || j.generation === generation) ? j : undefined; };
    const missing: [string, string, string, string][] = [];
    pendingRotations(snap, f.person, holds, (tierId, epoch, device) => { const key = keyOf(tierId, epoch, device), j = current(key); if (!j) missing.push([key, tierId, epoch, device]); return j?.sent === true; });
    if (missing.length > 0 && !unreadable) {
      // Read afresh in every round that judges, after this round's snapshot was taken; never carried from one round to the next. With the snapshot check below,
      // the read sees every proof there will be for a device this snapshot shows cut.
      const evidence = await f.deliveredEpochs();
      // Unreadable (closed, not the writer, a storage failure, too much evidence): this run carries on without evidence, so ordinary rotations still happen; the
      // evidence-based re-rotation waits for a run that can read it, and nothing is judged or cached from this one.
      if (!evidence) unreadable = true;
      // The snapshot moved during the read: judge nothing from it, take the new snapshot and read again.
      else if (f.snapshot() !== snap) continue;
      else for (const [key, tierId, epoch, device] of missing) {
        // A "sent" is never replaced by "not sent" (a run overlapping this one may have judged it from a later read). A "not sent" keeps the generation
        // observed before this read, not the one now.
        if (known.get(key)?.sent === true) continue;
        known.set(key, evidence.get(tierId)?.get(device)?.has(epoch) === true ? { sent: true } : { sent: false, generation: evidence.stagingGeneration });
      }
    }
    // One that can't be written doesn't hold up the others.
    let next: { entry: VaultEntry; req: SaveRequest } | null = null;
    for (const { entry, tierNames, removed } of pendingRotations(snap, f.person, holds, (tierId, epoch, device) => known.get(keyOf(tierId, epoch, device))?.sent === true)) {
      const change = tooLong.has(entry.vaultId) || mayBeKnownSoon(snap, entry, at) ? null : rotationConfig(snap, entry, tierNames, removed);
      if (change) { next = { entry, req: change.req }; break; }
    }
    if (!next) return saved;
    const { entry, req } = next, state = snap.model.items.get(itemKey(entry.pubkey, entry.vaultId, 'vault.config'))?.result.state ?? null;
    const r = await f.saveMany([req], { expectedItems: [{ vaultOwner: entry.pubkey, item: entry.vaultId, type: 'vault.config', factIds: state?.factIds ?? null }] });
    if (r.ok) saved++; else if (r.reason === 'fact-too-large') tooLong.add(entry.vaultId); else return saved;
  }
  return saved;
}

/**
 * A child's device a guardian may remove by choice (02 §4, 04 §6; M4 task 10): bound, and not removed, to a child with a link from this guardian, in mode 2, and
 * not a child profile on this device (that one is removed as a profile, 15 §3). What removing it would cut is counted as for an old device.
 */
export function chosenChildDevice(snap: Snapshot | null, guardian: string, device: string, keep: ReadonlySet<string>): PendingCut | null {
  const record = snap?.records.at(-1);
  if (!snap || !record || record.storage.mode !== 2 || !record.guardians.some((g) => g.pubkey === guardian) || keep.has(device)) return null;
  const b = snap.ledger.devices.get(device);
  if (!b || b.cut !== null || b.cuts.length > 0 || snap.ledger.conflicts.has(device)) return null;
  const child = record.children.find((c) => c.pubkey === b.person);
  if (!child || !child.links.some((l) => l.guardian === guardian)) return null;
  return { child: child.pubkey, name: child.name, device, count: unbatchedCount(snap, device, child.pubkey) };
}
