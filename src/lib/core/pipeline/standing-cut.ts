import type { FactContent } from '../facts/content';
import { deviceItemId } from '../facts/fields';
import { itemKey } from '../model/context';
import { countedContent } from './batching';
import type { Snapshot } from './rebuild';

// What a device's removal rests on (spec 02 §4), for what would take one away again: the identity's removal of a device cancels every removal that device made (rule 2).

/** The cut a `device` fact sets in its author's own name; undefined for any other. */
export const cutBySelf = (content: FactContent | null): unknown => {
  const removal = content?.type === 'device' ? content.set?.['removal'] as { by?: unknown; cut?: unknown } | null | undefined : undefined;
  return removal?.by === 'device' ? removal.cut : undefined;
};

/** The other devices whose removals of `device` hold or held here, each with its cut: those in a batch, by a device bound here that the identity hasn't removed. */
function removers(snap: Snapshot, device: string, person: string): { author: string; cut: unknown }[] {
  const item = deviceItemId(device), counts = (author: string) => author !== device && snap.ledger.devices.get(author)?.cuts.every((c) => c.by !== 'identity') === true;
  const found = (snap.model.items.get(itemKey(person, item, 'device'))?.result.state?.factIds ?? []).flatMap((id) => {
    const fact = snap.ledger.facts.get(id), cut = fact && cutBySelf(fact.content);
    return fact && fact.batchN !== null && cut !== undefined && counts(fact.author) ? [{ author: fact.author, cut }] : [];
  });
  // Two devices that removed each other are both removed (rule 3), though each one's removal lies past the other's cut and so isn't in the model.
  const unknown = new Set<unknown>((snap.ledger.devices.get(device)?.cuts ?? []).flatMap((c) => c.by === 'device' && !found.some((r) => r.cut === c.cut) ? [c.cut] : []));
  if (unknown.size === 0) return found;
  const removed = new Set(snap.ledger.heldFacts(device).flatMap((f) => cutBySelf(f.content) === undefined ? [] : [f.content!.item]));
  return [...found, ...[...snap.ledger.devices.keys()].filter((a) => counts(a) && removed.has(deviceItemId(a))).flatMap((author) => snap.ledger.heldFacts(author).flatMap((f) => {
    const cut = f.content?.item === item ? cutBySelf(f.content) : undefined;
    return unknown.has(cut) ? [{ author, cut }] : [];
  }))];
}

/**
 * Where `device` is cut by a removal in effect that the identity or another device made, the earliest of them; null while there is none. One it only made of itself doesn't count: it is cancelled by the
 * identity's (rule 2), so what the person saved there afterwards isn't lost with it. Where it can't be told who set a cut, it counts.
 */
export function standingCut(snap: Snapshot, device: string): string | null {
  const bound = snap.ledger.devices.get(device);
  if (!bound || bound.cuts.length === 0) return null;
  // Its own removal can lie past the cut it sets, so it is looked for in all that is held of the device.
  const item = deviceItemId(device), own = new Set(snap.ledger.heldFacts(device).flatMap((f) => f.content?.item === item ? [cutBySelf(f.content)] : [])), others = new Set(removers(snap, device, bound.person).map((r) => r.cut));
  return bound.cuts.find((c) => c.by === 'identity' || !own.has(c.cut) || others.has(c.cut))?.cut ?? null;
}

/** The devices that count as `person`'s here and that nothing has removed, whether the record lists them or not (spec 02 §2), the one added last first. */
export const liveDevices = (snap: Snapshot, person: string): string[] => [...snap.ledger.devices].filter(([, b]) => b.person === person && b.by === null)
  .sort(([a, x], [b, y]) => (BigInt(y.bindingL) > BigInt(x.bindingL) ? 1 : BigInt(y.bindingL) < BigInt(x.bindingL) ? -1 : a < b ? -1 : 1)).map(([device]) => device);

/** Whether a `device` fact that `author` wrote to add `device` is held here, and one past `author`'s cut where `cut` says so. */
const added = (snap: Snapshot, author: string, device: string, cut = false): boolean =>
  snap.ledger.heldFacts(author).some((f) => f.content?.type === 'device' && f.content.op === 'create' && f.content.item === deviceItemId(device) && (!cut || f.beyondCut));
/** Whether this device had bound itself before (spec 02 §2): its own `device` fact is here, whether or not it counts now. */
export const boundItself = (snap: Snapshot, me: string): boolean => added(snap, me, me);
/** Whether `device` is bound to nobody for good: what added it lies past the cut of a device the identity has removed (spec 02 §4), so nothing it wrote counts anywhere. */
export const addedPastACut = (snap: Snapshot, device: string): boolean => !snap.ledger.devices.has(device) && !snap.ledger.conflicts.has(device)
  && [...snap.ledger.devices].some(([author, b]) => author !== device && b.cuts.some((c) => c.by === 'identity') && added(snap, author, device, true));

/** A device that stays removed, whose it is and where it is cut. */
export interface StandingRemoval { device: string; person: string; cut: string }

/**
 * The devices of `person` and of the children that would count again, or up to a later cut, once the identity has removed `leaving`: nobody else that counts had removed them where they are cut now,
 * but those, or a device that only those had removed, and so on. Never `me`, this device, nor one of `leaving`; nor one whose removal doesn't hold now (beyond a cut, or void).
 */
export function wouldReturn(snap: Snapshot, leaving: readonly string[], person: string, me: string): StandingRemoval[] {
  const children = new Set(snap.records.at(-1)?.children.map((c) => c.pubkey)), gone = new Set(leaving), out: StandingRemoval[] = [];
  const open = [...snap.ledger.devices].flatMap(([device, b]) => {
    const cut = b.by === 'identity' || device === me || gone.has(device) || (b.person !== person && !children.has(b.person)) ? null : standingCut(snap, device);
    return cut === null ? [] : [{ device, person: b.person, cut, by: removers(snap, device, b.person).flatMap((r) => r.cut === cut ? [r.author] : []) }];
  });
  for (let found = true; found;) {
    found = false;
    for (const d of open) if (!gone.has(d.device) && d.by.length > 0 && d.by.every((a) => gone.has(a))) { gone.add(d.device); out.push({ device: d.device, person: d.person, cut: d.cut }); found = true; }
  }
  return out.sort((a, b) => (a.device < b.device ? -1 : 1));
}

/** How many items `device` wrote past its cut are held here (what `countedContent` keeps; one that can't be read counts): they stay stored, and hidden. */
export const hiddenPastCut = (snap: Snapshot, device: string): number => snap.ledger.heldFacts(device).filter((f) => f.beyondCut && (f.content === null || countedContent(f.content))).length;
