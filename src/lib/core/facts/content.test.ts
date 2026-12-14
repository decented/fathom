import { describe, expect, it } from 'vitest';
import { MAX_CONTENT_CHARS, MAX_SET_DEPTH, parseFactContent, peekFactVersion, serializeFactContent } from './content';
import { FACT_TYPES, isFactType, opsFor } from './types';

const ITEM = 'cd'.repeat(16);

function json(o: unknown): string {
  return JSON.stringify(o);
}

describe('registry', () => {
  it('lists every fact type from spec 06 §4', () => {
    expect(Object.keys(FACT_TYPES).sort()).toEqual(
      [
        'adult.nudge', 'batch', 'cal.calendar', 'cal.event', 'cal.override', 'cal.share', 'child.policy', 'connection', 'device', 'device.session', 'entry', 'entry.concern',
        'family', 'habit', 'habit.check', 'plan.block', 'portfolio', 'project', 'purge', 'settings', 'timestamp', 'todo', 'vault.config',
      ].sort(),
    );
    expect(isFactType('cal.event')).toBe(true);
    expect(opsFor('cal.event')).toEqual(['create', 'edit', 'tombstone']);
    expect(opsFor('cal.override')).toEqual(['create', 'edit', 'tombstone']);
    expect(opsFor('cal.calendar')).toEqual(['create', 'edit', 'tombstone']);
    expect(opsFor('todo')).toContain('tick');
    expect(opsFor('entry')).not.toContain('tick');
  });
});

describe('parseFactContent', () => {
  const good = { v: 1, l: '42', type: 'todo', item: ITEM, op: 'edit', set: { title: 'x', notes: null } };

  it('accepts a well-formed fact and round-trips it', () => {
    const parsed = parseFactContent(json(good));
    expect(parsed).toEqual(good);
    expect(parseFactContent(serializeFactContent(parsed!))).toEqual(good);
  });

  it('round-trips a tick with `at`, and refuses an `at` that is not a number', () => {
    const tick = { v: 1, l: '9', type: 'todo', item: ITEM, op: 'tick', at: 1_600_000_000 };
    expect(parseFactContent(json(tick))).toEqual(tick);
    expect(parseFactContent(serializeFactContent(parseFactContent(json(tick))!))).toEqual(tick);
    expect(parseFactContent(json({ ...tick, at: '1600000000' }))).toBeNull();
  });

  it('accepts tick with cites and no set', () => {
    const tick = { v: 1, l: '9', type: 'todo', item: ITEM, op: 'tick', cites: ['ef'.repeat(16)] };
    expect(parseFactContent(json(tick))).toEqual(tick);
  });

  it('returns null for anything malformed, never throws', () => {
    const bad: unknown[] = [
      'not json',
      json(null),
      json([]),
      json({ ...good, v: 2 }),
      json({ ...good, l: 42 }),
      json({ ...good, l: '01' }),
      json({ ...good, type: 'cal.future' }),
      json({ ...good, item: ITEM.toUpperCase() }),
      json({ ...good, op: 'tick', type: 'entry' }),
      json({ ...good, op: 'create', set: undefined }),
      json({ ...good, set: [] }),
      json({ ...good, cites: ['nothex'] }),
      json({ ...good, type: '__proto__' }),
      json({ ...good, type: 'constructor' }),
      '5',
      '"x"',
      'true',
      json({ ...good, cites: 'ef' }),
      json({ ...good, cites: {} }),
      json({ ...good, set: null }),
    ];
    for (const b of bad) expect(parseFactContent(b as string)).toBeNull();
  });

  it('returns null for non-string input', () => {
    for (const x of [undefined, null, 5, {}, [json(good)]]) expect(parseFactContent(x as unknown as string)).toBeNull();
  });

  it('ignores unknown top-level fields', () => {
    expect(parseFactContent(json({ ...good, extra: true }))).toEqual(good);
  });
});

describe('parseFactContent bounds and guards', () => {
  const base = { v: 1, l: '1', type: 'todo', item: ITEM, op: 'edit' };
  // `set` itself is level 1, so nested(n) has n levels of nesting.
  const nested = (n: number): unknown => {
    let o: unknown = { leaf: 1 };
    for (let i = 1; i < n; i++) o = { a: o };
    return o;
  };

  it('accepts nesting at the depth limit and refuses one level deeper', () => {
    expect(MAX_SET_DEPTH).toBe(16);
    expect(parseFactContent(json({ ...base, set: nested(16) }))).not.toBeNull();
    expect(parseFactContent(json({ ...base, set: nested(17) }))).toBeNull();
  });

  it('counts array nesting too', () => {
    let a: unknown = [1];
    for (let i = 1; i < 16; i++) a = [a];
    expect(parseFactContent(json({ ...base, set: { k: a } }))).toBeNull(); // 1 + 16 levels
    expect(parseFactContent(json({ ...base, set: { k: [[1]] } }))).not.toBeNull();
  });

  it('refuses very deep nesting without throwing', () => {
    const within = '{"v":1,"l":"1","type":"todo","item":"' + ITEM + '","op":"edit","set":{"a":' +
      '['.repeat(100_000) + ']'.repeat(100_000) + '}}';
    expect(within.length).toBeLessThanOrEqual(MAX_CONTENT_CHARS);
    expect(parseFactContent(within)).toBeNull();
    const huge = '['.repeat(200_000) + ']'.repeat(200_000);
    expect(parseFactContent(huge)).toBeNull();
  });

  it('refuses text over the size limit', () => {
    const pad = 'x'.repeat(MAX_CONTENT_CHARS);
    expect(parseFactContent(json({ ...base, set: { pad } }))).toBeNull();
  });

  it('refuses an own __proto__ key anywhere in set', () => {
    expect(parseFactContent('{"v":1,"l":"1","type":"todo","item":"' + ITEM + '","op":"edit","set":{"a":{"__proto__":{"x":1}}}}')).toBeNull();
    expect(parseFactContent('{"v":1,"l":"1","type":"todo","item":"' + ITEM + '","op":"edit","set":{"__proto__":1}}')).toBeNull();
    expect(parseFactContent('{"v":1,"l":"1","type":"todo","item":"' + ITEM + '","op":"edit","set":{"a":[{"__proto__":1}]}}')).toBeNull();
  });

  it('a parsed fact always re-serialises without throwing', () => {
    const p = parseFactContent(json({ ...base, set: nested(16) }));
    expect(p).not.toBeNull();
    expect(() => serializeFactContent(p!)).not.toThrow();
  });
});

describe('parseFactContent misc', () => {
  it('accepts tombstone without set', () => {
    const t = { v: 1, l: '3', type: 'todo', item: ITEM, op: 'tombstone' };
    expect(parseFactContent(json(t))).toEqual(t);
  });

  it('accepts l of 78 digits and refuses 79', () => {
    const f = (l: string) => json({ v: 1, l, type: 'todo', item: ITEM, op: 'tombstone' });
    expect(parseFactContent(f('9'.repeat(78)))).not.toBeNull();
    expect(parseFactContent(f('9'.repeat(79)))).toBeNull();
  });

  it('serialises with exactly the documented key order', () => {
    const c = parseFactContent(json({ set: { b: 1, a: 2 }, op: 'edit', item: ITEM, type: 'todo', l: '5', v: 1 }));
    expect(serializeFactContent(c!)).toBe(
      `{"v":1,"l":"5","type":"todo","item":"${ITEM}","op":"edit","set":{"b":1,"a":2}}`,
    );
  });
});

describe('peekFactVersion', () => {
  it('returns newer versions and null otherwise', () => {
    expect(peekFactVersion('{"v":2,"anything":true}')).toBe(2);
    expect(peekFactVersion('{"v":7}')).toBe(7);
    expect(peekFactVersion('{"v":1,"l":"1"}')).toBeNull();
    expect(peekFactVersion('garbage')).toBeNull();
    expect(peekFactVersion('{"v":"2"}')).toBeNull();
    expect(peekFactVersion('[]')).toBeNull();
    expect(peekFactVersion('{"v":1e400}')).toBeNull();
    expect(peekFactVersion('{"v":9007199254740993}')).toBeNull();
    expect(peekFactVersion('{"v":2.5}')).toBeNull();
    expect(peekFactVersion('x'.repeat(MAX_CONTENT_CHARS + 1))).toBeNull();
  });

  it('is total over non-string input', () => {
    for (const x of [undefined, null, 5, {}, ['{"v":2}']]) expect(peekFactVersion(x as unknown as string)).toBeNull();
  });
});
