import { getLocale } from '../../paraglide/runtime.js';

// Display helpers for Settings. Numbers and months go through Intl in the person's locale, so no unit or month name is a string in this code.

/** "April 2016" for a `YYYY-MM` birth month (spec 01 §3); the text itself when it is not one. */
export function monthLabel(month: string): string {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(month);
  return m ? new Date(`${month}-01T00:00:00Z`).toLocaleDateString(getLocale(), { month: 'long', year: 'numeric', timeZone: 'UTC' }) : month;
}

/** A byte count as kilobytes, megabytes or gigabytes, whichever reads best ("1.2 MB"); bytes themselves in words, with their plural ("0 bytes"). */
export function sizeLabel(bytes: number): string {
  const units = [
    { unit: 'byte', from: 0 },
    { unit: 'kilobyte', from: 1e3 },
    { unit: 'megabyte', from: 1e6 },
    { unit: 'gigabyte', from: 1e9 },
  ] as const;
  const pick = [...units].reverse().find((u) => bytes >= u.from) ?? units[0];
  const value = pick.from === 0 ? bytes : bytes / pick.from;
  return new Intl.NumberFormat(getLocale(), { style: 'unit', unit: pick.unit, unitDisplay: pick.from === 0 ? 'long' : 'short', maximumFractionDigits: pick.from === 0 ? 0 : 1 }).format(value);
}

/** "29 December 2026" for a time in seconds, in the person's own time zone. */
export const dayLabel = (seconds: number): string => new Date(seconds * 1000).toLocaleDateString(getLocale(), { dateStyle: 'long' });

/** A moment, with its day: `29 December 2026 at 12:00`. */
export const momentLabel = (seconds: number): string => new Date(seconds * 1000).toLocaleString(getLocale(), { dateStyle: 'long', timeStyle: 'short' });

/** A whole number, grouped for the locale. */
export const countLabel = (n: number): string => new Intl.NumberFormat(getLocale()).format(n);
