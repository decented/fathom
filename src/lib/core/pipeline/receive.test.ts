import { finalizeEvent } from 'nostr-tools/pure';
import { describe, expect, it } from 'vitest';
import { type VerifyCache } from '../events/event';
import { newDeviceKey, signFactEvent } from '../events/fact-event';
import { MAX_CONTENT_CHARS } from '../facts/content';
import { insecureSeededRng, type SignedEvent } from '../ports';
import { admit, STORED_KINDS } from './receive';

const key = newDeviceKey(insecureSeededRng('receive-test'));
const other = newDeviceKey(insecureSeededRng('receive-test-other'));
const mum = newDeviceKey(insecureSeededRng('receive-test-mum')).pubkey;
const tierId = 'ab'.repeat(16);

const fact = (counter: number, content = 'hello'): SignedEvent => signFactEvent({ key, tierId, counter, content, createdAt: 5 });
const wrap = (to: string[], ephemeral = other): SignedEvent => finalizeEvent({ kind: 1059, created_at: 5, tags: to.map((p) => ['p', p]), content: 'x' }, ephemeral.secretKey);
const ctx = (over: Partial<{ deleted: Set<string>; known: Set<string>; addressees: ReadonlySet<string>; verify: VerifyCache }> = {}) => ({
  deleted: new Set<string>(),
  known: new Set<string>(),
  addressees: new Set<string>([mum]) as ReadonlySet<string>,
  verify: new Set<string>() as VerifyCache,
  ...over,
});

describe('receive admission (spec 05 §6 steps 1-2)', () => {
  it('stores only facts and gift wraps (spec 06 §1)', () => {
    expect([...STORED_KINDS]).toEqual([4460, 1059]);
  });

  it('admits a valid fact and a wrap addressed to us, in input order', () => {
    const a = fact(1);
    const w = wrap([mum]);
    const b = fact(2);
    const { admitted, result } = admit([a, w, b], ctx());
    expect(admitted.map((e) => e.id)).toEqual([a.id, w.id, b.id]);
    expect(result).toEqual({ stored: [a.id, w.id, b.id], dropped: [] });
  });

  it('drops an id in the barrier as deleted, before verification', () => {
    const a = fact(1);
    const { admitted, result } = admit([a], ctx({ deleted: new Set([a.id]) }));
    expect(admitted).toEqual([]);
    expect(result.dropped).toEqual([{ id: a.id, reason: 'deleted' }]);
  });

  it('a barrier id is never admitted, even when otherwise valid, and even if its signature is bad', () => {
    const a = fact(1);
    const c = ctx({ deleted: new Set([a.id]) });
    const tampered = { ...a, sig: fact(2).sig };
    const out = admit([a, tampered, { ...a }], c);
    expect(out.admitted).toEqual([]);
    expect(out.result.dropped.map((d) => d.reason)).toEqual(['deleted', 'deleted', 'deleted']);
    expect(c.verify.size).toBe(0); // no verification work for barrier ids
  });

  it('drops kinds other than 4460 and 1059, including kind 5 from anyone', () => {
    const del = finalizeEvent({ kind: 5, created_at: 5, tags: [['e', fact(1).id]], content: '' }, key.secretKey);
    const note = finalizeEvent({ kind: 1, created_at: 5, tags: [], content: 'hi' }, key.secretKey);
    const { admitted, result } = admit([del, note], ctx());
    expect(admitted).toEqual([]);
    expect(result.dropped).toEqual([
      { id: del.id, reason: 'kind' },
      { id: note.id, reason: 'kind' },
    ]);
  });

  it('drops a bad shape, a bad signature and a changed id as invalid', () => {
    const a = fact(1);
    const { admitted, result } = admit([{ ...a, sig: fact(2).sig }, { ...a, content: 'tampered' }, { ...a, tags: 'no' }, { kind: 4460 }], ctx());
    expect(admitted).toEqual([]);
    expect(result.dropped.map((d) => d.reason)).toEqual(['invalid', 'invalid', 'invalid', 'invalid']);
    expect(result.dropped[0]!.id).toBe(a.id);
    expect(result.dropped[3]!.id).toBeNull();
  });

  it('always recomputes the id, even when the signature is in the cache', () => {
    const a = fact(1);
    const verify: VerifyCache = new Set([`${a.id}:${a.pubkey}:${a.sig}`]);
    const { admitted, result } = admit([{ ...a, content: 'tampered' }], ctx({ verify }));
    expect(admitted).toEqual([]);
    expect(result.dropped[0]!.reason).toBe('invalid');
  });

  it('drops an id already stored as duplicate', () => {
    const a = fact(1);
    const { admitted, result } = admit([a], ctx({ known: new Set([a.id]) }));
    expect(admitted).toEqual([]);
    expect(result.dropped).toEqual([{ id: a.id, reason: 'duplicate' }]);
  });

  it('drops a repeat within the same batch as duplicate and keeps the first', () => {
    const a = fact(1);
    const b = fact(2);
    const { admitted, result } = admit([a, b, { ...a }, a], ctx());
    expect(admitted.map((e) => e.id)).toEqual([a.id, b.id]);
    expect(result.dropped).toEqual([
      { id: a.id, reason: 'duplicate' },
      { id: a.id, reason: 'duplicate' },
    ]);
  });

  it('an invalid copy of an id does not shadow the valid event that follows', () => {
    const a = fact(1);
    const { admitted, result } = admit([{ ...a, sig: fact(2).sig }, a], ctx());
    expect(admitted.map((e) => e.id)).toEqual([a.id]);
    expect(result.dropped.map((d) => d.reason)).toEqual(['invalid']);
  });

  it('drops a gift wrap not addressed to us, and one with no or several p tags', () => {
    const elsewhere = wrap([other.pubkey]);
    const none = wrap([]);
    const two = wrap([mum, other.pubkey]);
    const { admitted, result } = admit([elsewhere, none, two], ctx());
    expect(admitted).toEqual([]);
    expect(result.dropped).toEqual([
      { id: elsewhere.id, reason: 'not-addressed' },
      { id: none.id, reason: 'not-addressed' },
      { id: two.id, reason: 'not-addressed' },
    ]);
  });

  it('keeps a wrap addressed to any of the addressees', () => {
    const w = wrap([other.pubkey]);
    const { admitted } = admit([w], ctx({ addressees: new Set([mum, other.pubkey]) }));
    expect(admitted.map((e) => e.id)).toEqual([w.id]);
  });

  it('drops a fact larger than MAX_CONTENT_CHARS as too-large, and keeps one at the limit', () => {
    const big = fact(1, 'x'.repeat(MAX_CONTENT_CHARS + 1));
    const edge = fact(2, 'x'.repeat(MAX_CONTENT_CHARS));
    const { admitted, result } = admit([big, edge], ctx());
    expect(admitted.map((e) => e.id)).toEqual([edge.id]);
    expect(result.dropped).toEqual([{ id: big.id, reason: 'too-large' }]);
  });

  it('returns frozen verified copies, not the caller objects', () => {
    const a = fact(1);
    const { admitted } = admit([a], ctx());
    expect(admitted[0]).toEqual(a);
    expect(admitted[0]).not.toBe(a);
    expect(Object.isFrozen(admitted[0])).toBe(true);
  });

  it('never throws on garbage input', () => {
    const cyclic: Record<string, unknown> = { kind: 4460, tags: [] };
    cyclic.self = cyclic;
    cyclic.tags = [cyclic];
    const hostile = {
      get id(): string {
        throw new Error('boom');
      },
    };
    const proxy = new Proxy({}, { get: () => { throw new Error('trap'); }, has: () => { throw new Error('trap'); } });
    const garbage: unknown[] = [null, undefined, 0, 1.5, NaN, 'str', true, Symbol('s'), 10n, [], [[]], {}, cyclic, hostile, proxy, () => 1, { id: 5 }, { id: 'zz'.repeat(32) }, Object.create(null)];
    const out = admit(garbage, ctx());
    expect(out.admitted).toEqual([]);
    expect(out.result.dropped.length).toBe(garbage.length);
    expect(out.result.dropped.every((d) => d.reason === 'invalid')).toBe(true);
    expect(() => admit(null as unknown as unknown[], ctx())).not.toThrow();
  });

  it('handles a huge array of garbage without throwing', () => {
    const many = Array.from({ length: 50_000 }, (_, i) => (i % 2 ? null : { id: i }));
    const out = admit(many, ctx());
    expect(out.admitted).toEqual([]);
    expect(out.result.dropped.length).toBe(50_000);
  });
});
