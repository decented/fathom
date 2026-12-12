import { sha256 } from '@noble/hashes/sha2.js';
import { HEX32, HEX64, toHex, utf8 } from '../../core/bytes';
import { DEVICE_SETUP_INDEX_META_NAME, DEVICE_SETUP_META_PREFIX, isSealedMetaName } from '../../core/keys/meta-seal';
import { factMetadataOf } from '../../core/store/fact-metadata';
import { dbName, META } from '../../core/store/store';
import { isCanonicalL } from '../../core/facts/order';
import { captureEpochConfig } from '../../core/sync/epoch-fanout-metadata';
import { DEVICE_SETUP_ENTRY_MAX_SEALED_CHARS, DEVICE_SETUP_OPEN_MAX_BYTES } from '../../core/sync/device-setup-metadata';
import { EPOCH_HELD_MAX_BYTES } from '../../core/sync/device-epoch-held';

type Value = null | string | number | boolean | readonly Value[] | { readonly [name: string]: Value };
export interface DeviceSetupRemovalCell { readonly key: string | readonly string[]; readonly value: Value }
export interface DeviceSetupRemovalImage {
  readonly device: string;
  readonly nativeVersion: 1 | 2 | 3;
  readonly stores: Readonly<Record<string, readonly DeviceSetupRemovalCell[]>>;
}
export class DeviceSetupRemovalImageHeld extends Error {
  constructor(readonly reason: 'absent' | 'unsupported-schema' | 'invalid-image' | 'scope-too-large' | 'retired') { super('Device setup removal image: ' + reason); }
}
function held(reason: DeviceSetupRemovalImageHeld['reason']): never { throw new DeviceSetupRemovalImageHeld(reason); }
type Definition = readonly [string, string | string[] | null, Readonly<Record<string, string>>];
function definitions(version: number): readonly Definition[] {
  return [
    ['events', 'id', { v: 'v', kind: 'kind', author: 'author' }], ['parked', 'id', { author: 'author' }], ['outbox', 'id', {}],
    ['blobs', 'sha256', {}], ['deleted', ['type', 'id'], {}], ['drafts', 'id', {}], ['meta', null, {}],
    ...(version >= 2 ? [['blob-meta', 'sha256', {}] as Definition] : []),
    ...(version >= 3 ? [['fact-meta', ['source', 'id'], {}] as Definition] : []),
  ];
}
const floorNames: readonly string[] = [META.counter, META.highWater, META.anchor, META.familyId, META.records, META.mode, META.metaLock];
function metadataName(key: unknown): key is string {
  if (typeof key !== 'string' || key.length > 256) return false;
  if (key === META.schema || floorNames.includes(key)) return true;
  try { return key.startsWith(DEVICE_SETUP_META_PREFIX) && isSealedMetaName(key); } catch { return false; }
}
function physicalKey(name: string, key: unknown): string | readonly string[] {
  if (name === 'meta') { if (!metadataName(key)) held('invalid-image'); return key; }
  if (name === 'events' || name === 'parked') { if (typeof key !== 'string' || !HEX64.test(key)) held('invalid-image'); return key; }
  if (name === 'outbox') { if (typeof key !== 'string' || !/^event:[0-9a-f]{64}$/.test(key)) held('invalid-image'); return key; }
  if (!Array.isArray(key) || key.length !== 2 || typeof key[0] !== 'string' || typeof key[1] !== 'string') held('invalid-image');
  if (name === 'deleted') { if (!['event', 'blob'].includes(key[0]) || !HEX64.test(key[1])) held('invalid-image'); }
  else if (name === 'fact-meta') { if (!(key[0] === 'state' && key[1] === 'revision') && (!['events', 'parked'].includes(key[0]) || !HEX64.test(key[1]))) held('invalid-image'); }
  else held('invalid-image');
  return Object.freeze([key[0], key[1]]);
}
function ownRow(raw: unknown, required: readonly string[], optional: readonly string[], check: () => void): Record<string, unknown> {
  check(); if (!raw || typeof raw !== 'object' || Array.isArray(raw)) held('invalid-image');
  const prototype = Object.getPrototypeOf(raw); check();
  if (prototype !== null && prototype !== Object.prototype || Object.getOwnPropertySymbols(raw).length) held('invalid-image');
  const row: Record<string, unknown> = Object.create(null); let visits = 0;
  for (const name in raw) {
    check(); if (++visits > required.length + optional.length) held('invalid-image'); if (!Object.hasOwn(raw, name)) continue;
    if (!required.includes(name) && !optional.includes(name)) held('invalid-image');
    const descriptor = Object.getOwnPropertyDescriptor(raw, name); check();
    if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) held('invalid-image'); row[name] = descriptor.value;
  }
  if (required.some(name => !Object.hasOwn(row, name))) held('invalid-image'); return row;
}
function number(value: unknown, integer = false): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && !Object.is(value, -0) && (!integer || Number.isSafeInteger(value));
}
function hex(value: unknown): value is string { return typeof value === 'string' && HEX64.test(value); }
function typedRow(name: string, key: string | readonly string[], raw: unknown, check: () => void): Value {
  if (name === 'meta') { if (typeof raw !== 'string') held('invalid-image'); return raw; }
  let row: Record<string, unknown>;
  if (name === 'events') {
    row = ownRow(raw, ['id', 'wire', 'kind', 'author', 'v', 'c', 'authored', 'storedAt'], ['imported'], check);
    if (row.id !== key || !hex(row.author) || typeof row.wire !== 'string' || !number(row.kind, true)
      || row.v !== null && (typeof row.v !== 'string' || !HEX32.test(row.v)) || row.c !== null && !number(row.c, true)
      || typeof row.authored !== 'boolean' || !number(row.storedAt)) held('invalid-image');
  } else if (name === 'parked') {
    row = ownRow(raw, ['id', 'wire', 'author', 'reason', 'since', 'nextRetry'], ['imported'], check);
    if (row.id !== key || !hex(row.author) || typeof row.wire !== 'string' || typeof row.reason !== 'string'
      || !number(row.since) || row.nextRetry !== null && !number(row.nextRetry)) held('invalid-image');
  } else if (name === 'outbox') {
    const captured = captureEpochConfig(raw, check); row = ownRow(captured, ['id', 'type', 'ref', 'relays', 'createdAt'], ['needs'], check);
    if (row.id !== key || row.type !== 'event' || !hex(row.ref) || key !== 'event:' + row.ref || !number(row.createdAt)
      || !row.relays || typeof row.relays !== 'object' || Array.isArray(row.relays)) held('invalid-image');
    for (const [relay, receipt] of Object.entries(row.relays)) {
      check(); if (!relay || relay.length > 4096) held('invalid-image');
      const entry = ownRow(receipt, ['state', 'attempts', 'nextAt'], ['note'], check);
      if (!['pending', 'ok', 'refused'].includes(entry.state as string) || !number(entry.attempts, true)
        || entry.nextAt !== null && !number(entry.nextAt) || Object.hasOwn(entry, 'note') && typeof entry.note !== 'string') held('invalid-image');
    }
    if (Object.hasOwn(row, 'needs') && (!Array.isArray(row.needs) || row.needs.some(value => !hex(value)))) held('invalid-image');
  } else if (name === 'deleted') {
    row = ownRow(raw, ['id', 'type', 'author', 'c', 'at'], ['l', 'cause'], check);
    if (!Array.isArray(key) || row.type !== key[0] || row.id !== key[1] || row.author !== null && !hex(row.author)
      || row.c !== null && !number(row.c, true) || !number(row.at)
      || Object.hasOwn(row, 'l') && row.l !== null && (typeof row.l !== 'string' || !isCanonicalL(row.l))
      || Object.hasOwn(row, 'cause') && row.cause !== null && !hex(row.cause)) held('invalid-image');
  } else {
    if (!Array.isArray(key)) held('invalid-image');
    if (key[0] === 'state') {
      row = ownRow(raw, ['source', 'id', 'value'], [], check);
      if (row.source !== 'state' || row.id !== 'revision' || !number(row.value, true)) held('invalid-image');
    } else {
      row = ownRow(raw, ['source', 'id', 'author', 'tierId', 'createdAt', 'epochId', 'header'], [], check);
      if (row.source !== key[0] || row.id !== key[1] || !hex(row.author) || typeof row.tierId !== 'string' || !HEX32.test(row.tierId)
        || typeof row.createdAt !== 'number' || !Number.isInteger(row.createdAt) || Object.is(row.createdAt, -0)
        || row.header !== 'known' && row.header !== 'unsupported'
        || (row.header === 'unsupported' ? row.epochId !== null : typeof row.epochId !== 'string')) held('invalid-image');
    }
  }
  if (Object.hasOwn(row, 'imported') && typeof row.imported !== 'boolean') held('invalid-image');
  return row as Value;
}

/** Count actual UTF8/JSON escaping without allocating a whole encoded/stringified value. */
function stringBytes(value: string, escaped: boolean, limit: number, check: () => void): number {
  let bytes = escaped ? 2 : 0;
  for (let index = 0; index < value.length; index++) {
    if ((index & 255) === 0) check();
    const unit = value.charCodeAt(index);
    if (escaped && (unit === 34 || unit === 92 || unit < 32)) bytes += unit === 34 || unit === 92 || [8, 9, 10, 12, 13].includes(unit) ? 2 : 6;
    else if (unit < 128) bytes++;
    else if (unit < 2048) bytes += 2;
    else if (unit >= 0xd800 && unit <= 0xdbff && index + 1 < value.length && value.charCodeAt(index + 1) >= 0xdc00 && value.charCodeAt(index + 1) <= 0xdfff) { bytes += 4; index++; }
    else if (unit >= 0xd800 && unit <= 0xdfff) bytes += escaped ? 6 : 3;
    else bytes += 3;
    if (bytes > limit) held('scope-too-large');
  }
  check(); if (bytes > limit) held('scope-too-large'); return bytes;
}
function jsonBytes(value: Value, limit: number, check: () => void): number {
  let bytes = 0;
  const add = (count: number): void => { bytes += count; if (bytes > limit) held('scope-too-large'); };
  const visit = (item: Value): void => {
    check();
    if (item === null) { add(4); return; }
    if (typeof item === 'string') { add(stringBytes(item, true, limit - bytes, check)); return; }
    if (typeof item === 'boolean') { add(item ? 4 : 5); return; }
    if (typeof item === 'number') { if (!Number.isFinite(item) || Object.is(item, -0)) held('invalid-image'); add(JSON.stringify(item).length); return; }
    add(2);
    if (Array.isArray(item)) { for (let index = 0; index < item.length; index++) { if (index) add(1); visit(item[index]!); } }
    else {
      let count = 0;
      for (const name of Object.keys(item)) { if (count++) add(1); add(stringBytes(name, true, limit - bytes, check)); add(1); visit((item as Record<string, Value>)[name]!); }
    }
  };
  visit(value); return bytes;
}
function freezeOwned<T>(value: T, check: () => void): T {
  check();
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const item of Object.values(value)) freezeOwned(item, check);
    Object.freeze(value);
  }
  return value;
}

/** Observation only: no ownership, erasure, migration, root or ready grant. The caller retains
 * actual profile/native/key writers, authenticates this one image, and later compares the
 * entire physical image inside any destructive transaction. Native placement and optional
 * property presence remain explicit; this never reconstructs an image from Store.readAll(). */
export async function readDeviceSetupRemovalImage(args: {
  factory: IDBFactory; device: string; check(): void;
}): Promise<DeviceSetupRemovalImage> {
  const image = await readOwned(args); args.check(); return image;
}
async function readOwned(args: { factory: IDBFactory; device: string; check(): void }): Promise<DeviceSetupRemovalImage> {
  let db: IDBDatabase | null = null, changed = false, failed = false, failure: unknown;
  const latch = (error: unknown): unknown => { if (!failed) { failed = true; failure = error; } return failure; };
  const current = (): void => {
    if (failed) throw failure;
    try { args.check(); if (changed) held('retired'); } catch (error) { throw latch(error); }
  };
  try {
    current(); const device = args.device; current(); if (!hex(device)) held('invalid-image');
    const factory = args.factory; current();
    db = await new Promise<IDBDatabase>((resolve, reject) => {
      current(); const open = factory.open; current(); const request = open.call(factory, dbName(device)); let temporary: IDBDatabase | null = null, missing = false;
      const close = (): void => { try { temporary?.close(); } catch (error) { latch(error); } };
      request.onupgradeneeded = () => {
        temporary = request.result; missing = true;
        try { current(); } catch (error) { latch(error); }
        try { request.transaction!.abort(); }
        catch (error) { latch(error); try { request.transaction?.abort(); } catch { /* retain actual terminal */ } }
      };
      request.onerror = () => { try { current(); } catch (error) { latch(error); } close(); reject(failed ? failure : missing ? new DeviceSetupRemovalImageHeld('absent') : request.error); };
      request.onsuccess = () => {
        try { current(); } catch (error) { latch(error); }
        if (failed || missing) { temporary = request.result; close(); reject(failed ? failure : new DeviceSetupRemovalImageHeld('absent')); }
        else resolve(request.result);
      };
    });
    db.onversionchange = () => { changed = true; try { db?.close(); } catch (error) { latch(error); } }; current();
    const version = db.version; if (version !== 1 && version !== 2 && version !== 3) held('unsupported-schema');
    const schema = definitions(version); let image: DeviceSetupRemovalImage | null = null;
    await new Promise<void>((resolve, reject) => {
      current(); const transaction = db!.transaction; current(); const tx = transaction.call(db, schema.map(([name]) => name), 'readonly'); let broken = false, error: unknown;
      const fail = (caught: unknown): void => { if (!broken) { broken = true; error = latch(caught); } try { tx.abort(); } catch { /* own actual terminal */ } };
      const live = (): void => { current(); if (broken) throw error; };
      tx.onabort = () => reject(broken ? error : latch(tx.error));
      tx.oncomplete = () => { if (broken) reject(error); else { try { live(); if (image === null) held('invalid-image'); resolve(); } catch (caught) { reject(latch(caught)); } } };
      captureDeviceSetupRemovalTransaction(tx, device, version, live, captured => { image = captured; }, fail);
    });
    current(); return image!;
  } catch (error) { throw latch(error); }
  finally { try { db?.close(); } catch (error) { if (!failed) throw latch(error); } }
}


const ownedImages = new WeakSet<DeviceSetupRemovalImage>();
/** Internal shared native collector. Final capture runs synchronously in the last native
 * cursor callback, before the supplied transaction can become inactive. The caller owns
 * transaction abort/complete and must abort on any supplied failure. No auth grant. */
export function captureDeviceSetupRemovalTransaction(
  tx: IDBTransaction, device: string, version: 1 | 2 | 3, check: () => void,
  captured: (image: DeviceSetupRemovalImage) => void, fail: (error: unknown) => void,
): void {
  captureOwnedTransaction(tx, device, version, check, captured, fail, false);
}
/** Separate observational collector for ingress CAS. No rows are written by
 * this routine; only an actual complete native readwrite transaction qualifies. */
export function captureDeviceSetupIngressTransaction(
  tx: IDBTransaction, device: string, version: 1 | 2 | 3, check: () => void,
  captured: (image: DeviceSetupRemovalImage) => void, fail: (error: unknown) => void,
): void {
  captureOwnedTransaction(tx, device, version, check, captured, fail, true);
}
function captureOwnedTransaction(
  tx: IDBTransaction, device: string, version: 1 | 2 | 3, check: () => void,
  captured: (image: DeviceSetupRemovalImage) => void, fail: (error: unknown) => void, ingress: boolean,
): void {
  const schema = definitions(version), stores: Record<string, DeviceSetupRemovalCell[]> = Object.create(null);
  let totalRows = 0, totalBytes = 0, metaBytes = 0, wireSize = 0, remaining = schema.length;
  function finish(): void {
    const meta = new Map(stores.meta!.map(cell => [cell.key as string, cell.value]));
    if (!meta.has(DEVICE_SETUP_INDEX_META_NAME) || (version === 1 ? meta.has(META.schema) : meta.get(META.schema) !== String(version))) held('invalid-image');
    if (version === 3) {
      const expected = new Map<string, NonNullable<ReturnType<typeof factMetadataOf>>>();
      for (const name of ['events', 'parked'] as const) for (const cell of stores[name]!) {
        check(); const row = cell.value as { id: string; wire: string }, derived = factMetadataOf(name, row);
        if (derived) expected.set(name + ':' + row.id, derived);
      }
      let revision = false;
      for (const cell of stores['fact-meta']!) {
        check(); const key = cell.key as readonly string[];
        if (key[0] === 'state') { if (revision) held('invalid-image'); revision = true; continue; }
        const id = key[0] + ':' + key[1], derived = expected.get(id), value = cell.value as Record<string, Value>;
        if (!derived || Object.keys(derived).some(name => !Object.is((derived as unknown as Record<string, unknown>)[name], value[name]))) held('invalid-image');
        expected.delete(id);
      }
      if (!revision || expected.size) held('invalid-image');
    }
    check(); const image = freezeOwned({ device, nativeVersion: version, stores }, check); ownedImages.add(image); captured(image); check();
  }
  try {
    check();
    if (!hex(device) || ![1, 2, 3].includes(version) || !(ingress ? tx.mode === 'readwrite' : ['readonly', 'versionchange'].includes(tx.mode))) held('invalid-image');
    if (tx.db.objectStoreNames.length !== schema.length || schema.some(([name]) => !tx.db.objectStoreNames.contains(name))
      || tx.objectStoreNames.length !== schema.length || schema.some(([name]) => !tx.objectStoreNames.contains(name))) held('unsupported-schema');
      const maximumBytes = EPOCH_HELD_MAX_BYTES + 2 * DEVICE_SETUP_OPEN_MAX_BYTES;
      try {
        totalBytes = jsonBytes({ device, nativeVersion: version, stores: Object.fromEntries(schema.map(([name]) => [name, []])) }, maximumBytes, check);
        for (const [name, path, indexes] of schema) {
          check(); const store = tx.objectStore(name);
          if (store.autoIncrement || JSON.stringify(store.keyPath) !== JSON.stringify(path) || store.indexNames.length !== Object.keys(indexes).length) held('unsupported-schema');
          for (const [id, keyPath] of Object.entries(indexes)) { check(); if (!store.indexNames.contains(id)) held('unsupported-schema'); const index = store.index(id); if (index.unique || index.multiEntry || index.keyPath !== keyPath) held('unsupported-schema'); }
        }
        for (const [name] of schema) {
          check(); const rows: DeviceSetupRemovalCell[] = []; stores[name] = rows; const store = tx.objectStore(name), openCursor = store.openKeyCursor; check(); const cursor = openCursor.call(store);
          cursor.onerror = () => fail(cursor.error);
          cursor.onsuccess = () => { try {
            check(); const item = cursor.result;
            if (!item) { if (--remaining === 0) finish(); return; }
            if (name === 'blobs' || name === 'blob-meta' || name === 'drafts') held('invalid-image');
            if (rows.length >= (name === 'meta' ? 8192 : name === 'fact-meta' ? 16385 : 16384) || ++totalRows > 65536) held('scope-too-large');
            const key = physicalKey(name, item.primaryKey); check(); jsonBytes(key, 1024, check);
            const get = store.get; check(); const request = get.call(store, key as IDBValidKey);
            request.onerror = () => fail(request.error);
            request.onsuccess = () => { try {
              check(); const raw: unknown = request.result;
              // Bound raw strings before UTF8/JSON copies; unknown hidden/name keys never get values.
              if (name === 'meta') {
                if (typeof raw !== 'string' || raw.length > (key === META.metaLock ? 65536 : (key as string).startsWith(DEVICE_SETUP_META_PREFIX) ? DEVICE_SETUP_ENTRY_MAX_SEALED_CHARS : DEVICE_SETUP_OPEN_MAX_BYTES)) held('invalid-image');
                metaBytes += stringBytes(raw, false, DEVICE_SETUP_OPEN_MAX_BYTES - metaBytes, check);
                if (isSealedMetaName(key as string) && !raw.startsWith('m1:')) held('invalid-image');
              }
              const value = typedRow(name, key, raw, check);
              if (name === 'events' || name === 'parked') {
                const wire = (value as Record<string, Value>).wire as string;
                wireSize += stringBytes(wire, false, EPOCH_HELD_MAX_BYTES - wireSize, check);
                if ((stores.events?.length ?? 0) + (stores.parked?.length ?? 0) >= 16384) held('scope-too-large');
              }
              if (rows.length) totalBytes++;
              totalBytes += jsonBytes({ key, value }, maximumBytes - totalBytes, check);
              rows.push({ key, value }); check(); const next = item.continue; check(); next.call(item);
            } catch (caught) { fail(caught); } };
          } catch (caught) { fail(caught); } };
        }
      } catch (caught) { fail(caught); }
  } catch (error) { fail(error); }
}

/** Digest only a locally captured, recursively frozen complete native image. This does
 * not authenticate its cells. Stream exact JSON bytes without object toJSON hooks or
 * aggregate escaped-image/UTF8 allocations. Property order and optional presence persist. */
export function deviceSetupRemovalImageDigest(image: DeviceSetupRemovalImage, check: () => void): string {
  check(); if (!ownedImages.has(image)) held('invalid-image'); const hash = sha256.create(); let bytes = 0;
  const put = (text: string): void => { check(); const chunk = utf8(text); bytes += chunk.length; if (bytes > EPOCH_HELD_MAX_BYTES + 2 * DEVICE_SETUP_OPEN_MAX_BYTES) held('scope-too-large'); hash.update(chunk); check(); };
  const string = (value: string): void => {
    put('"');
    for (let offset = 0; offset < value.length;) {
      check(); let end = Math.min(value.length, offset + 1024);
      const last = value.charCodeAt(end - 1), next = value.charCodeAt(end);
      if (end < value.length && last >= 0xD800 && last <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF) end--;
      put(JSON.stringify(value.slice(offset, end)).slice(1, -1)); offset = end;
    }
    put('"');
  };
  const visit = (value: unknown): void => {
    check();
    if (typeof value === 'string') string(value);
    else if (Array.isArray(value)) { put('['); for (let index = 0; index < value.length; index++) { if (index) put(','); visit(value[index]); } put(']'); }
    else if (value !== null && typeof value === 'object') { put('{'); let first = true; for (const name of Object.keys(value)) { if (!first) put(','); first = false; string(name); put(':'); visit((value as Record<string, unknown>)[name]); } put('}'); }
    else put(JSON.stringify(value));
  };
  try { check(); hash.update(utf8('fathom-device-setup-removal-image-v1\u0000')); check(); visit(image); check(); const digest = toHex(hash.digest()); check(); return digest; }
  finally { hash.destroy(); }
}
