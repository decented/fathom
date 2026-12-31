import { listedDevice, provedRemoved } from '../bindings/signer-only';
import { holdsRootOf } from '../keys/device-root';
import { readBringers, rootsHeldName } from '../keys/epoch-bringers';
import { holdMessage, writeBringers } from '../keys/epoch-bringers-note';
import type { Ledger } from '../model/ledger';
import type { KeyStore } from '../ports';

// A root from a device that doesn't count here (spec 04 §5, laying by). A root can't be tried, so it isn't: its message is named, and offered again when that device's standing changes.

/** Whether the sender may count again: a removed one of somebody who holds the vault's root, or one the record lists for them whose binding can't be read here. Anybody else's is refused for good. */
export function rootMayCount(ledger: Ledger, vaultId: string, sender: string): boolean {
  const { record } = ledger, entry = record.vaults.find((vault) => vault.vaultId === vaultId); if (!entry) return false;
  const bound = ledger.devices.get(sender);
  if (bound) return holdsRootOf(record, entry, bound.person);
  return Object.keys(record.devices).some((person) => holdsRootOf(record, entry, person) && listedDevice(record, person, sender));
}
/** Names the message, or, with `held` false, lets it go. */
export async function nameRoot(keyStore: KeyStore, ledger: Ledger, vaultId: string, message: { id: string; device: string }, held: boolean): Promise<void> {
  const raw = await keyStore.get(rootsHeldName(vaultId)), known = readBringers(raw); raw?.fill(0);
  const named = known.held.some(({ id }) => id === message.id); if (named === held) return;
  const next = held ? holdMessage(known, { ...message, beside: false }, (device) => !provedRemoved(ledger, device)) : { from: known.from, held: known.held.filter(({ id }) => id !== message.id) };
  if (next.held.length === 0) await keyStore.delete(rootsHeldName(vaultId)); else await keyStore.put(rootsHeldName(vaultId), writeBringers(next));
}
