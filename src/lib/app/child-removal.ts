import {
  countedContent,
  deviceItemId,
  type Fathom,
  type Held,
  HEX32,
  HEX64,
  KIND_FACT,
  type KeyStore,
  newId,
  type Snapshot,
  unconfirmedCount,
  heldPastChain,
} from '../core';
import { roomForDevice } from '../core/family/device-room';
import { signChildRemoval } from './child-devices';
import { batchOwnRemoval } from './device-removal';
import { staysRemoved } from './removal-signature';
import { prune, publishOwn, takeFor } from './exchange';
import { ADD_CHILD_FLOW, addMaking, endAcceptedAdd } from './family';
import { clearFlow, noteFlow } from './family-making';
import { childProfileKeyName, childProfileProgressName, CorruptValue, readSealedJson, removeChildName, writerLockName, writeSealedJson } from './key-names';
import { type ProfileRow, recordRole, removeProfile, updateProfile } from './profiles';
import { type PendingOutcome, type WaitCause } from './runtime';
import type { SessionHost } from './runtime-ports';
import { ask, beginChildProfile, childProfileFlowId, type ChildPorts, childSessionLimits, haltFlow, handRecord, liveFathom, profileOf, profileRequests, readChildProfileProgress, releaseGuardianLock, runChildProfile, runGuarded, saved, stop, trackedFlow, unlistedChildProfile, withChildSession } from './child-profile';

// Removing a child's profile from this device, and setting it up again (spec 02 §4, 15 §3). Apart from child-profile.ts, which the runtime loads at the start: this is only needed in Settings.

const nameOf = (e: unknown): string => (e instanceof Error ? e.name : '');
const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

// ---- removing a child profile -----------------------------------------------------------------------------------------------------------------

/** `begun`: not confirmed. `confirmed`: the closing batch is next. `closed`: the cut is known and kept. `removed`: the removal is saved; the profile is destroyed next. */
export type RemoveChildState = 'begun' | 'confirmed' | 'closed' | 'removed';
const RM_STATES: readonly string[] = ['begun', 'confirmed', 'closed', 'removed'];
const rmAt = (s: RemoveChildState): number => RM_STATES.indexOf(s);

export interface RemoveChildProgress {
  v: 1;
  state: RemoveChildState;
  profileId: string;
  child: string;
  device: string;
  name: string;
  /** Remove even if the child's work after its last batch cannot be covered by a closing batch (it is then dropped, spec 02 §4). */
  dropUnconfirmed: boolean;
  /** From `closed`: the cut, `<n>:<batch id>` or `0` (spec 02 §4). */
  cut: string | null;
  /**
   * "Set up {name}'s profile again" (spec 15 §3 "A child profile whose key the guardian doesn't hold"): the removal is followed by a new profile for the same child, with this id,
   * device label and platform, rebuilt by the replay from this guardian's profile. The guardian holds no key that opens the old profile, so no closing batch is asked of it (its work
   * after its last batch the guardian holds can be lost, which the person was warned of) and the cut is that batch. Null for a plain removal.
   */
  again: { profileId: string; label: string; platform: string } | null;
  /** What the question the person said yes to named. Null before the yes, and in a progress an earlier version saved: nothing is known to have been said then. */
  told: RemovalTold | null;
}

/** What a yes to a removal covers: the profile as it stood when it was asked about, and what was said to go with it (spec 15 §3). */
export interface RemovalTold {
  /** It was the profile a given-up add left (01 §5). */
  unlisted: boolean;
  /** The record held the child's guardian link. */
  linked: boolean;
  /** How many of the child's items were said to be lost. */
  lost: number;
  /** The newest counter the child's database held: what is newer was not there to be named. */
  upTo: number;
  /** The drafts in the child's database, by id: they are only there, so they go with the profile. */
  drafts: string[];
}

export async function readRemoveChildProgress(ks: KeyStore, profileId: string): Promise<RemoveChildProgress | null> {
  const name = removeChildName(profileId);
  const o = await readSealedJson(ks, name);
  if (o === null) return null;
  if (o['v'] !== 1 || typeof o['state'] !== 'string' || !RM_STATES.includes(o['state']) || o['profileId'] !== profileId) throw new CorruptValue(name);
  if (typeof o['child'] !== 'string' || !HEX64.test(o['child']) || typeof o['device'] !== 'string' || !HEX64.test(o['device']) || typeof o['name'] !== 'string') throw new CorruptValue(name);
  if (typeof o['dropUnconfirmed'] !== 'boolean' || !(o['cut'] === null || typeof o['cut'] === 'string')) throw new CorruptValue(name);
  const a = o['again'];
  if (!(a === undefined || a === null || (isObject(a) && typeof a['profileId'] === 'string' && HEX32.test(a['profileId']) && typeof a['label'] === 'string' && typeof a['platform'] === 'string'))) throw new CorruptValue(name);
  const again = isObject(a) ? { profileId: a['profileId'] as string, label: a['label'] as string, platform: a['platform'] as string } : null;
  const t = o['told'];
  if (!(t === undefined || t === null || (isObject(t) && typeof t['unlisted'] === 'boolean' && typeof t['linked'] === 'boolean' && Number.isSafeInteger(t['lost']) && Number.isSafeInteger(t['upTo']) && Array.isArray(t['drafts']) && t['drafts'].every((x) => typeof x === 'string')))) throw new CorruptValue(name);
  const told = isObject(t) ? { unlisted: t['unlisted'] as boolean, linked: t['linked'] as boolean, lost: t['lost'] as number, upTo: t['upTo'] as number, drafts: t['drafts'] as string[] } : null;
  return { v: 1, state: o['state'] as RemoveChildState, profileId, child: o['child'], device: o['device'], name: o['name'], dropUnconfirmed: o['dropUnconfirmed'], cut: o['cut'], again, told };
}

const writeRemoveProgress = (ks: KeyStore, p: RemoveChildProgress): Promise<void> => writeSealedJson(ks, removeChildName(p.profileId), { ...p });

export type BeginRemoveResult = { ok: true } | { ok: false; reason: 'no-profile' | 'not-a-child-profile' | 'no-escrow' | 'not-a-guardian' | 'running' | 'not-managing-guardian' | 'too-many-devices' };

/**
 * Starts removing a child's profile from this device (spec 02 §4, 15 §3 "a guardian can always open, reset or remove a child's profile"): checks that the
 * session is a guardian's, that the profile is a child's and that the guardian holds its key, and saves the progress. Register `runRemoveChildProfile`
 * with `session.addHostPending` next.
 */
export async function beginRemoveChildProfile(
  host: Pick<SessionHost, 'profile' | 'fathom' | 'keyStore'>,
  ports: Pick<ChildPorts, 'db'>,
  args: { profileId: string; dropUnconfirmed?: boolean },
): Promise<BeginRemoveResult> {
  return beginRemove(host, ports, args, null, null);
}

/**
 * "Set up {name}'s profile again" (spec 15 §3 "A child profile whose key the guardian doesn't hold"): for a child profile this guardian cannot open, the removal below with no
 * closing batch asked of the child (the guardian cannot open the profile to ask; what the child wrote after the last batch this profile holds can be lost, which the screen
 * warns of first) and then a new profile for the same child, rebuilt by the replay from what this guardian's profile holds (05 §4), with a new device key the record lists. Register
 * `runRemoveChildProfile` with `session.addHostPending` next, as for a removal; the new profile is made by that run.
 */
export async function beginSetUpAgain(
  host: Pick<SessionHost, 'profile' | 'fathom' | 'keyStore'>,
  ports: Pick<ChildPorts, 'db' | 'rng' | 'openChildKeyStore' | 'openStore' | 'locks' | 'clock'>,
  args: { profileId: string; label: string; platform: string },
): Promise<BeginRemoveResult> {
  if (args.label.length < 1 || args.label.length > 64 || args.platform.length < 1 || args.platform.length > 32) return { ok: false, reason: 'not-a-child-profile' };
  const rec = host.fathom().snapshot()?.records.at(-1);
  if (rec && rec.managing !== host.profile.person) return { ok: false, reason: 'not-managing-guardian' };
  return beginRemove(host, ports, { profileId: args.profileId, dropUnconfirmed: true }, { profileId: newId(ports.rng), label: args.label, platform: args.platform }, (row, key) => willNotOpen(ports, row, key));
}

/** What "Set up {name}'s profile again" will lose (spec 15 §3 "A child profile whose key the guardian doesn't hold"), told in the first warning. */
export type SetUpAgainLoss = { ok: true; lost: number; linked: boolean; /** The family has a removal of the profile already, so the guardian's profile can't confirm what is past its cut. */ removed: boolean; /** Drafts the child has not finished: they are on this device only. */ drafts: number } | { ok: false; reason: 'no-profile' | 'not-a-child-profile' | 'no-family-record' };

/**
 * How many of the child's items the set-up-again will lose, for the first warning. The guardian first takes what the exchange holds for it. With a guardian link from the child the guardian
 * signs closing batches over every fact of the child device it holds, so only the child's facts that never reached this profile are lost: those the child's own database (readable without its key,
 * 05 §4) holds as authored by the device and this profile does not (a fact that is a batch is counted too: its content is sealed). Without a link, the facts this profile holds after the
 * device's last batch are lost as well (the removal is at that batch, 02 §4).
 */
export async function setUpAgainLoss(host: Pick<SessionHost, 'profile' | 'fathom'>, ports: Pick<ChildPorts, 'db' | 'openStore'>, profileId: string): Promise<SetUpAgainLoss> {
  const row = await ports.db.profile(profileId);
  if (!row) return { ok: false, reason: 'no-profile' };
  if (row.role !== 'child') return { ok: false, reason: 'not-a-child-profile' };
  const f = host.fathom();
  if (f.writable) await takeFor(ports.db, host.profile, f);
  const snap = f.snapshot();
  if (snap === null) return { ok: false, reason: 'no-family-record' };
  const now = await standing(ports, snap, row, host.profile.person);
  return { ok: true, lost: now.unreached + now.stray + (now.linked && !now.removed ? 0 : now.held), linked: now.linked, removed: now.removed, drafts: now.drafts.length };
}

/** A child's profile as it stands: what the family has of it, and what only this device has. */
interface Standing {
  unlisted: boolean;
  linked: boolean;
  /** The family already has a removal of this device that applies, or will (`cutEnd`): nothing after its cut can be confirmed any more. */
  removed: boolean;
  /** Facts the profile's own database holds as written by it. */
  written: number;
  /** Those of them this guardian's profile does not hold (a batch among them counts: its content is sealed). */
  unreached: number;
  /** Facts it wrote under a vault the family has since given up (its device was listed again when the child was added anew, 15 §3): no batch can ever cover them, so they are lost with it. */
  stray: number;
  /** Items this guardian's profile holds past the device's last batch; past the cut that will apply, when the family has a removal of it, whatever batch came to cover them since. */
  held: number;
  /** The newest counter in the profile's database, of `unreached`, and of `unreached` and `held` together. */
  upTo: number;
  newestUnreached: number;
  newestLost: number;
  /** The drafts in the profile's database, by id. Whatever becomes of the rest, they are lost: they never leave the device (07 §7). */
  drafts: string[];
  /** Nothing is in the profile's database: a removal that was stopped had already deleted it. */
  empty: boolean;
}

async function standing(ports: Pick<ChildPorts, 'openStore'>, snap: Snapshot, row: ProfileRow, guardian: string): Promise<Standing> {
  const tiers = new Set(snap.records.at(-1)?.vaults.flatMap((v) => Object.values(v.tiers)));
  let written = 0, unreached = 0, stray = 0, newestStray = 0, upTo = 0, newestUnreached = 0;
  const store = await ports.openStore(row.device); // readable without its key (05 §4)
  let empty: boolean, drafts: string[];
  try {
    const rows = await store.events();
    drafts = [...new Set((await store.draftIds()).map((id) => id.split('.')[0]!))]; // a draft's photo or recording is a row of its own, `<id>.<part>`
    empty = rows.length === 0 && drafts.length === 0;
    for (const e of rows) {
      if (!e.authored || e.author !== row.device || e.kind !== KIND_FACT) continue;
      written++;
      upTo = Math.max(upTo, e.c ?? 0);
      if (e.v !== null && !tiers.has(e.v)) {
        stray++;
        newestStray = Math.max(newestStray, e.c ?? 0);
        continue;
      }
      if (snap.ledger.facts.has(e.id) || snap.ledger.status.has(e.id)) continue;
      unreached++;
      newestUnreached = Math.max(newestUnreached, e.c ?? 0);
    }
  } finally {
    await store.close().catch(() => undefined);
  }
  const cut = cutEnd(snap, row), removed = cut !== null;
  const end = cut ?? snap.ledger.chainFor(row.device, row.person).at(-1)?.range[1] ?? 0;
  const held = heldPastChain(snap, row.device, row.person, end);
  let newestLost = Math.max(newestUnreached, newestStray);
  if (held > 0) for (const f of snap.ledger.heldFacts(row.device)) if (f.counter > end && (f.content === null || countedContent(f.content))) newestLost = Math.max(newestLost, f.counter);
  upTo = Math.max(upTo, newestLost); // the family can hold newer ones than the database (one put back from a copy, say)
  return { unlisted: unlistedChildProfile(snap, row), linked: linkedTo(snap, row.person, guardian), removed, written, unreached, stray, held, upTo, newestUnreached, newestLost, drafts, empty };
}

/**
 * The one answer to which cut will apply to a child's device (02 §4), as the last counter it keeps; null when the device isn't removed. All its removals apply in the end, so the earliest
 * decides: the cuts it is under, and those of the accepted removals no batch covers yet. One that turned out void has neither, whatever the device's item still says. A cut keeps up to
 * the end of the batch it names, or of the ones before it while that one is not held; 0 for no batch.
 */
function cutEnd(snap: Snapshot, row: Pick<ProfileRow, 'device' | 'person'>): number | null {
  const cuts = (snap.ledger.devices.get(row.device)?.cuts ?? []).map((c) => c.cut);
  for (const f of snap.ledger.facts.values()) {
    const removal = f.content.type === 'device' && f.vaultOwner === row.person && f.content.item === deviceItemId(row.device) && f.batchN === null && snap.ledger.status.get(f.id)?.kind === 'accepted' ? f.content.set?.['removal'] : undefined;
    // An identity's removal works without a batch: it is among the cuts above when it applies, and void when its guardian's link has gone (02 §4 rule 7).
    if (isObject(removal) && removal['by'] === 'device') cuts.push(typeof removal['cut'] === 'string' ? removal['cut'] : '0');
  }
  if (cuts.length === 0) return null;
  const chain = snap.ledger.chainFor(row.device, row.person);
  return Math.min(...cuts.map((cut) => {
    const [n, id] = cut.split(':'), at = Number(n);
    return chain.slice(0, chain[at - 1]?.eventId === id ? at : Math.max(0, at - 1)).at(-1)?.range[1] ?? 0;
  }));
}

/** Whether a child's profile will not open for good with the key the guardian holds, or with none (spec 15 §3). */
async function willNotOpen(ports: Parameters<typeof withChildSession>[0], row: ProfileRow, key: Uint8Array | null): Promise<boolean> {
  if (key === null) return true;
  const r = await withChildSession(ports, row, key, null, async () => undefined);
  return !r.ok && r.reason !== 'busy';
}

/** Ends the flow that was making a profile which is being set up again: an accepted add, or "Add a child to this device". Safe to repeat. */
async function endMaking(host: Pick<SessionHost, 'profile' | 'keyStore'>, db: ChildPorts['db'], profileId: string): Promise<void> {
  await endAcceptedAdd(host, db, profileId);
  await host.keyStore.delete(childProfileProgressName(profileId));
  await clearFlow(db, host.profile.id, { kind: 'child-profile', profile: profileId });
}

async function beginRemove(
  host: Pick<SessionHost, 'profile' | 'fathom' | 'keyStore'>,
  ports: Pick<ChildPorts, 'db'>,
  args: { profileId: string; dropUnconfirmed?: boolean },
  again: RemoveChildProgress['again'],
  /** For a set-up-again: whether the profile will not open, so that what is making it can never finish. */
  dead: ((row: ProfileRow, key: Uint8Array | null) => Promise<boolean>) | null,
): Promise<BeginRemoveResult> {
  // The record decides who is a guardian (spec 01 §3), not the registry row: a solo adult who has just added a child is one before the profile is reopened.
  const snap = host.fathom().snapshot(), rec = snap?.records.at(-1);
  if (!snap || !rec || recordRole(rec, host.profile.person) !== 'guardian') return { ok: false, reason: 'not-a-guardian' };
  const row = await ports.db.profile(args.profileId);
  if (!row) return { ok: false, reason: 'no-profile' };
  if (row.role !== 'child') return { ok: false, reason: 'not-a-child-profile' };
  // Nothing is asked of a profile the family does not list, so its removal needs no key (a re-key keeps none for it), and it can't be set up again.
  const unlisted = unlistedChildProfile(snap, row);
  if (unlisted && again !== null) return { ok: false, reason: 'not-a-child-profile' };
  // The new device needs a place in the record (01 §3), unless another profile of the child's stays, as then none is made. Said now: once the old profile is gone it is too late.
  if (again !== null && !roomForDevice(rec, row.person) && (await profileOf(ports.db, snap, row.person, row.id)) === null) return { ok: false, reason: 'too-many-devices' };
  const key = await host.keyStore.get(childProfileKeyName(row.id));
  // What is making this profile goes on with it, or is given up first: without the profile it could never end. Only when the profile will not open can it not finish either: then setting it up
  // again takes over. Asked of its own progress: a stop at the very end of an add can leave its noted flow with nothing behind it.
  const adding = await addMaking(host, row.id), making = adding !== null || (await readChildProfileProgress(host.keyStore, row.id)) !== null;
  if (making && (adding === 'under-way' || unlisted || dead === null || !(await dead(row, key)))) {
    key?.fill(0);
    return { ok: false, reason: 'running' };
  }
  if (key === null && again === null && !unlisted) return { ok: false, reason: 'no-escrow' };
  key?.fill(0);
  // Another request is making the child's profile already (this one was not the child's when it began): no second one is begun.
  if (again !== null && (await profileRequests(host, ports.db, row.person)).some((r) => r.profileId !== row.id && !(r.by.kind === 'remove-child' && r.by.profile === row.id))) return { ok: false, reason: 'running' };
  // A request that has not yet asked the child's signer for anything can be asked again with another choice (the person is asked again, naming it);
  // from the cut on the removal is under way and only finishes.
  const running = async (): Promise<boolean> => {
    const had = await readRemoveChildProgress(host.keyStore, row.id);
    return had !== null && rmAt(had.state) > rmAt('confirmed');
  };
  if (await running()) return { ok: false, reason: 'running' };
  // A removal of this profile that is running right now (waiting on the confirmation or the child's signer) is stopped and has ended before the progress is
  // replaced, so it can never write the old choice back over the new one (M2 Task 9 review M2); it starts again from the new progress.
  const halted = [await haltFlow(host.keyStore, removeFlowId(row.id))];
  try {
    if (making) halted.push(await haltFlow(host.keyStore, ADD_CHILD_FLOW), await haltFlow(host.keyStore, childProfileFlowId(row.id)));
    if (await running()) return { ok: false, reason: 'running' }; // it got past the cut while it was being stopped
    // spec 15 §3 "Family flows under way": the plain setting first, then the sealed progress.
    await noteFlow(ports.db, host.profile.id, { kind: 'remove-child', step: 'begun', vault: null, child: row.person, profile: row.id, device: row.device, alone: false, ...(again !== null ? { again: again.profileId } : {}) });
    await writeRemoveProgress(host.keyStore, { v: 1, state: 'begun', profileId: row.id, child: row.person, device: row.device, name: row.name, dropUnconfirmed: args.dropUnconfirmed === true, cut: null, again, told: null });
    if (making) await endMaking(host, ports.db, row.id); // after the progress above, so a stop in between leaves the way on
  } finally {
    for (const resume of halted) resume();
  }
  return { ok: true };
}

/**
 * Removes a child's profile (spec 02 §4, 15 §3): after the person confirms (spec 01 §2), a closing batch of the child's work is asked for first (opening
 * the child's session briefly with the guardian's signer, as the child pass does), so the cut keeps everything the child has done; then the guardian's
 * device writes the device removal at the child device's last batch (an edit of the child's `device` fact, `by: device`, the cut `<n>:<batch id>`), it is
 * published and the guardian's own batch is asked for at once (the removal takes effect once batched); then the profile is destroyed: its KeyStore, its
 * database, its registry row, the escrowed key. With no closing batch possible the flow waits (a signer asleep) or refuses (`unconfirmed-work`: no
 * guardian link, or the batch was refused) unless the guardian chose to drop that work.
 */
export function runRemoveChildProfile(host: SessionHost, ports: ChildPorts, profileId: string, signal: AbortSignal): Promise<PendingOutcome> {
  return trackedFlow(host.keyStore, removeFlowId(profileId), signal, (s) => runGuarded(() => driveRemove(host, ports, profileId, s), ports, s));
}

/** The id a running removal is tracked under, so beginning it again with another choice stops it first (`haltFlow`). */
const removeFlowId = (profileId: string): string => `remove-child:${profileId}`;

async function driveRemove(host: SessionHost, ports: ChildPorts, profileId: string, signal: AbortSignal): Promise<PendingOutcome> {
  const { db } = ports;
  const ks = host.keyStore;
  const first = await readRemoveChildProgress(ks, profileId);
  if (first === null) {
    await clearFlow(db, host.profile.id, { kind: 'remove-child', profile: profileId }); // finished: a crash between the progress and the setting left it behind
    return { status: 'done' };
  }
  let p: RemoveChildProgress = first;
  if (p.again !== null) await endMaking(host, db, profileId); // a stop as it began can have left what was making the profile
  const enter = async (patch: Partial<RemoveChildProgress>): Promise<void> => {
    if (signal.aborted) return stop({ status: 'waiting', cause: 'working' });
    p = { ...p, ...patch };
    await noteFlow(db, host.profile.id, { kind: 'remove-child', step: p.state, vault: null, child: p.child, profile: p.profileId, device: p.device, alone: false, ...(p.again !== null ? { again: p.again.profileId } : {}) });
    await writeRemoveProgress(ks, p);
    await ports.checkpoint?.(`after-persist:remove-child:${p.state}`);
  };
  const effect = (name: string): Promise<void> | void => ports.checkpoint?.(`after-effect:remove-child:${name}`);

  /** The profile as it stands, once this guardian's profile has taken what waits for it. */
  const look = async (row: ProfileRow): Promise<Standing> => {
    const f = liveFathom(host, signal);
    if (!(await takeFor(db, host.profile, f)).complete) return stop({ status: 'waiting', cause: 'working' });
    const snap = f.snapshot();
    if (snap === null) return stop({ status: 'refused', detail: 'no-family-record' });
    return standing(ports, snap, row, host.profile.person);
  };

  /** The child has a guardian link that wasn't there at the yes: what was said to be lost can be confirmed now, so the person is asked again. */
  const newLink = (now: Standing): boolean => p.told?.linked === false && now.linked && !now.removed && !now.unlisted;

  /** The last look found that something the family holds goes too, though a set-up-again closes over what it can: the next question names it. */
  let found = false;
  /** spec 01 §2: removals are confirmed in Fathom first, naming the change and what goes with it. What was said is kept with the yes, which covers no more than that. */
  const question = async (row: ProfileRow): Promise<void> => {
    const now = await look(row);
    // A set-up-again with a guardian link confirms everything this profile holds of the child's work first, so nothing held is dropped.
    const drops = now.unlisted || p.dropUnconfirmed && !(p.again !== null && now.linked);
    // Of a leftover's writing the family may have nothing, so all of it goes. Past a removal the family has, or with no closing batch, so does what no batch covers.
    const lost = now.unlisted ? now.written : now.stray + (drops || now.removed ? now.unreached + now.held : p.again !== null ? now.unreached + (found ? now.held : 0) : 0);
    const ok = await ask(ports.confirm({ kind: 'remove-child-profile', name: p.name, person: p.child, device: p.device, dropsUnconfirmedWork: drops, ...(now.unlisted ? { unlisted: true as const } : lost > 0 ? { lost } : {}), ...(now.drafts.length > 0 ? { drafts: now.drafts.length, ...(p.again !== null ? { draftsSealed: true as const } : now.linked && !now.unlisted && !now.removed ? { keepDrafts: true as const } : {}) } : {}), ...(now.removed ? { removed: true as const } : {}), ...(now.unlisted ? {} : staysRemoved(liveFathom(host, signal).snapshot(), p.device, host.device.pubkey, p.child)) }, signal), signal);
    if (!ok) {
      if (signal.aborted) return stop({ status: 'waiting', cause: 'working' }); // a dialog dismissed because the session closed is not the person declining
      await ks.delete(removeChildName(profileId));
      await clearFlow(db, host.profile.id, { kind: 'remove-child', profile: profileId });
      return stop({ status: 'refused', detail: 'declined' });
    }
    // `dropUnconfirmed` false from here on means that nothing this profile holds may be dropped without a word.
    await enter({ state: 'confirmed', dropUnconfirmed: drops, told: { unlisted: now.unlisted, linked: now.linked, lost, upTo: now.upTo, drafts: now.drafts } });
  };

  /** The child's writer lock, kept from the storing of an identity's removal to the end of `finish`. `busy`: the call that may still store is running, and lets go of it itself once this run is `over`. */
  const writer: { held: Held | null; busy: boolean; over: boolean } = { held: null, busy: false, over: false };
  const letGo = (): void => { writer.held?.release(); writer.held = null; };

  /** spec 15 §3: the closing batch first, so that the cut keeps everything the child has done. Ends at `closed`, or stops; `ask` when it can't be had for something the person was not told of. */
  const close = async (row: ProfileRow): Promise<'closed' | 'ask'> => {
    const key = await ks.get(childProfileKeyName(profileId));
    /** The cut without the child's own session: for a key the guardian does not hold, or one that no longer opens the profile (spec 15 §3). */
    const closeWithoutSession = async (): Promise<'closed' | 'ask'> => {
      // What never reached the exchange can't be covered here, and the identity's removal below can't be taken back.
      const beyondYes = (now: Standing): boolean => newLink(now) || now.unreached + now.stray > (p.told?.lost ?? 0) || (now.unreached > 0 && now.newestUnreached > (p.told?.upTo ?? 0));
      if (beyondYes(await look(row))) return 'ask';
      // spec 15 §3 "Set up {name}'s profile again": no key that opens it, so no child session. With a guardian link from the child, the guardian first signs closing batches over the child's facts it holds and
      // removes the child device with the identity's removal at the last of them (`closeChildDevice`): only what never reached the exchange is lost. Without a link it cannot sign a batch (02 §4
      // rule 7), so the cut is the last batch of the child device's chain this profile holds (`0` for none) and the device removal follows below.
      const f = liveFathom(host, signal);
      let cut: string;
      if (linkedTo(f.snapshot(), row.person, host.profile.person)) {
        // The identity's removal can't be taken back and works at once, so it is stored only under the child's writer lock: nothing they are writing is cut off. The lock is not held while the
        // signer is asked, and the profile is looked at again once it is.
        const free = await ports.locks.tryHold(writerLockName(row.device));
        if (free === null) return stop({ status: 'waiting', cause: 'child-busy' });
        free.release();
        let why: 'busy' | 'ask' | null = null;
        const beforeStore = async (): Promise<boolean> => {
          writer.held = await ports.locks.tryHold(writerLockName(row.device));
          if (writer.held === null) why = 'busy';
          else if (beyondYes(await look(row))) why = 'ask';
          return why === null;
        };
        writer.busy = true;
        const closed = await ask(f.closeChildDevice(host.signer, row.device, { beforeStore }).finally(() => { writer.busy = false; if (writer.over) letGo(); }), signal);
        if (!closed.ok) letGo();
        if (why === 'busy') return stop({ status: 'waiting', cause: 'child-busy' });
        if (why === 'ask') return 'ask';
        if (!closed.ok) {
          if (closed.reason === 'waiting-for-signer') return stop({ status: 'waiting', cause: 'signer' });
          // `more-to-close`: the child wrote more while the signer was asked, and the next round closes over it. The signer has answered, so it is not what this waits for.
          if (closed.reason === 'not-writer' || closed.reason === 'more-to-close') return stop({ status: 'waiting', cause: 'working' });
          // A reason core marks `final` is worded by its own message (settings/errors.ts `finalRecoveryProblem`); the others are shown as a refusal that is asked again on request.
          return stop({ status: 'refused', detail: closed.reason === 'signer-refused' ? 'closing-batch-refused' : closed.final === true ? closed.reason : `close-child: ${closed.reason}` });
        }
        await ports.checkpoint?.('after-effect:closed-held');
        cut = closed.cut;
      } else {
        const snap = f.snapshot();
        // The link went after the person was told nothing is dropped: stop and say so. Asked for again, the confirmation says what is lost.
        if (!p.dropUnconfirmed && (snap === null || heldPastChain(snap, row.device, row.person) > 0)) return stop({ status: 'refused', detail: 'child-link-gone' });
        const chain = snap?.ledger.chainFor(row.device, row.person) ?? [];
        cut = chain.length === 0 ? '0' : `${chain.length}:${chain[chain.length - 1]!.eventId}`;
      }
      await publishOwn(db, host.profile, f, host.store);
      await effect('closed');
      await enter({ state: 'closed', cut });
      return 'closed';
    };
    if (key === null && p.again !== null) {
      return closeWithoutSession();
    }
    if (key === null) return stop({ status: 'refused', detail: 'no-escrow' });
    let cut: string | null = null;
    let shut = false;
    // Whether work may be dropped is decided from this guardian's record, as the confirmation was: the child's own copy can be behind it. (A yes kept by an earlier version said only that a set-up-again drops.)
    const keeps = !p.dropUnconfirmed || (p.again !== null && linkedTo(liveFathom(host, signal).snapshot(), row.person, host.profile.person));
    // spec 15 §3: this child session follows the child pass's limits: the 15-second budget, and it ends at once when the page is hidden.
    const limits = childSessionLimits(ports, signal);
    const ended = (cause: WaitCause): never => stop({ status: 'waiting', cause }); // the budget ran out, the page was hidden or the session closed: nothing is counted, the next round asks again
    try {
      // spec 02 §4 "Ask for the batch first": the child's session is opened briefly with the guardian's signer (as the child pass does, 15 §3).
      const r = await withChildSession(ports, row, key, host.signer, async (c) => {
        await handRecord({ snap: liveFathom(host, signal).snapshot(), store: host.store, keyStore: ks }, c.fathom, row); // its own copy can follow a version that was replaced
        // No 4465 link from the child to this guardian: a batch of the child's cannot be signed here (02 §3 Heartwood families). A guardian who chose to
        // drop the unconfirmed work asks for no closing batch at all: the cut is the child device's last batch it already has.
        // A set-up-again whose profile opens after all is not that choice: with a link the person was told that nothing this profile holds is dropped.
        const guardianLinked = linkedTo(c.fathom.snapshot(), row.person, host.profile.person) && (keeps || p.again !== null);
        for (let i = 0; i < 20; i++) {
          if (limits.signal.aborted) return ended('working');
          if (!guardianLinked || unbatchedCount(c.fathom.snapshot(), row) === 0) break;
          // The budget (or a hidden page) cut a request the signer still holds, and the lane keeps it out: the signer, as in the child pass. The session closing is nothing outside.
          const item = await ask(c.fathom.requestBatch(), limits.signal).catch((e: unknown) => (limits.signal.aborted ? ended(signal.aborted ? 'working' : 'signer') : Promise.reject(e)));
          if (item === null) break; // nothing left to batch
          if (item.state === 'signed') continue; // saved by requestBatch; a long run takes more than one batch
          return stop(item.state === 'rejected' ? { status: 'refused', detail: 'closing-batch-refused' } : { status: 'waiting', cause: item.state === 'held' ? 'working' : 'signer' });
        }
        if (limits.signal.aborted) return ended('working');
        const snap = c.fathom.snapshot();
        if (snap === null) return stop({ status: 'refused', detail: 'no-family-record' });
        const chain = snap.ledger.chainFor(row.device, row.person);
        const left = keeps && unbatchedCount(snap, row) > 0;
        if (left && p.again === null) return stop({ status: 'refused', detail: 'unconfirmed-work' });
        // The batch facts must be in the exchange for the guardian's profile to hold the batch the cut names (02 §4: while it is not held, everything from n on is beyond the cut).
        await publishOwn(db, row, c.fathom, c.store);
        if (limits.signal.aborted) return ended('working'); // what was sent stays sent; the cut is taken by the next round
        // What this session could not batch (the child's record is behind, say) is in the exchange now, so the guardian closes over it from its own profile, once this session has ended.
        if (left) return null;
        return chain.length === 0 ? '0' : `${chain.length}:${chain[chain.length - 1]!.eventId}`;
      }, limits.signal);
      if (r.ok) {
        cut = r.value;
        shut = cut === null;
      }
      else if (r.reason === 'busy') return stop({ status: 'waiting', cause: 'child-busy' });
      else if (p.again === null) return stop({ status: 'refused', detail: `child-${r.reason}` });
      else shut = true;
    } finally {
      limits.release();
      key.fill(0);
    }
    if (shut) {
      return closeWithoutSession();
    }
    await effect('closed');
    await enter({ state: 'closed', cut });
    return 'closed';
  };

  /**
   * The step that can't be taken back, under the child's writer lock, so nothing more can be written in between: looks at the profile again, and only when it still is what the yes was for
   * writes the device removal at the cut and destroys the profile. Otherwise `close`: there is work a closing batch can still cover; or `ask`: the person has to be asked again.
   */
  let closedOver = -1;
  const finish = async (row: ProfileRow): Promise<'gone' | 'close' | 'ask'> => {
    const lease = writer.held ?? (await ports.locks.tryHold(writerLockName(row.device)));
    writer.held = null;
    // Held while the child has the profile open, and briefly by this device's own child pass (15 s at most): the next round tries again.
    if (lease === null) return stop({ status: 'waiting', cause: 'child-busy' });
    try {
      const now = await look(row);
      if (!(p.state === 'removed' && now.empty)) { // else a run that was stopped had begun to delete, and there is nothing left to ask about
        const told = p.told ?? { unlisted: p.state === 'removed' && p.cut === null, linked: false, lost: 0, upTo: 0, drafts: [] }; // an earlier version's `removed` with no cut is a leftover's
        if (told.unlisted !== now.unlisted || (told.linked && !now.linked && !now.removed) || newLink(now)) return 'ask';
        const f = liveFathom(host, signal), snap = f.snapshot()!;
        const listed = !now.unlisted && !now.removed;
        if (listed) {
          if (p.cut === null) return 'close';
          const chain = snap.ledger.chainFor(p.device, p.child), n = p.cut === '0' ? 0 : Number(p.cut.split(':')[0]);
          if (n > 0 && (chain.length < n || chain[n - 1]!.eventId !== p.cut.split(':')[1])) return stop({ status: 'waiting', cause: 'working' }); // the batch the cut names has not reached this profile yet
          // A later batch of the child's reached this profile: a removal at the earlier one would drop the work it covers (02 §4), so the cut is made again.
          if (chain.length > n) return 'close';
        }
        const lost = now.unlisted ? now.written : now.unreached + now.stray + now.held;
        if (lost > told.lost || (lost > 0 && (now.unlisted ? now.upTo : now.newestLost) > told.upTo)) {
          // The child wrote more. It is sent and covered by another closing batch where that can be, once for what is there now; what is left after that is named in a new question.
          if (!listed || p.dropUnconfirmed || closedOver === now.upTo) {
            found = true;
            return 'ask';
          }
          closedOver = now.upTo;
          return 'close';
        }
        if (now.drafts.some((id) => !told.drafts.includes(id))) return 'ask'; // no batch covers a draft
        // spec 02 §4: a root holder's device adds `removal: { cut, by: "device" }` to the `device` fact, silently.
        if (listed) saved(await f.saveMany([{ vaultOwner: p.child, tierName: 'own', content: { type: 'device', item: deviceItemId(p.device), op: 'edit', set: { removal: { cut: p.cut!, by: 'device' } } } }]));
        if (!now.unlisted) {
          await publishOwn(db, host.profile, f, host.store);
          await effect('removalSaved');
        }
        if (p.state !== 'removed') await enter({ state: 'removed' });
      }
      // The child's profile goes: the database first, so a stop in between leaves all of it or nothing that was written; then the KeyStore (its device key and epoch keys with it) and the
      // registry row (so its cursor stops holding the exchange).
      await ports.deleteStore(row.device);
      try {
        await ports.keyStoreFor(profileId).destroy();
      } catch (e) {
        if (nameOf(e) !== 'Destroyed') throw e; // a repeat after a crash: already gone
      }
      await removeProfile(db, profileId);
      return 'gone';
    } finally {
      lease.release();
    }
  };

  let rounds = 0;
  try { for (;;) {
    let next: Awaited<ReturnType<typeof finish>> | null = null;
    const row = await db.profile(profileId);
    if (row === null) break; // deleted already: by this removal before a stop, or by another guardian's
    if (p.state === 'begun') await question(row);
    if (p.state === 'confirmed') {
      const now = await look(row);
      // A yes to dropping that an earlier version kept can have been one for a leftover: what it named is not known.
      if (p.told === null && p.dropUnconfirmed && !now.unlisted) {
        await enter({ state: 'begun', dropUnconfirmed: p.again !== null });
        continue;
      }
      if (!now.unlisted && !now.removed && p.told?.unlisted !== true && (await close(row)) === 'ask') next = 'ask';
    }
    next ??= await finish(row);
    if (next === 'gone') break;
    if (next === 'close') {
      await enter({ state: 'confirmed', cut: null });
      if (++rounds > 5) return stop({ status: 'waiting', cause: 'working' }); // never round and round in one run
    }
    else {
      // After a new link nothing this profile holds has to be dropped any more, whatever was chosen before it.
      const now = await look(row), linkCame = newLink(now);
      // A leftover the family has come to list is asked about as any other profile: its closing batch can be had. Otherwise the question names what is lost.
      const drop = p.again !== null || (!linkCame && !now.unlisted && p.told?.unlisted !== true && !(p.told === null && p.cut === null) && (p.dropUnconfirmed || now.unreached + now.held > 0));
      await enter({ state: 'begun', cut: now.removed ? p.cut : null, dropUnconfirmed: drop, told: null });
    }
  } } finally {
    writer.over = true;
    if (!writer.busy) letGo();
  }

  await effect('destroyed');
  await ks.delete(childProfileKeyName(profileId));
  await prune(db);
  // spec 15 §3: when the last child profile on the device is gone, the guardian's lock stops being required (their own choice again). Done here, with the
  // removal, so no screen has to work it out; it is safe to repeat after a crash.
  const left = await db.profiles();
  if (!left.some((x) => x.role === 'child')) for (const g of left) if (g.lockRequired) await updateProfile(db, g.id, { lockRequired: false });
  // spec 02 §4: a device removal "takes effect once the fact carrying it is in a batch; Fathom requests that batch at once". Asked for last, so a signer that does
  // not answer never keeps a profile that is already gone; the progress stays until the guardian's batch covers the removal, and a repeat asks again (03 §3 never stacks).
  // A leftover's removal wrote none, so it needs neither the network nor the signer.
  const unbatched = p.told?.unlisted ?? p.cut === null ? null : await batchOwnRemoval(host, p.child, p.device, signal);
  if (unbatched) return stop(unbatched);
  // spec 02 §4: and the guardian's own removal of the device, for a phone that has missed keys. Not finished without it.
  const unsigned = await signChildRemoval(host, p.device, signal);
  if (unsigned) return stop(unsigned);
  // spec 15 §3 "Set up {name}'s profile again": the old profile and its device are gone; the child's new profile is made now (its progress is written once, a repeat finds it) and replays
  // from this guardian's profile. A wait or a refusal in it leaves this removal's progress, so the next round comes back here.
  let declined: 'none-made' | 'kept' | null = null;
  if (p.again !== null) {
    const a = p.again;
    // While the removal waited (for the guardian's batch, say) the person may have made a profile for the child by "Add a child to this device": one profile per child is enough, so
    // that one stands and this removal ends (a second would be refused as `already-on-device` and leave this removal refused for good). A new profile of its own that is begun is
    // finished all the same: nothing else would ever end it, and the child can have written in it.
    const begun = (await readChildProfileProgress(ks, a.profileId)) !== null;
    if (begun || (await profileOf(db, liveFathom(host, signal).snapshot()!, p.child, a.profileId)) === null) {
      if (!begun && (await db.profile(a.profileId)) === null) {
        const began = await beginChildProfile(host, ports, { child: p.child, label: a.label, platform: a.platform, profileId: a.profileId, inline: true });
        if (!began.ok) return stop({ status: 'refused', detail: `set-up-again: ${began.reason}` });
      }
      const made = await runChildProfile(host, ports, a.profileId, signal);
      // A no to the new device ends this too: the old profile is gone, and the child can be added to the device again later. Nobody is asked a second time.
      // One whose profile was made before the no stays, as the child can have written in it (01 §5), and that is said.
      if (made.status === 'refused' && made.detail === 'declined') declined = (await db.profile(a.profileId)) === null ? 'none-made' : 'kept';
      if (made.status !== 'done' && !declined) return made;
    }
  }
  await ks.delete(removeChildName(profileId));
  await clearFlow(db, host.profile.id, { kind: 'remove-child', profile: profileId });
  if (!declined) return { status: 'done' };
  await releaseGuardianLock(db, host.profile.id); // this flow, noted until now, held it
  return { status: 'refused', detail: declined === 'kept' ? 'set-up-again-kept' : 'set-up-again-declined' };
}

/** How many of the device's facts no batch of its valid chain covers yet (spec 03 §3), as `countedContent` counts them: what a removal would drop that the person wrote. */
function unbatchedCount(snap: Snapshot | null, row: Pick<ProfileRow, 'device' | 'person'>): number {
  return snap === null ? 0 : unconfirmedCount(snap, row.device, row.person);
}

/** Whether the accepted record holds the child's 4465 link to this guardian (spec 01 §3). */
function linkedTo(snap: Snapshot | null, child: string, guardian: string): boolean {
  const rec = snap?.records.at(-1);
  const c = rec?.children.find((x) => x.pubkey === child);
  return c !== undefined && c.links.some((l) => l.guardian === guardian);
}
