import { gcm } from '@noble/ciphers/aes.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { type Clock, type DraftRow, type ErasedIds, fromUtf8, HEX32, HEX64, type KeyStore, type Rng, type Store, toHex, utf8 } from '../core';
import { DRAFTS_KEY_NAME } from './key-names';
import type { Timers } from './runtime-ports';

// Drafts (spec 07 §7; M2 plan Task 16): an entry in progress is kept as a local draft, encrypted at rest, never synced, never exported.
//
// Format (decided here). A draft is the row `{ id, iv, data, updatedAt }` of the Store's `drafts` table, `data` being AES-256-GCM under the
// 32-byte `drafts` KeyStore value with a fresh 12-byte `iv` and the AAD `utf8(row id)`:
//  - the main row's id is the draft id (32 hex): the id of the entry the draft is for (its future id for a new entry), so an edit draft is
//    found by the entry's id. Its plaintext is the JSON `DraftFile` (the editor's fields and the media references);
//  - each media blob the draft holds sits in its own row, id `<draft id>.<sha256 of the blob>`, plaintext the blob's bytes. A blob is
//    already ciphertext under its own file key (04 §7), but it is sealed again so that nothing in the draft table is readable without the
//    drafts key (spec 07 §7 "encrypted at rest like everything else"). Separate rows mean a text change rewrites only the main row, never a video.
// The AAD binds a row to its id, so a row copied under another id does not open.
//
// One writer (spec 05 §4): `writable()` is asked before every write; a read-only tab writes no draft and creates no key. Timing: a change
// is written 3 seconds after the last one (the plan's debounce), when the page is hidden (`flush`), and when the session closes. Rows are sealed
// synchronously when a write is planned; only the IndexedDB puts are waited for, so closing zeroes the key before it waits for anything.

/** Plan Global Constraints: drafts are written on a 3-second debounce. */
export const DRAFT_DEBOUNCE_MS = 3000;

const FORMAT = 1;
const KINDS = ['new', 'edit', 'calendar-new', 'calendar-edit'] as const;
export type DraftKind = (typeof KINDS)[number];

/** One piece of media in a draft. `ref` is the entry's media reference as it will be saved; `blobs` the ciphertext this draft holds for it (empty for media the entry already has). */
export interface DraftMedia {
  ref: unknown;
  blobs: { sha256: string; bytes: Uint8Array }[];
  /** Every blob hash the reference names (file and poster): the draft is dropped if one of them is erased (spec 05 §7). */
  cites: string[];
}

/** What an editor hands over. `fields` is the editor's own state, opaque here. */
export interface DraftBody {
  kind: DraftKind;
  /** The person whose entry it is. */
  owner: string;
  fields: Record<string, unknown>;
  media: DraftMedia[];
}

export interface DraftSummary {
  id: string;
  kind: DraftKind;
  owner: string;
  updatedAt: number;
  /** The editor's own fields, so a screen can show what the draft holds without opening its media. */
  fields: Record<string, unknown>;
}

interface DraftFile {
  v: typeof FORMAT;
  kind: DraftKind;
  owner: string;
  fields: Record<string, unknown>;
  media: { ref: unknown; hashes: string[]; cites: string[] }[];
}

export interface DraftsDeps {
  store: Pick<Store, 'draftIds' | 'drafts' | 'putDraft' | 'deleteDraft'>;
  keyStore: KeyStore;
  rng: Rng;
  /** Session-owned nonce for sealing a final draft during retirement. This is
   * never used to allocate a draft key; key creation still uses live rng. */
  nonce?: () => Uint8Array;
  clock: Clock;
  timers: Timers;
  /** Spec 05 §4 one writer: false in a read-only tab. Asked before every write and before the key is created. */
  writable(): boolean;
  onError?(e: unknown): void;
}

export interface Drafts {
  /** Loads the drafts key (creating it only in the writer tab). False when there is none and this tab may not make one. */
  open(): Promise<boolean>;
  /** The drafts waiting, newest first. With an id, check only that draft. Skip unreadable rows (the writer removes them). */
  list(id?: string): Promise<DraftSummary[]>;
  /** One draft with its media, or null when it is missing or unreadable. `lost` counts media whose blob could not be read. */
  read(id: string): Promise<{ body: DraftBody; lost: number } | null>;
  /**
   * Return the current state for a write, or null when nothing has changed. For an erasure check, include an
   * unchanged edit so its target and media can be checked before the first keystroke. Stopping triggers a final flush.
   * `resumed` is given by the editor that was started from this draft (spec 07 §7): the draft, with the media rows named by `hashes`, is already in the
   * store, so it counts as written and an editor that comes back to the stored entry deletes it. Only the editor that used the draft says so; a draft
   * that was merely read, or read and not used, is never marked. The current editor can show a warning if autosave
   * fails, and clear it after a successful write. A replacement editor never receives the earlier one's callbacks.
   */
  track(id: string, body: (purpose: 'write' | 'erasure') => DraftBody | null, opts?: { resumed?: { hashes: readonly string[] }; onWriteFailure?(failed: boolean): void }): () => void;
  /** True while an editor is tracked for `id`: the draft is open on this screen right now. */
  tracking(id: string): boolean;
  /** The tracked editor changed: write it in 3 seconds, restarting the wait. */
  touch(id: string): void;
  /** Writes the tracked editor now (all of them without an id). */
  flush(id?: string): Promise<void>;
  /** After `flush`: true when nothing the tracked editor handed over is still waiting to be stored. False when it is no longer tracked (its draft was removed or erased), or this tab cannot write. */
  kept(id: string): boolean;
  /** Deletes the draft and its media rows. Explicit discards also reject on failure so the screen can offer a retry. */
  remove(id: string, options?: { explicit: boolean }): Promise<void>;
  /**
   * After an erasure, and on open against the deletion barrier (spec 07 §7, 05 §7): removes the drafts of edits whose entry is gone, or that cite
   * an erased blob. `erased.blobs` are blob hashes; `erased.events` are event ids, a separate key space that no draft names. It makes no key.
   */
  erased(erased: ErasedIds, itemLive: (owner: string, id: string, type?: 'entry' | 'cal.event') => boolean): Promise<void>;
  /** Seals every tracked editor, drops the key from memory at once, then waits for the writes (and removals) in flight. */
  close(): Promise<void>;
}

const mediaRowId = (draft: string, hash: string): string => `${draft}.${hash}`;
const isMainId = (id: string): boolean => HEX32.test(id);

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

function parseFile(text: string): DraftFile | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(raw) || raw.v !== FORMAT) return null;
  if (!KINDS.includes(raw.kind as DraftKind) || typeof raw.owner !== 'string' || !HEX64.test(raw.owner) || !isObject(raw.fields) || !Array.isArray(raw.media)) return null;
  const media: DraftFile['media'] = [];
  for (const m of raw.media) {
    if (!isObject(m) || !Array.isArray(m.hashes) || !Array.isArray(m.cites)) return null;
    if (![...m.hashes, ...m.cites].every((h) => typeof h === 'string' && HEX64.test(h))) return null;
    media.push({ ref: m.ref, hashes: m.hashes as string[], cites: m.cites as string[] });
  }
  return { v: FORMAT, kind: raw.kind as DraftKind, owner: raw.owner, fields: raw.fields, media };
}

export function createDrafts(deps: DraftsDeps): Drafts {
  const { store, keyStore, rng, clock, timers } = deps;
  let key: Uint8Array | null = null;
  let closing = false;
  let closed = false;
  /** `close` has waited for everything: the store may be closed now, so nothing more can be removed. */
  let finished = false;
  const report = (e: unknown): void => {
    try {
      deps.onError?.(e);
    } catch {
      // The reporter's own failure never breaks a draft.
    }
  };

  const seal = (id: string, plain: Uint8Array): DraftRow => {
    const iv = deps.nonce ? deps.nonce() : rng.bytes(12);
    return { id, iv, data: gcm(key!, iv, utf8(id)).encrypt(plain), updatedAt: clock.nowSeconds() };
  };
  const unseal = (row: DraftRow): Uint8Array | null => {
    if (key === null) return null;
    try {
      return gcm(key, row.iv, utf8(row.id)).decrypt(row.data);
    } catch {
      return null;
    }
  };

  /** Loads the key; with `mint`, makes it when there is none (the writer tab only). */
  async function loadKey(mint: boolean): Promise<boolean> {
    if (closed) return false;
    if (key !== null) return true;
    const have = await keyStore.get(DRAFTS_KEY_NAME);
    if (have !== null && have.length === 32) {
      if (closed) {
        have.fill(0);
        return false;
      }
      // Another load (`open` beside `erased`) may have set the key during the await: keep that one and zero this copy (spec 15 §3-§4).
      if (key !== null) {
        have.fill(0);
        return true;
      }
      key = have;
      return true;
    }
    have?.fill(0);
    if (closed || !mint) return false;
    // Spec 05 §4 one writer: only the writer tab mints the key, so two tabs can never make two.
    if (!deps.writable()) return false;
    const fresh = rng.bytes(32);
    try {
      await keyStore.put(DRAFTS_KEY_NAME, fresh);
      if (!closed && have !== null) {
        // A stored value of the wrong size is unusable, and so is everything sealed under it.
        for (const id of await store.draftIds()) {
          if (closed || !deps.writable()) return false;
          await store.deleteDraft(id);
        }
      }
      if (closed) return false;
      // A concurrent load may already have read the key just stored.
      key ??= fresh;
      return true;
    } finally {
      if (key !== fresh) fresh.fill(0);
    }
  }

  // Memoised (review L4): two first opens (the list and a new editor) share one load, so they can never make two keys in this tab; across
  // tabs only the writer makes one (above). A "no" is not kept: a read-only tab that is promoted asks again.
  let opening: Promise<boolean> | null = null;
  function open(): Promise<boolean> {
    if (closed) return Promise.resolve(false);
    if (key !== null) return Promise.resolve(true);
    return (opening ??= loadKey(true).then(
      (ok) => {
        opening = null;
        return ok;
      },
      (e: unknown) => {
        opening = null;
        throw e;
      },
    ));
  }

  // ---- tracked editors ---------------------------------------------------------------------------------------------------
  interface Tracked {
    discarding?: boolean;
    onWriteFailure?: (failed: boolean) => void;
    revision?: symbol;
    body: (purpose: 'write' | 'erasure') => DraftBody | null;
    cancel: (() => void) | null;
    /** The content planned for the next flush. Only a successful write leaves the pending set. */
    last: string | null;
    /** The media rows planned (blob hashes). */
    written: Set<string>;
    /** Finish a failed clear before saving new content, including media from the old version. */
    clear?: { done: boolean };
    /** An unconfirmed put holds only sealed bytes. A null row deletes an obsolete blob. */
    pending: Map<string, { row: DraftRow | null; done: boolean }>;
  }
  const tracked = new Map<string, Tracked>();
  /** Per draft id, the end of its queue of writes. It outlives the editor's tracking, so a removal can wait for the final write (review L3). */
  const tails = new Map<string, Promise<void>>();
  const inflight = new Set<Promise<void>>();

  /**
   * Reads the editor and seals what it needs NOW, synchronously, with the key in hand (review M1): the returned step only does the
   * IndexedDB puts and deletes, so it needs no key and may run after the key has been zeroed. Null when there is nothing to do.
   */
  function plan(id: string, t: Tracked): (() => Promise<void>) | null {
    const body = t.body('write');
    if (!deps.writable() || key === null || closed) return null;
    const pending = t.pending;
    if (body === null) {
      if (t.last !== null || t.written.size > 0) {
        t.last = null;
        t.written.clear();
        pending.clear();
        t.clear = { done: false };
      }
    } else {
      const file: DraftFile = {
        v: FORMAT,
        kind: body.kind,
        owner: body.owner,
        fields: body.fields,
        media: body.media.map((m) => ({ ref: m.ref, hashes: m.blobs.map((b) => b.sha256), cites: m.cites })),
      };
      const json = JSON.stringify(file);
      const wanted = new Map<string, Uint8Array>();
      for (const m of body.media) for (const b of m.blobs) wanted.set(b.sha256, b.bytes);
      // Prepare the whole change before updating the retry queue. A seal can fail after a photo but before its text.
      const changes: [string, DraftRow | null][] = [];
      for (const [hash, bytes] of wanted) {
        if (t.written.has(hash)) continue;
        const blob = mediaRowId(id, hash);
        changes.push([blob, seal(blob, bytes)]);
      }
      if (json !== t.last) changes.push([id, seal(id, utf8(json))]);
      for (const hash of t.written) {
        if (!wanted.has(hash)) changes.push([mediaRowId(id, hash), null]);
      }
      for (const [rowId, row] of changes) pending.set(rowId, { row, done: false });
      t.last = json;
      t.written = new Set(wanted.keys());
    }
    const clear = t.clear;
    if (pending.size === 0 && (!clear || clear.done)) return null;
    // A final flush may be planned before the earlier one finishes. Share its sealed work so we can retry failures after
    // lock without touching the key, or skip a successful put. New media must land before the main row, old media after.
    const steps = [...pending];
    const order = (rowId: string, row: DraftRow | null) => rowId === id ? 1 : row ? 0 : 2;
    steps.sort(([a, x], [b, y]) => order(a, x.row) - order(b, y.row));
    return async () => {
      if (!deps.writable()) return;
      if (clear && !clear.done) {
        await removeRows(id);
        clear.done = true;
      }
      for (const [rowId, change] of steps) {
        if (change.done) continue;
        // The last storage request may have outlived this tab's writer permission.
        if (!deps.writable()) return;
        if (change.row) await store.putDraft(change.row);
        else await store.deleteDraft(rowId);
        change.done = true;
        if (pending.get(rowId) === change) pending.delete(rowId);
      }
    };
  }

  function enqueue(id: string, step: () => Promise<void>, onFail?: () => void): Promise<void> {
    const p = (tails.get(id) ?? Promise.resolve()).then(step).catch((e: unknown) => {
      onFail?.();
      report(e);
    });
    tails.set(id, p);
    inflight.add(p);
    void p.finally(() => {
      inflight.delete(p);
      if (tails.get(id) === p) tails.delete(id);
    });
    return p;
  }

  function run(id: string, t: Tracked, final = false): Promise<void> {
    t.cancel?.();
    t.cancel = null;
    if (t.discarding) return tails.get(id) ?? Promise.resolve();
    // Capture only a token, never the editor or its plaintext, while a storage request outlives the session.
    const revision = Symbol();
    t.revision = revision;
    const warn = (failed: boolean) => {
      const current = tracked.get(id);
      if (closing || !current || current.revision !== revision || current.discarding) return;
      if (!failed && (current.pending.size || (current.clear && !current.clear.done))) return;
      try { current.onWriteFailure?.(failed); } catch (error) { report(error); }
    };
    let step: (() => Promise<void>) | null;
    try { step = plan(id, t); }
    catch (error) {
      // An unreadable editor or a failed seal must not stop close from clearing the key or closing other editors.
      report(error);
      warn(true);
      return tails.get(id) ?? Promise.resolve();
    }
    if (step === null) {
      if (deps.writable() && key !== null) warn(false);
      return tails.get(id) ?? Promise.resolve();
    }
    return enqueue(id, async () => {
      try { await step(); }
      catch (error) {
        // A quick navigation or lock can be the first chance to write. Retry the same sealed, unfinished work once.
        if (!final || !deps.writable()) throw error;
        report(error);
        await step();
      }
      warn(false);
    }, () => warn(true));
  }

  async function removeRows(id: string): Promise<void> {
    const keys = await store.draftIds();
    const related = keys.filter((key) => key.startsWith(`${id}.`));
    if (!related.length && !keys.includes(id)) return;
    if (!deps.writable()) throw new Error('drafts: writer unavailable');
    // A failed discard must still offer the text and its attachments together after a reload.
    await store.deleteDraft(id, related);
  }

  // ---- reading -----------------------------------------------------------------------------------------------------------
  function readFile(row: DraftRow): DraftFile | null {
    const plain = unseal(row);
    if (plain === null) return null;
    try {
      return parseFile(fromUtf8(plain));
    } catch {
      return null;
    } finally {
      plain.fill(0);
    }
  }

  return {
    open,

    async list(id) {
      if (!(await open())) return [];
      // Navigation can start a list or reopen Edit while the previous editor's final flush is queued.
      if (id === undefined) await Promise.all(tails.values());
      else await tails.get(id);
      if (closed) return [];
      const out: DraftSummary[] = [];
      const wanted = (key: string) => isMainId(key) && (id === undefined || key === id);
      for (const row of await store.drafts(wanted)) {
        // Locking clears the key. A failed decrypt after that is not evidence of corruption.
        if (closed) return [];
        if (!isMainId(row.id)) continue;
        const file = readFile(row);
        if (file === null) {
          if (deps.writable() && !tracked.has(row.id) && !tails.has(row.id)) {
            await enqueue(row.id, () => removeRows(row.id));
          }
          continue;
        }
        out.push({ id: row.id, kind: file.kind, owner: file.owner, updatedAt: row.updatedAt, fields: file.fields });
      }
      return closed ? [] : out.sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : 1));
    },

    async read(id) {
      if (!isMainId(id) || !(await open())) return null;
      await tails.get(id);
      if (closed) return null;
      const selected = await store.drafts((key) => key === id || key.startsWith(`${id}.`));
      const rows = new Map(selected.map((r) => [r.id, r] as const));
      const main = rows.get(id);
      if (main === undefined) return null;
      const file = readFile(main);
      if (file === null) return null;
      let lost = 0;
      const media: DraftMedia[] = [];
      for (const m of file.media) {
        const blobs: DraftMedia['blobs'] = [];
        let ok = true;
        for (const hash of m.hashes) {
          const row = rows.get(mediaRowId(id, hash));
          const bytes = row ? unseal(row) : null;
          // The row's id names the blob's hash: bytes that do not hash to it are not the blob.
          if (bytes === null || toHex(sha256(bytes)) !== hash) {
            ok = false;
            break;
          }
          blobs.push({ sha256: hash, bytes });
        }
        if (ok) media.push({ ref: m.ref, blobs, cites: m.cites });
        else lost++;
      }
      return { body: { kind: file.kind, owner: file.owner, fields: file.fields, media }, lost };
    },

    track(id, body, opts) {
      if (!isMainId(id)) throw new Error('drafts: a draft id is 32 lowercase hex');
      const t: Tracked = { body, cancel: null, last: null, written: new Set(), pending: new Map(), onWriteFailure: opts?.onWriteFailure };
      // Spec 07 §7: a resumed draft is already in the store. Counted as written (a `last` no JSON equals), an editor that comes
      // back to the stored entry (nothing worth keeping) deletes the stale draft instead of leaving it to be offered again.
      if (opts?.resumed !== undefined) {
        t.last = '';
        t.written = new Set(opts.resumed.hashes);
      }
      tracked.get(id)?.cancel?.();
      tracked.set(id, t);
      return () => {
        if (tracked.get(id) !== t) return;
        tracked.delete(id);
        // The editor is going away (navigated off, switched user): what it holds is written now, not lost.
        if (!closing) void run(id, t, true);
        else t.cancel?.();
      };
    },

    tracking(id) {
      return tracked.has(id);
    },

    touch(id) {
      const t = tracked.get(id);
      if (t === undefined || closing) return;
      t.cancel?.();
      t.cancel = timers.schedule(DRAFT_DEBOUNCE_MS, () => {
        t.cancel = null;
        if (tracked.get(id) === t) void run(id, t);
      });
    },

    async flush(id) {
      const ids = id === undefined ? [...tracked.keys()] : tracked.has(id) ? [id] : [];
      await Promise.all(ids.map((i) => run(i, tracked.get(i)!)));
    },

    kept(id) {
      const t = tracked.get(id);
      return t !== undefined && key !== null && !closing && deps.writable() && t.pending.size === 0 && (t.clear === undefined || t.clear.done);
    },

    async remove(id, options) {
      // Review L2 (M2 final): a save that committed just before the session closed still removes its draft. While the session is closing the store is open until `close` has
      // waited for everything, this removal included, so no "new" draft is left for an entry that exists (a second `create` of its item would be refused).
      if (options?.explicit && (closed || !deps.writable())) throw new Error('drafts: discard unavailable');
      if (finished) return;
      const t = tracked.get(id);
      if (t !== undefined) {
        // A pending write must not bring the draft back.
        t.cancel?.();
        t.cancel = null;
        // Keep the editor attached until a deliberate discard succeeds, so a failed one can resume autosaving.
        if (options?.explicit) t.discarding = true;
        else tracked.delete(id);
      }
      if (!isMainId(id)) return;
      // Review L3: deletion is queued behind the id's own writes (also the final one an untracking started) and is finished even if the
      // session closes meanwhile: `close` waits for it, and the store is still open then.
      // A deliberate discard needs a visible failure. A save that already committed must still report success.
      let failed = false;
      await enqueue(id, async () => {
        if (!deps.writable()) { failed = true; return; }
        await removeRows(id);
      }, () => { failed = true; });
      if (options?.explicit && t && tracked.get(id) === t) {
        if (failed) t.discarding = false;
        else tracked.delete(id);
      }
      if (failed && options?.explicit) throw new Error('drafts: discard failed');
    },

    async erased(erased, itemLive) {
      if (closed || !deps.writable()) return;
      const gone = new Set(erased.blobs);
      const obsolete = (id: string, file: DraftBody | DraftFile): boolean => {
        if (file.media.some((m) => m.cites.some((hash) => gone.has(hash)))) return true;
        if (file.kind === 'edit') return !itemLive(file.owner, id, 'entry');
        // A malformed calendar target is retained for explicit review/discard.
        return file.kind === 'calendar-edit' && typeof file.fields.item === 'string' && HEX32.test(file.fields.item)
          && !itemLive(file.owner, file.fields.item, 'cal.event');
      };
      const drop = (id: string): Promise<void> => {
        tracked.get(id)?.cancel?.();
        tracked.delete(id);
        return enqueue(id, () => removeRows(id));
      };
      // A newly edited item may have no row yet. Cancel its debounce before close can seal it.
      for (const [id, editor] of tracked) {
        const body = editor.body('erasure');
        if (body && obsolete(id, body)) void drop(id);
      }
      const p = (async () => {
        if (!(await loadKey(false))) return;
        await Promise.all(tails.values());
        if (closed || !deps.writable()) return;
        for (const row of await store.drafts(isMainId)) {
          if (closed || !deps.writable()) return;
          if (!isMainId(row.id)) continue;
          const file = readFile(row);
          if (file && obsolete(row.id, file)) await drop(row.id);
        }
      })();
      const q = p.catch(report);
      inflight.add(q);
      void q.finally(() => inflight.delete(q));
      await p;
    },

    async close() {
      if (closing) return;
      closing = true;
      // Review M1, spec 15 §3 "closing clears memory": every tracked editor is read and sealed now, synchronously, so state a teardown is
      // about to drop is still captured; then the key is zeroed; only then are the writes waited for, so a stalled IndexedDB can hold up
      // the close but never keeps the key in memory.
      const writes = [...tracked].map(([id, t]) => run(id, t, true));
      tracked.clear();
      closed = true;
      key?.fill(0);
      key = null;
      await Promise.all(writes);
      while (inflight.size > 0) await Promise.all([...inflight]);
      finished = true;
    },
  };
}
