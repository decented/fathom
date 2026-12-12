import { HEX32, HEX64 } from '../../core/bytes';
import { captureEpochConfig } from '../../core/sync/epoch-fanout-metadata';
import { dbName } from '../../core/store/store';
import type { ProfileRow } from '../../app/profiles';
import { DEVICE_DB_NAME } from './device-db';

export class DeviceSetupRemovalIntentHeld extends Error {
  constructor(readonly reason: 'absent' | 'unsupported-schema' | 'mismatch' | 'alias' | 'scope-too-large' | 'retired') { super('Device setup removal intent: ' + reason); }
}
function held(reason: DeviceSetupRemovalIntentHeld['reason']): never { throw new DeviceSetupRemovalIntentHeld(reason); }
const fields = ['id', 'person', 'device', 'role', 'name', 'colour', 'lock', 'lockRequired', 'setup', 'cursor', 'published', 'createdAt', 'deviceSetup'] as const;
const definitions: [string, string | string[] | null, boolean, [string, string | string[]][]][] = [
  ['profiles', 'id', false, []], ['settings', null, false, []], ['exchange', 'seq', true, [['kindId', ['kind', 'id']]]],
  ['meta', null, false, []], ['blobBytes', null, false, []], ['held', ['profile', 'seq'], false, [['seq', 'seq']]],
];
/** Compare-mark only. The caller must authenticate the pending/completed protected target
 * under actual profile/native writers. requireMarked is an existing-only no-write check
 * for original-receipt retries; a plain reservation holds instead of being repaired.
 * An intent authorizes no Store/key erasure. */
export async function markDeviceSetupRemovalIntent(args: {
  factory: IDBFactory; expected: ProfileRow; requireMarked?: true; check(): void; marked(): void;
}): Promise<'marked' | 'already-marked'> {
  const result = await markOwned(args);
  args.check();
  return result;
}
async function markOwned(args: {
  factory: IDBFactory; expected: ProfileRow; requireMarked?: true; check(): void; marked(): void;
}): Promise<'marked' | 'already-marked'> {
  let db: IDBDatabase | null = null, changed = false, failed = false, failure: unknown;
  const latch = (error: unknown): unknown => { if (!failed) { failed = true; failure = error; } return failure; };
  const current = (): void => {
    if (failed) throw failure;
    try { args.check(); if (changed) held('retired'); } catch (error) { throw latch(error); }
  };
  try {
    current(); const raw = captureEpochConfig(args.expected, current); current();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length !== fields.length
      || fields.some(name => !Object.hasOwn(raw, name))) held('mismatch');
    const expected = raw as ProfileRow;
    if (typeof expected.id !== 'string' || !HEX32.test(expected.id) || typeof expected.deviceSetup !== 'string' || !HEX32.test(expected.deviceSetup)
      || typeof expected.person !== 'string' || !HEX64.test(expected.person) || typeof expected.device !== 'string' || !HEX64.test(expected.device)
      || expected.device === expected.person || expected.role !== 'adult' || expected.setup !== null || expected.lock !== 'none' || expected.lockRequired !== false
      || typeof expected.name !== 'string' || expected.name.length < 1 || expected.name.length > 40 || typeof expected.colour !== 'string'
      || expected.published !== 0 || !Number.isSafeInteger(expected.cursor) || expected.cursor < 0
      || !Number.isSafeInteger(expected.createdAt) || expected.createdAt < 0) held('mismatch');
    const requireMarked = args.requireMarked; current(); if (requireMarked !== undefined && requireMarked !== true) held('mismatch');
    const marker = 'rm1:' + expected.deviceSetup, namespace = dbName(expected.device);
    const factory = args.factory; current(); const marked = args.marked; current(); if (typeof marked !== 'function') held('mismatch');
    db = await new Promise<IDBDatabase>((resolve, reject) => {
      current(); const open = factory.open; current(); const request = open.call(factory, DEVICE_DB_NAME); let temporary: IDBDatabase | null = null, missing = false;
      const closeTemporary = (): void => { try { temporary?.close(); } catch (error) { latch(error); } };
      request.onupgradeneeded = () => {
        temporary = request.result; missing = true;
        try { request.transaction!.abort(); }
        catch (error) { latch(error); try { request.transaction?.abort(); } catch { /* retain the actual open terminal and first cause */ } }
      };
      request.onerror = () => { closeTemporary(); reject(failed ? failure : missing ? new DeviceSetupRemovalIntentHeld('absent') : request.error); };
      request.onsuccess = () => {
        if (failed || missing) { temporary = request.result; closeTemporary(); reject(failed ? failure : new DeviceSetupRemovalIntentHeld('absent')); }
        else resolve(request.result);
      };
    });
    db.onversionchange = () => { changed = true; try { db?.close(); } catch (error) { latch(error); } }; current();
    if (db.version !== 2 || db.objectStoreNames.length !== definitions.length || definitions.some(([name]) => !db!.objectStoreNames.contains(name))) held('unsupported-schema');
    const result = await new Promise<'marked' | 'already-marked'>((resolve, reject) => {
      current(); const tx = db!.transaction(definitions.map(([name]) => name), 'readwrite');
      let broken = false, error: unknown, admitted = false, seen = 0, outcome: 'marked' | 'already-marked' | null = null;
      const fail = (caught: unknown): void => { if (!broken) { broken = true; error = latch(caught); } try { tx.abort(); } catch { /* actual terminal remains owned */ } };
      tx.onabort = () => reject(broken ? error : latch(tx.error));
      tx.oncomplete = () => {
        try {
          // Credit only actual terminal success with an admitted no-op or successful write.
          if (admitted && outcome) marked.call(args);
          if (broken) throw error;
          if (!admitted || !outcome) held('mismatch');
          current(); resolve(outcome);
        } catch (caught) { reject(latch(caught)); }
      };
      try {
        for (const [name, path, autoIncrement, indexes] of definitions) {
          current(); const store = tx.objectStore(name);
          if (JSON.stringify(store.keyPath) !== JSON.stringify(path) || store.autoIncrement !== autoIncrement || store.indexNames.length !== indexes.length) held('unsupported-schema');
          for (const [id, keyPath] of indexes) {
            if (!store.indexNames.contains(id)) held('unsupported-schema');
            const index = store.index(id); if (index.unique || index.multiEntry || JSON.stringify(index.keyPath) !== JSON.stringify(keyPath)) held('unsupported-schema');
          }
        }
        const profiles = tx.objectStore('profiles'), keys = profiles.openKeyCursor(); let target: Record<string, unknown> | null = null;
        keys.onerror = () => fail(keys.error);
        keys.onsuccess = () => { try {
          current(); if (broken) throw error;
          const cursor = keys.result;
          if (!cursor) {
            if (!target) held('mismatch');
            if (target.deviceSetup === marker) { outcome = 'already-marked'; admitted = true; return; }
            if (requireMarked) held('mismatch');
            current(); const put = profiles.put; current();
            const request = put.call(profiles, { ...target, deviceSetup: marker }); outcome = 'marked';
            request.onerror = () => fail(request.error);
            request.onsuccess = () => { admitted = true; };
            return;
          }
          if (++seen > 8192) held('scope-too-large');
          if (typeof cursor.primaryKey !== 'string' || !HEX32.test(cursor.primaryKey)) held('mismatch');
          const key = cursor.primaryKey, get = profiles.get; current(); const request = get.call(profiles, key);
          request.onerror = () => fail(request.error);
          request.onsuccess = () => { try {
            current(); if (broken) throw error;
            const row = request.result as Record<string, unknown> | undefined;
            if (!row || row.id !== key || typeof row.person !== 'string' || !HEX64.test(row.person) || typeof row.device !== 'string' || !HEX64.test(row.device)) held('mismatch');
            if (key === expected.id) {
              if (Object.keys(row).length !== fields.length || fields.some(name => !Object.hasOwn(row, name)
                || (name === 'deviceSetup' ? row[name] !== expected[name] && row[name] !== marker : row[name] !== expected[name]))) held('mismatch');
              target = row;
            } else if (row.person === expected.person || row.device === expected.device || dbName(row.device) === namespace) held('alias');
            current(); cursor.continue();
          } catch (caught) { fail(caught); } };
        } catch (caught) { fail(caught); } };
      } catch (caught) { fail(caught); }
    });
    current(); return result;
  } catch (error) { throw latch(error); }
  finally { try { db?.close(); } catch (error) { if (!failed) throw latch(error); } }
}
