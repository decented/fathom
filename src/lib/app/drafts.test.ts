import { sha256 } from '@noble/hashes/sha2.js';
import { describe, expect, it } from 'vitest';
import { fakeClock } from '../../../test/fake-signer';
import { type DraftRow, HEX32, memoryKeyStore, memoryStore, newId, toHex } from '../core';
import { insecureSeededRng } from '../core/ports';
import { createDrafts, DRAFT_DEBOUNCE_MS, type DraftBody, type Drafts } from './drafts';
import { DRAFTS_KEY_NAME } from './key-names';

// Spec 07 §7: drafts are sealed under the `drafts` KeyStore value, written on a 3 s debounce and when asked, only by the writer tab, and
// deleted when their item is erased. Plan Task 2 review ruling: a read-only tab writes no drafts.

const PERSON = 'aa'.repeat(32);
const OTHER = 'bb'.repeat(32);
const HASH_A = 'a1'.repeat(32);
const HASH_B = 'b2'.repeat(32);

async function setup(o: { writable?: boolean } = {}) {
  const store = memoryStore();
  const keyStore = memoryKeyStore();
  const clock = fakeClock();
  const rng = insecureSeededRng('drafts-test');
  let writable = o.writable ?? true;
  const errors: unknown[] = [];
  const make = (): Drafts => createDrafts({ store, keyStore, rng, clock, timers: clock, writable: () => writable, onError: (e) => errors.push(e) });
  return { store, keyStore, clock, rng, make, errors, setWritable: (w: boolean) => (writable = w) };
}

const body = (text: string, extra: Partial<DraftBody> = {}): DraftBody => ({ kind: 'new', owner: PERSON, fields: { text }, media: [], ...extra });
const idOf = (n: number): string => n.toString(16).padStart(32, '0');
const blobMedia = (hash: string, bytes: Uint8Array) => ({ ref: { media_id: idOf(9), sha256: hash }, blobs: [{ sha256: hash, bytes }], cites: [hash] });

describe('drafts', () => {
  it('writes nothing until the debounce has passed, then one sealed row that reads back', async () => {
    const s = await setup();
    const d = s.make();
    await d.open();
    const id = idOf(1);
    let text = 'a';
    d.track(id, () => body(text));
    d.touch(id);
    await s.clock.advance(DRAFT_DEBOUNCE_MS - 1);
    expect(await s.store.drafts()).toEqual([]);
    text = 'ab'; // another change restarts the wait
    d.touch(id);
    await s.clock.advance(DRAFT_DEBOUNCE_MS - 1);
    expect(await s.store.drafts()).toEqual([]);
    await s.clock.advance(1);
    const rows = await s.store.drafts();
    expect(rows.map((r) => r.id)).toEqual([id]);
    expect(rows[0]!.iv).toHaveLength(12);
    expect(toHex(rows[0]!.data)).not.toContain(toHex(new TextEncoder().encode('ab')));
    expect((await d.read(id))!.body.fields).toEqual({ text: 'ab' });
    expect(await d.list()).toEqual([{ id, kind: 'new', owner: PERSON, updatedAt: s.clock.nowSeconds(), fields: { text: 'ab' } }]);
  });

  it('keeps calendar drafts sealed and checks edited events in their own item namespace', async () => {
    const s = await setup(), d = s.make();
    await d.open();
    const calendarDraft = idOf(700), item = idOf(701), entryDraft = idOf(702);
    d.track(calendarDraft, () => body('event', { kind:'calendar-edit', fields:{item,form:{summary:'Private appointment'}} }));
    d.track(entryDraft, () => body('entry', {kind:'edit'}));
    await d.flush();
    const closed = s.make(); await closed.open();
    expect((await closed.read(calendarDraft))?.body.kind).toBe('calendar-edit');
    const calls: unknown[] = [];
    await d.erased({events:[],blobs:[]}, (owner,id,type) => { calls.push([owner,id,type]); return type === 'cal.event'; });
    expect(calls).toContainEqual([PERSON,item,'cal.event']);
    expect(await d.read(calendarDraft)).not.toBeNull();
    expect(await d.read(entryDraft)).toBeNull();
    await d.erased({events:[],blobs:[]}, () => false);
    expect(await d.read(calendarDraft)).toBeNull();
  });

  it('retains a decryptable calendar draft with damaged target metadata for explicit discard', async () => {
    const s = await setup(), d = s.make(); await d.open();
    const id = idOf(710);
    d.track(id, () => body('recoverable', {kind:'calendar-edit',fields:{form:{summary:'Unfinished event'}}}));
    await d.flush();
    expect((await d.list()).some((draft) => draft.id === id)).toBe(true);
    await d.erased({events:[],blobs:[]}, () => { throw new Error('invalid target must not become an entry lookup'); });
    expect((await d.read(id))?.body.fields.form).toEqual({summary:'Unfinished event'});
    await d.remove(id); expect(await d.read(id)).toBeNull();
  });

  it('makes the 32-byte drafts key in the writer tab only, and never twice', async () => {
    const s = await setup({ writable: false });
    const d = s.make();
    expect(await d.open()).toBe(false);
    expect(await s.keyStore.get(DRAFTS_KEY_NAME)).toBeNull();
    s.setWritable(true);
    expect(await d.open()).toBe(true);
    const key = await s.keyStore.get(DRAFTS_KEY_NAME);
    expect(key).toHaveLength(32);
    expect(await s.make().open()).toBe(true);
    expect(await s.keyStore.get(DRAFTS_KEY_NAME)).toEqual(key);
  });

  it('a read-only tab writes no draft, on the debounce, on flush or on close', async () => {
    const s = await setup();
    const w = s.make();
    await w.open();
    s.setWritable(false);
    const ro = s.make();
    expect(await ro.open()).toBe(true); // it may read with the key the writer made
    const id = idOf(2);
    ro.track(id, () => body('typed in a read-only tab'));
    ro.touch(id);
    await s.clock.advance(DRAFT_DEBOUNCE_MS * 2);
    await ro.flush();
    await ro.close();
    expect(await s.store.drafts()).toEqual([]);
  });

  it('flush and close write the open editors at once', async () => {
    const s = await setup();
    const d = s.make();
    await d.open();
    d.track(idOf(3), () => body('three'));
    d.track(idOf(4), () => body('four'));
    await d.flush(idOf(3));
    expect((await s.store.drafts()).map((r) => r.id)).toEqual([idOf(3)]);
    await d.close(); // lock, picker or sign-out: nothing is left in memory unwritten
    expect((await s.store.drafts()).map((r) => r.id).sort()).toEqual([idOf(3), idOf(4)]);
    // And what close wrote is readable by a later session with the stored key.
    const later = s.make();
    expect((await later.read(idOf(4)))!.body.fields).toEqual({ text: 'four' });
  });

  it('stopping a tracked editor writes its last state', async () => {
    const s = await setup();
    const d = s.make();
    await d.open();
    const stop = d.track(idOf(5), () => body('left mid-sentence'));
    stop();
    await d.close();
    expect((await d.list()).length).toBe(0); // closed: the key is gone
    expect((await s.store.drafts()).map((r) => r.id)).toEqual([idOf(5)]);
  });

  it('keeps media in their own sealed rows, written once, and returns them with the draft', async () => {
    const s = await setup();
    const d = s.make();
    await d.open();
    const bytes = new Uint8Array([1, 2, 3, 4, 5]);
    // The blob's row is addressed by its hash: use the real hash so a read can check it.
    const { sha256 } = await import('@noble/hashes/sha2.js');
    const hash = toHex(sha256(bytes));
    const id = idOf(6);
    let media = [blobMedia(hash, bytes)];
    d.track(id, () => body('with a photo', { media }));
    await d.flush(id);
    const first = await s.store.drafts();
    expect(first.map((r) => r.id).sort()).toEqual([id, `${id}.${hash}`].sort());
    const mediaRow = first.find((r) => r.id.includes('.'))!;
    await d.flush(id);
    expect((await s.store.drafts()).find((r) => r.id.includes('.'))!.iv).toEqual(mediaRow.iv); // an unchanged blob is not sealed again
    const back = await d.read(id);
    expect(back!.lost).toBe(0);
    expect(back!.body.media[0]!.blobs[0]!.bytes).toEqual(bytes);
    media = []; // the photo was removed
    await d.flush(id);
    expect((await s.store.drafts()).map((r) => r.id)).toEqual([id]);
  });

  it('counts a medium whose blob cannot be read as lost, and still returns the rest', async () => {
    const s = await setup();
    const d = s.make();
    await d.open();
    const { sha256 } = await import('@noble/hashes/sha2.js');
    const bytes = new Uint8Array([9, 9, 9]);
    const hash = toHex(sha256(bytes));
    const id = idOf(7);
    d.track(id, () => body('x', { media: [blobMedia(hash, bytes)] }));
    await d.flush(id);
    await s.store.deleteDraft(`${id}.${hash}`);
    const back = await d.read(id);
    expect(back!.lost).toBe(1);
    expect(back!.body.media).toEqual([]);
  });

  it('a row does not open under another id (the AAD is the row id), under another key, or in an unknown format', async () => {
    const s = await setup();
    const d = s.make();
    await d.open();
    const id = idOf(8);
    d.track(id, () => body('secret'));
    await d.flush(id);
    const row = (await s.store.drafts())[0]!;
    const moved: DraftRow = { ...row, id: idOf(10) };
    await s.store.putDraft(moved);
    expect(await d.read(idOf(10))).toBeNull();
    expect((await d.list()).map((x) => x.id)).toEqual([id]); // the copy is skipped, and removed by the writer
    expect((await s.store.drafts()).map((r) => r.id)).toEqual([id]);
    // Another key
    await s.keyStore.put(DRAFTS_KEY_NAME, new Uint8Array(32).fill(7));
    expect(await s.make().read(id)).toBeNull();
    // An unknown version, sealed properly
    const s2 = await setup();
    const d2 = s2.make();
    await d2.open();
    const key = (await s2.keyStore.get(DRAFTS_KEY_NAME))!;
    const { gcm } = await import('@noble/ciphers/aes.js');
    const iv = new Uint8Array(12).fill(1);
    const plain = new TextEncoder().encode(JSON.stringify({ v: 2, kind: 'new', owner: PERSON, fields: {}, media: [] }));
    await s2.store.putDraft({ id, iv, data: gcm(key, iv, new TextEncoder().encode(id)).encrypt(plain), updatedAt: 1 });
    expect(await d2.read(id)).toBeNull();
  });

  it('remove deletes the draft and its media, and a pending write does not bring it back', async () => {
    const s = await setup();
    const d = s.make();
    await d.open();
    const id = idOf(11);
    d.track(id, () => body('saved'));
    d.touch(id);
    await d.remove(id);
    await s.clock.advance(DRAFT_DEBOUNCE_MS * 2);
    expect(await s.store.drafts()).toEqual([]);
    d.track(id, () => body('again'));
    await d.flush(id);
    expect((await s.store.drafts()).length).toBe(1);
    await d.remove(id);
    expect(await s.store.drafts()).toEqual([]);
  });

  it('an erasure removes the draft of an edit whose entry is gone, or that cites an erased blob, and no other', async () => {
    const s = await setup();
    const d = s.make();
    await d.open();
    const gone = idOf(21);
    const alive = idOf(22);
    const cites = idOf(23);
    const fresh = idOf(24);
    d.track(gone, () => body('g', { kind: 'edit' }));
    d.track(alive, () => body('a', { kind: 'edit' }));
    d.track(cites, () => body('c', { kind: 'edit', media: [{ ref: {}, blobs: [], cites: [HASH_A] }] }));
    d.track(fresh, () => body('n')); // a new entry has no item yet: not "gone"
    await d.flush();
    await d.erased({ events: [HEX32.source], blobs: [HASH_A] }, (_owner, id) => id !== gone);
    expect((await s.store.drafts()).map((r) => r.id).sort()).toEqual([alive, fresh].sort());
    expect(await d.read(OTHER)).toBeNull();
  });

  it('close zeroes the key before it waits for a stalled write, and still writes the last state (review M1)', async () => {
    const s = await setup();
    // The arrays the drafts hold as their key: whatever the key store hands over, and the key it mints.
    const seen: Uint8Array[] = [];
    const ks = { ...s.keyStore, get: async (n: string) => { const v = await s.keyStore.get(n); if (v) seen.push(v); return v; }, put: async (n: string, v: Uint8Array) => { seen.push(v); await s.keyStore.put(n, v); } };
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const store = { ...s.store, putDraft: async (row: DraftRow) => { await gate; await s.store.putDraft(row); } };
    const d = createDrafts({ store, keyStore: ks, rng: s.rng, clock: s.clock, timers: s.clock, writable: () => true });
    await d.open();
    expect(seen.some((k) => k.some((b) => b !== 0))).toBe(true);
    d.track(idOf(40), () => body('last words'));
    const closing = d.close();
    // Nothing has been waited for yet (the put is stuck), and the key is already gone from memory.
    expect(seen.every((k) => k.every((b) => b === 0))).toBe(true);
    expect(await d.open()).toBe(false);
    release();
    await closing;
    expect((await s.store.drafts()).map((r) => r.id)).toEqual([idOf(40)]);
    expect((await s.make().read(idOf(40)))!.body.fields).toEqual({ text: 'last words' });
  });

  it('two first opens make one key (review L4)', async () => {
    const s = await setup();
    let puts = 0;
    const ks = { ...s.keyStore, get: async (n: string) => { await Promise.resolve(); return s.keyStore.get(n); }, put: async (n: string, v: Uint8Array) => { puts++; await s.keyStore.put(n, v); } };
    const d = createDrafts({ store: s.store, keyStore: ks, rng: s.rng, clock: s.clock, timers: s.clock, writable: () => true });
    expect(await Promise.all([d.open(), d.open()])).toEqual([true, true]);
    expect(puts).toBe(1);
  });

  it('a removal finishes even if the session closes meanwhile, and waits for the final write (review L3)', async () => {
    const s = await setup();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let hold = true;
    const store = { ...s.store, putDraft: async (row: DraftRow) => { if (hold) await gate; await s.store.putDraft(row); } };
    const d = createDrafts({ store, keyStore: s.keyStore, rng: s.rng, clock: s.clock, timers: s.clock, writable: () => true });
    await d.open();
    const id = idOf(41);
    const stop = d.track(id, () => body('saved entry'));
    stop(); // untracking starts the final write, which is stuck
    const removing = d.remove(id);
    const closing = d.close();
    hold = false;
    release();
    await Promise.all([removing, closing]);
    expect(await s.store.drafts()).toEqual([]); // the final write did not bring it back, and the close did not skip the removal
  });

  it('a save that committed just before the session closes still removes its "new" draft: the close re-seals the editor, the removal runs after it (M2 final review L2)', async () => {
    const s = await setup();
    const d = s.make();
    await d.open();
    const id = idOf(42);
    d.track(id, () => body('about to be saved'));
    const closing = d.close(); // the profile switch lands between the save's commit and the draft's removal: close re-seals the tracked editor
    await d.remove(id); // the editor's own removal, after the commit
    await closing;
    expect(await s.store.drafts()).toEqual([]);
    // Once the close has finished the store may be closed: a removal then is a no-op, not an error.
    await d.remove(id);
  });

  it('an erasure sweep on open removes drafts citing a barred blob without making a key (spec 07 §7)', async () => {
    const s = await setup();
    const w = s.make();
    await w.open();
    w.track(idOf(42), () => body('c', { kind: 'edit', media: [{ ref: {}, blobs: [], cites: [HASH_A] }] }));
    w.track(idOf(43), () => body('k', { kind: 'edit', media: [{ ref: {}, blobs: [], cites: [HASH_B] }] }));
    await w.flush();
    const later = s.make(); // a later session: no callback was ever heard
    // An event id equal to a draft's blob hash is another key space: it removes nothing.
    await later.erased({ events: [HASH_B], blobs: [HASH_A] }, () => true);
    expect((await s.store.drafts()).map((r) => r.id)).toEqual([idOf(43)]);
    // No key and nothing to read: the sweep makes none.
    const bare = await setup();
    await bare.make().erased({ events: [], blobs: [HASH_A] }, () => false);
    expect(await bare.keyStore.get(DRAFTS_KEY_NAME)).toBeNull();
  });

  it('a draft id must be 32 hex', async () => {
    const s = await setup();
    const d = s.make();
    expect(() => d.track('not-an-id', () => null)).toThrow();
    expect(HEX32.test(newId(s.rng))).toBe(true);
  });

  // Spec 07 §7: a resumed draft is already stored, so an editor that comes back to the stored entry deletes it.
  it('a resumed draft counts as written: undoing back to the stored entry before any write deletes the stale draft', async () => {
    const s = await setup();
    const d = s.make();
    await d.open();
    const id = idOf(50);
    const media = blobMedia(HASH_A, new Uint8Array([1, 2, 3]));
    media.blobs[0]!.sha256 = toHex(sha256(media.blobs[0]!.bytes));
    media.cites = [media.blobs[0]!.sha256];
    d.track(id, () => body('edited', { kind: 'edit', media: [media] }));
    await d.flush(id);
    await d.close();
    expect((await s.store.drafts()).length).toBe(2); // the main row and one media row

    // A later session resumes it, then the person undoes every change: the editor has nothing worth keeping.
    const later = s.make();
    const read = await later.read(id);
    expect(read).not.toBeNull();
    let undone = false;
    later.track(id, () => (undone ? null : body('edited', { kind: 'edit', media: [media] })), { resumed: { hashes: read!.body.media.flatMap((m) => m.blobs.map((b) => b.sha256)) } });
    undone = true;
    await later.flush(id);
    expect(await s.store.drafts()).toEqual([]);
    expect(s.errors).toEqual([]);
  });

  it('a draft that was not resumed, even if it was read, is not touched by an editor with nothing to keep', async () => {
    const s = await setup();
    const d = s.make();
    await d.open();
    const id = idOf(51);
    d.track(id, () => body('x', { kind: 'edit' }));
    await d.flush(id);
    await d.close();
    const later = s.make();
    await later.open();
    later.track(id, () => null); // not said to be resumed: nothing says the draft is this editor's
    await later.flush(id);
    expect((await s.store.drafts()).length).toBe(1);
    // A draft that was read but not used (the editor was destroyed first, or the kind did not match) is not marked either.
    const reader = s.make();
    expect(await reader.read(id)).not.toBeNull();
    reader.track(id, () => null);
    await reader.flush(id);
    expect((await s.store.drafts()).length).toBe(1);
  });

  // Spec 15 §3-§4: closing clears memory, so no loaded copy of the drafts key may outlive `close`.
  it('erased zeroes a second loaded drafts key when open set the key during the wait', async () => {
    const s = await setup();
    const first = s.make();
    await first.open(); // makes the key
    await first.close();
    const handed: Uint8Array[] = [];
    const keyStore = {
      get: async (n: string) => {
        const v = await s.keyStore.get(n);
        if (v) handed.push(v);
        await Promise.resolve();
        return v;
      },
      put: (n: string, v: Uint8Array) => s.keyStore.put(n, v),
      delete: (n: string) => s.keyStore.delete(n),
    };
    const d = createDrafts({ store: s.store, keyStore, rng: s.rng, clock: s.clock, timers: s.clock, writable: () => true, onError: (e) => s.errors.push(e) });
    await Promise.all([d.open(), d.erased({ events: [], blobs: [HASH_A] }, () => true)]);
    expect(handed).toHaveLength(2);
    expect(handed.filter((k) => k.every((b) => b === 0))).toHaveLength(1); // the copy that lost is zeroed at once
    await d.close();
    for (const k of handed) expect(k.every((b) => b === 0)).toBe(true);
  });
});



it('final draft sealing uses only the owned cleanup nonce after general randomness is fenced', async () => {
  const store = memoryStore(), keyStore = memoryKeyStore(), clock = fakeClock(), inner = insecureSeededRng('retiring-draft-nonce');
  let live = true, nonceCalls = 0; const sizes: number[] = [];
  const rng = { bytes(size: number) { if (!live) throw Error('fresh randomness is fenced'); sizes.push(size); return inner.bytes(size); } };
  const drafts = createDrafts({ store, keyStore, clock, timers: clock, rng, nonce: () => { nonceCalls++; return inner.bytes(12); }, writable: () => true });
  await drafts.open(); drafts.track(idOf(49), () => body('Seal the last unsaved text')); live = false; await drafts.close();
  expect(sizes).toEqual([32]); expect(nonceCalls).toBe(1); expect((await store.drafts()).map(row => row.id)).toEqual([idOf(49)]);
  live = true; const reader = createDrafts({ store, keyStore, clock, timers: clock, rng, writable: () => true });
  expect((await reader.read(idOf(49)))?.body.fields.text).toBe('Seal the last unsaved text'); await reader.close();
});
it('a cleanup nonce cannot substitute for live randomness when allocating a new draft key', async () => {
  const store = memoryStore(), keyStore = memoryKeyStore(), clock = fakeClock(); let nonces = 0;
  const drafts = createDrafts({ store, keyStore, clock, timers: clock, rng: { bytes() { throw Error('fresh key allocation refused'); } },
    nonce: () => { nonces++; return new Uint8Array(12); }, writable: () => true });
  await expect(drafts.open()).rejects.toThrow('fresh key allocation refused'); expect(nonces).toBe(0); expect(await keyStore.get(DRAFTS_KEY_NAME)).toBeNull(); await drafts.close();
});

describe('drafts during navigation, erasure and locking', () => {
  it('never prunes valid drafts when a list read returns after locking', async () => {
    const s = await setup(), d = s.make(), id = idOf(51);
    await d.open();
    const stop = d.track(id, () => body('keep this'));
    await d.flush();
    stop();
    const read = s.store.drafts.bind(s.store);
    let start!: () => void, release!: () => void;
    const started = new Promise<void>((resolve) => { start = resolve; });
    const resume = new Promise<void>((resolve) => { release = resolve; });
    s.store.drafts = async (include) => { start(); await resume; return read(include); };
    const listing = d.list();
    await started;
    await d.close();
    release();
    expect(await listing).toEqual([]);
    expect((await s.make().read(id))?.body.fields.text).toBe('keep this');
  });

  it('does not mint a key when a first open finishes after lock', async () => {
    const s = await setup(), d = s.make();
    const first = d.open();
    await d.close();
    expect(await first).toBe(false);
    expect(await s.keyStore.get(DRAFTS_KEY_NAME)).toBeNull();
  });

  it('does not revive an erased edit on its first delayed write or at close', async () => {
    const s = await setup(), d = s.make(), id = idOf(52);
    await d.open();
    d.track(id, () => body('deleted elsewhere', { kind: 'edit' }));
    d.touch(id);
    await d.erased({ events: [], blobs: [] }, () => false);
    await s.clock.advance(DRAFT_DEBOUNCE_MS);
    await d.close();
    expect(await s.store.drafts()).toEqual([]);
  });

  it('stops tracking an unchanged event on erasure and leaves other edits available', async () => {
    const s = await setup(), d = s.make(), id = idOf(57), other = idOf(58);
    await d.open();
    let changed = false;
    for (const [draft, item] of [[id, idOf(59)], [other, idOf(60)]] as const) {
      d.track(draft, purpose => !changed && purpose !== 'erasure' ? null :
        body('Event', { kind: 'calendar-edit', fields: { item } }));
    }
    await d.flush();
    expect(await s.store.draftIds()).toEqual([]);
    await d.erased({ events: [], blobs: [] }, (owner, item, type) => {
      expect([owner, type]).toEqual([PERSON, 'cal.event']);
      return item !== idOf(59);
    });
    changed = true;
    d.touch(id);
    d.touch(other);
    await d.close();
    expect(await s.store.draftIds()).toEqual([other]);
  });

  it('does not let a replaced editor overwrite the new editor on debounce', async () => {
    const s = await setup(), d = s.make(), id = idOf(53);
    await d.open();
    d.track(id, () => body('old'));
    d.touch(id);
    d.track(id, () => body('new'));
    await d.flush();
    await s.clock.advance(DRAFT_DEBOUNCE_MS);
    expect((await d.read(id))?.body.fields.text).toBe('new');
  });
});

it('reports a failed explicit discard without misreporting a committed save as failed', async () => {
  const s = await setup(), d = s.make(), id = idOf(54);
  await d.open();
  d.track(id, () => body('still here'));
  await d.flush();
  s.store.deleteDraft = async () => { throw new Error('write failed'); };
  await expect(d.remove(id, { explicit: true })).rejects.toThrow('discard failed');
  expect((await d.list()).map((draft) => draft.id)).toEqual([id]);
  await expect(d.remove(id)).resolves.toBeUndefined();
  expect(s.errors).toHaveLength(2);
});

it('lists and checks erasures without pulling in media, opens only one draft and discards by key', async () => {
  const s = await setup(), d = s.make(), a = idOf(61), b = idOf(62);
  await d.open();
  const bytes = new Uint8Array([7, 8, 9]), hash = toHex(sha256(bytes));
  for (const id of [a, b]) {
    const stop = d.track(id, () => body(id, { media: [blobMedia(hash, bytes)] }));
    await d.flush(id);
    stop();
  }
  const read = s.store.drafts.bind(s.store), loaded: string[] = [];
  s.store.drafts = async (include) => {
    const rows = await read(include);
    loaded.push(...rows.map((row) => row.id));
    return rows;
  };
  expect(await d.list()).toHaveLength(2);
  expect(loaded.splice(0)).toEqual([a, b]);
  expect((await d.list(b)).map((draft) => draft.id)).toEqual([b]);
  expect(loaded.splice(0)).toEqual([b]);
  expect(await d.list(b + '.' + hash)).toEqual([]);
  expect(loaded).toEqual([]);
  await d.erased({ events: [], blobs: [] }, () => true);
  expect(loaded.splice(0)).toEqual([a, b]);
  expect((await d.read(b))?.body.media[0]?.blobs[0]?.bytes).toEqual(bytes);
  expect(loaded.splice(0)).toEqual([b, b + '.' + hash]);
  await d.remove(a, { explicit: true });
  expect(loaded).toEqual([]);
  expect((await read()).map((row) => row.id)).toEqual([b, b + '.' + hash]);
  await d.close();
});

it('keeps an unfinished draft if the tab loses the writer lock while finding rows to discard', async () => {
  const s = await setup(), d = s.make(), id = idOf(60);
  await d.open();
  let text = 'still here';
  d.track(id, () => body(text));
  await d.flush(id);
  const read = s.store.draftIds.bind(s.store);
  s.store.draftIds = async () => {
    s.store.draftIds = read;
    const rows = await read();
    s.setWritable(false);
    return rows;
  };
  await expect(d.remove(id, { explicit: true })).rejects.toThrow('discard failed');
  expect((await d.read(id))?.body.fields.text).toBe(text);
  s.setWritable(true);
  text = 'writing again';
  await d.flush(id);
  expect((await d.read(id))?.body.fields.text).toBe(text);
});

it('a lock queued behind a failed attachment write keeps both the new text and the photo', async () => {
  const s = await setup(), d = s.make(), id = idOf(55);
  await d.open();
  const bytes = new Uint8Array([8, 1, 2]), hash = toHex(sha256(bytes));
  const media = [blobMedia(hash, bytes)];
  let text = 'before';
  d.track(id, () => body(text, { media }));
  const put = s.store.putDraft.bind(s.store);
  const mediaRow = `${id}.${hash}`;
  let fail = true;
  s.store.putDraft = async (row) => {
    if (fail && row.id === mediaRow) { fail = false; throw new Error('storage busy'); }
    await put(row);
  };
  const first = d.flush(id);
  text = 'after';
  const lock = d.close();
  await Promise.all([first, lock]);
  expect(s.errors).toHaveLength(1);
  const back = await s.make().read(id);
  expect(back?.body.fields).toEqual({ text: 'after' });
  expect(back?.lost).toBe(0);
  expect(back?.body.media[0]?.blobs[0]?.bytes).toEqual(bytes);
});

it('an unchanged final flush retries a failed main row without rewriting its successful media', async () => {
  const s = await setup(), d = s.make(), id = idOf(56);
  await d.open();
  const bytes = new Uint8Array([6, 7]), hash = toHex(sha256(bytes));
  d.track(id, () => body('keep me', { media: [blobMedia(hash, bytes)] }));
  const put = s.store.putDraft.bind(s.store);
  let attempts = 0, photos = 0;
  s.store.putDraft = async (row) => {
    if (row.id === id && ++attempts === 1) throw new Error('try again');
    if (row.id !== id) photos++;
    await put(row);
  };
  await Promise.all([d.flush(id), d.close()]);
  expect(s.errors).toHaveLength(1);
  expect(photos).toBe(1);
  expect((await s.make().read(id))?.body.fields).toEqual({ text: 'keep me' });
});

it('retries a failed removal on close after the writer undoes the last change', async () => {
  const s = await setup(), d = s.make(), id = idOf(57);
  await d.open();
  let edited = true;
  d.track(id, () => edited ? body('no longer wanted', { kind: 'edit' }) : null);
  await d.flush(id);
  const drop = s.store.deleteDraft.bind(s.store);
  let fail = true;
  s.store.deleteDraft = async (key) => {
    if (fail) { fail = false; throw new Error('try again'); }
    await drop(key);
  };
  edited = false;
  await d.flush(id);
  await d.close();
  expect(s.errors).toHaveLength(1);
  expect(await s.store.drafts()).toEqual([]);
});

it('cleans up old media when typing resumes after a failed clear', async () => {
  const s = await setup(), d = s.make(), id = idOf(58);
  await d.open();
  const bytes = new Uint8Array([3, 4]), hash = toHex(sha256(bytes));
  let draft: DraftBody | null = body('old', { media: [blobMedia(hash, bytes)] });
  d.track(id, () => draft);
  await d.flush(id);
  const drop = s.store.deleteDraft.bind(s.store);
  let fail = true;
  s.store.deleteDraft = async (key, related) => {
    if (fail && related?.includes(`${id}.${hash}`)) { fail = false; throw new Error('try again'); }
    await drop(key, related);
  };
  draft = null;
  await d.flush(id);
  expect((await s.store.drafts()).map(row => row.id)).toEqual([id, `${id}.${hash}`]);
  draft = body('only this');
  await d.close();
  expect(s.errors).toHaveLength(1);
  expect((await s.store.drafts()).map((row) => row.id)).toEqual([id]);
  expect((await s.make().read(id))?.body.fields).toEqual({ text: 'only this' });
});

it('overlapping successful edits put each photo once and remove old media after the new main row', async () => {
  const s = await setup(), d = s.make(), id = idOf(59);
  await d.open();
  const photo = (n: number) => {
    const bytes = new Uint8Array([n]);
    return blobMedia(toHex(sha256(bytes)), bytes);
  };
  const a = photo(1), b = photo(2);
  const put = s.store.putDraft.bind(s.store), drop = s.store.deleteDraft.bind(s.store);
  const order: string[] = [];
  s.store.putDraft = async (row) => { order.push(row.id); await put(row); };
  s.store.deleteDraft = async (key) => { order.push('drop ' + key); await drop(key); };
  let media = [a];
  d.track(id, () => body('with a photo', { media }));
  const first = d.flush(id);
  media = [b];
  await Promise.all([first, d.flush(id), d.close()]);
  const old = `${id}.${a.ref.sha256}`, fresh = `${id}.${b.ref.sha256}`;
  expect(order).toEqual([old, id, fresh, id, 'drop ' + old]);
  expect(s.errors).toHaveLength(0);
  expect((await s.make().read(id))?.lost).toBe(0);
});

it('pauses between attachment, text and cleanup writes when this tab stops being the writer', async () => {
  const s = await setup(), d = s.make(), id = idOf(61);
  await d.open();
  const photo = (n: number) => {
    const bytes = new Uint8Array([n]);
    return blobMedia(toHex(sha256(bytes)), bytes);
  };
  const old = photo(1), fresh = photo(2);
  let draft = body('original', { media: [old] });
  d.track(id, () => draft);
  await d.flush(id);

  const put = s.store.putDraft.bind(s.store);
  const writes: string[] = [];
  s.store.putDraft = async (row) => {
    writes.push(row.id);
    await put(row);
    s.setWritable(false);
  };
  draft = body('new text', { media: [fresh] });
  await d.flush(id);
  expect(writes).toEqual([`${id}.${fresh.ref.sha256}`]);
  expect(await d.read(id)).toMatchObject({ body: { fields: { text: 'original' } }, lost: 0 });

  s.setWritable(true);
  await d.flush(id);
  expect(writes).toEqual([`${id}.${fresh.ref.sha256}`, id]);
  expect((await s.store.drafts()).map((row) => row.id)).toContain(`${id}.${old.ref.sha256}`);
  s.setWritable(true);
  await d.flush(id);
  expect((await s.store.drafts()).map((row) => row.id).sort()).toEqual([id, `${id}.${fresh.ref.sha256}`]);
  expect(await d.read(id)).toMatchObject({ body: { fields: { text: 'new text' } }, lost: 0 });
  expect(writes).toHaveLength(2);
  expect(s.errors).toEqual([]);
});

describe('recovering an interrupted draft write', () => {
  it('reports a failed write to the active editor and clears the warning only after the retry lands', async () => {
    const s = await setup(), d = s.make(), id = idOf(101);
    const updates: boolean[] = [];
    await d.open();
    d.track(id, () => body('The whole story'), { onWriteFailure: (failed) => updates.push(failed) });
    const put = s.store.putDraft.bind(s.store);
    s.store.putDraft = async () => { throw new Error('storage full'); };
    d.touch(id);
    await s.clock.advance(DRAFT_DEBOUNCE_MS);
    await d.list();
    expect(updates).toEqual([true]);
    await d.flush(id);
    expect(updates.at(-1)).toBe(true);
    expect(await d.read(id)).toBeNull();
    s.store.putDraft = put;
    await d.flush(id);
    expect(updates.at(-1)).toBe(false);
    expect((await d.read(id))?.body.fields.text).toBe('The whole story');
    await d.close();
  });

  it('keeps a late failed write out of a replacement editor', async () => {
    const s = await setup(), d = s.make(), id = idOf(102);
    const updates: boolean[] = [];
    await d.open();
    d.track(id, () => body('Early'), { onWriteFailure: (failed) => updates.push(failed) });
    const put = s.store.putDraft.bind(s.store);
    s.store.putDraft = async () => { s.store.putDraft = put; throw new Error('storage busy'); };
    const flushing = d.flush(id);
    d.track(id, () => body('Later'), { onWriteFailure: (failed) => updates.push(failed) });
    await flushing;
    expect(updates).toEqual([]);
    await d.flush();
    expect((await d.read(id))?.body.fields.text).toBe('Later');
    await d.close();
  });

  it.each(['leave', 'lock'] as const)('retries the sealed work once if the first write is also the last on %s', async (action) => {
    const s = await setup(), d = s.make(), id = idOf(103);
    await d.open();
    const bytes = new Uint8Array([3, 7, 2]), hash = toHex(sha256(bytes));
    const stop = d.track(id, () => body('With a photo', { media: [blobMedia(hash, bytes)] }));
    const put = s.store.putDraft.bind(s.store), main: DraftRow[] = [];
    let writes = 0;
    s.store.putDraft = async (row) => {
      if (row.id !== id) writes++;
      else if (main.push(row) === 1) throw new Error('interrupted');
      await put(row);
    };
    if (action === 'leave') stop();
    await d.close();
    expect(main).toHaveLength(2);
    expect(main[1]).toBe(main[0]);
    expect(writes).toBe(1);
    const next = s.make(), read = await next.read(id);
    expect(read?.body.fields.text).toBe('With a photo');
    expect(read?.body.media[0]?.blobs[0]?.bytes).toEqual(bytes);
    await next.close();
  });

  it('bounds the final retry on a full store and does not retry after losing writer permission', async () => {
    for (const stopWriting of [false, true]) {
      const s = await setup(), d = s.make();
      let writes = 0;
      await d.open();
      d.track(idOf(104), () => body('Something'));
      s.store.putDraft = async () => {
        writes++;
        if (stopWriting) s.setWritable(false);
        throw new Error('storage full');
      };
      await d.close();
      expect(writes).toBe(stopWriting ? 1 : 2);
      expect(s.errors.length).toBeGreaterThan(0);
    }
  });

  it('a failed seal cannot stop a lock clearing its key and finishing other drafts', async () => {
    const s = await setup(), key = s.rng.bytes(32);
    const drafts = createDrafts({
      store: s.store, keyStore: { ...s.keyStore, get: async () => key }, rng: s.rng, clock: s.clock,
      timers: s.clock, writable: () => true, onError: (error) => s.errors.push(error),
    });
    let broken = true;
    const updates: boolean[] = [];
    await drafts.open();
    drafts.track(idOf(105), () => {
      if (broken) throw new Error('Cannot read editor');
      return body('Visible');
    }, { onWriteFailure: (failed) => updates.push(failed) });
    await drafts.flush();
    expect(updates).toEqual([true]);
    broken = false;
    await drafts.flush();
    expect(updates.at(-1)).toBe(false);
    drafts.track(idOf(106), () => body('Other draft'));
    broken = true;
    const locking = drafts.close();
    expect(key.every((byte) => byte === 0)).toBe(true);
    await locking;
    expect((await s.store.draftIds())).toEqual([idOf(105), idOf(106)]);
    expect(s.errors).toHaveLength(2);
    expect(await drafts.read(idOf(105))).toBeNull();
  });

  it('does not publish a half-prepared attachment if sealing the text fails', async () => {
    const s = await setup(), id = idOf(107);
    let count = 0;
    const drafts = createDrafts({
      store: s.store, keyStore: s.keyStore, rng: s.rng, clock: s.clock, timers: s.clock, writable: () => true,
      nonce: () => { if (++count === 2) throw new Error('randomness unavailable'); return s.rng.bytes(12); },
      onError: (error) => s.errors.push(error),
    });
    await drafts.open();
    let photo = true;
    drafts.track(id, () => body('Hello', { media: photo ? [blobMedia(HASH_A, new Uint8Array([2]))] : [] }));
    await drafts.flush();
    expect(s.errors).toHaveLength(1);
    photo = false;
    await drafts.flush();
    expect(await s.store.draftIds()).toEqual([id]);
    await drafts.close();
  });
});
