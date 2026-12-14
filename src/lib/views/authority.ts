import { authorityFor, type AuthorityContext, familyViewOf, itemKey, type FactType, type ItemState, type Snapshot, type TierName } from '../core';

// Which buttons a view offers. These ask the core's own authority rules (spec 06 §4, 07 §6, 08 §2-3) the question "would a
// fact signed by this person's device be accepted?", so the UI can never offer what every receiver would refuse.
//
// As implemented (the person is an identity pubkey; `owner` is the vault owner):
//  - entry:   edit = the owner only (07 §6: a guardian reads a child's entries, never edits them; shared-with-me is read-only);
//             delete = adult: the owner; child's entry: a guardian only.
//  - project: edit (mark done, archive, reopen) = the owner, or a guardian of a child owner; delete = adult: the owner; child's: a guardian.
//  - todo:    edit and delete = adult's: the owner. Child's: a guardian always; the child only while no accepted create came
//             from a guardian's device (08 §3, 06 §4). tick/untick = the owner only.
//  - a tombstoned or unknown item: nothing.

/** The item types that have buttons: the three of M2, a portfolio (spec 10 §3) and a habit (spec 08 §7: edit and delete as for a to-do). */
export type ItemType = 'entry' | 'project' | 'todo' | 'portfolio' | 'habit';

export interface ItemRef {
  type: ItemType;
  /** The item id (the fact `item`). */
  id: string;
  /** The vault owner's pubkey. */
  owner: string;
}

/** A stand-in author: the authority rules take a device and look its person up; here the person is the viewer. Real devices still resolve through the ledger (the to-do rule reads who wrote the creates). */
const PROBE = 'viewer-probe';

/** The tier an item sits in: that of its latest accepted create (spec 06 §4 purge row, 05 §7). */
function tierOf(snap: Snapshot, state: ItemState): TierName | null {
  for (let i = state.factIds.length - 1; i >= 0; i--) {
    const f = snap.ledger.facts.get(state.factIds[i]!);
    if (f && f.content.op === 'create') return f.tierName;
  }
  return null;
}

function allowed(snap: Snapshot, viewer: string, ref: ItemRef, op: 'edit' | 'tombstone' | 'tick'): boolean {
  const state = snap.model.items.get(itemKey(ref.owner, ref.id, ref.type as FactType))?.result.state;
  if (!state || state.tombstoned) return false;
  const tierName = tierOf(snap, state);
  if (!tierName) return false;
  const ctx: AuthorityContext = { family: familyViewOf(snap.ledger.record), vaultOwner: ref.owner, tierName, personOfDevice: (d) => (d === PROBE ? viewer : (snap.ledger.devices.get(d)?.person ?? null)) };
  return authorityFor(ctx)({ id: '', author: PROBE, content: { v: 1, l: '0', type: ref.type, item: ref.id, op } }, op, state).ok;
}

/** Whether `viewer` may edit the item (for a project: mark done, archive or reopen it). */
export const canEdit = (snap: Snapshot, viewer: string, ref: ItemRef): boolean => allowed(snap, viewer, ref, 'edit');

/** Whether `viewer` may delete the item (a tombstone; spec 05 §7). */
export const canDelete = (snap: Snapshot, viewer: string, ref: ItemRef): boolean => allowed(snap, viewer, ref, 'tombstone');

/** Whether `viewer` may tick or untick the to-do: its owner only (spec 06 §4, 08 §3). */
export const canTick = (snap: Snapshot, viewer: string, ref: ItemRef): boolean => ref.type === 'todo' && allowed(snap, viewer, ref, 'tick');

/** The buttons a row carries. */
export interface Can {
  edit: boolean;
  delete: boolean;
  tick: boolean;
}

export const canOf = (snap: Snapshot, viewer: string, ref: ItemRef): Can => ({
  edit: canEdit(snap, viewer, ref),
  delete: canDelete(snap, viewer, ref),
  tick: canTick(snap, viewer, ref),
});
