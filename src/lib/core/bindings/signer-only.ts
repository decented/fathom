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

/**
 * The devices no root or epoch delivery is addressed to because of a device removal (04 §6, M4 task 10): a `device` fact version that carries a removal names its
 * device while the removal is pending (the version is accepted but no batch covers it yet: it takes effect once batched, 02 §4) or in effect (the device has
 * cuts). A batched removal whose device has no cut is void under 02 §4 (rule 2: its author was identity-removed; rule 3: its author was cut first; rule 5: it
 * would unbind its author) and names nothing, so a thief's removal of the owner's device stops withholding once the thief is identity-removed. A pending
 * removal's author is uncut (an unbatched fact of a cut device is beyond its cut, never accepted). Withholding is all this decides; whether the removal
 * applies stays the ledger's rule.
 */
export function removalNamedDevices(ledger: Ledger): Set<string> {
  const byItem = new Map<string, string[]>(), out = new Set<string>();
  for (const [device, binding] of ledger.devices) {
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
