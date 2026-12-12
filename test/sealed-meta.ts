import { createMetaVault, metaKeyName, SEALED_META } from '../src/lib/core/keys/meta-seal';
import { cryptoRng, insecureSeededRng, type KeyStore } from '../src/lib/core/ports';

/**
 * Test helper (spec 05 §4): `meta` values as a profile stores them. The family-data keys (`SEALED_META`) are sealed under the
 * profile's `meta` key in `keyStore` (made here if absent, as a writer session would); every other key passes through.
 * Commit the result to the store the session under test will open with that same `keyStore`. A session refuses a plaintext
 * value in a sealed slot, so tests never seed one.
 */
export async function sealedMeta(keyStore: KeyStore, meta: Record<string, string>): Promise<Record<string, string>> {
  let key = await keyStore.get(metaKeyName);
  if (!key) {
    key = insecureSeededRng('test-meta-key').bytes(32);
    await keyStore.put(metaKeyName, key.slice());
  }
  const vault = createMetaVault(key, cryptoRng);
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(meta)) out[name] = SEALED_META.includes(name) ? vault.seal(name, value) : value;
  vault.wipe();
  return out;
}
