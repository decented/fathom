import { t } from '../t';

// The two notices about portfolio items this device cannot show (spec 10 §3). They say only what is true: the item cannot be shown here. It may have been
// deleted, be a to-do that is not ticked, not have reached this device yet, or be unreadable here, so the words never claim which.

/** Under the builder: items already in the portfolio that this device can't offer. They stay unless the person takes them out. */
export function unavailableNotice(count: number): string {
  return count === 1 ? t('portfolio.unavailable.one') : t('portfolio.unavailable.many', { count: String(count) });
}

/** At the foot of the readable document: chosen items it had to leave out. */
export function leftOutNotice(count: number): string {
  return count === 1 ? t('portfolio.leftOut.one') : t('portfolio.leftOut.many', { count: String(count) });
}
