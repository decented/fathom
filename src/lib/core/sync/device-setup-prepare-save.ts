import type { VerifiedEvent } from '../events/event';
import type { DeviceKey } from '../events/fact-event';
import { deepFreeze } from '../bytes';
import { isPlainObject } from '../facts/content';
import type { Snapshot } from '../pipeline/rebuild';
import { prepareSaveMany, type SaveRequest, type SessionInternals } from '../pipeline/save';
import type { OpeningScope } from '../opening';
import { META, type Store } from '../store/store';
import { DEVICE_SETUP_OPEN_MAX_BYTES, DeviceSetupMetadataError } from './device-setup-metadata';
import type { DeviceSetupReads } from './device-setup-store';
import type { SessionWorkGuard } from './session-work-guard';
import { captureEpochConfig } from './epoch-fanout-metadata';
import { wireBytes } from './record-wrap';

function invalid(): never { throw new DeviceSetupMetadataError('invalid-local-state'); }
function byteLength(value: Uint8Array): number {
  return Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!.call(value) as number;
}
const wipe = (value: unknown): void => { if (value instanceof Uint8Array) Uint8Array.prototype.fill.call(value, 0); };

/** Canonical ordinary preparation, never persistence. The actual session must supply its
 * guarded buildSnapshot closure; wrapping the ordinary candidate closure misses its reads.
 * The native writer caller retains the unlinked resources through preparation/commit/drain. */
export async function prepareDeviceSetupSave(args: {
  requests: readonly SaveRequest[]; source: SessionInternals; rawStore: Store; reads: DeviceSetupReads;
  resources: OpeningScope;
  /** Scope/session authority only; this adapter checks its error latch before the shared meter. */
  check(): void;
  candidate(extra: readonly VerifiedEvent[], guard: SessionWorkGuard): Promise<Snapshot | null>;
}) {
  const { source, rawStore, reads, resources } = args;
  let failed = false, failure: unknown;
  const current = (): void => { resources.check(); args.check(); if (failed) throw failure; reads.check(); resources.check(); };
  current();
  // Source setup constructs only ordinary declaration/binding requests; it never imports a
  // caller's blobs or a presealed fact whose reads/effects could escape this exact preparation.
  const input = args.requests; current();
  if (!Array.isArray(input) || !input.length || input.length > 65) invalid();
  const count = input.length, requests: SaveRequest[] = [];
  for (let offset = 0; offset < count; offset++) {
    const property = Object.getOwnPropertyDescriptor(input, String(offset)); current();
    if (!property || !Object.hasOwn(property, 'value')) invalid();
    const request = captureEpochConfig(property.value, current);
    if (!isPlainObject(request) || Object.keys(request).some(name => !['vaultOwner', 'tierName', 'tierId', 'content'].includes(name))
      || typeof request.vaultOwner !== 'string' || typeof request.tierName !== 'string' || !isPlainObject(request.content)
      || request.content.type !== 'device' && request.content.type !== 'vault.config') invalid();
    requests.push(deepFreeze(request) as unknown as SaveRequest);
  }
  if (input.length !== count) invalid(); Object.freeze(requests);
  current();
  const ownBytes = (raw: unknown, size: number, borrowed = false): Uint8Array => {
    let owned: Uint8Array | null = null;
    try {
      current(); if (!(raw instanceof Uint8Array) || byteLength(raw) !== size) invalid();
      owned = new Uint8Array(raw); resources.defer(() => wipe(owned)); current(); if (owned.length !== size) invalid(); return owned;
    } catch (error) { wipe(owned); throw error; }
    finally { if (!borrowed) wipe(raw); }
  };
  const refused = (error: unknown): never => { if (!failed) { failed = true; failure = error; } throw failure; };
  const track = <T>(start: () => Promise<T>): Promise<T> => {
    // The ordinary loader tolerates missing-key provider failures. Setup must preserve the
    // first actual failure even if that tolerant path catches it and attempts another read.
    try {
      return reads.acquire(async () => {
        const value = await start();
        if (!(value instanceof Uint8Array)) { current(); return value; }
        let owned: Uint8Array | null = null;
        try {
          current(); const length = byteLength(value); reads.charge(length);
          owned = new Uint8Array(length); Uint8Array.prototype.set.call(owned, value); current();
          if (byteLength(value) !== length || byteLength(owned) !== length) invalid();
          const result = owned; owned = null; return result as T;
        } finally { try { wipe(value); } finally { wipe(owned); } }
      }, resources, wipe).catch(refused);
    } catch (error) { return refused(error); }
  };
  const guard: SessionWorkGuard = {
    scope: resources, assertCurrent: current,
    trackRead: track,
    async trackKeyRead(start) {
      const normalized = await track(start); let handed: Uint8Array | null = null;
      try {
        current(); if (normalized === null) return null;
        if (!(normalized instanceof Uint8Array)) invalid();
        const length = byteLength(normalized); handed = new Uint8Array(length); Uint8Array.prototype.set.call(handed, normalized); current();
        const result = handed; handed = null; return result;
      } catch (error) { return refused(error); }
      finally { try { wipe(normalized); } finally { wipe(handed); } }
    },
    // A copy: it starts from the signatures this step has checked, and the session keeps what it holds only if it adopts the save.
    caches: { verify: new Set(reads.verified), open: new Map() },
  };
  resources.defer(() => { guard.caches!.verify.clear(); guard.caches!.open.clear(); });
  // All actual method lookup occurs inside the counted operation, below any sealed facade.
  const countedStore: Store = new Proxy(rawStore, {
    get(_target, property) {
      if (property === 'meta') return async (name: string) => {
        current(); if (name !== META.counter && name !== META.highWater && name !== META.latestRelaySec) invalid();
        const value = await track(() => { const method = rawStore.meta; current(); return method.call(rawStore, name); }); current();
        if (value !== null) {
          if (typeof value !== 'string') invalid();
          if (value.length > DEVICE_SETUP_OPEN_MAX_BYTES) throw new DeviceSetupMetadataError('scope-too-large');
          reads.charge(wireBytes(value));
        } return value;
      };
      if (property === 'readAll') return () => track(() => { const method = rawStore.readAll; current(); return method.call(rawStore); });
      // No mutation or unaccounted future pipeline read is a preparation capability.
      return () => invalid();
    },
  });
  const preparedSource: SessionInternals = {
    store: countedStore,
    get device(): DeviceKey {
      current(); const value = source.device; current(); const pubkey = value.pubkey; current(); const secret = value.secretKey; current();
      return { pubkey, secretKey: ownBytes(secret, 32, true) };
    },
    clock: { nowSeconds() { current(); const clock = source.clock; current(); const method = clock.nowSeconds; current(); const value = method.call(clock); current(); return value; } },
    rng: { bytes(size) {
      current(); const rng = source.rng; current(); const method = rng.bytes; current(); const raw = method.call(rng, size);
      return ownBytes(raw, size);
    } },
    get writable() { current(); const value = source.writable; current(); return value; },
    mode() { current(); const method = source.mode; current(); const value = method.call(source); current(); return value; },
    snapshot() { current(); const method = source.snapshot; current(); const value = method.call(source); current(); return value; },
    writeTier(owner, name, id) {
      current(); const method = source.writeTier; current(); const value = method.call(source, owner, name, id);
      // Adopt an actual returned key before a cancelling callback/check can lose it.
      let raw: unknown;
      try {
        if (value === null) { current(); return null; }
        raw = value.key; current(); const tierId = value.tierId; current(); const epochId = value.epochId; current();
        return { tierId, epochId, key: ownBytes(raw, 32) };
      } finally { wipe(raw); }
    },
    candidate: async extra => { current(); const method = args.candidate; current(); const value = await method.call(args, extra, guard); current(); return value; },
    ownDeletedCounters: async () => {
      const rows = await track(() => { const method = rawStore.deletedRows; current(); const device = preparedSource.device;
        return method.call(rawStore, device.pubkey); }); current();
      return rows.flatMap(row => row.c === null ? [] : [row.c]);
    },
  };
  const prepared = await prepareSaveMany(requests, preparedSource); current(); return prepared.ok ? { ...prepared, guard } : prepared;
}
