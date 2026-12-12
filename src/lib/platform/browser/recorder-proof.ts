import { type CaptureEnv, pickMimeType, type RecordKind, type RecorderChoice, type RecorderLike, type StreamLike } from './capture';

// The recorder self-test (spec 14 §3 Capture, desktop target), for a voice note and for a video. On the Linux webview `MediaRecorder.isTypeSupported` says yes for types that then record nothing (docs/m5-desktop-webview-spike.md,
// row 10), so the desktop target does not take the recorder's word: before the first recording of a run it records a fraction of a second of the person's own microphone stream with the recorder it
// would use, and looks at what came out. The answer picks the recorder for the run. It never depends on the platform's name: a webview whose MediaRecorder works keeps it.
// The test uses the stream the recording asked for anyway, so it causes no prompt of its own. A stream the test makes for itself with Web Audio does not do: on the Linux webview it recorded fine
// (a 12 KB file) while the microphone's recording was empty (docs/m5-desktop-recording.md), so it would have passed a recorder that then recorded nothing.

/** What a recorder was seen to do in the self-test. */
export interface ProofResult {
  /** Bytes the recorder produced. */
  bytes: number;
  /** Whether the audio element could play the output. */
  decodable: boolean;
}

/**
 * The least a working recording of the test's length can be. On the Linux webview, one 0.5 s run on an oscillator stream wrote only its 829-byte header (docs/m5-desktop-recording.md), and
 * a header can decode: so "some bytes" is not proof. A real 0.4 s recording is several times this; a working recorder that falls short only costs the WAV fallback (a voice note) or the video button.
 */
export const PROOF_MIN_BYTES = 2048;

/**
 * Which recorder a run uses for `kind`. The native recorder needs to have produced well more than a header's worth of bytes that decode; anything else (no MediaRecorder, an empty or undecodable output,
 * a test that could not be made) falls to the WAV recorder for a voice note when Web Audio can supply it, and to none when it cannot. A video has no fallback: the native recorder or none.
 */
export function decideRecorder(input: { kind: RecordKind; recorderSupported: boolean; proof: ProofResult | null; webAudio: boolean }): RecorderChoice | 'none' {
  const { kind, recorderSupported, proof, webAudio } = input;
  if (recorderSupported && proof !== null && proof.bytes >= PROOF_MIN_BYTES && proof.decodable) return 'media-recorder';
  return kind === 'audio' && webAudio ? 'wav' : 'none';
}

/** The self-test records for this long, in slices of `SLICE_MS`: the smallest real capture that tells an empty recorder from a working one. */
export const PROOF_MS = 400;
const SLICE_MS = 100;
/** After stop, how long to wait for the recorder to say it has stopped. */
const STOP_WAIT_MS = 3000;

export interface ProofDeps {
  isTypeSupported(mime: string): boolean;
  createRecorder(stream: StreamLike, mimeType: string | undefined): RecorderLike;
  /** Whether the output plays: an `<audio>` element for a voice note, a `<video>` element for a video. */
  decodes(bytes: Uint8Array, mime: string, kind: RecordKind): Promise<boolean>;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(h: unknown): void;
}

/**
 * Records `stream` (the person's own) with the same mime type the real `kind` of recording would take and reports what came out. A recorder that throws, errors or never stops counts as having produced
 * nothing, and is let go of (its handlers are removed, so a recorder that never stops cannot keep filling memory). The stream is left running: it belongs to the recording that follows.
 */
export async function proveRecorder(deps: ProofDeps, kind: RecordKind, stream: StreamLike): Promise<ProofResult> {
  const chunks: Blob[] = [];
  let bytes = 0;
  let recorder: RecorderLike | null = null;
  try {
    const mime = pickMimeType(kind, (m) => deps.isTypeSupported(m));
    recorder = deps.createRecorder(stream, mime);
    const stopped = new Promise<void>((resolve) => {
      recorder!.onstop = () => resolve();
      recorder!.onerror = () => resolve();
    });
    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) {
        chunks.push(e.data);
        bytes += e.data.size;
      }
    };
    recorder.start(SLICE_MS);
    await new Promise<void>((resolve) => deps.setTimeout(resolve, PROOF_MS));
    try {
      recorder.stop();
    } catch {
      // already stopped
    }
    let timer: unknown;
    await Promise.race([stopped, new Promise<void>((resolve) => (timer = deps.setTimeout(resolve, STOP_WAIT_MS)))]);
    deps.clearTimeout(timer);
    if (bytes === 0) return { bytes: 0, decodable: false };
    const type = recorder.mimeType || chunks.find((c) => c.type)?.type || mime || '';
    const data = new Uint8Array(await new Blob(chunks, { type }).arrayBuffer());
    return { bytes, decodable: await deps.decodes(data, type, kind).catch(() => false) };
  } catch {
    return { bytes, decodable: false };
  } finally {
    if (recorder) {
      recorder.ondataavailable = null;
      recorder.onstop = null;
      recorder.onerror = null;
    }
  }
}

type Win = Window & typeof globalThis;

const DECODE_WAIT_MS = 5000;

/** Whether an `<audio>` element (a `<video>` element for a video) can play these bytes: it reaches `canplay` before an error or the wait runs out. */
export function browserDecodes(win: Win): ProofDeps['decodes'] {
  return (bytes, mime, kind) =>
    new Promise<boolean>((resolve) => {
      const url = win.URL.createObjectURL(new Blob([bytes as BlobPart], { type: mime }));
      const el = win.document.createElement(kind === 'video' ? 'video' : 'audio');
      el.preload = 'auto';
      el.muted = true;
      const done = (ok: boolean): void => {
        win.clearTimeout(timer);
        el.removeAttribute('src');
        el.load();
        win.URL.revokeObjectURL(url);
        resolve(ok);
      };
      const timer = win.setTimeout(() => done(false), DECODE_WAIT_MS);
      el.addEventListener('canplay', () => done(true), { once: true });
      el.addEventListener('error', () => done(false), { once: true });
      el.src = url;
    });
}

/** The self-test's dependencies in a real browser, on the same recorder functions the real recording uses. */
export function browserProofDeps(win: Win, env: CaptureEnv): ProofDeps {
  return {
    isTypeSupported: (m) => env.isTypeSupported(m),
    createRecorder: (stream, mime) => env.createRecorder(stream, mime),
    decodes: browserDecodes(win),
    setTimeout: (fn, ms) => win.setTimeout(fn, ms),
    clearTimeout: (h) => win.clearTimeout(h as number),
  };
}
