import { type DecodedImage, type ImageCodec, type InspectedPoster, MEDIA_LIMITS, type MediaInspector, MediaError, posterPlan } from './media';

// The Capture adapter (spec 14 §3): recording audio and video with MediaRecorder, keeping the screen awake while recording
// (07 §5), and the browser implementations of the image and media seams that media.ts uses. Photos are taken through the file
// picker with `capture` (files.ts `pickFiles`). Every browser API is reached through `CaptureEnv` / a `win` argument, never
// as a global, so the recording logic runs in Node tests; what needs a real browser is left for e2e (M2 Task 21).

// 07 §5: audio "kept as recorded (`audio/webm;codecs=opus` or `audio/mp4`)". Ranked best first: the first the browser supports
// wins; the recorder's own `mimeType` is what gets stored (decided here: the list orders by what Chromium, Firefox and Safari accept).
export const AUDIO_MIME_RANK: readonly string[] = ['audio/webm;codecs=opus', 'audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/webm', 'audio/ogg;codecs=opus'];
export const VIDEO_MIME_RANK: readonly string[] = [
  'video/webm;codecs=vp9,opus',
  'video/webm;codecs=vp8,opus',
  'video/webm',
  'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
  'video/mp4',
];

export type RecordKind = 'audio' | 'video';

/** The first mime type in the ranked list for `kind` that `isTypeSupported` accepts; undefined when none (the browser's default is then used). */
export function pickMimeType(kind: RecordKind, isTypeSupported: (mime: string) => boolean): string | undefined {
  return (kind === 'audio' ? AUDIO_MIME_RANK : VIDEO_MIME_RANK).find((m) => {
    try {
      return isTypeSupported(m);
    } catch {
      return false;
    }
  });
}

/** What the recorder gives back. */
export interface RecorderLike {
  readonly mimeType: string;
  ondataavailable: ((e: { data: Blob }) => void) | null;
  onstop: (() => void) | null;
  onerror: (() => void) | null;
  /** `timesliceMs` makes the recorder hand over chunks as it goes, so the size limit can be enforced while recording. */
  start(timesliceMs: number): void;
  stop(): void;
  /** Set by a recorder that ends itself at its own size bound (the WAV recorder); `startRecording` then reports a size stop. */
  readonly limitReached?: boolean;
  /** Set by a recorder that ended itself because its audio went away (the microphone's tracks ended, the engine stopped for good); `startRecording` then reports `lost`, so the person can be told. */
  readonly lost?: boolean;
  /** The exact length, in seconds, of what the recorder delivered, when it knows it (the WAV recorder does); else the clock's measure is used. */
  readonly durationS?: number;
}

/** Which recorder makes a recording (desktop target, `proveRecorder`): the webview's MediaRecorder, or the WAV recorder over Web Audio. */
export type RecorderChoice = 'media-recorder' | 'wav';

/** A camera/microphone stream, reduced to what is needed. */
export interface StreamLike {
  /** Stop every track (releases the camera and microphone). */
  stop(): void;
}

export interface WakeLockSentinelLike {
  release(): Promise<void>;
}

export interface CaptureEnv {
  /** False when the browser has no MediaRecorder. */
  readonly recorderSupported: boolean;
  isTypeSupported(mime: string): boolean;
  /** getUserMedia. Rejects with a DOMException-like `{ name }`. */
  getStream(kind: RecordKind, facing?: 'user' | 'environment'): Promise<StreamLike>;
  createRecorder(stream: StreamLike, mimeType: string | undefined, choice?: RecorderChoice): RecorderLike;
  /**
   * Only where the webview's MediaRecorder cannot be trusted (the desktop target): proves a recorder on the person's own stream, once per run, as a recording is about to start, and says which to use.
   * 'none' means no recorder can be had. Absent, MediaRecorder is used as it is.
   */
  proveRecorder?(kind: RecordKind, stream: StreamLike): Promise<RecorderChoice | 'none'>;
  /** Monotonic milliseconds. */
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(h: unknown): void;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(h: unknown): void;
  /** Screen Wake Lock; null when the browser has none (07 §5: recording still works, just without the guarantee). */
  requestWakeLock: (() => Promise<WakeLockSentinelLike>) | null;
  /** Calls back when the page becomes visible again (the browser drops a wake lock when the page is hidden). */
  onVisible(cb: () => void): () => void;
}

export type StoppedBy =
  /** The person pressed "I'm done" (07 §5). */
  | 'user'
  /** The duration limit was reached (15 min audio, 3 min video). */
  | 'duration'
  /** The size limit was reached (50 MB audio, 200 MB video). */
  | 'size'
  /** The recorder ended itself because its audio went away (the microphone was unplugged, the engine stopped), not because the person asked. */
  | 'lost';

/** A finished recording, ready for `processAudio` / `processVideo` (pass `durationS` through). */
export interface Recording {
  kind: RecordKind;
  bytes: Uint8Array;
  /** The recorder's actual mimeType (07 §5), e.g. `audio/webm;codecs=opus`. */
  mime: string;
  /** Measured by the clock between start and stop (07 §5), capped at the limit; a WebM recording has no duration of its own. A recorder that knows its exact length (WAV) gives that instead. */
  durationS: number;
  stoppedBy: StoppedBy;
}

export interface RecordingSession {
  /** What the recorder reports; known as soon as the session starts. */
  readonly mime: string;
  /** Whether the screen is being kept awake (07 §5). The recording works either way. */
  readonly wakeLock: 'held' | 'unavailable';
  /** Seconds since the recording started. */
  elapsedS(): number;
  /** The explicit "I'm done" (07 §5): stops and resolves with the recording. Safe to call twice. */
  done(): Promise<Recording>;
  /** Stop and throw everything away. `finished` rejects with `Cancelled`. */
  cancel(): void;
  /** Resolves when the recording ends, by `done()` or by a limit; rejects with a `MediaError` if capture fails. */
  readonly finished: Promise<Recording>;
}

export interface StartOptions {
  facing?: 'user' | 'environment';
  /** Called about once a second with the elapsed seconds (a timer on the recording screen). */
  onTick?: (elapsedS: number) => void;
}

function limitsFor(kind: RecordKind): { seconds: number; bytes: number } {
  const L = MEDIA_LIMITS;
  return kind === 'audio' ? { seconds: L.audioSeconds, bytes: L.audioBytes } : { seconds: L.videoSeconds, bytes: L.videoBytes };
}

function mapStreamError(e: unknown): MediaError {
  const name = typeof e === 'object' && e !== null ? (e as { name?: unknown }).name : undefined;
  if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError') return new MediaError('PermissionDenied');
  if (name === 'NotFoundError' || name === 'OverconstrainedError' || name === 'DevicesNotFoundError') return new MediaError('NoDevice');
  return new MediaError('CaptureFailed');
}

/**
 * Start recording audio or video (spec 07 §5). Picks the first supported mime type from the ranked list, stores the recorder's
 * actual `mimeType`, keeps the screen awake, enforces the duration (15 min audio, 3 min video) and size (50 / 200 MB) limits by
 * stopping the recording at the limit, and measures the duration. The caller shows an "I'm done" button that calls `done()`;
 * silence detection is never the only way to stop.
 */
export async function startRecording(env: CaptureEnv, kind: RecordKind, opts: StartOptions = {}): Promise<RecordingSession> {
  if (!env.proveRecorder && !env.recorderSupported) throw new MediaError('RecorderUnavailable');
  const limits = limitsFor(kind);
  let stream: StreamLike;
  try {
    stream = await env.getStream(kind, opts.facing);
  } catch (e) {
    throw mapStreamError(e);
  }
  // The desktop target proves the recorder on this very stream, so the test asks for nothing the recording did not already ask for. (A test on a stream of its own made by Web Audio passed on the Linux
  // webview where this microphone's recording was empty: it does not prove the microphone's path.)
  let choice: RecorderChoice = 'media-recorder';
  if (env.proveRecorder) {
    let proven: RecorderChoice | 'none';
    try {
      proven = await env.proveRecorder(kind, stream);
    } catch {
      proven = 'none';
    }
    if (proven === 'none') {
      stream.stop();
      throw new MediaError('RecorderUnavailable');
    }
    choice = proven;
  }
  const chosen = choice === 'wav' ? 'audio/wav' : pickMimeType(kind, (m) => env.isTypeSupported(m));
  let recorder: RecorderLike;
  try {
    recorder = env.createRecorder(stream, chosen, choice);
  } catch {
    stream.stop();
    throw new MediaError('CaptureFailed');
  }

  const chunks: Blob[] = [];
  let total = 0;
  let startedAt = 0;
  let stoppedBy: StoppedBy | null = null;
  let ended = false;
  let wakeSentinel: WakeLockSentinelLike | null = null;
  let wakeHeld = false;
  let stopVisible: (() => void) | null = null;
  let limitTimer: unknown;
  let tickTimer: unknown;

  let resolveFinished!: (r: Recording) => void;
  let rejectFinished!: (e: MediaError) => void;
  const finished = new Promise<Recording>((res, rej) => {
    resolveFinished = res;
    rejectFinished = rej;
  });
  finished.catch(() => {}); // a cancelled session the caller no longer awaits must not report an unhandled rejection

  const acquireWake = async (): Promise<void> => {
    if (!env.requestWakeLock || ended) return;
    const old = wakeSentinel;
    wakeSentinel = null;
    if (old) void old.release().catch(() => {}); // the browser already dropped it if the page was hidden
    try {
      const s = await env.requestWakeLock();
      if (ended) await s.release().catch(() => {});
      else {
        wakeSentinel = s;
        wakeHeld = true;
      }
    } catch {
      wakeHeld = false; // 07 §5: keeping awake is best effort; the recording goes on
    }
  };
  const releaseAll = (): void => {
    if (limitTimer !== undefined) env.clearTimeout(limitTimer);
    if (tickTimer !== undefined) env.clearInterval(tickTimer);
    stopVisible?.();
    stopVisible = null;
    const s = wakeSentinel;
    wakeSentinel = null;
    if (s) void s.release().catch(() => {});
    stream.stop();
  };
  const elapsedMs = (): number => Math.max(0, env.now() - startedAt);
  const requestStop = (by: StoppedBy): void => {
    if (stoppedBy !== null || ended) return;
    stoppedBy = by;
    try {
      recorder.stop();
    } catch {
      // Already inactive: onstop has fired or will not; finish from what was collected.
      finish();
    }
  };
  const finish = (): void => {
    if (ended) return;
    ended = true;
    const ms = elapsedMs();
    releaseAll();
    const mime = recorder.mimeType || chunks.find((c) => c.type)?.type || chosen || '';
    if (total === 0 || !mime) {
      rejectFinished(new MediaError(total === 0 ? 'NothingRecorded' : 'CaptureFailed'));
      return;
    }
    new Blob(chunks, { type: mime })
      .arrayBuffer()
      .then((buf) => {
        // 07 §5: the duration is measured, never trusted from the container; it can't exceed the limit the timer enforces.
        // A recorder that knows the exact length of what it delivered (the WAV recorder) gives it; the clock also runs over a suspended or empty-input gap.
        const own = recorder.durationS;
        const durationS = Math.min(limits.seconds, Math.round((typeof own === 'number' && Number.isFinite(own) ? own : ms / 1000) * 10) / 10);
        resolveFinished({ kind, bytes: new Uint8Array(buf), mime, durationS, stoppedBy: stoppedBy ?? (recorder.limitReached === true ? 'size' : recorder.lost === true ? 'lost' : 'user') });
      })
      .catch(() => rejectFinished(new MediaError('CaptureFailed')));
  };

  recorder.ondataavailable = (e) => {
    // A real MediaRecorder.stop() flushes one last chunk before `stop`, so a chunk after "I'm done" or the duration limit is
    // the clip's tail and is kept; after a size stop the recording already ended at the limit, so later chunks are dropped.
    if (ended || stoppedBy === 'size') return;
    if (!e.data || e.data.size === 0) return;
    // 07 §5 size limit: a chunk that would pass it is dropped, so the clip never exceeds the limit; a running recording ends there.
    if (total + e.data.size > limits.bytes) {
      requestStop('size');
      return;
    }
    chunks.push(e.data);
    total += e.data.size;
  };
  recorder.onstop = finish;
  recorder.onerror = () => {
    if (ended) return;
    ended = true;
    releaseAll();
    rejectFinished(new MediaError('CaptureFailed'));
  };

  try {
    startedAt = env.now();
    recorder.start(1000);
  } catch {
    ended = true;
    releaseAll();
    throw new MediaError('CaptureFailed');
  }
  limitTimer = env.setTimeout(() => requestStop('duration'), limits.seconds * 1000);
  if (opts.onTick) {
    const tick = opts.onTick;
    tickTimer = env.setInterval(() => tick(Math.floor(elapsedMs() / 1000)), 1000);
  }
  await acquireWake();
  if (!ended) stopVisible = env.onVisible(() => {
    // The browser releases the lock when the page is hidden; take it again when the person is back (07 §5).
    if (!ended) void acquireWake(); // also retries a first request that failed
  });

  return {
    mime: recorder.mimeType || chosen || '',
    get wakeLock() {
      return wakeHeld ? 'held' : 'unavailable';
    },
    elapsedS: () => elapsedMs() / 1000,
    done: () => {
      requestStop('user');
      return finished;
    },
    cancel: () => {
      if (ended) return;
      ended = true;
      stoppedBy = stoppedBy ?? 'user';
      recorder.onstop = null;
      recorder.ondataavailable = null;
      try {
        recorder.stop();
      } catch {
        // already stopped
      }
      releaseAll();
      rejectFinished(new MediaError('Cancelled'));
    },
    finished,
  };
}

// ---- Browser implementations (untestable in Node; covered by e2e in Chromium, M2 Task 21) ----

type Win = Window & typeof globalThis;

/** The browser's CaptureEnv. `win` is passed in (the global is never read here). */
export function browserCaptureEnv(win: Win): CaptureEnv {
  const nav = win.navigator;
  const wl = (nav as Navigator & { wakeLock?: { request(type: 'screen'): Promise<WakeLockSentinelLike> } }).wakeLock;
  // The desktop build only (the comparison is folded in every other build, so the lazy chunks below are not emitted there): the recorder is proved before it is relied on (capture-desktop.ts).
  let desktop: Promise<import('./capture-desktop').DesktopRecorders> | null = null;
  let recorders: import('./capture-desktop').DesktopRecorders | null = null;
  const env: CaptureEnv = {
    recorderSupported: typeof win.MediaRecorder === 'function',
    isTypeSupported: (m) => typeof win.MediaRecorder === 'function' && win.MediaRecorder.isTypeSupported(m),
    async getStream(kind, facing) {
      const stream = await nav.mediaDevices.getUserMedia(kind === 'audio' ? { audio: true } : { audio: true, video: facing ? { facingMode: facing } : true });
      return Object.assign(stream, { stop: () => stream.getTracks().forEach((t) => t.stop()) });
    },
    createRecorder(stream, mimeType, choice) {
      if (import.meta.env.VITE_FATHOM_TARGET === 'desktop' && choice === 'wav') {
        if (recorders === null) throw new Error('capture: the WAV recorder is not loaded');
        return recorders.createWav(stream);
      }
      const r = new win.MediaRecorder(stream as unknown as MediaStream, mimeType ? { mimeType } : undefined);
      return r as unknown as RecorderLike;
    },
    now: () => win.performance.now(),
    setTimeout: (fn, ms) => win.setTimeout(fn, ms),
    clearTimeout: (h) => win.clearTimeout(h as number),
    setInterval: (fn, ms) => win.setInterval(fn, ms),
    clearInterval: (h) => win.clearInterval(h as number),
    requestWakeLock: wl ? () => wl.request('screen') : null,
    onVisible(cb) {
      const handler = () => {
        if (win.document.visibilityState === 'visible') cb();
      };
      win.document.addEventListener('visibilitychange', handler);
      return () => win.document.removeEventListener('visibilitychange', handler);
    },
  };
  if (import.meta.env.VITE_FATHOM_TARGET === 'desktop') {
    env.proveRecorder = async (kind, stream) => {
      desktop ??= import('./capture-desktop').then((m) => m.desktopRecorders(win, env));
      recorders = await desktop.catch(() => null);
      return recorders === null ? 'none' : recorders.choose(kind, stream);
    };
  }
  return env;
}

function toBlob(bytes: Uint8Array, mime: string): Blob {
  return new Blob([bytes as BlobPart], { type: mime });
}

async function canvasJpeg(win: Win, draw: (ctx: CanvasRenderingContext2D) => void, width: number, height: number, quality: number): Promise<Uint8Array> {
  const canvas = win.document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new MediaError('EncodeFailed');
  // JPEG has no alpha: transparent PNG/WebP/GIF pixels would turn black, so paint white first.
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, width, height);
  ctx.imageSmoothingQuality = 'high';
  draw(ctx);
  const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, 'image/jpeg', quality));
  if (!blob) throw new MediaError('EncodeFailed');
  return new Uint8Array(await blob.arrayBuffer());
}

/** Photo codec on `createImageBitmap` and a canvas (spec 07 §5). Re-encoding through a canvas writes no EXIF. */
export function browserImageCodec(win: Win): ImageCodec {
  return {
    async decode(bytes, mime) {
      // `from-image` applies EXIF orientation to the pixels, which are all that survives re-encoding.
      const bmp = await win.createImageBitmap(toBlob(bytes, mime), { imageOrientation: 'from-image' });
      const img: DecodedImage & { bmp: ImageBitmap } = { width: bmp.width, height: bmp.height, bmp, close: () => bmp.close() };
      return img;
    },
    encodeJpeg(image, width, height, quality) {
      const bmp = (image as DecodedImage & { bmp: ImageBitmap }).bmp;
      return canvasJpeg(win, (ctx) => ctx.drawImage(bmp, 0, 0, width, height), width, height, quality);
    },
  };
}

const LOAD_TIMEOUT_MS = 20_000;

function once(win: Win, el: HTMLMediaElement, ok: string, what: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const t = win.setTimeout(() => done(new Error(`${what}: timed out`)), LOAD_TIMEOUT_MS);
    const done = (err?: Error) => {
      win.clearTimeout(t);
      el.removeEventListener(ok, onOk);
      el.removeEventListener('error', onErr);
      if (err) reject(err);
      else resolve();
    };
    const onOk = () => done();
    const onErr = () => done(new Error(`${what}: media error`));
    el.addEventListener(ok, onOk, { once: true });
    el.addEventListener('error', onErr, { once: true });
  });
}

// A MediaRecorder WebM has no duration (Infinity). Seeking far past the end makes the browser compute it.
async function realDuration(win: Win, el: HTMLMediaElement): Promise<number> {
  if (Number.isFinite(el.duration)) return el.duration;
  const changed = once(win, el, 'durationchange', 'duration');
  el.currentTime = 1e101;
  await changed.catch(() => {});
  const d = el.duration;
  el.currentTime = 0;
  return d;
}

/** Duration, size and poster frame through `<audio>` / `<video>` and a canvas (spec 07 §5). */
export function browserMediaInspector(win: Win): MediaInspector {
  const load = async <T>(bytes: Uint8Array, mime: string, tag: 'audio' | 'video', use: (el: HTMLMediaElement) => Promise<T>): Promise<T> => {
    const url = win.URL.createObjectURL(toBlob(bytes, mime));
    const el = win.document.createElement(tag);
    el.preload = 'auto';
    el.muted = true;
    (el as HTMLVideoElement).playsInline = true;
    try {
      const ready = once(win, el, 'loadedmetadata', 'load');
      el.src = url;
      await ready;
      return await use(el);
    } finally {
      el.removeAttribute('src');
      el.load();
      win.URL.revokeObjectURL(url);
    }
  };
  return {
    audio: (bytes, mime) => load(bytes, mime, 'audio', async (el) => ({ durationS: await realDuration(win, el) })),
    video: (bytes, mime) =>
      load(bytes, mime, 'video', async (el) => {
        const v = el as HTMLVideoElement;
        const durationS = await realDuration(win, v);
        const width = v.videoWidth;
        const height = v.videoHeight;
        if (!(width > 0 && height > 0)) throw new Error('video: no picture');
        // A frame a little way in (not black fade-in), but inside very short clips.
        const at = Number.isFinite(durationS) && durationS > 0 ? Math.min(1, durationS / 2) : 0;
        if (at > 0) {
          const seeked = once(win, v, 'seeked', 'seek');
          v.currentTime = at;
          await seeked;
        }
        // 07 §5: a small poster. The size and quality come from `posterPlan`, which Node tests cover.
        const plan = posterPlan(width, height);
        const jpeg = await canvasJpeg(win, (ctx) => ctx.drawImage(v, 0, 0, plan.width, plan.height), plan.width, plan.height, plan.quality);
        const poster: InspectedPoster = { jpeg, width: plan.width, height: plan.height };
        return { durationS, width, height, poster };
      }),
  };
}
