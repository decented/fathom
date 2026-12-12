import { sha256 } from '@noble/hashes/sha2.js';
import { HEX64, toHex, utf8 } from '../../core/bytes';
import { factMetadataOf } from '../../core/store/fact-metadata';
import { checkMetaNameRead, dbName, META, type DeletedRow, type EventRow, type OutboxRow, type ParkedRow, type Store } from '../../core/store/store';
import { DEVICE_SETUP_OPEN_MAX_BYTES } from '../../core/sync/device-setup-metadata';
import { EPOCH_HELD_MAX_BYTES, SOURCE_WRAPS_MAX_BYTES, SOURCE_WRAPS_MAX_ROWS } from '../../core/sync/device-epoch-held';
import { captureEpochConfig } from '../../core/sync/epoch-fanout-metadata';
import { wireBytes } from '../../core/sync/record-wrap';

type Cell = { key: string | readonly string[]; value: unknown };
type Image = Readonly<Record<string, readonly Cell[]>>;
const definitions: readonly [string, string | string[] | null, Readonly<Record<string, string>>][] = [
  ['events', 'id', { v: 'v', kind: 'kind', author: 'author' }], ['parked', 'id', { author: 'author' }], ['outbox', 'id', {}],
  ['blobs', 'sha256', {}], ['deleted', ['type', 'id'], {}], ['drafts', 'id', {}], ['meta', null, {}],
  ['blob-meta', 'sha256', {}], ['fact-meta', ['source', 'id'], {}],
];
export class DeviceSetupSourceStoreHeld extends Error {
  constructor(readonly reason: 'absent' | 'unsupported-schema' | 'invalid-image' | 'scope-too-large' | 'unsupported-payload' | 'changed-image' | 'retired' | 'readonly' | 'unsupported-read') {
    super('Native source Store: ' + reason);
  }
}
function held(reason: DeviceSetupSourceStoreHeld['reason']): never { throw new DeviceSetupSourceStoreHeld(reason); }
export interface DeviceSetupSourceStoreView {
  readonly store: Store;
  readonly rawIdentitySha256: string;
  check(): void;
}

/** Source-only existing schema3 snapshot. The caller owns real selected profile
 * and Store writers throughout. Every native cell is captured/parity checked;
 * this is never a favorable accepted-row subset. Photos and drafts are not part of
 * set-up, so only their keys are read, for the parity. No creation, migration or write.
 * The returned Store is a readonly snapshot, not a second native connection:
 * its close retires that facade; this entire callback promise owns native close. */
export async function withNativeDeviceSetupSourceStore<T>(args: {
  factory: IDBFactory; device: string; check(): void; work(view: DeviceSetupSourceStoreView): Promise<T>;
}): Promise<T> {
  let db: IDBDatabase | null = null, failed = false, failure: unknown, changed = false, active = false, readable = true;
  let image: Image | null = null, value!: T;
  const latch = (error: unknown): unknown => { if (!failed) { failed = true; failure = error; } return failure; };
  const closeDb = (): void => { if (db) { try { db.close(); } catch (error) { latch(error); } db = null; } };
  const logical = args.check;
  const base = (): void => { if (failed) throw failure; try { logical.call(args); if (changed) held('retired'); } catch (error) { throw latch(error); } };
  const current = (): void => { base(); if (!active || !readable) throw latch(new DeviceSetupSourceStoreHeld('retired')); };
  function refuse(reason: DeviceSetupSourceStoreHeld['reason']): Promise<never> {
    let error: unknown; try { current(); held(reason); } catch (caught) { error = latch(caught); }
    const rejected = Promise.reject(error); void rejected.catch(() => {}); return rejected;
  }
  function read<R>(work: () => R): Promise<R> {
    try { current(); const result = work(); current(); return Promise.resolve(result); }
    catch (error) { const rejected = Promise.reject<R>(latch(error)); void rejected.catch(() => {}); return rejected; }
  }
  const rows = <R>(name: string): R[] => image![name]!.map(cell => structuredClone(cell.value) as R);
  const metadata = (): Map<string, string> => new Map(image!.meta!.map(cell => [cell.key as string, cell.value as string]));
  const store: Store = Object.freeze({
    commit: () => refuse('readonly'),
    events: () => read(() => rows<EventRow>('events')),
    parked: () => read(() => rows<ParkedRow>('parked')),
    outbox: () => read(() => rows<OutboxRow>('outbox')),
    factMetadataPage: () => refuse('unsupported-read'), factIdsHeld: () => refuse('unsupported-read'),
    blob: () => read(() => null), blobHashes: () => read(() => []), blobMetadata: () => read(() => []), blobsHeld: () => read(() => new Set<string>()),
    readAll: () => read(() => ({ events: rows<EventRow>('events'), parked: rows<ParkedRow>('parked'), outbox: rows<OutboxRow>('outbox'), blobHashes: [] })),
    deletedIds: (ids: readonly string[]) => read(() => new Set(rows<DeletedRow>('deleted').filter(row => row.type === 'event' && ids.includes(row.id)).map(row => row.id))),
    deletedBlobHashes: (ids: readonly string[]) => read(() => new Set(rows<DeletedRow>('deleted').filter(row => row.type === 'blob' && ids.includes(row.id)).map(row => row.id))),
    deletedRows: (author?: string) => read(() => rows<DeletedRow>('deleted').filter(row => author === undefined || row.author === author)),
    meta: (name: string) => read(() => { if (typeof name !== 'string' || name.length > 256) held('invalid-image'); return metadata().get(name) ?? null; }),
    metaHasPrefix: (prefix: string) => read(() => { if (typeof prefix !== 'string') held('invalid-image'); return [...metadata().keys()].some(name => name.startsWith(prefix)); }),
    metaNames: (prefix: string, limit: number) => read(() => { checkMetaNameRead(prefix, limit); const names = [...metadata().keys()].filter(name => name.startsWith(prefix)); return { names: names.slice(0, limit), more: names.length > limit }; }),
    draftIds: () => read(() => []), drafts: () => read(() => []), putDraft: () => refuse('readonly'), deleteDraft: () => refuse('readonly'),
    close: async () => { readable = false; },
  });
  const identity = (snapshot: Image): string => toHex(sha256(utf8(JSON.stringify(snapshot))));
  function capture(): Promise<Image> {
    return new Promise((resolve, reject) => {
      base(); const tx = db!.transaction(definitions.map(([name]) => name), 'readonly');
      const result: Record<string, Cell[]> = Object.create(null); let broken = false, cause: unknown, remaining = definitions.length;
      let total = 0, bytes = wireBytes(JSON.stringify(Object.fromEntries(definitions.map(([name]) => [name, []])))), metaBytes = 0, wireSize = 0, wrapSize = 0, wraps = 0, fullRows = 0;
      const fail = (error: unknown): void => { if (!broken) { broken = true; cause = latch(error); } try { tx.abort(); } catch { /* own actual terminal */ } };
      tx.onabort = () => reject(broken ? cause : latch(tx.error));
      tx.oncomplete = () => {
        try {
          base(); if (broken) throw cause; if (remaining || new Map(result.meta!.map(cell => [cell.key, cell.value])).get(META.schema) !== '3') held('invalid-image');
          const expected = new Map<string, NonNullable<ReturnType<typeof factMetadataOf>>>();
          for (const name of ['events', 'parked']) for (const cell of result[name]!) {
            base(); const row = cell.value as { id: string; wire: string }, derived = factMetadataOf(name as 'events' | 'parked', row);
            if (derived) expected.set(name + ':' + row.id, derived);
          }
          let revision = false;
          for (const cell of result['fact-meta']!) {
            base(); const key = cell.key as readonly string[], row = cell.value as Record<string, unknown>;
            if (key[0] === 'state') { if (revision || key[1] !== 'revision' || row.source !== 'state' || row.id !== 'revision' || Object.keys(row).length !== 3 || !Number.isSafeInteger(row.value) || (row.value as number) < 0) held('invalid-image'); revision = true; }
            else {
              const id = key[0] + ':' + key[1], derived = expected.get(id);
              if (!derived || Object.keys(row).length !== Object.keys(derived).length || Object.keys(derived).some(name => !Object.is(row[name], (derived as unknown as Record<string, unknown>)[name]))) held('invalid-image'); expected.delete(id);
            }
          }
          if (!revision || expected.size) held('invalid-image');
          for (const cells of Object.values(result)) { for (const cell of cells) Object.freeze(cell); Object.freeze(cells); }
          resolve(Object.freeze(result));
        } catch (error) { reject(latch(error)); }
      };
      try {
        if (db!.version !== 3 || db!.objectStoreNames.length !== definitions.length || definitions.some(([name]) => !db!.objectStoreNames.contains(name))) held('unsupported-schema');
        for (const [name, path, indexes] of definitions) {
          base(); const native = tx.objectStore(name);
          if (native.autoIncrement || JSON.stringify(native.keyPath) !== JSON.stringify(path) || native.indexNames.length !== Object.keys(indexes).length) held('unsupported-schema');
          for (const [id, keyPath] of Object.entries(indexes)) { if (!native.indexNames.contains(id)) held('unsupported-schema'); const index = native.index(id); if (index.unique || index.multiEntry || index.keyPath !== keyPath) held('unsupported-schema'); }
          result[name] = []; const counted = native.count(); counted.onerror = () => fail(counted.error);
          counted.onsuccess = () => {
            try {
              base(); const count = counted.result;
              // Received wraps have limits of their own (02 §3): the core counts the rest once it reads the rows.
              if (!Number.isSafeInteger(count) || count < 0 || count > (name === 'meta' ? 8192 : name === 'fact-meta' ? 16385 : name === 'events' ? 16384 + SOURCE_WRAPS_MAX_ROWS : 16384) || name !== 'events' && (total += count) > 65536) held('scope-too-large');
              // Photos and drafts are not part of set-up: nothing of them is read or sent. Their keys still count for the closing parity.
              const keysOnly = ['blobs', 'blob-meta', 'drafts'].includes(name);
              const scan = keysOnly ? native.openKeyCursor() : native.openCursor(); scan.onerror = () => fail(scan.error);
              scan.onsuccess = () => {
                try {
                  base(); const cursor = scan.result;
                  if (!cursor) { if (result[name]!.length !== count) held('invalid-image'); remaining--; return; }
                  const supplied = cursor.primaryKey; let key: string | readonly string[];
                  if (name === 'deleted' || name === 'fact-meta') { if (!Array.isArray(supplied) || supplied.length !== 2 || supplied.some(part => typeof part !== 'string' || part.length > 256)) held('invalid-image'); key = Object.freeze([...supplied]) as readonly string[]; }
                  else { if (typeof supplied !== 'string' || supplied.length > 256) held('invalid-image'); key = supplied; }
                  if (keysOnly) { bytes += wireBytes(JSON.stringify(key)) + 1; if (bytes > EPOCH_HELD_MAX_BYTES + 2 * DEVICE_SETUP_OPEN_MAX_BYTES) held('scope-too-large'); result[name]!.push({ key, value: null }); cursor.continue(); return; }
                  const raw = (cursor as IDBCursorWithValue).value as unknown; let value: unknown, wrap = false;
                  if (name === 'meta') {
                    if (typeof raw !== 'string' || raw.length > DEVICE_SETUP_OPEN_MAX_BYTES) held('invalid-image');
                    metaBytes += wireBytes(raw); if (metaBytes > DEVICE_SETUP_OPEN_MAX_BYTES) held('scope-too-large'); value = raw;
                  } else if (name === 'events' || name === 'parked') {
                    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || ![null, Object.prototype].includes(Object.getPrototypeOf(raw)) || typeof key !== 'string' || !HEX64.test(key)) held('invalid-image');
                    const wire = Object.getOwnPropertyDescriptor(raw, 'wire');
                    if (!wire || !wire.enumerable || !Object.hasOwn(wire, 'value') || typeof wire.value !== 'string' || wire.value.length > 1024 * 1024) held('invalid-image');
                    const length = wireBytes(wire.value), kind = Object.getOwnPropertyDescriptor(raw, 'kind');
                    wrap = name === 'events' && kind?.value === 1059;
                    if (wrap) { wrapSize += length; if (++wraps > SOURCE_WRAPS_MAX_ROWS || wrapSize > SOURCE_WRAPS_MAX_BYTES) held('scope-too-large'); }
                    else { wireSize += length; if (++fullRows > 16384) held('scope-too-large'); }
                    if (length > 1024 * 1024 || wireSize > EPOCH_HELD_MAX_BYTES) held('scope-too-large');
                    const body: Record<string, unknown> = Object.create(null); let fields = 0;
                    for (const name of Reflect.ownKeys(raw)) {
                      base(); if (typeof name !== 'string' || ++fields > 16) held('invalid-image'); if (name === 'wire') continue;
                      const field = Object.getOwnPropertyDescriptor(raw, name); if (!field || !field.enumerable || !Object.hasOwn(field, 'value')) held('invalid-image'); body[name] = field.value;
                    }
                    const metadata = captureEpochConfig(body, base) as Record<string, unknown>;
                    if (metadata.id !== key) held('invalid-image'); value = Object.freeze({ ...metadata, wire: wire.value });
                  } else {
                    value = captureEpochConfig(raw, base); if (!value || typeof value !== 'object' || Array.isArray(value)) held('invalid-image');
                    const row = value as Record<string, unknown>;
                    if (name === 'outbox' && (typeof key !== 'string' || !/^(event|blob):[0-9a-f]{64}$/.test(key) || row.id !== key)) held('invalid-image');
                    if (name === 'deleted' && (!Array.isArray(key) || !['event', 'blob'].includes(key[0]) || !HEX64.test(key[1]) || row.type !== key[0] || row.id !== key[1])) held('invalid-image');
                    if (name === 'fact-meta' && (!Array.isArray(key) || row.source !== key[0] || row.id !== key[1])) held('invalid-image');
                  }
                  const cell = { key, value }; if (!wrap) bytes += wireBytes(JSON.stringify(cell)) + 1;
                  if (bytes > EPOCH_HELD_MAX_BYTES + 2 * DEVICE_SETUP_OPEN_MAX_BYTES) held('scope-too-large');
                  result[name]!.push(cell); cursor.continue();
                } catch (error) { fail(error); }
              };
            } catch (error) { fail(error); }
          };
        }
      } catch (error) { fail(error); }
    });
  }
  try {
    base(); if (typeof args.device !== 'string' || !HEX64.test(args.device)) held('invalid-image');
    await new Promise<void>((resolve, reject) => {
      base(); const request = args.factory.open(dbName(args.device)); let missing = false;
      request.onupgradeneeded = () => { missing = true; db = request.result; try { request.transaction!.abort(); } catch (error) { latch(error); } };
      request.onerror = () => reject(latch(missing ? new DeviceSetupSourceStoreHeld('absent') : request.error));
      request.onsuccess = () => { db = request.result; try { base(); if (missing) held('absent'); if (db.version !== 3) held('unsupported-schema'); db.onversionchange = () => { changed = true; try { db?.close(); } catch (error) { latch(error); } }; resolve(); } catch (error) { reject(latch(error)); } };
    });
    base(); image = await capture(); base(); const before = identity(image); active = true;
    try { const work = args.work; current(); value = await work.call(undefined, Object.freeze({ store, rawIdentitySha256: before, check: current })); } finally { active = false; readable = false; }
    base(); const after = await capture(); base(); if (identity(after) !== before) held('changed-image');
  } catch (error) { latch(error); }
  finally { active = false; readable = false; image = null; closeDb(); }
  if (!failed) { try { base(); } catch (error) { latch(error); } }
  if (failed) throw failure; return value;
}
