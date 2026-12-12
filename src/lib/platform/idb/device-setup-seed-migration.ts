import { DEVICE_SETUP_INDEX_META_NAME, DEVICE_SETUP_META_PREFIX, isSealedMetaName } from '../../core/keys/meta-seal';
import { dbName, META, SCHEMA_VERSION } from '../../core/store/store';
import { DEVICE_SETUP_ENTRY_MAX_SEALED_CHARS } from '../../core/sync/device-setup-metadata';
import { wireBytes } from '../../core/sync/record-wrap';

export class DeviceSetupSeedMigrationHeld extends Error {
  constructor() { super('Initial device setup seed migration cannot be admitted'); this.name = 'DeviceSetupSeedMigrationHeld'; }
}
function held(): never { throw new DeviceSetupSeedMigrationHeld(); }

/** Caller must independently authenticate this complete sealed seed against actual protected
 * device/bootstrap/meta and registry ownership. Equality is not cryptographic authority. */
function capture(input: Readonly<Record<string, string>>, check: () => void): ReadonlyMap<string, string> {
  check(); if (!input || typeof input !== 'object') held(); const prototype = Object.getPrototypeOf(input); check();
  if (prototype !== null && prototype !== Object.prototype || Object.getOwnPropertySymbols(input).length) held();
  const result = new Map<string, string>(); let visits = 0, bytes = 0;
  for (const name in input) {
    check(); if (++visits > 33) held(); if (!Object.hasOwn(input, name)) continue;
    const property = Object.getOwnPropertyDescriptor(input, name); check();
    if (!property || !property.enumerable || !Object.hasOwn(property, 'value') || typeof property.value !== 'string' || name.length > 256) held();
    const value: string = property.value;
    if (name === META.schema) { if (!['1', '2', '3'].includes(value)) held(); }
    else if (!name.startsWith(DEVICE_SETUP_META_PREFIX) || !isSealedMetaName(name) || !value.startsWith('m1:') || value.length > DEVICE_SETUP_ENTRY_MAX_SEALED_CHARS) held();
    if ((bytes += wireBytes(name) + wireBytes(value)) > 2 * 1024 * 1024) held(); result.set(name, value);
  }
  if (!result.has(DEVICE_SETUP_INDEX_META_NAME) || result.size - Number(result.has(META.schema)) > 32) held(); check(); return result;
}

type Definition = [string, string | string[] | null, Record<string, string>];
function definitions(version: 1 | 2): Definition[] {
  return [['events', 'id', { v: 'v', kind: 'kind', author: 'author' }], ['parked', 'id', { author: 'author' }], ['outbox', 'id', {}],
    ['blobs', 'sha256', {}], ['deleted', ['type', 'id'], {}], ['drafts', 'id', {}], ['meta', null, {}],
    ...(version === 2 ? [['blob-meta', 'sha256', {}] as Definition] : [])];
}

/** Existing-only migration of an independently authenticated, otherwise completely empty
 * canonical v1/v2 target seed (v1 has no schema marker, v2 has exact marker2). Revalidate every native store and exact raw metadata entry in
 * the actual upgrade transaction before creating any derived store or writing schema.
 * A missing/deleted/replaced/changed database aborts; no ordinary open/create fallback.
 * The caller retains the actual profile/native writer and all protected proof ownership. */
export function migrateDeviceSetupTargetSeed(args: {
  factory: IDBFactory; device: string; version: 1 | 2; meta: Readonly<Record<string, string>>;
  migrated(): void; check(): void;
}): Promise<void> {
  args.check(); const check = args.check; check.call(args); const factory = args.factory; check.call(args);
  const device = args.device; check.call(args); const version = args.version; check.call(args); const migrated = args.migrated; check.call(args);
  if (typeof device !== 'string' || !/^[0-9a-f]{64}$/.test(device) || ![1, 2].includes(version) || typeof migrated !== 'function') held();
  const current = (): void => { check.call(args); }, expected = capture(args.meta, current), schema = definitions(version);
  if (SCHEMA_VERSION !== 3 || (version === 1 ? expected.has(META.schema) : expected.get(META.schema) !== '2')) held();
  current(); const open = factory.open; current();
  return new Promise((resolve, reject) => {
    const request = open.call(factory, dbName(device), SCHEMA_VERSION); let upgrade = false, failed = false, failure: unknown, temporary: IDBDatabase | null = null;
    const latch = (error: unknown): void => { if (!failed) { failed = true; failure = error; } };
    request.onerror = () => { temporary?.close(); reject(failed ? failure : request.error ?? new DeviceSetupSeedMigrationHeld()); };
    request.onsuccess = () => {
      const db = request.result;
      try {
        if (failed) throw failure; if (!upgrade) held();
        // Actual open success follows committed native versionchange. Credit before guards.
        migrated.call(args); current(); resolve();
      } catch (error) { reject(error); } finally { db.close(); }
    };
    request.onupgradeneeded = event => {
      const db = request.result, tx = request.transaction; temporary = db;
      const fail = (error: unknown): void => { latch(error); try { tx?.abort(); } catch { /* retain the actual request terminal */ } };
      try {
        current(); if (!tx || event.oldVersion !== version || db.objectStoreNames.length !== schema.length || schema.some(([name]) => !db.objectStoreNames.contains(name))) held();
        for (const [name, path, indexes] of schema) {
          current(); const store = tx.objectStore(name);
          if (store.autoIncrement || JSON.stringify(store.keyPath) !== JSON.stringify(path) || store.indexNames.length !== Object.keys(indexes).length) held();
          for (const [id, keyPath] of Object.entries(indexes)) { current(); const index = store.index(id); if (index.unique || index.multiEntry || index.keyPath !== keyPath) held(); }
        }
        let remaining = schema.length;
        const done = (): void => {
          current(); if (failed || --remaining !== 0) return;
          // All complete native scans are finished in this same still-active upgrade tx.
          if (version === 1) db.createObjectStore('blob-meta', { keyPath: 'sha256' }); current();
          const facts = db.createObjectStore('fact-meta', { keyPath: ['source', 'id'] }); current();
          const add = facts.add; current(); const revision = add.call(facts, { source: 'state', id: 'revision', value: 0 });
          revision.onerror = () => fail(revision.error ?? new DeviceSetupSeedMigrationHeld()); current();
          const meta = tx.objectStore('meta'), put = meta.put; current(); const marker = put.call(meta, String(SCHEMA_VERSION), META.schema);
          marker.onerror = () => fail(marker.error ?? new DeviceSetupSeedMigrationHeld()); current(); upgrade = true;
        };
        for (const [name] of schema) {
          current(); const store = tx.objectStore(name);
          if (name === 'meta') {
            const seen = new Set<string>(), cursor = store.openKeyCursor(); let bytes = 0;
            cursor.onerror = () => fail(cursor.error ?? new DeviceSetupSeedMigrationHeld());
            cursor.onsuccess = () => { try {
              current(); const row = cursor.result;
              if (!row) { if (seen.size !== expected.size) held(); done(); return; }
              const key = row.key;
              if (typeof key !== 'string' || key.length > 256 || seen.size >= 33 || seen.has(key) || !expected.has(key)) held();
              // Refuse unknown keys without cloning their potentially unbounded native value.
              const get = store.get; current(); const value = get.call(store, key);
              value.onerror = () => fail(value.error ?? new DeviceSetupSeedMigrationHeld());
              value.onsuccess = () => { try {
                current(); const raw: unknown = value.result;
                if (typeof raw !== 'string' || raw.length > DEVICE_SETUP_ENTRY_MAX_SEALED_CHARS || raw !== expected.get(key)) held();
                if ((bytes += wireBytes(key) + wireBytes(raw)) > 2 * 1024 * 1024) held();
                seen.add(key); current(); row.continue();
              } catch (error) { fail(error); } };
            } catch (error) { fail(error); } };
          } else {
            const cursor = store.openKeyCursor(); cursor.onerror = () => fail(cursor.error ?? new DeviceSetupSeedMigrationHeld());
            cursor.onsuccess = () => { try { current(); if (cursor.result) held(); done(); } catch (error) { fail(error); } };
          }
        }
      } catch (error) { fail(error); }
    };
    // Blocked is still pending physical ownership, never absence or permission to recreate.
  });
}
