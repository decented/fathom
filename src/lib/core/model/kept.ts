import { utf8 } from '../bytes';
import { MAX_CONTENT_CHARS } from '../facts/content';
import { compareFacts } from '../facts/order';
import type { FactType } from '../facts/types';
import type { SaveRequest } from '../pipeline/save';
import type { Snapshot } from '../pipeline/rebuild';
import { itemKey } from './context';
import { counts, droppedFacts, factsOf, losingFacts, shownFacts, versions } from './dropped';
import type { LedgerFact } from './ledger';
import { MOVING_TYPES, WRITTEN_ON } from './present';
import { DONE, plain, saidBy, shownValues, Values } from './words';

// What a take-back keeps of the shares it ends (spec 05 §7, 06 §3 "Left out").

/** What the values of one edit may take, in bytes, so that it is sealed under the size cap (base64 of the text, with room for the rest of the fact). */
const ROOM = (MAX_CONTENT_CHARS * 3) / 4 - 1000;

/**
 * The private changes that go with a move out of a tier others can read, before the new `create`: for each version that lost there (`losingFacts`, which the move's purge names), what only it held. Each names
 * that version's `create` by its mark, so no page ever shows it and no move takes it along: it is in the list of what the item doesn't show. Before the `create`, because a device on 0.4.0 doesn't read the mark, and
 * there the `create` then replaces every field.
 */
export function keptRequests(snap: Snapshot, owner: string, item: string, type: FactType, ending?: readonly LedgerFact[]): SaveRequest[] {
  const losing = MOVING_TYPES.has(type) ? ending ?? losingFacts(snap, owner, item, type) : [], state = snap.model.items.get(itemKey(owner, item, type))?.result.state;
  if (losing.length === 0 || !state) return [];
  const shown = shownFacts(snap, owner, item, type), seen = shownValues(state, shown), dropped = droppedFacts(snap, owner, item, type);
  const own = factsOf(snap, itemKey(owner, item, type)).filter((f) => f.tierName === 'private' && f.content.op !== 'tombstone' && !dropped.has(f.id) && counts(snap, f));
  const out: SaveRequest[] = [];
  // A change whose own `create` is gone names one that goes in this move: the shown one, or when the item is private already (`ending`), the first share.
  const ended = shown[0]!.tierName === 'private' ? losing.find((f) => f.content.op === 'create') : shown[0]; if (!ended) return [];
  for (const { on, facts } of versions(losing, ended.id)) {
    // A private fact from before the version may be named by the purge that came with it, which this device needn't have yet. A later one stays.
    const end = facts[facts.length - 1]!, held = new Values().add(own.filter((f) => compareFacts({ l: f.l, id: f.id }, { l: end.l, id: end.id }) > 0).flatMap(saidBy));
    // Every value counts, also one that its own device wrote over: another device's may have stood in between, so that nobody replaced it knowingly.
    const edits: { set: Record<string, unknown>; size: number }[] = [];
    for (const f of facts) for (const said of saidBy(f)) {
      const [field, value] = said;
      if (plain(value) === '' || seen.has(said) || held.has(said)) continue;
      held.add([said]);
      if (field === DONE) {
        const { cites, at } = f.content;
        out.push({ vaultOwner: owner, tierName: 'private', content: { type, item, op: value === true ? 'tick' : 'untick', ...(cites ? { cites: [...cites] } : {}), at: at ?? f.createdAt, set: { [WRITTEN_ON]: on } } });
        continue;
      }
      const size = utf8(JSON.stringify([field, value])).length, into = edits.find((e) => !(field in e.set) && e.size + size <= ROOM);
      if (into) { into.set[field] = value; into.size += size; } else edits.push({ set: { [field]: value }, size });
    }
    for (const { set } of edits) out.push({ vaultOwner: owner, tierName: 'private', content: { type, item, op: 'edit', set: { ...set, [WRITTEN_ON]: on } } });
  }
  return out;
}
