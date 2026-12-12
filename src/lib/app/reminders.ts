import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { toHex, utf8, type Snapshot } from '../core';
import { addDays, addWallMinutes, isWallTime, wallToInstant } from '../core/calendar';
import { calendarSources, calendarView, dateIn, type CalendarAccess, type Clock } from '../views';
import { type DeviceDb, notificationDeliveredKey, notificationPreferencesKey } from './device-db';

export interface ReminderPreferences { v: 1; enabled: boolean; defaultLeadMinutes: number }
export const DEFAULT_REMINDER_PREFERENCES: Readonly<ReminderPreferences> = { v: 1, enabled: false, defaultLeadMinutes: 60 };
export const REMINDER_HORIZON_SEC = 7 * 86_400;
/** What the native alarms look ahead (spec 14 §4): the unlocked app hands this much over, so a closed app still reminds. */
export const NATIVE_REMINDER_HORIZON_SEC = 14 * 86_400;
/** The browser plan refuses more than this many items; the native hand-over lifts it and the native side arms the soonest 450 across all profiles. */
export const REMINDER_PLAN_LIMIT = 512;
export const NATIVE_REMINDER_PLAN_LIMIT = 2048;
export interface ReminderPlanOptions {
  /** This profile's reminder-id key (`Fathom.reminderIdKey()`; the caller zeroes it). Ids are HMACs under it, so nothing that knows only the entry and the time can recompute them (spec 05 line 96). */
  idKey: Uint8Array;
  horizonSec?: number; limit?: number;
}
export const REMINDER_CATCHUP_SEC = 60;
/** Foreign facts can carry larger integers; unsupported browser offsets are reported explicitly, never silently promised. */
export const MAX_REMINDER_LEAD_MINUTES = 365 * 24 * 60;
export interface ReminderItem {
  id: string; at: number; kind: 'event' | 'deadline'; summary: string;
  owner: string; itemId: string; recurrenceId?: string; href: string;
}
export interface ReminderIssue { owner: string; itemId: string; code: 'calendar-unavailable' | 'offset-too-large' | 'nonexistent-time' | 'limit-exceeded' }
export interface ReminderPlan { items: ReminderItem[]; issues: ReminderIssue[] }

type Settings = Pick<DeviceDb, 'setting' | 'putSetting'>;
const validLead = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= MAX_REMINDER_LEAD_MINUTES;
interface ReminderSettings {
  preferences: ReminderPreferences;
  issue: 'read' | 'invalid' | null;
}
/** A failed read cannot authorise notifications or justify overwriting a saved choice with defaults. */
export async function loadReminderPreferences(db: Pick<Settings, 'setting'>, profileId: string): Promise<ReminderSettings> {
  const defaults = { ...DEFAULT_REMINDER_PREFERENCES };
  let raw: string | null;
  try { raw = await db.setting(notificationPreferencesKey(profileId)); }
  catch { return { preferences: defaults, issue: 'read' }; }
  if (raw === null) return { preferences: defaults, issue: null };
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      const o = value as Record<string, unknown>;
      if (o.v === 1 && typeof o.enabled === 'boolean' && validLead(o.defaultLeadMinutes)) {
        return { preferences: { v: 1, enabled: o.enabled, defaultLeadMinutes: o.defaultLeadMinutes }, issue: null };
      }
    }
  } catch { /* Damaged settings also default to off. Only an explicit change replaces them. */ }
  return { preferences: defaults, issue: 'invalid' };
}
export async function readReminderPreferences(db: Pick<Settings, 'setting'>, profileId: string): Promise<ReminderPreferences> {
  return (await loadReminderPreferences(db, profileId)).preferences;
}
export async function saveReminderPreferences(db: Pick<Settings, 'putSetting'>, profileId: string, preferences: ReminderPreferences): Promise<void> {
  if (preferences.v !== 1 || typeof preferences.enabled !== 'boolean' || !validLead(preferences.defaultLeadMinutes)) throw new RangeError('Invalid reminder preferences');
  await db.putSetting(notificationPreferencesKey(profileId), JSON.stringify({ v: 1, enabled: preferences.enabled, defaultLeadMinutes: preferences.defaultLeadMinutes }));
}
/** HMAC-SHA-256 under the profile's key: stable across sessions (the key comes from the device secret), opaque to anyone without it. */
const stableId = (key: Uint8Array, parts: readonly (string | number)[]): string => {
  const bytes = utf8(JSON.stringify(parts)); const mac = hmac(sha256, key, bytes);
  try { return toHex(mac); } finally { bytes.fill(0); mac.fill(0); }
};

/** Only this actual person's authorized calendar feeds the plan. No display person filter, sibling context, log text or device wall clock is consulted. */
export function reminderPlan(snap: Snapshot, viewer: string, clock: Clock, preferences: ReminderPreferences, access: CalendarAccess | undefined, options: ReminderPlanOptions): ReminderPlan {
  const horizon = options.horizonSec ?? REMINDER_HORIZON_SEC; const limit = options.limit ?? REMINDER_PLAN_LIMIT;
  const items: ReminderItem[] = []; const issues: ReminderIssue[] = [];
  if (!preferences.enabled) return { items, issues };
  if (!validLead(preferences.defaultLeadMinutes) || !Number.isFinite(clock.nowSec)) throw new RangeError('Invalid reminder planning inputs');
  let lead = 1440;
  for (const source of calendarSources(snap, viewer, access)) {
    const offsets = [source.event.reminders ?? [preferences.defaultLeadMinutes], ...(source.event.overrides ?? []).map((o) => o.reminders ?? [])].flat();
    for (const offset of offsets) {
      if (offset > MAX_REMINDER_LEAD_MINUTES) issues.push({ owner: source.owner, itemId: source.id, code: 'offset-too-large' });
      else if (validLead(offset)) lead = Math.max(lead, offset);
    }
  }
  const from = addDays(dateIn(clock.nowSec - REMINDER_CATCHUP_SEC, clock.tz), -1);
  const to = addDays(dateIn(clock.nowSec + horizon + lead * 60, clock.tz), 2);
  let view;
  try { view = calendarView(snap, viewer, { view: 'agenda', date: from, tz: clock.tz, range: { from, to }, filters: { types: ['event', 'deadline'] } }, access); }
  catch { return { items: [], issues: [...issues, { owner: viewer, itemId: '', code: 'limit-exceeded' }] }; }
  for (const issue of view.issues) issues.push({ owner: issue.owner, itemId: issue.id, code: 'calendar-unavailable' });
  // A series whose last dates cannot be told: its other dates are reminded of; the ones it cannot tell are recorded as for an unavailable series.
  for (const series of view.cutShort) issues.push({ owner: series.owner, itemId: series.id, code: 'calendar-unavailable' });
  const add = (identity: readonly (string | number)[], at: number, value: Omit<ReminderItem, 'id' | 'at'>): void => {
    if (!Number.isFinite(at) || at < clock.nowSec - REMINDER_CATCHUP_SEC || at > clock.nowSec + horizon) return;
    items.push({ ...value, id: stableId(options.idKey, [viewer, ...identity, at]), at });
  };
  for (const row of view.events) {
    for (const offset of new Set(row.occurrence.reminders ?? [preferences.defaultLeadMinutes])) {
      if (!validLead(offset)) continue;
      // All-day offsets are civil wall minutes before local09:00, so a day means
      // the previous morning even when the UTC offset changes overnight.
      const instant = isWallTime(row.occurrence.start)
        ? row.occurrence.startInstant! - offset * 60_000
        : wallToInstant(addWallMinutes({ date: row.occurrence.start.date, time: '09:00', tz: clock.tz }, -offset));
      if (instant === null || !Number.isFinite(instant)) { issues.push({ owner: row.owner, itemId: row.id, code: 'nonexistent-time' }); continue; }
      add(['event', row.owner, row.id, row.recurrenceId, offset], instant / 1000, { kind: 'event', owner: row.owner, itemId: row.id, recurrenceId: row.recurrenceId, summary: row.summary, href: `/calendar/event/${row.owner}/${row.id}?occurrence=${row.recurrenceId}` });
    }
  }
  // Spec 08 §6: a child's soft deadlines stay on the guardian's calendar without alerting them.
  const children = new Set(snap.ledger.record.children.map((child) => child.pubkey));
  for (const row of view.deadlines) {
    if (row.completed || (row.hardness === 'soft' && row.owner !== viewer && children.has(row.owner))) continue;
    for (const days of row.hardness === 'hard' ? [1, 0] : [0]) {
      const date = addDays(row.date, -days);
      const instant = wallToInstant({ date, time: '09:00', tz: clock.tz });
      if (instant === null) { issues.push({ owner: row.owner, itemId: row.id, code: 'nonexistent-time' }); continue; }
      add(['deadline', row.owner, row.itemType, row.id, row.date, days], instant / 1000, { kind: 'deadline', owner: row.owner, itemId: row.id, summary: row.summary, href: `/calendar?view=day&date=${row.date}` });
    }
  }
  const unique = [...new Map(items.map((item) => [item.id, item])).values()].sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
  if (unique.length > limit) return { items: [], issues: [...issues, { owner: viewer, itemId: '', code: 'limit-exceeded' }] };
  return { items: unique, issues };
}

/** Delivery bookkeeping contains opaque hashes/times only, never names, titles or notification text. The writer serializes claims before showing anything. */
export async function claimReminder(db: Settings, profileId: string, item: Pick<ReminderItem, 'id' | 'at'>, nowSec: number, active: () => boolean): Promise<boolean> {
  if (!active()) return false;
  const raw = await db.setting(notificationDeliveredKey(profileId));
  let saved: unknown = raw === null ? {} : JSON.parse(raw);
  if (typeof saved !== 'object' || saved === null || Array.isArray(saved)) throw new Error('Corrupt reminder delivery state');
  const entries = Object.entries(saved as Record<string, unknown>);
  if (entries.some(([id, at]) => !/^[0-9a-f]{64}$/.test(id) || typeof at !== 'number' || !Number.isFinite(at))) throw new Error('Corrupt reminder delivery state');
  if (!active() || Object.prototype.hasOwnProperty.call(saved, item.id)) return false;
  const standing = entries.filter(([, at]) => (at as number) >= nowSec - 30 * 86_400).sort((a, b) => (b[1] as number) - (a[1] as number)).slice(0, 2047);
  saved = Object.fromEntries([...standing, [item.id, item.at]]);
  if (!active()) return false;
  await db.putSetting(notificationDeliveredKey(profileId), JSON.stringify(saved));
  return active();
}
