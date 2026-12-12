import { HEX64 } from '../../core';
/** Withdrawal needs a readable revocation lifecycle. A destination-only purge cannot remove an excluded reader's old copy. */
export function audienceEdit(current:readonly string[]|null,selected:readonly string[]):'keep'|'widen'|'refuse' {
  if (new Set(selected).size !== selected.length || selected.some((person) => !HEX64.test(person))) return 'refuse';
  // Missing owner config permits ordinary same-tier edits, never an inferred new audience.
  if (current === null) return selected.length === 0 ? 'keep' : 'refuse';
  if (!current.every((person) => selected.includes(person))) return 'refuse';
  return current.length === selected.length ? 'keep' : 'widen';
}
