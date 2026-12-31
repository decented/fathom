import type { Fathom, SaveManyResult, SaveRequest, Snapshot } from '../../core';
import type { SaveManyOptions } from '../../core/session';
import { ask, type Asking, type Look } from './asking.svelte';
import { keyOf, type Shown, widening } from './widening';

// The one question before anything a person wrote gets new readers (spec 08 §4 "The question"): when it is asked, and the only way a save that gives readers goes out.

/**
 * Asks until the answer fits things as they are: `agreed` is the key of a "Share" that was pressed before, and holds for exactly what it showed. Resolves the key when the save may go out ('' when nobody is new) and the
 * snapshot it was judged by, or the answer that stops it.
 */
export async function agree(snapshot: () => Snapshot | null, look: Asking['look'], options: { shown?: Shown | undefined; agreed?: string | undefined; changed?: boolean } = {}): Promise<{ key: string; snap: Snapshot | null } | 'keep' | 'close'> {
  let { agreed, changed = false } = options;
  for (;;) {
    const snap = snapshot(), now = snap && look(snap);
    if (!now) return { key: '', snap };
    const key = keyOf(now.widening);
    if (key === agreed) return { key, snap };
    const answer = await ask({ look, shown: options.shown, changed: changed || agreed !== undefined });
    if (answer.kind === 'keep' || answer.kind === 'close') return answer.kind;
    agreed = answer.kind === 'share' ? answer.key : undefined;
    changed = answer.kind === 'share';
  }
}

const STALE: ReadonlySet<string | undefined> = new Set(['stale-item', 'stale-family-record']);

export type Shared = { result: SaveManyResult; requests: readonly SaveRequest[] } | 'nothing' | 'back';

/**
 * Saves what `build` makes of the newest snapshot. When that would give somebody new something to read, it is asked first, and saved only for the people and the things that the question showed at the press, which
 * the save itself checks once more. "Keep it private" saves what `build` makes with `keep`, where that gives nobody anything; where it can't, nothing is saved ('back').
 */
export async function saveShown(fathom: Pick<Fathom, 'snapshot' | 'saveMany'>, build: (snap: Snapshot, keep: boolean) => readonly SaveRequest[], options: { shown?: Shown | undefined; save?: SaveManyOptions | undefined; writing?: () => void } = {}): Promise<Shared> {
  const { shown } = options;
  const look = (snap: Snapshot): Look | null => { const requests = build(snap, false), wide = widening(snap, requests, shown); return wide && { widening: wide, requests }; };
  let changed = false, tries = 0;
  for (;;) {
    const answer = await agree(() => fathom.snapshot(), look, { shown, changed }), snap = fathom.snapshot();
    if (snap === null) throw new Error('no family');
    if (answer === 'close') return 'back';
    const requests = build(snap, answer === 'keep'), wide = widening(snap, requests, shown);
    // Things may have moved since the answer: a "Keep it private" that can't keep it so goes back, and a "Share" is asked again.
    if (wide && (answer === 'keep' || keyOf(wide) !== answer.key)) { if (answer === 'keep') return 'back'; changed = true; continue; }
    if (requests.length === 0) return 'nothing';
    options.writing?.();
    const others = requests.some((r) => r.tierName !== 'private');
    const result = await fathom.saveMany(requests, { ...options.save, ...(others ? { expectedRecord: snap.ledger.record.eventId } : {}), ...(wide ? { expectedItems: wide.items } : {}) });
    // Something came between the press and the writer's turn: who reads it, or what it is, isn't what the person saw.
    if (!result.ok && result.reason === 'refused' && STALE.has(result.detail) && (wide || tries++ < 3)) { changed = wide !== null; continue; }
    return { result, requests };
  }
}
