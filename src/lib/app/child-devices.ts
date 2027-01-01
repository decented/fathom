import { removalFacts, removedOnlyBy, staysRemoved, unsignedRemoval } from './removal-signature';
import { cutBySelf, hiddenPastCut } from '../core/pipeline/standing-cut';
import { deviceItemId, type FamilyRecord, HEX64, heldPastChain, type Snapshot } from '../core';
import type { Confirm, ReadingNow, WatchReading } from './confirm';
import { publishOwn } from './exchange';
import { ask, liveFathom, Stop } from './child-profile';
import { devices } from '../views/people';
import type { DeviceDb } from './device-db';
import { batchOwnRemoval, readBeforeRemoval, readingAnswered, type RemovalPorts } from './device-removal';
import { heldDevices } from './family-making';
import type { PendingOutcome } from './runtime';
import type { SessionHost } from './runtime-ports';

// The child devices a guardian's recovery leaves (spec 02 §2 "A guardian's recovery also removes the child devices the replaced device set up", §4 rule 7, 06 §4 `device` row).
// In mode 1 the guardian's device wrote each child profile's `device` fact, so the child profiles that lived on a lost device are the child devices BOUND BY that device's key.
// A guardian with a 4465 link from the child removes them in the recovery itself (closing batches and the identity's removal). Without a link the recovery finishes for the
// person's own devices and leaves them; after the person confirms the count of facts a removal would cut, the guardian's new device removes each with a device removal.

/**
 * The child devices the ledger binds to a child, by a fact one of `keys` wrote, that are not removed and that no profile on this device holds (`keep`): what a recovery that
 * replaces `keys` names to core in `replaces`. A child profile that is still on this device is NOT one (a re-key of a forgotten lock replaces this device's own key, and the
 * child profiles it made go on living here, spec 15 §4); the devices of a lost one are.
 */
export function childDevicesBoundBy(snap: Snapshot | null, keys: readonly string[], keep: ReadonlySet<string>): string[] {
  const record = snap?.records.at(-1);
  if (!snap || !record) return [];
  const children = new Set(record.children.map((c) => c.pubkey));
  const by = new Set(keys);
  const out: string[] = [];
  for (const [device, b] of snap.ledger.devices) {
    if (!children.has(b.person) || b.by !== null || keep.has(device)) continue;
    const author = snap.ledger.facts.get(b.bindingFactId)?.author;
    if (author !== undefined && author !== device && by.has(author)) out.push(device);
  }
  return out.sort();
}

/** What the person has said about children's devices during a recovery: the child still uses these, and those are removed with the replaced device. */
export interface ChildAnswers { kept?: readonly string[]; gone?: readonly string[] }
/** The children's devices the replaced devices had set up, by what a recovery does with them (spec 02 §2 "A guardian's recovery also removes the child devices the replaced device set up"). */
export interface ChildrenLeft {
  /** All of them that are live, those on this device too. */
  all: string[];
  /** Asked about, one after the other: with relays it can be the child's own phone. */
  ask: string[];
  /** Named before the first signature, the one added last first, and removed: the profiles that lived on the old device (`lived`), or devices the family never confirmed. */
  tell: string[];
  lived: boolean;
  /** Removed with the replaced ones: agreed to, told, or without a link from the child (core leaves those, and Settings asks). Without those in `ask`. */
  goes: string[];
}

/**
 * Sorts them for a recovery that replaces `own`. In mode 1 a child's profile lived on the old device, so it goes with it. In mode 2 the device can be the child's own phone, so the person is asked about each
 * that the family has confirmed: a batch covers the fact that set it up, and the record lists it. One whose maker the identity had removed before this recovery is no part of it: it stayed then.
 * After more than `most` unconfirmed ones were told, another goes with them unsaid, so the questions end.
 */
export function childrenLeft(snap: Snapshot, guardian: string, own: readonly string[], here: ReadonlySet<string>, said: ChildAnswers, most: number): ChildrenLeft {
  const record = snap.records.at(-1)!, relays = record.storage.mode === 2, lists = (d: string): boolean => (record.devices[snap.ledger.devices.get(d)?.person ?? ''] ?? []).includes(d);
  const kept = said.kept ?? [], gone = said.gone ?? [], makers = relays ? own.filter((d) => snap.ledger.devices.get(d)?.by !== 'identity') : own;
  const theirs = childDevicesBoundBy(snap, makers, here).filter((d) => !kept.includes(d)), open = theirs.filter((d) => !gone.includes(d) && linked(record, snap.ledger.devices.get(d)!.person, guardian));
  const confirmed = (d: string): boolean => lists(d) && snap.ledger.facts.get(snap.ledger.devices.get(d)!.bindingFactId)?.batchN !== null;
  const added = (d: string): bigint => BigInt(snap.ledger.devices.get(d)!.bindingL), lastFirst = (a: string, b: string): number => (added(b) > added(a) ? 1 : added(b) < added(a) ? -1 : a < b ? -1 : 1);
  const ask = relays ? open.filter(confirmed) : [], enough = relays && gone.filter((d) => !lists(d)).length > most;
  return { all: childDevicesBoundBy(snap, own, new Set()), ask, tell: enough ? [] : open.filter((d) => !ask.includes(d)).sort(lastFirst), lived: !relays, goes: theirs.filter((d) => !ask.includes(d)) };
}

/** Of the children's devices that went on the person's word, those that write on without knowing it: with relays, listed, and removed by the identity. */
export function toTell(snap: Snapshot | null, gone: readonly string[]): string[] {
  const record = snap?.records.at(-1);
  if (!snap || record?.storage.mode !== 2) return [];
  return gone.filter((d) => { const b = snap.ledger.devices.get(d); return b?.by === 'identity' && (record.devices[b.person] ?? []).includes(d); });
}
/** The device keys a `restoreTellKey` setting names; none where it can't be read. */
export function readTell(raw: string | null): string[] {
  try {
    const list = raw === null ? null : JSON.parse(raw) as unknown;
    return Array.isArray(list) ? list.filter((d): d is string => typeof d === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * What a restore on this device knew of the children's devices (spec 02 §2 "A child's device that can't be seen yet"), kept with the profile (`restoreSeenKey`): the devices it replaced, and those of the
 * children's set up by those that stay in use, or that the person has answered for since. Any other that shows later as set up by one of them is asked about, and is sent nothing until then.
 */
export interface SeenKids { makers: string[]; known: string[] }
/** Null without one that can be read. */
export function readSeenKids(raw: string | null): SeenKids | null {
  try {
    const x = raw === null ? null : JSON.parse(raw) as { makers?: unknown; known?: unknown } | null, keys = (l: unknown): string[] => (Array.isArray(l) ? l.filter((d): d is string => typeof d === 'string' && HEX64.test(d)) : []);
    return x === null ? null : { makers: keys(x.makers), known: keys(x.known) };
  } catch {
    return null;
  }
}
/** The same with more in it. */
export const seenToo = (had: SeenKids | null, more: SeenKids): SeenKids => ({ makers: [...new Set([...had?.makers ?? [], ...more.makers])], known: [...new Set([...had?.known ?? [], ...more.known])] });
/** Those a restore leaves in use. One that is to go isn't among them: should it be left all the same, for want of a key, it is asked about once it shows. One without a link stays until the person confirms (`pendingCuts`). */
export const staysInUse = (snap: Snapshot, guardian: string, { all, goes }: Pick<ChildrenLeft, 'all' | 'goes'>): string[] => all.filter((d) => !goes.includes(d) || !linked(snap.records.at(-1)!, snap.ledger.devices.get(d)!.person, guardian));
/** A child's device that nobody could be asked about in the restore. */
export interface UnseenKid { device: string; label: string; name: string }
/** Those that show by now, of children with a link to this guardian; one without a link is among `pendingCuts`. */
export function unseenKids(snap: Snapshot | null, guardian: string, seen: SeenKids | null, keep: ReadonlySet<string>): UnseenKid[] {
  const record = snap?.records.at(-1);
  if (!snap || !record || seen === null) return [];
  const makers = seen.makers.filter((d) => snap.ledger.devices.get(d)?.by === 'identity');
  return childDevicesBoundBy(snap, makers, keep).flatMap((device) => {
    const child = record.children.find((c) => c.pubkey === snap.ledger.devices.get(device)!.person)!;
    return seen.known.includes(device) || !linked(record, child.pubkey, guardian) ? [] : [{ device, name: child.name, label: devices(snap, child.pubkey).find((d) => d.device === device)?.label ?? '' }];
  });
}

/** The children in whose vault one of `lost` wrote and nothing at all can be read here: whether it set up a device there can't be told (spec 02 §2). */
export function unreadChildren(snap: Snapshot, lost: readonly string[]): { pubkey: string; name: string }[] {
  const record = snap.records.at(-1)!;
  return record.children.filter((c) => {
    const tier = record.vaults.find((v) => v.pubkey === c.pubkey)?.tiers['own'];
    return tier !== undefined && lost.some((d) => snap.ledger.unopened(tier).has(d)) && ![...snap.ledger.facts.values()].some((f) => f.tierId === tier);
  }).map(({ pubkey, name }) => ({ pubkey, name }));
}

/** How many of a device's facts no batch of its valid chain covers yet (spec 03 §3): the count a person is told before a removal cuts them (`heldPastChain`, an unreadable row included). */
export function unbatchedCount(snap: Snapshot | null, device: string, person: string): number {
  return snap === null ? 0 : heldPastChain(snap, device, person);
}

/** A child device a guardian's recovery left live because this guardian has no link from the child (spec 02 §2): what removing it would cut. */
export interface PendingCut {
  child: string;
  name: string;
  device: string;
  /** The child's facts after the device's last batch that a removal at that batch would cut. */
  count: number;
}

const linked = (record: FamilyRecord, child: string, guardian: string): boolean => record.children.find((c) => c.pubkey === child)?.links.some((l) => l.guardian === guardian) === true;

/**
 * The child devices that wait for the guardian to confirm their removal, from the ledger alone (so a reload or a second session finds them again, with no setting to keep): live
 * child devices bound by a device of THIS person that the identity has removed (a recovery did, 02 §2), that no profile on this device holds, and that the guardian has no link for
 * (with a link the recovery removed them). Spec 02 §2: "reports how many of that child's facts would be cut".
 */
export function pendingCuts(snap: Snapshot | null, guardian: string, keep: ReadonlySet<string>): PendingCut[] {
  const record = snap?.records.at(-1);
  if (!snap || !record) return [];
  const gone = [...snap.ledger.devices].filter(([, b]) => b.person === guardian && replaced(b)).map(([d]) => d);
  const out: PendingCut[] = [];
  for (const device of childDevicesBoundBy(snap, gone, keep)) {
    const child = snap.ledger.devices.get(device)!.person;
    if (linked(record, child, guardian)) continue;
    out.push({ child, name: record.children.find((c) => c.pubkey === child)?.name ?? '', device, count: unbatchedCount(snap, device, child) });
  }
  return out;
}

/** Whether a recovery removed the device: by the identity alone. An ordinary removal has the removing device's own cut as well (02 §4). */
const replaced = (b: { readonly by: 'identity' | 'device' | null; readonly cuts: readonly { readonly by: string }[] }): boolean => b.by === 'identity' && !b.cuts.some((c) => c.by === 'device');

/** Saved items a recovery cut away from a retired device of this person (a hole in its chain, spec 03 §3, 02 §2): they could not be confirmed. */
export interface CutAway {
  device: string;
  count: number;
}

/**
 * The retired devices of `person` (removed by the identity) with facts beyond their cut that this profile holds, from the ledger alone, so a restore's recovery that ran in the background
 * is told to the person like a re-key's (spec 02 §2 "the result says how many of its facts a removal would cut"). Counted over `heldFacts`, because `ledger.facts` holds accepted facts only:
 * `countedContent` leaves out a batch and a session, and a row that can't be read counts. An erased fact isn't held, so it isn't told here, though a recovery's own `willCut` counts its counter.
 */
export function cutAway(snap: Snapshot | null, person: string): CutAway[] {
  if (snap === null) return [];
  const out: CutAway[] = [];
  for (const [device, b] of snap.ledger.devices) {
    // What was written on a device after another one had removed it is no hole: it was told when the recovery left that removal standing (02 §4).
    if (b.person !== person || !replaced(b) || removalFacts(snap, person, device).some((f) => f.author !== device && f.batchN !== null && cutBySelf(f.content) === b.cut)) continue;
    const count = hiddenPastCut(snap, device);
    if (count > 0) out.push({ device, count });
  }
  return out.sort((x, y) => (x.device < y.device ? -1 : 1));
}

/** The ports `removeChildDevice` needs. */
export interface CutPorts extends RemovalPorts {
  db: DeviceDb;
  confirm: Confirm;
  checkpoint?: (point: string) => void | Promise<void>;
}

async function rotate(host: SessionHost): Promise<number> {
  const fathom = host.fathom();
  if (fathom.snapshot()?.ledger.record.storage.mode !== 2) return 0;
  const { rotateForRemovals } = await import('./tier-rotation');
  return rotateForRemovals(fathom);
}

/**
 * The guardian's own removal (4469) of a child's removed device, signed by a linked guardian and saved where every phone that could still take the device for live can read it (spec 02 §4 rule 7,
 * 04 §6). What is still missing, or null when it is there. A guardian without a link from the child can't sign one: the device's own removal stands alone, as before.
 */
export async function signChildRemoval(host: SessionHost, device: string, signal: AbortSignal, again = true): Promise<PendingOutcome | null> {
  const f = liveFathom(host, signal), snap = f.snapshot(), record = snap?.records.at(-1), bound = snap?.ledger.devices.get(device);
  if (!snap || !record || !bound || bound.cut === null || !linked(record, bound.person, host.profile.person)) return null;
  // At the cut this device named, where it named one: a removal somebody else made at an earlier cut may yet turn out void, and the identity's never does.
  const own = removalFacts(snap, bound.person, device).flatMap((x) => { const cut = x.author === host.device.pubkey ? cutBySelf(x.content) : undefined; return typeof cut === 'string' ? [cut] : []; })[0];
  return unsignedRemoval(await ask(f.confirmRemovals([{ device, person: bound.person, cut: own ?? bound.cut }, ...removedOnlyBy(snap, device, host.device.pubkey, bound.person)], again), signal));
}

/**
 * The children's devices this device removed and whose removal the guardian hasn't signed yet, though they can (a link from the child): not finished (spec 02 §4). From the ledger alone, so it
 * is known after a reload too.
 */
export function unsignedChildRemovals(snap: Snapshot, me: string, guardian: string): string[] {
  const record = snap.records.at(-1);
  if (!record) return [];
  return [...snap.ledger.devices].filter(([device, b]) => b.cut !== null && !b.cuts.some((c) => c.by === 'identity') && linked(record, b.person, guardian)
    && [...snap.ledger.facts.values()].some((f) => f.author === me && f.vaultOwner === b.person && f.content.type === 'device' && f.content.item === deviceItemId(device) && f.content.set?.['removal'] !== undefined))
    .map(([device]) => device).sort();
}
/** Finishes those by itself, a reload or a crash later. A request the guardian refused isn't made again: that takes "Try again". */
export async function finishChildRemovals(host: SessionHost, signal: AbortSignal): Promise<PendingOutcome> {
  const snap = liveFathom(host, signal).snapshot();
  for (const device of snap ? unsignedChildRemovals(snap, host.device.pubkey, host.profile.person) : []) {
    const unsigned = await signChildRemoval(host, device, signal, false);
    if (unsigned) return unsigned;
  }
  return { status: 'done' };
}

/** The other guardians with a link from the child: they can remove its device without losing what it wrote (01 §5). Only where they have what it wrote: with sync on. */
function whoCanKeep(record: FamilyRecord, child: string, me: string): readonly string[] {
  return record.storage.mode === 2 ? record.guardians.filter((g) => g.pubkey !== me && linked(record, child, g.pubkey)).map((g) => g.name) : [];
}

/**
 * Removes one child device a recovery left (spec 02 §2, §4, 06 §4), or one the guardian chose (`chosenChildDevice`, M4 task 10, which also rotates), after the guardian confirms (spec 01 §2: removals are confirmed in
 * Fathom first, naming the change). The question says how many of the child's items the removal hides. With a guardian link from the child that is only what no closing batch can cover: before anything names a cut, the
 * guardian signs closing batches over everything held of the device and the identity's removal at the last of them (child-writing.ts; spec 02 §4 "Closed before it is cut"). Without a link the cut is the device's last
 * valid batch (`0` when it has none), and all that is past it is hidden. This guardian's device then writes `removal: { cut, by: "device" }` on the child's `device` fact at that same cut, it is published, and the
 * guardian's own batch is asked for at once (a device's removal takes effect once it is batched, 02 §4). In mode 1 nothing is published, so the removed device's copy cannot reach new facts meanwhile.
 * Safe to run again at any point: the yes is kept until the removal is in a batch, and a removal already written is not written twice. A decline ends as `refused` / `declined`.
 */
export async function removeChildDevice(host: SessionHost, ports: CutPorts, which: { device: string }, signal: AbortSignal): Promise<PendingOutcome> {
  const w = await import('./child-writing'), { device } = which, me = host.device.pubkey, ks = host.keyStore;
  /** From here the family has the removal, and the rest is known from the ledger. */
  const finish = async (child: string): Promise<PendingOutcome> => {
    await publishOwn(ports.db, host.profile, liveFathom(host, signal), host.store);
    await ports.checkpoint?.('cut-child-device:removed');
    const unbatched = await batchOwnRemoval(host, child, device, signal);
    if (unbatched) return unbatched;
    await w.endYes(host, device, signal);
    // Mode 2, once the batch has made the removal take effect (so this device's own fan-out already leaves the device out): the child's `own` tier and this
    // guardian's `family` tier move to their next epoch, delivered only to devices still bound (04 §6; M4 task 10). The rotation's config facts are confirmed
    // by a second batch asked for best effort; a signer that does not answer leaves them to the next request (03 §3).
    const unsigned = await signChildRemoval(host, device, signal);
    if (await rotate(host) > 0 || unsigned === null) await ask(liveFathom(host, signal).requestBatch(), signal).catch(() => null);
    return unsigned ?? { status: 'done' };
  };
  try {
    for (;;) {
      // A device the guardian chose (M4 task 10): its rule lives with the rotation code, loaded on use, so it adds nothing to the first load.
      const { chosenChildDevice } = await import('./tier-rotation'), keep = await heldDevices(ports.db, host.profile.id), yes = await w.readYes(ks, device), deleted = await host.store.deletedRows(device);
      // Everything below is judged by this one snapshot, taken after the last wait.
      const f = liveFathom(host, signal), snap = f.snapshot(), left = pendingCuts(snap, host.profile.person, keep).find((x) => x.device === device), found = left ?? chosenChildDevice(snap, host.profile.person, device, keep);
      if (snap === null || !found) {
        const bound = snap?.ledger.devices.get(device);
        if (snap && bound && yes !== null && bound.cut !== null) {
          // Closed by an earlier run that was stopped before this device's own removal: it names the same cut. One that somebody else removed meanwhile keeps their cut, and nothing of this device's is added to it.
          const cut = w.signedCut(snap, device, host.profile.person);
          if (cut !== null && w.ownCut(snap, bound.person, device, me) === null) await w.writeOwn(f, { child: bound.person, device, cut });
          if (cut !== null) return await finish(bound.person);
        }
        if (yes !== null && snap) {
          await w.endYes(host, device, signal);
          if (bound?.cut === null) return { status: 'refused', detail: 'not-removable' }; // the child's link to this guardian went, say: nothing was removed
        }
        // Already removed (or not a device this guardian may remove): any rotation it still owes is done from the ledger (04 §6, M4 task 10).
        await rotate(host);
        return (await signChildRemoval(host, device, signal)) ?? { status: 'done' };
      }
      const { child } = found, own = w.ownCut(snap, child, device, me);
      if (own !== null && yes !== null) return await finish(child); // written, and not in a batch yet
      /** Whether what it wrote can be closed over: the child has linked this guardian, and no earlier cut of this device's own is on its way. */
      const closes = left === undefined && own === null && !yes?.anyway;
      /** What the removal hides, as things stand. */
      const hides = (now: Snapshot): number => (closes ? w.cannotKeep(now, deleted, device, child) : unbatchedCount(now, device, child));

      if (yes === null || yes.anyway === 'ask' || (yes.told !== null && hides(snap) > yes.told)) {
        const anyway = yes?.anyway === 'ask';
        // What the device itself wrote is read first (02 §4 "Read before the cut"), and the count taken after it. Not again for a question that is asked a second time.
        const reading = yes === null ? await readBeforeRemoval(host, ports, { device, person: child }, signal) : { count: 0 };
        if (reading === null) return { status: 'waiting', cause: 'working' };
        const loses = (): { count: number; all?: true } => { const now = liveFathom(host, signal).snapshot(); return now ? { count: hides(now), ...(!closes && now.ledger.chainFor(device, child).length === 0 ? { all: true as const } : {}) } : { count: 0 }; };
        const unread = 'unread' in reading, watched = 'watch' in reading ? reading.watch : undefined;
        // What the question says when it is answered: it can change while it is open.
        let said: ReadingNow = { how: unread ? 'short' : 'silent' in reading ? 'silent' : 'read', ...loses() };
        const watch: WatchReading | undefined = watched && ((heard) => watched((now) => { said = { ...now, ...loses() }; heard(said); }));
        const others = left === undefined ? [] : whoCanKeep(snap.records.at(-1)!, child, host.profile.person);
        const ok = await ask(ports.confirm({ kind: 'cut-child-device', name: found.name, person: child, device, ...reading, ...(watch ? { watch } : {}), count: said.count, ...(said.all ? { all: true as const } : {}), ...(left ? {} : { chosen: true as const }), ...(anyway ? { anyway: true as const } : {}), ...(others.length > 0 ? { others } : {}), ...staysRemoved(snap, device, me, child) }, signal), signal);
        if (!ok) {
          if (signal.aborted) return { status: 'waiting', cause: 'working' }; // a dialog dismissed because the session closed is not the person declining
          if (anyway && yes) { await w.keepYes(ks, device, { ...yes, anyway: null }); return w.WRITING_REFUSED; } // back to the page that says why nothing is removed yet
          if (await readingAnswered(host, ports, device, false, unread)) return { status: 'waiting', cause: 'working' };
          if (yes) await w.endYes(host, device, signal);
          return { status: 'refused', detail: 'declined' };
        }
        // Told that some may be lost, or asked a second time: a count that is higher by now isn't asked about again, so a phone that somebody else writes on can't keep the question coming back.
        await w.keepYes(ks, device, { v: 1, told: said.how === 'read' && yes === null ? said.count : null, anyway: anyway ? 'yes' : yes?.anyway ?? null });
        await ports.checkpoint?.('cut-child-device:confirmed');
        await readingAnswered(host, ports, device, true, false);
        continue;
      }

      if (closes && unbatchedCount(snap, device, child) > 0) {
        const closed = await w.closeWriting(host, { child, device }, yes.told, signal);
        if (typeof closed === 'string') continue;
        await ports.checkpoint?.('cut-child-device:closed');
        // The same cut, so it is never an earlier one.
        await w.writeOwn(liveFathom(host, signal), { child, device, cut: closed.cut });
      } else if (own === null && !(await w.writeOwnAtLast(f, snap, { child, device }, (now) => (closes ? unbatchedCount(now, device, child) === 0 : yes.told === null || hides(now) <= yes.told)))) continue;
      return await finish(child);
    }
  } catch (e) {
    if (e instanceof Stop) return e.outcome;
    throw e;
  }
}
