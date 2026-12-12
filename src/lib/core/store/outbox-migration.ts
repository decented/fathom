import { HEX64 } from '../bytes';
import { META, outboxKeyOf, SCHEMA_VERSION, type OutboxRow, type Write } from './store';

export class StoreMigrationError extends Error {
  constructor(readonly code: 'schema-corrupt' | 'schema-newer' | 'outbox-corrupt' | 'outbox-migration-conflict', detail: string) {
    super(detail);
    this.name = 'StoreMigrationError';
  }
}

/** Clear metadata can be checked before opening or creating any sealed-meta keys. */
export function readStoreSchema(stored: unknown): number {
  if (stored === null) return 0;
  if (typeof stored !== 'string' || !/^\d{1,9}$/.test(stored)) throw new StoreMigrationError('schema-corrupt', 'corrupt schema version in the database');
  const version = Number(stored);
  if (version > SCHEMA_VERSION) throw new StoreMigrationError('schema-newer', `this database is schema version ${stored} but this app supports up to ${SCHEMA_VERSION}; update Fathom before opening it`);
  return version;
}

/** Copies JSON metadata with deterministic object order, rejecting unsupported/cyclic values instead of losing them. */
function copyMetadata(value: unknown, ancestors = new Set<object>(), depth = 0): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'object' || value === null || depth > 32 || ancestors.has(value)) throw new StoreMigrationError('outbox-corrupt', 'outbox contains invalid metadata');
  if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) throw new StoreMigrationError('outbox-corrupt', 'outbox contains invalid metadata');
  ancestors.add(value);
  try {
    if (Array.isArray(value)) return Array.from(value, (item) => copyMetadata(item, ancestors, depth + 1));
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, copyMetadata((value as Record<string, unknown>)[key], ancestors, depth + 1)]));
  } finally { ancestors.delete(value); }
}

const object = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const timestamp = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const attempts = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;

function validRow(raw: unknown, legacy: boolean): OutboxRow {
  if (!object(raw) || (raw.type !== 'event' && raw.type !== 'blob') || typeof raw.ref !== 'string' || !HEX64.test(raw.ref)) throw new StoreMigrationError('outbox-corrupt', 'outbox contains an invalid queue identity');
  const key = outboxKeyOf({ type: raw.type, ref: raw.ref });
  const bad = (): never => { throw new StoreMigrationError('outbox-corrupt', `outbox contains invalid metadata for ${key}`); };
  if (raw.id !== key && (!legacy || raw.id !== raw.ref)) bad();
  if (!timestamp(raw.createdAt) || !object(raw.relays)) bad();
  if (Object.hasOwn(raw, 'needs') && (!Array.isArray(raw.needs) || raw.needs.some((hash) => typeof hash !== 'string' || !HEX64.test(hash)) || raw.type !== 'event')) bad();
  for (const status of Object.values(raw.relays as Record<string, unknown>)) {
    if (!object(status) || !['pending', 'ok', 'refused'].includes(status.state as string) || !attempts(status.attempts) || !(status.nextAt === null || timestamp(status.nextAt)) || (Object.hasOwn(status, 'note') && typeof status.note !== 'string')) bad();
  }
  return copyMetadata(raw) as OutboxRow;
}

/** Validates the entire queue before planning a single mutation. Conflicting aliases never discard receipts or dependencies. */
export function planOutboxV2(storedSchema: unknown, rows: readonly unknown[]): Write {
  const version = readStoreSchema(storedSchema);
  const grouped = new Map<string, { row: OutboxRow; signature: string; canonical: boolean }>();
  const del: string[] = [];
  for (const raw of rows) {
    const row = validRow(raw, version < 2);
    const id = outboxKeyOf(row);
    const { id: _old, ...metadata } = row;
    const signature = JSON.stringify(metadata);
    const previous = grouped.get(id);
    if (previous && previous.signature !== signature) throw new StoreMigrationError('outbox-migration-conflict', `conflicting outbox aliases for ${id}`);
    if (row.id !== id) del.push(row.id);
    if (!previous || row.id === id) grouped.set(id, { row: { ...row, id }, signature, canonical: row.id === id });
  }
  const put = [...grouped].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).filter(([, value]) => !value.canonical).map(([, value]) => value.row);
  const write: Write = {};
  if (del.length || put.length) write.outbox = { ...(del.length ? { del: [...new Set(del)].sort() } : {}), ...(put.length ? { put } : {}) };
  if (version < SCHEMA_VERSION) write.meta = { [META.schema]: String(SCHEMA_VERSION) };
  return write;
}
