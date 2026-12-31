import { MAX_POST } from '../../../core/calendar/capture-limit';
import { addDays, isCalendarDate } from '../../../core/calendar';
import type { CalendarForm } from '../form';
import { readRepeat } from './repeat';
import { repeatOffer, type RepeatOffer } from './repeat-offer';

/** Capture can supply event details, never permissions, people, reminders or record identities. */
export type CaptureFields = Partial<
  Pick<
    CalendarForm,
    | 'summary'
    | 'description'
    | 'location'
    | 'allDay'
    | 'startDate'
    | 'startTime'
    | 'zone'
    | 'hasEnd'
    | 'endDate'
    | 'endTime'
    | 'endZone'
    | 'frequency'
    | 'days'
    | 'interval'
    | 'repeatEnd'
    | 'untilDate'
    | 'count'
  >
>;
/** What a post gave. Its repeat is never among the fields: `repeatOffer` is one that the review asks about, `repeatUnread` says that the post mentions one that could not be read for certain. */
export type PostFields = CaptureFields & { repeatOffer?: RepeatOffer; repeatUnread?: true };
export { MAX_POST };
const months = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
];

function civil(year: string, month: number, day: string): string {
  const value = [year, String(month).padStart(2, '0'), day.padStart(2, '0')].join('-');
  return isCalendarDate(value) ? value : '';
}

export function findLink(text: string): string | undefined {
  const match = text.match(/https?:\/\/[^\s<>"']+/iu);
  if (!match) return;
  // Step back over the sentence's punctuation, and over a closing bracket only when the address holds no opening one for it. The brackets are paired once and the end walked back
  // once: a pattern anchored at the end would start again at every bracket of a crafted address, and the text is not the guardian's own.
  const address = match[0], alone = new Set<number>();
  let end = address.length, open = 0;
  for (let i = 0; i < address.length; i++) {
    if (address[i] === '(') open++;
    else if (address[i] === ')' && --open < 0) {
      open = 0;
      alone.add(i);
    }
  }
  while (end > 0 && ('.,;!?'.includes(address[end - 1]!) || alone.has(end - 1))) end--;
  try {
    const url = new URL(address.slice(0, end));
    if (!url.username && !url.password) return url.href;
  } catch {
    /* An incomplete address stays in the post. */
  }
  return;
}

/** en-GB is the app's supported locale. Dates without a year and ambiguous numeric ranges need review. */
export function readPost(input: string, today: string): PostFields {
  if (input.length > MAX_POST) throw new RangeError('Post too large');
  const lines = input
    .trim()
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  const fields: PostFields = {};
  const text = input.replace(/https?:\/\/[^\s]+/giu, ' ');
  // Each full date is rewritten as the ISO one, so that the repeat is read from one form of date. One that doesn't exist stays as it was written.
  const dates = new Set<string>();
  const dated = (said: string, value: string) => {
    dates.add(value);
    return value || said;
  };
  const iso = text
    .replace(/\b(\d{4})-(\d{2})-(\d{2})\b/gu, (said: string, y: string, m: string, d: string) => dated(said, civil(y, Number(m), d)))
    .replace(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/gu, (said: string, d: string, m: string, y: string) => dated(said, civil(y, Number(m), d)))
    .replace(/\b(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]{3,9})\s+(\d{4})\b/giu, (said: string, d: string, name: string, y: string) => {
      const month = months.findIndex((m) => m === name.toLowerCase() || m.slice(0, 3) === name.toLowerCase());
      return month < 0 ? said : dated(said, civil(y, month + 1, d));
    })
    .replace(/\b(today|tomorrow)\b/giu, (word: string) => dated(word, word.toLowerCase() === 'today' ? today : addDays(today, 1)));
  if (dates.size === 1) fields.startDate = [...dates][0];
  const { repeat, start } = readRepeat(iso);
  if (repeat === 'unread') fields.repeatUnread = true;
  else if (repeat) fields.repeatOffer = repeatOffer(repeat);
  // A last date is not the day the event is on.
  if (start) fields.startDate = start;
  else if (start === '') delete fields.startDate;
  const clock = /\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b|\b(\d{1,2}):(\d{2})\b/giu;
  const times = [...text.matchAll(clock)];
  function time(m: RegExpMatchArray): string {
    let hour = Number(m[1] ?? m[4]);
    const minute = m[2] ?? m[5] ?? '00';
    if (Number(minute) > 59 || (m[3] ? hour < 1 || hour > 12 : hour > 23)) return '';
    if (m[3]) hour = (hour % 12) + (m[3].toLowerCase() === 'pm' ? 12 : 0);
    return String(hour).padStart(2, '0') + ':' + minute;
  }
  const [a, b] = times;
  if (a && !b && !/(?:\b(?:until|ends?|to)|\d\s*[-–—])\s*$/iu.test(text.slice(0, a.index))) fields.startTime = time(a);
  if (
    a &&
    b &&
    times.length === 2 &&
    /^\s*(?:[-–—]|to|until)\s*$/iu.test(text.slice(a.index! + a[0].length, b.index))
  ) {
    if (time(a) && time(b) > time(a))
      Object.assign(fields, { startTime: time(a), hasEnd: true, endTime: time(b), endDate: fields.startDate });
  }
  if (a) {
    // Preserve explicit IANA or UTC zones. An abbreviation or numeric offset without
    // an IANA zone needs the guardian's choice before the event can be saved.
    const named = text.match(
      /\b(?:Africa|America|Antarctica|Arctic|Asia|Atlantic|Australia|Europe|Indian|Pacific)\/[A-Za-z_]+(?:\/[A-Za-z_]+)?\b/u,
    );
    const lastTime = b ?? a;
    const suffix = text.slice(lastTime.index! + lastTime[0].length).split('\n', 1)[0]!;
    const explicit = named?.[0] ?? /^\s*(UTC|GMT)\b(?!\s*[+-]\d)/u.exec(suffix)?.[1];
    if (explicit) {
      try {
        fields.zone = new Intl.DateTimeFormat('en-GB', { timeZone: explicit }).resolvedOptions().timeZone;
      } catch {
        fields.zone = '';
      }
      fields.endZone = fields.zone;
    } else if (/^\s*(?:[A-Z]{2,5}\b|[+-]\d{2}:?\d{2}\b)/u.test(suffix)) {
      fields.zone = '';
      fields.endZone = '';
    }
  }
  if (!times.length && /\ball[- ]day\b/iu.test(text)) fields.allDay = true;
  const place = lines.find((line) => /^(?:where|venue|location|place)\s*:/iu.test(line));
  if (place) fields.location = place.replace(/^[^:]+:\s*/u, '');
  else {
    const at = text.match(/\b(?:at|venue is)\s+([\p{Lu}][^\n.;,]{1,200}?)(?=\s+(?:at|on|from)\s+|[.\n;,]|$)/u);
    if (at) fields.location = at[1]!.trim();
  }
  const title = lines.find((line) => /^(?:title|event|what)\s*:/iu.test(line));
  const first = lines[0];
  if (title) fields.summary = title.replace(/^[^:]+:\s*/u, '');
  else if (first && !/^(?:https?:|when:|where:|time:|venue:|location:|date:|\d)/iu.test(first)) fields.summary = first;
  const link = findLink(input);
  if (link) fields.description = link;
  return fields;
}
