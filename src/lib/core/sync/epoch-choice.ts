import { liveEpochBinding } from '../bindings/live-binding';
import { listedDevice } from '../bindings/signer-only';
import type { VaultEntry } from '../family/record';
import { currentRootFp, currentWriteEpoch, firstEpoch, type ParsedConfig } from '../keys/ring-metadata';
import { parseEpochId } from '../keys/vault';
import type { Ledger } from '../model/ledger';

// Which of a tier's epochs a sender delivers when it knows more than a receiver takes (spec 04 §5, §6). A device that held the root can name any number of them, and each opens what it wrote under it, so a
// sender that refused would let one removed device stop every key. It leaves some out instead, in this order, which is the same on every device with the same accepted facts.

/** What a delivery and a receiver's set hold. */
export const EPOCHS_SENT_MAX = 256;
/** Past this a sender's own state isn't gone through at all. */
export const EPOCHS_KNOWN_MAX = 4096;

/** The ones a sender never leaves out: the current epoch, then the first of each root, the current root's before the others'. */
export function neverLeftOut(entry: VaultEntry, config: ParsedConfig | null, tierId: string): string[] {
  const root = currentRootFp(entry, config);
  return [currentWriteEpoch(tierId, root, config, [], parseEpochId), ...[root, entry.rootFp, ...(config?.roots ?? [])].map(firstEpoch)];
}

const n = (epoch: string): number => parseEpochId(epoch)?.n ?? 0;
const newest = (a: string, b: string): number => n(b) - n(a) || (a < b ? 1 : a > b ? -1 : 0);

/**
 * `first`: the ones that are always sent, the most needed first (the current epoch, the one a receiver's proof needs, the first of each root). Then those a fact of a device that counts lies under, newest
 * first; then the others, one from each device that wrote under them in turn, newest first, and last those nobody here wrote under.
 */
export function chooseEpochs(ledger: Ledger, tierId: string, known: Iterable<string>, first: readonly string[]): { epochs: string[]; left: number } {
  const all = new Set([...first, ...known]);
  if (all.size <= EPOCHS_SENT_MAX) return { epochs: [...all], left: 0 };
  const counting = new Map<string, boolean>(), counts = (device: string): boolean => {
    let is = counting.get(device); const person = ledger.devices.get(device)?.person;
    if (is === undefined) counting.set(device, is = person !== undefined && listedDevice(ledger.record, person, device) && liveEpochBinding(ledger, device, person) !== null);
    return is;
  };
  const needed = new Set<string>(), others = new Map<string, Set<string>>();
  for (const fact of ledger.facts.values()) if (fact.tierId === tierId && all.has(fact.epochId)) {
    if (counts(fact.author)) needed.add(fact.epochId);
    else { let by = others.get(fact.author); if (!by) others.set(fact.author, by = new Set()); by.add(fact.epochId); }
  }
  const epochs = new Set<string>(), take = (epoch: string): void => { if (epochs.size < EPOCHS_SENT_MAX) epochs.add(epoch); };
  for (const epoch of first) take(epoch);
  for (const epoch of [...needed].sort(newest)) take(epoch);
  const lists = [...others].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, by]) => [...by].sort(newest));
  for (let more = true; more && epochs.size < EPOCHS_SENT_MAX;) {
    more = false;
    for (const list of lists) {
      while (list.length > 0 && epochs.has(list[0]!)) list.shift();
      const epoch = list.shift(); if (epoch !== undefined) { take(epoch); more = true; }
    }
  }
  for (const epoch of [...all].sort(newest)) take(epoch);
  return { epochs: [...epochs], left: all.size - epochs.size };
}
