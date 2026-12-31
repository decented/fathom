import { deviceItemId, itemKey, type LedgerFact, type Snapshot } from '../core';
import type { ConfirmRemovalsResult } from '../core/pipeline/readable-removal';
import { cutPosition } from '../core/facts/fields';
import { cutBySelf, type StandingRemoval, wouldReturn } from '../core/pipeline/standing-cut';
import type { StaysRemovedList } from './confirm';
import type { PendingOutcome } from './runtime';

// What goes with the identity's own removal of a device (spec 02 §4), for the flows that remove one: what it would cancel, and what is still missing.

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

/** The accepted facts of a device's `device` item that set a removal of it (02 §4), whoever wrote them. */
export function removalFacts(snap: Snapshot, person: string, device: string): LedgerFact[] {
  const ids = snap.model.items.get(itemKey(person, deviceItemId(device), 'device'))?.result.state?.factIds ?? [];
  return ids.flatMap((id) => {
    const f = snap.ledger.facts.get(id);
    return f && isObject(f.content.set) && f.content.set['removal'] !== undefined ? [f] : [];
  });
}

/** Whether this person's identity may sign for a device of `owner` (spec 02 §4 rule 7: a child's needs a guardian link). */
export const speaksFor = (snap: Snapshot, owner: string, person: string): boolean => owner === person || snap.records.at(-1)?.children.find((c) => c.pubkey === owner)?.links.some((l) => l.guardian === person) === true;

/**
 * The devices, this person's and the children's, that are removed only because `by` removed them, or a device removed in the same way (spec 02 §4 rule 2: the identity's removal of `by` cancels every
 * removal `by` made). They would come back with its removal, so the person is told of them by name and they are removed by the identity, or this device, in the same step.
 */
export const removedOnlyBy = (snap: Snapshot, by: string, me: string, person: string): StandingRemoval[] => wouldReturn(snap, [by], person, me);

/** The same devices as the question before the removal names them. */
export function staysRemoved(snap: Snapshot | null, by: string, me: string, person: string): { stay?: StaysRemovedList } {
  const stay = (snap ? removedOnlyBy(snap, by, me, person) : []).map((d) => {
    const title = snap!.model.items.get(itemKey(d.person, deviceItemId(d.device), 'device'))?.result.state?.fields['label'], child = d.person === person ? undefined : snap!.records.at(-1)?.children.find((c) => c.pubkey === d.person)?.name;
    return { name: typeof title === 'string' ? title : '', device: d.device, ...(child === undefined ? {} : { child }) };
  });
  return stay.length > 0 ? { stay } : {};
}

/** This device's own removals of `d` that cut it where it is to stay cut, or before. */
export const ownRemovals = (snap: Snapshot, d: StandingRemoval, me: string): LedgerFact[] => removalFacts(snap, d.person, d.device).filter((f) => {
  const cut = f.author === me ? cutBySelf(f.content) : undefined;
  return typeof cut === 'string' && cutPosition(cut) <= cutPosition(d.cut);
});
/**
 * Those of `stay` whose removal doesn't hold by itself yet (spec 02 §4 "What the removed device had removed"): the identity hasn't signed it or, where it can't sign for that person, no batch covers this
 * device's own. One of a person who is gone from the family, or that nothing binds, has nothing left to hold.
 */
export const notHeldYet = (snap: Snapshot, stay: readonly StandingRemoval[], me: string, person: string): StandingRemoval[] => stay.filter((d) =>
  speaksFor(snap, d.person, person) ? !snap.ledger.identityCuts(d.device, d.person).some((cut) => cutPosition(cut) <= cutPosition(d.cut))
    : snap.ledger.devices.has(d.device) && snap.records.at(-1)?.vaults.some((v) => v.pubkey === d.person) === true && !ownRemovals(snap, d, me).some((f) => f.batchN !== null));

/** Whether another device had removed this one and that doesn't count any more, since the identity has removed that other one (spec 02 §4 rule 2), so that it is sent everything again. From the ledger alone. */
export const countsAgain = (snap: Snapshot, device: string): boolean => {
  const bound = snap.ledger.devices.get(device);
  return bound !== undefined && bound.cuts.length === 0 && !snap.ledger.conflicts.has(device)
    && removalFacts(snap, bound.person, device).some((f) => f.author !== device && f.batchN !== null && snap.ledger.devices.get(f.author)?.cuts.some((c) => c.by === 'identity') === true);
};

/** What a removal still lacks when the identity's own one isn't stored (spec 02 §4), as the flows say it. */
export const unsignedRemoval = (r: ConfirmRemovalsResult): PendingOutcome | null => r.ok ? null : r.reason === 'waiting-for-signer' || r.mixed ? { status: 'waiting', cause: 'signer' }
  : r.reason === 'not-writer' ? { status: 'waiting', cause: 'working' } : { status: 'refused', detail: 'removal-not-signed' };
