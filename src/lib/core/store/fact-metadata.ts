import { HEX32, HEX64, utf8 } from '../bytes';
import { readFactHeader } from '../crypto/fact-cipher';
import { trustStored } from '../events/event';
import { KIND_FACT, readFactTags } from '../events/fact-event';
import { parseWire } from '../events/wire';
import { MAX_CONTENT_CHARS } from '../facts/content';
import { parseEpochId } from '../keys/vault';
import type { Write } from './store';

export interface FactMetadataKey { source: 'events' | 'parked'; id: string }
export interface FactMetadata extends FactMetadataKey {
  author: string;
  tierId: string;
  /** Preserve unsupported local-engine times; eligibility must never silently truncate them. */
  createdAt: number;
  epochId: string | null;
  header: 'known' | 'unsupported';
}
export interface FactMetadataPageOptions { after?: FactMetadataKey; limit?: number }
export interface FactMetadataPage {
  rows: (FactMetadata & { barred: boolean })[];
  /** Last RETURNED key if lookahead proves another row; null otherwise. */
  after: FactMetadataKey | null;
  revision: number;
}
export interface FactIdsHeld { ids: Set<string>; revision: number }
export class FactMetadataError extends Error {
  constructor(readonly code: 'invalid-options' | 'corrupt-index' | 'revision-exhausted') { super(`fact metadata: ${code}`); }
}

/** Local resource cap; consensus sealed-content cap remains MAX_CONTENT_CHARS. */
const MAX_WIRE_BYTES = 2097152;

/** ONLY for owned rows from this device's Store, preserving its existing signature trust. */
export function factMetadataOf(source: FactMetadataKey['source'], row: Readonly<{ id: string; wire: string }>): FactMetadata | null {
  try {
    const { id, wire } = row;
    if (typeof id !== 'string' || !HEX64.test(id) || typeof wire !== 'string' || wire.length > MAX_WIRE_BYTES || utf8(wire).length > MAX_WIRE_BYTES) return null;
    const event = trustStored(parseWire(wire));
    if (!event || event.id !== id || event.kind !== KIND_FACT || event.content.length > MAX_CONTENT_CHARS) return null;
    const tags = readFactTags(event); if (!tags) return null;
    let epochId: string | null = null;
    try { epochId = readFactHeader(event.content).epochId; } catch { /* fixed-tier parked ciphertext stays represented */ }
    return { source, id, author: event.pubkey, tierId: tags.tierId, createdAt: event.created_at, epochId, header: epochId === null ? 'unsupported' : 'known' };
  } catch { return null; }
}

export function factMetadataKeyOf(key: FactMetadataKey): string { return `${key.source}:${key.id}`; }

/** Small persisted metadata is validated without loading its ciphertext payload. */
export function checkedFactMetadata(raw: unknown): FactMetadata {
  if (!raw || typeof raw !== 'object') throw new FactMetadataError('corrupt-index');
  const row = raw as FactMetadata;
  if ((row.source !== 'events' && row.source !== 'parked') || typeof row.id !== 'string' || !HEX64.test(row.id)
    || typeof row.author !== 'string' || !HEX64.test(row.author) || typeof row.tierId !== 'string' || !HEX32.test(row.tierId)
    || !Number.isInteger(row.createdAt) || (row.header !== 'known' && row.header !== 'unsupported')
    || (row.header === 'known' ? typeof row.epochId !== 'string' || !parseEpochId(row.epochId) : row.epochId !== null)
    || Object.keys(row).some(key => !['source', 'id', 'author', 'tierId', 'createdAt', 'epochId', 'header'].includes(key))) throw new FactMetadataError('corrupt-index');
  return { source: row.source, id: row.id, author: row.author, tierId: row.tierId, createdAt: row.createdAt, epochId: row.epochId, header: row.header };
}

/** Capture once before a transaction/revision callback; payload and index use these same rows. */
export function captureFactWrite(input: Write): Write {
  const write = { ...input };
  if (write.events) {
    const { put, del } = write.events;
    write.events = { ...(put ? { put: Array.from(put, row => ({ ...row })) } : {}), ...(del ? { del: [...del] } : {}) };
  }
  if (write.parked) {
    const { put, del } = write.parked;
    write.parked = { ...(put ? { put: Array.from(put, row => ({ ...row })) } : {}), ...(del ? { del: [...del] } : {}) };
  }
  if (write.deleted) {
    const { put, del } = write.deleted;
    write.deleted = { ...(put ? { put: Array.from(put, row => ({ ...row })) } : {}), ...(del ? { del: Array.from(del, key => ({ ...key })) } : {}) };
  }
  return write;
}

export function captureFactPageOptions(input: FactMetadataPageOptions = {}): { after: FactMetadataKey | null; limit: number } {
  try {
    if (!input || typeof input !== 'object' || Object.keys(input).some(key => key !== 'after' && key !== 'limit')) throw new FactMetadataError('invalid-options');
    const { after, limit = 128 } = input;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 256) throw new FactMetadataError('invalid-options');
    if (after === undefined) return { after: null, limit };
    if (!after || typeof after !== 'object' || Object.keys(after).some(key => key !== 'source' && key !== 'id')) throw new FactMetadataError('invalid-options');
    const { source, id } = after;
    if ((source !== 'events' && source !== 'parked') || typeof id !== 'string' || !HEX64.test(id)) throw new FactMetadataError('invalid-options');
    return { after: { source, id }, limit };
  } catch { throw new FactMetadataError('invalid-options'); }
}

export function captureFactIds(input: readonly string[]): string[] {
  try {
    if (!Array.isArray(input)) throw new FactMetadataError('invalid-options');
    const length = input.length;
    if (!Number.isSafeInteger(length) || length < 0 || length > 256) throw new FactMetadataError('invalid-options');
    const ids = new Set<string>();
    for (let i = 0; i < length; i++) {
      const id = input[i];
      if (typeof id !== 'string' || !HEX64.test(id)) throw new FactMetadataError('invalid-options');
      ids.add(id);
    }
    return [...ids].sort();
  } catch { throw new FactMetadataError('invalid-options'); }
}

export function checkedFactRevision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new FactMetadataError('corrupt-index');
  return value;
}
export function incrementFactRevision(value: unknown): number {
  const revision = checkedFactRevision(value);
  if (revision === Number.MAX_SAFE_INTEGER) throw new FactMetadataError('revision-exhausted');
  return revision + 1;
}
