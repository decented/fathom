import type { KeyStore, Rng } from '../ports';

type RootPrimitives = Pick<typeof import('../bytes'), 'HEX32' | 'HEX64' | 'equalBytes' | 'fromHex' | 'toHex'>
  & Pick<typeof import('./vault'), 'rootFingerprint' | 'newRootApart'>
  & Pick<typeof import('./keyring'), 'RootsIndexMalformed' | 'rootKeyName' | 'rootsIndexName'>
  & { sha256: typeof import('@noble/hashes/sha2.js')['sha256'] };

export async function readRootsIndexOwned(keyStore: KeyStore, vaultId: string, primitives: RootPrimitives): Promise<string[]> {
  const { rootsIndexName, HEX64, RootsIndexMalformed } = primitives;
  const raw = await keyStore.get(rootsIndexName(vaultId));
  if (!raw) return [];
  let list: unknown;
  try {
    list = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    throw new RootsIndexMalformed(vaultId);
  }
  if (!Array.isArray(list) || !list.every((x) => typeof x === 'string' && HEX64.test(x))) throw new RootsIndexMalformed(vaultId);
  return [...new Set(list as string[])];
}

export async function storeRootOwned(keyStore: KeyStore, vaultId: string, root: string, primitives: RootPrimitives): Promise<void> {
  const { rootFingerprint, rootsIndexName, rootKeyName, fromHex } = primitives;
  const fp = rootFingerprint(root);
  const index = await readRootsIndexOwned(keyStore, vaultId, primitives);
  if (!index.includes(fp)) await keyStore.put(rootsIndexName(vaultId), new TextEncoder().encode(JSON.stringify([...index, fp])));
  await keyStore.put(rootKeyName(vaultId, fp), fromHex(root, 32));
}

export async function ensureRootOwned(keyStore: KeyStore, vaultId: string, rng: Rng, primitives: RootPrimitives): Promise<{ root: string; rootFp: string; created: boolean }> {
  const { HEX32, rootKeyName, sha256, equalBytes, fromHex, toHex, newRootApart, rootFingerprint } = primitives, index = await readRootsIndexOwned(keyStore, vaultId, primitives);
  if (!HEX32.test(vaultId)) throw new Error('ensureRoot: vault id must be 32 lowercase hex');
  for (const fp of index) {
    const bytes = await keyStore.get(rootKeyName(vaultId, fp));
    if (bytes === null) continue;
    const ok = bytes.length === 32 && equalBytes(sha256(bytes), fromHex(fp, 32));
    const root = ok ? toHex(bytes) : '';
    bytes.fill(0);
    if (ok) return { root, rootFp: fp, created: false };
  }
  const root = newRootApart(rng, index);
  await storeRootOwned(keyStore, vaultId, root, primitives);
  return { root, rootFp: rootFingerprint(root), created: true };
}
