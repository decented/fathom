import { createMetaVault, DEVICE_SETUP_META_PREFIX } from '../core/keys/meta-seal';
import type { VerifyCache } from '../core/events/event';
import { OpeningScope } from '../core/opening';
import type { KeyStore } from '../core/ports';
import { META } from '../core/store/store';
import { createDeviceSetupMetadata } from '../core/sync/device-setup-metadata';
import { DeviceSetupProtectedRead } from '../core/sync/device-setup-protected-read';
import { captureDeviceSetupRemovalPhase, type DeviceSetupRemovalPhase } from '../core/sync/device-setup-removal-phase';
import { DEVICE_SETUP_IMAGE_LIMITS, DeviceSetupReads, loadDeviceSetupMetadata, type DeviceSetupStoredMetadata } from '../core/sync/device-setup-store';
import { wireBytes } from '../core/sync/record-wrap';
import { deviceSetupRemovalImageDigest, type DeviceSetupRemovalImage } from '../platform/idb/device-setup-removal-image';
import { withDeviceSetupRemovalMaterial, withDiscoveredDeviceSetupRemovalMaterial, type DeviceSetupRemovalMaterial } from './device-setup-removal-material';

export class DeviceSetupRemovalCaptureHeld extends Error {
  constructor(readonly reason: 'invalid-context' | 'meta-required' | 'retired') { super('Device setup removal capture: ' + reason); }
}
function held(reason: DeviceSetupRemovalCaptureHeld['reason']): never { throw new DeviceSetupRemovalCaptureHeld(reason); }
const floors = [META.anchor, META.counter, META.familyId, META.highWater, META.records, META.mode, META.metaLock];
export interface DeviceSetupRemovalCapture {
  readonly image: DeviceSetupRemovalImage;
  readonly imageSha256: string;
  readonly material: DeviceSetupRemovalMaterial;
  readonly phase: DeviceSetupRemovalPhase;
  /** Read-only saved clock floor from the SAME authenticated loaded index.
   * Data only: callers still independently prove their phase and live lease. */
  readonly highWater: number;
  /** Admit a further captured cell before its independent semantic audit. */
  visit(): Promise<void>;
  /** Further row/carrier plaintext belongs to this SAME invocation's byte budget. */
  charge(bytes: number): void;
  /** Signature checks this operation has passed (`DeviceSetupReads.verified`). */
  readonly verified: VerifyCache;
  check(): void;
}
interface Args<T> {
  image: DeviceSetupRemovalImage; source: KeyStore; names: readonly string[];
  expected: { profile: string; reservation: string; person: string; device: string };
  check(): void; work(capture: DeviceSetupRemovalCapture): Promise<T>;
}

/** Prepare one genuine immutable native image and its original protected material under
 * ONE combined semantic key/Store read+byte budget. No native reread or ordinary opening.
 * This checks sealed namespace/phase integrity ONLY. Every physical row, carrier, barrier,
 * root and family ownership still needs an independent audit before a removal mutation.
 * Caller retains the actual profile/Store writers and SAME native key-image owner. */
export async function withDeviceSetupRemovalCapture<T>(args: Args<T>): Promise<T> {
  const check = args.check; check.call(args);
  const result = await captureOwned(args, () => check.call(args)); result.finalCheck(); check.call(args); return result.value;
}
type DiscoveredArgs<T> = Omit<Args<T>, 'expected'> & { expected: Omit<Args<T>['expected'], 'reservation'> };
/** Same native image, material and semantic budget as ordinary captured-image
 * authentication; discovers only the original protected reference. No extra
 * native bootstrap read, writer, phase or mutation authority escapes. */
export async function withDiscoveredDeviceSetupRemovalCapture<T>(args: DiscoveredArgs<T>): Promise<T> {
  const check = args.check; check.call(args);
  const result = await captureOwned(args, () => check.call(args), true); result.finalCheck(); check.call(args); return result.value;
}
async function captureOwned<T>(args: Args<T> | DiscoveredArgs<T>, logical: () => void, discover = false): Promise<{ value: T; finalCheck(): void }> {
  let failed = false, failure: unknown, active = true, result!: T;
  const scope = new OpeningScope();
  let reads: DeviceSetupReads | null = null, rows: DeviceSetupReads | null = null, reader: DeviceSetupProtectedRead | null = null;
  const visits = new Set<Promise<void>>();
  const latch = (error: unknown): unknown => { if (!failed) { failed = true; failure = error; } return failure; };
  const finalCheck = (): void => { if (failed) throw failure; try { logical(); } catch (error) { throw latch(error); } };
  const current = (): void => { finalCheck(); if (!active) throw latch(new DeviceSetupRemovalCaptureHeld('retired')); scope.check(); };
  try {
    current(); const image = args.image; current();
    // The digest routine requires the private native collector brand before traversing.
    const imageSha256 = deviceSetupRemovalImageDigest(image, current); current();
    const source = args.source; current(); const names = args.names; current(); const expected = args.expected; current(); const work = args.work; current();
    if (typeof work !== 'function') held('invalid-context');
    const metadata = new Map<string, string>();
    for (const cell of image.stores.meta!) { current(); if (typeof cell.key !== 'string' || typeof cell.value !== 'string') held('invalid-context'); metadata.set(cell.key, cell.value); }
    const setupNames = Object.freeze([...metadata.keys()].filter(name => name.startsWith(DEVICE_SETUP_META_PREFIX)).sort());
    reads = new DeviceSetupReads({
      async meta(name) { current(); return metadata.get(name) ?? null; },
      async metaNames(prefix, limit) {
        current(); if (prefix !== DEVICE_SETUP_META_PREFIX || !Number.isSafeInteger(limit) || limit < 0 || limit > 8192) held('invalid-context');
        return { names: setupNames.slice(0, limit), more: setupNames.length > limit };
      },
    }, scope, current);
    const budget = reads;
    // Reading every row of the image is counted apart: keys and journals keep the ordinary allowance whatever the image holds.
    const imageBudget = rows = new DeviceSetupReads({ async meta() { return held('invalid-context'); }, async metaNames() { return held('invalid-context'); } }, scope, current, DEVICE_SETUP_IMAGE_LIMITS);
    const chargeRow = (bytes: number): void => { try { current(); imageBudget.charge(bytes); current(); } catch (error) { throw latch(error); } };
    reader = new DeviceSetupProtectedRead({ source, reads: budget, scope, check: current });
    const charge = (bytes: number): void => { try { current(); budget.charge(bytes); current(); } catch (error) { throw latch(error); } };
    const visit = (): Promise<void> => {
      try {
        current(); const pending = imageBudget.read(current).catch(error => { throw latch(error); }).finally(() => { visits.delete(pending); });
        visits.add(pending); void pending.catch(() => {}); return pending;
      } catch (error) { const rejected = Promise.reject<void>(latch(error)); void rejected.catch(() => {}); return rejected; }
    };
    const drain = async (): Promise<void> => { while (visits.size) await Promise.allSettled([...visits]); await imageBudget.drain(); await budget.drain(); };
    const prepareMaterial = <V>(work: (material: DeviceSetupRemovalMaterial) => Promise<V>): Promise<V> => {
      const base = { source: reader!, names, check: current, work };
      return discover ? withDiscoveredDeviceSetupRemovalMaterial({ ...base, expected: expected as DiscoveredArgs<T>['expected'], charge })
        : withDeviceSetupRemovalMaterial({ ...base, expected: expected as Args<T>['expected'] });
    };
    result = await prepareMaterial(async material => {
      let vault: ReturnType<typeof createMetaVault> | null = null, stored: DeviceSetupStoredMetadata | null = null;
      try {
        current(); if (image.device !== material.device.pubkey) held('invalid-context');
        if (material.metaKey === null) held('meta-required');
        vault = createMetaVault(material.metaKey, null);
        const codec = createDeviceSetupMetadata({ device: material.device, person: material.bootstrap.journal.person, vault, scope, check: current });
        stored = await loadDeviceSetupMetadata(budget, codec); current();
        const ordinary: Record<string, string> = Object.create(null);
        for (const name of floors) {
          current(); const value = await budget.read(() => metadata.get(name)); current();
          // Ciphertext is a conservative bound on the plaintext opened by floor checks.
          // Charge it BEFORE those opens, against the key+sealed-namespace counter.
          if (value !== undefined) { charge(wireBytes(name) + wireBytes(value)); ordinary[name] = value; }
        }
        const phase = captureDeviceSetupRemovalPhase({ bootstrap: material.bootstrap, stored, codec, floors: ordinary, device: material.device, metaKey: material.metaKey, check: current });
        current(); const value = await work.call(args, Object.freeze({ image, imageSha256, material, phase, highWater: stored.index.highWater, visit, charge: chargeRow, verified: imageBudget.verified, check: current }));
        await drain(); current(); budget.check(); imageBudget.check(); reader!.check(); return value;
      } catch (error) { throw latch(error); }
      finally {
        try { await drain(); } catch (error) { latch(error); }
        // Loaded proof bytes do not outlive the same callback as device/meta material.
        if (stored) for (const entry of stored.journals) for (const bytes of entry.proofs.values()) { try { Uint8Array.prototype.fill.call(bytes, 0); } catch (error) { latch(error); } }
        try { vault?.wipe(); } catch (error) { latch(error); }
      }
    });
    current();
  } catch (error) { latch(error); }
  finally {
    active = false;
    try { await reader?.close(); } catch (error) { latch(error); }
    try { await rows?.drain(); } catch (error) { latch(error); }
    try { await reads?.drain(); } catch (error) { latch(error); }
    try { scope.cancel(); } catch (error) { latch(error); }
  }
  finalCheck(); return { value: result, finalCheck };
}
