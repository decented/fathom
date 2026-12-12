import type { KeyStore } from '../../core/ports';
import type { FreshDeviceSetupKeyScope } from './keystore';
import type { GraceSlot, StringSlots } from './keystore-storage';
import { probeDeviceSetupKeyNamespace, type NamespaceStringKeys } from './device-setup-key-namespace';

export class DeviceSetupKeyCollision extends Error {
  constructor() { super('Device setup key namespace already exists'); this.name = 'DeviceSetupKeyCollision'; }
}
interface FreshKeyOwner extends KeyStore {
  profileId: string; idb: IDBFactory; strings: StringSlots; graceSlot: GraceSlot;
  check(): void; empty(): boolean; claim(): void; setup(): Promise<void>; drop(): void; destroy(): Promise<void>;
}
function retired(): never { throw new Error('Device setup key scope retired'); }
const wipe = (bytes: Uint8Array): void => { Uint8Array.prototype.fill.call(bytes, 0); };
const byteLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!;

/** Called only while the actual instance queue and profile Web Lock are held. No repair path.
 * A callback's exact physical promise owns preserve; cancellation cannot race that promise.
 * Other physical work started by the callback must be directly awaited by the callback itself. */
export async function withFreshDeviceSetupKey<T>(work: (scope: FreshDeviceSetupKeyScope) => Promise<T>, owner: FreshKeyOwner): Promise<T> {
  let admitted = false, preserved = false, active = false, failed = false, failure: unknown;
  let value!: T;
  const pending = new Set<Promise<unknown>>(), reads = new Set<Uint8Array>();
  const fail = (error: unknown): void => { if (!failed) { failed = true; failure = error; } };
  function current(): void { if (!active) retired(); if (failed) throw failure; owner.check(); if (!active) retired(); }
  function track<R>(run: () => Promise<R>): Promise<R> {
    // Register before any provider, including synchronous provider reentry.
    let resolve!: (value: R) => void, reject!: (error: unknown) => void;
    const operation = new Promise<R>((yes, no) => { resolve = yes; reject = no; });
    pending.add(operation);
    void operation.then(() => pending.delete(operation), error => { fail(error); pending.delete(operation); });
    try { current(); run().then(resolve, reject); } catch (error) { reject(error); }
    return operation;
  }
  const scope: FreshDeviceSetupKeyScope = Object.freeze({
    get(name: string) {
      return track(async () => {
        const bytes = await owner.get(name);
        if (bytes !== null) reads.add(bytes);
        try { current(); return bytes; } catch (error) { if (bytes !== null) wipe(bytes); throw error; }
      });
    },
    put(name: string, bytes: Uint8Array) {
      return track(async () => {
        if (!(bytes instanceof Uint8Array)) throw new TypeError('Expected key bytes');
        const copy = new Uint8Array(byteLength.call(bytes) as number); Uint8Array.prototype.set.call(copy, bytes);
        try { await owner.put(name, copy); current(); } finally { wipe(copy); }
      });
    },
    delete(name: string) { return track(async () => { await owner.delete(name); current(); }); },
    // Deliberately does not call owner.check: actual registry commit wins over logical cancellation.
    preserve() { if (!active || !admitted) retired(); preserved = true; },
  });
  try {
    owner.check();
    if (!owner.empty()) throw new DeviceSetupKeyCollision();
    const strings = owner.strings as StringSlots & NamespaceStringKeys;
    if (typeof strings.key !== 'function') throw new TypeError('Device setup requires actual namespace enumeration');
    if (await probeDeviceSetupKeyNamespace({ factory: owner.idb, keyRange: IDBKeyRange, profile: owner.profileId, strings }) !== 'absent') throw new DeviceSetupKeyCollision();
    owner.check();
    if (await owner.graceSlot.get() !== null) throw new DeviceSetupKeyCollision();
    owner.check();
    if (!owner.empty()) throw new DeviceSetupKeyCollision();
    // Own all partial setup effects even if setup rejects after durable mutation.
    admitted = true; owner.claim(); owner.check();
    await owner.setup(); owner.check();
    active = true;
    try { value = await work(scope); } finally { active = false; }
  } catch (error) { fail(error); }
  finally {
    active = false;
    // No abort-race facade: every dispatched key operation physically settles first.
    while (pending.size) await Promise.allSettled([...pending]);
    for (const bytes of reads) wipe(bytes); reads.clear();
    if (admitted) {
      try {
        if (!failed) { try { owner.check(); } catch (error) { fail(error); } }
        if (!preserved) await owner.destroy();
      } catch (error) {
        if (failed) failure = new AggregateError([failure, error], 'Device setup key cleanup failed');
        else fail(error);
      } finally { owner.drop(); }
    }
  }
  if (failed) throw failure;
  return value;
}
