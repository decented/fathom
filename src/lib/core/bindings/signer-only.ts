import type { Ledger } from '../model/ledger';

/**
 * The devices marked signer-only (02 §3 "On a shared tablet, the guardian's profile is signer-only", M4 task 10): an accepted version of the device's `device`
 * fact in its person's vault carries `signer_only: true`, authored by that device itself. Like a removal, a marker in any accepted version counts, and the
 * field's shape allows only `true`, so it is never cleared. Such a device holds no roots and no tier keys: no root or epoch delivery is addressed to it.
 */
export function signerOnlyDevices(ledger: Ledger): Set<string> {
  const out = new Set<string>(), guardians = new Set(ledger.record.guardians.map((member) => member.pubkey));
  for (const fact of ledger.facts.values()) {
    // Only a guardian's own device fact can carry the marker (a child's vault refuses it, 06 §4).
    if (fact.content.type !== 'device' || fact.content.set?.['signer_only'] !== true || ledger.status.get(fact.id)?.kind !== 'accepted' || !guardians.has(fact.vaultOwner)) continue;
    // Only the device itself may set the marker (the fold refuses another author's version, `signer-only-not-self`): a marker on another device's fact counts for none.
    const binding = ledger.devices.get(fact.author), bound = binding ? ledger.facts.get(binding.bindingFactId) : undefined;
    if (bound && bound.content.item === fact.content.item && bound.vaultOwner === fact.vaultOwner) out.add(fact.author);
  }
  return out;
}

/** Whether the accepted family record lists `device` for `person` (01 §3). Only such a device is sent epoch keys, or has its own epoch deliveries taken in (04 §5): a binding alone is something any device of that person can write, a listing has the managing guardian's yes. */
export const listedDevice = (record: Pick<Ledger['record'], 'devices'>, person: string, device: string): boolean => Object.hasOwn(record.devices, person) && record.devices[person]!.includes(device);

/**
 * Whether a device is removed here (02 §4 "Removed here"): a removal of it is in effect, or an identity removal kept here names it whose signer may sign for the person it is bound to. Where its
 * binding can't be read here, or is contested, a signer for any person the accepted record lists it under will do: that errs towards sending it nothing, and mends itself once the binding is read.
 */
export function removedHere(ledger: Ledger, device: string): boolean {
  const binding = ledger.devices.get(device);
  if (binding) return binding.cut !== null || binding.cuts.length > 0 || ledger.identityCuts(device, binding.person).length > 0;
  return Object.keys(ledger.record.devices).some((person) => listedDevice(ledger.record, person, device) && ledger.identityCuts(device, person).length > 0);
}
/** Removed here, and by a binding that can be read: only then is what it sends not looked at any more. By its listing alone a device may turn out to be another person's (04 §5). */
export const provedRemoved = (ledger: Ledger, device: string): boolean => ledger.devices.has(device) && removedHere(ledger, device);
/** The listed devices removed here though nothing binds them, which a look at the bindings alone doesn't show. */
export const removedUnbound = (ledger: Ledger): string[] => [...new Set(Object.values(ledger.record.devices).flat())].filter((device) => !ledger.devices.has(device) && removedHere(ledger, device)).sort();

/**
 * The devices no root or epoch delivery is addressed to because of a device removal (04 §6, M4 task 10): a `device` fact version that carries a removal names its
 * device while the removal is pending (the version is accepted but no batch covers it yet: it takes effect once batched, 02 §4) or in effect (the device has
 * cuts). A batched removal whose device has no cut is void under 02 §4 (rule 2: its author was identity-removed; rule 3: its author was cut first; rule 5: it
 * would unbind its author) and names nothing, so a thief's removal of the owner's device stops withholding once the thief is identity-removed. A pending
 * removal's author is uncut (an unbatched fact of a cut device is beyond its cut, never accepted). Withholding is all this decides; whether the removal
 * applies stays the ledger's rule. A device removed here is always among them, also where no fact that removes it is here or opens.
 * So is one that an unfinished removal here says stays removed (02 §4), but only for what would be sent to it: `received`, where what a device sent is judged, leaves those out.
 */
export function removalNamedDevices(ledger: Ledger, received = false): Set<string> {
  const byItem = new Map<string, string[]>(), out = new Set<string>([...removedUnbound(ledger), ...(received ? [] : ledger.heldBack ?? [])]);
  for (const [device, binding] of ledger.devices) {
    if (removedHere(ledger, device)) out.add(device);
    const bound = ledger.facts.get(binding.bindingFactId);
    if (!bound) continue;
    const key = `${bound.vaultOwner}|${bound.content.item}`;
    byItem.set(key, [...(byItem.get(key) ?? []), device]);
  }
  for (const fact of ledger.facts.values()) {
    if (fact.content.type !== 'device' || fact.content.set?.['removal'] === undefined || ledger.status.get(fact.id)?.kind !== 'accepted') continue;
    for (const device of byItem.get(`${fact.vaultOwner}|${fact.content.item}`) ?? []) {
      if (fact.batchN === null || ledger.devices.get(device)!.cuts.length > 0) out.add(device);
    }
  }
  return out;
}
