// What the screen showing has under way that closing the profile would lose: a recording, a file being made ready, a draft that would not write (spec 07 §7). A hand-over is a
// deliberate press, so it finishes that first (shell/HandoverDialog.svelte). A lock never asks here: it waits for nothing.

export interface UnderWay {
  readonly what: 'recording' | 'work';
  /** Finishes it and stores it on this device. Null when it is safe; otherwise why it is not, in the person's words. */
  keep(): Promise<string | null>;
  /** Gives up what is not ready, at once. What is already in the draft stays. */
  drop(): void;
}

/** As long as the notice before a background lock: a hand-over does not hold the device for ever. */
export const KEEP_WAIT_MS = 30_000;

const screens = new Set<() => UnderWay | null>();

/** A screen says how to ask it, until the returned function is called. */
export function watchUnderWay(ask: () => UnderWay | null): () => void {
  screens.add(ask);
  return () => void screens.delete(ask);
}

/** What is under way now, or null. */
export function underWay(): UnderWay | null {
  for (const ask of screens) {
    const work = ask();
    if (work !== null) return work;
  }
  return null;
}

/** `why` is null when it took too long. */
export type KeptOrNot = { kept: true } | { kept: false; why: string | null };

/** Keeps the work, waiting `KEEP_WAIT_MS` at most. `after` is the shell's timer. */
export async function keepWithin(work: UnderWay, after: (ms: number, fn: () => void) => () => void): Promise<KeptOrNot> {
  let cancel: () => void = () => undefined;
  const late = new Promise<KeptOrNot>((resolve) => { cancel = after(KEEP_WAIT_MS, () => resolve({ kept: false, why: null })); });
  try {
    return await Promise.race([work.keep().then((why): KeptOrNot => (why === null ? { kept: true } : { kept: false, why })), late]);
  } finally {
    cancel();
  }
}
