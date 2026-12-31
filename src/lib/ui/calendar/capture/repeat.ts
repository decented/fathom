import { isCalendarDate, weekday, type Weekday } from '../../../core/calendar';
import { WEEKDAYS, type CalendarForm } from '../form';

// The repeat a notice states (spec 09 §12), for the review to ask about, never to set: only one that is plainly this event's, and that the form can hold exactly, its end included.
// Whatever else says "repeats", or could be an end, gives 'unread', which the form says beside the field. So a new way of putting things costs a needless note, not a wrong offer.
// The text is not the guardian's own: every pattern is bounded, and a text with more repeats or lengths in it than a notice has is left unread.

export type Repeat = Pick<CalendarForm, 'frequency'> & Partial<Pick<CalendarForm, 'interval' | 'days' | 'repeatEnd' | 'untilDate' | 'count'>>;
export interface RepeatRead {
  repeat: Repeat | 'unread' | null;
  /** The first date, when the text also gives a last one; '' when it gives only a last one. */
  start?: string;
}

const NUMBERS = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];
const N = `(?:\\d{1,3}|${NUMBERS.join('|')})`;
const RANGE = `${N}(?: ?(?:-|–|to|or) ?${N})?`;
const DAY = '(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?';
const DAYS = `${DAY}s?(?:(?: ?, ?(?:and )?| and | ?& ?)${DAY}s?\\b){0,6}`;
const MONTH = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const DATE = '\\d{4}-\\d{2}-\\d{2}';
const all = (pattern: string) => new RegExp(pattern, 'giu');
const any = (pattern: string) => new RegExp(pattern, 'iu');

/** The repeats the form has a place for. */
const PHRASE = all(`\\b(?:(?:(?:every|each)(?: (other|${N}))?|(alternate)) (${DAYS}|(?:weekday|weekend|day|night|morning|evening|week|fortnight|month|year)s?)|(${DAY}s?(?:(?: ?, ?(?:and )?| and | ?& ?)${DAY}s?){0,6}(?<=days))|(daily|nightly|weekly|fortnightly|monthly|yearly|annually))\\b`);
/** Those it has none for: "every first and third Saturday", "last Friday of the month", "twice a week", "bi-weekly", "Monday to Friday", "five Tuesdays", "Tuesday evenings"; a weekly bulletin; and a date that is a booking's or that has moved. */
const ODD = any(`\\b(?:(?:every|each) (?!other\\b|${N}\\b|${DAY}s?\\b|(?:week|weekday|weekend|month|year|day)s?\\b)[a-z0-9]{1,12}(?: and [a-z0-9]{1,12})? (?:${DAY}|weekday|weekend|day|morning|evening|night|week|month|term|year)s?|of (?:the|each|every) month|(?:once|twice|times) (?:an?|per|each|every) (?:day|week|fortnight|month|term|year)|mon(?:day)? ?(?:to|-|–|through) ?(?:fri|sat|sun)(?:day)?|${N} ${DAY}s(?<=days)|${DAY} (?:morning|afternoon|evening|night)s|(?:bi|semi|once|twice|times)[ -]?(?:daily|weekly|monthly|yearly|annually)|(?:daily|weekly|fortnightly|monthly) (?:bulletin|news\\w*)|(?:bookings?|prices?|moved|changed)\\b[^.!?\\n]{0,60}${DATE})\\b`);
/** And without a word like "every": "a six-week course", "open Monday, Wednesday and Friday". */
const IMPLIED = any(`\\b(?:${N}[ -](?:weeks?|months?|terms?) (?:course|block|programme|series)|(?:${DAY}(?:, and |, ?| and | ?& ?)){2}${DAY}(?<=day))\\b`);
/** Ages and closing times, which look like lengths and last dates. */
const AGES = all(`\\b(?:(?:aged?|ages|years?) (?:from |up to )?|birth to )${N}\\b(?: ?(?:weeks?|months?|years?)\\b)?(?: ?(?:-|–|to|and|or) ?${N}\\b(?: ?(?:weeks?|months?|years?)\\b)?)?(?: old)?|\\b(?:babies|toddlers|children) (?:from |up to )?(?:${N}(?: ?weeks?)? ?(?:-|–|to) ?)?${N} ?(?:months?|years?)\\b(?: old)?|\\b${RANGE}[ -](?:weeks?|months?|years?)(?:[ -]olds?\\b| (?:and|or) (?:over|under|up|above|older|younger)\\b| ?\\+)|\\b${N} ?(?:-|–|to) ?${N} years?\\b`);
const CLOSING = all(`\\b(?:until|till|til) ?(?:§(?!(?: on)? ${DATE})|(?:late|dusk|sunset|further notice|closing(?: time)?)\\b)|\\ball year(?: round)?\\b`);
const CLOCK = all(`\\b(?:\\d{1,2}(?:[:.]\\d{2})? ?(?:-|–|to|until|till) ?)?\\d{1,2}(?:[:.]\\d{2})? ?(?:am\\b|pm\\b|[ap]\\.m\\.)|\\b\\d{1,2}:\\d{2}\\b|\\b(?:noon|midday|midnight)\\b|\\b\\d{1,2} (?:until|till|to) \\d{1,2}\\b(?![ -]?(?:days?|nights?|weeks?|months?|years?|sessions?|terms?|${MONTH})\\b)`);
const LENGTH = all(`(\\bfor )?(?:the next )?(\\b(?:${RANGE}|few|several|couple of|[a-z]{3,5}teen|(?:twen|thir)ty(?:-[a-z]{3,5})?))[ -]?(day|night|week|wk|fortnight|month|term|year|session|lesson|class|time)(?:e?s)?\\b( (?:an?|per|each|or)\\b)?`);
/** Dates left out, whatever end the series has. */
const SKIPS = any(`\\b(?:except\\w*|excl\\w*|apart from|save for|unless|but not|skip\\w*|by ${DATE}|cancel\\w*|paus\\w*|clos(?:ed|es|ure)|breaks?\\b|half[ -]term|holidays|hols\\b|(?:no|not|\\w+n['’]t) (?:be |a |any )?(?:(?:in|on|during|over|at)\\b|run\\w*|meet\\w*|sessions?|class(?:es)?|club|lessons?|training|practice|school|\\d|${DAY}\\b|${MONTH}\\b))`);
/** Beside the end that was read, if any, each of these might be one: an end, a course, a part of the year, a number that isn't a price, a place or a length of time in the day. */
const ENDS = any(`\\b(?:until|till?|end(?:s|ed|ing)?|finish\\w*|stop\\w*|resum\\w*|last|final|course|block|programme|series|trial|pilot|tempor\\w*|limited|while|up to|few|several|couple|weeks?|wks?|months?|fortnights?|year|term(?:s|ly)?|seasons?|spring|summer|autumn|winter|easter|christmas|lent|advent|ramadan|diwali|${MONTH})\\b`);
const LOOSE = /(?<!\d[ -]?|\b(?:Court|Room|Flat) )\bx?\d{1,3}(?:st|nd|rd|th|x)?\b(?![ -]?(?:\d|\p{Lu}\p{Ll}|min(?:ute)?s?\b|h(?:ou)?rs?\b))/u;
const PRICE = /[£$€] ?\d+(?:\.\d\d)?(?: (?:an?|per|each) \p{L}+)?/gu;
/** A first date without its year, which is no end. */
const FIRST = all(`\\b(?:from|starts?|starting|begins?|beginning)(?: on)? (?:\\d{1,2}(?:st|nd|rd|th)? (?:of )?)?${MONTH}\\b`);
/** What comes right before a last date. */
const LAST = `(?:\\b(?:until|till|til|to|through|ends?|ending|finish(?:es|ing)?|(?:last|final) (?:session|class|lesson|meeting|day|date)(?: is)?)(?: ?§)?(?: on)?:?|${DATE} ?[-–])`;
/** A sentence that asks for something, or tells what to bring, before it says how often. */
const ASKS = /\b(?:please|remember|remind|bring|send)\b/iu;
/** Words that say when and nothing about what: a line of only these belongs to whatever the notice is about. */
const WHEN = all(`${DATE}|\\b(?:${DAY}s?|${N}|\\d{1,2}(?:st|nd|rd|th)|${MONTH}|weekly|every|each|from|to|until|at|on|and|for|the|a|an|our|is|it|starts?|starting|begins?|beginning|runs?|lasts?|ends?|finish(?:es)?|first|when|times?|dates?|days?|weeks?|mornings?|afternoons?|evenings?|sessions?|class(?:es)?|lessons?|course|club)\\b`);
const bare = (text: string) => !/[\p{L}£$€]/u.test(text.replace(WHEN, ' '));
const hasWhen = any(`§|${DATE}|\\b\\d{1,2}(?:st|nd|rd|th)? ${MONTH}\\b`);

const number = (word: string) => /^\d+$/u.test(word) ? Number(word) : NUMBERS.indexOf(word.toLowerCase()) + 1;
const codes = (text: string): Weekday[] => { const said = [...text.matchAll(all(`\\b${DAY}s?\\b`))].map((m) => m[0].slice(0, 2).toUpperCase()); return WEEKDAYS.filter((d) => said.includes(d)); };
const UNITS = { da: 'DAILY', ni: 'DAILY', mo: 'MONTHLY', ev: 'DAILY', we: 'WEEKLY', ye: 'YEARLY', an: 'YEARLY' } as const;

/** What one phrase says, given the weekdays named anywhere in the text; null when they don't fit together. */
function parse(m: RegExpMatchArray, named: Weekday[]): { frequency: 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY'; interval: number; days: Weekday[] } | null {
  const word = (m[3] ?? m[4] ?? m[5])!.toLowerCase(), every = m[2] || m[1]?.toLowerCase() === 'other' ? 2 : m[1] ? number(m[1]) : 1;
  const own = /^weekday/u.test(word) ? WEEKDAYS.slice(0, 5) : /^weekend/u.test(word) ? WEEKDAYS.slice(5) : codes(word);
  if (own.length) return named.some((d) => !own.includes(d)) || (every !== 1 && (own.length > 1 || (m[1] && m[1].toLowerCase() !== 'other'))) ? null : { frequency: 'WEEKLY', interval: every, days: own };
  const frequency = word.startsWith('fortnight') ? 'WEEKLY' : word.startsWith('morning') ? 'DAILY' : UNITS[word.slice(0, 2) as keyof typeof UNITS];
  const interval = word.startsWith('fortnight') ? every * 2 : every;
  if (interval < 1 || (named.length && (frequency !== 'WEEKLY' || (interval > 1 && named.length > 1)))) return null;
  return { frequency, interval, days: named };
}

/** `dated` is the post with each full date written as the ISO one. */
export function readRepeat(dated: string): RepeatRead {
  const text = dated.replace(/[^\S\n]+/gu, ' ').replace(/ ?\n[ \n]*/gu, '\n').replace(/\b(every|each|other|until|till|for|from|to|and)\n/giu, '$1 ').replace(/\bSt\. /gu, 'St ')
    .replace(AGES, ' ').replace(CLOCK, '§').replace(CLOSING, ' ').replace(all(`(?<!\\b(?:every|each|other|alternate|and|&|,) )\\b${DAY},? (?=${DATE})`), '');
  const found = [...text.matchAll(PHRASE)];
  if (!found.length) return { repeat: ODD.test(text) || IMPLIED.test(text) ? 'unread' : null };

  const dates = [...text.matchAll(all(DATE))].filter((m) => isCalendarDate(m[0])).slice(0, 4).map((m) => {
    const before = text.slice(Math.max(0, m.index - 40), m.index);
    return { date: m[0], last: any(`${LAST} ?$`).test(before), first: /\b(?:from|starts?|starting|begins?|beginning|first (?:session|class|lesson|meeting)(?: is)?)(?: on)?:? ?$/iu.test(before) };
  });
  const [last, ...lasts] = dates.filter((d) => d.last), [start, ...starts] = dates.filter((d) => !d.last);
  const at = last && !starts.length ? { start: start?.date ?? '' } : {};
  const unread: RepeatRead = { repeat: 'unread', ...at };
  // A date that is not said to be the first or the last may be another event's.
  if (ODD.test(text) || found.length > 6 || lasts.length || starts.length || (last ? start && last.date <= start.date : start && !start.first)) return unread;

  // One repeat, however often it is said. "Tuesdays" beside "fortnightly" only names the day.
  const named = codes((text.match(/\b(?:mon|tues|wednes|thurs|fri|satur|sun)days?\b|\b[MTWFS](?:on|ue|ed|hu|ri|at|un)\b/giu) ?? []).filter((d) => d.length > 3 || /^[A-Z]/u.test(d)).join(' '));
  const byWeek = found.some((m) => /week(?:s|ly)?$|fortnight/iu.test(m[0]));
  const phrases = found.filter((m) => !(m[4] && byWeek)), read = phrases.map((m) => parse(m, named)), rule = read[0];
  if (!rule || read.some((r) => JSON.stringify(r) !== JSON.stringify(rule))) return unread;

  // It is this event's when its own sentence says when or is what the notice opens with, or it names a weekday, and no other sentence with words of its own has a date or a time.
  let from = 0;
  const parts = text.split(/(?<=[.!?;]) (?![a-z])|\n/u).map((said) => { const part = { said, from, bare: bare(said.replace(PHRASE, ' ')), when: hasWhen.test(said) }; from += said.length + 1; return part; });
  const home = (m: RegExpMatchArray) => parts.filter((p) => p.from <= m.index!).at(-1)!;
  const others = parts.filter((p) => p.when && !p.bare);
  const ours = phrases.find((m) => { const p = home(m); return ((p.bare && !p.when) || (p === parts[0] || p.when || rule.days.length > 0) && others.every((o) => o === p)) && !ASKS.test(p.said.slice(0, m.index! - p.from)); });
  if (!ours) return unread;
  const day = start && WEEKDAYS[weekday(start.date)]!, part = home(ours);
  if (day && rule.days.length && !rule.days.includes(day)) return unread;
  // "Weekly" alone may say what kind of thing it is: "weekly spelling test".
  if (!rule.days.length && !start && !last && phrases.every((m) => m[5])) return unread;

  // What is left must be an end the form can hold, or none.
  let count: number | undefined, lengths = 0, rest = '';
  for (const p of parts) {
    const said = p.said.replace(PHRASE, (m) => '¤'.repeat(m.length));
    for (const m of said.matchAll(LENGTH)) {
      const phrase = said.indexOf('¤'), n = number(m[2]!), unit = m[3]!.toLowerCase(), end = m.index + m[0].length;
      const between = p === part && phrase >= 0 ? (phrase < m.index ? said.slice(phrase, m.index) : said.slice(end, phrase)) : p.said.replace(m[0], ' ');
      const each = /session|lesson|class|time/u.test(unit) ? (m[1] ? 1 : 0) : rule.interval !== 1 || unit === 'night' ? 0 : UNITS[unit.slice(0, 2) as keyof typeof UNITS] === rule.frequency ? rule.days.length || 1 : unit === 'week' && rule.frequency === 'DAILY' ? 7 : 0;
      if (++lengths > 3 || n < 1 || !each || m[4] || /\bfirst\b/iu.test(between) || !bare(between) || !bare(said.slice(end).split(/[,.;)]/u)[0]!) || (count !== undefined && count !== n * each)) return unread;
      count = n * each;
    }
    rest += `${said.replace(LENGTH, ' ')}\n`;
  }
  if ((last && count !== undefined) || count === 1 || SKIPS.test(rest)) return unread;
  // The end that was used is no doubt, and nor are the words for a course that has one.
  if (last) rest = rest.replace(all(`${LAST} ?${last.date}`), ' ');
  if (count !== undefined) rest = rest.replace(/\b(?:course|block|programme|series)\b/giu, ' ');
  rest = rest.replace(PRICE, ' ').replace(FIRST, ' ').replace(all(DATE), ' ');
  if (ENDS.test(rest) || LOOSE.test(rest.replace(all(`\\b(?:${NUMBERS.slice(1).join('|')})\\b`), '99'))) return unread;
  return { ...at, repeat: { frequency: rule.frequency, ...(rule.interval > 1 ? { interval: String(rule.interval) } : {}), ...(rule.days.length ? { days: rule.days } : {}), ...(last ? { repeatEnd: 'until', untilDate: last.date } : count !== undefined ? { repeatEnd: 'count', count: String(count) } : {}) } };
}
