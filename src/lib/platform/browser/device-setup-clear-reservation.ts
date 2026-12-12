import { HEX32, HEX64 } from '../../core/bytes';
import { captureEpochConfig } from '../../core/sync/epoch-fanout-metadata';
import { DEVICE_DB_NAME } from './device-db';

export interface DeviceSetupReservationIdentity { readonly profile: string; readonly reservation: string; readonly person: string; readonly device: string }
export class DeviceSetupReservationClearHeld extends Error {
  constructor(readonly reason: 'absent' | 'unsupported-schema' | 'mismatch' | 'retired') { super('Device setup reservation clear: ' + reason); }
}
function held(reason: DeviceSetupReservationClearHeld['reason']): never { throw new DeviceSetupReservationClearHeld(reason); }

/** Storage compare-clear only. The caller must independently prove the exact actual protected
 * completed image and ordinary/rooted authority under both profile and native Store writers.
 * An already absent marker is accepted only for the same immutable current registry identity.
 * No ordinary DeviceDb patch API or creation/migration/family/session authority is exposed. */
export async function clearDeviceSetupReservation(args: {
  factory: IDBFactory; expected: DeviceSetupReservationIdentity; check(): void; cleared(): void;
}): Promise<'cleared' | 'already-cleared'> {
  let db: IDBDatabase | null = null, changed = false, failed = false, failure: unknown;
  const latch = (error: unknown): unknown => { if (!failed) { failed = true; failure = error; } return failure; };
  const current = (): void => { args.check(); if (failed) throw failure; if (changed) held('retired'); };
  try {
    current(); const expected = captureEpochConfig(args.expected, current); current();
    if (!expected || typeof expected !== 'object' || Array.isArray(expected) || Object.keys(expected).length !== 4
      || !['profile', 'reservation', 'person', 'device'].every(name => Object.hasOwn(expected, name))) held('mismatch');
    const input = expected as unknown as DeviceSetupReservationIdentity;
    if (typeof input.profile !== 'string' || !HEX32.test(input.profile) || typeof input.reservation !== 'string' || !HEX32.test(input.reservation)
      || typeof input.person !== 'string' || !HEX64.test(input.person) || typeof input.device !== 'string' || !HEX64.test(input.device) || input.device === input.person) held('mismatch');
    const factory = args.factory; current(); const cleared = args.cleared; current(); if (typeof cleared !== 'function') held('mismatch');
    db = await new Promise<IDBDatabase>((resolve, reject) => {
      current(); const open = factory.open; current(); const request = open.call(factory, DEVICE_DB_NAME); let temporary: IDBDatabase | null = null;
      request.onupgradeneeded = () => { temporary = request.result; request.transaction!.abort(); };
      request.onerror = () => { temporary?.close(); reject(temporary ? new DeviceSetupReservationClearHeld('absent') : request.error); };
      request.onsuccess = () => resolve(request.result);
    });
    db.onversionchange = () => { changed = true; db?.close(); }; current();
    const definitions: [string, string | string[] | null, boolean, [string, string | string[]][]][] = [
      ['profiles', 'id', false, []], ['settings', null, false, []], ['exchange', 'seq', true, [['kindId', ['kind', 'id']]]],
      ['meta', null, false, []], ['blobBytes', null, false, []], ['held', ['profile', 'seq'], false, [['seq', 'seq']]],
    ];
    if (db.version !== 2 || db.objectStoreNames.length !== definitions.length || definitions.some(([name]) => !db!.objectStoreNames.contains(name))) held('unsupported-schema');
    await new Promise<void>((resolve, reject) => {
      current(); const tx = db!.transaction(definitions.map(([name]) => name), 'readonly'); let broken = false, error: unknown;
      tx.oncomplete = () => broken ? reject(error) : resolve(); tx.onabort = () => reject(broken ? error : tx.error);
      try {
        for (const [name, path, autoIncrement, indexes] of definitions) {
          const store = tx.objectStore(name);
          if (JSON.stringify(store.keyPath) !== JSON.stringify(path) || store.autoIncrement !== autoIncrement || store.indexNames.length !== indexes.length) held('unsupported-schema');
          for (const [id, keyPath] of indexes) { const index = store.index(id); if (index.unique || index.multiEntry || JSON.stringify(index.keyPath) !== JSON.stringify(keyPath)) held('unsupported-schema'); }
        }
      } catch (caught) { broken = true; error = caught; try { tx.abort(); } catch { /* actual terminal still owned */ } }
    }); current();
    const result = await new Promise<'cleared' | 'already-cleared'>((resolve, reject) => {
      current(); const tx = db!.transaction('profiles', 'readwrite'); let broken = false, error: unknown, result: 'cleared' | 'already-cleared' | null = null;
      const fail = (caught: unknown): void => { if (!broken) { broken = true; error = caught; } try { tx.abort(); } catch { /* await actual terminal */ } };
      tx.onabort = () => reject(broken ? error : tx.error);
      tx.oncomplete = () => {
        if (broken) { reject(error); return; }
        try { if (!result) held('mismatch'); cleared.call(args); resolve(result); } catch (caught) { reject(caught); }
      };
      try {
        const profiles = tx.objectStore('profiles'), request = profiles.get(input.profile) as IDBRequest<Record<string, unknown> | undefined>;
        request.onerror = () => fail(request.error);
        request.onsuccess = () => { try {
          current(); const row = request.result;
          if (!row || row.id !== input.profile || row.person !== input.person || row.device !== input.device || row.role !== 'adult'
            || row.setup !== null || row.lock !== 'none' || row.lockRequired !== false || Object.hasOwn(row, 'familyId') || Object.hasOwn(row, 'anchor')) held('mismatch');
          if (!Object.hasOwn(row, 'deviceSetup')) { result = 'already-cleared'; return; }
          if (row.deviceSetup !== input.reservation) held('mismatch');
          const next = { ...row }; delete next.deviceSetup; current(); profiles.put(next); result = 'cleared';
        } catch (caught) { fail(caught); } };
      } catch (caught) { fail(caught); }
    }); current(); return result;
  } catch (error) { throw latch(error); }
  finally { db?.close(); }
}
