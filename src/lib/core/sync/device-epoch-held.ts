import { trustStored, type VerifiedEvent } from '../events/event';
import { parseWire } from '../events/wire';
import type { Store } from '../store/store';
import { DeviceEpochEnvelopeError } from './device-epoch-envelope';
import { wireBytes } from './record-wrap';

export const EPOCH_HELD_MAX_ROWS = 16384;
export const EPOCH_HELD_MAX_BYTES = 32 * 1024 * 1024;
/** Anyone may publish a wrap to a device key and it stays in the store, so no proof counts wraps toward the two limits above: a stranger's wraps must not stop a source (02 §3),
 * an epoch delivery, a fan-out or its publication (05 §9). No proof reads a wrap, so these bound only the memory and the parsing of a read of the store: past them it is too large. */
export const SOURCE_WRAPS_MAX_ROWS = 262_144;
export const SOURCE_WRAPS_MAX_BYTES = 256 * 1024 * 1024;
export const EPOCH_WRAP_MAX_ROWS = 256;
export const EPOCH_WRAP_MAX_BYTES = 8 * 1024 * 1024;
/** Opening a wrap costs about 5 ms and the check holds the writer lock, so it looks at this many and lets the delivery be kept past them. */
export const EPOCH_RETENTION_MAX_OPENS = 4096;

type Rows = Awaited<ReturnType<Store['readAll']>>;
export interface EpochHeld {
  facts: VerifiedEvent[];
  wraps: { id: string; wire: string }[];
  known: ReadonlySet<string>;
}
/** Capture and bound every row occurrence before parsing; stored kind metadata never selects the proof subset, only which limit a row counts toward. */
export function inspectEpochHeld(rows: Pick<Rows, 'events' | 'parked'>, current: () => void): EpochHeld {
  current();
  const events = rows.events; current();
  const parked = rows.parked; current();
  if (!Array.isArray(events) || !Array.isArray(parked)) throw new DeviceEpochEnvelopeError('invalid-local-state');
  const eventCount = events.length, parkedCount = parked.length;
  // Every occurrence is counted before any wire is touched.
  const isWrap = (row: unknown): boolean => (row as { kind?: unknown }).kind === 1059;
  if (eventCount + parkedCount > EPOCH_HELD_MAX_ROWS + SOURCE_WRAPS_MAX_ROWS) throw new DeviceEpochEnvelopeError('scope-too-large');
  let counted = 0;
  for (let index = 0; index < eventCount; index++) if (!isWrap(events[index])) counted++;
  current();
  if (counted + parkedCount > EPOCH_HELD_MAX_ROWS || eventCount - counted > SOURCE_WRAPS_MAX_ROWS) throw new DeviceEpochEnvelopeError('scope-too-large');
  const captured: { id: string; wire: string }[] = [];
  let bytes = 0, wrapBytes = 0;
  for (let index = 0; index < eventCount + parkedCount; index++) {
    const row = index < eventCount ? events[index]! : parked[index - eventCount]!;
    const wrap = index < eventCount && isWrap(row); current();
    const { id, wire } = row; current();
    if (typeof wire !== 'string') throw new DeviceEpochEnvelopeError('invalid-local-state');
    if (wrap) {
      wrapBytes += wireBytes(wire);
      if (wrapBytes > SOURCE_WRAPS_MAX_BYTES) throw new DeviceEpochEnvelopeError('scope-too-large');
      captured.push({ id, wire }); continue;
    }
    if (wire.length > EPOCH_HELD_MAX_BYTES - bytes) throw new DeviceEpochEnvelopeError('scope-too-large');
    bytes += wireBytes(wire);
    if (bytes > EPOCH_HELD_MAX_BYTES) throw new DeviceEpochEnvelopeError('scope-too-large');
    captured.push({ id, wire });
  }
  if (events.length !== eventCount || parked.length !== parkedCount) throw new DeviceEpochEnvelopeError('invalid-local-state');
  const facts = new Map<string, VerifiedEvent>(), wraps: EpochHeld['wraps'] = [], known = new Set<string>();
  for (const row of captured) {
    current(); const event = trustStored(parseWire(row.wire)); current();
    if (!event || event.id !== row.id) continue;
    known.add(event.id);
    if (event.kind === 4460) facts.set(event.id, event);
    if (event.kind === 1059) wraps.push(row);
  }
  return { facts: [...facts.values()], wraps, known };
}

/** Bounds what a held delivery from a sender not yet proved adds to the store (an accepted delivery's sender is proved, and is kept whatever else is held). Only wraps this device must
 * keep count: its own queue's and those from a device with authority (`mustKeep`), never a stranger's, so a stranger can't stop a delivery with wraps of their own. Nothing is opened
 * while the store holds less than the limits. This bound protects nothing against a stranger, whose wraps the ordinary pipeline keeps anyway: it limits an insider's held deliveries
 * handed in directly, and the live and paged lanes store a wrap before routing it, so they never reach it. */
export function checkEpochRetention(held: EpochHeld, incoming: { id: string; wire: string }, mustKeep: (row: { id: string; wire: string }) => boolean): void {
  if (held.known.has(incoming.id)) return;
  const size = wireBytes(incoming.wire);
  let total = size;
  for (const row of held.wraps) total += wireBytes(row.wire);
  if (held.wraps.length + 1 <= EPOCH_WRAP_MAX_ROWS && total <= EPOCH_WRAP_MAX_BYTES) return;
  let count = 1, bytes = size, looked = 0;
  for (const row of held.wraps) {
    if (++looked > EPOCH_RETENTION_MAX_OPENS) return;
    if (!mustKeep(row)) continue;
    bytes += wireBytes(row.wire);
    if (++count > EPOCH_WRAP_MAX_ROWS || bytes > EPOCH_WRAP_MAX_BYTES) throw new DeviceEpochEnvelopeError('scope-too-large');
  }
}
