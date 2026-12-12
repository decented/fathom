import { describe, expect, it } from 'vitest';
import type { RecorderLike, StreamLike } from './capture';
import { decideRecorder, PROOF_MIN_BYTES, PROOF_MS, type ProofDeps, proveRecorder } from './recorder-proof';

describe('which recorder a run uses', () => {
  const webAudio = true;
  const good = { bytes: 5000, decodable: true };
  it('keeps MediaRecorder only when it was seen to produce output that decodes', () => {
    expect(decideRecorder({ kind: 'audio', recorderSupported: true, proof: good, webAudio })).toBe('media-recorder');
    expect(decideRecorder({ kind: 'audio', recorderSupported: true, proof: good, webAudio: false })).toBe('media-recorder');
    expect(decideRecorder({ kind: 'video', recorderSupported: true, proof: good, webAudio: false })).toBe('media-recorder');
  });
  it('takes the WAV recorder when the output is empty (the Linux webview), undecodable, or the recorder is missing', () => {
    expect(decideRecorder({ kind: 'audio', recorderSupported: true, proof: { bytes: 0, decodable: false }, webAudio })).toBe('wav');
    expect(decideRecorder({ kind: 'audio', recorderSupported: true, proof: { bytes: 0, decodable: true }, webAudio })).toBe('wav');
    expect(decideRecorder({ kind: 'audio', recorderSupported: true, proof: { bytes: 5000, decodable: false }, webAudio })).toBe('wav');
    expect(decideRecorder({ kind: 'audio', recorderSupported: false, proof: null, webAudio })).toBe('wav');
    expect(decideRecorder({ kind: 'audio', recorderSupported: true, proof: null, webAudio })).toBe('wav'); // never run: not trusted
  });
  it('does not take a lone header for a recording: one 0.5 s run on an oscillator stream wrote only its 829-byte header, and a header can decode', () => {
    expect(decideRecorder({ kind: 'audio', recorderSupported: true, proof: { bytes: 829, decodable: true }, webAudio })).toBe('wav');
    expect(decideRecorder({ kind: 'audio', recorderSupported: true, proof: { bytes: PROOF_MIN_BYTES - 1, decodable: true }, webAudio })).toBe('wav');
    expect(decideRecorder({ kind: 'audio', recorderSupported: true, proof: { bytes: PROOF_MIN_BYTES, decodable: true }, webAudio })).toBe('media-recorder');
    expect(PROOF_MIN_BYTES).toBeGreaterThan(829 * 2);
  });
  it('has no recorder when neither works', () => {
    expect(decideRecorder({ kind: 'audio', recorderSupported: true, proof: { bytes: 0, decodable: false }, webAudio: false })).toBe('none');
    expect(decideRecorder({ kind: 'audio', recorderSupported: false, proof: null, webAudio: false })).toBe('none');
  });
  it('gives a video no fallback: the recorder that works, or none, whatever Web Audio can do', () => {
    expect(decideRecorder({ kind: 'video', recorderSupported: true, proof: { bytes: 0, decodable: false }, webAudio })).toBe('none');
    expect(decideRecorder({ kind: 'video', recorderSupported: true, proof: { bytes: 829, decodable: true }, webAudio })).toBe('none');
    expect(decideRecorder({ kind: 'video', recorderSupported: true, proof: null, webAudio })).toBe('none');
    expect(decideRecorder({ kind: 'video', recorderSupported: false, proof: null, webAudio })).toBe('none');
  });
  it('depends on what was seen, never on a name: the same observation gives the same answer', () => {
    const seen = { kind: 'audio' as const, recorderSupported: true, proof: { bytes: 0, decodable: false }, webAudio };
    expect(decideRecorder(seen)).toBe(decideRecorder({ ...seen }));
  });
});

/** A world for the test: a manual clock, a recorder that behaves as told. */
function world(behaviour: { chunks?: number[]; neverStops?: boolean; throwOnCreate?: boolean; throwOnStart?: boolean; decodes?: boolean; supported?: string[] } = {}) {
  const w = { created: [] as Array<string | undefined>, stoppedStream: 0, timers: [] as Array<{ at: number; fn: () => void }>, now: 0, stops: 0, started: [] as number[], decoded: [] as Array<[number, string]>, kinds: [] as string[], recorders: [] as RecorderLike[] };
  const stream: StreamLike = { stop: () => void w.stoppedStream++ };
  const deps: ProofDeps = {
    isTypeSupported: (m) => (behaviour.supported ?? []).includes(m),
    createRecorder(_s, mime): RecorderLike {
      w.created.push(mime);
      if (behaviour.throwOnCreate) throw new Error('no recorder');
      const r: RecorderLike & { onstop: (() => void) | null } = {
        mimeType: mime ?? 'audio/mp4',
        ondataavailable: null,
        onstop: null,
        onerror: null,
        start: (slice) => {
          if (behaviour.throwOnStart) throw new Error('cannot start');
          w.started.push(slice);
        },
        stop: () => {
          w.stops++;
          queueMicrotask(() => {
            for (const n of behaviour.chunks ?? []) r.ondataavailable?.({ data: new Blob([new Uint8Array(n)], { type: 'audio/mp4' }) });
            if (!behaviour.neverStops) r.onstop?.();
          });
        },
      };
      w.recorders.push(r);
      return r;
    },
    decodes: async (bytes, mime, kind) => {
      w.decoded.push([bytes.length, mime]);
      w.kinds.push(kind);
      return behaviour.decodes ?? true;
    },
    setTimeout: (fn, ms) => {
      const t = { at: w.now + ms, fn };
      w.timers.push(t);
      return t;
    },
    clearTimeout: (h) => void (w.timers = w.timers.filter((t) => t !== h)),
  };
  /** Moves the clock on and fires what is due; microtasks run between timers. */
  const run = async (ms: number): Promise<void> => {
    const end = w.now + ms;
    for (;;) {
      await new Promise<void>((r) => setTimeout(r, 0));
      const due = w.timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      w.timers = w.timers.filter((t) => t !== due);
      w.now = due.at;
      due.fn();
    }
    w.now = end;
    await new Promise<void>((r) => setTimeout(r, 0));
  };
  return { deps, w, stream, run };
}

describe('the recorder self-test', () => {
  it('sees output from a working recorder, using the mime type a real recording would take', async () => {
    const x = world({ chunks: [829, 12_000], supported: ['audio/mp4'] });
    const result = proveRecorder(x.deps, 'audio', x.stream);
    await x.run(PROOF_MS + 10);
    expect(await result).toEqual({ bytes: 12_829, decodable: true });
    expect(x.w.created).toEqual(['audio/mp4']);
    expect(x.w.started).toEqual([100]);
    expect(x.w.decoded).toEqual([[12_829, 'audio/mp4']]);
  });
  it('sees nothing from the Linux webview recorder, which says yes to a type and then writes empty files', async () => {
    const x = world({ chunks: [0, 0], supported: ['audio/mp4;codecs=mp4a.40.2', 'audio/mp4'] });
    const result = proveRecorder(x.deps, 'audio', x.stream);
    await x.run(PROOF_MS + 10);
    expect(await result).toEqual({ bytes: 0, decodable: false });
    expect(x.w.decoded).toEqual([]); // nothing to decode
  });
  it('reports output that does not decode', async () => {
    const x = world({ chunks: [500], decodes: false, supported: ['audio/mp4'] });
    const result = proveRecorder(x.deps, 'audio', x.stream);
    await x.run(PROOF_MS + 10);
    expect(await result).toEqual({ bytes: 500, decodable: false });
  });
  it('counts a recorder that cannot be made, cannot start, or never stops as having produced nothing it can show', async () => {
    for (const behaviour of [{ throwOnCreate: true }, { throwOnStart: true, chunks: [] }]) {
      const x = world(behaviour);
      const result = proveRecorder(x.deps, 'audio', x.stream);
      await x.run(PROOF_MS + 10);
      expect(await result).toEqual({ bytes: 0, decodable: false });
    }
    const stuck = world({ neverStops: true, chunks: [] });
    const result = proveRecorder(stuck.deps, 'audio', stuck.stream);
    await stuck.run(PROOF_MS + 4000);
    expect(await result).toEqual({ bytes: 0, decodable: false });
  });
  it("leaves the person's stream running: it belongs to the recording that follows", async () => {
    const x = world({ chunks: [100], supported: ['audio/mp4'] });
    const result = proveRecorder(x.deps, 'audio', x.stream);
    await x.run(PROOF_MS + 10);
    await result;
    expect(x.w.stoppedStream).toBe(0);
  });
  it('proves a video on the video types, and judges it with a video element', async () => {
    const x = world({ chunks: [20_000], supported: ['video/mp4'] });
    const result = proveRecorder(x.deps, 'video', x.stream);
    await x.run(PROOF_MS + 10);
    expect(await result).toEqual({ bytes: 20_000, decodable: true });
    expect(x.w.created).toEqual(['video/mp4']);
    expect(x.w.kinds).toEqual(['video']);
  });
  it('lets go of the recorder it tried, so one that never stops cannot keep filling memory', async () => {
    const x = world({ chunks: [1000], supported: ['audio/mp4'], neverStops: true });
    const result = proveRecorder(x.deps, 'audio', x.stream);
    await x.run(PROOF_MS + 4000);
    await result;
    const r = x.w.recorders[0]!;
    expect([r.ondataavailable, r.onstop, r.onerror]).toEqual([null, null, null]);
  });
  it('takes only a fraction of a second', () => {
    expect(PROOF_MS).toBeLessThanOrEqual(500);
  });
});
