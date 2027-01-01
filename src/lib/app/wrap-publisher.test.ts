import { describe, expect, it, vi } from 'vitest';
import { fakeClock } from '../../../test/fake-signer/clock';
import type { Fathom } from '../core';
import { reduceEndpoint, type AttemptOutcome, type PlanRow } from '../core/sync/outbox';
import type { PrepareRecordPublicationResult, RecordPublicationRelay, RecordPublicationToken, RecordRelayOutcome } from '../core/sync/record-publication-capability-types';
import { createWrapPublisher, wrapRelay, type WrapTransport } from './wrap-publisher';

const PERSON = 'a'.repeat(64), OTHER = 'b'.repeat(64), R1 = 'wss://one.example', R2 = 'wss://two.example';
const wrapRow = (ref: string, relays: PlanRow['row']['relays'] = {}): PlanRow => ({ row: { id: `event:${ref}`, type: 'event', ref, relays, createdAt: 1 },
  source: { kind: 'blocked', reason: 'unknown-wrap-provenance' }, dependencies: new Map() });
const factRow = (ref: string, relays: PlanRow['row']['relays'] = {}): PlanRow => ({ row: { id: `event:${ref}`, type: 'event', ref, relays, createdAt: 1 }, source: { kind: 'fact', proof: 'folded' }, dependencies: new Map() });
const sent = { state: 'ok' as const, attempts: 1, nextAt: null };
const flush = async () => { for (let i = 0; i < 60; i++) await Promise.resolve(); };

type TestLane = 'record' | 'epoch' | 'reroot' | 'hello' | 'repair';
/** What a proof answers; a test that doesn't say who the wrap is for leaves the recipient out. */
type Prepared = Exclude<PrepareRecordPublicationResult, { kind: 'ready' }> | { kind: 'ready'; token: RecordPublicationToken; recipient?: string };

function harness(options: { managing?: boolean; rows?: PlanRow[]; prepare?: (which: TestLane, wrapId: string, endpoint: string) => Prepared;
  outcome?: AttemptOutcome; idle?: () => Promise<void>; stage?: () => unknown; deferred?: (revision: string) => { key: { type: 'event'; ref: string }; endpoint: string }[];
  /** What a relay answers one wrap, merged into its receipt as the session does; over a relay list of its own when given. */
  answer?: (wrapId: string, endpoint: string) => Promise<RecordRelayOutcome>; relays?: readonly string[];
  /** The queued wraps that are root locks to a guardian's identity. */
  locks?: readonly string[];
  /** Every wrap goes over the identity channel, which answers this per relay. */
  identity?: (endpoint: string) => AttemptOutcome;
  /** The head switched the family back to mode 1 (spec 05 §1, 2 -> 1): only the farewell to the old relays. */
  farewell?: boolean;
  history?: () => unknown;
  /** A non-managing adult's `devices` hellos (spec 06 §5 (d)): what storing them answers. */
  hellos?: () => Promise<unknown>;
  /** What the owner-family epoch fan-out answers. */
  epochs?: () => unknown;
  /** What the child and audience epoch fan-out answers. */
  childEpochs?: () => unknown;
  /** Whether the family's facts have been read. */
  factsRead?: () => boolean;
  /** Whether a device's own facts are still being read. */
  readingStill?: (device: string) => boolean } = {}) {
  const clock = fakeClock(), calls: string[] = [];
  const record = { eventId: 'e'.repeat(64), managing: options.managing === false ? OTHER : PERSON, guardians: [{ pubkey: PERSON }, { pubkey: OTHER }], storage: { mode: options.farewell ? 1 : 2 }, vaults: [], devices: { [PERSON]: ['d'.repeat(64)], [OTHER]: ['e'.repeat(64)] } };
  const records = options.farewell ? [{ storage: { mode: 2 } }, record] : [record];
  const devices = new Map([['d'.repeat(64), { device: 'd'.repeat(64), person: PERSON, bindingFactId: 'f'.repeat(64), cut: null as string | null, cuts: [] as unknown[] }]]);
  const tokens = new Map<RecordPublicationToken, string>(), attempts = new Map<RecordPublicationToken, { wrapId: string; endpoint: string }>();
  const prepare = (which: TestLane) => vi.fn(async (input: { wrapId: string; endpoint: string }): Promise<PrepareRecordPublicationResult> => {
    calls.push(`prepare-${which} ${input.wrapId.slice(0, 2)} ${input.endpoint}`);
    const result = options.prepare?.(which, input.wrapId, input.endpoint) ?? (which === 'record' ? { kind: 'ready', token: Object.freeze({}) as RecordPublicationToken } : { kind: 'refused', reason: 'unsupported-purpose' });
    if (result.kind === 'ready') { tokens.set(result.token, `${which} ${input.wrapId.slice(0, 2)} ${input.endpoint}`); attempts.set(result.token, { wrapId: input.wrapId, endpoint: input.endpoint }); }
    return result.kind === 'ready' ? { ...result, recipient: result.recipient ?? 'dd'.repeat(32) } : result;
  });
  const begin = (which: TestLane) => vi.fn((token: RecordPublicationToken, relay: RecordPublicationRelay) => {
    calls.push(`begin-${which} ${tokens.get(token)}`);
    expect(typeof relay.send).toBe('function'); expect(typeof relay.publishIdentity).toBe('function');
    if (options.identity) {
      const endpoint = tokens.get(token)!.split(' ')[2]!;
      const operation = relay.publishIdentity({ endpoint, eventId: '33'.repeat(32), eventWire: '{}' }, new AbortController().signal);
      return { result: operation.result.then(outcome => ({ kind: 'completed' as const, outcome, receipt: 'applied' as const })), settled: operation.settled };
    }
    if (options.answer) {
      const { wrapId, endpoint } = attempts.get(token)!;
      const result = options.answer(wrapId, endpoint).then(outcome => {
        const row = options.rows!.find(value => value.row.ref === wrapId)!.row;
        if (outcome.kind !== 'unavailable') row.relays[endpoint] = reduceEndpoint(row.relays[endpoint], { kind: 'result', outcome, nowSec: clock.nowSeconds() });
        return { kind: 'completed' as const, outcome: outcome as never, receipt: 'applied' as const };
      });
      return { result, settled: result.then(() => {}) };
    }
    const outcome = options.outcome ?? { kind: 'accepted' };
    return { result: Promise.resolve({ kind: 'completed' as const, outcome: outcome as never, receipt: 'applied' as const }), settled: Promise.resolve() };
  });
  const port = { prepareRecordPublication: prepare('record'), prepareEpochPublication: prepare('epoch'), beginRecordPublication: begin('record'), beginEpochPublication: begin('epoch'),
    prepareRerootPublication: prepare('reroot'), beginRerootPublication: begin('reroot'),
    ...(options.locks ? { prepareRootLockRepair: prepare('repair'), identityRootLocks: async () => options.locks! } : {}),
    ...(options.hellos ? { prepareHelloPublication: prepare('hello'), beginHelloPublication: begin('hello'), releaseHelloPublication: vi.fn() } : {}),
    releaseRecordPublication: vi.fn(), releaseEpochPublication: vi.fn(), releaseRerootPublication: vi.fn(),
    retireSuperseded: vi.fn(async () => { calls.push('retire'); return { kind: 'retired' as const, count: 0 }; }) };
  const staged = { kind: 'unchanged' as const, recordId: record.eventId, created: 0, existing: 0, remaining: 0, waitingForBindings: 0, dispatch: 'blocked' as const };
  const core = {
    person: PERSON, writable: true, keyAccessRevision: 'k1',
    snapshot: () => ({ ledger: { record, devices, identityCuts: () => [] }, model: { items: new Map() }, records }),
    ensureRecordFanout: vi.fn(async () => { calls.push('stage-record'); return options.stage?.() ?? staged; }),
    ...(options.history ? { ensureRecordHistory: vi.fn(async () => options.history!()) } : {}),
    ensureFamilyEpochFanout: vi.fn(async () => { calls.push('stage-epochs'); return options.epochs?.() ?? staged; }),
    ensureChildEpochFanout: vi.fn(async () => { calls.push('stage-child-epochs'); return options.childEpochs?.() ?? staged; }),
    ...(options.hellos ? { ensureDevicesHellos: vi.fn(async () => { calls.push('stage-hellos'); return options.hellos!(); }) } : {}),
    outbox: () => ({ read: async () => ({ revision: 'r', configuration: options.farewell
      ? { mode: 1, revision: 'c', relays: [], media: [], invalid: [], farewell: true }
      : { mode: 2, revision: 'c', relays: (options.relays ?? [R1, R2]).map(id => ({ id, url: id, aliases: [id] })), media: [], invalid: [] },
      rows: options.rows ?? [wrapRow('11'.repeat(32))] }) }),
    wrapPublication: () => port,
  } as unknown as Fathom;
  const synced = vi.fn(), onError = vi.fn(), blocked = vi.fn(), identityRefused = vi.fn(), farewellDone = vi.fn(), keysWaiting = vi.fn(), ownKeysWait = vi.fn(), keysLeftOut = vi.fn(), unsent = vi.fn();
  const transport: WrapTransport = { beginFactPublication: vi.fn(),
    ...(options.identity ? { beginIdentityPublication: (input: { endpoint: { id: string } }) => ({ result: Promise.resolve(options.identity!(input.endpoint.id)), settled: Promise.resolve() }) } : {}) };
  const publisher = createWrapPublisher({ core, live: () => true, transport, clock, timers: clock, synced, onError, blocked, keysWaiting, ownKeysWait, keysLeftOut, unsent, identityRefused, farewellDone, startDelayMs: 0, ...(options.readingStill ? { readingStill: options.readingStill } : {}), ...(options.idle ? { idle: options.idle } : {}), ...(options.factsRead ? { factsRead: options.factsRead } : {}),
    ...(options.deferred ? { deferred: options.deferred } : {}) });
  return { publisher, core, port, calls, clock, synced, onError, devices, blocked, keysWaiting, ownKeysWait, keysLeftOut, unsent, identityRefused, farewellDone };
}

describe('whether keys and copies are still to go out (spec 05 §5)', () => {
  const row = () => wrapRow('11'.repeat(32)), run = async (h: ReturnType<typeof harness>) => { h.publisher.trigger(); await h.publisher.settled(); h.publisher.stop(); await h.publisher.settled(); };
  it('says so from the moment one is found until enough relays have it', async () => {
    const h = harness({ rows: [row()], answer: async () => ({ kind: 'accepted' }) }); await run(h);
    expect(h.unsent.mock.calls.map(([some]) => some)).toEqual([true, false]);
  });
  it('goes on saying so while a relay refuses it or isn\'t there', async () => {
    for (const outcome of [{ kind: 'refused', note: 'blocked' }, { kind: 'error', code: 'connection' }] as const) { const h = harness({ rows: [row()], answer: async (_, endpoint) => (endpoint === R1 ? { kind: 'accepted' } : outcome) }); await run(h); expect(h.unsent).toHaveBeenLastCalledWith(true); }
  });
  it('doesn\'t count one that is never to go, or not this device\'s to send', async () => {
    for (const reason of ['superseded', 'unsupported-purpose'] as const) { const h = harness({ rows: [row()], prepare: () => ({ kind: 'refused', reason }) }); await run(h); expect(h.unsent).toHaveBeenLastCalledWith(false); }
  });
});

describe('until the family\'s facts are read (spec 04 §5, facts before sending)', () => {
  const [RECORD, KEYS, ROOT] = ['11', '22', '33'].map((byte) => byte.repeat(32)) as [string, string, string];
  const owner = { [RECORD]: 'record', [KEYS]: 'epoch', [ROOT]: 'reroot' } as Record<string, TestLane>;
  const lanes = (which: TestLane, wrapId: string): Prepared => owner[wrapId] === which ? { kind: 'ready', token: Object.freeze({}) as RecordPublicationToken } : { kind: 'refused', reason: 'unsupported-purpose' };
  const sent = (h: ReturnType<typeof harness>) => h.calls.filter((call) => call.startsWith('begin-')).map((call) => call.split(' ')[0]!.slice(6));
  it('makes no keys ready and sends none, also none made ready before, while the record\'s copies go out; then all of them go at the next trigger', async () => {
    let read = false;
    const h = harness({ managing: true, relays: [R1], rows: [wrapRow(KEYS), wrapRow(ROOT), wrapRow(RECORD)], prepare: lanes, factsRead: () => read });
    h.publisher.trigger(); await h.publisher.settled(); h.publisher.trigger(); await h.publisher.settled();
    expect(new Set(sent(h))).toEqual(new Set(['record'])); expect(h.core.ensureRecordFanout).toHaveBeenCalled();
    expect(h.core.ensureFamilyEpochFanout).not.toHaveBeenCalled(); expect(h.core.ensureChildEpochFanout).not.toHaveBeenCalled(); expect(h.keysWaiting).not.toHaveBeenCalled();
    expect(h.ownKeysWait).toHaveBeenLastCalledWith(true);
    read = true; h.publisher.trigger(); await h.publisher.settled(); expect(h.ownKeysWait).toHaveBeenLastCalledWith(false);
    expect(sent(h)).toEqual(expect.arrayContaining(['epoch', 'reroot'])); expect(h.core.ensureFamilyEpochFanout).toHaveBeenCalled(); expect(h.core.ensureChildEpochFanout).toHaveBeenCalled(); expect(h.onError).not.toHaveBeenCalled();
    h.publisher.stop(); await h.publisher.settled();
  });
  it('sends no keys and no roots to a device whose own facts are still being read, but the record, and everything to the others; its own go once they are read', async () => {
    const [MORE, OLD, NEW] = ['44', 'a1', 'b2'].map((byte) => byte.repeat(32)) as [string, string, string]; let reading = true;
    const to = { [RECORD]: OLD, [KEYS]: OLD, [ROOT]: OLD, [MORE]: NEW } as Record<string, string>;
    const sentTo = () => [...new Set(h.calls.filter((call) => call.startsWith('begin-')).map((call) => call.split(' ')[2]))].sort();
    const h = harness({ managing: true, relays: [R1], rows: [KEYS, ROOT, RECORD, MORE].map((id) => wrapRow(id)), readingStill: (device) => reading && device === OLD, factsRead: () => true,
      prepare: (which, wrapId) => { const it: Prepared = wrapId === MORE ? lanes(which, which === 'epoch' ? KEYS : RECORD) : lanes(which, wrapId); return it.kind === 'ready' && !(wrapId === MORE && which !== 'epoch') ? { ...it, recipient: to[wrapId]! } : it.kind === 'ready' ? { kind: 'refused', reason: 'unsupported-purpose' } : it; } });
    h.publisher.trigger(); await h.publisher.settled(); h.publisher.trigger(); await h.publisher.settled();
    expect(sentTo()).toEqual(['11', '44']);
    reading = false; await h.clock.advance(60_000); await h.publisher.settled();
    expect(sentTo()).toEqual(['11', '22', '33', '44']);
    h.publisher.stop(); await h.publisher.settled();
  });
  it('asks once more right before each key goes: what came while it was looked over holds it back', async () => {
    let read = true; const h = harness({ managing: false, relays: [R1], rows: [wrapRow(KEYS), wrapRow(ROOT)], prepare: (which, wrapId) => { const it = lanes(which, wrapId); if (it.kind === 'ready') read = false; return it; }, factsRead: () => read });
    h.publisher.trigger(); await h.publisher.settled(); expect(sent(h)).toEqual([]); expect(h.port.releaseEpochPublication).toHaveBeenCalledTimes(1);
    read = true; h.publisher.trigger(); await h.publisher.settled(); expect(sent(h)).toEqual([]);
    h.publisher.stop(); await h.publisher.settled();
  });
  it('looks again by itself within a minute', async () => {
    let read = false;
    const h = harness({ managing: false, relays: [R1], rows: [wrapRow(KEYS)], prepare: lanes, factsRead: () => read });
    h.publisher.trigger(); await h.publisher.settled(); expect(sent(h)).toEqual([]); read = true;
    await h.clock.advance(60_000); await h.publisher.settled(); expect(sent(h)).toEqual(['epoch']);
    h.publisher.stop(); await h.publisher.settled();
  });
});

describe('gift-wrap publisher (spec 05 §5–6)', () => {
  describe('a staging round the snapshot moved under (stale-record): the same record and basis, so nothing else would stage it again', () => {
    const stale = { kind: 'refused', reason: 'stale-record' };
    it('stages the record and the epochs again about 5 s later, with no new trigger, and then leaves them', async () => {
      let refusing = true;
      const h = harness({ rows: [], stage: () => refusing ? stale : undefined, epochs: () => refusing ? stale : undefined });
      h.publisher.trigger(); await h.publisher.settled();
      expect(h.core.ensureRecordFanout).toHaveBeenCalledTimes(1); expect(h.core.ensureFamilyEpochFanout).toHaveBeenCalledTimes(1);
      refusing = false;
      await h.clock.advance(5_000); await h.publisher.settled();
      expect(h.core.ensureRecordFanout).toHaveBeenCalledTimes(2); expect(h.core.ensureFamilyEpochFanout).toHaveBeenCalledTimes(2);
      await h.clock.advance(60_000); await h.publisher.settled();
      expect(h.core.ensureRecordFanout).toHaveBeenCalledTimes(2);
      expect(h.onError).not.toHaveBeenCalled();
      h.publisher.stop(); await h.publisher.settled();
    });
    it('stages again after a stale child round alone, and after a stale devices hello, guardian chain or root-lock sweep', async () => {
      let refusing = true;
      const child = harness({ rows: [], childEpochs: () => refusing ? stale : undefined });
      child.publisher.trigger(); await child.publisher.settled(); refusing = false;
      await child.clock.advance(5_000); await child.publisher.settled();
      expect(child.core.ensureChildEpochFanout).toHaveBeenCalledTimes(2);
      child.publisher.stop(); await child.publisher.settled();
      refusing = true;
      const hello = harness({ rows: [], managing: false, hellos: async () => refusing ? stale : { kind: 'stored', count: 0 } });
      hello.publisher.trigger(); await hello.publisher.settled(); refusing = false;
      await hello.clock.advance(5_000); await hello.publisher.settled();
      expect(hello.core.ensureDevicesHellos).toHaveBeenCalledTimes(2);
      hello.publisher.stop(); await hello.publisher.settled();
      for (const [name, refusal] of [['ensureGuardianChains', stale], ['ensureGuardianRootLocks', { ok: false, reason: 'stale-record' }]] as const) {
        refusing = true;
        const h = harness({ rows: [] }), sweep = vi.fn(async () => refusing ? refusal : name === 'ensureGuardianChains' ? { kind: 'stored', count: 0 } : { ok: true, remaining: false });
        (h.core as unknown as Record<string, unknown>)[name] = sweep;
        h.publisher.trigger(); await h.publisher.settled(); refusing = false;
        await h.clock.advance(5_000); await h.publisher.settled();
        expect(sweep).toHaveBeenCalledTimes(2);
        h.publisher.stop(); await h.publisher.settled();
      }
    });
    it('keeps to one staging per 5 s while the snapshot keeps moving, and stops on stop', async () => {
      const h = harness({ rows: [], stage: () => stale });
      h.publisher.trigger(); await h.publisher.settled();
      await h.clock.advance(4_999); await h.publisher.settled(); expect(h.core.ensureRecordFanout).toHaveBeenCalledTimes(1);
      await h.clock.advance(1); await h.publisher.settled(); expect(h.core.ensureRecordFanout).toHaveBeenCalledTimes(2);
      h.publisher.stop(); await h.publisher.settled();
      await h.clock.advance(60_000); await h.publisher.settled(); expect(h.core.ensureRecordFanout).toHaveBeenCalledTimes(2);
    });
    describe('a trigger while the re-stage is held (the core settles on every ingest, so triggers come back to back)', () => {
      it('does not stage early, however many arrive, and the held timer stages once at 5 s', async () => {
        const h = harness({ rows: [], stage: () => stale });
        h.publisher.trigger(); await h.publisher.settled();
        for (let i = 0; i < 7; i++) { h.publisher.trigger(); await h.publisher.settled(); }
        expect(h.core.ensureRecordFanout).toHaveBeenCalledTimes(1);
        await h.clock.advance(5_000); await h.publisher.settled();
        expect(h.core.ensureRecordFanout).toHaveBeenCalledTimes(2);
        h.publisher.stop(); await h.publisher.settled();
      });
      it('does not push the due time out: triggers every second still see the round at 5 s from the cut-short one', async () => {
        const h = harness({ rows: [], stage: () => stale });
        h.publisher.trigger(); await h.publisher.settled();
        for (let i = 0; i < 4; i++) { await h.clock.advance(1_000); h.publisher.trigger(); await h.publisher.settled(); expect(h.core.ensureRecordFanout).toHaveBeenCalledTimes(1); }
        await h.clock.advance(1_000); await h.publisher.settled();
        expect(h.core.ensureRecordFanout).toHaveBeenCalledTimes(2);
        h.publisher.stop(); await h.publisher.settled();
      });
      it('does not lose the request: a trigger in the hold alone leaves the staging due at 5 s', async () => {
        let refusing = true;
        const h = harness({ rows: [], stage: () => refusing ? stale : undefined });
        h.publisher.trigger(); await h.publisher.settled();
        await h.clock.advance(2_000); refusing = false; h.publisher.trigger(); await h.publisher.settled();
        expect(h.core.ensureRecordFanout).toHaveBeenCalledTimes(1);
        await h.clock.advance(3_000); await h.publisher.settled();
        expect(h.core.ensureRecordFanout).toHaveBeenCalledTimes(2);
        h.publisher.stop(); await h.publisher.settled();
      });
      it('still publishes the rows already staged on a trigger in the hold', async () => {
        const h = harness({ stage: () => stale });
        h.publisher.trigger(); await h.publisher.settled();
        const begun = () => h.calls.filter(call => call.startsWith('begin-')).length, before = begun();
        expect(before).toBeGreaterThan(0);
        h.publisher.trigger(); await h.publisher.settled();
        expect(h.core.ensureRecordFanout).toHaveBeenCalledTimes(1);
        expect(begun()).toBeGreaterThan(before);
        h.publisher.stop(); await h.publisher.settled();
      });
      it('after a round that was not cut short, the next trigger stages at once', async () => {
        let refusing = true;
        const h = harness({ rows: [], stage: () => refusing ? stale : undefined });
        h.publisher.trigger(); await h.publisher.settled();
        refusing = false;
        await h.clock.advance(5_000); await h.publisher.settled();
        expect(h.core.ensureRecordFanout).toHaveBeenCalledTimes(2);
        // Clean: a changed basis now stages straight away, with no hold.
        h.devices.set('c'.repeat(64), { device: 'c'.repeat(64), person: PERSON, bindingFactId: '9'.repeat(64), cut: null, cuts: [] });
        h.publisher.trigger(); await h.publisher.settled();
        expect(h.core.ensureRecordFanout).toHaveBeenCalledTimes(3);
        h.publisher.stop(); await h.publisher.settled();
      });
      it('stop during the hold stages nothing later', async () => {
        const h = harness({ rows: [], stage: () => stale });
        h.publisher.trigger(); await h.publisher.settled();
        h.publisher.trigger(); await h.publisher.settled();
        h.publisher.stop(); await h.publisher.settled();
        await h.clock.advance(60_000); await h.publisher.settled();
        expect(h.core.ensureRecordFanout).toHaveBeenCalledTimes(1);
      });
    });
    it('a fan-out whose failed list reports stale-record or busy for one scope stages again 5 s later', async () => {
      for (const reason of ['stale-record', 'busy']) {
        let failing = true;
        const h = harness({ rows: [] }), child = h.core.ensureChildEpochFanout as unknown as ReturnType<typeof vi.fn>;
        const base = { kind: 'unchanged' as const, recordId: 'e'.repeat(64), created: 0, existing: 2, remaining: 0, waitingForBindings: 0, dispatch: 'blocked' as const };
        child.mockImplementation(async () => ({ ...base, failed: failing ? [reason] : [] }));
        h.publisher.trigger(); await h.publisher.settled(); failing = false;
        expect(child).toHaveBeenCalledTimes(1);
        await h.clock.advance(4_999); await h.publisher.settled(); expect(child).toHaveBeenCalledTimes(1);
        await h.clock.advance(1); await h.publisher.settled(); expect(child).toHaveBeenCalledTimes(2);
        await h.clock.advance(60_000); await h.publisher.settled(); expect(child).toHaveBeenCalledTimes(2);
        expect(h.onError).not.toHaveBeenCalled();
        h.publisher.stop(); await h.publisher.settled();
      }
    });
  });
  it('stages the record (managing guardian) and the epochs (adult), then offers each staged wrap to each relay, one at a time', async () => {
    const h = harness({ rows: [wrapRow('11'.repeat(32)), factRow('22'.repeat(32), { [R1]: sent, [R2]: sent })] });
    h.publisher.trigger(); await h.publisher.settled();
    expect(h.calls).toEqual(['retire', 'stage-record', 'stage-epochs', 'stage-child-epochs',
      `prepare-record 11 ${R1}`, `begin-record record 11 ${R1}`, `prepare-record 11 ${R2}`, `begin-record record 11 ${R2}`]);
    expect(h.synced).toHaveBeenCalledTimes(2); expect(h.onError).not.toHaveBeenCalled();
  });

  it('waits for the outbox driver\'s admitted work to settle before staging or sending anything', async () => {
    let release!: () => void; const idle = new Promise<void>(yes => { release = yes; });
    const h = harness({ idle: () => idle });
    h.publisher.trigger(); await flush();
    expect(h.calls).toEqual([]);
    release(); await h.publisher.settled();
    expect(h.calls.filter(call => call.startsWith('begin'))).toHaveLength(2);
  });

  it('pause cancels the dispatch in flight, resolves once it has physically settled, and a later trigger starts again', async () => {
    let settle!: () => void; const physical = new Promise<void>(yes => { settle = yes; });
    let abortedAt: number | null = null;
    const h = harness();
    const port = h.port as unknown as { prepareRecordPublication: (input: { signal: AbortSignal }) => Promise<unknown>; beginRecordPublication: unknown };
    const prepare = port.prepareRecordPublication;
    port.prepareRecordPublication = async input => { input.signal.addEventListener('abort', () => { abortedAt = h.calls.length; }); return prepare(input); };
    port.beginRecordPublication = vi.fn(() => ({ result: physical.then(() => ({ kind: 'unavailable' as const, reason: 'stale-capability' as const })), settled: physical }));
    h.publisher.trigger(); await flush();
    let paused = false; const pausing = h.publisher.pause().then(() => { paused = true; });
    await flush(); expect(abortedAt).not.toBeNull(); expect(paused).toBe(false);
    settle(); await pausing; expect(paused).toBe(true);
    port.beginRecordPublication = vi.fn(() => ({ result: Promise.resolve({ kind: 'completed' as const, outcome: { kind: 'accepted' as const }, receipt: 'applied' as const }), settled: Promise.resolve() }));
    h.publisher.trigger(); await h.publisher.settled();
    expect(port.beginRecordPublication).toHaveBeenCalled();
    h.publisher.stop();
  });

  it('runs a trigger that arrived while a paused run wound down, or right after the pause, once the pause has settled', async () => {
    let settle!: () => void; const physical = new Promise<void>(yes => { settle = yes; });
    const h = harness();
    const port = h.port as unknown as { beginRecordPublication: unknown };
    port.beginRecordPublication = vi.fn(() => ({ result: physical.then(() => ({ kind: 'unavailable' as const, reason: 'stale-capability' as const })), settled: physical }));
    h.publisher.trigger(); await flush();
    const pausing = h.publisher.pause();
    h.publisher.trigger();
    port.beginRecordPublication = vi.fn(() => ({ result: Promise.resolve({ kind: 'completed' as const, outcome: { kind: 'accepted' as const }, receipt: 'applied' as const }), settled: Promise.resolve() }));
    settle(); await pausing; await flush(); await h.publisher.settled();
    expect(port.beginRecordPublication).toHaveBeenCalled();
    // Idle: a pause and a trigger at once (a configuration change) still runs after the pause.
    (port.beginRecordPublication as ReturnType<typeof vi.fn>).mockClear();
    const idle = h.publisher.pause(); h.publisher.trigger(); await idle; await flush(); await h.publisher.settled();
    expect(port.beginRecordPublication).toHaveBeenCalled();
    h.publisher.stop();
  });

  it('lets a fact due for a relay go first: wraps for that relay wait, the others go', async () => {
    const h = harness({ rows: [wrapRow('11'.repeat(32)), factRow('22'.repeat(32), { [R2]: sent })] });
    h.publisher.trigger(); await h.publisher.settled();
    expect(h.calls.filter(call => call.startsWith('begin'))).toEqual([`begin-record record 11 ${R2}`]);
    h.publisher.stop();
  });

  it('does not hold a relay\'s wraps behind a fact the outbox driver itself holds back', async () => {
    const fact = '22'.repeat(32);
    const h = harness({ rows: [wrapRow('11'.repeat(32)), factRow(fact, { [R2]: sent })], deferred: revision => revision === 'r' ? [{ key: { type: 'event', ref: fact }, endpoint: R1 }] : [] });
    h.publisher.trigger(); await h.publisher.settled();
    expect(h.calls.filter(call => call.startsWith('begin'))).toEqual([`begin-record record 11 ${R1}`, `begin-record record 11 ${R2}`]);
    h.publisher.stop();
  });

  it('counts a fact due on every relay, not only on the four the driver could send to at once', async () => {
    const relays = Array.from({ length: 6 }, (_, i) => `wss://r${i}.example`);
    const h = harness({ relays, rows: [wrapRow('11'.repeat(32)), factRow('22'.repeat(32))] });
    h.publisher.trigger(); await h.publisher.settled();
    expect(h.calls.filter(call => call.startsWith('begin'))).toEqual([]);
    h.publisher.stop();
  });

  it('leaves the publication slots to facts while they are due on four relays or more', async () => {
    const relays = Array.from({ length: 5 }, (_, i) => `wss://r${i}.example`);
    const fact = factRow('22'.repeat(32), { [relays[4]!]: sent }), h = harness({ relays, rows: [wrapRow('11'.repeat(32)), fact] });
    h.publisher.trigger(); await h.publisher.settled();
    expect(h.calls.filter(call => call.startsWith('begin'))).toEqual([]);
    for (const relay of relays) fact.row.relays[relay] = sent;
    await h.clock.advance(5_000); await flush(); await h.publisher.settled();
    expect(h.calls.filter(call => call.startsWith('begin'))).toHaveLength(5);
    h.publisher.stop();
  });

  it('a relay a fact has just taken holds back only that relay\'s wraps, not the pass', async () => {
    const h = harness({ rows: [wrapRow('11'.repeat(32)), wrapRow('22'.repeat(32))],
      prepare: (which, _wrapId, endpoint) => endpoint === R1 ? { kind: 'refused', reason: 'attempt-in-flight' } : which === 'record' ? { kind: 'ready', token: Object.freeze({}) as RecordPublicationToken } : { kind: 'refused', reason: 'unsupported-purpose' } });
    h.publisher.trigger(); await h.publisher.settled();
    expect(h.calls.filter(call => call.startsWith('begin'))).toEqual([`begin-record record 11 ${R2}`, `begin-record record 22 ${R2}`]);
    h.publisher.stop();
  });

  describe('repair of root locks (spec 05 §6)', () => {
    const LOCK = '11'.repeat(32), RECORD = '22'.repeat(32);
    const ready = (): Prepared => ({ kind: 'ready', token: Object.freeze({}) as RecordPublicationToken });
    const repairs = (h: ReturnType<typeof harness>) => h.calls.filter(call => call.startsWith('begin'));

    it('offers each lock again to each relay that took it, once, and no other wrap; without being asked it sends nothing', async () => {
      const h = harness({ rows: [wrapRow(LOCK, { [R1]: sent, [R2]: sent }), wrapRow(RECORD, { [R1]: sent, [R2]: sent })], locks: [LOCK], prepare: ready, answer: async () => ({ kind: 'accepted' }) });
      h.publisher.trigger(); await h.publisher.settled(); expect(repairs(h)).toEqual([]);
      const answered = new Set<string>();
      expect(await h.publisher.repairLocks(answered)).toBe(true); await h.publisher.settled();
      expect(repairs(h)).toEqual([`begin-reroot repair 11 ${R1}`, `begin-reroot repair 11 ${R2}`]); expect(answered.size).toBe(2);
      h.publisher.trigger(); await h.publisher.settled(); expect(repairs(h)).toHaveLength(2);
      h.publisher.stop();
    });

    it('waits behind a fact due there, tries a relay that is down again later, and is done once every relay has answered, a refusal included', async () => {
      let back = false;
      const fact = factRow('33'.repeat(32), { [R2]: sent });
      const h = harness({ rows: [wrapRow(LOCK, { [R1]: sent, [R2]: sent }), fact], locks: [LOCK], prepare: ready,
        answer: async (_wrapId, endpoint) => endpoint === R1 ? { kind: 'refused', note: 'blocked: no' } : back ? { kind: 'accepted' } : { kind: 'error', code: 'timeout' } });
      let done: boolean | null = null; void h.publisher.repairLocks(new Set()).then(all => { done = all; }); await flush(); await h.publisher.settled();
      expect(repairs(h)).toEqual([`begin-reroot repair 11 ${R2}`]);
      fact.row.relays[R1] = sent; await h.clock.advance(5_000); await flush(); await h.publisher.settled();
      expect(repairs(h)).toEqual([`begin-reroot repair 11 ${R2}`, `begin-reroot repair 11 ${R1}`]); expect(done).toBeNull();
      back = true; await h.clock.advance(30_000); await flush(); await h.publisher.settled();
      expect(repairs(h)).toHaveLength(3); expect(done).toBe(true);
      h.publisher.stop();
    });

    it('answers false when it stops first, and a later publisher goes on from what was answered', async () => {
      const rows = [wrapRow(LOCK, { [R1]: sent, [R2]: sent })], answered = new Set<string>();
      const first = harness({ rows, locks: [LOCK], prepare: ready, answer: async (_wrapId, endpoint) => endpoint === R1 ? { kind: 'accepted' } : { kind: 'error', code: 'connection' } });
      const asked = first.publisher.repairLocks(answered); await flush(); await first.publisher.settled(); first.publisher.stop();
      expect(await asked).toBe(false); expect(await first.publisher.repairLocks(answered)).toBe(false);
      const next = harness({ rows, locks: [LOCK], prepare: ready, answer: async () => ({ kind: 'accepted' }) });
      expect(await next.publisher.repairLocks(answered)).toBe(true); expect(repairs(next)).toEqual([`begin-reroot repair 11 ${R2}`]);
      next.publisher.stop();
    });
  });

  it('a storage error while the root locks are listed is reported, and the ordinary round keeps its next wake-up', async () => {
    const LOCK = '11'.repeat(32), RECORD = '22'.repeat(32);
    const h = harness({ rows: [wrapRow(LOCK, { [R1]: sent, [R2]: sent }), wrapRow(RECORD, { [R2]: sent })], locks: [LOCK],
      prepare: () => ({ kind: 'ready', token: Object.freeze({}) as RecordPublicationToken }), answer: async (wrapId) => wrapId === RECORD ? { kind: 'refused', note: 'blocked: not yet' } : { kind: 'accepted' } });
    const failure = new Error('storage'), record = () => h.calls.filter(call => call.startsWith('begin') && call.includes(' 22 '));
    (h.port as unknown as { identityRootLocks: ReturnType<typeof vi.fn> }).identityRootLocks = vi.fn(async () => [LOCK]).mockRejectedValueOnce(failure);
    const done = h.publisher.repairLocks(new Set()); await flush(); await h.publisher.settled();
    expect(h.onError).toHaveBeenCalledWith(failure); expect(record()).toHaveLength(1);
    await h.clock.advance(5_000); await flush(); await h.publisher.settled(); expect(record()).toHaveLength(2);
    expect(await done).toBe(true); h.publisher.stop();
  });

  describe('repair of root locks and a relay that cannot take them (spec 05 §6)', () => {
    const LOCKS = ['11', '22', '33'].map(value => value.repeat(32));
    it.each([{ kind: 'unavailable', reason: 'authentication-required' }, { kind: 'error', code: 'timeout' }] as const)('asks it once a run ($kind), and gives up on it once it has failed three runs over an hour, so that the pass ends', async outcome => {
      const h = harness({ rows: LOCKS.map(lock => wrapRow(lock, { [R1]: sent, [R2]: sent })), locks: LOCKS, prepare: () => ({ kind: 'ready', token: Object.freeze({}) as RecordPublicationToken }),
        answer: async (_wrapId, endpoint) => endpoint === R1 ? outcome : { kind: 'accepted' } });
      const begun = (endpoint: string) => h.calls.filter(call => call.startsWith('begin') && call.endsWith(endpoint));
      let done: boolean | null = null; void h.publisher.repairLocks(new Set()).then(all => { done = all; }); await flush(); await h.publisher.settled();
      expect(begun(R1)).toHaveLength(1); expect(begun(R2)).toHaveLength(3);
      const pass = async (minutes: number) => { for (let i = 0; i < minutes * 6; i++) { await h.clock.advance(10_000); await flush(); await h.publisher.settled(); } };
      // Offline for some minutes is no reason to leave it out until next week.
      await pass(55); expect(done).toBeNull(); expect(begun(R1).length).toBeGreaterThan(3);
      await pass(20); expect(done).toBe(true); expect(begun(R2)).toHaveLength(3);
      const asked = begun(R1).length; await pass(30); expect(begun(R1)).toHaveLength(asked);
      h.publisher.stop();
    });

    it('ends too while an ordinary gift wrap waits for that relay, which the ordinary round then tries first', async () => {
      const waiting = wrapRow('44'.repeat(32), { [R2]: sent });
      const h = harness({ rows: [wrapRow(LOCKS[0]!, { [R1]: sent, [R2]: sent }), waiting], locks: [LOCKS[0]!], prepare: () => ({ kind: 'ready', token: Object.freeze({}) as RecordPublicationToken }),
        answer: async (_wrapId, endpoint) => endpoint === R1 ? { kind: 'error', code: 'connection' } : { kind: 'accepted' } });
      let done: boolean | null = null; void h.publisher.repairLocks(new Set()).then(all => { done = all; });
      for (let i = 0; i < 50; i++) { await h.clock.advance(60_000); await flush(); await h.publisher.settled(); }
      expect(done).toBeNull();
      for (let i = 0; i < 30; i++) { await h.clock.advance(60_000); await flush(); await h.publisher.settled(); }
      expect(done).toBe(true); h.publisher.stop();
    });

    it('does not count an attempt this device could not make', async () => {
      let local = true;
      const h = harness({ rows: [wrapRow(LOCKS[0]!, { [R1]: sent, [R2]: sent })], locks: [LOCKS[0]!], prepare: () => ({ kind: 'ready', token: Object.freeze({}) as RecordPublicationToken }),
        answer: async (_wrapId, endpoint) => endpoint === R1 && local ? { kind: 'unavailable', reason: 'cancelled' } : { kind: 'accepted' } });
      let done: boolean | null = null; void h.publisher.repairLocks(new Set()).then(all => { done = all; });
      for (let i = 0; i < 120; i++) { await h.clock.advance(60_000); await flush(); await h.publisher.settled(); }
      expect(done).toBeNull();
      local = false; for (let i = 0; i < 11; i++) { await h.clock.advance(60_000); await flush(); await h.publisher.settled(); }
      expect(done).toBe(true); expect(h.calls.filter(call => call.startsWith('begin') && call.endsWith(R1)).length).toBeGreaterThan(1);
      h.publisher.stop();
    });

    it('still gives that relay the other gift wraps in the same run', async () => {
      const fresh = wrapRow('44'.repeat(32), { [R1]: sent, [R2]: sent }), rows = [wrapRow(LOCKS[0]!, { [R1]: sent, [R2]: sent }), fresh];
      const h = harness({ rows, locks: [LOCKS[0]!], prepare: () => ({ kind: 'ready', token: Object.freeze({}) as RecordPublicationToken }),
        answer: async (wrapId, endpoint) => {
          if (wrapId !== LOCKS[0] || endpoint !== R1) return { kind: 'accepted' };
          // Queued while the relay turns the lock down: it goes in the next round of this run.
          delete (fresh.row.relays as Record<string, unknown>)[R1]; h.publisher.trigger();
          return { kind: 'unavailable', reason: 'authentication-required' };
        } });
      void h.publisher.repairLocks(new Set()); await flush(); await h.publisher.settled();
      expect(h.calls.some(call => call.startsWith('begin') && call.includes(' 44 ') && call.endsWith(R1))).toBe(true);
      h.publisher.stop();
    });
  });

  describe('a relay that never answers (spec 05 §5)', () => {
    /** Twenty wraps; R2 takes ten seconds of fake time and then ends as `down()` says, null once it is back. */
    function silent(down: () => RecordRelayOutcome | null) {
      const rows = Array.from({ length: 20 }, (_, i) => wrapRow((i + 16).toString(16).repeat(32)));
      const begun: { wrap: string; endpoint: string; at: number }[] = [];
      const h = harness({ rows, answer: (wrapId, endpoint) => {
        begun.push({ wrap: wrapId.slice(0, 2), endpoint, at: h.clock.nowSeconds() });
        const outcome = endpoint === R2 ? down() : null;
        return outcome === null ? Promise.resolve({ kind: 'accepted' }) : new Promise<RecordRelayOutcome>(resolve => { h.clock.schedule(10_000, () => resolve(outcome)); });
      } });
      const quiet = async () => { for (let n = 0; n < 40; n++) await flush(); };
      // What was asked for at this second starts in it, before the clock moves.
      const pass = async (seconds: number) => { await quiet(); for (let i = 0; i < seconds; i++) { await h.clock.advance(1_000); await quiet(); } };
      const to = (endpoint: string) => begun.filter(value => value.endpoint === endpoint);
      return { ...h, begun, pass, to, started: h.clock.nowSeconds() };
    }

    it.each(['timeout', 'connection'] as const)('costs one %s a run, not one for each wrap: every wrap reaches the other relay after it', async code => {
      const h = silent(() => ({ kind: 'error', code }));
      h.publisher.trigger(); await h.pass(11);
      expect(new Set(h.to(R1).map(value => value.wrap)).size).toBe(20);
      expect(h.to(R1).every(value => value.at <= h.started + 10)).toBe(true);
      expect(h.to(R2)).toHaveLength(1);
      h.publisher.stop();
    });

    it('is tried again when the receipt that failed there is due, with another wrap first each run, and takes them all once it is back', async () => {
      let back = false;
      const h = silent(() => back ? null : { kind: 'error', code: 'timeout' });
      h.publisher.trigger(); await h.pass(14);
      expect(h.to(R2)).toHaveLength(1);
      // Failed at 10 s with a first back-off of 5 s: the next run is at 15 s, and does not start with the wrap that paid the last time.
      await h.pass(2);
      expect(h.to(R2).map(value => value.at)).toEqual([h.started, h.started + 15]);
      await h.pass(40);
      const tried = h.to(R2).map(value => value.wrap);
      expect(tried.length).toBeGreaterThan(2); expect(new Set(tried).size).toBe(tried.length);
      back = true; await h.pass(180);
      expect(new Set(h.to(R2).map(value => value.wrap)).size).toBe(20);
      h.publisher.stop();
    });

    it('is not passed over for an answer: a relay that refuses each wrap is still offered every one', async () => {
      const rows = Array.from({ length: 5 }, (_, i) => wrapRow((i + 16).toString(16).repeat(32)));
      const h = harness({ rows, answer: async (_wrapId, endpoint) => endpoint === R2 ? { kind: 'refused', note: 'blocked: no' } : { kind: 'accepted' } });
      h.publisher.trigger(); await h.publisher.settled();
      expect(h.calls.filter(call => call.startsWith('begin') && call.endsWith(R2))).toHaveLength(5);
      h.publisher.stop();
    });
  });

  it('says so, once, when the family record is too large to publish, and clears it once a staging succeeds', async () => {
    let refuse = true;
    const h = harness({ stage: () => refuse ? { kind: 'refused', reason: 'envelope-too-large' } : undefined });
    h.publisher.trigger(); await h.publisher.settled();
    expect(h.blocked).toHaveBeenLastCalledWith('record-too-large');
    // Not staged again (no retry loop) while nothing changed.
    h.calls.length = 0; h.publisher.trigger(); await h.publisher.settled();
    expect(h.calls.filter(call => call === 'stage-record')).toEqual([]);
    refuse = false; (h.core as unknown as { keyAccessRevision: string }).keyAccessRevision = 'k2';
    h.publisher.trigger(); await h.publisher.settled();
    expect(h.blocked).toHaveBeenLastCalledWith(null);
    h.publisher.stop();
  });

  it('stages again after a re-bind that keeps the number of bindings', async () => {
    const h = harness();
    h.publisher.trigger(); await h.publisher.settled();
    h.calls.length = 0; h.publisher.trigger(); await h.publisher.settled();
    expect(h.calls.filter(call => call.startsWith('stage'))).toEqual([]);
    h.devices.set('d'.repeat(64), { device: 'd'.repeat(64), person: PERSON, bindingFactId: '0'.repeat(64), cut: null, cuts: [] });
    h.calls.length = 0; h.publisher.trigger(); await h.publisher.settled();
    expect(h.calls.filter(call => call.startsWith('stage'))).toEqual(['stage-record', 'stage-epochs', 'stage-child-epochs']);
    h.publisher.stop();
  });

  it('a failed child or audience scope: a store failure stages the round again; one waiting on a binding or keys waits for the basis; a lasting refusal is reported', async () => {
    const h = harness(), child = h.core.ensureChildEpochFanout as unknown as ReturnType<typeof vi.fn>;
    const base = { kind: 'unchanged' as const, recordId: 'e'.repeat(64), created: 0, existing: 2, remaining: 0, waitingForBindings: 0, dispatch: 'blocked' as const };
    const stages = (): string[] => h.calls.filter(call => call.startsWith('stage'));
    child.mockImplementation(async () => { h.calls.push('stage-child-epochs'); return { ...base, failed: ['storage-error'] }; });
    h.publisher.trigger(); await h.publisher.settled();
    // The other scopes' wraps were staged, but the basis is not recorded: the next run stages again.
    h.calls.length = 0; h.publisher.trigger(); await h.publisher.settled();
    expect(stages().slice(0, 3)).toEqual(['stage-record', 'stage-epochs', 'stage-child-epochs']);
    expect(h.onError).not.toHaveBeenCalled();
    // Waiting on a binding or keys: nothing reported, and the basis is recorded (their arrival changes it).
    child.mockImplementation(async () => { h.calls.push('stage-child-epochs'); return { ...base, failed: ['state-not-ready', 'missing-keys'] }; });
    h.calls.length = 0; h.publisher.trigger(); await h.publisher.settled();
    h.calls.length = 0; h.publisher.trigger(); await h.publisher.settled();
    expect(stages()).toEqual([]);
    expect(h.onError).not.toHaveBeenCalled();
    // A refusal that cannot pass by itself (a malformed local config) is reported once per basis.
    h.devices.set('d'.repeat(64), { device: 'd'.repeat(64), person: PERSON, bindingFactId: '0'.repeat(64), cut: null, cuts: [] });
    child.mockImplementation(async () => { h.calls.push('stage-child-epochs'); return { ...base, failed: ['invalid-local-state'] }; });
    h.calls.length = 0; h.publisher.trigger(); await h.publisher.settled();
    expect(h.onError).toHaveBeenCalledWith(new Error('gift-wrap staging refused for one scope: invalid-local-state'));
    h.calls.length = 0; h.publisher.trigger(); await h.publisher.settled();
    expect(stages()).toEqual([]);
    h.publisher.stop();
  });

  it('backs off one wrap whose proof hit a local storage error and goes on with the others', async () => {
    const bad = '11'.repeat(32), good = '33'.repeat(32);
    const h = harness({ rows: [wrapRow(bad), wrapRow(good)], prepare: (_which, wrapId) => wrapId === bad ? { kind: 'refused', reason: 'storage-error' } : { kind: 'ready', token: Object.freeze({}) as RecordPublicationToken } });
    h.publisher.trigger(); await h.publisher.settled();
    expect(h.calls.filter(call => call.startsWith('begin'))).toEqual([`begin-record record 33 ${R1}`, `begin-record record 33 ${R2}`]);
    expect(h.onError).toHaveBeenCalled();
    // Not retried every few seconds: its own backoff (30 s first).
    h.calls.length = 0; await h.clock.advance(6_000); await flush(); await h.publisher.settled();
    expect(h.calls.filter(call => call.startsWith(`prepare-record 11`))).toEqual([]);
    await h.clock.advance(30_000); await flush(); await h.publisher.settled();
    expect(h.calls.filter(call => call.startsWith(`prepare-record 11`)).length).toBeGreaterThan(0);
    h.publisher.stop();
  });

  it('on a non-managing adult stages only epochs and publishes through the epoch proof', async () => {
    const h = harness({ managing: false, prepare: which => which === 'record' ? { kind: 'refused', reason: 'not-managing' } : { kind: 'ready', token: Object.freeze({}) as RecordPublicationToken } });
    h.publisher.trigger(); await h.publisher.settled();
    expect(h.core.ensureRecordFanout).not.toHaveBeenCalled();
    expect(h.calls.filter(call => call.startsWith('begin'))).toEqual([`begin-epoch epoch 11 ${R1}`, `begin-epoch epoch 11 ${R2}`]);
    // The purpose is remembered: a later pass tries the epoch proof first.
    h.calls.length = 0; h.publisher.trigger(); await h.publisher.settled();
    // Staging is not repeated while the record, key access and bindings are unchanged.
    expect(h.calls[0]).toBe(`prepare-epoch 11 ${R1}`);
  });

  it('publishes a re-root wrap (identity root lock, device root delivery, root hello) through the re-root proof', async () => {
    const h = harness({ prepare: which => which === 'reroot' ? { kind: 'ready', token: Object.freeze({}) as RecordPublicationToken } : { kind: 'refused', reason: 'unsupported-purpose' } });
    h.publisher.trigger(); await h.publisher.settled();
    expect(h.calls.filter(call => call.startsWith('begin'))).toEqual([`begin-reroot reroot 11 ${R1}`, `begin-reroot reroot 11 ${R2}`]);
    // Remembered: the second relay went straight to the re-root proof.
    expect(h.calls.filter(call => call.startsWith('prepare')).slice(3)).toEqual([`prepare-reroot 11 ${R2}`]);
  });

  it('offers the envelopes of the record version that changed storage to the relays it left too (spec 05 §1)', async () => {
    const OLD = 'wss://old.example';
    const h = harness({ rows: [{ ...wrapRow('11'.repeat(32)), extra: [{ id: OLD, url: OLD, aliases: [OLD] }] }, wrapRow('44'.repeat(32))] });
    h.publisher.trigger(); await h.publisher.settled();
    expect(h.calls.filter(call => call.startsWith('begin'))).toEqual([`begin-record record 11 ${R1}`, `begin-record record 11 ${R2}`, `begin-record record 11 ${OLD}`,
      `begin-record record 44 ${R1}`, `begin-record record 44 ${R2}`]);
  });

  it('2 -> 1: stages the switching version\'s envelopes once more and offers them only to the relays it left, then says the farewell is done (spec 05 §1)', async () => {
    const OLD = 'wss://old.example', old = [{ id: OLD, url: OLD, aliases: [OLD] }];
    const fact = { ...factRow('22'.repeat(32), { [OLD]: sent }), extra: old };
    const h = harness({ farewell: true, rows: [{ ...wrapRow('11'.repeat(32)), extra: old }, wrapRow('44'.repeat(32)), fact] });
    h.publisher.trigger(); await h.publisher.settled();
    // No epoch staging and nothing to the family's relays (there are none in mode 1); the wrap not marked for the old relays is not offered.
    expect(h.calls).toEqual(['retire', 'stage-record', `prepare-record 11 ${OLD}`, `begin-record record 11 ${OLD}`]);
    // The envelope's receipt is not in yet: not done.
    expect(h.farewellDone).toHaveBeenLastCalledWith(false);
    const answered = harness({ farewell: true, rows: [{ ...wrapRow('11'.repeat(32), { [OLD]: sent }), extra: old }, { ...factRow('22'.repeat(32), { [OLD]: { state: 'refused', attempts: 1, nextAt: null } }), extra: old }] });
    answered.publisher.trigger(); await answered.publisher.settled();
    expect(answered.calls.some(call => call.startsWith('begin'))).toBe(false);
    expect(answered.farewellDone).toHaveBeenLastCalledWith(true);
    // Only the managing guardian's device (the one that switched) says goodbye.
    // One an old relay will not be sent for its size (it refused another as large) has its answer too.
    const large = harness({ farewell: true, rows: [{ ...wrapRow('11'.repeat(32)), extra: old, tooLarge: [OLD] }] });
    large.publisher.trigger(); await large.publisher.settled();
    expect(large.calls.filter(call => call.startsWith('begin'))).toEqual([]); expect(large.farewellDone).toHaveBeenLastCalledWith(true);
    const other = harness({ farewell: true, managing: false, rows: [{ ...wrapRow('11'.repeat(32)), extra: old }] });
    other.publisher.trigger(); await other.publisher.settled();
    expect(other.calls).toEqual([]);
  });

  it('continues bounded farewell history staging on the existing timer and never completes before all rounds', async () => {
    const OLD = 'wss://old.example', old = [{ id: OLD, url: OLD, aliases: [OLD] }];
    let calls = 0;
    const h = harness({ farewell: true, rows: [{ ...factRow('22'.repeat(32), { [OLD]: sent }), extra: old }],
      history: () => ({ kind: ++calls <= 8 ? 'committed' : 'unchanged', created: calls <= 8 ? 8 : 0, remaining: calls <= 8 ? 1 : 0, waitingForBindings: 0 }) });
    h.publisher.trigger(); await h.publisher.settled();
    expect(calls).toBe(8); expect(h.farewellDone).toHaveBeenLastCalledWith(false);
    await h.clock.advance(4_999); await h.publisher.settled(); expect(calls).toBe(8);
    await h.clock.advance(1); await h.publisher.settled();
    expect(calls).toBe(9); expect(h.farewellDone).toHaveBeenLastCalledWith(true);
    h.publisher.stop();
  });

  it('refused history staging cannot complete a farewell whose final fact already has every answer', async () => {
    const OLD = 'wss://old.example', old = [{ id: OLD, url: OLD, aliases: [OLD] }];
    const h = harness({ farewell: true, rows: [{ ...factRow('22'.repeat(32), { [OLD]: sent }), extra: old }],
      history: () => ({ kind: 'refused', reason: 'invalid-local-state' }) });
    h.publisher.trigger(); await h.publisher.settled();
    expect(h.farewellDone).toHaveBeenLastCalledWith(false);
    expect(h.onError).toHaveBeenCalled(); h.publisher.stop();
  });

  it('2 -> 1: the guardian chain copy answering "not-mode2" is the state the family is in, not an error (the contacts test saw it logged in the console after leaving mode 2)', async () => {
    const h = harness({ farewell: true, rows: [] });
    const chains = vi.fn(async () => ({ kind: 'refused', reason: 'not-mode2' }));
    (h.core as unknown as Record<string, unknown>).ensureGuardianChains = chains;
    h.publisher.trigger(); await h.publisher.settled();
    expect(chains).toHaveBeenCalled();
    expect(h.onError).not.toHaveBeenCalled();
  });

  it('a devices hello that cannot be stored is reported and does not stop the epoch fan-out', async () => {
    const h = harness({ managing: false, hellos: async () => { throw new Error('store failed'); } });
    h.publisher.trigger(); await h.publisher.settled();
    expect(h.calls).toContain('stage-hellos');
    expect(h.calls).toContain('stage-epochs');
    expect(h.onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'store failed' }));
  });

  it('a wrap staged during the last bounded pass is offered without another trigger (review R5-09: a lost wake-up)', async () => {
    let reads = 0, publisher: { trigger(): void } | null = null;
    // Every pass of the first run reads while a change lands (a trigger); the last one's change is a newly staged wrap, queued after that pass read the queue.
    const h = harness({ get rows() {
      reads++;
      if (reads <= 4) { publisher!.trigger(); return [wrapRow('11'.repeat(32), { [R1]: sent, [R2]: sent })]; }
      return [wrapRow('11'.repeat(32), { [R1]: sent, [R2]: sent }), wrapRow('22'.repeat(32))];
    } });
    publisher = h.publisher;
    h.publisher.trigger(); await h.publisher.settled();
    for (let i = 0; i < 10; i++) { await flush(); await h.publisher.settled(); }
    expect(h.calls.filter(call => call.startsWith('begin'))).toEqual([`begin-record record 22 ${R1}`, `begin-record record 22 ${R2}`]);
    h.publisher.stop();
  });

  it('skips a relay that already accepted the wrap and one whose retry is not due', async () => {
    const h = harness({ rows: [wrapRow('11'.repeat(32), { [R1]: { state: 'ok', attempts: 1, nextAt: null }, [R2]: { state: 'pending', attempts: 1, nextAt: 2_000_000_000 } })] });
    h.publisher.trigger(); await h.publisher.settled();
    expect(h.calls.some(call => call.startsWith('prepare'))).toBe(false);
  });

  it('leaves a wrap no proof holds for (received, an older record\'s) alone until the basis changes', async () => {
    const h = harness({ prepare: () => ({ kind: 'refused', reason: 'unsupported-purpose' }) });
    h.publisher.trigger(); await h.publisher.settled();
    expect(h.calls.filter(call => call.startsWith('prepare'))).toEqual([`prepare-record 11 ${R1}`, `prepare-epoch 11 ${R1}`, `prepare-reroot 11 ${R1}`]);
    h.calls.length = 0; h.publisher.trigger(); await h.publisher.settled();
    expect(h.calls.filter(call => call.startsWith('prepare'))).toEqual([]);
    h.publisher.stop();
  });

  it('retires superseded wraps once per basis, and again in the same run after a proof says one is superseded', async () => {
    const h = harness({ prepare: which => which === 'reroot' ? { kind: 'refused', reason: 'superseded' } : { kind: 'refused', reason: 'unsupported-purpose' } });
    h.publisher.trigger(); await h.publisher.settled();
    expect(h.calls.filter(call => call === 'retire')).toHaveLength(2);
    expect(h.calls.filter(call => call.startsWith('prepare'))).toEqual([`prepare-record 11 ${R1}`, `prepare-epoch 11 ${R1}`, `prepare-reroot 11 ${R1}`]);
    h.calls.length = 0; h.publisher.trigger(); await h.publisher.settled();
    expect(h.calls).toEqual([]);
    h.publisher.stop();
  });

  it('rechecks a devices hello after its proof lost the snapshot, even when the record and keys stayed the same', async () => {
    let stale = true;
    const h = harness({
      managing: false, hellos: async () => ({ kind: 'stored', count: 1 }),
      prepare: which => which !== 'hello' ? { kind: 'refused', reason: 'unsupported-purpose' }
        : stale ? { kind: 'refused', reason: 'stale-record' } : { kind: 'ready', token: Object.freeze({}) as RecordPublicationToken },
    });
    h.publisher.trigger(); await h.publisher.settled();
    expect(h.calls.filter(call => call.startsWith('prepare-hello'))).toEqual([`prepare-hello 11 ${R1}`]);
    expect(h.synced).not.toHaveBeenCalled();
    stale = false;
    await h.clock.advance(4_999); await h.publisher.settled();
    expect(h.synced).not.toHaveBeenCalled();
    await h.clock.advance(1); await h.publisher.settled();
    expect(h.calls.filter(call => call.startsWith('begin'))).toEqual([`begin-hello hello 11 ${R1}`, `begin-hello hello 11 ${R2}`]);
    expect(h.core.ensureDevicesHellos).toHaveBeenCalledTimes(1);
    h.publisher.stop();
  });

  it('stops the pass on a busy capability and comes back later', async () => {
    let busy = true;
    const h = harness({ prepare: () => busy ? { kind: 'refused', reason: 'busy' } : { kind: 'ready', token: Object.freeze({}) as RecordPublicationToken } });
    h.publisher.trigger(); await h.publisher.settled();
    expect(h.calls.filter(call => call.startsWith('prepare'))).toEqual([`prepare-record 11 ${R1}`]);
    busy = false; await h.clock.advance(5_000); await flush(); await h.publisher.settled();
    expect(h.calls.filter(call => call.startsWith('begin'))).toEqual([`begin-record record 11 ${R1}`, `begin-record record 11 ${R2}`]);
    h.publisher.stop();
  });

  it('backs off locally after a dispatch that was not attempted (offline, or AUTH demanded on an identity socket)', async () => {
    const h = harness({ outcome: { kind: 'unavailable', reason: 'offline' } });
    h.publisher.trigger(); await h.publisher.settled();
    expect(h.calls.filter(call => call.startsWith('begin'))).toHaveLength(2);
    h.calls.length = 0; h.publisher.trigger(); await h.publisher.settled();
    expect(h.calls.filter(call => call.startsWith('prepare'))).toEqual([]);
    await h.clock.advance(31_000); await flush(); await h.publisher.settled();
    expect(h.calls.filter(call => call.startsWith('begin'))).toHaveLength(2);
    h.publisher.stop();
  });

  it('says so when every relay asks the identity connection for AUTH, and clears it once a relay takes an identity-addressed wrap', async () => {
    const answers = new Map<string, AttemptOutcome>([[R1, { kind: 'unavailable', reason: 'authorization-unavailable' }], [R2, { kind: 'accepted' }]]);
    const h = harness({ identity: endpoint => answers.get(endpoint)! });
    h.publisher.trigger(); await h.publisher.settled();
    // One relay still takes them: nothing to say.
    expect(h.identityRefused).not.toHaveBeenCalled();
    answers.set(R2, { kind: 'unavailable', reason: 'authorization-unavailable' });
    await h.clock.advance(601_000); await flush(); await h.publisher.settled();
    expect(h.identityRefused.mock.calls).toEqual([[true]]);
    answers.set(R1, { kind: 'accepted' });
    await h.clock.advance(601_000); await flush(); await h.publisher.settled();
    expect(h.identityRefused.mock.calls).toEqual([[true], [false]]);
    h.publisher.stop();
  });

  it('sends each wrap and relay at most once per run even when its receipt does not merge', async () => {
    const h = harness();
    h.publisher.trigger(); await h.publisher.settled();
    // The fake queue never records a receipt: one more pass re-reads it, and sends nothing again.
    expect(h.calls.filter(call => call.startsWith('begin'))).toHaveLength(2);
    h.publisher.stop();
  });

  it('waits a moment after the lane starts before its first pass, whatever triggers arrive meanwhile', async () => {
    const h = harness(), late = createWrapPublisher({ core: h.core, live: () => true, transport: { beginFactPublication: vi.fn() }, clock: h.clock, timers: h.clock, onError: vi.fn() });
    late.trigger(); late.trigger(); await flush();
    expect(h.calls).toEqual([]);
    await h.clock.advance(2_000); await flush(); await late.settled();
    expect(h.calls.filter(call => call.startsWith('begin'))).toHaveLength(2);
    late.stop();
  });

  it('still makes its first pass when a pause lands inside the start delay (a configuration change just after the lane starts)', async () => {
    const h = harness(), late = createWrapPublisher({ core: h.core, live: () => true, transport: { beginFactPublication: vi.fn() }, clock: h.clock, timers: h.clock, onError: vi.fn() });
    late.trigger(); await flush();
    const paused = late.pause(); late.trigger(); await paused; await flush(); await late.settled();
    expect(h.calls.filter(call => call.startsWith('begin'))).toHaveLength(2);
    late.trigger(); await flush(); await late.settled();
    expect(h.calls.filter(call => call.startsWith('begin'))).toHaveLength(4);
    late.stop();
  });

  it('does nothing for a child, a mode-1 family or a read-only tab', async () => {
    const h = harness();
    (h.core as unknown as { writable: boolean }).writable = false;
    h.publisher.trigger(); await h.publisher.settled();
    expect(h.calls).toEqual([]);
  });
});

describe('the capability relay port over the pool view', () => {
  const input = { endpoint: R1, eventId: '33'.repeat(32), eventWire: '{"kind":1059}' };
  it('sends a device-addressed wrap on the device channel and an identity-addressed one only on the identity channel', async () => {
    const beginFactPublication = vi.fn(() => ({ result: Promise.resolve<AttemptOutcome>({ kind: 'unavailable', reason: 'authorization-unavailable' }), settled: Promise.resolve() }));
    const beginIdentityPublication = vi.fn(() => ({ result: Promise.resolve<AttemptOutcome>({ kind: 'unavailable', reason: 'authorization-unavailable' }), settled: Promise.resolve() }));
    const relay = wrapRelay({ beginFactPublication, beginIdentityPublication });
    expect(await relay.publishIdentity(input, new AbortController().signal).result).toEqual({ kind: 'unavailable', reason: 'authentication-required' });
    expect(beginFactPublication).not.toHaveBeenCalled();
    expect(await relay.send(input, new AbortController().signal).result).toEqual({ kind: 'unavailable', reason: 'signer-unreachable' });
    expect(beginIdentityPublication).toHaveBeenCalledOnce();
    expect((beginFactPublication.mock.calls[0] as unknown[])[0]).toEqual({ endpoint: { id: R1, url: R1, aliases: [R1] }, payload: { kind: 'event', eventId: input.eventId, wire: input.eventWire } });
  });
  it('never falls back to the device channel without an identity channel', async () => {
    const beginFactPublication = vi.fn();
    const relay = wrapRelay({ beginFactPublication });
    expect(await relay.publishIdentity(input, new AbortController().signal).result).toEqual({ kind: 'unavailable', reason: 'closed' });
    expect(beginFactPublication).not.toHaveBeenCalled();
  });
  describe('a rotation\'s keys waiting (04 §6)', () => {
    const removed = { device: 'c'.repeat(64), person: PERSON, bindingFactId: 'f'.repeat(64), cut: '1:x', cuts: [{ cut: '1:x', by: 'device' }] };
    it.each([['state-not-ready', 'catching-up'], ['missing-keys', 'catching-up'], ['scope-too-large', 'cannot-send'], ['invalid-local-state', 'cannot-send']] as const)('a fan-out refused with %s says %s while a device has been removed', async (reason, why) => {
      const h = harness({ epochs: () => ({ kind: 'refused', reason }), rows: [] });
      h.devices.set(removed.device, removed as never);
      h.publisher.trigger(); await h.publisher.settled(); await flush();
      expect(h.keysWaiting).toHaveBeenLastCalledWith(why);
    });
    it('says when a tier has more keys than a device takes, in either round, and stops saying so once none is left out', async () => {
      const none = { kind: 'unchanged' as const, recordId: 'x', created: 0, existing: 0, remaining: 0, waitingForBindings: 0, dispatch: 'blocked' as const };
      const h = harness({ childEpochs: () => ({ ...none, leftOut: 3 }) as never, rows: [] }); h.publisher.trigger(); await h.publisher.settled(); await flush();
      expect(h.keysLeftOut).toHaveBeenLastCalledWith(true); expect(h.keysWaiting).not.toHaveBeenCalledWith(expect.stringMatching(/./));
      const other = harness({ rows: [] }); other.publisher.trigger(); await other.publisher.settled(); await flush(); expect(other.keysLeftOut).toHaveBeenLastCalledWith(false);
    });
    it.each(['busy', 'stale-record', 'no-root', 'sender-not-bound', 'cancelled', 'closed', 'not-writer'])('%s says nothing', async (reason) => {
      const h = harness({ epochs: () => ({ kind: 'refused', reason }), rows: [] });
      h.devices.set(removed.device, removed as never);
      h.publisher.trigger(); await h.publisher.settled(); await flush();
      expect(h.keysWaiting).not.toHaveBeenCalledWith(expect.stringMatching(/./));
    });
    it('a store too large to send keys says so with no device removed, for the family\'s keys and for one scope alone, and is asked again in ten minutes', async () => {
      let large = true;
      const h = harness({ epochs: () => large ? { kind: 'refused', reason: 'scope-too-large' } : { kind: 'unchanged', recordId: 'x', created: 0, existing: 0, remaining: 0, waitingForBindings: 0, dispatch: 'blocked' } as never, rows: [] });
      h.publisher.trigger(); await h.publisher.settled(); await flush();
      expect(h.keysWaiting).toHaveBeenLastCalledWith('too-large');
      // Each try reads the whole store: other triggers do not bring it forward.
      const tries = () => h.calls.filter(call => call === 'stage-epochs').length;
      h.publisher.trigger(); await h.publisher.settled(); await flush(); expect(tries()).toBe(1);
      large = false; await h.clock.advance(601_000); await h.publisher.settled(); await flush();
      expect(tries()).toBe(2); expect(h.keysWaiting).toHaveBeenLastCalledWith(null);
      const one = harness({ childEpochs: () => ({ kind: 'unchanged', recordId: 'x', created: 0, existing: 0, remaining: 0, waitingForBindings: 0, dispatch: 'blocked', failed: ['scope-too-large'] }) as never, rows: [] });
      one.publisher.trigger(); await one.publisher.settled(); await flush();
      expect(one.keysWaiting).toHaveBeenLastCalledWith('too-large');
    });
    it('with no device removed there is nothing to rotate, so it says nothing', async () => {
      const h = harness({ epochs: () => ({ kind: 'refused', reason: 'state-not-ready' }), rows: [] });
      h.publisher.trigger(); await h.publisher.settled(); await flush();
      expect(h.keysWaiting).not.toHaveBeenCalledWith(expect.stringMatching(/./));
    });
    it('a new publisher, which the lifecycle makes for each record and each return, clears what an old one left: its first report always goes out', async () => {
      const h = harness({ rows: [] });
      h.devices.set(removed.device, removed as never);
      h.publisher.trigger(); await h.publisher.settled(); await flush();
      expect(h.keysWaiting).toHaveBeenLastCalledWith(null);
    });
    it('a first staging cut short says nothing, so it does not clear what an old publisher found', async () => {
      const h = harness({ epochs: () => ({ kind: 'refused', reason: 'busy' }), rows: [] });
      h.devices.set(removed.device, removed as never);
      h.publisher.trigger(); await h.publisher.settled(); await flush();
      expect(h.keysWaiting).not.toHaveBeenCalled();
    });
    it('what a staging found holds for its basis only: on a new one, a round cut short says nothing, and clears no line', async () => {
      let answer: unknown = undefined;
      const h = harness({ epochs: () => answer, rows: [] });
      h.devices.set(removed.device, removed as never);
      h.publisher.trigger(); await h.publisher.settled(); await flush();
      expect(h.keysWaiting).toHaveBeenLastCalledWith(null);
      const before = h.keysWaiting.mock.calls.length;
      // A new binding changes the basis, and the staging under it is cut short: the null found under the old basis isn't an answer about this one.
      answer = { kind: 'refused', reason: 'busy' };
      h.devices.set('9'.repeat(64), { device: '9'.repeat(64), person: PERSON, bindingFactId: 'e'.repeat(64), cut: null, cuts: [] } as never);
      h.publisher.trigger(); await h.publisher.settled(); await flush();
      expect(h.keysWaiting.mock.calls.length).toBe(before);
      // The staging that finishes under it does report (the cut-short one is held 5 s before it runs again).
      answer = { kind: 'refused', reason: 'state-not-ready' };
      await h.clock.advance(5_000); await h.publisher.settled(); await flush();
      expect(h.keysWaiting).toHaveBeenLastCalledWith('catching-up');
    });
    it('a round cut short on the same basis keeps what the last staging of that basis found', async () => {
      let answer: unknown = { kind: 'refused', reason: 'state-not-ready' };
      const h = harness({ epochs: () => answer, rows: [] });
      h.devices.set(removed.device, removed as never);
      h.publisher.trigger(); await h.publisher.settled(); await flush();
      expect(h.keysWaiting).toHaveBeenLastCalledWith('catching-up');
      answer = { kind: 'refused', reason: 'busy' };
      h.publisher.trigger(); await h.publisher.settled(); await flush();
      expect(h.keysWaiting).toHaveBeenLastCalledWith('catching-up');
    });
    it('every pass reports, so a line raised between passes by a removal is cleared by the next one', async () => {
      const h = harness({ rows: [] });
      h.devices.set(removed.device, removed as never);
      h.publisher.trigger(); await h.publisher.settled(); await flush();
      const before = h.keysWaiting.mock.calls.length;
      h.publisher.trigger(); await h.publisher.settled(); await flush();
      expect(h.keysWaiting.mock.calls.length).toBeGreaterThan(before);
      expect(h.keysWaiting).toHaveBeenLastCalledWith(null);
    });
    it.each([['state-not-ready', 'catching-up'], ['missing-keys', 'catching-up'], ['scope-too-large', 'cannot-send']] as const)('a child\'s or audience scope held by %s says %s while a device has been removed', async (reason, why) => {
      const h = harness({ childEpochs: () => ({ kind: 'unchanged', recordId: 'e'.repeat(64), created: 0, existing: 0, remaining: 0, waitingForBindings: 0, dispatch: 'blocked', failed: [reason] }), rows: [] });
      h.devices.set(removed.device, removed as never);
      h.publisher.trigger(); await h.publisher.settled(); await flush();
      expect(h.keysWaiting).toHaveBeenLastCalledWith(why);
      expect(h.onError.mock.calls.some(([error]) => String(error).includes('state-not-ready') || String(error).includes('missing-keys'))).toBe(false);
    });
    it('a wrap the re-root lane publishes leaves no line from the epoch lane asked before it', async () => {
      const h = harness({ rows: [wrapRow('11'.repeat(32))], prepare: which => which === 'reroot' ? { kind: 'ready', token: Object.freeze({}) as RecordPublicationToken } : which === 'epoch' ? { kind: 'refused', reason: 'state-not-ready' } : { kind: 'refused', reason: 'unsupported-purpose' } });
      h.devices.set(removed.device, removed as never);
      h.publisher.trigger(); await h.publisher.settled(); await flush();
      expect(h.calls.some(call => call.startsWith('begin-reroot'))).toBe(true);
      expect(h.keysWaiting).toHaveBeenLastCalledWith(null);
    });
    it('clears once a later staging is not refused', async () => {
      let answer: unknown = { kind: 'refused', reason: 'state-not-ready' };
      const h = harness({ epochs: () => answer, rows: [] });
      h.devices.set(removed.device, removed as never);
      h.publisher.trigger(); await h.publisher.settled(); await flush();
      expect(h.keysWaiting).toHaveBeenLastCalledWith('catching-up');
      answer = undefined;
      h.devices.set('9'.repeat(64), { device: '9'.repeat(64), person: PERSON, bindingFactId: 'e'.repeat(64), cut: null, cuts: [] } as never);
      h.publisher.trigger(); await h.publisher.settled(); await flush();
      expect(h.keysWaiting).toHaveBeenLastCalledWith(null);
    });
    it.each([['invalid-local-state', 'cannot-send'], ['state-not-ready', 'catching-up']] as const)('a publication refused with %s says %s, and a later proof clears it', async (reason, why) => {
      let refuse = true;
      const h = harness({ prepare: (which) => which === 'epoch' && refuse ? { kind: 'refused', reason } : which === 'epoch' ? { kind: 'ready', token: Object.freeze({}) as RecordPublicationToken } : { kind: 'refused', reason: 'unsupported-purpose' } });
      h.devices.set(removed.device, removed as never);
      h.publisher.trigger(); await h.publisher.settled(); await flush();
      expect(h.keysWaiting).toHaveBeenLastCalledWith(why);
      refuse = false; await h.clock.advance(601_000);
      h.publisher.trigger(); await h.publisher.settled(); await flush();
      expect(h.keysWaiting).toHaveBeenLastCalledWith(null);
    });
    it('an epoch wrap to a device that has gone says nothing: that is what it should do', async () => {
      const h = harness({ prepare: (which) => which === 'epoch' ? { kind: 'refused', reason: 'recipient-not-ready' } : { kind: 'refused', reason: 'unsupported-purpose' } });
      h.devices.set(removed.device, removed as never);
      h.publisher.trigger(); await h.publisher.settled(); await flush();
      expect(h.keysWaiting).not.toHaveBeenCalledWith(expect.stringMatching(/./));
    });
  });
});
