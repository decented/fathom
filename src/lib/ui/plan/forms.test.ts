import { describe, expect, it } from 'vitest';
import { deadlineFrom, fieldsOf } from './forms';

// Spec 08 §1: the form has no field for a deadline's zone, so an edit round-trips a stored `tz` unchanged.
describe('deadline fields', () => {
  it('keeps a stored tz through an edit', () => {
    const stored = { kind: 'hard', date: '2026-11-01', time: '10:30', tz: 'Europe/London' } as const;
    expect(deadlineFrom(fieldsOf(stored))).toEqual(stored);
    expect(deadlineFrom({ ...fieldsOf(stored), date: '2026-11-02' })).toEqual({ ...stored, date: '2026-11-02' });
  });
  it('adds no tz when there was none, and none is none', () => {
    expect(deadlineFrom(fieldsOf({ kind: 'soft', date: '2026-11-01' }))).toEqual({ kind: 'soft', date: '2026-11-01' });
    expect(deadlineFrom(fieldsOf({ kind: 'none' }))).toEqual({ kind: 'none' });
  });
});
