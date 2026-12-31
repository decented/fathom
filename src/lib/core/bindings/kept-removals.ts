import { utf8 } from '../bytes';
import { trustStored, type VerifiedEvent, type VerifyCache, verifySignedEvent } from '../events/event';
import { parseWire, wireJson } from '../events/wire';
import { cutPosition } from '../facts/fields';
import type { FamilyRecord } from '../family/record';
import { KIND_DEVICE_REMOVAL, parseRemovalEvent } from './bindings';

// The removals a person's identity signed (4469), kept by themselves (spec 02 §4 "Kept removals"). A removal that is only known from a fact is known only to whoever can open that fact, so
// each one that reaches this device, in a fact, in a key delivery it tried, or as a notice, is kept apart from them in one protected item. None is thrown out because it doesn't count now: the
// record, a binding or a key may still come that makes it count. Whether one counts is worked out where it is used, from the accepted record and the bindings.

export const KEPT_REMOVALS_NAME = 'removals';
/** Kept for each device named and each guardian who signed. */
export const KEPT_PER_SIGNER = 8;
/** Kept of what each device sent that no guardian of the family signed. */
export const KEPT_PER_SENDER = 32;
/** Kept in all of those that nobody of the family signed, or that name a device this family doesn't know. The others are few by the two limits above. */
export const KEPT_OF_STRANGERS = 1024;

export interface KeptRemoval {
  /** The signed 4469, word for word. */
  readonly event: VerifiedEvent;
  readonly device: string;
  readonly signer: string;
  readonly cut: string;
  /** The devices it came from. Empty once its signer is known to be a guardian: then nobody's room depends on who sent it. */
  readonly from: readonly string[];
}
/** A removal as it came, with the device that sent it: a notice's or a fact's author. */
export interface FoundRemoval { readonly event: unknown; readonly from: string }

/** A signed 4469 of any device, or null. */
export function signedRemoval(raw: unknown, from: string, cache: VerifyCache = new Set()): KeptRemoval | null {
  const event = verifySignedEvent(raw, cache);
  return event && removalIn(event, [from], cache);
}
function removalIn(event: VerifiedEvent, from: readonly string[], cache: VerifyCache): KeptRemoval | null {
  const device = event.kind === KIND_DEVICE_REMOVAL ? event.tags[0]?.[1] : undefined;
  if (typeof device !== 'string') return null;
  const parsed = parseRemovalEvent(event, device, cache);
  return parsed && { event, device, signer: parsed.signer, cut: parsed.cut, from };
}

/** Whoever any version of the record here names as a guardian. It only grows, as the accepted chain does. */
export const familySigners = (records: readonly FamilyRecord[]): ReadonlySet<string> => new Set(records.flatMap((record) => record.guardians.map((guardian) => guardian.pubkey)));
/** The devices of the family as far as this device knows: listed for anybody in any version of the record, or bound here. */
export const familyDevices = (records: readonly FamilyRecord[], devices: ReadonlyMap<string, unknown>): ReadonlySet<string> =>
  new Set([...records.flatMap((record) => Object.values(record.devices).flat()), ...devices.keys()]);
/**
 * The devices named only in versions of the record that are held here and not in the accepted chain: of two with one number the other was accepted. Only versions of this family that one of its guardians
 * signed (`familySigners`), the highest number first. Their notices of removals are asked for (02 §4), since such a device may be the only one that can tell of a removal. It makes them nothing else.
 */
export function devicesPassedOver(held: Iterable<FamilyRecord>, records: readonly FamilyRecord[]): readonly string[] {
  const accepted = new Set(records.map((record) => record.eventId)), others = [...held].filter((record) => !accepted.has(record.eventId));
  if (others.length === 0) return [];
  const signers = familySigners(records), known = familyDevices(records, new Map()), { familyId } = records[0]!;
  const ours = others.filter((record) => record.familyId === familyId && signers.has(record.author)).sort((a, b) => b.version - a.version || (a.eventId < b.eventId ? -1 : 1));
  return [...new Set(ours.flatMap((record) => Object.values(record.devices).flat()))].filter((device) => !known.has(device));
}

const byCut = (a: KeptRemoval, b: KeptRemoval): number => cutPosition(a.cut) - cutPosition(b.cut) || (a.event.id < b.event.id ? -1 : a.event.id > b.event.id ? 1 : 0);

/** The first `room` of each group, in the order given. */
function within<T>(values: readonly T[], room: number, groups: (value: T) => readonly string[]): Set<T> {
  const used = new Map<string, number>(), kept = new Set<T>();
  for (const value of values) for (const group of groups(value)) {
    const n = used.get(group) ?? 0;
    if (n < room) { used.set(group, n + 1); kept.add(value); }
  }
  return kept;
}

/**
 * `kept` with `found` added, within its room: at most 8 for each device named and each guardian who signed, by cut number, then id. One that no guardian signed never takes such a place: of those
 * at most 32 stay for each device that sent them, so what one device sends pushes out nothing another sent. The same list comes back when nothing changed.
 */
export function keepRemovals(kept: readonly KeptRemoval[], found: readonly KeptRemoval[], family: { records: readonly FamilyRecord[]; devices: ReadonlyMap<string, unknown> }): readonly KeptRemoval[] {
  const signers = familySigners(family.records), all = new Map<string, KeptRemoval>();
  for (const removal of [...kept, ...found]) {
    const had = all.get(removal.event.id), from = signers.has(removal.signer) ? [] : [...new Set([...(had?.from ?? []), ...removal.from])].sort();
    const same = had ?? removal;
    all.set(removal.event.id, same.from.length === from.length ? same : { ...removal, from });
  }
  const sorted = [...all.values()].sort(byCut), ours = sorted.filter((r) => signers.has(r.signer)), others = sorted.filter((r) => !signers.has(r.signer));
  const known = familyDevices(family.records, family.devices);
  const stay = [...within(ours, KEPT_PER_SIGNER, (r) => [`${r.device}|${r.signer}`])], sent = [...within(others, KEPT_PER_SENDER, (r) => r.from)];
  const strangers = new Set([...stay.filter((r) => !known.has(r.device)), ...sent].slice(0, KEPT_OF_STRANGERS));
  const next = [...stay.filter((r) => known.has(r.device) || strangers.has(r)), ...sent.filter((r) => strangers.has(r))].sort(byCut);
  return next.length === kept.length && next.every((r, i) => r === kept[i]) ? kept : next;
}

/** What the item says. It is sealed for this device, which checked each signature before it wrote it. An entry that doesn't read is left out, and the others stay. */
export function readKeptRemovals(raw: Uint8Array | null): readonly KeptRemoval[] {
  if (raw === null) return [];
  let body: unknown;
  try { body = JSON.parse(new TextDecoder().decode(raw)); } catch { return []; }
  if (!Array.isArray(body)) return [];
  return body.flatMap((entry: unknown) => {
    if (!Array.isArray(entry) || typeof entry[0] !== 'string' || !Array.isArray(entry[1]) || !entry[1].every((v) => typeof v === 'string')) return [];
    const event = trustStored(parseWire(entry[0])), removal = event && removalIn(event, entry[1] as string[], new Set([`${event.id}:${event.pubkey}:${event.sig}`]));
    return removal ? [removal] : [];
  });
}
export const writeKeptRemovals = (kept: readonly KeptRemoval[]): Uint8Array => utf8(JSON.stringify(kept.map((r) => [wireJson(r.event), r.from])));
