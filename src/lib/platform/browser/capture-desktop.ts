import type { CaptureEnv, RecordKind, RecorderChoice, RecorderLike, StreamLike } from './capture';
import { browserProofDeps, decideRecorder, type ProofDeps, proveRecorder } from './recorder-proof';

// The desktop target's recorder choice (spec 14 §3 Capture), loaded on the first recording of a run and only in the desktop build (capture.ts imports it behind the build-target check).
// It runs the self-test once per kind (voice note, video), on that kind's first recording's own stream, keeps each answer for the rest of the run, and hands over the WAV recorder when that is the answer for a voice note.

type Win = Window & typeof globalThis;

export interface DesktopRecorders {
  /** Which recorder this recording uses, proved on the person's own `stream`. A video has no fallback: MediaRecorder where it was seen to work, else 'none'. */
  choose(kind: RecordKind, stream: StreamLike): Promise<RecorderChoice | 'none'>;
  /** The WAV recorder for a stream; only after `choose` has answered 'wav'. */
  createWav(stream: StreamLike): RecorderLike;
}

export async function desktopRecorders(win: Win, env: CaptureEnv, deps: ProofDeps = browserProofDeps(win, env)): Promise<DesktopRecorders> {
  let wav: typeof import('./wav-recorder') | null = null;
  const settled: Partial<Record<RecordKind, RecorderChoice | 'none'>> = {};
  const running: Partial<Record<RecordKind, Promise<RecorderChoice | 'none'>>> = {};
  const webAudio = typeof win.AudioContext === 'function' && typeof win.AudioWorkletNode === 'function';

  const decide = async (kind: RecordKind, stream: StreamLike): Promise<RecorderChoice | 'none'> => {
    const proof = env.recorderSupported ? await proveRecorder(deps, kind, stream) : null;
    const choice = decideRecorder({ kind, recorderSupported: env.recorderSupported, proof, webAudio });
    if (choice === 'wav') {
      try {
        wav = await import('./wav-recorder');
      } catch {
        return 'none';
      }
    }
    settled[kind] = choice;
    return choice;
  };

  return {
    async choose(kind, stream) {
      const known = settled[kind];
      if (known !== undefined) return known;
      running[kind] ??= decide(kind, stream).finally(() => {
        delete running[kind];
      });
      return running[kind]!;
    },
    createWav(stream) {
      if (wav === null) throw new Error('capture: the WAV recorder is not loaded');
      return wav.createWavRecorder(win, stream);
    },
  };
}
