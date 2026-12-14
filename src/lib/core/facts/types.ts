export type Op = 'create' | 'edit' | 'tombstone' | 'tick' | 'untick';

const CET = ['create', 'edit', 'tombstone'] as const;
const CE = ['create', 'edit'] as const;
const C = ['create'] as const;

/** Every fact type (spec 06 §4). */
export const FACT_TYPES = {
  entry: { ops: CET },
  'entry.concern': { ops: ['create', 'tombstone'] as const },
  project: { ops: CET },
  todo: { ops: ['create', 'edit', 'tombstone', 'tick', 'untick'] as const },
  habit: { ops: CET },
  'habit.check': { ops: ['create', 'tombstone'] as const },
  'plan.block': { ops: CET },
  'cal.event': { ops: CET },
  'cal.override': { ops: CET },
  'cal.calendar': { ops: CET },
  'cal.share': { ops: CET },
  settings: { ops: CE },
  'child.policy': { ops: CE },
  'adult.nudge': { ops: CE },
  connection: { ops: CET },
  device: { ops: CE },
  'device.session': { ops: CE },
  batch: { ops: C },
  timestamp: { ops: CE },
  purge: { ops: C },
  family: { ops: CE },
  'vault.config': { ops: CE },
  portfolio: { ops: CET },
} as const satisfies Record<string, { ops: readonly Op[] }>;

export type FactType = keyof typeof FACT_TYPES;

export function isFactType(x: string): x is FactType {
  return Object.prototype.hasOwnProperty.call(FACT_TYPES, x);
}

export function opsFor(t: FactType): readonly Op[] {
  return FACT_TYPES[t].ops;
}
