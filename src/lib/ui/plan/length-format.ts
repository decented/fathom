import { t } from '../t';

// How a length is said and chosen (spec 08 §7, §8).

/** "15 min", "1 h" or "1 h 30 min". */
export function lengthText(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) return t('day.minutes', { count: rest });
  return rest === 0 ? t('day.hours', { count: hours }) : t('day.hoursMinutes', { hours, minutes: rest });
}

const LENGTHS = [5, 10, 15, 20, 30, 45, 60, 90, 120, 180, 240];
/** The lengths offered, with the one in use among them whatever it is. */
export const lengthChoices = (current: number): number[] => [...new Set([...LENGTHS, current])].sort((a, b) => a - b);
