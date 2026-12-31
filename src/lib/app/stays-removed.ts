import { type Fathom, itemKey, deviceItemId, type IdentitySigner, type Snapshot } from '../core';
import { hiddenPastCut, standingCut, type StandingRemoval, wouldReturn } from '../core/pipeline/standing-cut';
import type { StaysRemovedList } from './confirm';
import { speaksFor } from './removal-signature';

// What stays removed through a recovery (spec 02 §2, §4), for a restore and for a re-key. The recovery removes the replaced device by the identity, and that cancels every removal it had made itself.
// So what it had removed, and what those had, is removed by the identity before anything else is asked for (a child's device without a guardian link: by the new device, as it is bound), where it is
// cut now. The person is told of them by name first. A replaced device that another one had removed keeps its cut in the same way.

/** What a recovery is told and keeps: the devices, and how many items of the replaced ones stay hidden, being written after their removal. */
export interface Staying { stay: StandingRemoval[]; hidden: number }
/** The same as the person is asked: the names of those they have not been told of. */
export interface StayingQuestion extends Staying { names: StaysRemovedList }

/**
 * What stays removed when the identity removes `replaced`, with what was kept before (`had`: once they are signed the ledger shows no longer that they would come back), and the question for the person,
 * null when there is nothing they haven't agreed to: a device not named yet, or more hidden items than they were told of.
 */
export function stayingRemoved(snap: Snapshot, replaced: readonly string[], person: string, me: string, had: Staying): { now: Staying; question: StayingQuestion | null } {
  const before = replaced.flatMap((device): StandingRemoval[] => {
    const b = snap.ledger.devices.get(device), cut = b && b.by !== 'identity' ? standingCut(snap, device) : null;
    return b && cut !== null ? [{ device, person: b.person, cut }] : [];
  });
  const others = wouldReturn(snap, replaced, person, me), all = new Map([...had.stay, ...before, ...others].map((d) => [d.device, d]));
  const stay = [...all.values()].sort((a, b) => (a.device < b.device ? -1 : 1)), hidden = replaced.filter((d) => all.has(d)).reduce((n, d) => n + hiddenPastCut(snap, d), 0);
  const told = new Set(had.stay.map((d) => d.device)), fresh = others.filter((d) => !told.has(d.device));
  const names = fresh.map((d) => {
    const label = snap.model.items.get(itemKey(d.person, deviceItemId(d.device), 'device'))?.result.state?.fields['label'], child = d.person === person ? undefined : snap.records.at(-1)?.children.find((c) => c.pubkey === d.person)?.name;
    return { name: typeof label === 'string' ? label : '', device: d.device, ...(child === undefined ? {} : { child }) };
  });
  return { now: { stay, hidden: Math.max(hidden, had.hidden) }, question: names.length > 0 || hidden > had.hidden ? { stay, hidden, names } : null };
}

type Unsigned = 'waiting-for-signer' | 'not-writer' | 'signer-refused' | 'not-signed';
/**
 * The identity's removals of `stay`, of those this person may sign for. Before the recovery they can't be saved in the vaults yet: they count as soon as they are signed and kept, so that is enough then
 * (`saved` false). Afterwards they are saved too, but for one in a vault whose key isn't here: that holds up no recovery, since it counts and is told to the other phones all the same. What is missing,
 * or null. A signature that is there isn't asked for again.
 */
export async function signStaying(f: Fathom, stay: readonly StandingRemoval[], person: string, signer: IdentitySigner, saved: boolean): Promise<Unsigned | null> {
  const snap = f.snapshot(), mine = snap ? stay.filter((d) => speaksFor(snap, d.person, person)) : [];
  const confirm = async (some: readonly StandingRemoval[], enough: (detail: string) => boolean): Promise<Unsigned | null> => {
    const r = await f.confirmRemovals(some, false, { signer, together: true });
    if (r.ok) return null;
    if (r.reason === 'waiting-for-signer' || r.reason === 'not-writer' || r.reason === 'signer-refused') return r.reason;
    return r.reason === 'not-saved' && enough(r.detail ?? '') && some.every((d) => f.snapshot()?.ledger.devices.get(d.device)?.by === 'identity') ? null : 'not-signed';
  };
  if (mine.length === 0) return null;
  const all = await confirm(mine, () => !saved);
  if (all !== 'not-signed' || !saved) return all;
  for (const d of mine) { const one = await confirm([d], (detail) => detail.startsWith('no-key')); if (one !== null) return one; }
  return null;
}
