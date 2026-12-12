import structure from './tree.json';
import enGBSignals from '../../../../messages/en-GB/tree-signals.json';

export type Band = 'b7' | 'b11' | 'b15' | 'adult';
export type Branch = 'difficulty' | 'making' | 'curiosity' | 'social' | 'fallback' | 'blocker' | 'shipped' | 'learned' | 'people';
export type TreeContext = {
  band: Band;
  /** A local YYYY-MM-DD date, supplied by the caller; the engine never reads a clock. */
  date: string;
  hasEntriesToday: boolean;
  /** Eligible, already sorted items. The tree caps their count without changing their order. */
  /** id is the vault-qualified prompt identity; eventId is the raw storage id
   * retained in entry.event_ids. Optional for old frozen drafts. */
  events: { id: string; title: string; eventId?: string }[];
  todos: { id: string; title: string }[];
  projects: { id: string; title: string }[];
  /** For a guardian writing on a young child's behalf. */
  writingFor?: string;
};
export type TreeAnswer = { node: string; question: string; text: string; choice?: string; selected?: string[] };
export type TreePrompt = {
  node: string;
  message: string;
  params: Record<string, string>;
  kind: 'text' | 'todo' | 'projects';
  choices: string[];
  itemId?: string;
};

type Node = { kind: TreePrompt['kind']; params: string[]; choices: string[]; onlyAfter?: { node: string; choice: string } };
type BandTree = {
  stages: string[];
  openings: string[];
  connections: string[];
  branches: Record<string, { signal: string; nodes: string[]; wrap?: string }>;
  calendarLimit: number;
  todoLimit: number;
  final: string;
  finalFollowup: string | null;
  nodes: Record<string, Node>;
};
type Signals = { priority: string[]; bands: Record<Band, { branches: Record<string, { words: string[]; prefixes: string[] }> }> };
const trees = structure as Record<Band, BandTree>;
const signalsByLocale: Record<string, Signals> = { 'en-GB': enGBSignals };

function tokens(text: string): string[] {
  return text.normalize('NFKC').toLowerCase().replaceAll('’', "'").match(/[\p{L}\p{N}]+(?:'[\p{L}\p{N}]+)*/gu) ?? [];
}

function includesPhrase(haystack: string[], phrase: string): boolean {
  const needle = tokens(phrase);
  return needle.length > 0 && haystack.some((_, start) => needle.every((word, offset) => haystack[start + offset] === word));
}

/** Whole words/phrases and explicit word starts, in the locale's declared priority order. */
export function branchFor(text: string, band: Band, locale = 'en-GB'): Branch {
  const signals: Signals = signalsByLocale[locale] ?? enGBSignals;
  const words = tokens(text);
  const branches = trees[band].branches;
  for (const signal of signals.priority) {
    const list = signals.bands[band].branches[signal];
    if (signal !== 'fallback' && (!list || !(list.words.some((phrase) => includesPhrase(words, phrase)) || list.prefixes.some((prefix) => words.some((word) => word.startsWith(prefix)))))) continue;
    return (Object.entries(branches).find(([, branch]) => branch.signal === signal)?.[0] ?? 'fallback') as Branch;
  }
  return 'fallback';
}

/** Age changes on the first of the birth month; no timezone, runtime date or birth day is involved. */
export function bandFor(birth: string | null, date: string): Band {
  if (birth === null || !/^\d{4}-(?:0[1-9]|1[0-2])$/.test(birth) || !/^\d{4}-(?:0[1-9]|1[0-2])-\d{2}$/.test(date)) return 'adult';
  const age = Number(date.slice(0, 4)) - Number(birth.slice(0, 4)) - (date.slice(5, 7) < birth.slice(5, 7) ? 1 : 0);
  return age <= 7 ? 'b7' : age <= 11 ? 'b11' : age <= 15 ? 'b15' : 'adult';
}

function dayIndex(date: string, count: number): number {
  // Hash the local date string directly, so every device selects the same opening.
  let seed = 0;
  for (const character of date) seed = (Math.imul(seed, 31) + character.charCodeAt(0)) >>> 0;
  return seed % count;
}

function prompt(context: TreeContext, id: string, values: Record<string, string> = {}, itemId?: string): TreePrompt {
  const node = trees[context.band].nodes[id]!;
  const params: Record<string, string> = {};
  // Core carries no user-facing words: with no one written for, `subject` is empty and the screen supplies its word for "you" (ui/log/guidance.ts).
  for (const key of node.params) params[key] = key === 'subject' ? context.writingFor || '' : values[key] ?? '';
  return {
    node: itemId === undefined ? id : `${id}:${itemId}`,
    message: `tree.${context.band}.${id}.question`,
    params,
    kind: node.kind,
    choices: [...node.choices],
    ...(itemId === undefined ? {} : { itemId }),
  };
}

/** Replays the data-defined route and returns its first unanswered prompt. Empty answers count as skips. */
export function nextPrompt(context: TreeContext, answers: readonly TreeAnswer[]): TreePrompt | null {
  const tree = trees[context.band];
  const openings = context.hasEntriesToday ? tree.connections : tree.openings;
  const opening = openings[dayIndex(context.date, openings.length)]!;
  const openingAnswer = answers.find((answer) => answer.node === opening);
  // Chips are stable signal IDs, independent of the displayed language or style.
  const branch = tree.branches[branchFor(openingAnswer?.choice ?? openingAnswer?.text ?? '', context.band)]!;
  const answered = new Set(answers.map((answer) => answer.node));
  const pending = (value: TreePrompt) => answered.has(value.node) ? null : value;

  for (const stage of tree.stages) {
    if (stage === 'opening') {
      const next = pending(prompt(context, opening));
      if (next) return next;
    } else if (stage === 'branch') {
      for (const id of branch.nodes) {
        const gate = tree.nodes[id]?.onlyAfter;
        if (gate && !answers.some((answer) => answer.node === gate.node && answer.choice === gate.choice)) continue;
        const next = pending(prompt(context, id));
        if (next) return next;
      }
    } else if (stage === 'calendar') {
      for (const item of context.events.slice(0, tree.calendarLimit)) {
        const next = pending(prompt(context, 'calendar', { event: item.title }, item.id));
        if (next) return next;
      }
    } else if (stage === 'todos') {
      for (const item of context.todos.slice(0, tree.todoLimit)) {
        const next = pending(prompt(context, 'todo', { todo: item.title }, item.id));
        if (next) return next;
      }
    } else if (stage === 'projects' && context.projects.length > 0) {
      const next = pending(prompt(context, 'projects'));
      if (next) return next;
    } else if (stage === 'wrap' && branch.wrap) {
      const next = pending(prompt(context, branch.wrap));
      if (next) return next;
    } else if (stage === 'final') {
      const next = pending(prompt(context, tree.final));
      if (next) return next;
      if (tree.finalFollowup && answers.some((answer) => answer.node === tree.final && answer.text.trim().length > 0)) {
        const followup = pending(prompt(context, tree.finalFollowup));
        if (followup) return followup;
      }
    }
  }
  return null;
}

/** Exact displayed questions and verbatim answers; no synthesis, trimming, grading or rewriting. */
export function treeTurns(answers: readonly TreeAnswer[]): { from: 'fathom' | 'person'; text: string; node?: string }[] {
  const turns: { from: 'fathom' | 'person'; text: string; node?: string }[] = [];
  for (const answer of answers) {
    for (const from of ['fathom', 'person'] as const) {
      const text = from === 'fathom' ? answer.question : answer.text;
      // Facts permit at most 10,000 UTF-16 code units per turn. Split without losing
      // any characters (including surrogate pairs); the save layer enforces the total turn limit.
      let start = 0;
      do {
        let end = Math.min(start + 10_000, text.length);
        if (end < text.length && /[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end--;
        turns.push({ from, text: text.slice(start, end), node: answer.node });
        start = end;
      } while (start < text.length);
    }
  }
  return turns;
}
