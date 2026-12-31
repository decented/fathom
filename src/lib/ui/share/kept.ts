import { cryptoRng, itemKey, type Snapshot } from '../../core';
import { projects } from '../../views';
import type { PlanActions } from '../plan/actions.svelte';
import { moveRequests, tierOf } from '../plan/requests';
import type { Shown } from './widening';

// A person's private entry or to-do in a project that is shared (spec 08 §4 "Private things in a shared project").

type Kind = 'entry' | 'todo';

function linksOf(snap: Snapshot, owner: string, item: string, type: Kind): readonly unknown[] {
  const fields = snap.model.items.get(itemKey(owner, item, type))?.result.state?.fields;
  return type === 'todo' ? [fields?.project_id] : Array.isArray(fields?.project_ids) ? fields.project_ids : [];
}
/** The projects of the person's that are shared and that a private thing is linked to; none for one that others can read. */
function sharedWith(snap: Snapshot, owner: string, item: string, type: Kind): string[] {
  if (tierOf(snap, owner, item, type) !== 'private') return [];
  const links = linksOf(snap, owner, item, type);
  return projects(snap, owner, owner).filter((p) => p.shared && links.includes(p.id)).map((p) => p.id);
}

/** Whether this is one: private, linked to a project of the person's that is shared. */
export const keptPrivate = (snap: Snapshot, owner: string, item: string, type: Kind): boolean => sharedWith(snap, owner, item, type).length > 0;

/** What became of a press: the others have it; its project isn't shared any more; it was taken out of the project; or nothing, because the person said so, it was deleted or it couldn't be saved. */
export type KeptShare = 'given' | 'unshared' | 'changed' | null;

/**
 * "Share it with …": the item as it is, to the family, once the person has answered the question. `shown`: the item as the page showed it at the press; what comes after that is shown in the question. There is nothing
 * left to give when another device has meanwhile shared or deleted it, or has taken its project back: then the question closes.
 */
export async function shareKept(actions: PlanActions, owner: string, item: string, type: Kind, shown: Shown): Promise<KeptShare> {
  const last: { snap?: Snapshot; projects?: string[]; giving?: boolean; declined?: boolean } = {};
  const saved = await actions.run((snap, keep) => {
    last.projects ??= sharedWith(snap, owner, item, type);
    const requests = keep || !keptPrivate(snap, owner, item, type) ? [] : moveRequests(snap, owner, item, type, 'family', {}, cryptoRng);
    Object.assign(last, { snap, declined: keep, giving: requests.length > 0 });
    return requests;
  }, shown);
  if (!saved || !last.snap || last.declined) return null;
  const tier = tierOf(last.snap, owner, item, type);
  if (last.giving || tier === 'family') return 'given';
  if (tier === null) return null;
  const links = linksOf(last.snap, owner, item, type);
  return (last.projects ?? []).some((id) => links.includes(id)) ? 'unshared' : 'changed';
}
