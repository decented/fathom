import { countedContent, deviceItemId, type FamilyRecord, heldPastChain, itemKey, type Snapshot } from '../core';
import { type Confirm } from './confirm';
import { publishOwn } from './exchange';
import { ask, liveFathom, saved, Stop } from './child-profile';
import type { DeviceDb } from './device-db';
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
  const gone = [...snap.ledger.devices].filter(([, b]) => b.person === guardian && b.by === 'identity').map(([d]) => d);
  const out: PendingCut[] = [];
  for (const device of childDevicesBoundBy(snap, gone, keep)) {
    const child = snap.ledger.devices.get(device)!.person;
    if (linked(record, child, guardian)) continue;
    out.push({ child, name: record.children.find((c) => c.pubkey === child)?.name ?? '', device, count: unbatchedCount(snap, device, child) });
  }
  return out;
}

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
    if (b.person !== person || b.by !== 'identity') continue;
    const count = snap.ledger.heldFacts(device).filter((f) => f.beyondCut && (f.content === null || countedContent(f.content))).length;
    if (count > 0) out.push({ device, count });
  }
  return out.sort((x, y) => (x.device < y.device ? -1 : 1));
}

/** The ports `removeChildDevice` needs. */
export interface CutPorts {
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
 * Removes one child device a recovery left (spec 02 §2, §4, 06 §4), or one the guardian chose (`chosenChildDevice`, M4 task 10, which also rotates): after the guardian confirms how many of the child's facts the removal cuts (spec 01 §2: removals are
 * confirmed in Fathom first, naming the change), this guardian's device writes `removal: { cut, by: "device" }` on the child's `device` fact at the device's last valid batch (`0`
 * when it has none), it is published, and the guardian's own batch is asked for at once (the removal takes effect once it is batched, 02 §4). Re-rooting the child's vault waits
 * for M4 (04 §6): in mode 1 nothing is published, so the removed device's copy cannot reach new facts meanwhile. Safe to run again: a removal already written is not written twice.
 * A decline ends as `refused` / `declined`.
 */
export async function removeChildDevice(host: SessionHost, ports: CutPorts, which: { device: string }, signal: AbortSignal): Promise<PendingOutcome> {
  try {
    // 02 §4: the cut is taken from the snapshot after the person confirmed (a batch that came while the dialog was open is not cut: the earliest cut wins); a
    // count that grew meanwhile is asked about again.
    let confirmed: number | null = null;
    for (;;) {
      const f = liveFathom(host, signal);
      const snap = f.snapshot();
      const keep = await heldDevices(ports.db, host.profile.id);
      const left = pendingCuts(snap, host.profile.person, keep).find((x) => x.device === which.device);
      // A device the guardian chose (M4 task 10): its rule lives with the rotation code, loaded on use, so it adds nothing to the first load.
      const found = left ?? (left === undefined && snap ? (await import('./tier-rotation')).chosenChildDevice(snap, host.profile.person, which.device, keep) : null);
      if (!snap || !found) {
        // Already removed (or not a device this guardian may remove): any rotation it still owes is done from the ledger (04 §6, M4 task 10).
        await rotate(host);
        return { status: 'done' };
      }
      const cut = ((): string => {
        const chain = snap.ledger.chainFor(found.device, found.child);
        return chain.length === 0 ? '0' : `${chain.length}:${chain[chain.length - 1]!.eventId}`;
      })();
      if (confirmed === null || found.count > confirmed) {
        const ok = await ask(ports.confirm({ kind: 'cut-child-device', name: found.name, person: found.child, device: found.device, count: found.count, ...(left ? {} : { chosen: true as const }) }, signal), signal);
        if (!ok) {
          if (signal.aborted) return { status: 'waiting', cause: 'working' }; // a dialog dismissed because the session closed is not the person declining
          return { status: 'refused', detail: 'declined' };
        }
        await ports.checkpoint?.('cut-child-device:confirmed');
        confirmed = found.count;
        continue;
      }
      const item = snap.model.items.get(itemKey(found.child, deviceItemId(found.device), 'device'));
      if (item?.result.state?.fields['removal'] === undefined) {
        saved(await f.saveMany([{ vaultOwner: found.child, tierName: 'own', content: { type: 'device', item: deviceItemId(found.device), op: 'edit', set: { removal: { cut, by: 'device' } } } }]));
      }
      await publishOwn(ports.db, host.profile, f, host.store);
      await ports.checkpoint?.('cut-child-device:removed');
      const batch = await ask(liveFathom(host, signal).requestBatch(), signal);
      if (batch !== null && batch.state !== 'signed') return batch.state === 'rejected' ? { status: 'refused', detail: 'removal-batch-refused' } : { status: 'waiting', cause: batch.state === 'held' ? 'working' : 'signer' };
      // Mode 2, once the batch has made the removal take effect (so this device's own fan-out already leaves the device out): the child's `own` tier and this
      // guardian's `family` tier move to their next epoch, delivered only to devices still bound (04 §6; M4 task 10). The rotation's config facts are confirmed
      // by a second batch asked for best effort; a signer that does not answer leaves them to the next request (03 §3).
      if (await rotate(host) > 0) await ask(liveFathom(host, signal).requestBatch(), signal).catch(() => null);
      return { status: 'done' };
    }
  } catch (e) {
    if (e instanceof Stop) return e.outcome;
    throw e;
  }
}
