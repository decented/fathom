import { compareFacts, HEX32, HEX64, itemKey, newId, type FactType, type Rng, type SaveRequest, type Snapshot } from '../../core';
import { addDays, expandEvent, isCalendarDate, validateCalendarEvent, type CalendarEvent, type CalendarTime, type EventOverride } from '../../core/calendar';
import { PURGE_IDS_MAX } from '../log/requests';

export interface CalendarValues {
  summary: string;
  description: string;
  location: string;
  start: CalendarTime;
  end?: CalendarTime;
  rrule: string;
  participants: string[];
  reminders: number[];
  status: 'confirmed' | 'cancelled';
  audience: string;
  /**
   * Named calendars (spec 09 §14): the item id of a `cal.calendar` in the event's own vault; '' puts the event in the family calendar; absent leaves an existing event's
   * calendar as it is (the editor says nothing about a calendar this device cannot read, so a save never clears one it cannot see).
   */
  calendar?: string;
  /**
   * Part C (spec C.2): the opaque `source` key that marks the event as a copy of a followed calendar's event. It belongs in the fact that creates the event, so a calendar shared by
   * link never publishes the event for a round and then withdraws it. Never set on an occurrence's override; absent leaves an existing event's `source` as it is.
   */
  source?: string;
}

/** UI validation complements consensus field checks with endpoint/recurrence semantics. */
export function validCalendarValues(values: CalendarValues): boolean {
  if (values.summary.trim().length < 1 || values.summary.trim().length > 200 || values.description.length > 10000 || values.location.length > 1000 || values.rrule.length > 1024 || !HEX32.test(values.audience)) return false;
  if (values.calendar !== undefined && values.calendar !== '' && !HEX32.test(values.calendar)) return false;
  if (values.source !== undefined && !HEX32.test(values.source)) return false;
  if (values.participants.length > 50 || values.participants.some((p) => !HEX64.test(p)) || values.reminders.length > 10 || !['confirmed', 'cancelled'].includes(values.status)) return false;
  try { validateCalendarEvent({ ...values, eventId: 'validation', ...(values.rrule === '' ? { rrule: undefined } : {}) }); return true; }
  catch { return false; }
}

export function calendarValues(event: CalendarEvent, audience: string): CalendarValues {
  return { summary: event.summary, description: event.description ?? '', location: event.location ?? '', start: event.start, ...(event.end ? { end: event.end } : {}), rrule: event.rrule ?? '', participants: [...event.participants ?? []], reminders: [...event.reminders ?? [60]], status: event.status ?? 'confirmed', audience };
}

export function eventSet(values: CalendarValues): Record<string, unknown> {
  return {
    summary: values.summary.trim(), start: values.start, status: values.status, audience: values.audience,
    ...(values.description !== '' ? { description: values.description } : {}),
    ...(values.location !== '' ? { location: values.location } : {}),
    ...(values.end ? { end: values.end } : {}), ...(values.rrule !== '' ? { rrule: values.rrule } : {}),
    ...(values.participants.length ? { participants: values.participants } : {}),
    ...(values.calendar ? { calendar: values.calendar } : {}),
    ...(values.source ? { source: values.source } : {}),
    reminders: values.reminders,
  };
}

/**
 * The `source` the new half of a "this and following" split carries when the event being split is a copy of a followed calendar's event, else undefined. The new half is a copy too
 * as far as publishing goes (never published in a calendar shared by link), but it is not the copy the children's share planner keeps in step: its `source` is its own item id, a key
 * no follow derives (`sourceKey` is a hash), so the planner never finds it by `source` and no copy link names it. The half left behind keeps the original `source`, and was edited by the split.
 */
export function splitSource(snap: Snapshot, owner: string, id: string, newId: string): string | undefined {
  return typeof stateOf(snap, owner, id, 'cal.event')?.fields.source === 'string' ? newId : undefined;
}

/** `eventSet`, with an existing event's calendar carried through when the values say nothing about it. */
function setKeeping(values: CalendarValues, old: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const set = eventSet(values);
  if (values.calendar === undefined && typeof old.calendar === 'string') set.calendar = old.calendar;
  return set;
}

const guardian = (snap: Snapshot, person: string): boolean => snap.ledger.record.guardians.some((p) => p.pubkey === person);
const stateOf = (snap: Snapshot, owner: string, id: string, type: FactType) => {
  const state = snap.model.items.get(itemKey(owner, id, type))?.result.state;
  return state && !state.tombstoned ? state : null;
};
export function eventTier(snap: Snapshot, owner: string, id: string, type: 'cal.event' | 'cal.override' | 'cal.calendar' = 'cal.event'): string | null {
  const state = stateOf(snap, owner, id, type);
  return [...state?.factIds ?? []].reverse().map((fact) => snap.ledger.facts.get(fact)).find((f) => f?.content.op === 'create')?.tierId ?? null;
}
/** Folded values after the latest create must all belong to the actual source audience. */
export function contributorsInTier(snap:Snapshot,owner:string,id:string,type:FactType,tier:string):boolean {
  const ids = stateOf(snap,owner,id,type)?.factIds ?? [];
  const facts = ids.map((fact) => snap.ledger.facts.get(fact));
  let create = -1;
  for (let i = facts.length - 1; i >= 0; i--) if (facts[i]?.content.op === 'create') { create = i; break; }
  return create >= 0 && facts.slice(create).every((fact) => fact && fact.tierId === tier);
}
export function audienceIn(snap: Snapshot, owner: string, tier: string): boolean {
  let matches = 0;
  let valid = false;
  for (const vault of snap.ledger.record.vaults) for (const [name, id] of Object.entries(vault.tiers)) {
    if (id !== tier) continue;
    matches++;
    valid = vault.pubkey === owner && !['own', 'keepers', 'private', 'family'].includes(name);
  }
  return matches === 1 && valid && guardian(snap, owner);
}

export function createCalendarRequest(snap: Snapshot, viewer: string, id: string, values: CalendarValues): SaveRequest | null {
  if (!guardian(snap, viewer) || !HEX32.test(id) || snap.model.items.get(itemKey(viewer,id,'cal.event'))?.result.state != null || !audienceIn(snap, viewer, values.audience) || !validCalendarValues(values) || !calendarIn(snap, viewer, values.calendar)) return null;
  return { vaultOwner: viewer, tierName: 'audience', tierId: values.audience, content: { type: 'cal.event', item: id, op: 'create', set: eventSet(values) } };
}

const OPTIONAL = ['description', 'location', 'end', 'rrule', 'participants', 'reminders', 'calendar'] as const;
/** A calendar an event may name (spec 09 §14): none ('' or absent), or a live `cal.calendar` of the event's own vault, never another vault's. */
const calendarIn = (snap: Snapshot, owner: string, calendar: string | undefined): boolean => !calendar || stateOf(snap, owner, calendar, 'cal.calendar') !== null;
function changedSet(old: Readonly<Record<string, unknown>>, next: Record<string, unknown>): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(next)) if (JSON.stringify(old[key]) !== JSON.stringify(value)) patch[key] = value;
  for (const key of OPTIONAL) if (!(key in next) && old[key] !== undefined && old[key] !== null) patch[key] = null;
  return patch;
}

/** Ordinary edits stay in the actual audience tier. Audience changes require an owner-authored reissue. */
export function editCalendarRequest(snap: Snapshot, viewer: string, owner: string, id: string, values: CalendarValues): SaveRequest | null {
  const state = stateOf(snap, owner, id, 'cal.event');
  const tier = eventTier(snap, owner, id);
  if (!state || !tier || !guardian(snap, viewer) || !audienceIn(snap, owner, tier) || !contributorsInTier(snap,owner,id,'cal.event',tier) || values.audience !== tier || !validCalendarValues(values) || !calendarIn(snap, owner, values.calendar)) return null;
  const set = changedSet(state.fields, setKeeping(values, state.fields));
  return Object.keys(set).length ? { vaultOwner: owner, tierName: 'audience', tierId: tier, content: { type: 'cal.event', item: id, op: 'edit', set } } : null;
}

export function purgeRequests(snap: Snapshot, owner: string, id: string, type: FactType, tierId: string, rng: Rng): SaveRequest[] {
  const ids = [...snap.ledger.facts.values()].filter((f) => f.vaultOwner === owner && f.content.item === id && f.content.type === type && f.content.op !== 'tombstone' && !snap.model.deleted.has(f.id)).map((f) => f.id);
  const out: SaveRequest[] = [];
  for (let i = 0; i < ids.length; i += PURGE_IDS_MAX) out.push({ vaultOwner: owner, tierName: 'audience', tierId, content: { type: 'purge', item: newId(rng), op: 'create', set: { item: id, ids: ids.slice(i, i + PURGE_IDS_MAX) } } });
  return out;
}

/** Move the complete event and its occurrence exceptions together, retaining stable identities and cold-restorable owner genesis. */
export function moveCalendarRequests(snap: Snapshot, viewer: string, owner: string, id: string, values: CalendarValues, rng: Rng): SaveRequest[] {
  const state = stateOf(snap, owner, id, 'cal.event');
  const oldTier = eventTier(snap, owner, id);
  if (!state || !oldTier || owner !== viewer || !guardian(snap, viewer) || !audienceIn(snap, owner, values.audience) || !contributorsInTier(snap,owner,id,'cal.event',oldTier) || !validCalendarValues(values) || !calendarIn(snap, owner, values.calendar)) return [];
  if (oldTier === values.audience) { const edit = editCalendarRequest(snap, viewer, owner, id, values); return edit ? [edit] : []; }
  const next = setKeeping(values, state.fields);
  const set = { ...state.fields, ...next };
  for (const key of OPTIONAL) if (!(key in next)) delete set[key];
  const creates: SaveRequest[] = [{ vaultOwner: owner, tierName: 'audience', tierId: values.audience, content: { type: 'cal.event', item: id, op: 'create', set } }];
  const purges = purgeRequests(snap, owner, id, 'cal.event', values.audience, rng);
  // New create Lamports must preserve each occurrence's prior winning exception.
  // Map insertion order differs from accepted last-change order after edits.
  const overrides = [...snap.model.items.values()].filter((item) => item.vaultOwner === owner && item.type === 'cal.override' && item.result.state && !item.result.state.tombstoned && item.result.state.fields.event_id === id && eventTier(snap,owner,item.item,'cal.override') === oldTier && contributorsInTier(snap,owner,item.item,'cal.override',oldTier)).sort((a,b) => {
    const x = a.result.state!, y = b.result.state!;
    return compareFacts({l:x.lastL,id:x.factIds.at(-1)!},{l:y.lastL,id:y.factIds.at(-1)!}) || (a.item < b.item ? -1 : a.item > b.item ? 1 : 0);
  });
  for (const item of overrides) {
    const override = item.result.state;
    if (item.vaultOwner !== owner || item.type !== 'cal.override' || !override || override.tombstoned || override.fields.event_id !== id || eventTier(snap, owner, item.item, 'cal.override') !== oldTier) continue;
    creates.push({ vaultOwner: owner, tierName: 'audience', tierId: values.audience, content: { type: 'cal.override', item: item.item, op: 'create', set: Object.fromEntries(Object.entries(override.fields).filter(([, v]) => v !== null && v !== undefined)) } });
    purges.push(...purgeRequests(snap, owner, item.item, 'cal.override', values.audience, rng));
  }
  return [...creates, ...purges];
}

/** The same deterministic winner as the calendar projection, so editing one occurrence updates its existing fact item. */
export function overrideCalendarRequest(snap: Snapshot, viewer: string, owner: string, series: string, recurrenceId: string, patch: { [K in keyof Omit<EventOverride, 'recurrenceId'>]?: EventOverride[K] | null }, rng: Rng): SaveRequest | null {
  const tier = eventTier(snap, owner, series);
  const base = stateOf(snap, owner, series, 'cal.event');
  if (!tier || !base || typeof base.fields.rrule !== 'string' || !isCalendarDate(recurrenceId) || !guardian(snap, viewer) || !audienceIn(snap, owner, tier) || !contributorsInTier(snap,owner,series,'cal.event',tier)) return null;
  try {
    const date = patch.start?.date ?? recurrenceId;
    const projected = { ...base.fields, eventId: `${owner}:${series}`, overrides: [{ ...Object.fromEntries(Object.entries(patch).filter(([,value]) => value !== null)), recurrenceId }] } as unknown as CalendarEvent;
    if (!expandEvent(projected, { from: date, to: addDays(date, 1) }, { includeCancelled: true }).some((o) => o.recurrenceId === recurrenceId)) return null;
  } catch { return null; }
  const candidates = [...snap.model.items.values()].filter((m) => m.vaultOwner === owner && m.type === 'cal.override' && m.result.state && !m.result.state.tombstoned && m.result.state.fields.event_id === series && m.result.state.fields.recurrence_id === recurrenceId && eventTier(snap, owner, m.item, 'cal.override') === tier && contributorsInTier(snap,owner,m.item,'cal.override',tier));
  candidates.sort((a, b) => {
    const x = a.result.state!, y = b.result.state!;
    return compareFacts({ l: y.lastL, id: y.factIds.at(-1)! }, { l: x.lastL, id: x.factIds.at(-1)! }) || (a.item < b.item ? 1 : a.item > b.item ? -1 : 0);
  });
  const previous = candidates[0];
  return { vaultOwner: owner, tierName: 'audience', tierId: tier, content: { type: 'cal.override', item: previous?.item ?? newId(rng), op: previous ? 'edit' : 'create', set: { event_id: series, recurrence_id: recurrenceId, ...(previous ? patch : Object.fromEntries(Object.entries(patch).filter(([,value]) => value !== null))) } } };
}
