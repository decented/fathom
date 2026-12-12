import { deepFreeze, HEX64 } from '../bytes';
import { verifySignedEvent } from '../events/event';
import { parseWire, wireJson } from '../events/wire';
import { isPlainObject } from '../facts/content';
import { planOutboxV2 } from '../store/outbox-migration';
import { outboxKeyOf, type DeletedRow, type Store } from '../store/store';
import type { captureDeviceSetupSourceBoundTranscript } from './device-setup-source-bound-transcript';
import { DeviceSetupMetadataError } from './device-setup-metadata';
import { EPOCH_HELD_MAX_BYTES, SOURCE_WRAPS_MAX_BYTES, SOURCE_WRAPS_MAX_ROWS } from './device-epoch-held';
import { captureEpochConfig } from './epoch-fanout-metadata';
import { wireBytes } from './record-wrap';

type Rows = Awaited<ReturnType<Store['readAll']>>;
type Bound = ReturnType<typeof captureDeviceSetupSourceBoundTranscript>;
const MOST_EVENTS = 16384 + SOURCE_WRAPS_MAX_ROWS;
const captured = new WeakSet<object>();
const capturedBarriers = new WeakSet<object>();
function invalid(): never { throw new DeviceSetupMetadataError('invalid-local-state'); }
function large(): never { throw new DeviceSetupMetadataError('scope-too-large'); }

/** Owned complete typed barriers for the closing Store parity fence. */
export function captureDeviceSetupSourceBarriers(raw: readonly DeletedRow[], check: () => void): readonly DeletedRow[] {
  check(); if (!Array.isArray(raw)) invalid(); const count = raw.length; if (count > 16384) large();
  const rows: DeletedRow[] = [];
  for (let index = 0; index < count; index++) {
    check(); if (raw.length !== count) invalid();
    const descriptor = Object.getOwnPropertyDescriptor(raw, String(index)); check();
    if (!descriptor || !Object.hasOwn(descriptor, 'value') || !isPlainObject(descriptor.value)) invalid();
    const value = descriptor.value as object;
    const field = (name: string, optional = false): unknown => {
      const item = Object.getOwnPropertyDescriptor(value, name); check();
      if (!item && optional) return undefined;
      if (!item || !Object.hasOwn(item, 'value')) invalid(); return item.value;
    };
    const id = field('id'), type = field('type'), author = field('author'), c = field('c'), at = field('at'), l = field('l', true), cause = field('cause', true);
    if (typeof id !== 'string' || !HEX64.test(id) || type !== 'event' && type !== 'blob'
      || author !== null && (typeof author !== 'string' || !HEX64.test(author))
      || c !== null && (!Number.isSafeInteger(c) || (c as number) < 0)
      || typeof at !== 'number' || !Number.isFinite(at)
      || l !== undefined && l !== null && typeof l !== 'string'
      || cause !== undefined && cause !== null && (typeof cause !== 'string' || !HEX64.test(cause))) invalid();
    rows.push({ id, type, author: author as string | null, c: c as number | null, at, l: l as string | null | undefined, cause: cause as string | null | undefined });
  }
  check(); if (raw.length !== count) invalid(); deepFreeze(rows); capturedBarriers.add(rows); return rows;
}

/** No protected providers are needed after this conservative fence: a changed Store view
 * requires retry rather than granting an old ledger authority over new negative knowledge. */
export function deviceSetupSourceHeldUnchanged(before: Rows, after: Rows, barriersBefore: readonly DeletedRow[], barriersAfter: readonly DeletedRow[], check: () => void): boolean {
  if (!captured.has(before) || !captured.has(after) || !capturedBarriers.has(barriersBefore) || !capturedBarriers.has(barriersAfter)) invalid();
  const same = <T>(left: readonly T[], right: readonly T[], equal: (a: T, b: T) => boolean): boolean => {
    if (left.length !== right.length) return false;
    for (let index = 0; index < left.length; index++) { check(); if (!equal(left[index]!, right[index]!)) return false; }
    check(); return true;
  };
  const fields = (left: object, right: object): boolean => {
    const names = Object.keys(left); if (names.length !== Object.keys(right).length) return false;
    return names.every(name => Object.hasOwn(right, name) && Object.is((left as Record<string, unknown>)[name], (right as Record<string, unknown>)[name]));
  };
  return same(before.events, after.events, fields) && same(before.parked, after.parked, fields)
    && same(before.outbox, after.outbox, (a, b) => JSON.stringify(a) === JSON.stringify(b))
    && same(before.blobHashes, after.blobHashes, (a, b) => a === b) && same(barriersBefore, barriersAfter, fields);
}

/** Own one actual readAll result before using it for both the root proof and ciphertext
 * ownership. The stage owner returns these same rows to its private proof-store adapter. */
export function captureDeviceSetupSourceHeld(raw: Rows, check: () => void, charge: (bytes: number) => void): Rows {
  const field = (value: object, name: string): unknown => {
    check(); const descriptor = Object.getOwnPropertyDescriptor(value, name); check();
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) invalid(); return descriptor.value;
  };
  const array = (name: keyof Rows): unknown[] => {
    const value = field(raw, name); if (!Array.isArray(value) || value.length > (name === 'events' ? MOST_EVENTS : 16384)) large(); return value;
  };
  const events = array('events'), parked = array('parked'), outbox = array('outbox'), hashes = array('blobHashes');
  const counts = { events: events.length, parked: parked.length, outbox: outbox.length, hashes: hashes.length };
  const copy = <T>(values: unknown[], count: number, own: (value: unknown) => T): T[] => {
    const result: T[] = [];
    if (count > MOST_EVENTS) large();
    for (let index = 0; index < count; index++) {
      check(); if (values.length !== count) invalid(); result.push(own(field(values, String(index))));
    }
    if (values.length !== count) invalid(); return result;
  };
  let bytes = 0, counted = 0, wrapCount = 0, wrapBytes = 0;
  const row = (value: unknown, names: readonly string[], optional: readonly string[] = []): Record<string, unknown> => {
    if (!isPlainObject(value)) invalid();
    const result: Record<string, unknown> = Object.create(null);
    // A future row field must be reconciled before this writer can delete the row.
    for (const name of Object.keys(value)) if (!names.includes(name) && !optional.includes(name)) invalid();
    for (const name of [...names, ...optional.filter(name => Object.hasOwn(value, name))]) {
      const item = field(value, name);
      if (item !== null && !['string', 'number', 'boolean'].includes(typeof item)) invalid();
      result[name] = item;
    }
    if (typeof result.id !== 'string' || !HEX64.test(result.id) || typeof result.wire !== 'string') invalid();
    // Anyone may publish a wrap to this device key and it stays in the store (02 §3), so received wraps have limits of their own: they bound memory, and hold nothing short of them.
    if (result.kind === 1059) {
      wrapBytes += wireBytes(result.wire);
      if (++wrapCount > SOURCE_WRAPS_MAX_ROWS || wrapBytes > SOURCE_WRAPS_MAX_BYTES) large();
    } else {
      if (++counted > 16384) large();
      if (result.wire.length > EPOCH_HELD_MAX_BYTES - bytes) large();
      bytes += wireBytes(result.wire); if (bytes > EPOCH_HELD_MAX_BYTES) large();
    }
    check(); return result;
  };
  const owned: Rows = {
    events: copy(events, counts.events, value => row(value, ['id', 'wire', 'kind', 'author', 'v', 'c', 'authored', 'storedAt'], ['imported'])) as unknown as Rows['events'],
    parked: copy(parked, counts.parked, value => row(value, ['id', 'wire', 'author', 'reason', 'since', 'nextRetry'], ['imported'])) as unknown as Rows['parked'],
    outbox: copy(outbox, counts.outbox, value => {
      const queue = captureEpochConfig(value, check); charge(wireBytes(JSON.stringify(queue))); check(); return queue;
    }) as Rows['outbox'],
    blobHashes: copy(hashes, counts.hashes, value => { if (typeof value !== 'string' || !HEX64.test(value)) invalid(); return value; }),
  };
  try { planOutboxV2('3', owned.outbox); } catch { return invalid(); }
  for (const rows of [owned.events, owned.parked, owned.outbox]) {
    const ids = new Set<string>();
    for (const value of rows) { check(); if (ids.has(value.id)) invalid(); ids.add(value.id); }
  }
  check(); deepFreeze(owned); captured.add(owned); return owned;
}

/** All retained bound journals must still own exact local blocked rows before any selected
 * basis can reuse or retire ciphertext. This grants no authority to publish or lift barriers. */
export function inspectDeviceSetupSourceHeld(args: {
  rows: Rows; bounds: readonly Pick<Bound, 'inventory' | 'directory' | 'deliveryChain'>[]; barriers: readonly DeletedRow[]; check(): void;
}) {
  const { rows, check } = args; check(); if (!captured.has(rows)) invalid();
  const boundCount = args.bounds.length, barrierCount = args.barriers.length;
  if (boundCount > 64 || barrierCount > 16384) large();
  const each = <T>(values: readonly T[], run: (value: T) => void, count = values.length): void => {
    if (count > 16384) large();
    for (let index = 0; index < count; index++) {
      check(); if (values.length !== count) invalid(); run(values[index]!);
    }
    check(); if (values.length !== count) invalid();
  };
  const events = new Map(rows.events.map(row => [row.id, row])), parked = new Set(rows.parked.map(row => row.id));
  const queues = new Map(rows.outbox.map(row => [row.id, row]));
  const barred = new Set<string>(); each(args.barriers, row => { if (row.type === 'event') barred.add(row.id); }, barrierCount);
  const owned = new Set<string>(), reserved = new Set<string>();
  const wire = (text: string): void => {
    check(); let event; try { event = verifySignedEvent(parseWire(text)); } catch { return invalid(); }
    if (!event || event.kind !== 1059 || wireJson(event) !== text || owned.has(event.id)) invalid();
    const row = events.get(event.id), queue = queues.get(outboxKeyOf({ type: 'event', ref: event.id }));
    if (!row || !queue || parked.has(event.id) || barred.has(event.id) || row.wire !== text || row.kind !== 1059
      || row.author !== event.pubkey || row.authored !== false || row.imported !== undefined && row.imported !== false || row.v !== null || row.c !== null
      || !Number.isSafeInteger(row.storedAt) || row.storedAt < 0
      || queue.type !== 'event' || queue.ref !== event.id || queue.createdAt !== row.storedAt
      || Object.keys(queue).some(name => !['id', 'type', 'ref', 'relays', 'createdAt'].includes(name))
      || Object.keys(queue.relays).length !== 0) invalid();
    owned.add(event.id); check();
  };
  each(args.bounds, bound => {
    each(bound.deliveryChain.records, record => { if (barred.has(record.eventId)) invalid(); });
    each(bound.inventory.roots, root => { if (root.outgoing) wire(root.outgoing.wire); });
    each(bound.directory?.records ?? [], record => { if (record.wire) wire(record.wire); });
    if (bound.directory?.hello) wire(bound.directory.hello.wire);
  }, boundCount);
  check(); return Object.freeze({
    assertUnused(id: string): void {
      check(); if (!HEX64.test(id) || events.has(id) || parked.has(id) || queues.has(outboxKeyOf({ type: 'event', ref: id })) || barred.has(id) || owned.has(id) || reserved.has(id)) invalid();
      reserved.add(id);
    },
    retirement(ids: readonly string[]): { events: { del: string[] }; outbox: { del: string[] } } {
      check(); if (ids.length > owned.size) invalid(); const unique = new Set<string>();
      const count = ids.length;
      for (let index = 0; index < count; index++) {
        check(); if (ids.length !== count) invalid(); const id = ids[index]!;
        if (!owned.has(id) || unique.has(id)) invalid(); unique.add(id);
      }
      if (ids.length !== count) invalid();
      return { events: { del: [...unique] }, outbox: { del: [...unique].map(ref => outboxKeyOf({ type: 'event', ref })) } };
    },
  });
}
