import { describe, expect, it } from 'vitest';
import type { FactContent } from './content';
import { mediaRefs, mediaRefSizes } from './media';

const H1 = 'a1'.repeat(32);
const H2 = 'b2'.repeat(32);
const H3 = 'c3'.repeat(32);

const content = (set?: Record<string, unknown>): FactContent => ({ v: 1, l: '1', type: 'entry', item: '20'.repeat(16), op: 'create', ...(set === undefined ? {} : { set }) });

describe('mediaRefs (spec 07 §4-5)', () => {
  it('reads the sha256 of each media entry and of its nested poster, unique, in order', () => {
    const c = content({ media: [{ media_id: 'm1', type: 'video', sha256: H1, poster: { type: 'photo', sha256: H2 } }, { media_id: 'm2', type: 'photo', sha256: H3 }, { sha256: H1 }] });
    expect(mediaRefs(c)).toEqual([H1, H2, H3]);
  });

  it('is empty when there is no set, no media, or media is not an array', () => {
    expect(mediaRefs(content())).toEqual([]);
    expect(mediaRefs(content({ text: 'x' }))).toEqual([]);
    expect(mediaRefs(content({ media: 'nope' }))).toEqual([]);
    expect(mediaRefs(content({ media: { sha256: H1 } }))).toEqual([]);
  });

  it('reads media only from an entry fact: any other type names no blob (spec 06 §4)', () => {
    const set = { media: [{ media_id: 'm1', type: 'photo', sha256: H1 }] };
    for (const type of ['family', 'note', 'purge', 'vault.config', 'entry.concern'] as const) {
      expect(mediaRefs({ ...content(set), type } as unknown as FactContent)).toEqual([]);
    }
    expect(mediaRefs(content(set))).toEqual([H1]);
  });

  it('is total: odd entries and odd poster shapes are skipped, never thrown on', () => {
    const c = content({ media: [null, 7, 'x', [], [H1], { sha256: 5 }, { sha256: null }, { sha256: H1, poster: 'p' }, { poster: [{ sha256: H2 }] }, { poster: { poster: { sha256: H3 } } }] });
    expect(mediaRefs(c)).toEqual([H1, H3]);
    expect(mediaRefs(null as unknown as FactContent)).toEqual([]);
    expect(mediaRefs({} as FactContent)).toEqual([]);
    const hostile = content({ media: [new Proxy({}, { get: () => { throw new Error('boom'); } })] });
    expect(() => mediaRefs(hostile)).not.toThrow();
    expect(mediaRefs(hostile)).toEqual([]);
  });

  it('returns lowercase 64-hex only: wrong length and non-hex are dropped, uppercase is lowercased', () => {
    const c = content({ media: [{ sha256: H1.slice(1) }, { sha256: H1 + 'a' }, { sha256: 'zz'.repeat(32) }, { sha256: '' }, { sha256: H2.toUpperCase() }] });
    expect(mediaRefs(c)).toEqual([H2]);
    for (const h of mediaRefs(c)) expect(h).toMatch(/^[0-9a-f]{64}$/);
  });

  it('does not recurse forever on a deeply nested poster chain', () => {
    let ref: Record<string, unknown> = { sha256: H3 };
    for (let i = 0; i < 1000; i++) ref = { poster: ref };
    expect(mediaRefs(content({ media: [ref] }))).toEqual([]);
  });
});

describe('mediaRefSizes (spec 06 §4, 05 §6)', () => {
  it('lists each blob once with the ciphertext length its reference declares, posters included', () => {
    const c = content({ media: [{ type: 'video', sha256: H1, size: 90, poster: { type: 'photo', sha256: H2, size: 7 } }, { type: 'photo', sha256: H3, size: 12 }, { sha256: H1, size: 91 }] });
    expect(mediaRefSizes(c)).toEqual([{ sha256: H1, size: 90 }, { sha256: H2, size: 7 }, { sha256: H3, size: 12 }]);
  });
  it('leaves out a reference with no usable size, and reads only an entry', () => {
    const c = content({ media: [{ sha256: H1 }, { sha256: H2, size: 0 }, { sha256: H3, size: 1.5 }, { sha256: 'a1'.repeat(32).toUpperCase(), size: 5 }] });
    expect(mediaRefSizes(c)).toEqual([{ sha256: H1, size: 5 }]);
    expect(mediaRefSizes({ ...content({ media: [{ sha256: H1, size: 5 }] }), type: 'family' } as unknown as FactContent)).toEqual([]);
    expect(mediaRefSizes(content())).toEqual([]);
  });
});
