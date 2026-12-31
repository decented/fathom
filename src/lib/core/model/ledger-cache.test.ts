import { describe, expect, it, vi } from 'vitest';
import { verifyEvent } from 'nostr-tools/pure';
import { scenario } from '../../../../test/fixtures/scenario';
import { buildBatchTemplate } from '../batches/batch';
import type { VerifyCache } from '../events/event';
import type { OpenResult } from '../events/seal';
import { buildLedger } from './ledger';

// Count Schnorr checks (every verification that is not a cache hit reaches nostr-tools' verifyEvent) without changing results.
vi.mock('nostr-tools/pure', async (importOriginal) => {
  const mod = await importOriginal<typeof import('nostr-tools/pure')>();
  return { ...mod, verifyEvent: vi.fn(mod.verifyEvent) };
});

const statusOf = (l: ReturnType<typeof buildLedger>, id: string) => l.status.get(id);

describe('ledger caches (spec 05 §4)', () => {
  it('two builds sharing caches give deep-equal ledgers, and the second does no Schnorr check', () => {
    const s = scenario();
    s.standardFamily();
    s.fact('samPhone', 'sam', 'own', { type: 'entry', item: '0a'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'a' } });
    s.batch('samPhone');
    // Identity removals (4469) and the standard family's 4461 batches and 4464 records are all embedded.
    s.removeByIdentity('mumPhone', 'tabletAda', 'mum', '0');
    const input = s.input();
    const verifyCache: VerifyCache = new Set();
    const openCache = new Map<string, OpenResult>();
    const spy = vi.mocked(verifyEvent);

    spy.mockClear();
    const first = buildLedger(input, { verifyCache, openCache });
    expect(spy.mock.calls.length).toBeGreaterThan(0);
    expect(verifyCache.size).toBeGreaterThan(0);
    expect(openCache.size).toBeGreaterThan(0);

    spy.mockClear();
    const second = buildLedger(input, { verifyCache, openCache });
    expect(spy.mock.calls.length).toBe(0);
    expect(second).toEqual({ ...first, chainFor: second.chainFor, deviceFactSeen: second.deviceFactSeen, identityCuts: second.identityCuts, selfBindAnchor: second.selfBindAnchor, sequenceTail: second.sequenceTail, heldFacts: second.heldFacts, unopened: second.unopened, unopenedEpochs: second.unopenedEpochs });
    const dev = s.fx.devices.samPhone.pubkey;
    expect(second.chainFor(dev, s.fx.people.sam.pubkey)).toEqual(first.chainFor(dev, s.fx.people.sam.pubkey));
    expect(second.heldFacts(dev)).toEqual(first.heldFacts(dev));
    const tier = s.fx.vaults.sam.tiers.own!;
    expect([second.unopened(tier), first.unopened(tier)]).toEqual([new Set(), new Set()]);

    // And the same as a build with no caches at all.
    const bare = buildLedger(input);
    expect(bare).toEqual({ ...first, chainFor: bare.chainFor, deviceFactSeen: bare.deviceFactSeen, identityCuts: bare.identityCuts, selfBindAnchor: bare.selfBindAnchor, sequenceTail: bare.sequenceTail, heldFacts: bare.heldFacts, unopened: bare.unopened, unopenedEpochs: bare.unopenedEpochs });
  });

  it('only ok open results are cached', () => {
    const s = scenario();
    s.standardFamily();
    const input = s.input();
    const openCache = new Map<string, OpenResult>();
    buildLedger({ ...input, keyFor: () => null }, { openCache });
    expect(openCache.size).toBe(0);
    buildLedger(input, { openCache });
    expect(openCache.size).toBeGreaterThan(0);
    for (const r of openCache.values()) expect(r.ok).toBe(true);
  });
});

describe('open cache and keys (spec 05 §4)', () => {
  it('a cache hit still needs the key: a later build without it parks the fact as no-key', () => {
    const s = scenario();
    s.standardFamily();
    const fact = s.fact('samPhone', 'sam', 'own', { type: 'entry', item: '0a'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'a' } });
    const input = s.input();
    const openCache = new Map<string, OpenResult>();
    const first = buildLedger(input, { openCache });
    expect(statusOf(first, fact.id)).toEqual({ kind: 'accepted' });
    expect(openCache.has(fact.id)).toBe(true);
    const tierId = (openCache.get(fact.id) as Extract<OpenResult, { ok: true }>).fact.tierId;

    const second = buildLedger({ ...input, keyFor: (t, e) => (t === tierId ? null : input.keyFor(t, e)) }, { openCache });
    expect(statusOf(second, fact.id)).toEqual({ kind: 'parked', reason: 'no-key' });
    // A key lookup that throws counts as no key too.
    const third = buildLedger({ ...input, keyFor: (t, e) => { if (t === tierId) throw new Error('locked'); return input.keyFor(t, e); } }, { openCache });
    expect(statusOf(third, fact.id)).toEqual({ kind: 'parked', reason: 'no-key' });
    // With the key back, it is accepted again (and still the same as an uncached build).
    expect(statusOf(buildLedger(input, { openCache }), fact.id)).toEqual({ kind: 'accepted' });
  });

  it('cached content is deeply frozen', () => {
    const s = scenario();
    s.standardFamily();
    s.fact('samPhone', 'sam', 'own', { type: 'entry', item: '0a'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'a', nested: { list: [1, 2] } } });
    const openCache = new Map<string, OpenResult>();
    buildLedger(s.input(), { openCache });
    const cached = [...openCache.values()].flatMap((r) => (r.ok ? [r.fact.content] : []));
    expect(cached.length).toBeGreaterThan(0);
    for (const c of cached) {
      expect(Object.isFrozen(c)).toBe(true);
      if (c.set) expect(Object.isFrozen(c.set)).toBe(true);
    }
    const entry = cached.find((c) => c.type === 'entry')!;
    const nested = (entry.set as { nested: { list: number[] } }).nested;
    expect(Object.isFrozen(nested)).toBe(true);
    expect(Object.isFrozen(nested.list)).toBe(true);
    expect(() => {
      nested.list.push(3);
    }).toThrow();
  });
});

describe('batch facts are bounded per device (spec 03 §4)', () => {
  const twoBatches = () => {
    const s = scenario();
    s.standardFamily();
    s.fact('samPhone', 'sam', 'own', { type: 'entry', item: '0a'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'a' } });
    s.batch('samPhone');
    s.fact('samPhone', 'sam', 'own', { type: 'entry', item: '0b'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'b' } });
    s.batch('samPhone');
    return s;
  };
  const chain = (s: ReturnType<typeof scenario>, events = s.events) =>
    buildLedger(s.input(events)).chainFor(s.fx.devices.samPhone.pubkey, s.fx.people.sam.pubkey);

  it('refuses a batch at n = 5 over a chain of length 2', () => {
    const s = twoBatches();
    expect(chain(s)).toHaveLength(2);
    const t = buildBatchTemplate({ device: s.fx.devices.samPhone.pubkey, n: 5, prev: 'ab'.repeat(32), range: [20, 20], factIds: ['cd'.repeat(32)], saltHex: '77'.repeat(16), createdAt: 9 });
    const far = s.fact('samPhone', 'sam', 'own', { type: 'batch', item: '30'.repeat(16), op: 'create', set: { batch: s.fx.signAs('mum', t) } });
    const l = buildLedger(s.input());
    expect(statusOf(l, far.id)).toEqual({ kind: 'refused', reason: 'batch-too-far' });
    expect(l.facts.has(far.id)).toBe(false);
    expect(chain(s)).toHaveLength(2);
  });

  it('keeps a batch at n = 3 over the same chain', () => {
    const s = twoBatches();
    s.fact('samPhone', 'sam', 'own', { type: 'entry', item: '0c'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'c' } });
    const third = s.batch('samPhone');
    const l = buildLedger(s.input());
    expect(statusOf(l, third.id)).toEqual({ kind: 'accepted' });
    expect(chain(s)).toHaveLength(3);
  });
});
