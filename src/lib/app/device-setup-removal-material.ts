import { sha256 } from '@noble/hashes/sha2.js';
import { equalBytes, HEX32, HEX64, toHex, utf8 } from '../core/bytes';
import type { DeviceKey } from '../core/events/fact-event';
import { createMetaVault } from '../core/keys/meta-seal';
import { rootFingerprint } from '../core/keys/vault';
import { OpeningScope } from '../core/opening';
import type { KeyStore } from '../core/ports';
import { captureEpochConfig } from '../core/sync/epoch-fanout-metadata';
import { createDeviceSetupMetadata, DEVICE_SETUP_OPEN_MAX_BYTES } from '../core/sync/device-setup-metadata';
import { captureDeviceSetupTargetBootstrap } from '../core/sync/device-setup-target-bootstrap';
import type { DeviceSetupTargetPending } from '../core/sync/device-setup-target-pending';
import { DEVICE_SETUP_TARGET_BOOTSTRAP_KEY } from './device-setup-target';
import { readDeviceKey, readSignerConnection, SESSION_KEY_NAME, type SignerConnection } from './key-names';

export class DeviceSetupRemovalMaterialHeld extends Error {
  constructor(readonly reason: 'invalid-context' | 'invalid-value' | 'unknown-key' | 'scope-too-large' | 'retired' | 'readonly') { super('Device setup removal material: ' + reason); }
}
function held(reason: DeviceSetupRemovalMaterialHeld['reason']): never { throw new DeviceSetupRemovalMaterialHeld(reason); }
const length = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!;
const offset = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteOffset')!.get!;
const buffer = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'buffer')!.get!;
const span = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')!.get!;
const set = Uint8Array.prototype.set, fill = Uint8Array.prototype.fill;
const namesOf = (name: string): boolean => ['device', 'signer', SESSION_KEY_NAME, DEVICE_SETUP_TARGET_BOOTSTRAP_KEY, 'meta', 'device-setup:removal'].includes(name)
  || /^root:[0-9a-f]{32}:[0-9a-f]{64}$/.test(name) || /^roots:[0-9a-f]{32}$/.test(name);
function captureNames(raw: unknown, current: () => void): readonly string[] {
  current(); if (!Array.isArray(raw) || Object.getPrototypeOf(raw) !== Array.prototype) held('invalid-context'); current();
  const descriptor = Object.getOwnPropertyDescriptor(raw, 'length'); current();
  if (!descriptor || !Object.hasOwn(descriptor, 'value') || !Number.isSafeInteger(descriptor.value) || descriptor.value < 0) held('invalid-context');
  const count = descriptor.value as number; if (count > 8192) held('scope-too-large');
  const properties = Object.getOwnPropertyNames(raw); current();
  if (properties.length !== count + 1 || Object.getOwnPropertySymbols(raw).length) held('invalid-context');
  const names: string[] = []; let previous = '', units = 0;
  for (let index = 0; index < count; index++) {
    current(); const field = Object.getOwnPropertyDescriptor(raw, String(index)); current();
    if (!field?.enumerable || !Object.hasOwn(field, 'value') || typeof field.value !== 'string' || !namesOf(field.value) || field.value <= previous) held('unknown-key');
    const name = field.value; if ((units += name.length) > 4 * 1024 * 1024) held('scope-too-large'); previous = name; names.push(name);
  }
  current(); const final = Object.getOwnPropertyDescriptor(raw, 'length'); current(); if (!final || !Object.hasOwn(final, 'value') || final.value !== count) held('invalid-context');
  return Object.freeze(names);
}
interface Context { profile: string; reservation: string; person: string; device: string }
export interface DeviceSetupRemovalMaterial {
  readonly device: DeviceKey;
  readonly bootstrap: DeviceSetupTargetPending;
  readonly bootstrapSha256: string;
  readonly names: readonly string[];
  readonly keys: KeyStore;
  readonly metaKey: Uint8Array | null;
  /** Exact parsed order and duplicates, without another plaintext read/JSON parse.
   * Structure only: the whole-image owner must prove every entry against its root plan. */
  readonly rootIndexes: readonly { readonly vault: string; readonly fingerprints: readonly string[] }[];
  check(): void;
}
interface Args<T> {
  source: Pick<KeyStore, 'get'>; names: readonly string[]; expected: Context;
  check(): void; work(material: DeviceSetupRemovalMaterial): Promise<T>;
}

/** Private preparation only. The caller retains the SAME actual native removal-image/key
 * owner and supplies its COMPLETE captured names. Each supplied native value is opened once;
 * subsequent reads use private bytes and return expiring copies. This verifies device and
 * canonical original bootstrap context without a live signer or lease. It does NOT prove a
 * Store phase, receipt, root frontier, complete namespace provenance or erasure authority.
 * An authenticated whole-image audit must still cover every physical Store cell and key. */
export async function withDeviceSetupRemovalMaterial<T>(args: Args<T>): Promise<T> {
  const check = args.check; check.call(args);
  const result = await materialOwned(args, () => check.call(args)); result.finalCheck(); check.call(args); return result.value;
}
type DiscoveredArgs<T> = Omit<Args<T>, 'expected'> & {
  expected: Omit<Context, 'reservation'>;
  /** The SAME captured-image semantic byte budget, charged before hint parsing. */
  charge(bytes: number): void;
};
/** Read-only original-reference discovery. The protected value supplies only a
 * selector: full canonical bootstrap capture still independently verifies the
 * actual profile/person/device context before any material leaves this owner. */
export async function withDiscoveredDeviceSetupRemovalMaterial<T>(args: DiscoveredArgs<T>): Promise<T> {
  const check = args.check; check.call(args);
  const result = await materialOwned(args, () => check.call(args), true); result.finalCheck(); check.call(args); return result.value;
}
async function materialOwned<T>(args: Args<T> | DiscoveredArgs<T>, logical: () => void, discover = false): Promise<{ value: T; finalCheck(): void }> {
  let failed = false, failure: unknown, active = true, opened = 0, reads = 0; let result!: T;
  const owned = new Set<Uint8Array>(), cache = new Map<string, Uint8Array>(), scope = new OpeningScope(), vault = createMetaVault(null, null);
  const latch = (error: unknown): unknown => { if (!failed) { failed = true; failure = error; } return failure; };
  const finalCheck = (): void => { if (failed) throw failure; try { logical(); } catch (error) { throw latch(error); } };
  const current = (): void => { finalCheck(); if (!active) throw latch(new DeviceSetupRemovalMaterialHeld('retired')); };
  const keep = (raw: Uint8Array, charge = true): Uint8Array => {
    // Adopt actual returned bytes before logical guards, including cancelled acquisitions.
    owned.add(raw); current(); const size = length.call(raw) as number;
    if (offset.call(raw) !== 0 || span.call(buffer.call(raw)) !== size) held('invalid-value');
    if (size > DEVICE_SETUP_OPEN_MAX_BYTES - opened) held('scope-too-large'); if (charge) opened += size; return raw;
  };
  const copy = (raw: Uint8Array): Uint8Array => { current(); const size = length.call(raw) as number; if (size > DEVICE_SETUP_OPEN_MAX_BYTES - opened) held('scope-too-large'); const value = new Uint8Array(size); owned.add(value); set.call(value, raw); opened += size; current(); return value; };
  const keys: KeyStore = Object.freeze({
    get(name: string): Promise<Uint8Array | null> {
      try {
        current(); if (typeof name !== 'string' || !namesOf(name)) held('unknown-key'); if (++reads > 8192) held('scope-too-large');
        const value = cache.get(name); return Promise.resolve(value ? copy(value) : null);
      } catch (error) { const rejected = Promise.reject(latch(error)); void rejected.catch(() => {}); return rejected; }
    },
    put(): Promise<void> { const rejected = Promise.reject(latch(new DeviceSetupRemovalMaterialHeld('readonly'))); void rejected.catch(() => {}); return rejected; },
    delete(): Promise<void> { const rejected = Promise.reject(latch(new DeviceSetupRemovalMaterialHeld('readonly'))); void rejected.catch(() => {}); return rejected; },
  });
  const text = (raw: Uint8Array): string => {
    current(); const value = new TextDecoder('utf-8', { fatal: true }).decode(raw), encoded = utf8(value);
    try { if (!equalBytes(encoded, raw)) held('invalid-value'); current(); return value; } finally { fill.call(encoded, 0); }
  };
  try {
    current(); const expected = captureEpochConfig(args.expected, current) as Context; current();
    if (!expected || typeof expected !== 'object' || Array.isArray(expected) || Object.keys(expected).length !== (discover ? 3 : 4)
      || !(discover ? ['profile'] : ['profile', 'reservation']).every(field => { const value = expected[field as keyof Context]; return typeof value === 'string' && value.length === 32 && HEX32.test(value); })
      || !['person', 'device'].every(field => { const value = expected[field as keyof Context]; return typeof value === 'string' && value.length === 64 && HEX64.test(value); }) || expected.person === expected.device) held('invalid-context');
    const names = captureNames(args.names, current); current();
    if (!['device', 'signer', DEVICE_SETUP_TARGET_BOOTSTRAP_KEY].every(name => names.includes(name))) held('invalid-context');
    const source = args.source; current(); const work = args.work; current(); if (typeof work !== 'function') held('invalid-context');
    for (const name of names) {
      current(); const get = source.get; current(); const raw = await get.call(source, name);
      if (raw instanceof Uint8Array) keep(raw, false); else { current(); held('invalid-value'); }
      const captured = copy(raw); fill.call(raw, 0); current(); cache.set(name, captured);
    }
    const indexes = new Map<string, ReadonlySet<string>>();
    const rootIndexes: { readonly vault: string; readonly fingerprints: readonly string[] }[] = [];
    for (const [name, raw] of cache) {
      current();
      if ((name === 'meta' || name.startsWith('root:')) && length.call(raw) !== 32) held('invalid-value');
      if (name.startsWith('root:') && rootFingerprint(toHex(raw)) !== name.slice(38)) held('invalid-value');
      if (name.startsWith('roots:')) {
        if (length.call(raw) > 65536) held('scope-too-large'); const wire = text(raw), value: unknown = JSON.parse(wire);
        if (!Array.isArray(value) || value.length > 16384 || !value.every(fp => typeof fp === 'string' && fp.length === 64 && HEX64.test(fp)) || JSON.stringify(value) !== wire) held('invalid-value');
        const fingerprints = Object.freeze((value as string[]).slice()); current();
        indexes.set(name.slice(6), new Set(fingerprints));
        rootIndexes.push(Object.freeze({ vault: name.slice(6), fingerprints }));
      }
    }
    for (const name of names) if (name.startsWith('root:')) {
      current(); if (!indexes.get(name.slice(5, 37))?.has(name.slice(38))) held('invalid-value');
    }
    // The one reader of `signer`, over the bytes already captured and charged. A session value is optional here: a target made before the signing session key has none, and is removed like any other.
    let connection: SignerConnection;
    try {
      connection = await readSignerConnection({ get(name) { current(); const value = cache.get(name); if (!value) return Promise.resolve(null); const peek = new Uint8Array(length.call(value) as number); owned.add(peek); set.call(peek, value); return Promise.resolve(peek); } });
    } catch (error) { if ((error as { name?: unknown } | null)?.name === 'Corrupt') held('invalid-value'); throw error; }
    if (connection.kind === 'connected') keep(connection.client.secretKey, false); current();
    if (connection.kind === 'none') held('invalid-value');
    const device = await readDeviceKey(keys); if (device) keep(device.secretKey); current(); if (!device || device.pubkey !== expected.device) held('invalid-value');
    const codec = createDeviceSetupMetadata({ device, person: expected.person, vault, scope, check: current });
    const raw = cache.get(DEVICE_SETUP_TARGET_BOOTSTRAP_KEY)!;
    let context = expected;
    if (discover) {
      // These bytes are already owned/captured. Do not perform a second native
      // read, and charge the shared image budget BEFORE decoding/parsing a hint.
      const size = length.call(raw) as number;
      if (size > DEVICE_SETUP_OPEN_MAX_BYTES - opened) held('scope-too-large');
      const charge = (args as DiscoveredArgs<T>).charge; current(); charge.call(args, size); current(); opened += size;
      const hint: unknown = JSON.parse(text(raw)); current();
      if (!hint || typeof hint !== 'object' || Array.isArray(hint)) held('invalid-context');
      const reservation = (hint as Record<string, unknown>).reservation;
      if (typeof reservation !== 'string' || reservation.length !== 32 || !HEX32.test(reservation)) held('invalid-context');
      context = { ...expected, reservation };
    }
    const bootstrap = captureDeviceSetupTargetBootstrap({ raw, expected: context, codec, check: current }); current();
    const bootstrapSha256 = toHex(sha256(raw)); current(); const meta = cache.get('meta');
    const material = Object.freeze({ device: Object.freeze(device), bootstrap, bootstrapSha256, names: Object.freeze(names), keys, metaKey: meta ? copy(meta) : null,
      rootIndexes: Object.freeze(rootIndexes), check: current });
    result = await work.call(args, material); current();
  } catch (error) { latch(error); }
  finally {
    active = false;
    try { scope.cancel(); vault.wipe(); } catch (error) { latch(error); }
    for (const raw of owned) { try { fill.call(raw, 0); } catch (error) { latch(error); } }
    cache.clear(); owned.clear();
  }
  finalCheck(); return { value: result, finalCheck };
}
