import type { DraftSummary } from '../../app/drafts';
import type { Snapshot } from '../../core';
import { addDays, daysInMonth, isCalendarDate } from '../../core/calendar';
import { projectDetail, todoById } from '../../views';
import { readable } from '../../views/calendar';
import { liveOf } from '../../views/shared';
import type { Clock } from '../../views/time';

export const CALENDAR_VIEWS = ['month', 'week', 'day', 'agenda'] as const;
export type CalendarMode = typeof CALENDAR_VIEWS[number];

export function calendarRoute(params: URLSearchParams, today: string, smallScreen = false): { view: CalendarMode; date: string } {
  const value = params.get('view');
  const view = CALENDAR_VIEWS.includes(value as CalendarMode) ? value as CalendarMode : smallScreen ? 'agenda' : 'month';
  const day = params.get('date');
  return { view, date: day && isCalendarDate(day) ? day : today };
}

export function calendarHref(view: CalendarMode, date: string): string {
  return `/calendar?view=${view}&date=${encodeURIComponent(date)}`;
}

/** Navigate civil periods without the device timezone, preserving the day where the target month has it. */
export function shiftCalendarDate(date: string, view: CalendarMode, direction: -1 | 1): string | null {
  if (!isCalendarDate(date)) return null;
  try {
    if (view === 'day' || view === 'week') return addDays(date, direction * (view === 'week' ? 7 : 1));
    const year = Number(date.slice(0, 4));
    const month = Number(date.slice(5, 7));
    const index = (year - 1) * 12 + month - 1 + direction;
    const nextYear = Math.floor(index / 12) + 1;
    const nextMonth = index % 12 + 1;
    if (nextYear < 1 || nextYear > 9999) return null;
    const day = Math.min(Number(date.slice(8)), daysInMonth(nextYear, nextMonth));
    return `${String(nextYear).padStart(4, '0')}-${String(nextMonth).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  } catch { return null; }
}

/** All edits to a series share a draft id. Resume the saved scope and occurrence, even from a different date. */
export function calendarDraftHref(draft: DraftSummary, back: string | null): string {
  const query = new URLSearchParams({ draft: draft.id });
  if (back) query.set('from', back);
  if (draft.kind === 'calendar-new') return `/calendar/new?${query}`;
  if (draft.fields.scope === 'occurrence' || draft.fields.scope === 'following') {
    query.set('scope', draft.fields.scope);
    query.set('occurrence', String(draft.fields.recurrenceId ?? ''));
  }
  return `/calendar/event/${draft.owner}/${encodeURIComponent(String(draft.fields.item))}/edit?${query}`;
}

export function calendarEventHref(owner: string, id: string, recurrenceId?: string, back?: string | null): string {
  const query = new URLSearchParams();
  if (back) query.set('from', back);
  if (recurrenceId) query.set('occurrence', recurrenceId);
  return `/calendar/event/${encodeURIComponent(owner)}/${encodeURIComponent(id)}${query.size ? `?${query}` : ''}`;
}

// Only carry the originating view and date. Journal text and event names never enter the address.
export function withCalendarFrom(href: string, back: string | null | undefined): string {
  return back ? `${href}${href.includes('?') ? '&' : '?'}from=${encodeURIComponent(back)}` : href;
}

/** A calendar deadline opens the project or to-do itself (spec 09, 08); `back` is the calendar page it was drawn on, so Back returns there. */
export function deadlineHref(row: { itemType: 'project' | 'todo'; owner: string; id: string }, back?: string): string {
  const base = `/plan/${row.itemType === 'project' ? 'project' : 'todo'}/${encodeURIComponent(row.id)}?owner=${encodeURIComponent(row.owner)}`;
  return withCalendarFrom(base, back);
}

/**
 * Where a calendar deadline goes (spec 09): the item itself if the project or to-do is present and readable for this viewer in the same local data the calendar
 * draws from, otherwise the Plan list. The item pages never redirect on their own (a shared project that has not synced yet must be waited for), so the check is here.
 */
export function deadlineLink(snap: Snapshot, viewer: string, row: { itemType: 'project' | 'todo'; owner: string; id: string }, clock: Clock, weekStartsOn: number, back?: string): string {
  // Present, and read by this viewer's tiers by the rule the calendar draws its deadlines with (the project and to-do views check presence only).
  const live = liveOf(snap, row.owner, row.id, row.itemType);
  const there = live !== undefined && readable(snap, viewer, live) !== null
    && (row.itemType === 'project' ? projectDetail(snap, row.owner, row.id, viewer) !== null : todoById(snap, row.owner, row.id, clock, viewer, weekStartsOn) !== null);
  return there ? deadlineHref(row, back) : '/plan';
}

const CALENDAR_BACK = /^\/calendar\?view=(?:month|week|day|agenda)&date=\d{4}-\d{2}-\d{2}$/;

/** Only a page made by calendarHref. Saved event details keep this in history state so the event URL stays shareable. */
export function calendarBackTarget(params: URLSearchParams, saved?: string | null): string | null {
  const from = params.get('from') ?? saved;
  return typeof from === 'string' && CALENDAR_BACK.test(from) && isCalendarDate(from.slice(-10)) ? from : null;
}

/** The `owner` and `from` of an open item, to carry to its edit form and back, so Cancel and Save return to the same item and calendar page. */
export function carryItemQuery(params: URLSearchParams): string {
  const owner = params.get('owner');
  const from = calendarBackTarget(params);
  const parts = [...(owner !== null && /^[0-9a-f]{64}$/.test(owner) ? [`owner=${owner}`] : []), ...(from !== null ? [`from=${encodeURIComponent(from)}`] : [])];
  return parts.length > 0 ? `?${parts.join('&')}` : '';
}
