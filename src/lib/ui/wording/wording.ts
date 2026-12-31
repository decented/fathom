import { type FactType, itemKey, type Snapshot } from '../../core';
import { factsOf } from '../../core/model/dropped';
import { MOVING_TYPES } from '../../core/model/present';
import { stillShared } from '../../core/model/still-shared';
import { leftOut, type LeftOut } from '../../core/model/left-out';
import { dateIn, projects } from '../../views';
import { entryForm, entryTitle, type MediaRef, type Turn } from '../../views/entries';
import { longDate } from '../log/format';
import { deadlineText } from '../plan/format';
import { isWallTime, parseRRule, type CalendarTime } from '../../core/calendar';
import { dayWords, ruleWords, whenWords } from '../calendar/day-words';
import { reminderKey } from '../calendar/form';
import type { Deadline } from '../../views';
import { t, type MessageId } from '../t';

// What the view of an item's other wording says (spec 06 §3 "Left out"): the list the core gives, oldest first, turned into labelled words, photos and recordings as the app shows them elsewhere.

export type Row =
  | { kind: 'text'; label: MessageId; text: string }
  | { kind: 'turns'; turns: readonly Turn[] }
  | { kind: 'media'; media: readonly MediaRef[] };

export interface Piece {
  key: string;
  /** When it was written; for a tick, what it made of the to-do. */
  heading: string;
  /** Who wrote it, when it wasn't the person reading. */
  writer: string | null;
  /** For one changed date of a series: which. */
  only: string | null;
  rows: readonly Row[];
  others: string;
}

export interface Reader {
  snap: Snapshot;
  owner: string;
  viewer: string;
  /** The device's time zone. */
  tz: string;
  nameOf(person: string): string | undefined;
  /** The name of one of the family's named calendars, where this device can read it. */
  calendarName?(id: string): string | undefined;
}

/** The pieces of an item's list for this viewer: none where there is nothing, or where this device can't tell. */
export const listed = (snap: Snapshot, owner: string, item: string, type: FactType, viewer: string): LeftOut[] =>
  leftOut(snap, owner, item, type, viewer).sort((a, b) => a.writtenAt - b.writtenAt);

/** Whether a share of the item that its take-back didn't know of is still there to be ended: the owner's alone to see (06 §3 "Still shared"). */
export const isStillShared = (snap: Snapshot, owner: string, item: string, type: FactType, viewer: string): boolean =>
  owner === viewer && stillShared(snap, owner, item, type).length > 0;

export interface Thing {
  item: string;
  type: FactType;
  /** As written; '' for an entry with nothing to call it by. */
  title: string;
}

const things = new WeakMap<Snapshot, Map<string, readonly Thing[]>>();
/** Everything of the person's that is still shared, worked out once for a snapshot. */
export function stillSharedThings(snap: Snapshot, owner: string): readonly Thing[] {
  const made = things.get(snap) ?? new Map<string, readonly Thing[]>(); things.set(snap, made);
  let found = made.get(owner);
  if (!found) {
    found = [...snap.model.items.values()].flatMap((m) => {
      const { item, type } = m, state = m.result.state;
      // Most items were never shared, and that is told without asking what became of each.
      if (m.vaultOwner !== owner || !state || !MOVING_TYPES.has(type) || !factsOf(snap, itemKey(owner, item, type)).some((f) => f.tierName !== 'private' && f.content.op === 'create')) return [];
      if (stillShared(snap, owner, item, type).length === 0) return [];
      const title = type === 'entry' ? entryTitle(entryForm((k) => state.fields[k])) : String(state.fields.title ?? '');
      return [{ item, type, title }];
    });
    made.set(owner, found);
  }
  return found;
}

/** What a question before deleting says under it: what it says of copies, and that the item's other wording goes too where there is some (06 §3). */
export function deletionNote(copies: string | undefined, snap: Snapshot | null, owner: string, item: string, type: FactType, viewer: string): string | undefined {
  if (snap === null || listed(snap, owner, item, type, viewer).length === 0) return copies;
  return [copies, t('wording.goesToo')].filter(Boolean).join(' ');
}

const names = (value: unknown, title: (id: string) => string): string => (Array.isArray(value) ? value : [value]).map((id) => title(String(id))).join(', ');

/** One field of a piece, as a row; `null` or nothing stands for a field that was cleared. */
function rowOf(field: string, value: unknown, reader: Reader, event: boolean): Row {
  const { snap, owner, viewer } = reader;
  const project = (id: string): string => projects(snap, owner, viewer).find((p) => p.id === id)?.title ?? t('wording.goneProject');
  const label = (event ? EVENT_LABELS[field] : LABELS[field]) ?? 'wording.other';
  const text = (words: string): Row => ({ kind: 'text', label, text: words });
  if (event) {
    // What the form leaves empty says something of its own for these.
    if (field === 'rrule' && !value) return text(t('calendar.repeat.none'));
    if (field === 'reminders' && Array.isArray(value) && value.length === 0) return text(t('calendar.reminder.none'));
    if (field === 'calendar' && !value) return text(t('calendar.named.family'));
  }
  if (value === null || value === undefined || value === '' || (Array.isArray(value) && value.length === 0)) return text(t('wording.removed'));
  if (field === 'media') return { kind: 'media', media: entryForm((k) => (k === 'media' ? value : undefined)).media };
  if (field === 'turns') return { kind: 'turns', turns: entryForm((k) => (k === 'turns' ? value : undefined)).turns };
  if (field === 'project_ids' || field === 'project_id') return text(names(value, project));
  if (field === 'deadline') return text((value as Deadline).kind === 'none' ? t('plan.kindNone') : deadlineText(value as Deadline, reader.tz));
  if (event) {
    if (field === 'start' || field === 'end') return text(when(value as CalendarTime, reader.tz));
    if (field === 'rrule') return text(repeats(String(value)));
    if (field === 'participants') return text(names(value, (id) => reader.nameOf(id) ?? t('calendar.unknownPerson')));
    if (field === 'reminders') return text((value as number[]).map((minutes) => { const key = reminderKey(minutes); return key ? t(key) : t('calendar.reminderOffset', { minutes: String(minutes) }); }).join(', '));
    if (field === 'calendar') return text(reader.calendarName?.(String(value)) ?? t('wording.otherCalendar'));
    if (field === 'status') return text(t(value === 'cancelled' ? 'calendar.cancelled' : 'wording.confirmed'));
  }
  if (field === 'status') return text(typeof value === 'string' && value in STATUS ? t(STATUS[value]!) : String(value));
  if (field === 'event_ids') return text(names(value, (id) => String([...snap.model.items.values()].find((m) => m.type === 'cal.event' && m.item === id)?.result.state?.fields.summary ?? t('wording.goneEvent'))));
  if (field === 'date' && typeof value === 'string') return text(longDate(value));
  return text(typeof value === 'string' ? value : JSON.stringify(value));
}

const LABELS: Readonly<Record<string, MessageId>> = {
  date: 'editor.date',
  title: 'wording.title',
  text: 'wording.words',
  turns: 'wording.answers',
  summary: 'models.summaryLabel',
  media: 'editor.media',
  project_ids: 'editor.projects',
  event_ids: 'wording.events',
  notes: 'plan.notes',
  description: 'plan.description',
  status: 'wording.status',
  deadline: 'plan.deadline',
  project_id: 'plan.project',
};
const EVENT_LABELS: Readonly<Record<string, MessageId>> = {
  summary: 'calendar.title',
  start: 'calendar.startDate',
  end: 'calendar.endDate',
  rrule: 'calendar.repeat',
  location: 'calendar.location',
  description: 'calendar.description',
  participants: 'wording.people',
  reminders: 'calendar.reminders',
  calendar: 'calendar.named.inCalendar',
  status: 'wording.status',
};
/** A time as it was written, with its zone where that isn't this device's. */
const when = (value: CalendarTime, tz: string): string => (isWallTime(value) && value.tz !== tz ? `${whenWords(value)} (${value.tz})` : whenWords(value));
function repeats(rule: string): string {
  try { return ruleWords(parseRRule(rule)); } catch { return rule; }
}
const STATUS: Readonly<Record<string, MessageId>> = { active: 'plan.statusActive', done: 'plan.statusDone', archived: 'plan.statusArchived' };
/** A piece's fields are read in the order above; one the screens don't know comes last. */
const place = (labels: Readonly<Record<string, MessageId>>, field: string): number => { const order = Object.keys(labels); return order.indexOf(field) + 1 || order.length + 1; };

/** Fields as rows, in the order a person reads them. */
export function rowsOf(fields: Readonly<Record<string, unknown>>, reader: Reader, event: boolean): Row[] {
  const labels = event ? EVENT_LABELS : LABELS;
  return Object.entries(fields).sort(([a], [b]) => place(labels, a) - place(labels, b)).map(([field, value]) => rowOf(field, value, reader, event));
}

const others = (given: boolean | null): string => t(given === true ? 'wording.given' : given === false ? 'wording.notShownGiven' : 'wording.cannotTell');

export function pieces(reader: Reader, item: string, type: FactType): Piece[] {
  const { snap, owner, viewer, tz } = reader;
  return listed(snap, owner, item, type, viewer).map((p, i) => {
    const date = longDate(dateIn(p.writtenAt, tz)), event = p.type === 'cal.event' || p.type === 'cal.override';
    return {
      key: `${p.id}/${i}`,
      heading: p.done === undefined ? date : t(p.done ? 'wording.markedDone' : 'wording.markedNotDone', { date }),
      writer: p.by === null || p.by === viewer ? null : t('wording.writtenBy', { name: reader.nameOf(p.by) ?? t('calendar.unknownPerson') }),
      only: p.recurrenceId === undefined ? null : t('wording.onlyDate', { date: dayWords(p.recurrenceId) }),
      rows: rowsOf(p.fields, reader, event),
      others: others(p.given),
    };
  });
}

/** The name a saved photo or recording is offered under. */
export function mediaFileName(media: MediaRef, n: number): string {
  const ext = /^[a-z]+\/([a-z0-9]+)/.exec(media.mime)?.[1] ?? 'bin';
  return `fathom-${media.type}-${n}.${ext === 'jpeg' ? 'jpg' : ext}`;
}
