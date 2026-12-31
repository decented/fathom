import type { Snapshot } from '../../core';
import { readsTier } from '../../core/family/readership';
import { liveItems, perSnapshot } from '../../views/shared';

/** The standing family tier of the owner's vault is where the existing editor places a linked entry. */
export function projectReaders(snap: Snapshot, owner: string) {
  const record = snap.ledger.record;
  const tier = record.vaults.find(vault => vault.pubkey === owner)?.tiers.family;
  return tier ? [...record.guardians, ...record.children].filter(person => person.pubkey !== owner && readsTier(record, person.pubkey, tier)) : [];
}

/** Connection credentials stay in the vault. The interface needs only their presence. */
export function aiDisclosure(snap: Snapshot, owner: string): 'writing.aiLeaves' | 'writing.aiModel' | null {
  const connections = liveItems(snap).get('connection')?.filter(item => item.owner === owner);
  if (!connections?.length) return null;
  // A custom endpoint can run on this device. Its address and credentials never enter the interface.
  return connections.some(item => item.fields.local === true || item.fields.preset === 'custom' || typeof item.fields.preset !== 'string')
    ? 'writing.aiModel' : 'writing.aiLeaves';
}
/** An old family copy can survive an unlink on another device. Keep that history in the wording. */
const sharedWriting = perSnapshot((snap: Snapshot) => {
  const items = new Set<string>();
  for (const fact of snap.ledger.facts.values()) {
    if ((fact.content.type === 'entry' || fact.content.type === 'todo') && fact.tierName === 'family') items.add(fact.vaultOwner + '/' + fact.content.item);
    // A private reissue keeps its purge after the earlier ciphertext is physically erased.
    const target = fact.content.set?.item;
    if (fact.content.type === 'purge' && fact.tierName === 'private' && typeof target === 'string') items.add(fact.vaultOwner + '/' + target);
  }
  return items;
});

export function wasShared(snap: Snapshot, owner: string, id: string): boolean {
  return sharedWriting(snap).has(owner + '/' + id);
}

/** Inspect every accepted version. Returning to device-only storage cannot recall a previous copy. */
export function onlyKnownDevice(snap: Snapshot, device: string, owner: string): boolean {
  if (snap.records[0]?.version !== 1 || !snap.records.at(-1)?.devices[owner]?.includes(device)) return false;
  if (!snap.records.every(record => record.storage.mode === 1 && Object.values(record.devices).flat().every(id => id === device))) return false;
  for (const fact of snap.ledger.facts.values()) {
    if (fact.vaultOwner === owner && (fact.author !== device || fact.content.type === 'connection')) return false;
  }
  return true;
}
