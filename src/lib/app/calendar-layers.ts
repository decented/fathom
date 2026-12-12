import { HEX32 } from '../core';
import type { CalendarExport } from '../core/calendar';
import type { CalendarView } from '../views/calendar';
import { calendarLayersKey, type DeviceDb } from './device-db';

// Which named calendars the Calendar screen of one profile shows (spec 09 §14). A view choice only: it is device-local and never synced, sent or exported, and nothing but
// the Calendar screen's rows reads it, so reminders, export and the duplicate check still see every event. Shown is the default; only the hidden ids are kept.
// Defensive on read: anything that does not parse is "nothing hidden".

type Settings = Pick<DeviceDb, 'setting' | 'putSetting'>;

/** More hidden ids than a vault has calendars (32) lets a deleted calendar's id fall out in time. */
export const HIDDEN_MAX = 64;

/** The calendar item ids this profile has hidden. */
export async function hiddenCalendars(db: Pick<DeviceDb, 'setting'>, profileId: string): Promise<ReadonlySet<string>> {
  // Re-entering Calendar while a tap is being saved should see the last queued preference.
  const pending = writes.get(db)?.get(profileId);
  if (pending) return pending.catch(() => storedLayers(db, profileId));
  return storedLayers(db, profileId);
}

async function storedLayers(db: Pick<DeviceDb, 'setting'>, profileId: string): Promise<ReadonlySet<string>> {
  const raw = await db.setting(calendarLayersKey(profileId));
  if (raw === null) return new Set();
  try {
    const parsed: unknown = JSON.parse(raw);
    const hidden = typeof parsed === 'object' && parsed !== null ? (parsed as { v?: unknown; hidden?: unknown }).hidden : undefined;
    if (!Array.isArray(hidden)) return new Set();
    return new Set(hidden.filter((id): id is string => typeof id === 'string' && HEX32.test(id)).slice(-HIDDEN_MAX));
  } catch { return new Set(); }
}

// Serialise read-modify-write per device and profile, including a quick second tap before the first write settles.
const writes = new WeakMap<Pick<DeviceDb, 'setting'>, Map<string, Promise<ReadonlySet<string>>>>();

/** Show or hide one calendar on this profile's Calendar screen. Showing is the absence of a mark, so nothing is stored when every calendar is shown. */
export async function setCalendarShown(db: Settings, profileId: string, calendar: string, shown: boolean): Promise<ReadonlySet<string>> {
  if (!HEX32.test(calendar)) throw new RangeError('A calendar is an item id');
  let pending = writes.get(db);
  if (!pending) { pending = new Map(); writes.set(db, pending); }
  const previous = pending.get(profileId);
  const save = () => saveLayer(db, profileId, calendar, shown);
  const next = previous ? previous.then(save, save) : save();
  pending.set(profileId, next);
  try { return await next; }
  finally { if (pending.get(profileId) === next) pending.delete(profileId); }
}

async function saveLayer(db: Settings, profileId: string, calendar: string, shown: boolean): Promise<ReadonlySet<string>> {
  const hidden = [...await storedLayers(db, profileId)].filter((id) => id !== calendar);
  if (!shown) hidden.push(calendar);
  const kept = hidden.slice(-HIDDEN_MAX);
  await db.putSetting(calendarLayersKey(profileId), kept.length === 0 ? null : JSON.stringify({ v: 1, hidden: kept }));
  return new Set(kept);
}

/**
 * The Calendar screen's rows without those of a hidden calendar. A row of the family calendar, and every deadline and log marker, stays. A row's calendar is the one the
 * viewer can read (views/calendar.ts), so an event in a calendar this device cannot read is a family row here, and is shown.
 */
export function withoutHidden<T extends object>(rows: readonly T[], hidden: ReadonlySet<string>): T[] {
  return hidden.size === 0 ? [...rows] : rows.filter((row) => {
    const calendar = (row as { calendar?: { id: string } | null }).calendar;
    return !(calendar && hidden.has(calendar.id));
  });
}

/** Keep the file's omissions, but name only series still visible when the picker closes or a layer changes.
 * A cut copy may have no drawn dates. An override may be visible when its master is filtered out. */
export function exportOmissions(view: CalendarView, skipped: CalendarExport['skipped'], hidden: ReadonlySet<string>): { titles: string[]; unnamed: boolean } {
  if (!skipped.length) return { titles: [], unnamed: false };
  const shown = new Set(withoutHidden(view.events, hidden).map((row) => row.seriesId));
  for (const cut of withoutHidden(view.cutShort, hidden)) shown.add(`${cut.owner}:${cut.id}`);
  const current = new Map(view.exportView.events.map((event) => [event.eventId, event.summary]));
  const titles = skipped.filter(({ eventId, summary }) => shown.has(eventId) && current.get(eventId) === summary).map((event) => event.summary);
  return { titles, unnamed: titles.length < skipped.length };
}
