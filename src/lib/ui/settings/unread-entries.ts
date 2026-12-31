import { type FactType, itemKey, type Snapshot } from '../../core';
import { entryForm, entryTitle } from '../../views/entries';
import { calendarEventHref } from '../calendar/navigation';

// What this device wrote under a key that gave way (04 §5): it reads that with a key kept for this alone, and nobody else in the family can.

export interface UnreadEntry { type: FactType; item: string; title: string; href: string | null }
const WRITTEN: ReadonlySet<FactType> = new Set<FactType>(['entry', 'project', 'todo', 'habit', 'cal.event', 'cal.calendar', 'portfolio']);

/** Each once, by title, and how many facts not even this device can open any more. */
export function unreadEntries(snap: Snapshot): { entries: UnreadEntry[]; lost: number } {
  const out = new Map<string, UnreadEntry>(); let lost = 0;
  for (const id of snap.ledger.ownApart) {
    const content = snap.ledger.openedContent.get(id), fact = snap.ledger.facts.get(id);
    if (!content) { lost++; continue; }
    const { type, item } = content, key = `${type}|${item}`; if (!WRITTEN.has(type) || out.has(key)) continue;
    const state = fact ? snap.model.items.get(itemKey(fact.vaultOwner, item, type))?.result.state : undefined, field = (k: string): unknown => (state && !state.tombstoned ? state.fields[k] : content.set?.[k]);
    const title = type === 'entry' ? entryTitle(entryForm(field)) : String(field('title') ?? field('summary') ?? field('name') ?? '');
    const href = !state || state.tombstoned ? null : type === 'entry' ? `/log/${item}` : type === 'todo' ? `/plan/todo/${item}` : type === 'project' ? `/plan/project/${item}` : type === 'cal.event' ? calendarEventHref(fact!.vaultOwner, item) : null;
    out.set(key, { type, item, title, href });
  }
  return { entries: [...out.values()], lost };
}
