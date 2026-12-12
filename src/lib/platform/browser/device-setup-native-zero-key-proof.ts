import { HEX32 } from '../../core/bytes';
import { GRACE_STORE, KEYS_DB, VALUES_STORE } from './keystore-storage';
import { browserDeviceSetupGrace, deviceSetupGraceKeys, type DeviceSetupGrace } from './device-setup-wrapping';

export class DeviceSetupNativeZeroKeyHeld extends Error {
  constructor(readonly reason: 'invalid-context' | 'not-empty' | 'unsupported-schema' | 'retired' | 'scope-too-large') { super('Native device setup zero-key proof: ' + reason); }
}
function held(reason: DeviceSetupNativeZeroKeyHeld['reason']): never { throw new DeviceSetupNativeZeroKeyHeld(reason); }
export interface DeviceSetupNativeZeroKeyView { readonly signal: AbortSignal; check(): void }
const retained = new WeakMap<DeviceSetupNativeZeroKeyView, { profile: string; check(): void; signal: AbortSignal }>();
const abortedOf = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;
const reasonOf = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'reason')!.get!;
const add = EventTarget.prototype.addEventListener, remove = EventTarget.prototype.removeEventListener;
/** Private existing-handle proof only. Caller independently authenticates protected removal
 * receipt, permanent Store shell and exact rm1 ownership, retains actual state->I/O/profile/
 * Store writers and handle/versionchange guard through native terminal AND callback work.
 * Keep the actual readonly transaction through ALL child cleanup work; no handle or repair
 * authority escapes. Emptiness alone grants no wrapping/registry cleanup or readiness. */
export async function withNativeDeviceSetupZeroKeys<T>(args: {
  db: IDBDatabase; profile: string; signal: AbortSignal; check(): void; work(view: DeviceSetupNativeZeroKeyView): Promise<T>;
  /** Where the grace pair lives (device-setup-wrapping.ts); the browser's namespace key when absent. Every key it may own must be gone. */
  grace?: DeviceSetupGrace;
}): Promise<T> {
  const check = args.check; check.call(args);
  const result = await own(args, () => check.call(args)); result.finalCheck(); check.call(args); return result.value;
}
async function own<T>(args: {
  db: IDBDatabase; profile: string; signal: AbortSignal; check(): void; work(view: DeviceSetupNativeZeroKeyView): Promise<T>; grace?: DeviceSetupGrace;
}, logical: () => void): Promise<{ value: T; finalCheck(): void }> {
  let failed = false, failure: unknown, active = false, ended = false, started = false, workDone = false, matched = false;
  let tx: IDBTransaction | null = null, drain: Promise<void> | null = null, result!: T, requests = 0;
  const controller = new AbortController();
  const latch = (error: unknown): unknown => { if (!failed) { failed = true; failure = error; } return failure; };
  const retire = (error: unknown): void => { active = false; try { if (!abortedOf.call(controller.signal)) controller.abort(error); } catch (caught) { latch(caught); } };
  const revoke = (error: unknown): void => { latch(error); retire(failure); if (tx && !ended) { try { tx.abort(); } catch { /* await actual native terminal */ } } };
  const base = (): void => { if (failed) throw failure; try { logical(); if (abortedOf.call(signal)) throw reasonOf.call(signal); } catch (error) { revoke(error); throw failure; } };
  const current = (): void => { base(); if (!active || ended) { const error = new DeviceSetupNativeZeroKeyHeld('retired'); revoke(error); throw failure; } };
  logical(); const profile = args.profile; logical(); if (typeof profile !== 'string' || profile.length !== 32 || !HEX32.test(profile)) held('invalid-context');
  const db = args.db; logical(); const signal = args.signal; logical(); try { abortedOf.call(signal); } catch { held('invalid-context'); }
  base(); const work = args.work; base(); if (typeof work !== 'function') held('invalid-context');
  if (db.name !== KEYS_DB || db.version !== 1 || db.objectStoreNames.length !== 2 || !db.objectStoreNames.contains(VALUES_STORE) || !db.objectStoreNames.contains(GRACE_STORE)) held('unsupported-schema');
  const suppliedGrace = args.grace; base(); const graceKeys = deviceSetupGraceKeys(suppliedGrace ?? browserDeviceSetupGrace(profile)), view: DeviceSetupNativeZeroKeyView = Object.freeze({ signal: controller.signal, check: current });
  retained.set(view, { profile, check: current, signal: controller.signal });
  const onAbort = (): void => { try { if (abortedOf.call(signal)) revoke(reasonOf.call(signal)); } catch (error) { revoke(error); } };
  let listening = false;
  try {
    await new Promise<void>((resolve, reject) => {
      try { base(); const transaction = db.transaction; base(); tx = transaction.call(db, [VALUES_STORE, GRACE_STORE], 'readonly'); }
      catch (error) { revoke(error); reject(failure); return; }
      tx.onabort = () => { ended = true; revoke(failed ? failure : tx!.error); reject(failure); };
      tx.oncomplete = () => { ended = true; active = false; try { base(); if (!matched || !started || !workDone) held('retired'); retire(new DeviceSetupNativeZeroKeyHeld('retired')); base(); resolve(); } catch (error) { revoke(error); reject(failure); } };
      try {
        add.call(signal, 'abort', onAbort); listening = true; onAbort(); base();
        const values = tx.objectStore(VALUES_STORE), grace = tx.objectStore(GRACE_STORE); base();
        for (const store of [values, grace]) if (store.keyPath !== null || store.autoIncrement || store.indexNames.length) held('unsupported-schema');
        const bound = IDBKeyRange.bound; base(); const range = bound.call(IDBKeyRange, profile + '/', profile + '0', false, true); base();
        const charge = (): void => { base(); if (ended || ++requests > 65536) held('scope-too-large'); };
        function countBoth(after: () => void): void {
          const countValues = values.count; base(); charge(); const keys = countValues.call(values, range); keys.onerror = () => revoke(keys.error);
          keys.onsuccess = () => { try {
            base(); if (keys.result !== 0) held('not-empty'); const countGrace = grace.count; base(); charge(); const wrapped = countGrace.call(grace, graceKeys); wrapped.onerror = () => revoke(wrapped.error);
            wrapped.onsuccess = () => { try { base(); if (wrapped.result !== 0) held('not-empty'); after(); } catch (error) { revoke(error); } };
          } catch (error) { revoke(error); } };
        }
        function pump(): void { countBoth(() => { if (!workDone) pump(); }); }
        countBoth(() => {
          matched = true; active = true; pump(); let finish!: () => void; drain = new Promise<void>(yes => { finish = yes; }); started = true;
          const fulfilled = (value: T): void => { result = value; workDone = true; retire(new DeviceSetupNativeZeroKeyHeld('retired')); finish(); };
          const rejected = (error: unknown): void => { workDone = true; revoke(error); finish(); };
          try { const actual = work.call(args, view); void Promise.resolve(actual).then(fulfilled, rejected); } catch (error) { rejected(error); }
        });
      } catch (error) { revoke(error); }
    });
  } catch (error) { revoke(error); }
  finally {
    if (drain) await drain;
    if (listening) { try { remove.call(signal, 'abort', onAbort); } catch (error) { latch(error); } }
    retire(failed ? failure : new DeviceSetupNativeZeroKeyHeld('retired'));
  }
  if (!failed) { try { base(); } catch (error) { latch(error); } }
  if (failed) throw failure; return { value: result, finalCheck: base };
}
/** Exact live branded profile proof, independently combined with permanent Store ownership. */
export function checkNativeDeviceSetupZeroKeys(view: DeviceSetupNativeZeroKeyView, profile: string, check: () => void): AbortSignal {
  check(); const owner = retained.get(view); check(); if (!owner || owner.profile !== profile) held('invalid-context'); owner.check(); check(); return owner.signal;
}
