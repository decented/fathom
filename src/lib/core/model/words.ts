import type { ItemState } from '../facts/fold';
import type { LedgerFact } from './ledger';
import { WRITTEN_ON } from './present';

// What a fact says of its item, value by value, so that two of them can be compared (spec 06 §3 "Left out").

/** Keys that say where an item stands, not what somebody wrote. */
const NOT_WORDS: ReadonlySet<string> = new Set([WRITTEN_ON, 'owner', 'mode', 'shared', 'audience', 'source', 'started_at', 'status_at', 'event_id', 'recurrence_id']);
/** A tick's or an untick's value stands under this name, which no field has. */
export const DONE = '';
/** Empty and absent are one thing to the person who reads it. */
export const plain = (x: unknown): string => (x === undefined || x === null || x === '' || (Array.isArray(x) && x.length === 0) ? '' : JSON.stringify(x));

export type Said = readonly [field: string, value: unknown];
export const wordsIn = (set: Readonly<Record<string, unknown>>): Said[] => Object.entries(set).filter(([k]) => !NOT_WORDS.has(k));
/** Each value a fact gives a field; a tick gives `DONE`. */
export const saidBy = (f: LedgerFact): Said[] => (f.content.op === 'tick' || f.content.op === 'untick' ? [[DONE, f.content.op === 'tick']] : wordsIn(f.content.set ?? {}));

/** Values already met, field by field. */
export class Values {
  private readonly all = new Set<string>();
  has([field, value]: Said): boolean { return this.all.has(`${field}|${plain(value)}`); }
  add(said: Iterable<Said>): this { for (const [field, value] of said) this.all.add(`${field}|${plain(value)}`); return this; }
}
/** What an item shows and what the versions before that said, back to its latest `create`: nobody has lost any of it. `shown` are the facts it shows. */
export function shownValues(state: ItemState, shown: readonly LedgerFact[]): Pick<Values, 'has'> {
  const values = new Values().add(shown.flatMap(saidBy)).add([[DONE, state.done]]);
  // A field the item doesn't have is as good as cleared.
  return { has: (said) => values.has(said) || (plain(said[1]) === '' && plain(state.fields[said[0]]) === '') };
}
