import type { KeyStore } from '../ports';

type EpochParser = (value: string) => { n: number; fp8: string } | null;

/** The parser comes only from the public wrapper's own modules, never from its caller. */
async function existingEpochs(store: KeyStore, indexName: string, parseEpoch: EpochParser): Promise<string[]> {
  const raw = await store.get(indexName);
  if (raw === null) return [];
  try {
    let parsed: unknown;
    try { parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)); } catch { throw Error('delivered epoch index is malformed'); }
    if (!Array.isArray(parsed) || !parsed.every((value): value is string => typeof value === 'string' && parseEpoch(value) !== null)) throw Error('delivered epoch index is malformed');
    return [...new Set(parsed)];
  } finally { raw.fill(0); }
}

/** Already-authorized installation. `owned` belongs to the public wrapper, never to its caller. */
export async function installEpoch(store: KeyStore, tier: string, epoch: string, owned: Uint8Array | null, parseEpoch: EpochParser, nameKey: (tier: string, epoch: string) => string, nameIndex: (tier: string) => string): Promise<void> {
  if (typeof tier !== 'string' || tier.length !== 32 || !/^[0-9a-f]{32}$/.test(tier)) throw Error('storeEpochKey: tier id must be 32 lowercase hex');
  if (typeof epoch !== 'string' || !parseEpoch(epoch)) throw Error('storeEpochKey: malformed epoch id');
  if (owned === null) throw Error('storeEpochKey: key must be 32 bytes');
  const indexName = nameIndex(tier), keyName = nameKey(tier, epoch);
  const index = await existingEpochs(store, indexName, parseEpoch);
  // A provider can keep using its input until its promise settles. Never abort-race or clear it early.
  try { await store.put(keyName, owned); }
  finally { owned.fill(0); }
  if (!index.includes(epoch)) {
    const encoded = new TextEncoder().encode(JSON.stringify([...index, epoch]));
    try { await store.put(indexName, encoded); }
    finally { encoded.fill(0); }
  }
}
