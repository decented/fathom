import { afterEach, expect, it, vi } from 'vitest';
import { scenario } from '../../../test/fixtures/scenario';
import { familyWorld } from '../../../test/fakes/family-world';
import { buildLedger, itemKey } from '../core';

// Spec 05 §3: a shape check that throws (a fault in Fathom, not in the family's data) refuses the one fact it was judging, and says so to the developer without its content.

const fault = vi.hoisted(() => ({ item: null as string | null }));
vi.mock('../core/facts/fields', async (load) => {
  const real = await load<typeof import('../core/facts/fields')>();
  return { ...real, validateFactFields: (...args: Parameters<typeof real.validateFactFields>) => {
    if (args[0].item === fault.item) throw new TypeError(`cannot read ${JSON.stringify(args[0].set)}`);
    return real.validateFactFields(...args);
  } };
});
afterEach(() => { fault.item = null; });

const ITEM = '0a'.repeat(16), OTHER = '0b'.repeat(16);
const entry = (item: string, text: string) => ({ type: 'entry' as const, item, op: 'create' as const, set: { date: '2026-01-01', mode: 'write', text } });

it('refuses the one fact, judges the rest and reports it by id and kind of error alone', () => {
  const s = scenario();
  s.standardFamily();
  const bad = s.fact('samPhone', 'sam', 'own', entry(ITEM, 'Built a den'));
  const good = s.fact('samPhone', 'sam', 'own', entry(OTHER, 'Swam'));
  fault.item = ITEM;
  const told: Error[] = [];
  const l = buildLedger(s.input(), { onError: (e) => told.push(e) });
  expect(l.status.get(bad.id)).toEqual({ kind: 'refused', reason: 'bad-fields' });
  expect(l.status.get(good.id)).toEqual({ kind: 'accepted' });
  expect(told.map((e) => [e.name, e.message])).toEqual([['FactShapeFault', `the shape check of fact ${bad.id} threw TypeError`]]);
  expect(JSON.stringify([told[0]!.stack, told[0]!.cause])).not.toContain('Built a den');
  // The same verdicts with nobody listening, and with a listener that fails.
  expect(buildLedger(s.input()).status).toEqual(l.status);
  expect(buildLedger(s.input(), { onError: () => { throw new Error('listener'); } }).status).toEqual(l.status);
});

it('an open profile reports it once, however often it rebuilds, and takes the fact back when the check works again', async () => {
  const w = familyWorld();
  const g = await w.setUpGuardian();
  let s = await w.open(w.main.runtime, g);
  expect((await s.fathom().save({ vaultOwner: g.person, tierName: 'private', content: entry(ITEM, 'Built a den') })).ok).toBe(true);
  await s.close();
  fault.item = ITEM;
  s = await w.open(w.main.runtime, g);
  await s.fathom().refreshKeys();
  await s.fathom().refreshKeys();
  const has = () => s.snapshot()!.model.items.has(itemKey(g.person, ITEM, 'entry'));
  expect(has()).toBe(false);
  expect(w.errors.map((e) => (e as Error).name)).toEqual(['FactShapeFault']);
  expect(String((w.errors[0] as Error).stack)).not.toContain('Built a den');
  fault.item = null;
  await s.fathom().refreshKeys();
  expect(has()).toBe(true);
  await s.close();
});
