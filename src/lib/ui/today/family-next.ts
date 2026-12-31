/** The thing to name for a child's day, from what has not ended, in order: the first with a start time, else the first; `more` counts the others. */
export function familyNext<T extends { start: object }>(stillToCome: readonly T[]): { row: T; more: number } | null {
  const row = stillToCome.find((r) => 'time' in r.start) ?? stillToCome[0];
  return row ? { row, more: stillToCome.length - 1 } : null;
}
