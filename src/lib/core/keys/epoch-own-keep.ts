import { utf8 } from '../bytes';
import type { KeyStore } from '../ports';
import { OWN_KEYS_MAX, type OwnKeys, ownKeysName, readOwnKeys } from './epoch-own';

/** Keeps `add` too, the last ones the newest. What no longer fits is the oldest; the entries that needed it are then among those no key here opens, which the Sync page counts as well. */
export async function keepOwnKeys(keyStore: KeyStore, tierId: string, add: OwnKeys): Promise<void> {
  if (add.length === 0) return;
  const raw = await keyStore.get(ownKeysName(tierId)), had = readOwnKeys(raw); raw?.fill(0);
  const same = (a: readonly [string, string]) => (b: readonly [string, string]): boolean => a[0] === b[0] && a[1] === b[1];
  const all = [...had]; for (const entry of add) if (!all.some(same(entry))) all.push(entry);
  if (all.length === had.length) return;
  const bytes = utf8(JSON.stringify({ v: 1, keys: all.slice(-OWN_KEYS_MAX) }));
  try { await keyStore.put(ownKeysName(tierId), bytes); } finally { bytes.fill(0); }
}
