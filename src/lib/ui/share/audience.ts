import { readyCalendarAudiences } from '../../app/calendar-audience';
import { type FactType, itemKey, type Snapshot } from '../../core';
import { eventTier } from '../calendar/requests';
import { agree } from './ask';
import type { Look } from './asking.svelte';

// The one question (spec 08 §4) for what is shared with chosen children: an event that goes to an audience with someone new in it, and a named calendar's name (09 §3, §14). A save of these has two steps, the audience
// and then the event, with a wait between them, so the press is kept here and holds for exactly what it showed.

/** Everyone who can read an event or a calendar of this person's audience: every guardian, and the children it lists that are in the family. */
export const audienceReaders = (snap: Snapshot, children: readonly string[]): string[] => [...snap.ledger.record.guardians.map((g) => g.pubkey), ...children.filter((p) => snap.ledger.record.children.some((c) => c.pubkey === p))];
/** The children of an audience of `owner`; null when this device can't tell (another guardian's). */
export const audienceChildren = (snap: Snapshot, owner: string, tierId: string): readonly string[] | null => readyCalendarAudiences(snap, owner).find((a) => a.tierId === tierId)?.children ?? null;

/**
 * What a save would newly give: the item, and the changed dates of a series that move with it, to everybody who will read it and whom the form didn't show. Null when that is nobody. `viewer` is the one who saves.
 */
function audienceLook(snap: Snapshot, args: { viewer: string; owner: string; item: string; type: 'cal.event' | 'cal.calendar'; children: readonly string[]; shown: readonly string[] }): Look | null {
  const { viewer, owner, item, type, shown } = args, known = new Set([viewer, ...shown]);
  const readers = audienceReaders(snap, args.children).filter((p) => !known.has(p));
  if (readers.length === 0) return null;
  const entry = (id: string, kind: FactType) => ({ vaultOwner: owner, item: id, type: kind, factIds: snap.model.items.get(itemKey(owner, id, kind))?.result.state?.factIds ?? null });
  // The changed dates of a series move with it, and only then do they go to somebody new.
  const from = type === 'cal.event' ? eventTier(snap, owner, item) : null, now = from === null ? null : audienceChildren(snap, owner, from), moves = now !== null && args.children.some((c) => !now.includes(c));
  const dates = moves ? [...snap.model.items.values()].filter((m) => m.vaultOwner === owner && m.type === 'cal.override' && m.result.state?.tombstoned === false && m.result.state.fields.event_id === item && eventTier(snap, owner, m.item, 'cal.override') === from) : [];
  return { widening: { readers, items: [entry(item, type), ...dates.map((m) => entry(m.item, 'cal.override'))] }, requests: [] };
}

/** Who the event's form shows when it is opened: every guardian, and the children of the event's audience. Of a new one, or one whose audience this device can't tell, the guardians. */
export const shownAtOpening = (snap: Snapshot, owner: string, tierId: string | null): string[] => audienceReaders(snap, tierId === null ? [] : audienceChildren(snap, owner, tierId) ?? []);

/**
 * What a save of the event's form would newly give. Only the owner changes who an event is for, and only of the whole event, so any other save has the guardians to look at. A new event's children are chosen by name in the
 * form itself; those that an event gets are asked about. `told`: who the form showed when it was opened, or its draft was begun.
 */
export function eventLook(snap: Snapshot, form: { viewer: string; owner: string; item: string; editing: boolean; scope: 'series' | 'occurrence' | 'following'; children: readonly string[]; told: readonly string[] }): Look | null {
  const { viewer, owner, item, editing, scope, told } = form, children = owner === viewer && scope === 'series' ? form.children : [];
  return audienceLook(snap, { viewer, owner, item, type: 'cal.event', children, shown: editing ? told : [...told, ...children] });
}

/** What a change of a named calendar's audience would newly give: its name. */
export const calendarLook = (snap: Snapshot, change: { viewer: string; item: string; children: readonly string[]; told: readonly string[] }): Look | null =>
  audienceLook(snap, { viewer: change.viewer, owner: change.viewer, item: change.item, type: 'cal.calendar', children: change.children, shown: change.told });

/** One press of Save and what the person agreed to in it. */
export class AudiencePress {
  private agreed: string | undefined;
  constructor(private readonly snapshot: () => Snapshot | null, private readonly look: (snap: Snapshot) => Look | null) {}

  /** A new press: an answer to an earlier one doesn't count for what the form says now. */
  begin(): void { this.agreed = undefined; }

  /** Asks if there is something to ask that this press hasn't been answered for. Resolves the snapshot that the save may be made from, or null to go back to the form. */
  async allows(): Promise<Snapshot | null> {
    const answer = await agree(this.snapshot, this.look, { agreed: this.agreed });
    if (typeof answer === 'string') { this.agreed = undefined; return null; }
    this.agreed = answer.key;
    return answer.snap;
  }
}
