import { describe, expect, it } from 'vitest';
import {
  AUDIO_MIME_RANK,
  type CaptureEnv,
  pickMimeType,
  type RecorderLike,
  startRecording,
  type StreamLike,
  VIDEO_MIME_RANK,
  type WakeLockSentinelLike,
} from './capture';
import { MediaError, MEDIA_LIMITS } from './media';

/** Deterministic world: a manual clock and timer queue, a fake recorder, and a counted wake lock. */
function world(opts: { supported?: string[]; recorderMime?: string; wakeLock?: boolean | 'deny'; streamError?: string; noRecorder?: boolean } = {}) {
  let clock = 1000;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void; every?: number }>();
  const visibleCbs = new Set<() => void>();
  const w = { streamStops: 0, wakeRequests: 0, wakeReleases: 0, asked: [] as Array<string | undefined>, recorder: null as FakeRecorder | null, created: [] as Array<string | undefined> };

  class FakeRecorder implements RecorderLike {
    mimeType: string;
    ondataavailable: ((e: { data: Blob }) => void) | null = null;
    onstop: (() => void) | null = null;
    onerror: (() => void) | null = null;
    started = 0;
    stopped = 0;
    /** Bytes of the last chunk `stop()` flushes before `stop` fires, as a real MediaRecorder does (0 = none). */
    final = 3;
    constructor(mime: string) {
      this.mimeType = mime;
    }
    start(slice: number) {
      this.started = slice;
    }
    stop() {
      this.stopped++;
      // Real recorders flush a last chunk (`dataavailable`), then fire `stop`, both asynchronously.
      queueMicrotask(() => {
        if (this.final > 0) this.emit(this.final);
        this.onstop?.();
      });
    }
    emit(bytes: number, type = '') {
      this.ondataavailable?.({ data: new Blob([new Uint8Array(bytes).fill(7)], { type }) });
    }
  }
  const env: CaptureEnv = {
    recorderSupported: !opts.noRecorder,
    isTypeSupported: (m) => (opts.supported ?? []).includes(m),
    async getStream(kind) {
      w.asked.push(kind);
      if (opts.streamError) throw Object.assign(new Error('x'), { name: opts.streamError });
      const s: StreamLike = { stop: () => void w.streamStops++ };
      return s;
    },
    createRecorder(_s, mime) {
      w.created.push(mime);
      w.recorder = new FakeRecorder(opts.recorderMime ?? mime ?? '');
      return w.recorder;
    },
    now: () => clock,
    setTimeout: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { at: clock + ms, fn });
      return id;
    },
    clearTimeout: (h) => void timers.delete(h as number),
    setInterval: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { at: clock + ms, fn, every: ms });
      return id;
    },
    clearInterval: (h) => void timers.delete(h as number),
    requestWakeLock: opts.wakeLock === false || opts.wakeLock === undefined
      ? null
      : async () => {
          w.wakeRequests++;
          if (opts.wakeLock === 'deny') throw new Error('NotAllowedError');
          const s: WakeLockSentinelLike = { release: async () => void w.wakeReleases++ };
          return s;
        },
    onVisible(cb) {
      visibleCbs.add(cb);
      return () => void visibleCbs.delete(cb);
    },
  };
  /** Advance the clock by `ms`, firing due timers in order. */
  const advance = (ms: number) => {
    const end = clock + ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      const [id, t] = due;
      clock = t.at;
      if (t.every) t.at += t.every;
      else timers.delete(id);
      t.fn();
    }
    clock = end;
  };
  return { env, w, advance, show: () => visibleCbs.forEach((f) => f()), timers };
}

const OPUS = 'audio/webm;codecs=opus';
const noThrow = async (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e as MediaError);

describe('mime probing (07 §5)', () => {
  it('ranks webm/opus then mp4 for audio, and takes the first the browser supports', () => {
    expect(AUDIO_MIME_RANK[0]).toBe('audio/webm;codecs=opus');
    expect(AUDIO_MIME_RANK).toContain('audio/mp4');
    expect(pickMimeType('audio', () => true)).toBe('audio/webm;codecs=opus');
    expect(pickMimeType('audio', (m) => m === 'audio/mp4')).toBe('audio/mp4');
    expect(pickMimeType('audio', (m) => m.startsWith('audio/mp4'))).toBe('audio/mp4;codecs=mp4a.40.2');
    expect(pickMimeType('audio', () => false)).toBeUndefined();
  });
  it('has a video list of webm first, then mp4', () => {
    expect(pickMimeType('video', () => true)).toBe(VIDEO_MIME_RANK[0]);
    expect(pickMimeType('video', (m) => m === 'video/mp4')).toBe('video/mp4');
  });
  it('treats a probe that throws as unsupported', () => {
    expect(
      pickMimeType('audio', (m) => {
        if (m === OPUS) throw new Error('boom');
        return true;
      }),
    ).toBe(AUDIO_MIME_RANK[1]);
  });
});

describe('recording (07 §5)', () => {
  it('records until "I\'m done", stores the recorder\'s actual mimeType and the measured duration', async () => {
    const x = world({ supported: [OPUS, 'audio/webm'], recorderMime: 'audio/webm;codecs=opus', wakeLock: true });
    const s = await startRecording(x.env, 'audio');
    expect(x.w.created).toEqual([OPUS]);
    expect(x.w.recorder!.started).toBe(1000);
    expect(s.mime).toBe(OPUS);
    x.w.recorder!.emit(100);
    x.advance(2500);
    x.w.recorder!.emit(150);
    x.advance(2550);
    const r = await s.done();
    expect(r).toMatchObject({ kind: 'audio', mime: OPUS, durationS: 5.1, stoppedBy: 'user' });
    expect(r.bytes.length).toBe(253); // two chunks and the final flush
    expect(await s.finished).toBe(r);
  });
  it('stores what the recorder reports even if it differs from what was asked', async () => {
    const x = world({ supported: ['video/webm'], recorderMime: 'video/webm;codecs=vp8,opus' });
    const s = await startRecording(x.env, 'video');
    expect(x.w.created).toEqual(['video/webm']);
    x.w.recorder!.emit(10);
    expect((await s.done()).mime).toBe('video/webm;codecs=vp8,opus');
  });
  it('falls back to the chunk type, then the probed type, when the recorder reports none', async () => {
    const a = world({ supported: [], recorderMime: '' });
    const sa = await startRecording(a.env, 'audio');
    expect(a.w.created).toEqual([undefined]); // nothing probed: the browser's own default
    a.w.recorder!.emit(10, 'audio/mp4');
    expect((await sa.done()).mime).toBe('audio/mp4');
    const b = world({ supported: ['audio/mp4'], recorderMime: '' });
    const sb = await startRecording(b.env, 'audio');
    b.w.recorder!.emit(10);
    expect((await sb.done()).mime).toBe('audio/mp4');
    const c = world({ supported: [], recorderMime: '' });
    const sc = await startRecording(c.env, 'audio');
    c.w.recorder!.emit(10);
    expect(((await noThrow(sc.done())) as MediaError).code).toBe('CaptureFailed');
  });
  it('stops at 15 minutes for audio and 3 minutes for video', async () => {
    const a = world({ supported: [OPUS] });
    const sa = await startRecording(a.env, 'audio');
    a.w.recorder!.emit(10);
    a.advance(MEDIA_LIMITS.audioSeconds * 1000 - 1);
    expect(a.w.recorder!.stopped).toBe(0);
    a.advance(1);
    const ra = await sa.finished;
    expect(a.w.recorder!.stopped).toBe(1);
    expect(ra).toMatchObject({ stoppedBy: 'duration', durationS: 900 });

    const v = world({ supported: ['video/webm'] });
    const sv = await startRecording(v.env, 'video');
    v.w.recorder!.emit(10);
    v.advance(180_000);
    expect(await sv.finished).toMatchObject({ stoppedBy: 'duration', durationS: 180, kind: 'video' });
  });
  it('stops at the size limit and drops the chunk that would pass it', async () => {
    const x = world({ supported: ['audio/webm'] });
    const s = await startRecording(x.env, 'audio');
    const big = MEDIA_LIMITS.audioBytes;
    // Blobs of 50 MiB are cheap here: the fake fills them lazily enough for a single chunk.
    x.w.recorder!.emit(big - 10);
    x.w.recorder!.emit(11); // would make big + 1
    x.w.recorder!.emit(5); // after the stop request: dropped
    const r = await s.finished;
    expect(r.stoppedBy).toBe('size');
    expect(r.bytes.length).toBe(big - 10);
  });
  it('an empty recording is NothingRecorded, not the picked-file Empty', async () => {
    const x = world({ supported: ['audio/webm'] });
    const s = await startRecording(x.env, 'audio');
    x.w.recorder!.final = 0;
    expect(((await noThrow(s.done())) as MediaError).code).toBe('NothingRecorded');
  });
  it('"I\'m done" keeps the last chunk the recorder flushes on stop, even for a clip under a second', async () => {
    const x = world({ supported: ['audio/webm'] });
    const s = await startRecording(x.env, 'audio');
    x.w.recorder!.final = 40; // nothing arrived before stop: the whole clip is the flush
    x.advance(400);
    const r = await s.done();
    expect(r.bytes.length).toBe(40);
    expect(r).toMatchObject({ stoppedBy: 'user', durationS: 0.4 });
    const y = world({ supported: ['audio/webm'] });
    const sy = await startRecording(y.env, 'audio');
    y.w.recorder!.emit(100);
    y.w.recorder!.final = 25;
    expect((await sy.done()).bytes.length).toBe(125);
  });
  it('a duration stop keeps its tail', async () => {
    const x = world({ supported: ['video/webm'] });
    const s = await startRecording(x.env, 'video');
    x.w.recorder!.emit(100);
    x.w.recorder!.final = 30;
    x.advance(MEDIA_LIMITS.videoSeconds * 1000);
    const r = await s.finished;
    expect(r.stoppedBy).toBe('duration');
    expect(r.bytes.length).toBe(130);
  });
  it('a size stop never exceeds the limit, and a tail that would pass it after "I\'m done" is dropped', async () => {
    const x = world({ supported: ['audio/webm'] });
    const s = await startRecording(x.env, 'audio');
    x.w.recorder!.emit(MEDIA_LIMITS.audioBytes - 2);
    x.w.recorder!.final = 9; // a size stop drops the flush too
    x.w.recorder!.emit(3); // passes the limit: size stop
    expect((await s.finished).bytes.length).toBe(MEDIA_LIMITS.audioBytes - 2);

    const y = world({ supported: ['audio/webm'] });
    const sy = await startRecording(y.env, 'audio');
    y.w.recorder!.emit(MEDIA_LIMITS.audioBytes - 2);
    y.w.recorder!.final = 9; // "I'm done" with a tail that would pass the limit
    const ry = await sy.done();
    expect(ry.stoppedBy).toBe('user');
    expect(ry.bytes.length).toBe(MEDIA_LIMITS.audioBytes - 2);

    const z = world({ supported: ['audio/webm'] });
    const sz = await startRecording(z.env, 'audio');
    z.w.recorder!.emit(MEDIA_LIMITS.audioBytes - 2);
    z.w.recorder!.final = 2; // exactly the limit: kept
    expect((await sz.done()).bytes.length).toBe(MEDIA_LIMITS.audioBytes);
  });
  it('done() twice stops once and returns the same recording', async () => {
    const x = world({ supported: ['audio/webm'] });
    const s = await startRecording(x.env, 'audio');
    x.w.recorder!.emit(5);
    const [a, b] = await Promise.all([s.done(), s.done()]);
    expect(a).toBe(b);
    expect(x.w.recorder!.stopped).toBe(1);
  });
  it('ticks once a second with the elapsed seconds', async () => {
    const x = world({ supported: ['audio/webm'] });
    const ticks: number[] = [];
    const s = await startRecording(x.env, 'audio', { onTick: (n) => ticks.push(n) });
    x.advance(3000);
    expect(ticks).toEqual([1, 2, 3]);
    expect(s.elapsedS()).toBe(3);
    x.w.recorder!.emit(1);
    await s.done();
    x.advance(5000);
    expect(ticks).toEqual([1, 2, 3]);
  });
});

describe('screen wake lock (07 §5)', () => {
  it('is held while recording and released at the end, with the camera and timers', async () => {
    const x = world({ supported: ['audio/webm'], wakeLock: true });
    const s = await startRecording(x.env, 'audio');
    expect(s.wakeLock).toBe('held');
    expect(x.w.wakeRequests).toBe(1);
    expect(x.w.wakeReleases).toBe(0);
    x.w.recorder!.emit(1);
    await s.done();
    expect(x.w.wakeReleases).toBe(1);
    expect(x.w.streamStops).toBe(1);
    expect(x.timers.size).toBe(0);
  });
  it('is taken again when the page becomes visible', async () => {
    const x = world({ supported: ['audio/webm'], wakeLock: true });
    const s = await startRecording(x.env, 'audio');
    x.show();
    await Promise.resolve();
    await Promise.resolve();
    expect(x.w.wakeRequests).toBe(2);
    expect(x.w.wakeReleases).toBe(1); // the stale one
    x.w.recorder!.emit(1);
    await s.done();
    expect(x.w.wakeReleases).toBe(2);
    x.show();
    expect(x.w.wakeRequests).toBe(2); // not after the end
  });
  it('retries on visible when the first request was refused', async () => {
    const x = world({ supported: ['audio/webm'], wakeLock: 'deny' });
    const s = await startRecording(x.env, 'audio');
    expect(s.wakeLock).toBe('unavailable');
    x.show();
    await Promise.resolve();
    await Promise.resolve();
    expect(x.w.wakeRequests).toBe(2);
  });
  it('is best effort: refused or missing, the recording still works and says so', async () => {
    for (const wakeLock of ['deny', false] as const) {
      const x = world({ supported: ['audio/webm'], wakeLock });
      const s = await startRecording(x.env, 'audio');
      expect(s.wakeLock).toBe('unavailable');
      x.w.recorder!.emit(3);
      expect((await s.done()).bytes.length).toBe(6); // chunk plus the final flush
    }
  });
});

describe('the desktop target proves its recorder first', () => {
  /** A world whose env also has `proveRecorder`, answering as told and noting what it saw. */
  function proving(answer: 'media-recorder' | 'wav' | 'none', opts: Parameters<typeof world>[0] = {}) {
    const x = world(opts);
    const seen: Array<{ kind: string; streamStops: number; askedBefore: Array<string | undefined> }> = [];
    const choices: Array<string | undefined> = [];
    x.env.proveRecorder = async (kind) => {
      seen.push({ kind, streamStops: x.w.streamStops, askedBefore: [...x.w.asked] });
      return answer;
    };
    const make = x.env.createRecorder;
    x.env.createRecorder = (s, mime, choice) => {
      choices.push(choice);
      return make(s, mime, choice);
    };
    return { ...x, seen, choices };
  }

  it('asks for the microphone first, so the test rides on the stream the recording needs and causes no prompt of its own', async () => {
    const x = proving('media-recorder', { supported: [OPUS] });
    const s = await startRecording(x.env, 'audio');
    expect(x.seen).toEqual([{ kind: 'audio', streamStops: 0, askedBefore: ['audio'] }]);
    expect(x.w.created).toEqual([OPUS]);
    expect(x.choices).toEqual(['media-recorder']);
    s.cancel();
  });
  it('uses the WAV recorder, with the audio/wav type, when that is the answer; MediaRecorder need not exist', async () => {
    const x = proving('wav', { noRecorder: true });
    const s = await startRecording(x.env, 'audio');
    expect(x.w.created).toEqual(['audio/wav']);
    expect(x.choices).toEqual(['wav']);
    expect(s.mime).toBe('audio/wav');
    s.cancel();
  });
  it('with no recorder to be had, says so and lets the microphone go', async () => {
    const x = proving('none');
    expect(((await noThrow(startRecording(x.env, 'audio'))) as MediaError).code).toBe('RecorderUnavailable');
    expect(x.w.streamStops).toBe(1);
    expect(x.w.created).toEqual([]);
  });
  it('a test that throws is no recorder either, and the microphone is let go', async () => {
    const x = proving('wav');
    x.env.proveRecorder = async () => {
      throw new Error('x');
    };
    expect(((await noThrow(startRecording(x.env, 'audio'))) as MediaError).code).toBe('RecorderUnavailable');
    expect(x.w.streamStops).toBe(1);
  });
  it('a refused microphone is still PermissionDenied, and nothing is proved', async () => {
    const x = proving('wav', { streamError: 'NotAllowedError' });
    expect(((await noThrow(startRecording(x.env, 'audio'))) as MediaError).code).toBe('PermissionDenied');
    expect(x.seen).toEqual([]);
  });
  it('a recorder that ends itself at its size bound is a size stop, and keeps what it recorded', async () => {
    const x = proving('wav');
    const s = await startRecording(x.env, 'audio');
    const rec = x.w.recorder!;
    (rec as { limitReached?: boolean }).limitReached = true;
    rec.stop();
    const r = await s.finished;
    expect(r.stoppedBy).toBe('size');
    expect(r.bytes.length).toBe(3);
  });
  it('a recorder that knows its exact length gives that, not the clock (the clock also runs over a suspended gap)', async () => {
    const x = proving('wav');
    const s = await startRecording(x.env, 'audio');
    (x.w.recorder as { durationS?: number }).durationS = 3.6;
    x.advance(9000);
    expect((await s.done()).durationS).toBe(3.6);
  });
  it('a recorder that ended itself because its audio went away reports it, so the person can be told', async () => {
    const x = proving('wav');
    const s = await startRecording(x.env, 'audio');
    (x.w.recorder as { lost?: boolean }).lost = true;
    x.w.recorder!.stop();
    const r = await s.finished;
    expect(r.stoppedBy).toBe('lost');
    expect(r.bytes.length).toBe(3);
  });
  it('a video that fails its proof says so before anything is recorded, and lets the camera go', async () => {
    const x = proving('none');
    expect(((await noThrow(startRecording(x.env, 'video'))) as MediaError).code).toBe('RecorderUnavailable');
    expect(x.seen.map((e) => e.kind)).toEqual(['video']);
    expect(x.w.streamStops).toBe(1);
    expect(x.w.created).toEqual([]);
  });
  it('without the proof (every other target) MediaRecorder is used as before, and its absence is RecorderUnavailable', async () => {
    const x = world({ supported: [OPUS] });
    expect(x.env.proveRecorder).toBeUndefined();
    (await startRecording(x.env, 'audio')).cancel();
    expect(x.w.created).toEqual([OPUS]);
    expect(((await noThrow(startRecording(world({ noRecorder: true }).env, 'audio'))) as MediaError).code).toBe('RecorderUnavailable');
  });
});

describe('failures are typed', () => {
  it('maps getUserMedia errors', async () => {
    const codes: Record<string, string> = { NotAllowedError: 'PermissionDenied', SecurityError: 'PermissionDenied', NotFoundError: 'NoDevice', NotReadableError: 'CaptureFailed' };
    for (const [name, code] of Object.entries(codes)) {
      const e = (await noThrow(startRecording(world({ streamError: name }).env, 'video'))) as MediaError;
      expect(e).toBeInstanceOf(MediaError);
      expect(e.code).toBe(code);
    }
  });
  it('says so when the browser has no MediaRecorder, before asking for the camera', async () => {
    const x = world({ noRecorder: true });
    expect(((await noThrow(startRecording(x.env, 'audio'))) as MediaError).code).toBe('RecorderUnavailable');
    expect(x.w.asked).toEqual([]);
  });
  it('releases the camera when the recorder cannot be made or started', async () => {
    const x = world({ supported: ['audio/webm'] });
    x.env.createRecorder = () => {
      throw new Error('x');
    };
    expect(((await noThrow(startRecording(x.env, 'audio'))) as MediaError).code).toBe('CaptureFailed');
    expect(x.w.streamStops).toBe(1);
    const y = world({ supported: ['audio/webm'] });
    const make = y.env.createRecorder;
    y.env.createRecorder = (s, m) => {
      const r = make(s, m);
      r.start = () => {
        throw new Error('x');
      };
      return r;
    };
    expect(((await noThrow(startRecording(y.env, 'audio'))) as MediaError).code).toBe('CaptureFailed');
    expect(y.w.streamStops).toBe(1);
  });
  it('a recorder error mid-recording rejects finished and releases everything', async () => {
    const x = world({ supported: ['audio/webm'], wakeLock: true });
    const s = await startRecording(x.env, 'audio');
    x.w.recorder!.onerror?.();
    expect(((await noThrow(s.finished)) as MediaError).code).toBe('CaptureFailed');
    expect(x.w.streamStops).toBe(1);
    expect(x.w.wakeReleases).toBe(1);
  });
  it('cancel throws the recording away and releases everything', async () => {
    const x = world({ supported: ['audio/webm'], wakeLock: true });
    const s = await startRecording(x.env, 'audio');
    x.w.recorder!.emit(100);
    s.cancel();
    expect(((await noThrow(s.finished)) as MediaError).code).toBe('Cancelled');
    expect(x.w.streamStops).toBe(1);
    expect(x.w.wakeReleases).toBe(1);
    expect(x.timers.size).toBe(0);
    s.cancel(); // again: nothing happens
  });
});
