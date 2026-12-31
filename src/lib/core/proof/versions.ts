import { HEX64 } from '../bytes';
import { allowedSigners } from '../family/record';
import type { FactType } from '../facts/types';
import { itemKey } from '../model/context';
import { leftOutIds } from '../model/left-out';
import type { LedgerFact } from '../model/ledger';
import { lastShown } from '../model/present';
import type { Snapshot } from '../pipeline/rebuild';
import type { ProofItemType } from './format';
import { byL } from './util';

// Which versions of an item an evidence bundle holds (spec 10 §4), apart from the building of it: the screen says what the file will give before it is made. Loaded on first use, with that screen.

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

/** The references in an entry's `media`, posters included (spec 07 §5): the blob hash and its file key. */
function refsIn(media: unknown): { sha256: string; key: string }[] {
  if (!Array.isArray(media)) return [];
  const out: { sha256: string; key: string }[] = [];
  const add = (m: unknown, depth: number): void => {
    if (!isObj(m) || depth > 1) return;
    if (typeof m.sha256 === 'string' && HEX64.test(m.sha256) && typeof m.key === 'string' && HEX64.test(m.key)) out.push({ sha256: m.sha256, key: m.key });
    add(m.poster, depth + 1);
  };
  for (const m of media) add(m, 0);
  return out;
}
/** Media references of an entry fact. */
export const mediaKeys = (f: LedgerFact): { sha256: string; key: string }[] => (f.content.type === 'entry' ? refsIn(f.content.set?.['media']) : []);

/**
 * Which devices' facts can go in a bundle for `person` (spec 03 §1): a device whose chain in its person's vault has a valid batch signed by someone a verifier will accept
 * for this person: the person, or for a child a guardian with a guardian link from the child in the head record. A verifier can tie nothing else to the person, so the
 * facts of any other device are left out of the bundle (and counted) rather than shown there as not linked.
 */
export function linkedDevices(snapshot: Snapshot, person: string): (device: string) => boolean {
  const record = snapshot.records.at(-1);
  const allowed = record ? allowedSigners(record, person) : new Set([person]);
  const memo = new Map<string, boolean>();
  return (device) => {
    let linked = memo.get(device);
    if (linked === undefined) {
      const owner = snapshot.ledger.devices.get(device)?.person ?? person;
      linked = allowed.has(owner) && snapshot.ledger.chainFor(device, owner).length > 0;
      memo.set(device, linked);
    }
    return linked;
  };
}

/**
 * The versions of an item that go in a bundle (spec 10 §4): those of its present tier (06 §3), but none that holds something the item left out: what another device wrote for its earlier readers, or in a move that
 * lost to another. One that a move dropped stays out as well. A deleted item has the versions it showed last, and its deletion.
 */
export function versionsOf(snapshot: Snapshot, person: string, item: string, type: FactType): LedgerFact[] {
  const state = snapshot.model.items.get(itemKey(person, item, type))?.result.state;
  const facts = (state?.factIds ?? []).flatMap((id) => snapshot.ledger.facts.get(id) ?? []);
  if (state?.tombstoned) return lastShown(facts);
  // As the item's owner's own devices tell it, whoever makes the file: another adult may hold words that the owner has taken back.
  const left = leftOutIds(snapshot, person, item, type, person);
  return facts.filter((f) => !left.has(f.id));
}

/** `versions`: the bundle holds one that isn't what the item says now. `media`: one of those it holds names a photo or a recording that was taken out since. */
export interface ProofEarlier { readonly versions: boolean; readonly media: boolean }
const known = new WeakMap<Snapshot, Map<string, ProofEarlier>>();
/** What a bundle gives of a chosen item besides what the item says now: every version travels, so what was taken out of it does too. A tick is no version. Kept per snapshot. */
export function proofEarlier(snapshot: Snapshot, person: string, item: string, type: ProofItemType): ProofEarlier {
  const all = known.get(snapshot) ?? new Map<string, ProofEarlier>(), key = itemKey(person, item, type);
  known.set(snapshot, all);
  let found = all.get(key);
  if (!found) {
    const written = versionsOf(snapshot, person, item, type).filter((f) => f.content.op === 'create' || f.content.op === 'edit').sort(byL), linked = linkedDevices(snapshot, person);
    const goes = written.filter((f) => linked(f.author)), now = new Set(refsIn(snapshot.model.items.get(key)?.result.state?.fields['media']).map((m) => m.sha256));
    all.set(key, (found = { versions: goes.some((f) => f !== written.at(-1)), media: goes.some((f) => mediaKeys(f).some((m) => !now.has(m.sha256))) }));
  }
  return found;
}
