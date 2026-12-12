import { isPlainObject } from '../facts/content';
import { createMetaVault, metaKeyName, type MetaVault } from '../keys/meta-seal';
import type { OpeningScope } from '../opening';
import type { KeyStore, Rng } from '../ports';
import { META, type Store } from '../store/store';
import { DEVICE_SETUP_OPEN_MAX_BYTES, DeviceSetupMetadataError } from './device-setup-metadata';
import type { DeviceSetupReads } from './device-setup-store';
import { wireBytes } from './record-wrap';

function invalid(): never { throw new DeviceSetupMetadataError('invalid-local-state'); }
function large(): never { throw new DeviceSetupMetadataError('scope-too-large'); }
const wipe = (value: unknown): void => { if (value instanceof Uint8Array) Uint8Array.prototype.fill.call(value, 0); };
function byteLength(value: Uint8Array): number {
  return Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!.call(value) as number;
}

/** Actual source-writer storage preparation. The caller owns an unlinked resource scope until
 * all physical work and shared reads drain; its separate logical guard stops further dispatch.
 * A cached session vault cannot establish that fresh protected storage still has the same key. */
export async function openDeviceSetupSourceVault(args: {
  seed: { readonly anchor: string; readonly familyId: string; readonly records: string };
  keyStore: KeyStore; rawStore: Store; rng: Rng; resources: OpeningScope; reads: DeviceSetupReads; check(): void;
}): Promise<MetaVault> {
  const { resources, reads, keyStore, rawStore, rng } = args;
  const current = (): void => { resources.check(); args.check(); reads.check(); resources.check(); };
  current(); const input = args.seed; current(); if (!isPlainObject(input)) invalid();
  const fields = ['anchor', 'familyId', 'records'] as const;
  if (Object.keys(input).length !== fields.length || Object.getOwnPropertySymbols(input).length) invalid(); current();
  const seed = fields.map(field => {
    const descriptor = Object.getOwnPropertyDescriptor(input, field); current();
    if (!descriptor || !Object.hasOwn(descriptor, 'value') || typeof descriptor.value !== 'string') invalid();
    const value = descriptor.value as string; if (value.length > DEVICE_SETUP_OPEN_MAX_BYTES) large();
    return value;
  });
  if (!/^[0-9a-f]{64}$/.test(seed[0]!) || !/^[0-9a-f]{32}$/.test(seed[1]!) || !seed[2]) invalid();
  Object.freeze(seed); current();
  let vault: MetaVault | null = null, key: Uint8Array | null = null;
  let complete = false;
  try {
    const raw = await reads.acquire(() => { const get = keyStore.get; current(); return get.call(keyStore, metaKeyName); }, resources, wipe);
    current();
    try {
      if (!(raw instanceof Uint8Array) || byteLength(raw) !== 32) invalid();
      // Bound the actual provider buffer before allocating, then validate the exact owned copy.
      key = new Uint8Array(raw); reads.charge(key.length); current(); if (key.length !== 32) invalid();
    } finally { wipe(raw); }
    const guardedRng: Rng = {
      bytes(size) {
        current(); const method = rng.bytes; current(); const raw = method.call(rng, size);
        let owned: Uint8Array | null = null;
        try {
          current(); if (!(raw instanceof Uint8Array) || byteLength(raw) !== size) invalid(); owned = new Uint8Array(raw);
          resources.defer(() => wipe(owned)); current(); if (owned.length !== size) invalid(); return owned;
        } catch (error) { wipe(owned); throw error; }
        finally { wipe(raw); }
      },
    };
    // No reload callback: every protected read belongs to the shared invocation budget.
    vault = createMetaVault(key, guardedRng); key = null; resources.defer(() => vault?.wipe());
    for (const [index, name] of [META.anchor, META.familyId, META.records].entries()) {
      current();
      const stored = await reads.read(() => { const method = rawStore.meta; current(); return method.call(rawStore, name); }); current();
      if (typeof stored !== 'string') invalid();
      if (stored.length > 3 + 4 * Math.ceil((DEVICE_SETUP_OPEN_MAX_BYTES + 28) / 3)) large();
      const plain = vault.open(name, stored); current();
      if (plain.length > DEVICE_SETUP_OPEN_MAX_BYTES) large(); reads.charge(wireBytes(plain)); current();
      if (plain !== seed[index]) invalid();
    }
    current(); complete = true; return vault;
  } finally { wipe(key); if (!complete) vault?.wipe(); }
}
