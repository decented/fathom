import { itemKey, type SaveRequest, type Snapshot } from '../../core';
import { settingsItem } from '../settings/requests';

// The parts of Today a person can hide (spec 15 §2). Kept in their own `settings` fact, so it follows them to every device. Writing in the log, the
// sync state and the backup reminder are always there: a person must not be able to lose sight of them.

export const TODAY_PARTS = ['plan', 'habits', 'events', 'todos', 'projects'] as const;
export type TodayPart = (typeof TODAY_PARTS)[number];

/** Everything the person hides, names this build does not know among it. */
function hiddenNames(snap: Snapshot, person: string): string[] {
  const item = settingsItem(snap, person);
  const v = item === null ? undefined : snap.model.items.get(itemKey(person, item, 'settings'))?.result.state?.fields['today_hidden'];
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

export const hiddenParts = (snap: Snapshot, person: string): ReadonlySet<string> => new Set(hiddenNames(snap, person));

/** Shows or hides one part; names from a newer build are kept as they are. Null when nothing would change. `style` is for the `create` of a person with no settings yet. */
export function todayPartRequest(snap: Snapshot, person: string, part: TodayPart, shown: boolean, style: string, newItem: () => string): SaveRequest | null {
  const was = hiddenNames(snap, person);
  if (was.includes(part) !== shown) return null;
  const today_hidden = shown ? was.filter((x) => x !== part) : [...was, part];
  const tierName = snap.ledger.record.children.some((c) => c.pubkey === person) ? 'own' : 'private';
  const item = settingsItem(snap, person);
  return {
    vaultOwner: person,
    tierName,
    content: item === null ? { type: 'settings', item: newItem(), op: 'create', set: { style, today_hidden } } : { type: 'settings', item, op: 'edit', set: { today_hidden } },
  };
}
