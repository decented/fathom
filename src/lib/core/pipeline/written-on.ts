import type { TierName } from '../facts/authority';
import type { FactContent } from '../facts/content';
import { MOVING_TYPES, WRITTEN_ON } from '../model/present';
import type { Snapshot } from './rebuild';
import type { SaveRequest } from './save';

/**
 * Whether a private change keeps the words of a share that this very save ends (spec 05 §7 "Purging", core/model/kept.ts): its mark then names the losing `create`, not the one the item had last, and it is
 * stored though its item doesn't show it (05 §3). Only when all of the move is there: the mark names a `create` of this item in a tier others read, a purge in the same save names it too, and the item's new
 * private `create` comes after the change. Anything else is an ordinary change and is judged as one.
 */
export function keepsWords(req: SaveRequest, reqs: readonly SaveRequest[], snapshot: Snapshot): boolean {
  const { type, item, op, set } = req.content, on = set?.[WRITTEN_ON];
  if (typeof on !== 'string' || req.tierName !== 'private' || op === 'create' || op === 'tombstone' || !MOVING_TYPES.has(type)) return false;
  const ended = snapshot.ledger.facts.get(on);
  if (!ended || ended.content.op !== 'create' || ended.tierName === 'private' || ended.vaultOwner !== req.vaultOwner || ended.content.item !== item || ended.content.type !== type) return false;
  const later = reqs.slice(reqs.indexOf(req) + 1).filter((r) => r.vaultOwner === req.vaultOwner && r.tierName === 'private'), create = later.findIndex((r) => r.content.op === 'create' && r.content.item === item && r.content.type === type);
  return create >= 0 && later.slice(create).some(({ content: c }) => c.type === 'purge' && c.set?.item === item && Array.isArray(c.set.ids) && c.set.ids.includes(on));
}

/**
 * The content as it is sealed (spec 06 §3 "The mark `on`"): in an adult's private tier, a change to an item that can be shared names the `create` it was written on, so that a device which has moved the item
 * meanwhile can tell that its writer had not seen that. In every other tier the key is taken out, whatever the caller gave: it says something about the person's private history. `latest` is the item's
 * latest `create` as this device has it, null for a new item.
 */
export function writtenOn<C extends Omit<FactContent, 'v' | 'l'>>(content: C, tierName: TierName, latest: string | null): C {
  if (!MOVING_TYPES.has(content.type)) return content;
  const { [WRITTEN_ON]: given, ...rest } = content.set ?? {};
  if (tierName === 'private' && latest !== null && content.op !== 'tombstone') return { ...content, set: { ...rest, [WRITTEN_ON]: latest } };
  return given === undefined ? content : { ...content, set: rest };
}
