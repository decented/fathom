import { HEX32, itemKey, type Rng, type SaveRequest, type Snapshot } from '../../core';
import type { SaveManyOptions } from '../../core/session';
import { canCreateCalendarEvents, readyCalendarAudiences } from '../../app/calendar-audience';
import { audienceEdit } from './audience';
import { audienceIn, contributorsInTier, eventTier, purgeRequests } from './requests';

// Writing named calendars (spec 09 §14): create, rename, change the default audience, delete. The consensus rules are the `cal.calendar` row in core/facts/authority.ts; what
// they cannot see (a limit, and whether a live event names the calendar, which is a fact about other items) is judged here, where a change is written, from the snapshot.

/** At most this many named calendars in one vault (decided in spec 09 §14). */
export const CALENDARS_MAX = 32;
export const CALENDAR_NAME_MAX = 60;

export type NamedRefusal = 'not-allowed' | 'invalid' | 'limit' | 'unavailable' | 'shared' | 'in-use' | 'unchanged' | 'audience';
export interface NamedWrite {
  requests: SaveRequest[];
  /** What `saveMany` guards the write with: the record, the calendar's own facts and, for a deletion, that no event came to name it meanwhile. */
  guards: Pick<SaveManyOptions, 'expectedRecord' | 'expectedItems' | 'expectedRelatedItems'>;
}
export type NamedResult = { ok: true; write: NamedWrite } | { ok: false; reason: NamedRefusal };
const refuse = (reason: NamedRefusal): NamedResult => ({ ok: false, reason });

const guardian = (snap: Snapshot, person: string): boolean => snap.ledger.record.guardians.some((p) => p.pubkey === person);
const liveState = (snap: Snapshot, owner: string, id: string, type: 'cal.calendar' | 'cal.event') => {
  const state = snap.model.items.get(itemKey(owner, id, type))?.result.state;
  return state && !state.tombstoned ? state : null;
};
const cleanName = (name: string): string => name.trim();

/** The live `cal.calendar` items of one vault, whether or not this device can read their names. */
export function calendarCount(snap: Snapshot, owner: string): number {
  let n = 0;
  for (const m of snap.model.items.values()) if (m.vaultOwner === owner && m.type === 'cal.calendar' && m.result.state && !m.result.state.tombstoned) n++;
  return n;
}
/** The live events of one vault that name a calendar: counted from the model, not from what a viewer's audience lets them read. */
export function eventsInCalendar(snap: Snapshot, owner: string, calendar: string): number {
  let n = 0;
  for (const m of snap.model.items.values()) if (m.vaultOwner === owner && m.type === 'cal.event' && m.result.state && !m.result.state.tombstoned && m.result.state.fields.calendar === calendar) n++;
  return n;
}
/** `saveMany`'s exact set of events naming a calendar, including tombstoned ones, so an event saved into it while this is open refuses the write as stale. */
function relatedEvents(snap: Snapshot, owner: string, calendar: string): NonNullable<SaveManyOptions['expectedRelatedItems']>[number] {
  const items = [...snap.model.items.values()].flatMap((m) => m.vaultOwner === owner && m.type === 'cal.event' && m.result.state?.fields.calendar === calendar ? [{ item: m.item, factIds: m.result.state.factIds }] : []);
  return { vaultOwner: owner, type: 'cal.event', field: 'calendar', value: calendar, items };
}
function ownTier(snap: Snapshot, viewer: string, id: string): { tier: string; fields: Readonly<Record<string, unknown>>; factIds: readonly string[] } | null {
  const state = liveState(snap, viewer, id, 'cal.calendar');
  const tier = eventTier(snap, viewer, id, 'cal.calendar');
  if (!state || !tier || !audienceIn(snap, viewer, tier) || !contributorsInTier(snap, viewer, id, 'cal.calendar', tier) || state.fields.audience !== tier) return null;
  return { tier, fields: state.fields, factIds: state.factIds };
}
const baseGuards = (snap: Snapshot): Pick<SaveManyOptions, 'expectedRecord'> => ({ expectedRecord: snap.ledger.record.eventId });

/** A new calendar in the viewer's own vault, sealed under `audience` (a tier of that vault). Anyone who may create events may (09 §11). */
export function createNamedCalendar(snap: Snapshot, viewer: string, id: string, input: { name: string; audience: string }): NamedResult {
  const name = cleanName(input.name);
  if (!guardian(snap, viewer) || !canCreateCalendarEvents(snap, viewer)) return refuse('not-allowed');
  if (!HEX32.test(id) || name.length < 1 || name.length > CALENDAR_NAME_MAX || !HEX32.test(input.audience)) return refuse('invalid');
  if (!audienceIn(snap, viewer, input.audience)) return refuse('audience');
  if (snap.model.items.get(itemKey(viewer, id, 'cal.calendar'))?.result.state != null) return refuse('invalid');
  if (calendarCount(snap, viewer) >= CALENDARS_MAX) return refuse('limit');
  return { ok: true, write: {
    requests: [{ vaultOwner: viewer, tierName: 'audience', tierId: input.audience, content: { type: 'cal.calendar', item: id, op: 'create', set: { name, audience: input.audience } } }],
    guards: { ...baseGuards(snap), expectedItems: [{ vaultOwner: viewer, item: id, type: 'cal.calendar', factIds: null }] },
  } };
}

/** A rename, in the calendar's own tier. Any family guardian may rename, wherever the calendar's vault is. */
export function renameNamedCalendar(snap: Snapshot, viewer: string, owner: string, id: string, name: string): NamedResult {
  const next = cleanName(name);
  if (!guardian(snap, viewer) || !guardian(snap, owner)) return refuse('not-allowed');
  if (next.length < 1 || next.length > CALENDAR_NAME_MAX) return refuse('invalid');
  const state = liveState(snap, owner, id, 'cal.calendar');
  const tier = eventTier(snap, owner, id, 'cal.calendar');
  if (!state || !tier || !audienceIn(snap, owner, tier) || !contributorsInTier(snap, owner, id, 'cal.calendar', tier)) return refuse('unavailable');
  if (state.fields.name === next) return refuse('unchanged');
  return { ok: true, write: {
    requests: [{ vaultOwner: owner, tierName: 'audience', tierId: tier, content: { type: 'cal.calendar', item: id, op: 'edit', set: { name: next } } }],
    guards: { ...baseGuards(snap), expectedItems: [{ vaultOwner: owner, item: id, type: 'cal.calendar', factIds: state.factIds }] },
  } };
}

/**
 * A new default audience for a calendar of the viewer's own vault. It is sealed under that audience, so it is a reissue into the new tier, the way an event's audience
 * change is (an owner-authored create, then a purge of the old facts), and like an event's it may only widen: removing a reader needs a revocation lifecycle there is none of.
 * Refused while the calendar is shared (part B: the share's own flow holds the flag).
 */
export function changeCalendarAudience(snap: Snapshot, viewer: string, id: string, audience: string, rng: Rng): NamedResult {
  if (!guardian(snap, viewer)) return refuse('not-allowed');
  const own = ownTier(snap, viewer, id);
  if (!own) return refuse('unavailable');
  if (own.fields.shared === true) return refuse('shared');
  if (!HEX32.test(audience) || !audienceIn(snap, viewer, audience)) return refuse('audience');
  if (audience === own.tier) return refuse('unchanged');
  const ready = readyCalendarAudiences(snap, viewer);
  const from = ready.find((a) => a.tierId === own.tier), to = ready.find((a) => a.tierId === audience);
  if (!from || !to || audienceEdit(from.children, to.children) !== 'widen') return refuse('audience');
  const set = { ...own.fields, audience };
  return { ok: true, write: {
    requests: [
      { vaultOwner: viewer, tierName: 'audience', tierId: audience, content: { type: 'cal.calendar', item: id, op: 'create', set: Object.fromEntries(Object.entries(set).filter(([, v]) => v !== null && v !== undefined)) } },
      ...purgeRequests(snap, viewer, id, 'cal.calendar', audience, rng),
    ],
    guards: { ...baseGuards(snap), expectedItems: [{ vaultOwner: viewer, item: id, type: 'cal.calendar', factIds: own.factIds }] },
  } };
}

/**
 * Deletes a calendar, only when it is empty and not shared (spec 09 §14): no live event names it, and `shared` is not set (the consensus row refuses that too). The write is
 * guarded so an event saved into it in the meantime refuses the deletion as stale instead of being left naming a calendar that is gone.
 */
export function deleteNamedCalendar(snap: Snapshot, viewer: string, owner: string, id: string): NamedResult {
  if (!guardian(snap, viewer) || !guardian(snap, owner)) return refuse('not-allowed');
  const state = liveState(snap, owner, id, 'cal.calendar');
  const tier = eventTier(snap, owner, id, 'cal.calendar');
  if (!state || !tier || !audienceIn(snap, owner, tier) || !contributorsInTier(snap, owner, id, 'cal.calendar', tier)) return refuse('unavailable');
  if (state.fields.shared === true) return refuse('shared');
  if (eventsInCalendar(snap, owner, id) > 0) return refuse('in-use');
  return { ok: true, write: {
    requests: [{ vaultOwner: owner, tierName: 'audience', tierId: tier, content: { type: 'cal.calendar', item: id, op: 'tombstone' } }],
    guards: { ...baseGuards(snap), expectedItems: [{ vaultOwner: owner, item: id, type: 'cal.calendar', factIds: state.factIds }], expectedRelatedItems: [relatedEvents(snap, owner, id)] },
  } };
}

/** The calendars the editor's select offers for an event of `owner`: that owner's, never another vault's (an event goes only in a calendar of its own vault). */
export const calendarOptions = <T extends { owner: string }>(calendars: readonly T[], owner: string): T[] => calendars.filter((c) => c.owner === owner);

export interface CalendarChoice {
  /** Who can see the event once the calendar is chosen: the calendar's default audience where it can be applied, else what was there. */
  children: readonly string[];
  /** The existing words when the default audience is not one this guardian can use. */
  error: 'calendar.audience.askManager' | null;
}
/**
 * Choosing a calendar in the event form sets the audience to the calendar's default (09 §14), but only where the event's audience can be set at all: your own event, in a series
 * edit. A saved event only ever widens (`audienceEdit`), so a default that would take a reader away leaves the audience, and the calendar alone changes. A default audience
 * that is not ready is a new one to register, which only the managing guardian can do: the existing words say so.
 */
export function chooseCalendar(snap: Snapshot, input: { viewer: string; owner: string; calendar: NamedCalendarRef | undefined; editing: boolean; audienceEditable: boolean; originalChildren: readonly string[] | null; children: readonly string[] }): CalendarChoice {
  const same: CalendarChoice = { children: input.children, error: null };
  if (!input.calendar || !input.audienceEditable) return same;
  const ready = readyCalendarAudiences(snap, input.owner).find((a) => a.tierId === input.calendar!.audience);
  if (!ready) return { children: input.children, error: snap.records.at(-1)?.managing !== input.viewer ? 'calendar.audience.askManager' : null };
  if (input.editing && audienceEdit(input.originalChildren, ready.children) === 'refuse') return same;
  return { children: [...ready.children], error: null };
}
type NamedCalendarRef = { audience: string };
