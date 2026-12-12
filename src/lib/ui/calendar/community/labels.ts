import { getLocale } from '../../../paraglide/runtime.js';

/** A time the way the app shows one to a person: the date and the clock, in their own zone and language. */
export const timeLabel = (seconds: number): string =>
  new Date(seconds * 1000).toLocaleString(getLocale(), { dateStyle: 'medium', timeStyle: 'short' });

/** An organiser's key in a short form a person can compare: the first and last eight characters. */
export const shortKey = (hex: string): string => `${hex.slice(0, 8)}…${hex.slice(-8)}`;
