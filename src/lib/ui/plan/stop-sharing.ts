import type { FactType, Rng, SaveRequest, Snapshot } from '../../core';
import { stillShared, unendedFacts } from '../../core/model/still-shared';
import { moveRequests } from './requests';

/**
 * Ends the shares of private items that no take-back has ended (spec 05 §7, 06 §3 "Still shared"), in one write: for each item what only those shares held, kept in private for the list of what it left out, then a
 * fresh private `create` of the item as it is, and the purge. It's the take-back again, now that this device knows of them, so it changes no page. Nothing for an item that has no such share, so pressing twice
 * saves nothing the second time.
 */
export function stopSharingRequests(args: { snap: Snapshot; owner: string; items: readonly { item: string; type: FactType }[]; rng: Rng }): SaveRequest[] {
  const { snap, owner, rng } = args;
  return args.items.flatMap(({ item, type }) => (stillShared(snap, owner, item, type).length > 0 ? moveRequests(snap, owner, item, type, 'private', {}, rng, unendedFacts(snap, owner, item, type)) : []));
}
