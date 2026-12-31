import { removedHere } from '../bindings/signer-only';
import type { VaultEntry } from '../family/record';
import { itemKey } from '../model/context';
import type { Snapshot } from '../pipeline/rebuild';
import { type DeviceRootVerdict, judgeDeviceRoot } from './device-root';
import { countedFields, isNote, ownRoots, rootNotes, versionsOf } from './root-notes';

// A root whose note a later configuration left out (spec 04 §6 "A root's note isn't lost"). Loaded only where one is left out, or where a root comes that nothing current names.

/**
 * The root that an accepted version of a vault's configuration noted as its current one and that a later version left out, as one does whose phone didn't count that version yet when it wrote its own: of two
 * versions the fold keeps the later `roots` whole (04 §6 "A root's note isn't lost"). Null where the configuration or the record names one with as high a number, or a device behind it is removed here:
 * then that root gives way as ever. Of two with one number it is the one that counted last.
 */
export function lostRoot(snap: Snapshot, entry: VaultEntry): { fp: string; n: number } | null {
  const now = snap.model.items.get(itemKey(entry.pubkey, entry.vaultId, 'vault.config'))?.result.state;
  if (!now || now.tombstoned) return null; // nothing that counts leaves anything out
  const roots = countedFields(snap, entry, now.fields)['roots'], notes = rootNotes(snap, entry);
  const top = Math.max(entry.rootN, ...Object.entries(isNote(roots) ? roots : {}).map(([fp, info]) => (isNote(info) && info['current'] === true && notes.counts(fp) ? notes.first.get(fp)!.n : 0)));
  let best: { fp: string; n: number } | null = null;
  for (const v of versionsOf(snap, entry)) for (const [fp, info] of Object.entries(v.roots)) {
    const f = notes.first.get(fp);
    if (!f || !isNote(info) || info['current'] !== true || f.n <= top || f.n < (best?.n ?? 0) || !notes.counts(fp) || !notes.stoodBehind(fp)) continue;
    best = { fp, n: f.n };
  }
  return best;
}

/**
 * As `judgeDeviceRoot`, for a root that isn't the current one: any that only devices that count stand behind is taken, for reading. Another root can have taken its place before this device had it, and what was
 * written under it meanwhile opens with nothing else (04 §5); and the one a later configuration left out is needed here to put its note back. Sender and binding are judged as ever.
 */
export function judgeLostRoot(args: Omit<Parameters<typeof judgeDeviceRoot>[0], 'successorFp' | 'own'>): DeviceRootVerdict {
  const { snapshot, rootFp } = args, entry = snapshot.records.at(-1)?.vaults.find((v) => v.vaultId === args.vaultId);
  return judgeDeviceRoot({ ...args, successorFp: entry && rootNotes(snapshot, entry).stoodBehind(rootFp) ? rootFp : null });
}

/**
 * As `judgeDeviceRoot`, for a root that its maker sent before it was removed here (spec 04 §6 "A removed device's own root"): only one that the person's own signer opened, and only where an accepted version of the
 * vault's configuration, written by the sender itself and without a list, notes exactly this root as current. A copy of such a note says nothing here. What is taken so is to be read with, never written under.
 */
export function judgeRemovedRoot(args: Omit<Parameters<typeof judgeDeviceRoot>[0], 'successorFp' | 'own'>): DeviceRootVerdict {
  const { snapshot, sender, rootFp } = args, entry = snapshot.records.at(-1)?.vaults.find((v) => v.vaultId === args.vaultId);
  const own = args.recipientBinding === null && entry !== undefined && removedHere(snapshot.ledger, sender) && ownRoots(snapshot, entry, sender).includes(rootFp);
  return judgeDeviceRoot({ ...args, successorFp: null, own });
}

/** Adds each vault's lost root to those the key ring is to read with, and whether there was one that it hadn't: a version sealed under it can name a newer one. */
export function addLostRoots(snap: Snapshot, to: Map<string, Set<string>>): boolean {
  let more = false;
  for (const entry of snap.records.at(-1)?.vaults ?? []) {
    const fp = lostRoot(snap, entry)?.fp, known = to.get(entry.vaultId) ?? new Set();
    if (fp !== undefined && !known.has(fp)) { to.set(entry.vaultId, known.add(fp)); more = true; }
  }
  return more;
}
