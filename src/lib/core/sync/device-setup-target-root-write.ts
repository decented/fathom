import { equalBytes, HEX64, utf8 } from '../bytes';
import { rootKeyName, rootsIndexName } from '../keys/keyring';
import { OpeningScope } from '../opening';
import type { KeyStore } from '../ports';
import { DeviceSetupProtectedRead } from './device-setup-protected-read';
import type { DeviceSetupReads } from './device-setup-store';
import { captureDeviceSetupTargetRoots, inspectDeviceSetupTargetRootOverlap, type DeviceSetupTargetRoot } from './device-setup-target-overlap';

export interface DeviceSetupTargetRootPrefixAdmission {
  /** Permanently read-only actual scope. Its complete callback/read work retires before writes. */
  inspect(scope: KeyStore): Promise<readonly DeviceSetupTargetRoot[]>;
  reads: DeviceSetupReads; scope: OpeningScope; check(): void;
}

export class DeviceSetupTargetRootWriteHeld extends Error {
  constructor(readonly cause: unknown, readonly attemptedWrites: number, readonly acknowledgedWrites: number) { super('Target root prefix write is held'); }
}
class RootPrefixChanged extends Error { constructor() { super('Protected root prefix changed'); } }
const byteLength = (bytes: Uint8Array): number => Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!.call(bytes) as number;

/** Already-authorized protected prefix only, never authority from a supplied manifest.
 * Caller must first prove the COMPLETE frontier and own its durable installing journal,
 * actual native writer and actual generic key scope through this entire promise.
 * A rejected put ends this invocation; the caller must retire that actual key scope and
 * inspect a fresh enforced read-only scope to classify effects. No same-scope retry/rollback.
 * A successful acknowledgement is a physical put, not ordinary-ready/completion authority. */
export async function writeDeviceSetupTargetRootPrefix(args: {
  frontier: readonly DeviceSetupTargetRoot[]; keyStore: KeyStore; reads: DeviceSetupReads;
  scope: OpeningScope; check(): void;
}) {
  const resources = new OpeningScope(); let attemptedWrites = 0, acknowledgedWrites = 0;
  const current = (): void => { args.scope.check(); args.check(); args.scope.check(); args.reads.check(); };
  let reader: DeviceSetupProtectedRead | null = null;
  let failed = false, failure: unknown;
  try {
    const roots = captureDeviceSetupTargetRoots(args.frontier, resources, current), store = args.keyStore; current();
    const put = store.put; current();
    reader = new DeviceSetupProtectedRead({ source: store, reads: args.reads, scope: args.scope, check: current });
    const presence = await inspectDeviceSetupTargetRootOverlap({ frontier: roots, reader, scope: args.scope, check: current }); current();
    const groups = new Map<string, string[]>();
    for (const root of roots) { let values = groups.get(root.vault); if (!values) groups.set(root.vault, values = []); values.push(root.fp); }
    const indexes: { name: string; before: Uint8Array | null; desired: Uint8Array }[] = [];
    let occurrences = 0;
    for (const [vault, fingerprints] of groups) {
      current(); const before = await reader.get(rootsIndexName(vault)); current();
      const held = new Set<string>();
      if (before !== null) {
        if (byteLength(before) > 65536) throw new RootPrefixChanged();
        const text = new TextDecoder('utf-8', { fatal: true }).decode(before), encoded = utf8(text);
        try { if (!equalBytes(encoded, before)) throw new RootPrefixChanged(); } finally { encoded.fill(0); }
        const list: unknown = JSON.parse(text); if (!Array.isArray(list)) throw new RootPrefixChanged();
        for (const fp of list) {
          current(); if (++occurrences > 16384 || typeof fp !== 'string' || !HEX64.test(fp) || !fingerprints.includes(fp)) throw new RootPrefixChanged(); held.add(fp);
        }
      }
      if (fingerprints.some(fp => held.has(fp) !== presence.find(row => row.vault === vault && row.fp === fp)!.indexed)) throw new RootPrefixChanged();
      if (fingerprints.every(fp => held.has(fp))) continue;
      // All unique entries were independently authorized and bounded before providers. An
      // installation may canonicalize duplicate index entries; no unique history is dropped.
      const desired = utf8(JSON.stringify([...fingerprints].sort())); resources.defer(() => { desired.fill(0); });
      indexes.push({ name: rootsIndexName(vault), before, desired });
    }
    // Every tuple and existing protected conflict was inspected before the first write.
    // Discoverability precedes every missing raw root, including all historical fingerprints.
    for (const index of indexes) {
      current(); const before = await reader.get(index.name); current();
      if ((before === null) !== (index.before === null) || before !== null && index.before !== null && !equalBytes(before, index.before)) throw new RootPrefixChanged();
      attemptedWrites++; await put.call(store, index.name, index.desired); acknowledgedWrites++; current();
    }
    for (const root of roots) {
      current(); const held = await reader.get(rootKeyName(root.vault, root.fp)); current();
      if (held !== null) { if (byteLength(held) !== 32 || !equalBytes(held, root.bytes)) throw new RootPrefixChanged(); continue; }
      attemptedWrites++; await put.call(store, rootKeyName(root.vault, root.fp), root.bytes); acknowledgedWrites++; current();
    }
    current();
  } catch (error) { failed = true; failure = error; }
  finally { resources.cancel(); await reader?.close(); await args.reads.drain(); }
  if (!failed) { try { current(); } catch (error) { failed = true; failure = error; } }
  if (failed) throw new DeviceSetupTargetRootWriteHeld(failure, attemptedWrites, acknowledgedWrites);
  return Object.freeze({ attemptedWrites, acknowledgedWrites });
}
