import type { Snapshot } from '../../core';
import type { ProofItemType, ProofSummary } from '../../core/proof/format';
import type { ProofEarlier } from '../../core/proof/versions';
import type { ProofExportResult } from '../../app/proof-export';
import { signerHere } from '../settings/signer-here';
import type { MessageId } from '../t';

// What the evidence screen holds (spec 10 §4): the name, the choices and what came of the last press. The screen keeps the rows and the words.

/** What is said at a chosen item of its earlier versions (spec 10 §4), as its switches stand. With its text shown each version opens; without, the photos and recordings of each still go in with their keys. */
export function earlierWords(earlier: ProofEarlier, showText: boolean, includeMedia: boolean): MessageId[] {
  if (showText) return earlier.versions ? ['proof.earlier', ...(earlier.media ? ['proof.earlierMedia' as const] : [])] : [];
  return includeMedia && earlier.media ? ['proof.earlierMediaOnly'] : [];
}
/** The same once more, in a few words, for everything that is chosen. */
export function earlierNote(said: readonly (readonly MessageId[])[]): MessageId | null {
  return said.some((x) => x.includes('proof.earlier')) ? 'proof.earlierNote' : said.some((x) => x.length > 0) ? 'proof.earlierNoteMedia' : null;
}

export type ProofView =
  | { kind: 'idle' }
  | { kind: 'busy' }
  | { kind: 'warn'; n: number; leftOut: number }
  | { kind: 'saved'; name: string | null; summary: ProofSummary }
  | { kind: 'problem'; why: MessageId };

export class ProofForm {
  name = $state('');
  // Per item: chosen, text withheld (the switch shows "show text", on by default), media included (off by default).
  picked = $state<Record<string, boolean>>({});
  hidden = $state<Record<string, boolean>>({});
  media = $state<Record<string, boolean>>({});
  view = $state.raw<ProofView>({ kind: 'idle' });
  #named = false;
  #seeded = false;

  /** The person's display name, once it can be read; after that the field is theirs to edit. */
  offerName(name: string | undefined): void {
    if (this.#named || name === undefined) return;
    this.#named = true;
    this.name = name;
  }

  /** A portfolio's selection is the starting point: everything chosen, text on, photos as the portfolio says. Seeded once, when it first reads. */
  seed(items: readonly { item: string; type: ProofItemType; includeMedia: boolean }[]): void {
    if (this.#seeded) return;
    this.#seeded = true;
    for (const i of items) {
      this.picked[`${i.type}:${i.item}`] = true;
      this.media[`${i.type}:${i.item}`] = i.includeMedia;
    }
  }
}

/**
 * One form at a time, for one person and portfolio: nothing typed, chosen or made for one is shown for another. A form left while its file is being made is kept, so that
 * coming back to it says how that went.
 */
export class ProofForms {
  #key = '';
  #form = new ProofForm();
  readonly #making = new Map<string, ProofForm>();
  for(person: string, portfolioId: string): ProofForm {
    const key = `${person}|${portfolioId}`;
    if (key !== this.#key) {
      if (this.#form.view.kind === 'busy') this.#making.set(this.#key, this.#form);
      this.#key = key;
      this.#form = this.#making.get(key) ?? new ProofForm();
      this.#making.delete(key);
    }
    return this.#form;
  }
}

export interface ProofMaking {
  /** Loads what builds and saves the file. */
  load(): Promise<{
    check(snap: Snapshot, person: string, items: readonly ProofChoice[]): { unconfirmed: number; leftOut: number };
    build(selection: { person: string; name: string; items: ProofChoice[] }): Promise<ProofExportResult>;
    save(bytes: Uint8Array): Promise<{ name: string | null } | null>;
    why(error: unknown): MessageId;
  }>;
}
export interface ProofChoice { item: string; type: ProofItemType; showText: boolean; includeMedia: boolean }

const problemOf: Record<string, MessageId> = {
  'no-items': 'proof.problem.noItems',
  'no-batches': 'proof.problem.noBatches',
  'too-large': 'proof.problem.tooLarge',
  unreadable: 'proof.problem.unreadable',
  closed: 'proof.problem.failed',
};

/** The words for a problem. A child reading on their own phone, which has nothing to sign with (spec 01 §7), isn't told to wait for a confirmation that doesn't come there. */
export function problemWords(why: MessageId, ...here: Parameters<typeof signerHere>): MessageId {
  return why === 'proof.problem.noBatches' && !signerHere(...here) ? 'proof.problem.noBatchesOwnPhone' : why;
}

export async function makeEvidence(form: ProofForm, input: { snap: Snapshot; person: () => string; rows: readonly { key: string; item: string; type: ProofItemType }[]; anyway: boolean }, making: ProofMaking): Promise<void> {
  if (form.view.kind === 'busy') return;
  const chosen = input.rows.filter((r) => form.picked[r.key] === true);
  if (chosen.length === 0) {
    form.view = { kind: 'problem', why: 'proof.problem.noItems' };
    return;
  }
  const items = chosen.map((r) => ({ item: r.item, type: r.type, showText: form.hidden[r.key] !== true, includeMedia: r.type === 'entry' && form.media[r.key] === true }));
  // Who it is for and under what name, as they stand now: the header's person can change while the code loads.
  const person = input.person(), name = form.name;
  form.view = { kind: 'busy' };
  let why: ((error: unknown) => MessageId) | undefined;
  try {
    const tools = await making.load();
    why = tools.why;
    const open = tools.check(input.snap, person, items);
    if ((open.unconfirmed > 0 || open.leftOut > 0) && !input.anyway) {
      form.view = { kind: 'warn', n: open.unconfirmed, leftOut: open.leftOut };
      return;
    }
    const made = await tools.build({ person, name, items });
    if (!made.ok) {
      form.view = { kind: 'problem', why: problemOf[made.reason] ?? 'proof.problem.failed' };
      return;
    }
    const saved = await tools.save(made.bytes);
    form.view = saved === null ? { kind: 'idle' } : { kind: 'saved', name: saved.name, summary: made.summary };
  } catch (e) {
    console.error(e);
    form.view = { kind: 'problem', why: why?.(e) ?? 'proof.problem.failed' };
  }
}
