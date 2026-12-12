import { HEX32, HEX64 } from '../../core/bytes';
import { captureEpochConfig } from '../../core/sync/epoch-fanout-metadata';
import { dbName } from '../../core/store/store';
import type { ProfileRow } from '../../app/profiles';
import { exportSettingKeys, removedWithProfileKeys } from '../../app/device-db';
import { checkDeviceSetupRemovalShell, type DeviceSetupRemovalShellView, type DeviceSetupRemovalShell, type DeviceSetupAbsentRemovalShell } from '../idb/device-setup-removal-store';
import { checkNativeDeviceSetupZeroKeys, type DeviceSetupNativeZeroKeyView } from './device-setup-native-zero-key-proof';
import { DEVICE_DB_NAME } from './device-db';
import type { StringSlots } from './keystore-storage';

export class DeviceSetupRemovalRetireHeld extends Error {
  constructor(readonly reason: 'absent' | 'unsupported-schema' | 'invalid-context' | 'mismatch' | 'alias' | 'scope-too-large' | 'retired' | 'unsupported-wrapping') { super('Device setup registry retirement: ' + reason); }
}
function held(reason: DeviceSetupRemovalRetireHeld['reason']): never { throw new DeviceSetupRemovalRetireHeld(reason); }
/** The per-profile settings the retire erases: every one `removeProfile` deletes (`removedWithProfileKeys`, so a key added there is covered here too), and the export settings this
 * never-used profile's removal also clears. */
export const retiredSettingKeys: ReadonlyArray<(profileId: string) => string> = [...new Set([...removedWithProfileKeys, ...exportSettingKeys])];
const fields = ['id', 'person', 'device', 'role', 'name', 'colour', 'lock', 'lockRequired', 'setup', 'cursor', 'published', 'createdAt', 'deviceSetup'] as const;
const definitions: [string, string | string[] | null, boolean, [string, string | string[]][]][] = [
  ['profiles', 'id', false, []], ['settings', null, false, []], ['exchange', 'seq', true, [['kindId', ['kind', 'id']]]],
  ['meta', null, false, []], ['blobBytes', null, false, []], ['held', ['profile', 'seq'], false, [['seq', 'seq']]],
];
const aborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;
const reason = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'reason')!.get!;
const add = EventTarget.prototype.addEventListener, remove = EventTarget.prototype.removeEventListener;
type Shell = DeviceSetupRemovalShell | DeviceSetupAbsentRemovalShell;
interface Args {
  factory: IDBFactory; expected: ProfileRow; shell: Shell; store: DeviceSetupRemovalShellView; zero: DeviceSetupNativeZeroKeyView;
  strings: StringSlots; check(): void; known(): void;
}
/** Private final CAS only. Caller independently authenticates the whole protected target,
 * original receipt and exact rm1 ownership, adopts known wrapping cleanup and retains actual
 * profile/Store/state->I/O/native handle ownership through ALL returned physical work.
 * Neither emptiness nor a plaintext shell authenticates a target. No ordinary opening,
 * registry creation, repair, shared-exchange deletion or readiness grant is supplied. */
export async function retireDeviceSetupRemovalProfile(args: Args): Promise<void> {
  const check = args.check; check.call(args);
  const final = await retireOwned(args, () => check.call(args)); final(); check.call(args);
}
async function retireOwned(args: Args, logical: () => void): Promise<() => void> {
  let failed = false, failure: unknown, changed = false, db: IDBDatabase | null = null, tx: IDBTransaction | null = null, ended = false;
  const latch = (error: unknown): unknown => { if (!failed) { failed = true; failure = error; } return failure; };
  const revoke = (error: unknown): void => { latch(error); if (tx && !ended) { try { tx.abort(); } catch { /* retain actual native terminal */ } } };
  const base = (): void => { if (failed) throw failure; try { logical(); if (changed) held('retired'); } catch (error) { revoke(error); throw failure; } };
  base(); const captured = captureEpochConfig(args.expected, base); base();
  if (!captured || typeof captured !== 'object' || Array.isArray(captured) || Object.keys(captured).length !== fields.length || fields.some(field => !Object.hasOwn(captured, field))) held('invalid-context');
  const expected = captured as ProfileRow;
  if (typeof expected.id !== 'string' || expected.id.length !== 32 || !HEX32.test(expected.id)
    || typeof expected.person !== 'string' || expected.person.length !== 64 || !HEX64.test(expected.person)
    || typeof expected.device !== 'string' || expected.device.length !== 64 || !HEX64.test(expected.device) || expected.device === expected.person
    || typeof expected.deviceSetup !== 'string' || !/^rm1:[0-9a-f]{32}$/.test(expected.deviceSetup)
    || expected.role !== 'adult' || expected.setup !== null || expected.lock !== 'none' || expected.lockRequired !== false
    || typeof expected.name !== 'string' || expected.name.length < 1 || expected.name.length > 40 || typeof expected.colour !== 'string'
    || expected.published !== 0 || !Number.isSafeInteger(expected.cursor) || expected.cursor < 0
    || !Number.isSafeInteger(expected.createdAt) || expected.createdAt < 0) held('invalid-context');
  const shell = captureEpochConfig(args.shell, base) as Shell; base();
  if (!shell || shell.profile !== expected.id || shell.person !== expected.person || shell.device !== expected.device || shell.reservation !== expected.deviceSetup.slice(4)) held('mismatch');
  const store = args.store; base(); const zero = args.zero; base(); const strings = args.strings; base(); const factory = args.factory; base(); const known = args.known; base();
  if (typeof known !== 'function') held('invalid-context');
  const prefix = 'fathom-' + expected.id + '.', incarnation = prefix + 'deviceSetupIncarnation', namespace = dbName(expected.device);
  const wrapping = (): void => {
    base(); const slots = strings as StringSlots & { readonly length: number; key(index: number): string | null };
    const key = slots.key; base(); const count = slots.length; base();
    if (typeof key !== 'function' || !Number.isSafeInteger(count) || count < 0 || count > 8192) held('unsupported-wrapping');
    let found = false, units = 0;
    for (let index = 0; index < count; index++) {
      base(); const name = key.call(slots, index); base();
      if (typeof name !== 'string' || name.length > 1024 || (units += name.length) > 4 * 1024 * 1024) held('unsupported-wrapping');
      if (!name.startsWith(prefix)) continue;
      if (name !== incarnation || found) held('unsupported-wrapping'); found = true;
      const get = slots.getItem; base(); const value = get.call(slots, incarnation); base(); if (value !== 'removing-v1') held('unsupported-wrapping');
    }
    const finalCount = slots.length; base(); if (!found || finalCount !== count) held('unsupported-wrapping'); base();
  };
  const current = (): void => {
    try { base(); checkDeviceSetupRemovalShell(store, shell, base); checkNativeDeviceSetupZeroKeys(zero, expected.id, base); wrapping(); }
    catch (error) { revoke(error); throw failure; }
  };
  current(); const signals = [checkDeviceSetupRemovalShell(store, shell, base), checkNativeDeviceSetupZeroKeys(zero, expected.id, base)];
  const listeners: [AbortSignal, () => void][] = [];
  try {
    for (const signal of signals) {
      current(); const stop = (): void => { try { if (!aborted.call(signal)) return; current(); throw reason.call(signal); } catch (error) { revoke(error); } };
      add.call(signal, 'abort', stop); listeners.push([signal, stop]); stop(); current();
    }
    db = await new Promise<IDBDatabase>((resolve, reject) => {
      current(); const open = factory.open; current(); const request = open.call(factory, DEVICE_DB_NAME); let temporary: IDBDatabase | null = null, missing = false;
      const close = (): void => { try { temporary?.close(); } catch (error) { latch(error); } };
      request.onupgradeneeded = () => { temporary = request.result; missing = true; try { request.transaction!.abort(); } catch (error) { latch(error); try { request.transaction?.abort(); } catch { /* own actual open terminal */ } } };
      request.onerror = () => { close(); reject(failed ? failure : missing ? new DeviceSetupRemovalRetireHeld('absent') : request.error); };
      request.onsuccess = () => { if (failed || missing) { temporary = request.result; close(); reject(failed ? failure : new DeviceSetupRemovalRetireHeld('absent')); } else resolve(request.result); };
    });
    db.onversionchange = () => { changed = true; revoke(new DeviceSetupRemovalRetireHeld('retired')); try { db?.close(); } catch (error) { latch(error); } }; current();
    if (db.version !== 2 || db.objectStoreNames.length !== definitions.length || definitions.some(([name]) => !db!.objectStoreNames.contains(name))) held('unsupported-schema');
    await new Promise<void>((resolve, reject) => {
      let admitted = false, needed = 0, succeeded = 0, requests = 0, seen = 0, holds = 0, target = false;
      const owned: IDBValidKey[] = [], settings = retiredSettingKeys.map(key => key(expected.id));
      const charge = (): void => { current(); if (ended || ++requests > 65536) held('scope-too-large'); };
      try { current(); const transaction = db!.transaction; current(); tx = transaction.call(db, definitions.map(([name]) => name), 'readwrite'); }
      catch (error) { revoke(error); reject(failure); return; }
      tx.onabort = () => { ended = true; latch(failed ? failure : tx!.error); reject(failure); };
      tx.oncomplete = () => {
        ended = true;
        try {
          // All actual acknowledgements and irreversible complete precede late guards.
          if (admitted && succeeded === needed) { try { known.call(args); } catch (error) { latch(error); } }
          if (failed) throw failure; if (!admitted || succeeded !== needed) held('mismatch'); current(); resolve();
        } catch (error) { latch(error); reject(failure); }
      };
      try {
        for (const [name, path, autoIncrement, indexes] of definitions) {
          current(); const actual = tx.objectStore(name);
          if (JSON.stringify(actual.keyPath) !== JSON.stringify(path) || actual.autoIncrement !== autoIncrement || actual.indexNames.length !== indexes.length) held('unsupported-schema');
          for (const [name, path] of indexes) {
            if (!actual.indexNames.contains(name)) held('unsupported-schema');
            const index = actual.index(name); if (index.unique || index.multiEntry || JSON.stringify(index.keyPath) !== JSON.stringify(path)) held('unsupported-schema');
          }
        }
        const profiles = tx.objectStore('profiles'), heldRows = tx.objectStore('held');
        const erase = (store: IDBObjectStore, key: IDBValidKey): void => {
          current(); const method = store.delete; current(); charge(); const request = method.call(store, key);
          request.onerror = () => revoke(request.error);
          request.onsuccess = () => { succeeded++; try { current(); } catch (error) { revoke(error); } };
        };
        const commit = (): void => {
          current(); if (!target) held('mismatch'); needed = owned.length + settings.length + 1; admitted = true;
          for (const key of owned) erase(heldRows, key);
          for (const key of settings) erase(tx!.objectStore('settings'), key);
          erase(profiles, expected.id);
        };
        const countRows = (store: IDBObjectStore, scan: (total: number) => void): void => {
          current(); const count = store.count; current(); charge(); const request = count.call(store); request.onerror = () => revoke(request.error);
          request.onsuccess = () => { try {
            current(); const total = request.result; current(); if (!Number.isSafeInteger(total) || total < 0) held('mismatch');
            if (total > 8192) held('scope-too-large'); scan(total);
          } catch (error) { revoke(error); } };
        };
        const scanHeld = (total: number): void => {
          current(); const method = heldRows.openKeyCursor; current(); charge(); const request = method.call(heldRows);
          request.onerror = () => revoke(request.error);
          request.onsuccess = () => { try {
            current(); const cursor = request.result; if (!cursor) { if (holds !== total) held('mismatch'); commit(); return; }
            if (++holds > 8192) held('scope-too-large'); const key = cursor.primaryKey;
            if (!Array.isArray(key) || key.length !== 2 || typeof key[0] !== 'string' || key[0].length !== 32 || !HEX32.test(key[0]) || !Number.isSafeInteger(key[1]) || (key[1] as number) < 1) held('mismatch');
            const next = (): void => { current(); const method = cursor.continue; current(); charge(); method.call(cursor); };
            if (key[0] !== expected.id) { next(); return; }
            const owner = key[0], seq = key[1] as number, captured: IDBValidKey = [owner, seq], get = heldRows.get; current(); charge(); const row = get.call(heldRows, captured); row.onerror = () => revoke(row.error);
            row.onsuccess = () => { try {
              current(); const value = row.result as Record<string, unknown> | undefined;
              if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 2 || !Object.hasOwn(value, 'profile') || !Object.hasOwn(value, 'seq') || value.profile !== owner || value.seq !== seq) held('mismatch');
              owned.push(captured); next();
            } catch (error) { revoke(error); } };
          } catch (error) { revoke(error); } };
        };
        const scanProfiles = (total: number): void => {
          const open = profiles.openKeyCursor; current(); charge(); const request = open.call(profiles); request.onerror = () => revoke(request.error);
          request.onsuccess = () => { try {
          current(); const cursor = request.result; if (!cursor) { if (!target || seen !== total) held('mismatch'); countRows(heldRows, scanHeld); return; }
          if (++seen > 8192) held('scope-too-large'); const key = cursor.primaryKey;
          if (typeof key !== 'string' || key.length !== 32 || !HEX32.test(key)) held('mismatch');
          const get = profiles.get; current(); charge(); const row = get.call(profiles, key); row.onerror = () => revoke(row.error);
          row.onsuccess = () => { try {
            current(); const value = row.result as Record<string, unknown> | undefined;
            if (!value || value.id !== key || typeof value.person !== 'string' || value.person.length !== 64 || !HEX64.test(value.person) || typeof value.device !== 'string' || value.device.length !== 64 || !HEX64.test(value.device)) held('mismatch');
            if (key === expected.id) { if (Object.keys(value).length !== fields.length || fields.some(field => !Object.hasOwn(value, field) || value[field] !== expected[field])) held('mismatch'); target = true; }
            else if (value.person === expected.person || value.device === expected.device || dbName(value.device) === namespace) held('alias');
            current(); const next = cursor.continue; current(); charge(); next.call(cursor);
          } catch (error) { revoke(error); } };
          } catch (error) { revoke(error); } };
        };
        countRows(profiles, scanProfiles);
      } catch (error) { revoke(error); }
    });
    current();
  } catch (error) { latch(error); }
  finally {
    for (const [signal, listener] of listeners) { try { remove.call(signal, 'abort', listener); } catch (error) { latch(error); } }
    try { db?.close(); } catch (error) { latch(error); }
  }
  if (!failed) { try { current(); } catch (error) { latch(error); } }
  if (failed) throw failure; return current;
}
