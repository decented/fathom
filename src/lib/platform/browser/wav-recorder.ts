import type { RecorderLike, StreamLike } from './capture';
import { MEDIA_LIMITS } from './media';
import { BYTES_PER_SAMPLE, Downsampler, maxPcmBytes, WAV_MIME, WAV_RATE, wavParts } from './wav';

// The WAV recorder (spec 14 §3 Capture, desktop Linux): where the webview's MediaRecorder writes empty files, Web Audio gives the microphone's samples and this makes a mono 16-bit WAV of them.
// It is a `RecorderLike`, so `startRecording` (capture.ts) drives it exactly as it drives MediaRecorder: the same start, stop, wake lock, duration limit and tick. It is loaded only after the
// self-test (recorder-proof.ts) has found the native recorder wanting, so the first page does not carry it.
//
// A WAV header holds the final length, so the file cannot be handed over in pieces: the samples are kept here (at 16 kHz, 1.8 MB a minute) and one finished file is delivered when the recording ends.
// The most it will keep is the 50 MB audio limit (07 §5) less the header: past that the recording ends there, `limitReached` says why, and nothing is dropped from what was kept.

/** The audio graph under a recorder: Web Audio in the browser, a fake in the tests. */
export interface WavSource {
  /** The rate the blocks arrive at. */
  readonly sampleRate: number;
  /** Starts mono float blocks flowing to `onBlock`; resolves when the first block has arrived (so audio is really flowing) and rejects if the graph cannot be built. The recorder gives up on it after `START_WAIT_MS`. */
  begin(onBlock: (samples: Float32Array) => void): Promise<void>;
  /** Delivers what the audio thread still holds, stops, and lets go of the audio device. Always resolves. */
  end(): Promise<void>;
  /** `cb` runs once if the audio ends by itself: the microphone's tracks ended, or the engine stopped the context and it did not come back. */
  onLost(cb: () => void): void;
}

/** How long a start may take, from the call to the first block of audio, before the recording is given up (and the microphone let go): a graph that never settles, or never delivers, would otherwise leave a timer running over nothing. */
export const START_WAIT_MS = 5000;

/** The timers the recorder uses, injected so tests need no clock. */
export interface WavTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(h: unknown): void;
}
const realTimers: WavTimers = { setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms), clearTimeout: (h) => globalThis.clearTimeout(h as ReturnType<typeof setTimeout>) };

type State = 'idle' | 'starting' | 'recording' | 'stopping' | 'done';

export class WavRecorder implements RecorderLike {
  readonly mimeType = WAV_MIME;
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: (() => void) | null = null;
  /** True when the recording ended because it reached `maxBytes`, not because it was asked to stop. */
  limitReached = false;
  /** True when the recording ended because its audio went away (the microphone's tracks ended, or the engine stopped the context for good), not because it was asked to stop. */
  lost = false;

  private state: State = 'idle';
  private stopAsked = false;
  private blocks: Int16Array[] = [];
  private bytes = 0;
  /** Whether any kept sample is not zero: a recording of pure digital silence (a muted microphone) is not delivered. */
  private heard = false;
  private startTimer: unknown;
  private readonly sampler: Downsampler;

  constructor(
    private readonly source: WavSource,
    /** The most PCM bytes to keep; defaults to the audio size limit less the header. */
    private readonly maxBytes: number = maxPcmBytes(MEDIA_LIMITS.audioBytes),
    private readonly timers: WavTimers = realTimers,
  ) {
    this.sampler = new Downsampler(source.sampleRate, WAV_RATE);
  }

  /** Samples kept so far, in bytes (tests and diagnostics). */
  get keptBytes(): number {
    return this.bytes;
  }

  /** The exact length of what is kept, from the samples (not the clock). */
  get durationS(): number {
    return this.bytes / BYTES_PER_SAMPLE / this.sampler.rateOut;
  }

  /** The rate the file is written at. */
  get rate(): number {
    return this.sampler.rateOut;
  }

  start(_timesliceMs: number): void {
    if (this.state !== 'idle') throw new Error('wav: already started');
    this.state = 'starting';
    this.source.onLost(() => {
      if (this.state === 'stopping' || this.state === 'done') return;
      this.lost = true;
      this.stop();
    });
    this.startTimer = this.timers.setTimeout(() => this.fail(), START_WAIT_MS);
    this.source.begin((block) => this.take(block)).then(
      () => {
        this.clearStartTimer();
        if (this.state !== 'starting') return;
        this.state = 'recording';
        if (this.stopAsked) this.stop();
      },
      () => this.fail(),
    );
  }

  /** Ends the recording: delivers one complete file (when anything was recorded) and then `onstop`. Calling it again, or after the end, does nothing. */
  stop(): void {
    if (this.state === 'done' || this.state === 'stopping') return;
    if (this.state === 'idle') throw new Error('wav: not started');
    if (this.state === 'starting') {
      this.stopAsked = true; // the graph is still being built; stop as soon as it is
      return;
    }
    this.clearStartTimer();
    this.state = 'stopping';
    void this.source.end().then(() => this.complete());
  }

  private clearStartTimer(): void {
    if (this.startTimer === undefined) return;
    this.timers.clearTimeout(this.startTimer);
    this.startTimer = undefined;
  }

  private take(block: Float32Array): void {
    if (this.state !== 'recording' && this.state !== 'starting' && this.state !== 'stopping') return;
    const pcm = this.sampler.push(block);
    const room = this.maxBytes - this.bytes;
    const wanted = pcm.length * 2;
    if (wanted <= room) {
      if (pcm.length > 0) this.blocks.push(pcm.slice());
      this.hear(pcm);
      this.bytes += wanted;
      return;
    }
    // The memory bound: keep what fits, whole samples only, then end.
    const fits = Math.max(0, Math.floor(room / 2));
    if (fits > 0) this.blocks.push(pcm.slice(0, fits));
    this.hear(pcm.subarray(0, fits));
    this.bytes += fits * 2;
    this.limitReached = true;
    if (this.state === 'recording' || this.state === 'starting') this.stop();
  }

  private hear(pcm: Int16Array): void {
    if (this.heard) return;
    for (let i = 0; i < pcm.length; i++) {
      if (pcm[i] !== 0) {
        this.heard = true;
        return;
      }
    }
  }

  private complete(): void {
    if (this.state === 'done') return;
    this.state = 'done';
    const kept = this.blocks;
    this.blocks = [];
    if (this.bytes > 0 && this.heard) this.ondataavailable?.({ data: new Blob(wavParts(kept, this.sampler.rateOut) as BlobPart[], { type: WAV_MIME }) });
    this.onstop?.();
  }

  private fail(): void {
    if (this.state === 'done') return;
    this.clearStartTimer();
    this.state = 'done';
    this.blocks = [];
    void this.source.end();
    this.onerror?.();
  }
}

type Win = Window & typeof globalThis;

/** How long to wait for the audio thread to hand over its last block when the recording ends. */
const FLUSH_WAIT_MS = 500;
/** How long a context may stay stopped by the engine (a hidden window, a sleeping device) before the recording ends with what it has. */
const LOST_AFTER_MS = 2000;

/** The Web Audio source of a microphone stream: an AudioWorklet that posts mono blocks. */
export function browserWavSource(win: Win, stream: StreamLike, workletUrl: string): WavSource {
  const media = stream as unknown as MediaStream;
  let ctx: AudioContext;
  try {
    ctx = new win.AudioContext({ sampleRate: WAV_RATE }); // the engine may ignore this; the recorder reads the real rate back
  } catch {
    ctx = new win.AudioContext();
  }
  let lost: (() => void) | null = null;
  let node: AudioWorkletNode | null = null;
  let onFlushed: (() => void) | null = null;
  let lostTimer: number | undefined;
  let ended = false;

  const lose = (): void => {
    if (ended) return;
    const cb = lost;
    lost = null;
    cb?.();
  };
  const watchState = (): void => {
    if (ended) return;
    if (ctx.state === 'running') {
      if (lostTimer !== undefined) win.clearTimeout(lostTimer);
      lostTimer = undefined;
      return;
    }
    // Suspended or interrupted by the engine: ask to resume, and end the recording cleanly if it does not come back.
    void ctx.resume().catch(() => {});
    lostTimer ??= win.setTimeout(lose, LOST_AFTER_MS);
  };
  const onTrackEnded = (): void => {
    if (media.getAudioTracks().every((t) => t.readyState === 'ended')) lose();
  };

  return {
    sampleRate: ctx.sampleRate,
    onLost(cb) {
      lost = cb;
    },
    async begin(onBlock) {
      await ctx.resume();
      await ctx.audioWorklet.addModule(workletUrl);
      const tap = new win.AudioWorkletNode(ctx, 'fathom-wav-tap', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
      node = tap;
      let gotFirst!: () => void;
      const first = new Promise<void>((resolve) => (gotFirst = resolve));
      tap.port.onmessage = (e: MessageEvent) => {
        if (e.data instanceof Float32Array) {
          onBlock(e.data);
          gotFirst();
        } else if (e.data === 'flushed') onFlushed?.();
      };
      const source = ctx.createMediaStreamSource(media);
      const mute = ctx.createGain();
      mute.gain.value = 0; // the graph is pulled through the destination, but nothing is played
      source.connect(tap);
      tap.connect(mute);
      mute.connect(ctx.destination);
      ctx.onstatechange = watchState;
      for (const t of media.getAudioTracks()) t.addEventListener('ended', onTrackEnded);
      await first; // audio is flowing; a graph that builds and then delivers nothing never gets here, and the recorder gives up on it (START_WAIT_MS)
    },
    async end() {
      if (ended) return;
      const tap = node;
      if (tap) {
        await new Promise<void>((resolve) => {
          const timer = win.setTimeout(resolve, FLUSH_WAIT_MS);
          onFlushed = () => {
            win.clearTimeout(timer);
            resolve();
          };
          tap.port.postMessage('flush');
        });
      }
      ended = true;
      if (lostTimer !== undefined) win.clearTimeout(lostTimer);
      ctx.onstatechange = null;
      for (const t of media.getAudioTracks()) t.removeEventListener('ended', onTrackEnded);
      try {
        tap?.disconnect();
        if (tap) tap.port.onmessage = null;
        await ctx.close();
      } catch {
        // already closed
      }
    },
  };
}

/** The recorder for a microphone stream, built on the Web Audio source. The worklet module is an asset of the build, served from the app's own origin (never a blob: URL, which the page's policy refuses). */
export function createWavRecorder(win: Win, stream: StreamLike): RecorderLike {
  return new WavRecorder(browserWavSource(win, stream, new URL('./wav-worklet.js', import.meta.url).href), undefined, {
    setTimeout: (fn, ms) => win.setTimeout(fn, ms),
    clearTimeout: (h) => win.clearTimeout(h as number),
  });
}
