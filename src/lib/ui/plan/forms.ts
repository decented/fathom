import type { Deadline } from '../../views';

// The deadline fields of the Plan forms (spec 08 §1): a kind, a date and an optional time, and how they become a stored deadline.

export type DeadlineKind = 'none' | 'hard' | 'soft';

export interface DeadlineFields {
  kind: DeadlineKind;
  date: string;
  time: string;
  /** The zone a stored deadline was set in (spec 08 §1); the form has no field for it, so an edit keeps it as it was. */
  tz?: string;
}

/** The stored deadline for the fields: no kind or no date is `none` (the form asks for a date when a kind is chosen). */
export function deadlineFrom(f: DeadlineFields): Deadline {
  if (f.kind === 'none' || f.date === '') return { kind: 'none' };
  return { kind: f.kind, date: f.date, ...(f.time !== '' ? { time: f.time } : {}), ...(f.tz !== undefined ? { tz: f.tz } : {}) };
}

export function fieldsOf(d: Deadline): DeadlineFields {
  return d.kind === 'none' ? { kind: 'none', date: '', time: '' } : { kind: d.kind, date: d.date, time: d.time ?? '', ...(d.tz !== undefined ? { tz: d.tz } : {}) };
}

/** A kind is chosen but its date is missing: the form says so instead of quietly dropping the deadline. */
export const dateMissing = (f: DeadlineFields): boolean => f.kind !== 'none' && f.date === '';
