import type { FactType } from './types';
import { foldItem, type Authorise, type EffectiveOp, type FoldInput, type FoldResult } from './fold';
import { captureBoundedJson } from './json-capture';

export interface FoldTransition {
  readonly id: string; readonly author: string; readonly l: string;
  readonly type: FactType; readonly item: string; readonly op: EffectiveOp;
  readonly set: Readonly<Record<string, unknown>> | null;
}
export class FoldHistoryError extends Error {
  constructor(readonly reason: 'invalid-local-state' | 'scope-too-large') { super(reason); }
}
function freeze(value: unknown): void {
  if (value === null || typeof value !== 'object') return;
  for (const child of Object.values(value)) freeze(child);
  Object.freeze(value);
}

/** Private bounded history view of the canonical fold. Only detached applied deltas reach its
 * observer; no input/state objects used by the continuing fold escape. Ordinary folding has no hook. */
export function traceFoldItem(facts: readonly FoldInput[], authorise: Authorise, accepted: (transition: FoldTransition) => void, check: () => void): FoldResult {
  check();
  const result = foldItem(facts, authorise, (fact, op) => {
    check();
    const { id, author, content } = fact, { l, type, item, set: fields } = content; check();
    const set = captureBoundedJson(fields ?? null, check, reason => { throw new FoldHistoryError(reason); }) as Record<string, unknown> | null;
    freeze(set); check();
    accepted(Object.freeze({ id, author, l, type, item, op, set })); check();
  });
  check(); return result;
}
