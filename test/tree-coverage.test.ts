import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import structure from '../src/lib/core/tree/tree.json';
import { bandFor, branchFor, nextPrompt, treeTurns, type Band, type TreeAnswer, type TreeContext, type TreePrompt } from '../src/lib/core/tree/index.js';

type CatalogueVariant = { declarations: string[]; selectors: string[]; match: Record<string, string> };
const bands: Band[] = ['b7', 'b11', 'b15', 'adult'];
const styles = ['captain', 'journal', 'worklog'];
const settings = JSON.parse(readFileSync('project.inlang/settings.json', 'utf8')) as { locales: string[] };
const tree = structure as Record<Band, { nodes: Record<string, { params: string[]; choices: string[] }>; branches: Record<string, { signal: string; nodes: string[]; wrap?: string }> }>;

function context(band: Band = 'adult', withItems = false): TreeContext {
  const items = (prefix: string) => Array.from({ length: 5 }, (_, n) => ({ id: `${prefix}${n}`, title: `${prefix} ${n}` }));
  return { band, date: '2026-10-18', hasEntriesToday: false, events: withItems ? items('event') : [], todos: withItems ? items('todo') : [], projects: withItems ? items('project') : [] };
}
function answer(prompt: TreePrompt, text = '', choice?: string): TreeAnswer {
  return { node: prompt.node, question: `Exact question ${prompt.message}`, text, ...(choice === undefined ? {} : { choice }) };
}
function session(ctx: TreeContext, openingText = '', consent?: string, finalText = '') {
  const answers: TreeAnswer[] = [];
  const prompts: TreePrompt[] = [];
  let next = nextPrompt(ctx, answers);
  while (next) {
    if (prompts.length > 30) throw new Error('Tree route did not terminate');
    prompts.push(next);
    answers.push(answer(next, prompts.length === 1 ? openingText : next.node === 'final' ? finalText : '', next.node === 'curiosityTwo' || next.node === 'learnedTwo' ? consent : undefined));
    next = nextPrompt(ctx, answers);
  }
  return { answers, prompts };
}

describe.each(settings.locales)('question tree structure and catalogue: %s', (locale) => {
  const catalogue = JSON.parse(readFileSync(`messages/${locale}.json`, 'utf8')) as Record<string, CatalogueVariant[]>;
  const signals = JSON.parse(readFileSync(`messages/${locale}/tree-signals.json`, 'utf8')) as { priority: string[]; bands: Record<Band, { branches: Record<string, { words: string[]; prefixes: string[] }> }> };

  it.each(bands)('%s has explicit, distinct, parameter-matched messages for every node and style', (band) => {
    for (const [id, node] of Object.entries(tree[band].nodes)) {
      const key = `tree.${band}.${id}.question`;
      expect(key).toMatch(/^[a-z]+(\.[a-z][A-Za-z0-9]*)+$/);
      const variants = catalogue[key];
      expect(variants, key).toHaveLength(1);
      const variant = variants![0]!;
      expect(variant.selectors, key).toEqual(['style']);
      expect([...variant.declarations].sort(), key).toEqual(['input style', ...node.params.map((param) => `input ${param}`)].sort());
      expect(Object.keys(variant.match).sort(), key).toEqual(styles.map((style) => `style=${style}`).sort());
      const texts = styles.map((style) => variant.match[`style=${style}`]!);
      expect(new Set(texts).size, key).toBe(3);
      for (const text of texts) {
        expect(text.trim().length, key).toBeGreaterThan(0);
        expect([...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort(), key).toEqual([...node.params].sort());
        expect(text, key).not.toMatch(/great job|well done|good work|worr(?:y|ies)|health|home life/i);
      }
    }
  });

  it('has per-band signals in the required priority, independent of style', () => {
    expect(signals.priority).toEqual(['difficulty', 'making', 'curiosity', 'social', 'fallback']);
    expect(Object.keys(signals.bands).sort()).toEqual([...bands].sort());
    for (const band of bands) for (const signal of signals.priority.filter((item) => item !== 'fallback')) {
      const list = signals.bands[band].branches[signal]!;
      expect(list.words.length + list.prefixes.length).toBeGreaterThan(0);
    }
  });
});

describe('offline signal matching', () => {
  it('uses priority instead of keyword order', () => {
    expect(branchFor('With friends I learned and built something, but it was HARD', 'b11')).toBe('difficulty');
    expect(branchFor('I learned with friends and made a model', 'b15')).toBe('making');
    expect(branchFor('I learned with friends', 'b7')).toBe('curiosity');
    expect(branchFor('Fun with friends', 'b7')).toBe('social');
    expect(branchFor('Just a day', 'b15')).toBe('fallback');
  });
  it('matches whole words, phrases, curly apostrophes and explicit prefixes', () => {
    expect(branchFor('hardware handmade sadder', 'b11')).toBe('fallback');
    expect(branchFor('I was CONFUSING myself', 'b11')).toBe('difficulty');
    expect(branchFor('I didn’t know that', 'b15')).toBe('curiosity');
    expect(branchFor('I found out something', 'b11')).toBe('curiosity');
    expect(branchFor('I found the way out', 'b11')).toBe('fallback');
    expect(branchFor('She was drawing', 'b7')).toBe('making');
    expect(branchFor('I couldn’t finish', 'adult')).toBe('blocker');
  });
  it('uses adult work-shaped branches and a safe locale fallback', () => {
    expect(branchFor('hard', 'adult')).toBe('blocker');
    expect(branchFor('built', 'adult')).toBe('shipped');
    expect(branchFor('learned', 'adult')).toBe('learned');
    expect(branchFor('friends', 'adult')).toBe('people');
    expect(branchFor('nothing specific', 'adult')).toBe('fallback');
    expect(branchFor('hard', 'adult', 'unshipped')).toBe('blocker');
    expect(branchFor('I am worried about my health at home', 'adult')).toBe('fallback');
  });
});

describe('tree progression', () => {
  it.each(bands)('%s rotates ordinary and connection openings deterministically by local date', (band) => {
    const openings = new Set<string>();
    const connections = new Set<string>();
    for (let day = 1; day <= 28; day++) {
      const ctx = { ...context(band), date: `2026-10-${String(day).padStart(2, '0')}` };
      const first = nextPrompt(ctx, [])!;
      expect(nextPrompt({ ...ctx }, [])).toEqual(first);
      expect(first.node).toMatch(/^opening/);
      openings.add(first.node);
      const connected = nextPrompt({ ...ctx, hasEntriesToday: true }, [])!;
      expect(connected.node).toMatch(/^connection/);
      connections.add(connected.node);
    }
    expect(openings.size).toBe(3);
    expect(connections.size).toBe(2);
  });
  it('b7 has one branch follow-up, one to-do, and final without calendar, projects or wrap', () => {
    const ctx = { ...context('b7', true), writingFor: 'Sam' };
    const { prompts } = session(ctx, 'I built a model', undefined, 'One more thing');
    expect(prompts.map((prompt) => prompt.node)).toEqual([expect.stringMatching(/^opening/), 'makingOne', 'todo:todo0', 'final']);
    expect(prompts.every((prompt) => prompt.params.subject === 'Sam')).toBe(true);
    // Core carries no user-facing word: with no one written for, the subject is left empty and the screen supplies its own word (`guidance.you`).
    expect(nextPrompt(context('b7'), [])?.params.subject).toBe('');
    expect(prompts[0]!.choices).toEqual(['making', 'playing', 'outside', 'friends', 'happy', 'sad', 'cross']);
  });
  it.each(['b11', 'b15', 'adult'] as const)('%s caps eligible items in caller order and follows all stages', (band) => {
    const { prompts } = session(context(band, true), 'hard', undefined, 'More happened');
    const branch = band === 'adult' ? 'blocker' : 'difficulty';
    const ids = prompts.map((prompt) => prompt.node);
    const followups = band === 'b11' ? [`${branch}One`, `${branch}Two`] : [`${branch}One`, `${branch}Two`, `${branch}Three`];
    expect(ids).toEqual([expect.stringMatching(/^opening/), ...followups, 'calendar:event0', 'calendar:event1', 'todo:todo0', 'todo:todo1', 'todo:todo2', 'projects', `${branch}Wrap`, 'final', 'finalFollowup']);
    expect(prompts.find((prompt) => prompt.node === 'calendar:event0')?.params).toEqual({ event: 'event 0' });
    expect(prompts.find((prompt) => prompt.node === 'todo:todo0')).toMatchObject({ params: { todo: 'todo 0' }, kind: 'todo', itemId: 'todo0', choices: ['yes', 'notYet'] });
    expect(prompts.find((prompt) => prompt.node === 'projects')).toMatchObject({ kind: 'projects', choices: ['newProject'] });
  });
  it('only an explicit yes chip unlocks the third curiosity follow-up', () => {
    for (const band of ['b15', 'adult'] as const) {
      const third = band === 'adult' ? 'learnedThree' : 'curiosityThree';
      expect(session(context(band), 'learned something', 'yes').prompts.map((prompt) => prompt.node)).toContain(third);
      expect(session(context(band), 'learned something', 'notYet').prompts.map((prompt) => prompt.node)).not.toContain(third);
      expect(session(context(band), 'learned something').prompts.map((prompt) => prompt.node)).not.toContain(third);
      const ctx = context(band);
      const first = nextPrompt(ctx, [])!;
      const answers = [answer(first, 'learned something')];
      const one = nextPrompt(ctx, answers)!;
      answers.push(answer(one));
      const two = nextPrompt(ctx, answers)!;
      answers.push(answer(two, 'yes'));
      expect(nextPrompt(ctx, answers)?.node).not.toBe(third);
    }
    expect(session(context('b11'), 'learned something', 'yes').prompts.map((prompt) => prompt.node)).not.toContain('curiosityThree');
  });

  it('qualifies calendar node identities independently of raw display-link IDs', () => {
    const raw = 'cc'.repeat(16);
    const ids = [`${'aa'.repeat(32)}:${raw}`, `${'bb'.repeat(32)}:${raw}`];
    const ctx = { ...context(), events: ids.map((id, n) => ({ id, eventId: raw, title: `Event ${n}` })) };
    const prompts = session(ctx).prompts.filter((prompt) => prompt.node.startsWith('calendar:'));
    expect(prompts.map((prompt) => prompt.node)).toEqual(ids.map((id) => `calendar:${id}`));
    expect(prompts.map((prompt) => prompt.itemId)).toEqual(ids);
  });
  it('skipping moves forward, and an empty final ends while nonblank text gets exactly one follow-up', () => {
    const ctx = context();
    const skipped = session(ctx);
    expect(skipped.prompts.map((prompt) => prompt.node)).toEqual([expect.stringMatching(/^opening/), 'fallbackOne', 'fallbackTwo', 'fallbackThree', 'fallbackWrap', 'final']);
    expect(nextPrompt(ctx, skipped.answers)).toBeNull();
    expect(session(ctx, '', undefined, '  ').prompts.at(-1)?.node).toBe('final');
    expect(session(ctx, '', undefined, 'More').prompts.at(-1)?.node).toBe('finalFollowup');
  });
  it('uses stable chip signals, independent of translated answer wording', () => {
    const ctx = context('b7');
    const first = nextPrompt(ctx, [])!;
    expect(nextPrompt(ctx, [answer(first, 'Translated chip label', 'making')])?.node).toBe('makingOne');
    expect(nextPrompt(ctx, [answer(first, 'Translated chip label', 'cross')])?.node).toBe('socialOne');
  });
  it.each(bands)('%s can reach every data node through supported session routes', (band) => {
    const reached = new Set<string>();
    for (let day = 1; day <= 12; day++) for (const connected of [false, true]) for (const signal of ['hard', 'built', 'learned', 'friends', 'nothing specific']) {
      const ctx = { ...context(band, true), date: `2026-10-${String(day).padStart(2, '0')}`, hasEntriesToday: connected };
      for (const prompt of session(ctx, signal, 'yes', 'Another thing').prompts) reached.add(prompt.node.split(':')[0]!);
    }
    expect([...reached].sort()).toEqual(Object.keys(tree[band].nodes).sort());
  });
});

describe('age bands and verbatim output', () => {
  it.each([
    [null, '2026-10-18', 'adult'], ['2018-11', '2026-10-31', 'b7'], ['2018-11', '2026-11-01', 'b11'],
    ['2014-11', '2026-10-31', 'b11'], ['2014-11', '2026-11-01', 'b15'], ['2010-11', '2026-10-31', 'b15'], ['2010-11', '2026-11-01', 'adult'],
    ['bad', '2026-10-18', 'adult'], ['2018-13', '2026-10-18', 'adult'],
  ])('bandFor(%s, %s) is %s', (birth, date, expected) => {
    expect(bandFor(birth, date!)).toBe(expected);
  });
  it('preserves displayed questions, whitespace, skipped answers and old style wording verbatim', () => {
    const answers = [{ node: 'openingOne', question: 'Captain, what happened?\n', text: '  a thing\nthen another  ' }, { node: 'makingOne', question: 'What did you make?', text: '' }];
    expect(treeTurns(answers)).toEqual([
      { from: 'fathom', text: answers[0]!.question, node: 'openingOne' }, { from: 'person', text: answers[0]!.text, node: 'openingOne' },
      { from: 'fathom', text: answers[1]!.question, node: 'makingOne' }, { from: 'person', text: '', node: 'makingOne' },
    ]);
  });
  it('splits oversized turns at storage limits without losing text or breaking surrogate pairs', () => {
    const text = 'a'.repeat(9999) + '🌱' + 'b'.repeat(10001);
    const turns = treeTurns([{ node: 'final', question: 'Question?', text }]);
    const replies = turns.filter((turn) => turn.from === 'person');
    expect(replies.length).toBe(3);
    expect(replies.map((turn) => turn.text).join('')).toBe(text);
    expect(replies.every((turn) => turn.text.length <= 10_000 && !/[\uD800-\uDBFF]$/.test(turn.text))).toBe(true);
    expect(treeTurns([])).toEqual([]);
  });
});
