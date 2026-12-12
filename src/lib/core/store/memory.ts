import { checkMetaNameRead, barrierKeyOf, blobMetadataOf, type BlobRow, type DeletedRow, type DraftRow, type EventRow, type OutboxRow, type ParkedRow, type Store, type StoreTestHooks, type Write } from './store';
import { captureFactIds, captureFactPageOptions, captureFactWrite, factMetadataKeyOf, factMetadataOf, incrementFactRevision, type FactMetadata, type FactMetadataPage } from './fact-metadata';

// In-memory Store for tests and Node (spec 05 §4). Rows are copied in and out so callers can't reach stored data.

interface State {
  events: Map<string, EventRow>;
  parked: Map<string, ParkedRow>;
  outbox: Map<string, OutboxRow>;
  blobs: Map<string, BlobRow>;
  deleted: Map<string, DeletedRow>;
  meta: Map<string, string>;
  metaKeys: readonly string[];
  facts: Map<string, FactMetadata>;
  factKeys: string[];
  factRevision: number;
}

const copyDraft = (r: DraftRow): DraftRow => ({ ...r, iv: r.iv.slice(), data: r.data.slice() });

const copyEvent = (r: EventRow): EventRow => ({ ...r });
const copyParked = (r: ParkedRow): ParkedRow => ({ ...r });
/** Match structured storage ownership for all queue metadata, including retained future fields.
 * No JSON serialization: undefined, nonfinite numbers and typed values must never be silently altered.
 */
function copyQueueValue(value: unknown, seen: Map<object, unknown>): unknown {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'function' || typeof value === 'symbol') throw new Error('outbox metadata cannot be cloned');
    return value;
  }
  if (seen.has(value)) return seen.get(value);
  if (value instanceof Date) { const copy = new Date(value.getTime()); seen.set(value, copy); return copy; }
  if (value instanceof RegExp) { const copy = new RegExp(value.source, value.flags); seen.set(value, copy); return copy; }
  if (value instanceof ArrayBuffer) {
    const copy = value.slice(0); seen.set(value, copy); return copy;
  }
  if (ArrayBuffer.isView(value)) {
    const buffer = copyQueueValue(value.buffer, seen) as ArrayBuffer;
    if (value instanceof DataView) { const copy = new DataView(buffer, value.byteOffset, value.byteLength); seen.set(value, copy); return copy; }
    const Constructor = value.constructor as new (buffer: ArrayBuffer, byteOffset: number, length: number) => ArrayBufferView;
    const copy = new Constructor(buffer, value.byteOffset, value.byteLength / (value as Uint8Array).BYTES_PER_ELEMENT);
    seen.set(value, copy);
    return copy;
  }
  if (value instanceof Map) {
    const copy = new Map<unknown, unknown>(); seen.set(value, copy);
    for (const [key, item] of value) copy.set(copyQueueValue(key, seen), copyQueueValue(item, seen));
    return copy;
  }
  if (value instanceof Set) {
    const copy = new Set<unknown>(); seen.set(value, copy);
    for (const item of value) copy.add(copyQueueValue(item, seen));
    return copy;
  }
  if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) throw new Error('outbox metadata cannot be cloned');
  const copy: unknown[] | Record<string, unknown> = Array.isArray(value) ? new Array(value.length) : {};
  seen.set(value, copy);
  for (const key of Object.keys(value)) Object.defineProperty(copy, key, { value: copyQueueValue((value as Record<string, unknown>)[key], seen), writable: true, enumerable: true, configurable: true });
  return copy;
}
const copyOutbox = (row: OutboxRow): OutboxRow => copyQueueValue(row, new Map()) as OutboxRow;
const copyBlob = (r: BlobRow): BlobRow => ({ ...r, bytes: r.bytes.slice(), servers: { ...r.servers } });
const copyDeleted = (r: DeletedRow): DeletedRow => ({ ...r });

function sortedValues<T>(m: Map<string, T>, copy: (t: T) => T): T[] {
  return [...m.keys()].sort().map((k) => copy(m.get(k) as T));
}

function apply<T, D = string>(m: Map<string, T>, key: (t: T) => string, copy: (t: T) => T, put?: T[], del?: D[], delKey: (d: D) => string = (d) => d as string): void {
  for (const d of del ?? []) m.delete(delKey(d));
  for (const row of put ?? []) m.set(key(row), copy(row));
}

export function memoryStore(hooks: StoreTestHooks = {}): Store & { hooks: StoreTestHooks } {
  // spec 07 §7: drafts live outside `State`, so no commit, `readAll` or rebuild can see them.
  const drafts = new Map<string, DraftRow>();
  let state: State = {
    events: new Map(),
    parked: new Map(),
    outbox: new Map(),
    blobs: new Map(),
    deleted: new Map(),
    meta: new Map(), metaKeys: [],
    facts: new Map(), factKeys: [], factRevision: 0,
  };
  return {
    hooks,
    async commit(w: Write): Promise<void> {
      const original = w;
      const captured = captureFactWrite(w);
      w = captured;
      // Spec 05 §4: all or nothing. Apply to a working copy; swap it in only if the hook lets the commit complete.
      // The copy is shallow (new Maps): stored rows are never mutated in place (apply() replaces them with fresh copies),
      // so sharing the untouched rows between the old and new state is safe and a commit isn't O(all data).
      const next: State = {
        events: new Map(state.events),
        parked: new Map(state.parked),
        outbox: new Map(state.outbox),
        blobs: new Map(state.blobs),
        deleted: new Map(state.deleted),
        meta: new Map(state.meta), metaKeys: state.metaKeys,
        facts: state.facts, factKeys: state.factKeys, factRevision: state.factRevision,
      };
      apply(next.events, (r) => r.id, copyEvent, captured.events?.put, captured.events?.del);
      apply(next.parked, (r) => r.id, copyParked, captured.parked?.put, captured.parked?.del);
      const changed = (part: { put?: unknown[]; del?: unknown[] } | undefined) => Boolean(part?.put?.length || part?.del?.length);
      if (changed(captured.events) || changed(captured.parked)) {
        next.facts = new Map(state.facts);
        for (const source of ['events', 'parked'] as const) {
          const part = captured[source];
          for (const id of part?.del ?? []) next.facts.delete(factMetadataKeyOf({ source, id }));
          for (const row of part?.put ?? []) {
            const key = factMetadataKeyOf({ source, id: row.id }), metadata = factMetadataOf(source, row);
            if (metadata) next.facts.set(key, metadata); else next.facts.delete(key);
          }
        }
        next.factKeys = [...next.facts.keys()].sort();
      }
      if (changed(captured.events) || changed(captured.parked) || changed(captured.deleted)) next.factRevision = incrementFactRevision(state.factRevision);
      apply(next.outbox, (r) => r.id, copyOutbox, w.outbox?.put, w.outbox?.del);
      apply(next.blobs, (r) => r.sha256, copyBlob, w.blobs?.put, w.blobs?.del);
      // spec 05 §7: event and blob rows are separate key spaces, so the map key is type and id together.
      apply(next.deleted, barrierKeyOf, copyDeleted, w.deleted?.put, w.deleted?.del, barrierKeyOf);
      for (const [k, v] of Object.entries(w.meta ?? {})) {
        if (v === null) next.meta.delete(k);
        else next.meta.set(k, v);
      }
      if (w.meta && Object.keys(w.meta).length) next.metaKeys = [...next.meta.keys()].sort();
      hooks.beforeComplete?.(original);
      state = next;
    },
    async events() {
      return sortedValues(state.events, copyEvent);
    },
    async parked() {
      return sortedValues(state.parked, copyParked);
    },
    async factMetadataPage(input) {
      const { after, limit } = captureFactPageOptions(input);
      const cut = state;
      let lower = 0, upper = cut.factKeys.length;
      if (after) {
        const key = factMetadataKeyOf(after);
        while (lower < upper) {
          const middle = Math.floor((lower + upper) / 2);
          if (cut.factKeys[middle]! <= key) lower = middle + 1; else upper = middle;
        }
      }
      const keys = cut.factKeys.slice(lower, lower + limit);
      const rows = keys.map(key => {
        const row = cut.facts.get(key)!;
        return { ...row, barred: cut.deleted.has(barrierKeyOf({ type: 'event', id: row.id })) };
      });
      const last = rows.at(-1);
      const page: FactMetadataPage = { rows, after: lower + keys.length < cut.factKeys.length && last ? { source: last.source, id: last.id } : null, revision: cut.factRevision };
      return page;
    },
    async factIdsHeld(input) {
      const requested = captureFactIds(input), cut = state;
      const ids = new Set(requested.filter(id => !cut.deleted.has(barrierKeyOf({ type: 'event', id }))
        && (cut.facts.has(factMetadataKeyOf({ source: 'events', id })) || cut.facts.has(factMetadataKeyOf({ source: 'parked', id })))));
      return { ids, revision: cut.factRevision };
    },
    async outbox() {
      return sortedValues(state.outbox, copyOutbox);
    },
    async blob(sha256) {
      const r = state.blobs.get(sha256);
      return r ? copyBlob(r) : null;
    },
    async blobMetadata(hashes) {
      return [...new Set(hashes)].sort().flatMap((hash) => {
        const row = state.blobs.get(hash);
        return row ? [blobMetadataOf(row)] : [];
      });
    },
    async blobsHeld(hashes) {
      return new Set(hashes.filter((h) => state.blobs.has(h)));
    },
    async blobHashes() {
      return [...state.blobs.keys()].sort();
    },
    async readAll() {
      // No await between the reads, so they see one state.
      return {
        events: sortedValues(state.events, copyEvent),
        parked: sortedValues(state.parked, copyParked),
        outbox: sortedValues(state.outbox, copyOutbox),
        blobHashes: [...state.blobs.keys()].sort(),
      };
    },
    async deletedIds(ids) {
      // spec 05 §7: an event is checked only against event rows.
      return new Set(ids.filter((id) => state.deleted.has(barrierKeyOf({ type: 'event', id }))));
    },
    async deletedBlobHashes(hashes) {
      // spec 05 §7: a blob is checked only against blob rows.
      return new Set(hashes.filter((id) => state.deleted.has(barrierKeyOf({ type: 'blob', id }))));
    },
    async deletedRows(author) {
      return sortedValues(state.deleted, copyDeleted).filter((r) => author === undefined || r.author === author);
    },
    async meta(key) {
      return state.meta.get(key) ?? null;
    },
    async metaHasPrefix(prefix) {
      if (typeof prefix !== 'string') throw new TypeError('metadata prefix must be a string');
      for (const key of state.meta.keys()) if (key.startsWith(prefix)) return true;
      return false;
    },
    async metaNames(prefix, limit) {
      checkMetaNameRead(prefix, limit);
      const cut = state;
      let lower = 0, upper = cut.metaKeys.length;
      while (lower < upper) {
        const middle = Math.floor((lower + upper) / 2);
        if (cut.metaKeys[middle]! < prefix) lower = middle + 1; else upper = middle;
      }
      const names: string[] = [];
      for (let index = lower; index < cut.metaKeys.length; index++) {
        const key = cut.metaKeys[index]!;
        if (!key.startsWith(prefix)) break;
        if (key.length > 256) throw new RangeError('metadata name too long');
        if (names.length === limit) return { names, more: true };
        names.push(key);
      }
      return { names, more: false };
    },
    async draftIds() {
      return [...drafts.keys()].sort();
    },
    async drafts(include) {
      if (!include) return sortedValues(drafts, copyDraft);
      return [...drafts.keys()].sort().filter((id) => include(id)).map((id) => copyDraft(drafts.get(id)!));
    },
    async putDraft(row) {
      drafts.set(row.id, copyDraft(row));
    },
    async deleteDraft(id, related = []) {
      for (const key of [id, ...related]) drafts.delete(key);
    },
    async close() {},
  };
}
