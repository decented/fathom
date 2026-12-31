import { afterEach, describe, expect, it, vi } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { sealedMeta } from '../../../../test/sealed-meta';
import { browserEndpointCodec } from '../../platform/browser/sync-endpoint';
import { fromBase64, fromHex } from '../bytes';
import { rootKeyName } from '../keys/keyring';
import { epochId, rootFingerprint } from '../keys/vault';
import type { FactStatus } from '../model/ledger';
import { rebuild, type RebuildInput } from '../pipeline/rebuild';
import { inProcessLocks, insecureSeededRng, memoryKeyStore } from '../ports';
import { openFathom, type Fathom } from '../session';
import { memoryStore } from '../store/memory';
import { META, type EventRow, type Store } from '../store/store';
import { type OpenResult, openFactMemo, sealFact, UNREADABLE_MAX, UnreadableMemo } from './seal';
import { type VerifiedEvent, trustStored } from './event';
import { newDeviceKey, readFactTags } from './fact-event';
import { parseWire, wireJson } from './wire';

// Counts every base64 decode, so a test can say that a row was (not) decoded.
vi.mock('../bytes', async (original) => {
  const real = await original<typeof import('../bytes')>();
  return { ...real, fromBase64: vi.fn(real.fromBase64) };
});
const decodesOf = (content: string): number => vi.mocked(fromBase64).mock.calls.filter(([s]) => s === content).length;

const ROOT = '5a'.repeat(32);
const TIER = '5b'.repeat(16);
const EPOCH = epochId(1, ROOT);
const rng = insecureSeededRng('seal-unreadable');
const stranger = newDeviceKey(rng);
const FACT = { v: 1, l: '1', type: 'entry', item: '5c'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'junk' } } as const;
const seal = (counter: number, text = 'x'.repeat(400)): VerifiedEvent => sealFact({ key: stranger, tierId: TIER, epochId: EPOCH, tierKey: new Uint8Array(32).fill(9),
  content: { ...FACT, set: { ...FACT.set, text } }, counter, createdAt: 1_700_000_000, rng });
/** A lookup that holds the tier key only once `has.on` is set (a key that arrives later). */
const lateKey = () => { const has = { on: false }; return { has, keyFor: (t: string, e: string): Uint8Array | null => (has.on && t === TIER && e === EPOCH ? new Uint8Array(32).fill(9) : null) }; };

describe('openFactMemo (spec 05 §4)', () => {
  it('skips the decoding of a row no key opens, and opens it once a key arrives', () => {
    const ev = seal(1), memo = new UnreadableMemo(), late = lateKey();
    vi.mocked(fromBase64).mockClear();
    expect(openFactMemo(ev, late.keyFor, memo)).toEqual({ ok: false, reason: 'no-key' });
    expect(decodesOf(ev.content)).toBe(1);
    expect(memo.size).toBe(1);
    for (let n = 0; n < 3; n++) expect(openFactMemo(ev, late.keyFor, memo)).toEqual({ ok: false, reason: 'no-key' });
    expect(decodesOf(ev.content)).toBe(1); // not decoded again
    late.has.on = true; // a key arrives by whatever path: nothing tells the memo, the lookup does
    const opened = openFactMemo(ev, late.keyFor, memo);
    expect(opened.ok).toBe(true);
    expect(memo.size).toBe(0); // a verdict that no longer holds is dropped, and a success is not kept here
    expect(decodesOf(ev.content)).toBeGreaterThan(1); // opened for real
  });

  it('gives the same answers as no memo, for every kind of failure it keeps', () => {
    const late = lateKey(), memo = new UnreadableMemo();
    const good = seal(2);
    // Distinct ids stand for distinct verified rows (a real row's id is bound to its bytes).
    const badHeader = { ...good, id: '01'.repeat(32), content: 'AA==' } as VerifiedEvent;
    const newer = { ...good, id: '02'.repeat(32), content: Buffer.from([2, ...new Uint8Array(40)]).toString('base64') } as VerifiedEvent;
    for (const ev of [good, badHeader, newer]) {
      const expected = openFactMemo(ev, late.keyFor);
      expect(openFactMemo(ev, late.keyFor, memo)).toEqual(expected);
      expect(openFactMemo(ev, late.keyFor, memo)).toEqual(expected);
    }
    expect(memo.size).toBe(3);
    expect(openFactMemo(newer, late.keyFor, memo)).toEqual({ ok: false, reason: 'newer-version', version: 2 });
  });

  it('keeps nothing for a decrypt failure or an unreadable plaintext, which depend on the key', () => {
    const memo = new UnreadableMemo(), late = lateKey(); late.has.on = true;
    const wrong = openFactMemo({ ...seal(3), pubkey: newDeviceKey(rng).pubkey } as VerifiedEvent, late.keyFor, memo);
    expect(wrong).toEqual({ ok: false, reason: 'decrypt-failed' });
    expect(memo.size).toBe(0);
  });

  it('is bounded, dropping the oldest verdict first', () => {
    const memo = new UnreadableMemo(3), at = (n: number) => String(n).padStart(64, '0');
    for (let n = 1; n <= 5; n++) memo.set(at(n), { reason: 'bad-header' });
    expect(memo.size).toBe(3);
    expect(memo.get(at(1))).toBeUndefined();
    expect(memo.get(at(2))).toBeUndefined();
    expect(memo.get(at(5))).toEqual({ reason: 'bad-header' });
    expect(() => new UnreadableMemo(0)).toThrow();
    expect(new UnreadableMemo().max).toBe(UNREADABLE_MAX);
    expect(UNREADABLE_MAX).toBe(100_000);
  });

  it('never believes a changed row: a changed byte is another id, and an id that does not match is refused first', () => {
    const ev = seal(4), memo = new UnreadableMemo(), late = lateKey();
    expect(openFactMemo(ev, late.keyFor, memo)).toEqual({ ok: false, reason: 'no-key' });
    const wire = wireJson(ev);
    expect(trustStored(parseWire(wire))?.id).toBe(ev.id);
    // The same id over other bytes does not read back, so it never reaches the memo.
    expect(trustStored(parseWire(wire.replace(ev.content.slice(0, 8), ev.content.slice(0, 7) + (ev.content[7] === 'A' ? 'B' : 'A'))))).toBeNull();
    // Another content under its own id is a miss: it is decoded afresh.
    const other = seal(5, 'y'.repeat(400));
    vi.mocked(fromBase64).mockClear();
    openFactMemo(other, late.keyFor, memo);
    expect(decodesOf(other.content)).toBe(1);
  });
});

describe('rebuild shares the verdicts (spec 05 §4)', () => {
  type Scenario = ReturnType<typeof scenario>;
  const inputFor = (s: Scenario, events: readonly VerifiedEvent[], keys: RebuildInput['keys'], caches: RebuildInput['caches']): RebuildInput => ({
    events, seedRecords: s.fx.recordEvents, removals: [], anchor: s.fx.people.mum.pubkey, familyId: s.fx.familyId, keys, caches });
  const statusOf = (snap: NonNullable<Awaited<ReturnType<typeof rebuild>>>): [string, FactStatus][] => [...snap.ledger.status].sort(([a], [b]) => (a < b ? -1 : 1));

  it('decodes an unreadable row once per rebuild (not once for the chain rounds and again for the ledger) and not again on the next', async () => {
    const s = scenario(); s.standardFamily();
    const junk = seal(6);
    const keys: RebuildInput['keys'] = async () => ({ keyFor: s.fx.keyFor, tierIndex: s.fx.tierIndex });
    const memo = new UnreadableMemo(), caches = { verify: new Set<string>(), open: new Map<string, OpenResult>(), unreadable: memo };
    vi.mocked(fromBase64).mockClear();
    const first = (await rebuild(inputFor(s, [...s.events, junk], keys, caches)))!;
    expect(decodesOf(junk.content)).toBe(1);
    const second = (await rebuild(inputFor(s, [...s.events, junk], keys, caches)))!;
    expect(decodesOf(junk.content)).toBe(1);
    expect(second.ledger.status.get(junk.id)).toEqual({ kind: 'parked', reason: 'no-key' });
    expect(statusOf(second)).toEqual(statusOf(first));
    // Without a memo of its own a rebuild still keeps one for itself.
    vi.mocked(fromBase64).mockClear();
    const bare = (await rebuild(inputFor(s, [...s.events, junk], keys, { verify: new Set(), open: new Map() })))!;
    expect(decodesOf(junk.content)).toBe(1);
    expect(statusOf(bare)).toEqual(statusOf(first));
  });

  it('opens the row after a key that opens it arrives, with the same memo', async () => {
    const s = scenario(); s.standardFamily();
    const tier = s.fx.vaults.mum.tiers.family!;
    const fact = s.fx.seal('mumPhone', 'mum', 'family', { l: '9', type: 'entry', item: '71'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'later' } }, 9);
    expect(readFactTags(fact)?.tierId).toBe(tier);
    let held = false;
    const keys: RebuildInput['keys'] = async () => ({ keyFor: (t, e) => (held ? s.fx.keyFor(t, e) : (t === tier ? null : s.fx.keyFor(t, e))), tierIndex: s.fx.tierIndex });
    const caches = { verify: new Set<string>(), open: new Map<string, OpenResult>(), unreadable: new UnreadableMemo() };
    const events = [...s.events.filter((e) => e.id !== fact.id), fact];
    const before = (await rebuild(inputFor(s, events, keys, caches)))!;
    expect(before.ledger.status.get(fact.id)?.kind).toBe('parked');
    expect(caches.unreadable.get(fact.id)).toMatchObject({ reason: 'no-key', tierId: tier });
    held = true;
    const after = (await rebuild(inputFor(s, events, keys, caches)))!;
    expect(after.ledger.status.get(fact.id)?.kind).not.toBe('parked');
    expect(after.ledger.facts.has(fact.id) || after.ledger.status.get(fact.id)?.kind === 'accepted').toBe(true);
    expect(caches.unreadable.get(fact.id)).toBeUndefined();
  });
});

describe('the session keeps the memo across ingests (spec 05 §4)', () => {
  const cores: Fathom[] = [], stores: Store[] = [];
  afterEach(async () => { for (const core of cores.splice(0)) await core.close(); for (const store of stores.splice(0)) await store.close(); });
  const NOW = 1_800_000_000;
  const row = (event: VerifiedEvent): EventRow => ({ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey,
    v: readFactTags(event)?.tierId ?? null, c: readFactTags(event)?.counter ?? null, authored: false, storedAt: NOW });

  async function dadsDevice(unreadableMemo?: UnreadableMemo | null) {
    const s = scenario(); s.standardFamily();
    const keys = memoryKeyStore(), dad = s.fx.vaults.dad, store = memoryStore(); stores.push(store);
    await keys.put(rootKeyName(dad.vaultId, rootFingerprint(dad.root)), fromHex(dad.root, 32));
    await store.commit({ events: { put: s.events.map(row) }, meta: await sealedMeta(keys, { [META.anchor]: s.fx.people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(s.fx.recordEvents.map(wireJson)) }) });
    let time = NOW;
    const f = await openFathom({ store, keyStore: keys, device: s.fx.devices.dadPhone, person: s.fx.people.dad.pubkey, signer: null, locks: inProcessLocks(), clock: { nowSeconds: () => ++time },
      rng: insecureSeededRng('seal-unreadable-session'), outboxEndpoints: browserEndpointCodec, pause: async () => {}, closeWaitMs: 0,
      ...(unreadableMemo === undefined ? {} : { unreadableMemo }) });
    cores.push(f);
    return { s, f, store };
  }

  async function run(unreadableMemo?: UnreadableMemo | null) {
    const { s, f } = await dadsDevice(unreadableMemo);
    const junk = seal(7), more = (n: number) => s.fx.seal('dadPhone', 'dad', 'family', { l: String(100 + n), type: 'entry', item: String(70 + n).repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: `n${n}` } }, 20 + n);
    vi.mocked(fromBase64).mockClear();
    await f.receive([junk]);
    const afterFirst = decodesOf(junk.content);
    for (let n = 1; n <= 3; n++) await f.receive([more(n)]);
    const snap = f.snapshot()!;
    return { afterFirst, total: decodesOf(junk.content), status: [...snap.ledger.status].map(([id, st]) => [id === junk.id ? 'junk' : id, st] as const).sort(([a], [b]) => (a < b ? -1 : 1)) };
  }

  it('decodes an unreadable row once, however many ingests follow, and the result is the same with the memo off', async () => {
    const memo = new UnreadableMemo();
    const on = await run(memo);
    expect(on.afterFirst).toBeGreaterThan(0);
    expect(on.total).toBe(on.afterFirst); // the later rebuilds skip it
    expect(memo.size).toBeGreaterThan(0);
    const off = await run(null);
    expect(off.total).toBeGreaterThan(on.total); // each rebuild decodes it again without the session-wide memo
    expect(off.status).toEqual(on.status);
  });

  it('forgets every verdict when the session closes', async () => {
    const memo = new UnreadableMemo();
    const { f } = await dadsDevice(memo);
    await f.receive([seal(9)]);
    expect(memo.size).toBeGreaterThan(0);
    await f.close();
    expect(memo.size).toBe(0);
  });

  it('still refuses a stored row whose bytes changed under the id that has a verdict', async () => {
    const memo = new UnreadableMemo();
    const { s, f, store } = await dadsDevice(memo);
    const junk = seal(8);
    await f.receive([junk]);
    expect(memo.get(junk.id)).toMatchObject({ reason: 'no-key' });
    expect(f.snapshot()!.ledger.status.get(junk.id)).toEqual({ kind: 'parked', reason: 'no-key' });
    const held = (await store.parked()).find((r) => r.id === junk.id)!;
    const flipped = held.wire.replace(junk.content.slice(0, 8), junk.content.slice(0, 7) + (junk.content[7] === 'A' ? 'B' : 'A'));
    expect(flipped).not.toBe(held.wire);
    await store.commit({ parked: { put: [{ ...held, wire: flipped }] } });
    await f.receive([s.fx.seal('dadPhone', 'dad', 'family', { l: '500', type: 'entry', item: '79'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'after' } }, 60)]);
    expect(f.snapshot()!.ledger.status.has(junk.id)).toBe(false); // not read back, so not judged at all, whatever it was remembered as
  });
});
