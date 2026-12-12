import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { HEX64, utf8 } from '../bytes';
import type { DeviceKey } from '../events/fact-event';
import { OpeningScope } from '../opening';
import type { DeletedRow, EventRow, OutboxRow, Store } from '../store/store';
import { captureEpochFanoutRows } from './epoch-fanout-retry';
import { assertRecordSender, RecordFanoutError } from './record-wrap';
import type { RetainedRecordOriginDeps, RetainedRecordRows } from './retained-record-origin';

export function invalidRetainedOrigin(): never { throw new RecordFanoutError('invalid-local-state'); }
export const retainedHex64 = (value: unknown): value is string => typeof value === 'string' && value.length === 64 && HEX64.test(value);

/** Own a private child through actual reads/cleanup; the surrounding caller owns
 * its writer and actual context. Preserve an earlier failure even when falsy. */
export async function withRetainedOriginScope<T>(deps: Pick<RetainedRecordOriginDeps, 'check' | 'signal'>, read: (scope: OpeningScope, current: () => void) => Promise<T>): Promise<T> {
  const checkOwner = deps.check; checkOwner.call(deps);
  const signal = deps.signal; checkOwner.call(deps);
  const scope = new OpeningScope(signal), current = (): void => { scope.check(); checkOwner.call(deps); scope.check(); };
  let outcome: PromiseSettledResult<T>;
  try { current(); outcome = { status: 'fulfilled', value: await read(scope, current) }; }
  catch (reason) { outcome = { status: 'rejected', reason }; }
  scope.cancel();
  const [retired] = await Promise.allSettled([scope.retired()]);
  if (outcome.status === 'rejected') throw outcome.reason;
  if (retired.status === 'rejected') throw retired.reason;
  return outcome.value;
}

function fields<T extends object, K extends keyof T>(value: T, names: readonly K[], current: () => void): Pick<T, K> {
  const result = {} as Pick<T, K>;
  for (const name of names) { current(); result[name] = value[name]; current(); }
  return result;
}
/** A finite owned cut before any metadata callback can retarget the selected row. */
export function captureRetainedOriginCut(held: RetainedRecordRows, current: () => void): RetainedRecordRows {
  current(); const rawRow = held.row; current(); const rawQueue = held.queue; current(); const rawBarriers = held.barriers; current();
  const row = fields<EventRow, keyof EventRow>(rawRow, ['id', 'wire', 'kind', 'author', 'authored', 'imported', 'v', 'c', 'storedAt'], current);
  const queue = rawQueue ? fields<OutboxRow, keyof OutboxRow>(rawQueue, ['id', 'type', 'ref', 'createdAt', 'relays', 'needs'], current) : undefined;
  const owned = captureEpochFanoutRows({ events: [row], parked: [], outbox: queue ? [queue] : [], blobHashes: [] }, current);
  if (!retainedHex64(row.id) || !Array.isArray(rawBarriers) || rawBarriers.length > 16384) invalidRetainedOrigin();
  const barriers: DeletedRow[] = [], count = rawBarriers.length;
  for (let index = 0; index < count; index++) {
    const barrier = fields<DeletedRow, keyof DeletedRow>(rawBarriers[index]!, ['type', 'id', 'author', 'c', 'at', 'l', 'cause'], current);
    if ((barrier.type !== 'event' && barrier.type !== 'blob') || !retainedHex64(barrier.id)) invalidRetainedOrigin();
    barriers.push(barrier);
  }
  if (rawBarriers.length !== count) invalidRetainedOrigin();
  current(); return { row: owned.events[0]!, queue: owned.outbox[0], barriers };
}
export async function readRetainedMetadata(store: Pick<Store, 'meta'>, name: string, max: number, scope: OpeningScope, current: () => void): Promise<string | null> {
  const method = store.meta; current(); const value = await scope.wait(() => method.call(store, name)); current();
  if (value !== null && (typeof value !== 'string' || value.length > max)) invalidRetainedOrigin();
  return value;
}
/** Capture the actual source once before metadata callbacks; namespace probes
 * cannot silently switch to another device through later caller getters. */
export function captureRetainedOriginDevice(device: DeviceKey, scope: OpeningScope, current: () => void): DeviceKey {
  current(); const pubkey = device.pubkey; current(); const held = device.secretKey; current();
  if (!(held instanceof Uint8Array) || held.length !== 32) invalidRetainedOrigin();
  const secretKey = Uint8Array.prototype.slice.call(held) as Uint8Array;
  scope.defer(() => { secretKey.fill(0); }); current();
  const owned = Object.freeze({ pubkey, secretKey }); assertRecordSender(owned); current(); return owned;
}
/** Same unchanged naming domain as the actual record producer; no sealing or grant. */
export function retainedRecordNamingKey(device: DeviceKey, scope: OpeningScope, current: () => void): Uint8Array {
  current(); const pubkey = device.pubkey; current(); const held = device.secretKey; current();
  if (!(held instanceof Uint8Array) || held.length !== 32) invalidRetainedOrigin();
  const secret = Uint8Array.prototype.slice.call(held) as Uint8Array, release = scope.defer(() => { secret.fill(0); });
  const salt = utf8('fathom-record-fanout-v1'), info = utf8('device-local-intent-and-proof-names');
  try {
    current(); assertRecordSender({ pubkey, secretKey: secret }); current();
    const key = hkdf(sha256, secret, salt, info, 32); scope.defer(() => { key.fill(0); }); current(); return key;
  } finally { secret.fill(0); release(); salt.fill(0); info.fill(0); }
}
