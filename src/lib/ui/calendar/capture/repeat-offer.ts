import { getLocale } from '../../../paraglide/runtime.js';
import { weekdayLabel } from '../../log/format';
import { personNames } from '../../person-names';
import { t } from '../../t';
import { repeatWords } from '../day-words';
import { WEEKDAYS } from '../form';
import type { CaptureFields, PostFields } from './post';
import type { Repeat } from './repeat';

/** A repeat seen in a post, a poster or a page: offered in words, and set only when the person presses "Repeat it" (spec 09 §12). It is the whole rule, so that what is set is what was said. */
export type RepeatOffer = Repeat & Required<Pick<Repeat, 'interval' | 'days' | 'repeatEnd'>>;
/** What the person has answered in the review's question about a repeat. */
export type RepeatAnswer = 'repeat' | 'once' | null;
export const repeatOffer = (repeat: Repeat): RepeatOffer => ({ interval: '1', days: [], repeatEnd: 'never', ...repeat });

/** "every Thursday, with no end date", "every 2 weeks on Tuesday until 12 January 2027": the end is always said, and so is its year. */
export function repeatOfferWords(offer: RepeatOffer): string {
  const days = personNames(offer.days.map((day) => ({ name: weekdayLabel(WEEKDAYS.indexOf(day), 'long') })));
  const often = repeatWords({ freq: offer.frequency as Exclude<Repeat['frequency'], 'none'>, interval: Number(offer.interval) }).toLocaleLowerCase();
  const every = !days ? often : offer.interval === '1' ? t('calendar.everyDayName', { day: days }) : t('capture.repeatOn', { every: often, days });
  return offer.repeatEnd === 'until' ? t('capture.repeatUntil', { every, date: new Date(`${offer.untilDate}T00:00:00Z`).toLocaleDateString(getLocale(), { dateStyle: 'long', timeZone: 'UTC' }) }) : offer.repeatEnd === 'count' ? t('capture.repeatTimes', { every, count: offer.count ?? '' }) : t('capture.repeatNoEnd', { every });
}

/**
 * What a model read from a post or a poster, with its repeat taken out of the fields and made an offer.
 * `unread`: the text it read leaves a repeat in doubt, which a model's reading does not settle.
 */
export function fieldsAndOffer({ frequency = 'none', interval, days, repeatEnd, untilDate, count, ...fields }: PostFields, unread = false): PostFields {
  if (unread) {
    const { repeatOffer: _offer, ...rest } = fields;
    return { ...rest, repeatUnread: true };
  }
  if (frequency === 'none' || (repeatEnd === 'count' && Number(count) < 2)) return fields;
  const said: CaptureFields = { interval, days, repeatEnd, untilDate, count };
  return { ...fields, repeatOffer: repeatOffer({ frequency, ...Object.fromEntries(Object.entries(said).filter(([, value]) => value !== undefined)) }) };
}
