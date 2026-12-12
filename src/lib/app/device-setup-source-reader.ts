import { HEX32, HEX64 } from '../core/bytes';
import { OpeningScope, openingAborted } from '../core/opening';
import { cryptoRng, type Clock, type Held, type Locks } from '../core/ports';
import { openFathom, type Fathom } from '../core/session';
import { dbName } from '../core/store/store';
import { captureEpochConfig } from '../core/sync/epoch-fanout-metadata';
import type { IssueDeviceSetupSourceOptions, ReadDeviceSetupSourcePacketResult } from '../core/sync/device-setup-source-types';
import { withNativeDeviceSetupSourceKey } from '../platform/browser/device-setup-source-key';
import type { StringSlots } from '../platform/browser/keystore-storage';
import { withNativeDeviceSetupSourceStore } from '../platform/idb/device-setup-source-store';
import { DEVICE_DB_NAME } from '../platform/browser/device-db';
import { browserEndpointCodec } from '../platform/browser/sync-endpoint';
import { buildDeviceSetupIndexWires } from '../core/sync/device-setup-index';
import type { DeviceKey } from '../core/events/fact-event';
import { readDeviceKey, writerLockName } from './key-names';
import type { DeviceSetupSourceTransferPorts } from './device-setup-source-transfer';

export interface DeviceSetupNativeSourceReaderPorts {
  readonly factory: IDBFactory; readonly strings: StringSlots;
  readonly locks: Locks; readonly clock: Clock;
}
export interface DeviceSetupNativeSourceIdentity { readonly profile: string; readonly person: string; readonly device: string }
export class DeviceSetupNativeSourceReaderHeld extends Error {
  constructor(readonly reason: 'invalid-options' | 'invalid-context' | 'busy' | 'closed' | 'unsupported-profile' | 'profile-changed' | 'write-required' | 'invalid-lock' | 'incomplete') {
    super('Native source reader: ' + reason);
  }
}
function held(reason: DeviceSetupNativeSourceReaderHeld['reason']): never { throw new DeviceSetupNativeSourceReaderHeld(reason); }
const aborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;
const add = EventTarget.prototype.addEventListener, remove = EventTarget.prototype.removeEventListener;
function data(value: unknown, names: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) held('invalid-context');
  const keys = Reflect.ownKeys(value); if (keys.length !== names.length || keys.some(name => typeof name !== 'string' || !names.includes(name))) held('invalid-context');
  const owned: Record<string, unknown> = Object.create(null);
  for (const name of names) { const field = Object.getOwnPropertyDescriptor(value, name); if (!field || !Object.hasOwn(field, 'value')) held('invalid-context'); owned[name] = field.value; }
  return owned;
}

/** Fixed native factory only. Construction and open are inert; each reader's
 * explicit read owns an independent complete actual Core proof and ALL native
 * retirement before returning data. No caller Snapshot/proof/backend or old
 * ordinary Core can replace the exact current native profile/Store/key image. */
export function createDeviceSetupNativeSourceReaderFactory(supplied: DeviceSetupNativeSourceReaderPorts,
  selected: DeviceSetupNativeSourceIdentity): DeviceSetupSourceTransferPorts['open'] {
  const ports = Object.freeze(data(supplied, ['factory', 'strings', 'locks', 'clock'])) as unknown as Readonly<DeviceSetupNativeSourceReaderPorts>;
  const copied = data(selected, ['profile', 'person', 'device']);
  if (typeof copied.profile !== 'string' || !HEX32.test(copied.profile) || typeof copied.person !== 'string' || !HEX64.test(copied.person)
    || typeof copied.device !== 'string' || !HEX64.test(copied.device) || copied.person === copied.device) held('invalid-context');
  const context: Readonly<DeviceSetupNativeSourceIdentity> = Object.freeze({ profile: copied.profile, person: copied.person, device: copied.device });
  return async function (this: void, input) {
    const option = data(input, ['signal']), signal = option.signal as AbortSignal;
    aborted.call(signal);
    const scope = new OpeningScope(), observation = observeNativeSource(ports);
    const ownedPorts = Object.freeze({ ...ports, factory: observation.factory, locks: observation.locks });
    let closed = false, running: Promise<ReadDeviceSetupSourcePacketResult> | null = null, closing: Promise<void> | null = null;
    let cleanupFailed = false, cleanupFailure: unknown, uncertain = false, uncertainty: unknown;
    const cleanup = (error: unknown): void => { if (!cleanupFailed) { cleanupFailed = true; cleanupFailure = error; } };
    const unproved = (error: unknown): void => { if (!uncertain) { uncertain = true; uncertainty = error; } };
    const check = (): void => { if (closed || aborted.call(signal)) throw openingAborted(); scope.check(); if (cleanupFailed) throw cleanupFailure; };
    const stop = (): void => { if (aborted.call(signal)) scope.cancel(); };
    add.call(signal, 'abort', stop); stop();
    return Object.freeze({
      readDeviceSetupSourcePacket(fact: string, options: IssueDeviceSetupSourceOptions = {}) {
        if (closed) return Promise.reject(new DeviceSetupNativeSourceReaderHeld('closed'));
        if (running) return Promise.reject(new DeviceSetupNativeSourceReaderHeld('busy'));
        let child: AbortSignal | undefined;
        const callerStop = (): void => { if (child !== undefined && aborted.call(child)) scope.cancel(); };
        const current = (): void => { check(); if (child !== undefined && aborted.call(child)) throw openingAborted(); };
        const actual = Promise.resolve().then(async () => {
          try {
            current(); if (typeof fact !== 'string' || !HEX64.test(fact) || !options || typeof options !== 'object' || Array.isArray(options)) held('invalid-options');
            const names = Reflect.ownKeys(options); current(); if (names.some(name => name !== 'signal')) held('invalid-options');
            child = options.signal; current(); if (child !== undefined) { add.call(child, 'abort', callerStop); callerStop(); current(); }
            let failed = false, failure: unknown, result: ReadDeviceSetupSourcePacketResult | null = null;
            try { result = await readNative(ownedPorts, context, fact, { scope, check: current, cleanup, unproved, nativeDrained: observation.nativeDrained }); }
            catch (error) { failed = true; failure = error; }
            try { await observation.drained(); } catch (error) { cleanup(error); if (!failed) { failed = true; failure = error; } }
            if (!cleanupFailed && scope.signal.aborted && isNativeAbort(uncertainty)) uncertain = false;
            if (failed) throw failure; if (!result) held('incomplete'); return result;
          } finally {
            if (child !== undefined) { try { remove.call(child, 'abort', callerStop); } catch (error) { cleanup(error); } }
          }
        }).then(value => { current(); return value; });
        running = actual; void actual.then(() => { if (running === actual) running = null; }, () => { if (running === actual) running = null; }); return actual;
      },
      close(): Promise<void> {
        if (closing) return closing;
        let yes!: () => void, no!: (error: unknown) => void;
        closing = new Promise<void>((resolve, reject) => { yes = resolve; no = reject; }); void closing.catch(() => {});
        closed = true; const actual = running;
        try { scope.cancel(); } catch (error) { cleanup(error); }
        void (async () => {
          await actual?.then(() => {}, () => {});
          try { await scope.retired(); } catch (error) { cleanup(error); }
          try { await observation.drained(); } catch (error) { cleanup(error); }
          try { remove.call(signal, 'abort', stop); } catch (error) { cleanup(error); }
          if (cleanupFailed) throw cleanupFailure; if (uncertain) throw uncertainty;
        })().then(yes, no); return closing;
      },
    });
  };
}

async function readNative(ports: Readonly<DeviceSetupNativeSourceReaderPorts>, context: Readonly<DeviceSetupNativeSourceIdentity>, fact: string,
  control: { scope: OpeningScope; check(): void; cleanup(error: unknown): void; unproved(error: unknown): void; nativeDrained(): Promise<void> }): Promise<ReadDeviceSetupSourcePacketResult> {
  let failed = false, failure: unknown, lease: Held | null = null, result: ReadDeviceSetupSourcePacketResult | null = null;
  const latch = (error: unknown): void => { if (!failed) { failed = true; failure = error; } };
  const check = (): void => { if (failed) throw failure; control.check(); control.scope.check(); };
  const registry = async (): Promise<string> => {
    check(); const raw = await readNativeProfile(ports.factory, context.profile, check); check(); if (raw === undefined || raw === null) held('profile-changed');
    const row = captureEpochConfig(raw, check); check();
    if (!row || typeof row !== 'object' || Array.isArray(row)) held('profile-changed');
    const current = row as Record<string, unknown>;
    if (current.id !== context.profile || current.person !== context.person || current.device !== context.device || Object.hasOwn(current, 'deviceSetup')) held('profile-changed');
    // A finished first run or restore keeps its `{ v: 1, seq, state: 'done' }` marker (first-run.ts); anything else in progress is not a source.
    const setup = current.setup as Record<string, unknown> | null;
    const finished = setup === null || typeof setup === 'object' && !Array.isArray(setup) && Object.keys(setup).length === 3 && setup.v === 1 && Number.isSafeInteger(setup.seq) && setup.state === 'done';
    if (!['adult', 'guardian'].includes(current.role as string) || current.lock !== 'none' || current.lockRequired !== false || !finished) held('unsupported-profile');
    return JSON.stringify(row);
  };
  let original = '';
  try {
    check(); original = await registry(); check(); const acquire = ports.locks.tryHold; check();
    lease = await acquire.call(ports.locks, writerLockName(context.device)); check(); if (!lease) held('busy');
    const storeLock = 'fathom-write-' + dbName(context.device), lock = ports.locks.withLock; check();
    await lock.call(ports.locks, storeLock, async () => {
      check(); if (await registry() !== original) held('profile-changed'); check();
      try {
        await withNativeDeviceSetupSourceStore({ factory: ports.factory, device: context.device, check, async work(native) {
          const current = (): void => { check(); native.check(); check(); };
          try {
            await withNativeDeviceSetupSourceKey({ factory: ports.factory, strings: ports.strings, locks: ports.locks, profile: context.profile, signal: control.scope.signal, check: current,
              async work(protectedKeys) {
                let core: Fathom | null = null, device: Awaited<ReturnType<typeof readDeviceKey>> = null;
                const openings: Promise<void>[] = []; let borrowed = false, accessId = false, callbackFailed = false, callbackFailure: unknown, nativeOwned = true;
                let tail: Promise<void> = Promise.resolve();
                const body = (): void => { current(); protectedKeys.check(); current(); };
                const locks: Locks = Object.freeze({
                  async tryHold(name: string) {
                    body(); if (name !== writerLockName(context.device) || borrowed) held('invalid-lock'); borrowed = true;
                    // Actual outer profile ownership remains until the final
                    // explicitly awaited native release, never Core's shortcut.
                    return Object.freeze({ release() {} });
                  },
                  async withLock<T>(name: string, run: () => Promise<T>): Promise<T> {
                    if (!nativeOwned || name !== storeLock) return Promise.reject(new DeviceSetupNativeSourceReaderHeld('invalid-lock'));
                    // Actual admitted cleanup must remain callable after logical
                    // cancellation, and Core.close must queue behind prior work.
                    const actual = tail.then(() => { if (!nativeOwned) held('invalid-lock'); return run(); });
                    tail = actual.then(() => {}, () => {}); return actual;
                  },
                });
                try {
                  body(); device = await readDeviceKey(protectedKeys.keys); body(); if (!device || device.pubkey !== context.device) held('invalid-context');
                  // Core decorates these methods during physical opening. Keep
                  // frozen scope interfaces intact; private configurable method
                  // facades permit that proxy without replacing any native guard.
                  const store = { ...native.store }, keyStore = { ...protectedKeys.keys };
                  core = await openFathom({ store, keyStore, locks, device, person: context.person, signer: null, clock: ports.clock, signal: control.scope.signal,
                    // Only the packet's re-root hold reads this (receipts are keyed by endpoint id); no outbox runs in this reader.
                    outboxEndpoints: browserEndpointCodec,
                    observeOpeningRetirement: actual => { openings.push(actual); },
                    rng: { bytes(size) { body(); if (accessId || size !== 16) held('write-required'); accessId = true; return cryptoRng.bytes(size); } },
                    checkProfileOpening: async () => { body(); if (await registry() !== original) held('profile-changed'); body(); },
                  }); body();
                  result = await core.readDeviceSetupSourcePacket(fact, { signal: control.scope.signal }); body();
                  // Spec 02 §3 (M4 task 6): the packet's index to the new device, signed with this device key, which the Core's data-only read never uses.
                  if (result.kind === 'packet') {
                    const packet = result, indexScope = new OpeningScope();
                    try {
                      const index = buildDeviceSetupIndexWires({ device, recipient: packet.device, wires: packet.wires, rng: cryptoRng, clock: ports.clock, scope: indexScope, check: body });
                      result = Object.freeze({ ...packet, index: Object.freeze(index) });
                    } finally { indexScope.cancel(); }
                  } body();
                  if (await registry() !== original) held('profile-changed'); body();
                } catch (error) { callbackFailed = true; callbackFailure = error; }
                finally {
                  if (core) { try { await core.close(); } catch (error) { control.cleanup(error); if (!callbackFailed) { callbackFailed = true; callbackFailure = error; } } }
                  for (const actual of openings) { try { await actual; } catch (error) { control.cleanup(error); if (!callbackFailed) { callbackFailed = true; callbackFailure = error; } } }
                  await tail; nativeOwned = false; device?.secretKey.fill(0);
                }
                if (callbackFailed) throw callbackFailure; body();
              },
            }); current();
          } catch (error) { control.unproved(error); throw error; }
        } }); check();
      } catch (error) { throw error; }
      if (await registry() !== original) held('profile-changed'); check(); await control.nativeDrained(); check();
    }); check();
  } catch (error) { latch(error); }
  finally { if (lease) { try { await lease.release(); } catch (error) { control.cleanup(error); latch(error); } } }
  if (!failed) { try { check(); if (await registry() !== original) held('profile-changed'); check(); await control.nativeDrained(); check(); } catch (error) { latch(error); } }
  if (failed) throw failure; if (!result) held('incomplete'); return result;
}

/**
 * The source device's key for its own relay AUTH while it sends a setup packet (02 §3, 05 §6; M4 task 6), read under the source profile's writer and Store
 * owners, which are released before it returns. The copy is the caller's to wipe; it signs only NIP-42 AUTH for the packet's relays. No Core, no writes.
 */
export async function readDeviceSetupSourceAuthKey(ports: DeviceSetupNativeSourceReaderPorts, selected: DeviceSetupNativeSourceIdentity, signal: AbortSignal): Promise<DeviceKey> {
  const context = data(selected, ['profile', 'person', 'device']) as unknown as DeviceSetupNativeSourceIdentity;
  const check = (): void => { if (aborted.call(signal)) throw openingAborted(); };
  check(); const lease = await ports.locks.tryHold(writerLockName(context.device)); if (!lease) held('busy');
  let copy: DeviceKey | null = null, failed = false, failure: unknown;
  // Review R11-04: a failure after the copy was made wipes it, and the first failure is the one reported (a lease release that fails too does not replace it).
  const fail = (error: unknown): void => { if (!failed) { failed = true; failure = error; } };
  try {
    await ports.locks.withLock('fathom-write-' + dbName(context.device), async () => {
      await withNativeDeviceSetupSourceKey({ factory: ports.factory, strings: ports.strings, locks: ports.locks, profile: context.profile, signal, check, async work(view) {
        const device = await readDeviceKey(view.keys); view.check();
        try {
          if (!device || device.pubkey !== context.device) held('invalid-context');
          const secretKey = new Uint8Array(32); secretKey.set(device.secretKey); copy = Object.freeze({ pubkey: device.pubkey, secretKey });
        } finally { device?.secretKey.fill(0); }
      } });
    });
  } catch (error) { fail(error); }
  try { await lease.release(); } catch (error) { fail(error); }
  if (failed) { (copy as DeviceKey | null)?.secretKey.fill(0); throw failure; }
  if (!copy) held('incomplete');
  return copy;
}

function isNativeAbort(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if (Object.getOwnPropertyDescriptor(error, 'name')?.value === 'AbortError') return true;
  try { return Object.getOwnPropertyDescriptor(DOMException.prototype, 'name')!.get!.call(error) === 'AbortError'; } catch { return false; }
}

/** Actual selected native registry request/transaction and handle retirement,
 * rather than an ordinary request-success-only registry projection. */
async function readNativeProfile(factory: IDBFactory, profile: string, check: () => void): Promise<unknown> {
  let db: IDBDatabase | null = null, failed = false, failure: unknown, changed = false, result: unknown;
  const latch = (error: unknown): void => { if (!failed) { failed = true; failure = error; } };
  const closeDb = (): void => { if (db) { try { db.close(); } catch (error) { latch(error); } db = null; } };
  const current = (): void => { if (failed) throw failure; check(); if (changed) held('profile-changed'); };
  try {
    current(); await new Promise<void>((resolve, reject) => {
      const request = factory.open(DEVICE_DB_NAME); let missing = false;
      request.onupgradeneeded = () => { missing = true; db = request.result; try { request.transaction!.abort(); } catch (error) { latch(error); } };
      request.onerror = () => reject(failed ? failure : missing ? new DeviceSetupNativeSourceReaderHeld('unsupported-profile') : request.error);
      request.onsuccess = () => {
        db = request.result;
        try {
          current(); if (missing || db.version !== 2 || db.objectStoreNames.length !== 6 || ['profiles', 'settings', 'exchange', 'meta', 'blobBytes', 'held'].some(name => !db!.objectStoreNames.contains(name))) held('unsupported-profile');
          db.onversionchange = () => { changed = true; try { db?.close(); } catch (error) { latch(error); } }; resolve();
        } catch (error) { reject(error); }
      };
    });
    current(); await new Promise<void>((resolve, reject) => {
      const tx = db!.transaction('profiles', 'readonly'); let broken = false, cause: unknown, received = false;
      const fail = (error: unknown): void => { if (!broken) { broken = true; cause = error; } try { tx.abort(); } catch { /* retain actual transaction terminal */ } };
      tx.onabort = () => reject(broken ? cause : tx.error);
      tx.oncomplete = () => { try { current(); if (broken) throw cause; if (!received) held('profile-changed'); resolve(); } catch (error) { reject(error); } };
      try {
        const store = tx.objectStore('profiles'); if (store.keyPath !== 'id' || store.autoIncrement || store.indexNames.length) held('unsupported-profile');
        const request = store.get(profile); request.onerror = () => fail(request.error);
        request.onsuccess = () => { try { current(); result = request.result; received = true; } catch (error) { fail(error); } };
      } catch (error) { fail(error); }
    }); current();
  } catch (error) { latch(error); }
  finally { closeDb(); }
  if (!failed) { try { current(); } catch (error) { latch(error); } }
  if (failed) throw failure; return result;
}

/** Observe REAL native handles/transactions/lock callbacks and their actual
 * promises. This does not construct storage or supply alternative proof data.
 * A first logical error cannot hide a later independent physical cleanup error. */
function observeNativeSource(ports: Readonly<DeviceSetupNativeSourceReaderPorts>) {
  const all = new Set<Promise<unknown>>(), native = new Set<Promise<unknown>>();
  let failed = false, failure: unknown;
  const fail = (error: unknown): void => { if (!failed) { failed = true; failure = error; } };
  function track<T>(actual: Promise<T>, handles = false, cleanup = false): Promise<T> {
    all.add(actual); if (handles) native.add(actual);
    void actual.then(() => { all.delete(actual); native.delete(actual); }, error => { if (cleanup) fail(error); all.delete(actual); native.delete(actual); });
    return actual;
  }
  function reservation(handles = false) {
    let yes!: () => void, no!: (error: unknown) => void, ended = false;
    track(new Promise<void>((resolve, reject) => { yes = resolve; no = reject; }), handles, true);
    return (error?: { cause: unknown }): void => { if (ended) return; ended = true; if (error) { fail(error.cause); no(error.cause); } else yes(); };
  }
  const connections = new WeakMap<IDBDatabase, IDBDatabase>();
  const adopt = (actual: IDBDatabase): IDBDatabase => {
    const prior = connections.get(actual); if (prior) return prior;
    const complete = reservation(true); let closing = false, closeFailed = false, closeFailure: unknown, closeValue: unknown;
    const facade = new Proxy(actual, {
      get(target, name) {
        if (name === 'close') return () => {
          if (closing) { if (closeFailed) throw closeFailure; return closeValue; }
          closing = true;
          try {
            closeValue = Reflect.apply(Reflect.get(target, name, target) as (...values: unknown[]) => unknown, target, []);
            void Promise.resolve(closeValue).then(() => complete(), error => { closeFailed = true; closeFailure = error; complete({ cause: error }); }); return closeValue;
          } catch (error) { closeFailed = true; closeFailure = error; complete({ cause: error }); throw error; }
        };
        if (name === 'transaction') return (...args: unknown[]) => {
          const end = reservation(true); let tx: IDBTransaction;
          try { tx = Reflect.apply(Reflect.get(target, name, target) as (...values: unknown[]) => IDBTransaction, target, args); }
          catch (error) { end(); throw error; }
          tx.addEventListener('complete', () => end(), { once: true }); tx.addEventListener('abort', () => end(), { once: true }); return tx;
        };
        const value: unknown = Reflect.get(target, name, target); return typeof value === 'function' ? value.bind(target) : value;
      },
      set(target, name, value) { return Reflect.set(target, name, value, target); },
    });
    connections.set(actual, facade); return facade;
  };
  const factory = new Proxy(ports.factory, {
    get(target, name) {
      if (name === 'open') return (...args: unknown[]) => {
        const complete = reservation(true); let request: IDBOpenDBRequest;
        try { request = Reflect.apply(Reflect.get(target, name, target) as (...values: unknown[]) => IDBOpenDBRequest, target, args); }
        catch (error) { complete(); throw error; }
        request.addEventListener('upgradeneeded', () => { try { adopt(request.result); } catch (error) { fail(error); } }, { once: true });
        request.addEventListener('success', () => { try { adopt(request.result); } catch (error) { fail(error); } complete(); }, { once: true });
        request.addEventListener('error', () => complete(), { once: true });
        return new Proxy(request, {
          get(actual, key) { if (key === 'result') return adopt(actual.result); const value: unknown = Reflect.get(actual, key, actual); return typeof value === 'function' ? value.bind(actual) : value; },
          set(actual, key, value) { return Reflect.set(actual, key, value, actual); },
        });
      };
      const value: unknown = Reflect.get(target, name, target); return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const locks: Locks = Object.freeze({
    async tryHold(name: string) {
      const acquired = await track(Promise.resolve().then(() => ports.locks.tryHold(name))); if (!acquired) return null;
      const complete = reservation(); let closing: Promise<void> | null = null;
      return Object.freeze({ release(): Promise<void> {
        if (closing) return closing;
        let yes!: () => void, no!: (error: unknown) => void;
        closing = new Promise<void>((resolve, reject) => { yes = resolve; no = reject; }); void closing.catch(() => {});
        try { const actual = acquired.release(); void Promise.resolve(actual).then(() => { complete(); yes(); }, error => { complete({ cause: error }); no(error); }); }
        catch (error) { complete({ cause: error }); no(error); } return closing;
      } });
    },
    async withLock<T>(name: string, run: () => Promise<T>): Promise<T> {
      let entered = false, settled = false, callbackFailed = false, callbackFailure: unknown, callback: Promise<T> | null = null;
      try {
        const result = await track(Promise.resolve().then(() => ports.locks.withLock(name, () => {
          if (entered) { const error = new DeviceSetupNativeSourceReaderHeld('invalid-lock'); fail(error); return Promise.reject(error); }
          entered = true; callback = track(Promise.resolve().then(run).then(value => { settled = true; return value; }, error => { settled = true; callbackFailed = true; callbackFailure = error; throw error; })); return callback;
        })));
        if (!entered || !settled) { const error = new DeviceSetupNativeSourceReaderHeld('invalid-lock'); fail(error); throw error; }
        return result;
      } catch (error) { if (entered && (!settled || !callbackFailed || !Object.is(error, callbackFailure))) fail(error); throw error; }
      finally { if (callback) await (callback as Promise<T>).then(() => {}, () => {}); }
    },
  });
  const drain = async (pending: Set<Promise<unknown>>): Promise<void> => { while (pending.size) await Promise.allSettled([...pending]); if (failed) throw failure; };
  return Object.freeze({ factory, locks, nativeDrained: () => drain(native), drained: () => drain(all) });
}
