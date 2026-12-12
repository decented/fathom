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
import { EntryEditor } from './editor.svelte';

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
