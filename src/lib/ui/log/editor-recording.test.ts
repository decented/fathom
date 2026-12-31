import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import type { CaptureEnv, RecorderLike } from '../../platform/browser/capture';
import { WavRecorder, type WavSource } from '../../platform/browser/wav-recorder';

const h = vi.hoisted(() => ({ capture: null as unknown, media: null as unknown }));
vi.mock('./browser', async (orig) => ({ ...(await orig<object>()), logPlatform: () => ({ capture: h.capture, media: h.media, rng: null, files: null }) }));

import { fakeClock } from '../../../../test/fake-signer';
import { createDrafts } from '../../app/drafts';
import type { ProfileSession } from '../../app/runtime';
import { memoryKeyStore, memoryStore } from '../../core';
import { insecureSeededRng } from '../../core/ports';
import type { FileSource } from '../../platform/browser/media';
import { EntryEditor } from './editor.svelte';
import { leaveBlocked } from './leave';

const tick = async (): Promise<void> => {
  for (let i = 0; i < 60; i++) await Promise.resolve();
};

/** An editor on a fake capture world whose recorder self-test answers when the test says so. */
async function world() {
  const w = { opened: 0, stopped: [] as number[], ticks: new Map<number, () => void>(), release: (() => {}) as (c: 'wav') => void };
  const proof = new Promise<'wav'>((r) => (w.release = r));
  const source = (): WavSource => ({ sampleRate: 16_000, onLost: () => {}, begin: async () => {}, end: async () => {} });
  const env: CaptureEnv = {
    recorderSupported: true,
    isTypeSupported: () => true,
    async getStream() {
      const id = w.opened++;
      return { stop: () => void w.stopped.push(id) };
    },
    createRecorder: () => new WavRecorder(source()) as RecorderLike,
    proveRecorder: () => proof,
    now: () => 0,
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: (fn) => {
      w.ticks.set(w.ticks.size + 1, fn);
      return w.ticks.size;
    },
    clearInterval: (h) => void w.ticks.delete(h as number),
    requestWakeLock: null,
    onVisible: () => () => {},
  };
  h.capture = env;
  const clock = fakeClock();
  const drafts = createDrafts({ store: memoryStore(), keyStore: memoryKeyStore(), rng: insecureSeededRng('r'), clock, timers: clock, writable: () => true });
  await drafts.open();
  const editor = new EntryEditor({ drafts } as unknown as ProfileSession, { kind: 'new', id: '0'.repeat(31) + '1', owner: 'aa'.repeat(32) }, 'aa'.repeat(32));
  await editor.start();
  return { w, editor };
}

describe('starting a recording', () => {
  it('a second press while the first is starting (the prompt, the recorder self-test) does nothing: one stream, one session', async () => {
    const { w, editor } = await world();
    void editor.record('audio');
    await tick();
    expect(editor.starting).toBe(true);
    void editor.record('audio'); // the same button
    void editor.record('video'); // the other button
    await tick();
    expect(w.opened).toBe(1);
    w.release('wav');
    await tick();
    expect(editor.starting).toBe(false);
    expect(editor.recording).not.toBeNull();
    await editor.stopRecording();
    await tick();
    // Nothing was said, so nothing was recorded; the one microphone is let go, and no timer is left behind.
    expect(w.stopped).toEqual([0]);
    expect(w.ticks.size).toBe(0); // the timer was cleared with the recording, so no stale tick can bring it back
    expect(editor.recording).toBeNull();
    expect(editor.error).toBe('Nothing was recorded. Check the microphone, then try again.');
    editor.dispose();
    expect(w.stopped).toEqual([0]);
  });

  it('the entry cannot be finished or saved while a recording is starting', async () => {
    const { w, editor } = await world();
    editor.text = 'words';
    void editor.record('audio');
    await tick();
    editor.toDone();
    expect(editor.step).toBe('write');
    await editor.finishGuide();
    expect(editor.step).toBe('write');
    expect(await editor.save()).toBe(false);
    expect(editor.error).toBeNull();
    w.release('wav');
    await tick();
    expect(editor.recording).not.toBeNull();
    editor.toDone();
    expect(editor.step).toBe('write'); // nor while it records
    editor.dispose();
  });

  it('a recording that starts after the editor has moved on is let go, not left running unseen', async () => {
    for (const moveOn of [(e: EntryEditor) => (e.step = 'done'), (e: EntryEditor) => e.dropUnfinished()]) {
      const { w, editor } = await world();
      void editor.record('audio');
      await tick();
      moveOn(editor);
      w.release('wav');
      await tick();
      expect(w.stopped).toEqual([0]);
      expect(w.ticks.size).toBe(0);
      expect(editor.recording).toBeNull();
      editor.dispose();
    }
  });

  it('the Done buttons wait for a recording that is starting', () => {
    for (const file of ['./EntryEditor.svelte', './GuidedSession.svelte']) {
      const screen = readFileSync(new URL(file, import.meta.url), 'utf8');
      const buttons = screen.split('\n').filter((line) => line.includes('editor.recording !== null'));
      expect(buttons.length).toBeGreaterThan(0);
      for (const line of buttons) expect(line).toContain('editor.starting');
    }
  });

  it('leaving the editor while a recording is starting stops everything once it has started', async () => {
    const { w, editor } = await world();
    void editor.record('audio');
    await tick();
    editor.dispose();
    w.release('wav');
    await tick();
    expect(w.opened).toBe(1);
    expect(w.stopped).toEqual([0]);
    expect(editor.recording).toBeNull();
    expect(editor.starting).toBe(false);
  });

  it('a start that fails lets the buttons come back', async () => {
    const { w, editor } = await world();
    h.capture = { ...(h.capture as CaptureEnv), proveRecorder: async () => 'none' };
    void editor.record('audio');
    await tick();
    expect(editor.starting).toBe(false);
    expect(editor.error).toBe("Recording doesn't work here. You can add a file instead.");
    expect(w.stopped).toEqual([0]);
  });
});

/** An editor whose recorder and files the test drives: a recording gives `chunks`, and a file is read when the test lets it. */
async function keeping(o: { chunks?: number[]; writable?: () => boolean; putFails?: () => boolean } = {}) {
  let seq = 0;
  const env: CaptureEnv = {
    recorderSupported: true,
    isTypeSupported: () => true,
    getStream: async () => ({ stop: () => {} }),
    createRecorder: () => {
      const r: RecorderLike = {
        mimeType: 'audio/webm',
        ondataavailable: null,
        onstop: null,
        onerror: null,
        start: () => {},
        stop: () => queueMicrotask(() => {
          if ((o.chunks ?? [1, 2, 3]).length > 0) r.ondataavailable?.({ data: new Blob([Uint8Array.from(o.chunks ?? [1, 2, 3])]) });
          r.onstop?.();
        }),
      };
      return r;
    },
    now: () => 1000 * seq++,
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    requestWakeLock: null,
    onVisible: () => () => {},
  };
  h.capture = env;
  h.media = { rng: insecureSeededRng('keep-media'), images: { decode: vi.fn(), encodeJpeg: vi.fn() }, inspector: { audio: async () => ({ durationS: 1 }), video: vi.fn() } };
  const clock = fakeClock();
  const base = memoryStore();
  const store = { ...base, draftIds: base.draftIds.bind(base), drafts: base.drafts.bind(base), deleteDraft: base.deleteDraft.bind(base), putDraft: async (row: Parameters<typeof base.putDraft>[0]) => { if (o.putFails?.()) throw new Error('storage'); return base.putDraft(row); } };
  const drafts = createDrafts({ store, keyStore: memoryKeyStore(), rng: insecureSeededRng('keep'), clock, timers: clock, writable: o.writable ?? (() => true) });
  await drafts.open();
  const id = '0'.repeat(31) + '1';
  const editor = new EntryEditor({ drafts } as unknown as ProfileSession, { kind: 'new', id, owner: 'aa'.repeat(32) }, 'aa'.repeat(32));
  await editor.start();
  let letGo!: () => void;
  const gate = new Promise<void>((r) => (letGo = r));
  const slow = (): FileSource => ({ name: 'slow', mime: 'audio/webm', size: 3, read: async () => { await gate; return Uint8Array.of(4, 5, 6); } });
  const stored = async (): Promise<number> => (await drafts.read(id))?.body.media.length ?? 0;
  return { editor, drafts, id, slow, letGo, stored };
}

describe('leaving with a recording or a file under way (spec 07 §7)', () => {
  it('keep stops the recording, makes it ready and has it in the draft before the editor goes', async () => {
    const { editor, stored } = await keeping();
    editor.text = 'words';
    await editor.record('audio');
    expect(leaveBlocked(editor)).toBe(true);
    expect(await editor.keepUnfinished()).toBe(true);
    expect(leaveBlocked(editor)).toBe(false);
    expect(await stored()).toBe(1);
    editor.dispose();
  });

  it('keep waits for a file being made ready, beside a recording that ends first', async () => {
    const { editor, slow, letGo, stored } = await keeping();
    await editor.record('audio');
    const adding = editor.addFiles([slow()]);
    let done = false;
    const kept = editor.keepUnfinished().then((ok) => ((done = true), ok));
    await vi.waitFor(() => expect(editor.media).toHaveLength(1)); // the recording is in
    expect(leaveBlocked(editor)).toBe(true); // the file is not
    expect(done).toBe(false);
    letGo();
    expect(await kept).toBe(true);
    await adding;
    expect(await stored()).toBe(2);
    editor.dispose();
  });

  it('keep says no, with the reason, when nothing was recorded, and the words stay', async () => {
    const { editor } = await keeping({ chunks: [] });
    editor.text = 'words';
    await editor.record('audio');
    expect(await editor.keepUnfinished()).toBe(false);
    expect(editor.error).toBe('Nothing was recorded. Check the microphone, then try again.');
    expect(editor.text).toBe('words');
    editor.dispose();
  });

  it('keep says no when the draft cannot be written: storage fails, or this tab may not write', async () => {
    let fails = true;
    const a = await keeping({ putFails: () => fails });
    await a.editor.record('audio');
    expect(await a.editor.keepUnfinished()).toBe(false);
    expect(a.editor.draftFailed).toBe(true);
    expect(a.editor.media).toHaveLength(1);
    fails = false;
    expect(await a.editor.keepUnfinished()).toBe(true);
    a.editor.dispose();
    let writable = true;
    const b = await keeping({ writable: () => writable });
    await b.editor.record('audio');
    writable = false;
    expect(await b.editor.keepUnfinished()).toBe(false);
    expect(b.editor.error).toBe('Couldn’t update this draft. Keep this page open and try again.');
    b.editor.dispose();
  });

  it('keep says no when the draft went with an erasure while the editor was open', async () => {
    const { editor, drafts, id } = await keeping();
    await editor.record('audio');
    await drafts.remove(id);
    expect(await editor.keepUnfinished()).toBe(false);
    expect(editor.error).not.toBeNull();
    editor.dispose();
  });

  it('finishing later has the words in the stored draft at once, and says no when they cannot be stored', async () => {
    let fails = false;
    const { editor, drafts, id } = await keeping({ putFails: () => fails });
    editor.text = 'words';
    expect(await editor.keepDraft()).toBe(true);
    expect((await drafts.read(id))?.body.fields.text).toBe('words');
    editor.text = 'more words';
    fails = true;
    expect(await editor.keepDraft()).toBe(false);
    expect(editor.draftFailed).toBe(true);
    fails = false;
    editor.dispose();
  });

  it('discard drops the recording and the file under way at once, and keeps the words and what was there before', async () => {
    const { editor, slow, letGo, stored } = await keeping();
    editor.text = 'words';
    await editor.addFiles([{ name: 'before', mime: 'audio/webm', size: 3, read: async () => Uint8Array.of(7, 8, 9) }]);
    const had = new Set(editor.media.map((m) => m.ref.media_id));
    await editor.record('audio');
    const adding = editor.addFiles([slow()]);
    editor.dropUnfinished(had);
    expect(leaveBlocked(editor)).toBe(false);
    letGo();
    await adding;
    await tick();
    expect(editor.media.map((m) => m.ref.media_id)).toEqual([...had]);
    expect(editor.error).toBeNull();
    expect(leaveBlocked(editor)).toBe(false);
    editor.dispose();
    expect(await stored()).toBe(1);
  });

  it('discard also drops a recording that ended by itself while the person was being asked', async () => {
    const { editor } = await keeping();
    const had = new Set<string>();
    await editor.record('audio');
    await editor.stopRecording();
    await vi.waitFor(() => expect(editor.media).toHaveLength(1));
    editor.dropUnfinished(had);
    expect(editor.media).toHaveLength(0);
    editor.dispose();
  });

  it('shortly before the app locks, the recording is finished into the draft and the person is told why it ended', async () => {
    const { editor, stored } = await keeping();
    await editor.keepBeforeLock(); // nothing under way: nothing to say
    expect(editor.error).toBeNull();
    await editor.record('audio');
    await editor.keepBeforeLock();
    expect(editor.recording).toBeNull();
    expect(await stored()).toBe(1);
    expect(editor.error).toBe('The recording stopped because Fathom was about to lock. What was recorded so far has been kept.');
    editor.dispose();
  });

  it('a lock that comes first does not wait: the editor goes at once and the recording with it', async () => {
    const { editor, stored } = await keeping();
    editor.text = 'words';
    await editor.record('audio');
    const kept = editor.keepBeforeLock();
    editor.dispose();
    expect(leaveBlocked(editor)).toBe(false);
    await kept;
    await tick();
    expect(await stored()).toBe(0);
  });
});

describe('handing the device over while something is under way (spec 07 §7)', () => {
  it('nothing under way: nothing to finish', async () => {
    const { editor } = await keeping();
    editor.text = 'words';
    expect(editor.underWay).toBeNull();
    editor.dispose();
  });

  it('the recording is finished into the draft before the hand-over goes on', async () => {
    const { editor, stored } = await keeping();
    await editor.record('audio');
    const work = editor.underWay!;
    expect(work.what).toBe('recording');
    expect(await work.keep()).toBeNull();
    expect(await stored()).toBe(1);
    expect(editor.underWay).toBeNull();
    editor.dispose();
    expect(await stored()).toBe(1);
  });

  it('says why when nothing was recorded, and then there is nothing left to wait for', async () => {
    const { editor } = await keeping({ chunks: [] });
    await editor.record('audio');
    expect(await editor.underWay!.keep()).toBe('Nothing was recorded. Check the microphone, then try again.');
    expect(editor.underWay).toBeNull();
    editor.dispose();
  });

  it('a recording that ended with nothing while the person was being asked is still told about', async () => {
    const { editor } = await keeping({ chunks: [] });
    await editor.record('audio');
    const work = editor.underWay!;
    await editor.stopRecording();
    await vi.waitFor(() => expect(editor.recording).toBeNull());
    expect(await work.keep()).toBe('Nothing was recorded. Check the microphone, then try again.');
    editor.dispose();
  });

  it('a recording that is ready but could not be stored still counts, and a second try can store it', async () => {
    let fails = true;
    const { editor, stored } = await keeping({ putFails: () => fails });
    await editor.record('audio');
    expect(await editor.underWay!.keep()).toBe('Couldn’t update this draft. Keep this page open and try again.');
    expect(editor.underWay).not.toBeNull();
    fails = false;
    expect(await editor.underWay!.keep()).toBeNull();
    expect(await stored()).toBe(1);
    editor.dispose();
  });

  it('going on without it drops only what is not ready', async () => {
    const { editor, slow, letGo, stored } = await keeping();
    await editor.addFiles([{ name: 'before', mime: 'audio/webm', size: 3, read: async () => Uint8Array.of(7, 8, 9) }]);
    const adding = editor.addFiles([slow()]);
    const work = editor.underWay!;
    expect(work.what).toBe('work');
    work.drop();
    expect(editor.underWay).toBeNull();
    letGo();
    await adding;
    editor.dispose();
    expect(await stored()).toBe(1);
  });
});

describe('a question from the AI that arrives while something else is under way (spec 12 §4)', () => {
  const reply = { say: 'Who came with you?', done: false, projects: [], todos: [], concern: null };
  const asked = (editor: EntryEditor, input: string) => {
    editor.guide = { context: { band: 'adult', date: '2026-10-18', hasEntriesToday: false, events: [], todos: [], projects: [] }, answers: [], question: 'What did you do?', input, selected: [], suggested: [] };
  };
  const written = (editor: EntryEditor) => editor.turns.map((turn) => [turn.from, turn.text]);

  it('waits for a recording that is starting and then runs, and leaves the typed answer where it is meanwhile', async () => {
    const { w, editor } = await world();
    asked(editor, 'We went to the river.');
    void editor.record('audio');
    await tick();
    expect(editor.starting).toBe(true);
    const applied = editor.applyJournal(reply);
    await tick();
    expect(editor.guide).toMatchObject({ input: 'We went to the river.', question: 'What did you do?' });
    expect(editor.guide!.aiQuestion).toBeUndefined();
    w.release('wav');
    await tick();
    expect(editor.recording).not.toBeNull();
    expect(editor.guide!.input).toBe('We went to the river.');
    expect(editor.draftBody()!.fields).toMatchObject({ guide: { input: 'We went to the river.' } });
    await editor.stopRecording();
    await applied;
    expect(written(editor)).toEqual([['fathom', 'What did you do?'], ['person', 'We went to the river.']]);
    expect(editor.guide).toMatchObject({ aiQuestion: 'Who came with you?', input: '' });
    editor.dispose();
  });

  it('waits for a file being made ready, and keeps the recording made meanwhile', async () => {
    const { editor, slow, letGo } = await keeping();
    asked(editor, 'We went to the river.');
    await editor.record('audio');
    const applied = editor.applyJournal(reply);
    await editor.stopRecording();
    const adding = editor.addFiles([slow()]);
    await tick();
    expect(editor.guide!.input).toBe('We went to the river.');
    letGo();
    await Promise.all([adding, applied]);
    expect(editor.media).toHaveLength(2);
    expect(written(editor)).toEqual([['fathom', 'What did you do?'], ['person', 'We went to the river.']]);
    expect(editor.guide!.aiQuestion).toBe('Who came with you?');
    editor.dispose();
  });

  it('puts the AI’s closing words after the typed answer, and finishes only once the recording is over', async () => {
    const { editor } = await keeping();
    asked(editor, 'We went to the river.');
    await editor.record('audio');
    const applied = editor.applyJournal({ ...reply, say: 'Sounds lovely.', done: true });
    await tick();
    expect(editor.turns).toEqual([]);
    await editor.stopRecording();
    await applied;
    expect(written(editor)).toEqual([['fathom', 'What did you do?'], ['person', 'We went to the river.'], ['ai', 'Sounds lovely.']]);
    expect(editor.step).toBe('done');
    editor.dispose();
  });

  it('is dropped if it is no longer wanted by then, or the editor has gone, and what was typed stays', async () => {
    const { editor } = await keeping();
    asked(editor, 'We went to the river.');
    await editor.record('audio');
    let wanted = true;
    const applied = editor.applyJournal(reply, () => wanted);
    editor.setGuideInput('We went to the river and swam.');
    wanted = false;
    await editor.stopRecording();
    await applied;
    expect(editor.guide).toMatchObject({ input: 'We went to the river and swam.' });
    expect(editor.guide!.aiQuestion).toBeUndefined();
    await editor.record('audio');
    const late = editor.applyJournal(reply);
    editor.dispose();
    await late;
    expect(editor.guide!.aiQuestion).toBeUndefined();
    expect(editor.turns).toEqual([]);
  });
});
