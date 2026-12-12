import { HEX64 } from '../../core/bytes';
import { verifySignedEvent } from '../../core/events/event';
import { parseWire, wireJson } from '../../core/events/wire';
import { DEVICE_SETUP_INDEX_META_NAME, DEVICE_SETUP_META_PREFIX, isSealedMetaName } from '../../core/keys/meta-seal';
import { dbName, META, outboxKeyOf, type EventRow, type OutboxRow } from '../../core/store/store';
import { DEVICE_SETUP_ENTRY_MAX_SEALED_CHARS } from '../../core/sync/device-setup-metadata';
import { DEVICE_SETUP_ENVELOPE_MAX_BYTES } from '../../core/sync/device-setup-message';
import { wireBytes } from '../../core/sync/record-wrap';

export class DeviceSetupHelloStageHeld extends Error {
  constructor() { super('Initial device setup hello staging cannot be admitted'); this.name = 'DeviceSetupHelloStageHeld'; }
}
function held(): never { throw new DeviceSetupHelloStageHeld(); }
function object(input: unknown, fields: readonly string[], optional: readonly string[], check: () => void): Record<string, unknown> {
  check(); if (!input || typeof input !== 'object') held(); const prototype = Object.getPrototypeOf(input); check();
  if (prototype !== null && prototype !== Object.prototype || Object.getOwnPropertySymbols(input).length) held();
  const result: Record<string, unknown> = Object.create(null); let visits = 0;
  for (const name in input) {
    check(); if (++visits > fields.length + optional.length) held(); if (!Object.hasOwn(input, name)) continue;
    if (!fields.includes(name) && !optional.includes(name)) held(); const property = Object.getOwnPropertyDescriptor(input, name); check();
    if (!property || !property.enumerable || !Object.hasOwn(property, 'value')) held(); result[name] = property.value;
  }
  if (fields.some(name => !Object.hasOwn(result, name))) held(); return result;
}
function captureEvent(input: unknown, check: () => void): EventRow {
  const value = object(input, ['id', 'wire', 'kind', 'author', 'v', 'c', 'authored', 'storedAt'], ['imported'], check);
  if (typeof value.id !== 'string' || !HEX64.test(value.id) || typeof value.author !== 'string' || !HEX64.test(value.author)
    || typeof value.wire !== 'string' || value.wire.length > DEVICE_SETUP_ENVELOPE_MAX_BYTES || wireBytes(value.wire) > DEVICE_SETUP_ENVELOPE_MAX_BYTES
    || value.kind !== 1059 || value.v !== null || value.c !== null || value.authored !== false || Object.hasOwn(value, 'imported') && value.imported !== false
    || typeof value.storedAt !== 'number' || !Number.isSafeInteger(value.storedAt) || value.storedAt < 0) held();
  check(); const event = verifySignedEvent(parseWire(value.wire)); check();
  if (!event || event.kind !== 1059 || event.id !== value.id || event.pubkey !== value.author || wireJson(event) !== value.wire
    || event.tags.length !== 1 || event.tags[0]!.length !== 2 || event.tags[0]![0] !== 'p' || !HEX64.test(event.tags[0]![1]!)) held();
  return Object.freeze({ id: value.id, wire: value.wire, kind: 1059, author: value.author, v: null, c: null, authored: false, storedAt: value.storedAt,
    ...(Object.hasOwn(value, 'imported') ? { imported: false } : {}) });
}
function captureQueue(input: unknown, event: EventRow, check: () => void): OutboxRow {
  const value = object(input, ['id', 'type', 'ref', 'relays', 'createdAt'], [], check); object(value.relays, [], [], check);
  if (value.type !== 'event' || value.ref !== event.id || value.id !== outboxKeyOf({ type: 'event', ref: event.id }) || value.createdAt !== event.storedAt) held();
  return Object.freeze({ id: value.id, type: 'event', ref: event.id, relays: Object.freeze({}), createdAt: event.storedAt });
}
function captureMeta(input: Readonly<Record<string, string>>, check: () => void): ReadonlyMap<string, string> {
  check(); if (!input || typeof input !== 'object') held(); const prototype = Object.getPrototypeOf(input); check();
  if (prototype !== null && prototype !== Object.prototype || Object.getOwnPropertySymbols(input).length) held();
  const result = new Map<string, string>(); let visits = 0, bytes = 0;
  for (const name in input) {
    check(); if (++visits > 33) held(); if (!Object.hasOwn(input, name)) continue;
    const property = Object.getOwnPropertyDescriptor(input, name); check();
    if (!property || !property.enumerable || !Object.hasOwn(property, 'value') || typeof property.value !== 'string' || name.length > 256) held(); const value: string = property.value;
    if (name === META.schema) { if (value !== '3') held(); }
    else if (!name.startsWith(DEVICE_SETUP_META_PREFIX) || !isSealedMetaName(name) || !value.startsWith('m1:') || value.length > DEVICE_SETUP_ENTRY_MAX_SEALED_CHARS) held();
    if ((bytes += wireBytes(name) + wireBytes(value)) > 2 * 1024 * 1024) held(); result.set(name, value);
  }
  if (!result.has(DEVICE_SETUP_INDEX_META_NAME) || result.get(META.schema) !== '3' || result.size > 33) held(); return result;
}
const DEFINITIONS: readonly [string, string | string[] | null, Record<string, string>][] = [
  ['events', 'id', { v: 'v', kind: 'kind', author: 'author' }], ['parked', 'id', { author: 'author' }], ['outbox', 'id', {}],
  ['blobs', 'sha256', {}], ['blob-meta', 'sha256', {}], ['fact-meta', ['source', 'id'], {}], ['deleted', ['type', 'id'], {}], ['drafts', 'id', {}], ['meta', null, {}],
];

/** Exact original hello pair only, after caller-owned actual bootstrap/registry/key/lease proof.
 * Old readonly Store facade must have physically retired; caller retains actual writer and
 * protected owner. Existing current-v3 only, all physical admission and writes in one tx.
 * Missing both rows+revision0 stages pair+revision1; exact both+revision1 is a no-write retry.
 * Never rewrite seed ciphertext, recover partial pairs, repair metadata or open a session. */
export async function stageDeviceSetupInitialHello(args: {
  factory: IDBFactory; device: string; meta: Readonly<Record<string, string>>; event: EventRow; queue: OutboxRow;
  staged(): void; check(): void;
}): Promise<'staged' | 'already-staged'> {
  args.check(); const check = args.check, current = (): void => { check.call(args); }; current(); const factory = args.factory; current(); const device = args.device; current();
  if (typeof device !== 'string' || !HEX64.test(device)) held();
  const expected = captureMeta(args.meta, current), event = captureEvent(args.event, current), queue = captureQueue(args.queue, event, current); current();
  const staged = args.staged; current(); if (typeof staged !== 'function') held();
  let db: IDBDatabase | null = null, changed = false;
  const live = (): void => { current(); if (changed) held(); };
  try {
    current(); const open = factory.open; current();
    db = await new Promise<IDBDatabase>((yes, no) => {
      const request = open.call(factory, dbName(device)); let temporary: IDBDatabase | null = null, missing = false, failed = false, failure: unknown;
      request.onupgradeneeded = () => {
        temporary = request.result; missing = true;
        try { request.transaction!.abort(); }
        catch (error) { failed = true; failure = error; try { request.transaction?.abort(); } catch { /* retain actual open terminal */ } }
      };
      request.onerror = () => { temporary?.close(); no(failed ? failure : missing ? new DeviceSetupHelloStageHeld() : request.error ?? new DeviceSetupHelloStageHeld()); };
      request.onsuccess = () => { if (failed || missing) { request.result.close(); no(failed ? failure : new DeviceSetupHelloStageHeld()); } else yes(request.result); };
    });
    db.onversionchange = () => { changed = true; db?.close(); }; live();
    if (db.version !== 3 || db.objectStoreNames.length !== DEFINITIONS.length || DEFINITIONS.some(([name]) => !db!.objectStoreNames.contains(name))) held();
    return await new Promise<'staged' | 'already-staged'>((yes, no) => {
      // Strict: words and then the hello follow this, and a power cut must not lose rows the other device may have answered.
      live(); const tx = db!.transaction(DEFINITIONS.map(([name]) => name), 'readwrite', { durability: 'strict' }); let failed = false, failure: unknown, result: 'staged' | 'already-staged' | null = null;
      let remaining = DEFINITIONS.length, hasEvent = false, hasQueue = false, revision: number | null = null;
      const fail = (error: unknown): void => { if (!failed) { failed = true; failure = error; } try { tx.abort(); } catch { /* own actual terminal */ } };
      const checkTx = (): void => { live(); if (failed) throw failure; };
      tx.onabort = () => no(failed ? failure : tx.error ?? new DeviceSetupHelloStageHeld());
      tx.oncomplete = () => { if (failed) no(failure); else { try { if (!result) held(); staged.call(args); checkTx(); yes(result); } catch (error) { no(error); } } };
      function request<T>(start: () => IDBRequest<T>, accept: (value: T) => void): void {
        try { checkTx(); const actual = start(); actual.onerror = () => fail(actual.error ?? new DeviceSetupHelloStageHeld()); actual.onsuccess = () => { try { checkTx(); accept(actual.result); } catch (error) { fail(error); } }; }
        catch (error) { fail(error); }
      }
      const done = (): void => {
        checkTx(); if (failed || --remaining !== 0) return;
        if (hasEvent !== hasQueue || revision !== (hasEvent ? 1 : 0)) held();
        if (hasEvent) { result = 'already-staged'; return; }
        request(() => { const store = tx.objectStore('events'), add = store.add; checkTx(); return add.call(store, event); }, () => {});
        request(() => { const store = tx.objectStore('outbox'), add = store.add; checkTx(); return add.call(store, queue); }, () => {});
        request(() => { const store = tx.objectStore('fact-meta'), put = store.put; checkTx(); return put.call(store, { source: 'state', id: 'revision', value: 1 }); }, () => {});
        checkTx(); result = 'staged';
      };
      try {
        for (const [name, path, indexes] of DEFINITIONS) {
          checkTx(); const store = tx.objectStore(name);
          if (store.autoIncrement || JSON.stringify(store.keyPath) !== JSON.stringify(path) || store.indexNames.length !== Object.keys(indexes).length) held();
          for (const [id, keyPath] of Object.entries(indexes)) { const index = store.index(id); if (index.unique || index.multiEntry || index.keyPath !== keyPath) held(); }
        }
        for (const [name] of DEFINITIONS) {
          const store = tx.objectStore(name), seen = new Set<string>(); let bytes = 0;
          request(() => store.openKeyCursor(), function cursor(row) {
            if (!row) { if (name === 'meta' && seen.size !== expected.size || name === 'fact-meta' && seen.size !== 1) held(); done(); return; }
            const key = row.key;
            if (name === 'meta') { if (typeof key !== 'string' || key.length > 256 || seen.size >= 33 || seen.has(key) || !expected.has(key)) held(); }
            else if (name === 'events' || name === 'outbox') { if (typeof key !== 'string' || seen.size || key !== (name === 'events' ? event.id : queue.id)) held(); }
            else if (name === 'fact-meta') { if (!Array.isArray(key) || key.length !== 2 || key[0] !== 'state' || key[1] !== 'revision' || seen.size) held(); }
            else held();
            request(() => { const get = store.get; checkTx(); return get.call(store, key); }, raw => {
              if (name === 'meta') { if (typeof raw !== 'string' || raw.length > DEVICE_SETUP_ENTRY_MAX_SEALED_CHARS || raw !== expected.get(key as string)) held(); if ((bytes += wireBytes(key as string) + wireBytes(raw)) > 2 * 1024 * 1024) held(); }
              else if (name === 'events') { if (JSON.stringify(captureEvent(raw, checkTx)) !== JSON.stringify(event)) held(); hasEvent = true; }
              else if (name === 'outbox') { if (JSON.stringify(captureQueue(raw, event, checkTx)) !== JSON.stringify(queue)) held(); hasQueue = true; }
              else { const value = object(raw, ['source', 'id', 'value'], [], checkTx); if (value.source !== 'state' || value.id !== 'revision' || ![0, 1].includes(value.value as number)) held(); revision = value.value as number; }
              seen.add(name === 'fact-meta' ? 'revision' : key as string); checkTx();
              request(() => { row.continue(); return row.request; }, cursor);
            });
          });
        }
      } catch (error) { fail(error); }
    });
  } finally { db?.close(); }
}
