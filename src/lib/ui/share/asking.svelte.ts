import type { SaveRequest, Snapshot } from '../../core';
import type { Shown, Widening } from './widening';

// The question that is on the screen now (spec 08 §4 "The question"). The app's frame draws it, so it stays while the row or form that asked is drawn anew. This is all that the frame loads at the start: what decides to
// ask comes with the screens that save (ask.ts), and the dialog when there is something to ask.

/** What the answer would do as things stand: who and what is new, and the requests that would be saved, where there are any yet. */
export interface Look {
  widening: Widening;
  requests: readonly SaveRequest[];
}

export type Answer = { kind: 'share'; key: string } | { kind: 'keep' | 'close' | 'nobody' };

export interface Asking {
  /** What would be given, by this snapshot; null when it would give nobody anything new any more. */
  look(snap: Snapshot): Look | null;
  shown?: Shown | undefined;
  /** Things changed between a press and the save it was for. */
  changed: boolean;
  answer(answer: Answer): void;
}

class Question {
  now = $state.raw<Asking | null>(null);
}
export const question = new Question();
let last: Promise<unknown> = Promise.resolve();

/** Puts the question on the screen and resolves the answer. One is asked at a time. */
export function ask(asking: Omit<Asking, 'answer'>): Promise<Answer> {
  const turn = last.then(() => new Promise<Answer>((resolve) => {
    const mine: Asking = { ...asking, answer: (answer) => { if (question.now === mine) { question.now = null; resolve(answer); } } };
    question.now = mine;
  }));
  last = turn;
  return turn;
}
