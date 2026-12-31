import type { Snapshot } from '../core';

/** A guardian whose devices this device can't read the bindings of. `several`: the family lists more than one device of theirs, so this device's message waits there for a press (spec 05 §5). */
export interface UnreadGuardian { readonly name: string; readonly several: boolean }

/**
 * The other guardians this device can't read yet after it was restored or got a new key (spec 02 §2, 05 §5): their key comes from one of their own devices, once it has opened this device's
 * message. Empty until the family record lists this device, as nobody sends it keys before that, and in a family without sync.
 */
export function unreadGuardians(snapshot: Snapshot, person: string, me: string): UnreadGuardian[] {
  const { record, devices } = snapshot.ledger;
  if (record.storage.mode !== 2 || !record.guardians.some((g) => g.pubkey === person) || !(record.devices[person] ?? []).includes(me)) return [];
  const all = [...devices.values()];
  // Its person's identity took an old device away on its own: a recovery did (02 §2).
  if (!all.some((b) => b.person === person && b.by === 'identity' && !b.cuts.some((c) => c.by === 'device'))) return [];
  return unheardGuardians(snapshot, person);
}

/**
 * The other guardians the family lists a device of, none of which this device can read the binding of: neither side has the other's keys yet. The new roots after a restore or a new sign-in wait for them (04 §6).
 * None in a family without sync, where no keys come.
 */
export function stillUnheard(snapshot: Snapshot, person: string): UnreadGuardian[] {
  return snapshot.records.at(-1)?.storage.mode === 2 ? unheardGuardians(snapshot, person) : [];
}

function unheardGuardians({ ledger: { record, devices } }: Snapshot, person: string): UnreadGuardian[] {
  const heard = new Set([...devices.values()].filter((b) => b.cut === null).map((b) => b.person));
  return record.guardians.filter((g) => g.pubkey !== person && (record.devices[g.pubkey] ?? []).length > 0 && !heard.has(g.pubkey)).map((g) => ({ name: g.name, several: record.devices[g.pubkey]!.length > 1 }));
}
