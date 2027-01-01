import { compareFacts } from '../facts/order';
import type { Ledger, LedgerFact } from './ledger';

// In a file of its own: every start of the app loads what the session imports, and the ledger is large.

/** The root under which what is accepted of an epoch was first written, where its id can stand for several; else null (spec 04 §6). No device writes below the `l` of its own `device` fact, so a root that came
 * later isn't the first, whoever names it and whenever. */
export function firstRoot(ledger: Pick<Ledger, 'facts'>, tierId: string, epochId: string): string | null {
  let first: LedgerFact | null = null;
  for (const f of ledger.facts.values()) if (f.root !== undefined && f.tierId === tierId && f.epochId === epochId && (first === null || compareFacts(f, first) < 0)) first = f;
  return first?.root ?? null;
}
