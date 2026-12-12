import { describe, expect, it } from 'vitest';
import { FACT_TYPES } from '../facts/types';
import { STORED_KINDS } from '../pipeline/receive';
import { COVERAGE } from './coverage';

// spec 16 §2 "Export coverage": adding a fact type or a stored kind without listing it in the export fails the build.
describe('export coverage (spec 05 §9, 16 §2)', () => {
  it('lists every fact type, and only those', () => {
    expect(new Set(COVERAGE.factTypes)).toEqual(new Set(Object.keys(FACT_TYPES)));
    expect(COVERAGE.factTypes.length).toBe(Object.keys(FACT_TYPES).length);
  });
  it('explicitly includes calendar facts in frozen export coverage', () => {
    expect(COVERAGE.factTypes).toContain('cal.event');
    expect(COVERAGE.factTypes).toContain('cal.override');
  });
  it('lists every stored kind, and only those', () => {
    expect(new Set(COVERAGE.kinds)).toEqual(new Set(STORED_KINDS));
    expect(COVERAGE.kinds.length).toBe(STORED_KINDS.length);
  });
});
