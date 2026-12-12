import { MAX_POST } from '../../../core/calendar/capture-limit';
import { addDays, isCalendarDate } from '../../../core/calendar';
import { WEEKDAYS, type CalendarForm } from '../form';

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
  try {
    const url = new URL(match[0].replace(/[.,;!?)]+$/u, ''));
    if (!url.username && !url.password) return url.href;
  } catch {
    /* An incomplete address stays in the post. */
  }
  return;
}

/** en-GB is the app's supported locale. Dates without a year and ambiguous numeric ranges need review. */
export function readPost(input: string, today: string): CaptureFields {
  if (input.length > MAX_POST) throw new RangeError('Post too large');
  const lines = input
    .trim()
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  const fields: CaptureFields = {};
  const text = input.replace(/https?:\/\/[^\s]+/giu, ' ');
  const dates = new Set<string>();
  for (const m of text.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/gu)) dates.add(civil(m[1]!, Number(m[2]), m[3]!));
  for (const m of text.matchAll(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/gu)) dates.add(civil(m[3]!, Number(m[2]), m[1]!));
  for (const m of text.matchAll(/\b(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]{3,9})\s+(\d{4})\b/giu)) {
    const month = months.findIndex((name) => name === m[2]!.toLowerCase() || name.slice(0, 3) === m[2]!.toLowerCase());
    if (month >= 0) dates.add(civil(m[3]!, month + 1, m[1]!));
  }
  for (const m of text.matchAll(/\b(today|tomorrow)\b/giu))
    dates.add(m[1]!.toLowerCase() === 'today' ? today : addDays(today, 1));
  if (dates.size === 1) fields.startDate = [...dates][0];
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
  const weekdayNames = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
  const repeat = /\bevery (day|week|month|year|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/iu.exec(
    text,
  );
  if (
    repeat &&
    !/\b(?:except|alternate|until|through|times|for\s+(?:[\w-]+\s+)?(?:weeks?|months?|years?|sessions?))\b/iu.test(text)
  ) {
    const word = repeat[1]!.toLowerCase(),
      day = weekdayNames.indexOf(word);
    if (day >= 0) {
      fields.frequency = 'WEEKLY';
      const following = text.slice(repeat.index + repeat[0].length);
      const extraDays =
        /^(?:(?:\s*,\s*(?:and\s+)?|\s+(?:and|&)\s+)(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b)+/iu.exec(
          following,
        )?.[0] ?? '';
      const names = [
        word,
        ...(extraDays.toLowerCase().match(/monday|tuesday|wednesday|thursday|friday|saturday|sunday/gu) ?? []),
      ];
      fields.days = WEEKDAYS.filter((_, i) => names.includes(weekdayNames[i]!));
    } else
      fields.frequency = ({ day: 'DAILY', week: 'WEEKLY', month: 'MONTHLY', year: 'YEARLY' } as const)[
        word as 'day' | 'week' | 'month' | 'year'
      ];
  }
  const title = lines.find((line) => /^(?:title|event|what)\s*:/iu.test(line));
  const first = lines[0];
  if (title) fields.summary = title.replace(/^[^:]+:\s*/u, '');
  else if (first && !/^(?:https?:|when:|where:|time:|venue:|location:|date:|\d)/iu.test(first)) fields.summary = first;
  const link = findLink(input);
  if (link) fields.description = link;
  return fields;
}
