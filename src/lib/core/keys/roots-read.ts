import { HEX64 } from '../bytes';
import type { KeyStore } from '../ports';

// The roots of a vault that are here only to be read with (spec 04 §6 "A removed device's own root"), by fingerprint, beside the roots themselves. No secret is in it.

export const rootsReadName = (vaultId: string): string => `roots-read:${vaultId}`;

/** Roots of a vault that nothing had named when they were looked at, taken off its list (`roots:<vaultId>`) so that no set-up code holds on them (04 §6 "A root that was never named"). They are read with like those on it. */
export const rootsApartName = (vaultId: string): string => `roots-apart:${vaultId}`;

/** The marked roots of a vault. Anything but a list of fingerprints marks none. */
export const rootsOnlyRead = (keyStore: Pick<KeyStore, 'get'>, vaultId: string): Promise<ReadonlySet<string>> => fingerprints(keyStore, rootsReadName(vaultId));
export const rootsApart = (keyStore: Pick<KeyStore, 'get'>, vaultId: string): Promise<ReadonlySet<string>> => fingerprints(keyStore, rootsApartName(vaultId));
async function fingerprints(keyStore: Pick<KeyStore, 'get'>, name: string): Promise<ReadonlySet<string>> {
  const raw = await keyStore.get(name);
  try {
    const list: unknown = raw ? JSON.parse(new TextDecoder().decode(raw)) : [];
    return new Set(Array.isArray(list) ? list.filter((fp): fp is string => typeof fp === 'string' && HEX64.test(fp)) : []);
  } catch { return new Set(); } finally { raw?.fill(0); }
}

/** Marks a root, or takes its mark away; whether anything changed. The mark is written before the root is stored, so that no root is ever here without the mark it should have. */
export async function markRootRead(keyStore: KeyStore, vaultId: string, rootFp: string, only: boolean): Promise<boolean> {
  const known = await rootsOnlyRead(keyStore, vaultId); if (known.has(rootFp) === only) return false;
  const next = only ? [...known, rootFp] : [...known].filter((fp) => fp !== rootFp);
  if (next.length === 0) await keyStore.delete(rootsReadName(vaultId)); else await keyStore.put(rootsReadName(vaultId), new TextEncoder().encode(JSON.stringify(next)));
  return true;
}
