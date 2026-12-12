import { isPlainObject } from '../core/facts/content';
import type { Band } from '../core/tree';
import type { Style } from '../ui/style';
import catalogue from '../../../messages/en-GB/journal-voices.json';
import { ageVoice } from './prompts/age';
import { safety } from './prompts/safety';
import { concernRule, journalTasks } from './prompts/tasks';

export type JournalTask = keyof typeof journalTasks;
export interface JournalInput {
  minor: boolean;
  band: Band;
  style: Style;
  text: string;
  turns: readonly { from: 'ai' | 'person' | 'fathom'; text: string }[];
  projects: readonly { id: string; title: string }[];
  todos: readonly { id: string; title: string }[];
  events: readonly { title: string }[];
  firstName?: string;
  age?: number;
}
export function journalPayload(task: JournalTask, input: JournalInput, model: string, anthropic: boolean) {
  const system = [
    safety[input.minor ? 'minor' : 'adult'],
    ageVoice[input.band],
    catalogue[input.style],
    journalTasks[task],
    concernRule,
  ].join('\n\n');
  const titles = (rows: JournalInput['projects']) => rows.map(({ id, title }) => ({ id, title }));
  const content = JSON.stringify({
    language: 'en-GB',
    age_band: input.band,
    ...(input.firstName ? { first_name: input.firstName } : {}),
    ...(input.age === undefined ? {} : { age: input.age }),
    text: input.text,
    turns: input.turns.map(({ from, text }) => ({ from, text })),
    projects: titles(input.projects),
    todos: titles(input.todos),
    events: input.events.map(({ title }) => ({ title })),
  });
  if (content.length > 140_000) throw new Error('Session too long');
  const user = { role: 'user', content };
  return anthropic
    ? { model, max_tokens: 2048, system, messages: [user] }
    : { model, messages: [{ role: 'system', content: system }, user] };
}
export interface JournalReply {
  say?: string;
  done?: boolean;
  title?: string;
  summary?: string;
  projects: string[];
  todos: string[];
  concern: string | null;
}
export function journalReply(task: JournalTask, text: string, context: JournalInput): JournalReply {
  const bad = (): never => {
    throw new Error('Unreadable suggestion');
  };
  if (text.length > 65536) return bad();
  const data: unknown = JSON.parse(text);
  if (!isPlainObject(data)) return bad();
  const bounded = (s: unknown, n: number) => (typeof s === 'string' && s.trim() && s.length <= n ? s.trim() : bad());
  function ids(values: unknown, rows: JournalInput['projects']) {
    if (!Array.isArray(values) || values.length > 100 || !values.every((v) => typeof v === 'string')) return bad();
    const allowed = new Set(rows.map((r) => r.id));
    return [...new Set<string>(values.filter((v) => allowed.has(v)))];
  }
  const concern = data.concern === null ? null : isPlainObject(data.concern) ? bounded(data.concern.note, 500) : bad();
  const suggestions = {
    projects: ids(data.suggest_links, context.projects),
    todos: ids(data.suggest_ticks, context.todos),
    concern: context.minor ? concern : null,
  };
  if (task === 'entry_wrap')
    return { ...suggestions, title: bounded(data.title, 80), summary: bounded(data.summary, 2000) };
  if (typeof data.done !== 'boolean') return bad();
  return { ...suggestions, say: bounded(data.say, 1200), done: data.done };
}
