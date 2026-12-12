import { describe, expect, it } from 'vitest';
import type { FactContent } from './content';
import { type Authorise, type FoldInput, foldItem as ordinaryFoldItem } from './fold';
import { traceFoldItem } from './fold-history';

const ITEM = 'aa'.repeat(16);
const allow: Authorise = () => ({ ok: true });

function fact(id: string, l: string, op: FactContent['op'], set?: Record<string, unknown>, author = 'dev-a'): FoldInput {
  const content: FactContent = { v: 1, l, type: 'todo', item: ITEM, op };
  if (set) content.set = set;
  return { id, author, content };
}

const folds = [['ordinary', ordinaryFoldItem], ['history', (facts: readonly FoldInput[], auth: Authorise) => traceFoldItem(facts, auth, () => {}, () => {})]] as const;

describe.each(folds)('%s foldItem', (_name, foldItem) => {
  it('builds state from create and edits in l order, whatever the input order', () => {
    const facts = [
      fact('f3', '3', 'edit', { title: 'Final' }),
      fact('f1', '1', 'create', { title: 'First', notes: 'n' }),
      fact('f2', '2', 'edit', { notes: null }),
    ];
    const { state, refused } = foldItem(facts, allow);
    expect(refused).toEqual([]);
    expect(state?.fields).toEqual({ title: 'Final' });
    expect(state?.createDevices).toEqual(['dev-a']);
    expect(state?.creatorFactId).toBe('f1');
    expect(state?.factIds).toEqual(['f1', 'f2', 'f3']);
    expect(state?.lastL).toBe('3');
  });

  it('breaks l ties by event id', () => {
    const facts = [fact('b', '2', 'edit', { title: 'B' }), fact('a', '2', 'edit', { title: 'A' }), fact('c', '1', 'create', { title: '' })];
    expect(foldItem(facts, allow).state?.fields.title).toBe('B');
  });

  it('edit before create is held, then applies', () => {
    const edit = fact('e', '5', 'edit', { title: 'Later' });
    const first = foldItem([edit], allow);
    expect(first.state).toBeNull();
    expect(first.held).toEqual([{ id: 'e', reason: 'no-create' }]);
    expect(first.refused).toEqual([]);
    const create = fact('c', '1', 'create', { title: 'Start' });
    expect(foldItem([edit, create], allow).state?.fields.title).toBe('Later');
  });

  it('a later create replaces all fields; createDevices keeps every accepted create author, deduped', () => {
    const facts = [
      fact('c1', '1', 'create', { title: 'Old', notes: 'x' }, 'dev-a'),
      fact('c2', '2', 'create', { title: 'Re-issued' }, 'dev-b'),
    ];
    const s = foldItem(facts, allow).state!;
    expect(s.fields).toEqual({ title: 'Re-issued' });
    expect(s.createDevices).toEqual(['dev-a', 'dev-b']);
    expect(s.creatorFactId).toBe('c1');
    const again = foldItem([...facts, fact('c3', '3', 'create', { title: 'Third' }, 'dev-a')], allow).state!;
    expect(again.createDevices).toEqual(['dev-a', 'dev-b']);
  });

  it('a refused create does not add its author to createDevices', () => {
    const auth: Authorise = (f) => (f.author === 'dev-x' ? { ok: false, reason: 'no' } : { ok: true });
    const s = foldItem([fact('c1', '1', 'create', {}, 'dev-a'), fact('c2', '2', 'create', {}, 'dev-x')], auth).state!;
    expect(s.createDevices).toEqual(['dev-a']);
  });

  it('a replace leaves done and doneCites as they were', () => {
    const cite = 'bb'.repeat(16);
    const tick: FoldInput = { id: 't', author: 'dev-a', content: { v: 1, l: '2', type: 'todo', item: ITEM, op: 'tick', cites: [cite] } };
    const s = foldItem([fact('c1', '1', 'create', { title: 'a' }), tick, fact('c2', '3', 'create', { title: 'b' })], allow).state!;
    expect(s.fields).toEqual({ title: 'b' });
    expect(s.done).toBe(true);
    expect(s.doneCites).toEqual([cite]);
  });

  it('folds a fact id once: duplicates are dropped silently, not refused', () => {
    const c = fact('c', '1', 'create', { title: 'x' });
    const r = foldItem([c, { ...c }, fact('e', '2', 'edit', { n: 1 }), fact('e', '2', 'edit', { n: 1 })], allow);
    expect(r.refused).toEqual([]);
    expect(r.held).toEqual([]);
    expect(r.ignored).toEqual([]);
    expect(r.state?.factIds).toEqual(['c', 'e']);
    expect(r.state?.createDevices).toEqual(['dev-a']);
  });

  it('passes replace to authorise and refuses when it says no', () => {
    const seen: string[] = [];
    const auth: Authorise = (f, op) => {
      seen.push(op);
      return op === 'replace' ? { ok: false, reason: 'not allowed' } : { ok: true };
    };
    const facts = [fact('c1', '1', 'create', { title: 'Old' }), fact('c2', '2', 'create', { title: 'New' })];
    const r = foldItem(facts, auth);
    // Two pre-pass create checks (spec 06 §3), then the fold's own create and replace.
    expect(seen).toEqual(['create', 'create', 'create', 'replace']);
    expect(r.state?.fields.title).toBe('Old');
    expect(r.refused).toEqual([{ id: 'c2', reason: 'not allowed' }]);
  });

  it('a tombstone ends the item and later facts are ignored', () => {
    const facts = [fact('c', '1', 'create', { title: 'x' }), fact('t', '2', 'tombstone'), fact('e', '3', 'edit', { title: 'y' })];
    const r = foldItem(facts, allow);
    expect(r.state?.tombstoned).toBe(true);
    expect(r.state?.fields.title).toBe('x');
    expect(r.ignored).toEqual(['e']);
  });

  it('tick and untick: the later wins and cites are kept', () => {
    const tick: FoldInput = { id: 't1', author: 'dev-a', content: { v: 1, l: '2', type: 'todo', item: ITEM, op: 'tick', cites: ['bb'.repeat(16)] } };
    const untick: FoldInput = { id: 't2', author: 'dev-a', content: { v: 1, l: '3', type: 'todo', item: ITEM, op: 'untick' } };
    const create = fact('c', '1', 'create', { title: 'x' });
    expect(foldItem([create, tick], allow).state).toMatchObject({ done: true, doneCites: ['bb'.repeat(16)] });
    expect(foldItem([untick, create, tick], allow).state?.done).toBe(false);
  });

  it('refuses facts for a different item or type', () => {
    const create = fact('c', '1', 'create', { title: 'x' });
    const other: FoldInput = { id: 'o', author: 'dev-a', content: { ...create.content, l: '2', op: 'edit', type: 'entry', set: {} } };
    const r = foldItem([create, other], allow);
    expect(r.held).toEqual([{ id: 'o', reason: 'type-mismatch' }]);
    expect(r.refused).toEqual([]);
  });

  it('refuses a fact for a different item id of the same type', () => {
    const create = fact('c', '1', 'create', { title: 'x' });
    const other: FoldInput = { id: 'o', author: 'dev-a', content: { ...create.content, l: '2', op: 'edit', item: 'bb'.repeat(16), set: { title: 'y' } } };
    const r = foldItem([create, other], allow);
    expect(r.held).toEqual([{ id: 'o', reason: 'type-mismatch' }]);
    expect(r.refused).toEqual([]);
    expect(r.state?.fields).toEqual({ title: 'x' });
  });

  it('a __proto__ key in set becomes an own field and never changes the prototype', () => {
    const set = JSON.parse('{"__proto__":{"polluted":true},"title":"x"}') as Record<string, unknown>;
    const edit = JSON.parse('{"__proto__":{"also":1}}') as Record<string, unknown>;
    const s = foldItem([fact('c', '1', 'create', set), fact('e', '2', 'edit', edit)], allow).state!;
    expect(Object.getPrototypeOf(s.fields)).toBe(Object.prototype);
    expect(Object.hasOwn(s.fields, '__proto__')).toBe(true);
    expect((s.fields as { polluted?: unknown }).polluted).toBeUndefined();
    expect(Object.keys(s.fields).sort()).toEqual(['__proto__', 'title']);
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
    // null clears it
    const cleared = foldItem([fact('c', '1', 'create', set), fact('e', '2', 'edit', JSON.parse('{"__proto__":null}'))], allow).state!;
    expect(Object.keys(cleared.fields)).toEqual(['title']);
  });

  it('does not mutate its input or share arrays with it', () => {
    const cites = ['bb'.repeat(16)];
    const tick: FoldInput = { id: 't', author: 'dev-a', content: { v: 1, l: '2', type: 'todo', item: ITEM, op: 'tick', cites } };
    const facts = [tick, fact('c', '1', 'create', { title: 'x' })];
    const s = foldItem(facts, allow).state!;
    expect(facts.map((f) => f.id)).toEqual(['t', 'c']);
    expect(s.doneCites).toEqual(cites);
    expect(s.doneCites).not.toBe(cites);
  });

  it('passes the original fact and the prior state to authorise', () => {
    const calls: { id: string; op: string; had: boolean }[] = [];
    const auth: Authorise = (f, op, st) => {
      calls.push({ id: f.id, op, had: st !== null });
      expect(Object.keys(f).sort()).toEqual(['author', 'content', 'id']);
      return { ok: true };
    };
    foldItem([fact('e', '2', 'edit', { a: 1 }), fact('c', '1', 'create', {})], auth);
    expect(calls).toEqual([
      { id: 'c', op: 'create', had: false }, // pre-pass over the creates (spec 06 §3)
      { id: 'c', op: 'create', had: false },
      { id: 'e', op: 'edit', had: true },
    ]);
  });

  it('refused facts do not enter factIds or move lastL', () => {
    const auth: Authorise = (f) => (f.id === 'x' ? { ok: false, reason: 'no' } : { ok: true });
    const s = foldItem([fact('c', '1', 'create', {}), fact('x', '9', 'edit', { a: 1 })], auth).state!;
    expect(s.factIds).toEqual(['c']);
    expect(s.lastL).toBe('1');
  });

  it('pre-pass ignores creates the authorise function refuses', () => {
    const ITEM = 'cd'.repeat(16);
    const create = (id: string, l: string, author: string): FoldInput => ({
      id, author, content: { v: 1, l, type: 'todo', item: ITEM, op: 'create', set: { title: id } },
    });
    const auth: Authorise = (f, op) => (op === 'create' && f.author === 'bad' ? { ok: false, reason: 'no' } : { ok: true });
    const r = foldItem([create('a', '2', 'good'), create('b', '1', 'bad')], auth);
    expect(r.state?.createDevices).toEqual(['good']);
  });
});

function* permutations<T>(xs: readonly T[]): Generator<T[]> {
  if (xs.length <= 1) {
    yield [...xs];
    return;
  }
  for (let i = 0; i < xs.length; i++) {
    const rest = [...xs.slice(0, i), ...xs.slice(i + 1)];
    for (const p of permutations(rest)) yield [xs[i]!, ...p];
  }
}

describe.each(folds)('%s foldItem is independent of input order', (_name, foldItem) => {
  const tickOf = (id: string, l: string, op: 'tick' | 'untick', author = 'dev-a'): FoldInput => ({
    id, author, content: { v: 1, l, type: 'todo', item: ITEM, op },
  });
  const auth: Authorise = (f) => (f.author === 'dev-bad' ? { ok: false, reason: 'no' } : { ok: true });

  function everyOrderAgrees(facts: FoldInput[]): ReturnType<typeof foldItem> {
    const baseline = foldItem(facts, auth);
    let n = 0;
    for (const p of permutations(facts)) {
      expect(foldItem(p, auth)).toEqual(baseline);
      n++;
    }
    expect(n).toBe(720);
    return baseline;
  }

  it('create, replace, edit with a null, tick, untick and a refused fact: all 720 orders agree', () => {
    const r = everyOrderAgrees([
      fact('f1', '1', 'create', { title: 'a', notes: 'n' }, 'dev-a'),
      fact('f2', '2', 'create', { title: 'b', notes: 'm' }, 'dev-b'),
      fact('f3', '3', 'edit', { notes: null }),
      tickOf('f4', '4', 'tick'),
      tickOf('f5', '5', 'untick'),
      fact('f6', '6', 'edit', { title: 'evil' }, 'dev-bad'),
    ]);
    expect(r.state).toMatchObject({ fields: { title: 'b' }, done: false, createDevices: ['dev-a', 'dev-b'] });
    expect(r.refused).toEqual([{ id: 'f6', reason: 'no' }]);
  });

  it('held and ignored facts agree in every order too', () => {
    const wrongType: FoldInput = { id: 'f2', author: 'dev-a', content: { v: 1, l: '2', type: 'entry', item: ITEM, op: 'edit', set: {} } };
    const r = everyOrderAgrees([
      fact('f1', '1', 'create', { title: 'a' }),
      wrongType,
      fact('f3', '3', 'edit', { n: 1 }),
      fact('f4', '4', 'tombstone'),
      fact('f5', '5', 'edit', { n: 2 }),
      fact('f6', '6', 'edit', { n: 3 }),
    ]);
    expect(r.held).toEqual([{ id: 'f2', reason: 'type-mismatch' }]);
    expect(r.ignored).toEqual(['f5', 'f6']);
    expect(r.state?.fields).toEqual({ title: 'a', n: 1 });
  });
});
