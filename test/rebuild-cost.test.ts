import { beforeAll, describe, expect, it } from 'vitest';
import { sealedMeta } from './sealed-meta';
import {
  fromHex,
  inProcessLocks,
  loadKeyRing,
  memoryKeyStore,
  memoryStore,
  META,
  openFathom,
  readFactTags,
  rebuild,
  rootKeyName,
  rootFingerprint,
  wireJson,
  type EventRow,
  type KeyStore,
  type VerifiedEvent,
} from '../src/lib/core';
import { fixedClock, insecureSeededRng } from '../src/lib/core/ports'; // test-only, not in the public API
import { scenario } from './fixtures/scenario';

// M1c Task 14 cost check: 5,000 facts from the scenario helpers. A warm-cache rebuild should take under 1 s in Node, a
// cold open from a memory store (rows read back with `trustStored`) under 3 s. The numbers are always logged; the bounds
// are asserted only with FATHOM_COST=1, so a loaded machine does not flake the suite.

const FACTS = 5000;
const WARM_BOUND_MS = 1000;
const COLD_BOUND_MS = 3000;
const strict = process.env.FATHOM_COST === '1';

const rowOf = (ev: VerifiedEvent, authored: boolean): EventRow => {
  const t = readFactTags(ev)!;
  return { id: ev.id, wire: wireJson(ev), kind: ev.kind, author: ev.pubkey, v: t.tierId, c: t.counter, authored, storedAt: 0 };
};

type Scenario = ReturnType<typeof scenario>;
let s: Scenario;
let keyStore: KeyStore;

beforeAll(async () => {
  s = scenario();
  s.standardFamily();
  // Mum's and Dad's phones write entries, edits, to-dos and ticks; each batches every 250 of its own facts (the batch fact counts toward the 5,000).
  const unbatched = { mumPhone: 0, dadPhone: 0 };
  const items = { mum: [] as string[], dad: [] as string[] };
  let n = 0;
  while (s.events.length < FACTS) {
    const who = n % 3 === 2 ? ('dad' as const) : ('mum' as const);
    const device = who === 'mum' ? ('mumPhone' as const) : ('dadPhone' as const);
    const tier = n % 2 === 0 ? ('private' as const) : ('family' as const);
    const mine = items[who];
    const k = n % 5;
    const item = (n + 1).toString(16).padStart(32, '0');
    if (k === 4 && mine.length > 0) s.fact(device, who, tier, { type: 'entry', item: mine[n % mine.length]!, op: 'edit', set: { text: `edited ${n}` } });
    else {
      mine.push(item);
      s.fact(device, who, tier, k === 3 ? { type: 'todo', item, op: 'create', set: { title: `todo ${n}`, owner: s.fx.people[who].pubkey, deadline: { kind: 'none' } } } : { type: 'entry', item, op: 'create', set: { date: '2026-01-01', mode: 'write', text: `entry ${n} `.repeat(4) } });
    }
    n++;
    if (++unbatched[device] === 250 && s.events.length < FACTS - 2) {
      s.batch(device);
      unbatched[device] = 0;
    }
  }
  keyStore = memoryKeyStore();
  for (const v of Object.values(s.fx.vaults)) await keyStore.put(rootKeyName(v.vaultId, rootFingerprint(v.root)), fromHex(v.root, 32));
}, 600_000);

describe('rebuild cost at 5,000 facts', () => {
  it('a warm-cache rebuild', async () => {
    const caches = { verify: new Set<string>(), open: new Map() };
    const input = {
      events: s.events,
      removals: [], seedRecords: s.fx.recordEvents,
      anchor: s.fx.people.mum.pubkey,
      familyId: s.fx.familyId,
      keys: (record: Parameters<typeof loadKeyRing>[0]['record']) => loadKeyRing({ records: [], keyStore, record, vaultConfigs: new Map() }),
      caches,
    };
    const t0 = performance.now();
    const first = await rebuild(input);
    const coldMs = performance.now() - t0;
    expect(first).not.toBeNull();
    const t1 = performance.now();
    const warm = await rebuild(input);
    const warmMs = performance.now() - t1;
    const accepted = [...warm!.ledger.status.values()].filter((x) => x.kind === 'accepted').length;
    console.log(`[cost] ${s.events.length} facts: first rebuild ${coldMs.toFixed(0)} ms, warm-cache rebuild ${warmMs.toFixed(0)} ms (bound ${WARM_BOUND_MS} ms, ${accepted} accepted)`);
    expect(s.events.length).toBeGreaterThanOrEqual(FACTS);
    expect(accepted).toBe(s.events.length);
    if (strict) expect(warmMs).toBeLessThan(WARM_BOUND_MS);
  }, 600_000);

  it('a cold openFathom from a memory store (trustStored)', async () => {
    const store = memoryStore();
    const mumPhone = s.fx.devices.mumPhone.pubkey;
    await store.commit({
      events: { put: s.events.map((e) => rowOf(e, e.pubkey === mumPhone)) },
      meta: await sealedMeta(keyStore, { [META.anchor]: s.fx.people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(s.fx.recordEvents.map(wireJson)) }),
    });
    const t0 = performance.now();
    const f = await openFathom({ store, keyStore, locks: inProcessLocks(), clock: fixedClock(1_800_000_000), rng: insecureSeededRng('cost'), device: s.fx.devices.mumPhone, person: s.fx.people.mum.pubkey, signer: null });
    const ms = performance.now() - t0;
    const snap = f.snapshot();
    console.log(`[cost] cold openFathom over ${s.events.length} stored facts: ${ms.toFixed(0)} ms (bound ${COLD_BOUND_MS} ms)`);
    expect(snap).not.toBeNull();
    expect(snap!.ledger.facts.size).toBe(s.events.length);
    if (strict) expect(ms).toBeLessThan(COLD_BOUND_MS);
    await f.close();
  }, 600_000);
});
