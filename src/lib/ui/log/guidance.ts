import { isPlainObject } from '../../core/facts/content';
import type { TreeAnswer, TreeContext, TreePrompt } from '../../core/tree';
import { t, type MessageId } from '../t';

/** Device-local session state, sealed in the ordinary entry draft (spec 07 §7). */
export interface GuideDraft {
  aiQuestion?: string;
  context: TreeContext;
  answers: TreeAnswer[];
  input: string;
  question: string;
  selected: string[];
  suggested: string[];
}

export function promptText(prompt: TreePrompt): string {
  // The data/message coverage gate checks every tree message and its placeholders.
  const render = t as (id: MessageId, params: Record<string, string>) => string;
  // An empty subject is the writer themself: the word comes from the catalogue, not from core.
  const params = prompt.params['subject'] === '' ? { ...prompt.params, subject: t('guidance.you') } : prompt.params;
  return render(prompt.message as MessageId, params);
}

const stringList = (x: unknown): x is string[] => Array.isArray(x) && x.every((s) => typeof s === 'string');
const items = (x: unknown): boolean => Array.isArray(x) && x.every((v) => isPlainObject(v) && typeof v.id === 'string' && typeof v.title === 'string');

/** Fail closed on a damaged local session rather than dropping or inventing its answers. */
export function readGuideDraft(value: unknown): GuideDraft | null {
  if (!isPlainObject(value) || !isPlainObject(value.context)) return null;
  const c = value.context;
  if (!['b7', 'b11', 'b15', 'adult'].includes(String(c.band)) || typeof c.date !== 'string' || typeof c.hasEntriesToday !== 'boolean') return null;
  if (!items(c.events) || !items(c.todos) || !items(c.projects) || (c.writingFor !== undefined && typeof c.writingFor !== 'string')) return null;
  if ((c.events as Record<string, unknown>[]).some((event) => event.eventId !== undefined && typeof event.eventId !== 'string')) return null;
  if (!Array.isArray(value.answers) || !value.answers.every((a) => isPlainObject(a) && typeof a.node === 'string' && typeof a.question === 'string' && typeof a.text === 'string' && (a.choice === undefined || typeof a.choice === 'string') && (a.selected === undefined || stringList(a.selected)))) return null;
  if (value.aiQuestion !== undefined && (typeof value.aiQuestion!=='string' || value.aiQuestion.length>1200)) return null;
  if (typeof value.input !== 'string' || typeof value.question !== 'string' || !stringList(value.selected) || !stringList(value.suggested)) return null;
  return value as unknown as GuideDraft;
}
