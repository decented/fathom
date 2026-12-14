// spec 05 §9 coverage list, spec 16 §2 "Export coverage". Literal arrays on purpose, not spreads of FACT_TYPES and
// STORED_KINDS: adding a fact type (06 §4) or a stored kind (06 §1) fails coverage.test.ts until it is listed here too.
export const COVERAGE = {
  kinds: [4460, 1059],
  factTypes: [
    'entry',
    'entry.concern',
    'project',
    'todo',
    'habit',
    'habit.check',
    'cal.event',
    'cal.override',
    'cal.calendar',
    'cal.share',
    'settings',
    'child.policy',
    'adult.nudge',
    'connection',
    'device',
    'device.session',
    'batch',
    'timestamp',
    'purge',
    'family',
    'vault.config',
    'portfolio',
  ],
} as const;
