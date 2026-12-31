import { listedDevice, removedHere, signerOnlyDevices } from '../../core/bindings/signer-only';
import type { Snapshot } from '../../core';
import type { ProfileRow } from '../../app/profiles';
import { notInFamily } from '../profile/openable-profiles';

/** Whose yes the open device waits for: the managing guardian's name, or null where that is the person's own. */
export interface Waits { readonly by: string | null }

/**
 * Whether the open profile's device waits for a yes (spec 15 §1, 04 §5): it is bound to its person, and the newest accepted record doesn't list it, so nobody sends it keys and nothing written
 * elsewhere reaches it. Read from the snapshot alone. Null where no yes is to come: sync is off, the device is removed or signer-only, or the family doesn't have the profile (`notInFamily`). Where the
 * yes is the person's own, also while a restore is being finished (its last step lists the device) and where the record lists no other device of theirs that isn't removed, as there is none to give it on.
 */
export function waitsFor(snapshot: Snapshot | null, profile: Pick<ProfileRow, 'person' | 'device' | 'unlisted' | 'inFamily'> | null | undefined, restoring = false): Waits | null {
  const record = snapshot?.records?.at(-1);
  if (!snapshot || !profile || !record || record.storage.mode === 1 || notInFamily(profile)) return null;
  const { ledger } = snapshot, { person, device } = profile;
  if (ledger.devices.get(device)?.person !== person || listedDevice(record, person, device) || removedHere(ledger, device)) return null;
  const asked = record.guardians.find((g) => g.pubkey === (record.handoverTo ?? record.managing));
  if (!asked || ![...record.guardians, ...record.children].some((m) => m.pubkey === person) || signerOnlyDevices(ledger).has(device)) return null;
  if (asked.pubkey !== person) return { by: asked.name };
  return restoring || !(record.devices[person] ?? []).some((other) => !removedHere(ledger, other)) ? null : { by: null };
}
