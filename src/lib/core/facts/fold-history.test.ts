import { describe, expect, it, vi } from 'vitest';
import { OpeningScope } from '../opening';
import type { FactContent } from './content';
import { foldItem, type Authorise, type FoldInput } from './fold';
import { traceFoldItem, type FoldTransition } from './fold-history';

const ITEM = 'ab'.repeat(16);
function fact(id: string, l: string, op: FactContent['op'], set?: Record<string, unknown>, author = 'device'): FoldInput {
  return { id, author, content: { v: 1, type: 'vault.config', item: ITEM, l, op, ...(set === undefined ? {} : { set }) } };
}
const allow: Authorise = () => ({ ok: true });

describe('canonical owned fold history', () => {
  it('preserves complete results and exact authority calls across dedup/order/replacement/refusal/tombstone cases', () => {
    const worlds = [
      [fact('edit', '2', 'edit', { roots: {} }), fact('create', '1', 'create', { roots: { first: {} } }), fact('edit', '2', 'edit', { roots: {} }),
        fact('replace', '3', 'create', { vault: 'v2' }), fact('bad', '4', 'edit', { vault: 'bad' }, 'intruder'), fact('end', '5', 'tombstone'), fact('ignored', '6', 'edit', { vault: 'after' })],
      [fact('lone', '1', 'tombstone'), fact('later', '9', 'create', { vault: 'v' }, 'later-author')],
      [fact('held', '1', 'edit', { vault: 'before-create' }), fact('create', '2', 'create', { vault: 'v' })],
      [fact('create', '1', 'create', { vault: 'v' }), fact('b', '2', 'edit', { roots: { b: {} } }), fact('a', '2', 'edit', { roots: { a: {} } })],
    ];
    for (const facts of worlds) {
      const calls = () => { const log: unknown[] = []; const auth: Authorise = (f, op, state) => {
        log.push([f.id, op, state === null ? null : JSON.parse(JSON.stringify(state))]);
        return f.author === 'intruder' || op === 'tombstone' && state?.createDevices.includes('later-author') === false
          ? { ok: false, reason: 'denied' } : { ok: true };
      }; return { log, auth }; };
      const normal = calls(), traced = calls(), observed: FoldTransition[] = [];
      const expected = foldItem(facts, normal.auth), actual = traceFoldItem(facts, traced.auth, delta => observed.push(delta), () => {});
      expect(actual).toEqual(expected); expect(traced.log).toEqual(normal.log);
      expect(observed.map(delta => delta.id)).toEqual(expected.state?.factIds ?? []);
    }
  });

  it('delivers detached frozen applied deltas while the continuing fold and original inputs retain their own objects', () => {
    const create = fact('create', '1', 'create', { vault: 'v', roots: { original: { current: true } } });
    const replace = fact('replace', '2', 'create', { vault: 'next', roots: {} });
    const observed: FoldTransition[] = [];
    const result = traceFoldItem([replace, create], allow, delta => {
      observed.push(delta);
      expect(Object.isFrozen(delta)).toBe(true); expect(Object.isFrozen(delta.set)).toBe(true);
      expect(() => { (delta.set as Record<string, unknown>).vault = 'observer'; }).toThrow(TypeError);
      if (delta.id === 'create') {
        expect(Object.isFrozen(delta.set!.roots)).toBe(true);
        expect(() => { (delta.set!.roots as Record<string, unknown>).original = {}; }).toThrow(TypeError);
      }
    }, () => {});
    expect(observed.map(delta => delta.op)).toEqual(['create', 'replace']);
    expect(result.state?.fields).toEqual({ vault: 'next', roots: {} }); expect(create.content.set!.vault).toBe('v');
    (create.content.set!.roots as Record<string, unknown>).original = { current: false };
    expect(observed[0]!.set!.roots).toEqual({ original: { current: true } });
  });

  it('never gives held/refused/duplicate/ignored facts to the observer', () => {
    const create = fact('create', '2', 'create', { vault: 'v' });
    const observe = vi.fn();
    const result = traceFoldItem([fact('held', '1', 'edit', {}), create, create, fact('bad', '3', 'edit', {}, 'intruder'),
      fact('end', '4', 'tombstone'), fact('ignored', '5', 'edit', {})], f => f.author === 'intruder' ? { ok: false, reason: 'denied' } : { ok: true }, observe, () => {});
    expect(observe.mock.calls.map(([delta]) => delta.id)).toEqual(['create', 'end']);
    expect(result).toMatchObject({ held: [{ id: 'held', reason: 'no-create' }], refused: [{ id: 'bad', reason: 'denied' }], ignored: ['ignored'] });
  });

  it('bounds each detached delta and refuses nested getters before invoking them or the observer', () => {
    const observe = vi.fn();
    expect(() => traceFoldItem([fact('big', '1', 'create', { note: 'x'.repeat(65536) })], allow, observe, () => {})).toThrow(expect.objectContaining({ reason: 'scope-too-large' }));
    expect(observe).not.toHaveBeenCalled();
    const get = vi.fn(() => ({})), roots: Record<string, unknown> = {}; Object.defineProperty(roots, 'fp', { enumerable: true, get });
    expect(() => traceFoldItem([fact('accessor', '1', 'create', { roots })], allow, observe, () => {})).toThrow(expect.objectContaining({ reason: 'invalid-local-state' }));
    expect(get).not.toHaveBeenCalled(); expect(observe).not.toHaveBeenCalled();
  });

  it('fences observer cancellation before another transition or successful history return', () => {
    const scope = new OpeningScope(), observe = vi.fn(() => scope.cancel());
    expect(() => traceFoldItem([fact('a', '1', 'create', {}), fact('b', '2', 'edit', {})], allow, observe, () => scope.check())).toThrow(expect.objectContaining({ name: 'AbortError' }));
    expect(observe).toHaveBeenCalledTimes(1);
  });
});
