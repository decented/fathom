import { batchHash, parseBatch } from '../batches/batch';
import type { VerifiedEvent } from '../events/event';
import { deviceItemId } from '../facts/fields';
import { allowedSigners } from '../family/record';
import type { Snapshot } from '../pipeline/rebuild';
import { FINITE_RECEIVE_MAX_AUTHORS } from './finite-receive-types';

/**
 * The device keys this device has learnt from a waiting `devices` hello and fetches facts by, though the record doesn't list them yet (spec 02 §2, 05 §6). A guardian who restores and doesn't
 * manage the family is listed only once the removal of their lost device is here, and that removal is in the new device's own facts, so somebody has to fetch those first. Where a notice brought it before
 * them, the hello waits for the person's answer alone, and they are fetched all the same. A fetch hint and no more: it binds nothing, and each fact it brings is judged as any other. In this session's memory
 * only; the inbox judges the hello again after a reopening.
 */

/** A self-binding `devices` hello, as read (`readDevicesHello`): the new device, its own `device` fact and the batch covering that. */
export interface HelloKey { readonly member: string; readonly device: string; readonly deviceFact: VerifiedEvent; readonly batch: VerifiedEvent }
/** `person`: whose device this is. `byMember`: whose facts are asked for, at most one key per member, so many hellos make this device ask for no more than one key for each other guardian.
 * `waiting`: every key named by a hello that waits, by device, in the order they came; their notices of removals are asked for (02 §4), a few at a time. */
export interface HelloKeys { readonly person: string; readonly byMember: Map<string, HelloKey>; readonly waiting: Map<string, HelloKey> }
/** Of the keys in waiting hellos, how many are asked for at a time, and how many are kept in mind (the oldest go first). The devices only a record version that lost names share both numbers. */
export const WAITING_A_TURN = 16, WAITING_KEYS_MAX = 256;

/**
 * Whether the hello still stands against what this device holds now; asked at every use, so whatever arrives ends the fetching by itself. This person manages the family; the member is another
 * guardian; the batch is signed by an identity allowed for that member and covers the `device` fact the new key signed; and no version lists the key for
 * anyone, nor is it a member's identity, removed (by a device too, whether or not that removal is in force here yet), contested, or bound to someone else. A fact under the
 * member's `family` tier that this device can't open doesn't hold it back: a removal is written where whoever could take the device for live can read it (04 §6), and the question before the listing says that
 * something can't be read here yet.
 */
export function helloStands(snapshot: Snapshot, person: string, { member, device, deviceFact, batch: signed }: HelloKey): boolean {
  const { ledger } = snapshot, { record } = ledger;
  if ((record.handoverTo ?? record.managing) !== person || member === person || !record.guardians.some(guardian => guardian.pubkey === member)) return false;
  if (snapshot.records.some(version => Object.values(version.devices).some(listed => listed.includes(device)))) return false;
  if ([...record.guardians, ...record.children].some(someone => someone.pubkey === device)) return false;
  if (!allowedSigners(record, member).has(signed.pubkey)) return false;
  const batch = parseBatch(signed);
  if (deviceFact.kind !== 4460 || deviceFact.pubkey !== device || !batch || batch.device !== device || !batch.hashes.includes(batchHash(batch.salt, deviceFact.id))) return false;
  const item = deviceItemId(device);
  for (const content of ledger.openedContent.values()) if (content.type === 'device' && content.item === item && content.set?.['removal'] !== undefined) return false;
  const bound = ledger.devices.get(device);
  return ledger.identityCuts(device, member).length === 0 && !ledger.conflicts.has(device) && (!bound || bound.person === member && bound.cut === null && bound.cuts.length === 0);
}

/** Whether the key is followed: the hello stands, and the record lists a device for the member. A first device replaces none, so nothing that is needed here lies in its facts. */
const followable = (snapshot: Snapshot, person: string, hello: HelloKey): boolean => (snapshot.ledger.record.devices[hello.member] ?? []).length > 0 && helloStands(snapshot, person, hello);

/** Which of two batches the identity signed later, then the higher batch id: above zero when `a`. Also the order a person's new devices are asked about in (list-device.ts). */
export const signedOrder = (a: VerifiedEvent, b: VerifiedEvent): number => a.created_at - b.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * Takes a hello that waits for the identity removals of the member's listed devices, or for the person's answer once they are all here; false when nothing changes. Of several for one member the one whose batch the identity signed last holds
 * the place (then the higher batch id), as long as it stands: whoever still has an earlier device can send its hello again, but can't get a later batch signed. So two hellos that both wait
 * never take turns.
 */
export function noteHelloKey(snapshot: Snapshot, keys: HelloKeys, hello: HelloKey): boolean {
  const held = keys.byMember.get(hello.member);
  if (!helloStands(snapshot, keys.person, hello)) return false;
  keys.waiting.set(hello.device, hello);
  if (keys.waiting.size > WAITING_KEYS_MAX) keys.waiting.delete(keys.waiting.keys().next().value!);
  if (!followable(snapshot, keys.person, hello)) return false;
  if (held && helloStands(snapshot, keys.person, held) && (held.device === hello.device || signedOrder(held.batch, hello.batch) >= 0)) return false;
  keys.byMember.set(hello.member, hello);
  return true;
}

/**
 * The unlisted devices whose notices of removals are asked for (02 §4), and which hold keys back until those are read: those of the waiting hellos that stand, in the order they came, then those only a version of
 * the record that lost names, the highest version first; `WAITING_KEYS_MAX` of both. With `turn`, only those whose turn it is, so none of them, however many there are, keeps another from being asked for.
 */
export function waitingKeys(snapshot: Snapshot, keys: HelloKeys, turn?: number): string[] {
  const found = new Set<string>(), room = turn === 0 ? WAITING_A_TURN : WAITING_KEYS_MAX;
  for (const hello of keys.waiting.values()) {
    if (found.size === room) break;
    if (helloStands(snapshot, keys.person, hello)) found.add(hello.device);
  }
  for (const device of snapshot.passedOver ?? []) {
    if (found.size === room) break;
    found.add(device);
  }
  const standing = [...found];
  if (turn === undefined || standing.length <= WAITING_A_TURN) return standing;
  const from = turn % Math.ceil(standing.length / WAITING_A_TURN) * WAITING_A_TURN;
  return standing.slice(from, from + WAITING_A_TURN);
}

/** The keys followed now, beside `others` (every other author catch-up reads): those that stand, by member, as far as the limit on authors leaves room, so a hello never stops a read. */
export function helloKeysNow(snapshot: Snapshot, keys: HelloKeys, others: { readonly size: number }): HelloKey[] {
  if (keys.byMember.size === 0) return [];
  return [...keys.byMember.values()].filter(hello => followable(snapshot, keys.person, hello)).sort((a, b) => a.member < b.member ? -1 : 1).slice(0, Math.max(0, FINITE_RECEIVE_MAX_AUTHORS - others.size));
}
