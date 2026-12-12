import { describe, expect, it } from 'vitest';
import type { CaptureEnv, RecorderLike, StreamLike } from './capture';
import { desktopRecorders } from './capture-desktop';
import { PROOF_MS, type ProofDeps } from './recorder-proof';

const stream: StreamLike = { stop: () => {} };
type Win = Parameters<typeof desktopRecorders>[0];
const win = (webAudio: boolean): Win => (webAudio ? { AudioContext: function () {}, AudioWorkletNode: function () {} } : {}) as unknown as Win;

/** Proof dependencies whose recorder writes `bytes` and whose timers fire at once (the test is about the choice, not the clock). */
function deps(bytes: number, decodes = true) {
  const w = { recordings: 0, kinds: [] as string[] };
  const d: ProofDeps = {
    isTypeSupported: () => true,
    createRecorder(): RecorderLike {
      w.recordings++;
      const r: RecorderLike = {
        mimeType: 'audio/mp4',
        ondataavailable: null,
        onstop: null,
        onerror: null,
        start: () => {},
        stop: () => queueMicrotask(() => {
          if (bytes > 0) r.ondataavailable?.({ data: new Blob([new Uint8Array(bytes)]) });
          r.onstop?.();
        }),
      };
      return r;
    },
    decodes: async (_b, _m, kind) => {
      w.kinds.push(kind);
      return decodes;
    },
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms >= PROOF_MS ? 0 : ms),
    clearTimeout: (h) => globalThis.clearTimeout(h as ReturnType<typeof setTimeout>),
  };
  return { d, w };
}
const env = (recorderSupported: boolean): CaptureEnv => ({ recorderSupported }) as unknown as CaptureEnv;

describe('the desktop recorder choice', () => {
  it('keeps a MediaRecorder that was seen to work, and proves it once per run however often a recording starts', async () => {
    const { d, w } = deps(9000);
    const r = await desktopRecorders(win(true), env(true), d);
    expect(await r.choose('audio', stream)).toBe('media-recorder');
    expect(await r.choose('audio', stream)).toBe('media-recorder');
    expect(w.recordings).toBe(1);
  });
  it('takes the WAV recorder, and loads it, when the recorder writes empty files; the answer lasts the run', async () => {
    const { d, w } = deps(0);
    const r = await desktopRecorders(win(true), env(true), d);
    expect(await r.choose('audio', stream)).toBe('wav');
    expect(await r.choose('audio', stream)).toBe('wav');
    expect(w.recordings).toBe(1);
    expect(() => r.createWav({ stop() {} } as StreamLike)).toThrow(); // no AudioContext in Node: it is the recorder that was loaded and tried to use one
  });
  it('asks the same of two recordings that begin together with one test', async () => {
    const { d, w } = deps(0);
    const r = await desktopRecorders(win(true), env(true), d);
    expect(await Promise.all([r.choose('audio', stream), r.choose('audio', stream)])).toEqual(['wav', 'wav']);
    expect(w.recordings).toBe(1);
  });
  it('goes to WAV when there is no MediaRecorder, and to none when there is no Web Audio either', async () => {
    expect(await (await desktopRecorders(win(true), env(false), deps(0).d)).choose('audio', stream)).toBe('wav');
    expect(await (await desktopRecorders(win(false), env(false), deps(0).d)).choose('audio', stream)).toBe('none');
    expect(await (await desktopRecorders(win(false), env(true), deps(0).d)).choose('audio', stream)).toBe('none');
  });
  it('proves a video the same way, on its own, and keeps the answer per kind: a voice note proved fine says nothing about a video', async () => {
    const good = deps(9000);
    const r = await desktopRecorders(win(true), env(true), good.d);
    expect(await r.choose('audio', stream)).toBe('media-recorder');
    expect(await r.choose('video', stream)).toBe('media-recorder');
    expect(await r.choose('video', stream)).toBe('media-recorder');
    expect(good.w.recordings).toBe(2);
    expect(good.w.kinds).toEqual(['audio', 'video']);
    // The Linux case: a voice note falls back to WAV; a video, which has no fallback, is 'none' (said before anything is recorded).
    const empty = deps(0);
    const e = await desktopRecorders(win(true), env(true), empty.d);
    expect(await e.choose('video', stream)).toBe('none');
    expect(await e.choose('video', stream)).toBe('none');
    expect(empty.w.recordings).toBe(1);
    expect(await e.choose('audio', stream)).toBe('wav');
    expect(empty.w.recordings).toBe(2);
  });
  it('refuses a video where there is no MediaRecorder', async () => {
    const { d, w } = deps(0);
    expect(await (await desktopRecorders(win(true), env(false), d)).choose('video', stream)).toBe('none');
    expect(w.recordings).toBe(0);
  });
  it('does not take a lone header for a working recorder', async () => {
    const { d } = deps(829);
    expect(await (await desktopRecorders(win(true), env(true), d)).choose('audio', stream)).toBe('wav');
    expect(await (await desktopRecorders(win(true), env(true), deps(829).d)).choose('video', stream)).toBe('none');
  });
  it('refuses to hand over the WAV recorder before it has chosen it', async () => {
    const r = await desktopRecorders(win(true), env(true), deps(9000).d);
    expect(() => r.createWav(stream)).toThrow();
  });
});
