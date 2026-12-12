import { describe, expect, it, vi } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { signDeterministic } from '../../../../test/deterministic-sign';
import { buildBatchTemplate, KIND_BATCH } from '../batches/batch';
import { verifySignedEvent } from '../events/event';
import { KIND_DEVICE_REMOVAL } from '../bindings/bindings';
import { buildLedger } from './ledger';

// Count signature checks of embedded batch events (the ledger's dominant cost) without changing what they return.
vi.mock('../events/event', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../events/event')>();
  return { ...mod, verifySignedEvent: vi.fn(mod.verifySignedEvent) };
});

describe('ledger cost (M1b final review I5)', () => {
  it('a bound device storing 400 junk batch facts costs one verification each per build', () => {
    const s = scenario();
    s.standardFamily();
    const dev = s.fx.devices.samPhone;
    const junk = [];
    let c = 0;
    // Self-signed (Sam's phone is not an allowed signer), at n = 1 and n = 2, so they feed no chain.
    for (let i = 0; i < 200; i++) {
      for (const n of [1, 2]) {
        const t = buildBatchTemplate({ device: dev.pubkey, n, prev: n === 1 ? null : 'ab'.repeat(32), range: [1, 1], factIds: ['cd'.repeat(32)], saltHex: (i * 2 + n).toString(16).padStart(32, '0'), createdAt: 1 });
        const b = signDeterministic(t, dev.secretKey);
        junk.push(s.fx.sealWith(dev, 'sam', 'own', { l: String(100 + ++c), type: 'batch', item: b.id.slice(0, 32), op: 'create', set: { batch: b } }, c));
      }
    }
    const input = s.input([...s.events, ...junk]);
    const spy = vi.mocked(verifySignedEvent);
    spy.mockClear();
    const t0 = performance.now();
    const l = buildLedger(input);
    const ms = performance.now() - t0;
    const batchChecks = spy.mock.calls.filter(([raw]) => (raw as { kind?: unknown } | null)?.kind === KIND_BATCH).length;
    const batchFacts = junk.length + 2; // the standard family's own: Mum's and Dad's first batches
    expect(l.devices.get(dev.pubkey)?.person).toBe(s.fx.people.sam.pubkey);
    // One verification per batch fact in the input.
    expect(batchChecks).toBeLessThanOrEqual(batchFacts);
    // About 0.8 s here, and 2.2 s before verification was done once per build. Always logged; the bound is asserted only
    // with FATHOM_COST=1, so a loaded machine does not flake the suite (as in test/rebuild-cost.test.ts).
    console.log(`ledger build with ${junk.length} junk batch facts: ${ms.toFixed(0)} ms`);
    if (process.env.FATHOM_COST === '1') expect(ms).toBeLessThan(5000);
  }, 60_000);

  it('each identity removal event is verified once per build, however often the resolver runs (M9)', () => {
    const s = scenario();
    s.standardFamily();
    s.removeByIdentity('mumPhone', 'samPhone', 'mum', '0');
    s.removeByIdentity('dadPhone', 'tabletAda', 'dad', '0');
    const input = s.input();
    const spy = vi.mocked(verifySignedEvent);
    spy.mockClear();
    const l = buildLedger(input);
    expect(l.devices.get(s.fx.devices.samPhone.pubkey)?.cut).toBe('0');
    const removalChecks = spy.mock.calls.filter(([raw]) => (raw as { kind?: unknown } | null)?.kind === KIND_DEVICE_REMOVAL).length;
    expect(removalChecks).toBe(2);
  });
});
