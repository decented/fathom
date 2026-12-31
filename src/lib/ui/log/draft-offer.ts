import type { DraftSummary } from '../../app/drafts';
import { localParts } from '../../views';
import { clockLabel, longDate } from './format';

// What an unfinished entry is offered with (spec 07 §7): its first words, when it was written, and the way back to it. The log's cards and the one line on Today and beside
// a new entry say the same thing. Nothing here resumes anything.

/** Bounds the spoken description and the confirmation, even for a long single line. */
const PREVIEW_CHARS = 120;

const words = (value: unknown): string => (typeof value === 'string' ? (value.split('\n').find((line) => line.trim() !== '') ?? '').trim() : '');
const list = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.filter((v): v is Record<string, unknown> => typeof v === 'object' && v !== null) : []);

/** The person's own first words: the title, the text, or in a guided entry the first answer, down to one still being typed. Never a question Fathom or the AI asked. */
export function draftPreview(draft: Pick<DraftSummary, 'fields'>): string {
  const { title, text, turns, guide } = draft.fields;
  const answer = list(turns).filter((turn) => turn.from === 'person').map((turn) => words(turn.text)).find((w) => w !== '');
  const typed = typeof guide === 'object' && guide !== null ? words((guide as Record<string, unknown>).input) : '';
  const first = [...(words(title) || words(text) || answer || typed)];
  return first.length > PREVIEW_CHARS ? first.slice(0, PREVIEW_CHARS).join('') + '…' : first.join('');
}

/** When it was last written, by the person's clock: the time alone today, with the date on any other day. */
export function draftTime(draft: Pick<DraftSummary, 'updatedAt'>, clock: { nowSec: number; tz: string }): string {
  const at = localParts(draft.updatedAt, clock.tz);
  const time = clockLabel(at.time);
  return at.date === localParts(clock.nowSec, clock.tz).date ? time : `${longDate(at.date)}, ${time}`;
}

export const resumeHref = (draft: Pick<DraftSummary, 'id' | 'kind'>): string => (draft.kind === 'edit' ? `/log/${draft.id}/edit?draft=${draft.id}` : `/log/new?draft=${draft.id}`);

/** The writer's own unfinished entries, newest first as the store lists them. An event's draft is the calendar's to offer. */
export const entryDrafts = (drafts: readonly DraftSummary[], viewer: string): DraftSummary[] => drafts.filter((d) => d.owner === viewer && (d.kind === 'new' || d.kind === 'edit'));
