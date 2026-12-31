import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { itemId, snapshotOf } from '../../../../test/fixtures/views';
import { fakeClock } from '../../../../test/fake-signer';
import { createDrafts, DRAFT_DEBOUNCE_MS } from '../../app/drafts';
import type { ProfileSession } from '../../app/runtime';
import { memoryKeyStore, memoryStore } from '../../core';
import { insecureSeededRng } from '../../core/ports';
import { type EditorInit, EntryEditor, initFromDraft, startEditor } from './editor.svelte';

// An edit's save asks for the platform's randomness.
vi.mock('./browser', async (original) => ({ ...(await original<object>()), logPlatform: () => ({ rng: insecureSeededRng('editor-save') }) }));

// The editor's draft rules (spec 07 §7): an edit draft is judged against the STORED entry, and an editor's "an editor is open" mark is
// always paired (review M3, L2).

const PERSON = 'aa'.repeat(32);
const ID = '0'.repeat(31) + '1';
const STORED = { date: '2026-01-01', title: '', text: 'hello', media: [], projectIds: [] };

function setup() {
  const store = memoryStore();
  const clock = fakeClock();
  const drafts = createDrafts({ store, keyStore: memoryKeyStore(), rng: insecureSeededRng('editor-test'), clock, timers: clock, writable: () => true });
  const session = { drafts } as unknown as ProfileSession;
  return { store, clock, drafts, session };
}

/** An edit resumed from a draft whose text differs from the stored entry's. */
const resumed = (text: string): EditorInit => ({ kind: 'edit', id: ID, owner: PERSON, ...STORED, text, base: STORED });

const textsOf = async (s: ReturnType<typeof setup>): Promise<string[]> => (await s.drafts.list()).map((d) => String(d.fields.text));

it('keeps editing and saving drafts after a failed discard, and lets the person retry', async () => {
  const s = setup();
  await s.drafts.open();
  const e = new EntryEditor(s.session, resumed('still here'), PERSON);
  await e.start();
  await s.drafts.flush();
  vi.spyOn(s.store, 'deleteDraft').mockRejectedValueOnce(new Error('unavailable'));
  expect(await e.discard()).toBe(false);
  expect(e.error).toBeTruthy();
  e.text = 'kept writing';
  e.changed();
  await s.clock.advance(DRAFT_DEBOUNCE_MS);
  expect(await textsOf(s)).toEqual(['kept writing']);
  expect(await e.discard()).toBe(true);
  e.dispose();
  expect(await textsOf(s)).toEqual([]);
});

describe('a resumed edit draft is judged against the stored entry (review M3)', () => {
  it('keeps the draft when the changes made since resuming are undone, but the text still differs from the entry', async () => {
    const s = setup();
    await s.drafts.open();
    const e = new EntryEditor(s.session, resumed('hello world'), PERSON);
    await e.start();
    e.text = 'hello world!';
    e.changed();
    await s.clock.advance(DRAFT_DEBOUNCE_MS);
    expect(await textsOf(s)).toEqual(['hello world!']);
    e.text = 'hello world'; // undo: equal to the draft as resumed, still different from the stored entry
    e.changed();
    await s.clock.advance(DRAFT_DEBOUNCE_MS);
    expect(await textsOf(s)).toEqual(['hello world']);
    e.dispose();
  });

  it('deletes the draft only when nothing differs from the stored entry any more', async () => {
    const s = setup();
    await s.drafts.open();
    const e = new EntryEditor(s.session, resumed('hello world'), PERSON);
    await e.start();
    e.text = 'hello world!';
    e.changed();
    await s.clock.advance(DRAFT_DEBOUNCE_MS);
    expect(await textsOf(s)).toEqual(['hello world!']);
    e.text = 'hello'; // the stored text again
    e.changed();
    await s.clock.advance(DRAFT_DEBOUNCE_MS);
    expect(await textsOf(s)).toEqual([]);
    e.dispose();
  });

  it('without a stored base (a fresh edit) the starting values are the baseline', () => {
    const s = setup();
    const e = new EntryEditor(s.session, { kind: 'edit', id: ID, owner: PERSON, ...STORED }, PERSON);
    expect(e.draftBody()).toBeNull();
    e.text = 'changed';
    expect(e.draftBody()).not.toBeNull();
  });
});

describe('what Cancel asks about (spec 07 §7)', () => {
  it('an edit that changed nothing has nothing to lose, and any change, or anything in a new entry, has', () => {
    const edit = (): EntryEditor => new EntryEditor(setup().session, { kind: 'edit', id: ID, owner: PERSON, ...STORED }, PERSON);
    const same = edit();
    expect(same.hasContent).toBe(true);
    expect(same.draftBody()).toBeNull();
    const changes: ((e: EntryEditor) => void)[] = [(e) => { e.text = 'hello again'; }, (e) => { e.title = 'Hi'; }, (e) => { e.date = '2025-12-31'; }, (e) => { e.text = ''; }];
    for (const change of changes) {
      const e = edit();
      change(e);
      expect(e.draftBody()).not.toBeNull();
    }
    const fresh = (init: Partial<EditorInit>): EntryEditor => new EntryEditor(setup().session, { kind: 'new', id: ID, owner: PERSON, ...init }, PERSON);
    expect(fresh({}).draftBody()).toBeNull();
    for (const init of [{ text: 'a' }, { title: 'a' }]) expect(fresh(init).draftBody()).not.toBeNull();
  });
});

describe('an edit draft keeps what the entry said when the edit began (R9-01)', () => {
  it('a resumed draft writes against that, not against the entry as it is by then', () => {
    const s = setup();
    const e = new EntryEditor(s.session, { kind: 'edit', id: ID, owner: PERSON, ...STORED }, PERSON);
    e.text = 'hello world';
    const body = e.draftBody()!;
    const init = initFromDraft(ID, body)!;
    expect(init.opened).toEqual(STORED);
    // The entry has been edited elsewhere since: the stored entry now says something else, and the draft still knows what it began from.
    const later = new EntryEditor(s.session, { ...init, base: { ...STORED, text: 'hello elsewhere' } }, PERSON);
    expect((later.draftBody()!.fields as { opened: { text: string } }).opened.text).toBe('hello');
  });
  it('a draft from before it was kept falls back to the stored entry', () => {
    const s = setup();
    const e = new EntryEditor(s.session, resumed('hello world'), PERSON);
    expect((e.draftBody()!.fields as { opened: { text: string } }).opened.text).toBe('hello');
  });
});

describe('the date of an entry (spec 07 §2)', () => {
  afterEach(() => void vi.useRealTimers());
  const TOMORROW = '2026-06-05';
  const at = (init: Partial<EditorInit>): EntryEditor => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 5, 4, 12));
    return new EntryEditor(setup().session, { kind: 'edit', id: ID, owner: PERSON, ...STORED, ...init }, PERSON);
  };

  it('an edit may keep the date the entry was opened with, though it is tomorrow here (written further east)', () => {
    const e = at({ date: TOMORROW });
    expect(e.dateOk).toBe(true);
    expect(e.latestDate('2026-06-04')).toBe(TOMORROW); // the picker's limit, so the form itself does not refuse it
    e.toDone();
    expect(e.step).toBe('done');
    e.date = '2026-06-06';
    expect(e.dateOk).toBe(false);
    e.date = '2026-06-04';
    expect(e.dateOk).toBe(true);
    e.date = TOMORROW;
    expect(e.dateOk).toBe(true);
  });

  it('an edit resumed from a draft keeps it too, and a date picked in the draft does not count as the opened one', () => {
    const opened = { ...STORED, date: TOMORROW };
    expect(at({ date: TOMORROW, base: opened, opened, resumedDraft: true }).dateOk).toBe(true);
    expect(at({ date: TOMORROW, base: STORED, opened: STORED, resumedDraft: true }).dateOk).toBe(false);
  });

  it('a new entry is still dated today or earlier', () => {
    const e = at({ kind: 'new', date: TOMORROW });
    expect(e.dateOk).toBe(false);
    expect(e.latestDate('2026-06-04')).toBe('2026-06-04');
  });

  it('the screen takes today from the live clock, so the picker follows midnight', () => {
    const source = readFileSync(new URL('./EntryEditor.svelte', import.meta.url), 'utf8');
    expect(source).toContain('const ticking = liveClock();');
    expect(source).toContain('max={editor.latestDate(today)}');
    expect(source).not.toContain('todayLocal()');
  });
});

describe('saving an edit of an entry that was deleted elsewhere (R9-03)', () => {
  // The words stay in the open editor. The stored draft stays only until the erasure reaches this device's drafts: it goes with the erasure (spec 07 §7,
  // `drafts.erased`, which the runtime wires to the core's erasures), while the words are still on screen.
  it('stops tracking an unchanged edit erased before the first keystroke', async () => {
    const s = setup();
    const e = new EntryEditor(s.session, { kind: 'edit', owner: PERSON, id: ID, ...STORED }, PERSON);
    await e.start();
    expect(e.draftBody()).toBeNull();
    await s.drafts.erased({ events: [], blobs: [] }, (owner, id, type) => {
      expect([owner, id, type]).toEqual([PERSON, ID, 'entry']);
      return false;
    });
    e.text = 'Words typed after the erasure';
    e.changed();
    await s.clock.advance(DRAFT_DEBOUNCE_MS);
    expect(e.text).toBe('Words typed after the erasure');
    e.dispose();
    await s.drafts.close();
    expect(await s.store.draftIds()).toEqual([]);
  });

  it('says so, writes nothing, keeps the words on screen, and the stored draft goes with the erasure', async () => {
    const w = scenario();
    w.standardFamily();
    const mum = w.fx.people.mum.pubkey;
    w.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(1), op: 'create', set: { date: '2026-10-14', mode: 'write', text: 'hello' } });
    w.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(1), op: 'tombstone' });
    const snap = snapshotOf(w);
    const saveMany = vi.fn(async () => ({ ok: true }));
    const s = setup();
    const session = { drafts: s.drafts, fathom: () => ({ snapshot: () => snap, saveMany }) } as unknown as ProfileSession;
    const e = new EntryEditor(session, { kind: 'edit', id: itemId(1), owner: mum, date: '2026-10-14', title: '', text: 'hello', media: [], projectIds: [] }, mum);
    await e.start();
    e.text = 'hello world';
    e.changed();
    await s.clock.advance(DRAFT_DEBOUNCE_MS);
    expect(await e.save()).toBe(false);
    expect(e.error).toContain('deleted on another device');
    expect(saveMany).not.toHaveBeenCalled();
    expect(e.text).toBe('hello world');
    expect((await s.drafts.list()).map((d) => String(d.fields.text))).toEqual(['hello world']);
    await s.drafts.erased({ events: [], blobs: [] }, () => false);
    expect(await s.drafts.list()).toEqual([]);
    expect(e.text).toBe('hello world');
    expect(await e.save()).toBe(false);
    expect(e.error).toContain('deleted on another device');
    // Done on the first screen says it too, before the person goes on to choose projects.
    e.error = null;
    e.toDone();
    expect(e.step).toBe('write');
    expect(e.error).toContain('deleted on another device');
    e.dispose();
  });
});

describe('startEditor keeps the open-editor mark paired (review L2)', () => {
  function host(destroyAfterOpen: boolean) {
    const log = { begun: 0, ended: 0, destroyed: false };
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const tracked: string[] = [];
    const untracked: string[] = [];
    const session = {
      drafts: {
        open: async () => {
          await gate;
          return true;
        },
        track: (id: string) => {
          tracked.push(id);
          return () => untracked.push(id);
        },
        touch: () => undefined,
      },
    } as unknown as ProfileSession;
    const port = {
      isDestroyed: () => log.destroyed,
      beginEditing: () => {
        log.begun++;
        return () => void log.ended++;
      },
    };
    return { log, session, port, tracked, untracked, finish: () => {
        if (destroyAfterOpen) log.destroyed = true;
        release();
      },
    };
  }

  it('gives the mark back, and untracks the draft, when the screen goes away while the editor loads', async () => {
    const h = host(true);
    const p = startEditor(h.session, { kind: 'new', id: ID, owner: PERSON }, PERSON, h.port);
    expect(h.log.begun).toBe(1);
    h.finish();
    expect(await p).toBeNull();
    expect(h.log.ended).toBe(1);
    expect(h.tracked).toEqual([ID]);
    expect(h.untracked).toEqual([ID]); // nothing stays tracked
  });

  it('gives the mark back when starting fails', async () => {
    const h = host(false);
    (h.session.drafts as unknown as { open: () => Promise<boolean> }).open = async () => {
      throw new Error('the database cannot be read');
    };
    await expect(startEditor(h.session, { kind: 'new', id: ID, owner: PERSON }, PERSON, h.port)).rejects.toThrow('cannot be read');
    expect(h.log.begun).toBe(1);
    expect(h.log.ended).toBe(1);
  });

  it('hands both to the screen on success, which ends them', async () => {
    const h = host(false);
    const p = startEditor(h.session, { kind: 'new', id: ID, owner: PERSON }, PERSON, h.port);
    h.finish();
    const started = await p;
    expect(started).not.toBeNull();
    expect(h.log.ended).toBe(0);
    started!.editor.dispose();
    started!.end();
    expect(h.log.ended).toBe(1);
    expect(h.untracked).toEqual([ID]);
  });
});

it('on a removed device says that another try won\'t save it, and keeps what was typed on screen and in the draft', async () => {
  const w = scenario();
  w.standardFamily();
  const mum = w.fx.people.mum.pubkey;
  w.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(1), op: 'create', set: { date: '2020-01-01', mode: 'write', text: 'hello' } });
  const snap = snapshotOf(w), saveMany = vi.fn(async () => ({ ok: false, reason: 'refused', detail: 'beyond-cut' }));
  const s = setup();
  const session = { drafts: s.drafts, fathom: () => ({ snapshot: () => snap, saveMany }) } as unknown as ProfileSession;
  const e = new EntryEditor(session, { kind: 'edit', id: itemId(1), owner: mum, date: '2020-01-01', title: '', text: 'hello', media: [], projectIds: [] }, mum);
  await e.start();
  e.text = 'typed just now';
  e.changed();
  await s.clock.advance(DRAFT_DEBOUNCE_MS);
  expect(await e.save()).toBe(false);
  expect(saveMany).toHaveBeenCalled();
  expect(e.error).toBe('Not saved: nothing new can be saved on this device since it was removed. Trying again won\'t help.');
  expect(e.text).toBe('typed just now');
  expect(await textsOf(s)).toEqual(['typed just now']);
  e.dispose();
});
