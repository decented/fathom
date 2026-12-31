import { type FactType, itemKey, type Snapshot } from '../../../src/lib/core';

// What a test asks of the 0.4.0 release, in one place.
export { parseFactContent } from './content';
export { validateFactFields } from './fields';
export { foldItem } from './fold';

/** What a move's purge named in 0.4.0: every fact the item was folded from. */
export const purgeIds = (snap: Snapshot, owner: string, item: string, type: FactType): string[] => [...(snap.model.items.get(itemKey(owner, item, type))?.result.state?.factIds ?? [])];
