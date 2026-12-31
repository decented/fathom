import { describe, expect, it } from 'vitest';
import { outboxKeyOf, type OutboxRow } from '../store/store';
import { outboxQuorum, planOutbox, recordTransitionTargets, reduceEndpoint, type EndpointReceipt, type FairCursors, type MediaAvailability, type OutboxConfiguration, type PlanRow, type TrustedOutboxSnapshot } from './outbox';
const hash = (n: number) => n.toString(16).padStart(64, '0');
const target = (id: string) => ({ id, url: id, aliases: [id] });
const config: OutboxConfiguration = { revision: 'record:1:policy:1', mode: 2, relays: [target('wss://a'), target('wss://b'), target('wss://c')], media: [target('https://a'), target('https://b')], invalid: [] };
function row(n: number, type: 'event' | 'blob' = 'event', extra: Partial<OutboxRow> = {}): PlanRow {
  const key = { type, ref: hash(n) };
  return { row: { ...key, id: outboxKeyOf(key), relays: {}, createdAt: n, ...extra }, source: { kind: 'fact', proof: 'folded' }, dependencies: new Map(), ...(type === 'blob' ? { media: { kind: 'uploadable', localBytes: true, accepted: [] } as MediaAvailability } : {}) };
}
const cursors: FairCursors = { event: null, blob: null };
const snapshot = (rows: readonly PlanRow[], configuration = config): TrustedOutboxSnapshot => ({ revision: 'snapshot:1', configuration, rows });
const ok: EndpointReceipt = { state: 'ok', attempts: 0, nextAt: null };
const refused: EndpointReceipt = { state: 'refused', attempts: 1, nextAt: 105, note: 'restricted: size' };

describe('outbox endpoint reducer and quorum', () => {
  it('uses exact 5s doubling through the 600s ceiling without arithmetic overflow', () => {
    let state: EndpointReceipt | undefined; let now = 100;
    for (const delay of [5, 10, 20, 40, 80, 160, 320, 600, 600, 600]) {
      state = reduceEndpoint(state, { kind: 'result', nowSec: now, outcome: { kind: 'error', code: 'timeout' } });
      expect(state.nextAt! - now).toBe(delay); now = state.nextAt!;
    }
    expect(reduceEndpoint({ ...state!, attempts: Number.MAX_SAFE_INTEGER }, { kind: 'result', nowSec: now, outcome: { kind: 'error', code: 'connection' } })).toMatchObject({ attempts: Number.MAX_SAFE_INTEGER, nextAt: now + 600 });
  });
  it('never counts unavailable outcomes and keeps acceptance sticky', () => {
    for (const reason of ['offline', 'closed', 'cancelled', 'signer-unreachable', 'authorization-unavailable'] as const) expect(reduceEndpoint(refused, { kind: 'result', nowSec: 100, outcome: { kind: 'unavailable', reason } })).toEqual(refused);
    expect(reduceEndpoint(ok, { kind: 'result', nowSec: 100, outcome: { kind: 'refused', note: 'later refusal' } })).toEqual(ok);
    expect(reduceEndpoint(ok, { kind: 'reset', nowSec: 100 })).toEqual(ok);
  });
  it('preserves valid legacy accepted receipts that retain their historical attempt count', () => {
    const legacy: EndpointReceipt = { state:'ok',attempts:3,nextAt:null,note:'duplicate: held' };
    expect(outboxQuorum({a:legacy},['a'])).toMatchObject({accepted:1,sent:true,complete:true});
    expect(reduceEndpoint(legacy,{kind:'result',nowSec:100,outcome:{kind:'error',code:'connection'}})).toEqual(legacy);
    expect(reduceEndpoint(legacy,{kind:'reset',nowSec:100})).toEqual(legacy);
  });

  it('remembers explicit refusal independently of later network errors and resets only its retry schedule', () => {
    // The wait a relay asked for is its own: a later failure to reach it is not that wait.
    expect(reduceEndpoint({ ...refused, note: 'rate-limited: slow down' }, { kind: 'result', nowSec: 200, outcome: { kind: 'error', code: 'connection' } })).toMatchObject({ state: 'refused', note: 'connection' });
    const next = reduceEndpoint(refused, { kind: 'result', nowSec: 200, outcome: { kind: 'error', code: 'connection' } });
    expect(next).toEqual({ state: 'refused', attempts: 2, nextAt: 210, note: 'restricted: size' });
    expect(reduceEndpoint(next, { kind: 'reset', nowSec: 205 })).toEqual({ state: 'refused', attempts: 0, nextAt: 205, note: 'restricted: size' });
    expect(reduceEndpoint(next, { kind: 'result', nowSec: 205, outcome: { kind: 'accepted' } })).toEqual(ok);
    const bounded = reduceEndpoint(undefined, { kind: 'result', nowSec: 1, outcome: { kind: 'refused', note: 'bad\n'.repeat(100) } });
    expect(bounded.note).toHaveLength(240); expect(bounded.note).not.toContain('\n');
  });
  it('treats malformed persisted receipt values as pending, never as acceptance', () => {
    expect(reduceEndpoint({ state: 'ok', attempts: NaN, nextAt: null }, { kind: 'result', nowSec: 10, outcome: { kind: 'error', code: 'protocol' } })).toEqual({ state: 'pending', attempts: 1, nextAt: 15, note: 'protocol' });
    expect(() => reduceEndpoint(undefined, { kind: 'reset', nowSec: NaN })).toThrow();
  });
  it('counts distinct current endpoints, has no vacuous success, and separates quorum from all targets', () => {
    const receipts = { a: ok, b: ok, removed: ok, c: refused };
    expect(outboxQuorum(receipts, [])).toEqual({ accepted: 0, targets: 0, sent: false, complete: false, allRefused: false });
    expect(outboxQuorum(receipts, ['a', 'a'])).toMatchObject({ targets: 1, accepted: 1, sent: true, complete: true });
    expect(outboxQuorum(receipts, ['a', 'b', 'c'])).toMatchObject({ targets: 3, accepted: 2, sent: true, complete: false, allRefused: false });
    expect(outboxQuorum({ a: refused, b: refused }, ['a', 'b'])).toMatchObject({ allRefused: true });
  });
});

describe('pure bounded fair outbox planning', () => {
  it('is deterministic under shuffled metadata and dispatches at most four publishes plus one upload', () => {
    const rows = [row(5), row(4), row(3), row(2), row(1), row(6, 'blob'), row(7, 'blob')];
    const large = { ...config, relays: Array.from({ length: 8 }, (_, n) => target(`wss://r${n}`)) };
    const input = { nowSec: 100, snapshot: snapshot(rows, large), active: true, reserved: [], cursors };
    const a = planOutbox(input), b = planOutbox({ ...input, snapshot: snapshot([...rows].reverse(), { ...large, relays: [...large.relays].reverse() }) });
    expect(a.dispatch).toEqual(b.dispatch); expect(a.dispatch.filter((d) => d.key.type === 'event')).toHaveLength(4); expect(a.dispatch.filter((d) => d.key.type === 'blob')).toHaveLength(1);
    expect(new Set(a.dispatch.map((d) => `${d.key.type}:${d.endpoint}`)).size).toBe(5);
  });
  it.each([undefined, {eventSlots:99,blobSlots:99,maxDispatch:99}])('enforces total hard concurrency caps with existing reservations and limits %j', (limits) => {
    const configuration = {...config,relays:Array.from({length:8},(_,n) => target(`wss://r${n}`)),media:[target('https://a'),target('https://b')]};
    const reserved = [
      ...[0,1,2].map((n) => ({key:{type:'event' as const,ref:hash(100+n)},endpoint:`wss://r${n}`})),
      {key:{type:'blob' as const,ref:hash(200)},endpoint:'https://a'},
    ];
    const result = planOutbox({nowSec:100,snapshot:snapshot([row(1),row(2,'blob')],configuration),active:true,reserved,cursors,limits});
    expect(result.dispatch.filter((attempt) => attempt.key.type === 'event')).toHaveLength(1);
    expect(result.dispatch.filter((attempt) => attempt.key.type === 'blob')).toHaveLength(0);
    expect(result.dispatch.length + reserved.length).toBe(5);
    const full = planOutbox({nowSec:100,snapshot:snapshot([row(1),row(2,'blob')],configuration),active:true,reserved:[...reserved,{key:{type:'event',ref:hash(300)},endpoint:'wss://r3'}],cursors,limits});
    expect(full.dispatch).toEqual([]);
  });

  it('rotates past a repeatedly eligible oldest row and keeps event and blob cursors independent', () => {
    const single = { ...config, relays: [target('wss://a')], media: [target('https://a')] };
    const rows = [row(1), row(2), row(3), row(4, 'blob'), row(5, 'blob')];
    let current = cursors; const picked: number[] = [];
    for (let n = 0; n < 3; n++) {
      const next = planOutbox({ nowSec: 100, snapshot: snapshot(rows, single), active: true, reserved: [], cursors: current });
      picked.push(Number.parseInt(next.dispatch.find((d) => d.key.type === 'event')!.key.ref, 16)); current = next.cursors;
    }
    expect(picked).toEqual([1, 2, 3]);
  });
  it('honours reservations through durable completion and deferred rows do not reserve an entire endpoint', () => {
    const single = { ...config, relays: [target('wss://a')] }; const rows = [row(1), row(2)];
    const deferred = [{ key: { type: 'event' as const, ref: hash(1) }, endpoint: 'wss://a' }];
    expect(planOutbox({ nowSec: 100, snapshot: snapshot(rows, single), active: true, reserved: deferred, cursors }).dispatch).toEqual([]);
    expect(planOutbox({ nowSec: 100, snapshot: snapshot(rows, single), active: true, reserved: [], deferred, cursors }).dispatch[0]?.key.ref).toBe(hash(2));
  });
  it('continues remaining endpoints after quorum and arms the exact earliest future retry', () => {
    const r = row(1, 'event', { relays: { 'wss://a': ok, 'wss://b': ok, 'wss://c': { state: 'pending', attempts: 1, nextAt: 105 } } });
    const plan = planOutbox({ nowSec: 100, snapshot: snapshot([r]), active: true, reserved: [], cursors });
    expect(plan.rows[0]).toMatchObject({ sent: true, complete: false }); expect(plan.dispatch).toEqual([]); expect(plan.nextAt).toBe(105);
    expect(planOutbox({ nowSec: 105, snapshot: snapshot([r]), active: true, reserved: [], cursors }).dispatch.map((d) => d.endpoint)).toEqual(['wss://c']);
  });
  it('fails closed on blocked sources, legacy keys, modes, zero targets and malformed configuration', () => {
    const blocked = { ...row(1), source: { kind: 'blocked' as const, reason: 'fold-refused' } };
    const legacy = row(2, 'event', { id: hash(2) });
    expect(planOutbox({ nowSec: 100, snapshot: snapshot([blocked, legacy]), active: true, reserved: [], cursors }).dispatch).toEqual([]);
    for (const mode of [1, 3] as const) expect(planOutbox({ nowSec: 100, snapshot: snapshot([row(1)], { ...config, mode }), active: true, reserved: [], cursors }).dispatch).toEqual([]);
    const none = planOutbox({ nowSec: 100, snapshot: snapshot([row(1)], { ...config, relays: [] }), active: true, reserved: [], cursors });
    expect(none.rows[0]).toMatchObject({ sent: false, complete: false, blocked: 'awaiting-configuration' });
    const invalid = planOutbox({ nowSec: 100, snapshot: snapshot([row(1, 'event', { relays: { 'wss://a': ok } })], { ...config, relays: [target('wss://a')], invalid: [{ role: 'relay', raw: 'bad', reason: 'invalid' }] }), active: true, reserved: [], cursors });
    expect(invalid.rows[0]).toMatchObject({ sent: false, complete: false, blocked: 'invalid-configuration' }); expect(invalid.dispatch).toEqual([]);
  });
  it('requires every recomputed media dependency, quorum and explicit device-only classification', () => {
    const event = row(1, 'event', { needs: [hash(10)] });
    event.dependencies = new Map([[hash(10), { kind: 'uploadable', localBytes: true, accepted: ['https://a'] }]]);
    const text = row(2);
    expect(planOutbox({ nowSec: 100, snapshot: snapshot([event, text]), active: true, reserved: [], cursors }).dispatch.every((d) => d.key.ref === hash(2))).toBe(true);
    event.dependencies = new Map([[hash(10), { kind: 'uploadable', localBytes: false, accepted: ['https://a', 'https://b'] }], [hash(11), { kind: 'blocked', reason: 'poster-not-uploaded' }]]);
    expect(planOutbox({ nowSec: 100, snapshot: snapshot([event]), active: true, reserved: [], cursors }).dispatch).toEqual([]);
    for (const localBytes of [true, false]) {
      event.dependencies = new Map([[hash(10), { kind: 'device-only', localBytes, reason: 'child-media-declined' }]]);
      expect(planOutbox({ nowSec: 100, snapshot: snapshot([event]), active: true, reserved: [], cursors }).dispatch).toHaveLength(3);
    }
    event.dependencies = new Map();
    expect(planOutbox({ nowSec: 100, snapshot: snapshot([event]), active: true, reserved: [], cursors }).dispatch).toEqual([]);
  });
  it('never uploads device-only/unknown-consent/missing-byte blobs and does not dispatch while inactive', () => {
    for (const media of [{ kind: 'blocked', reason: 'consent-unknown' }, { kind: 'device-only', reason: 'child-media-declined', localBytes: true }, { kind: 'uploadable', localBytes: false, accepted: [] }] as const) expect(planOutbox({ nowSec: 100, snapshot: snapshot([{ ...row(1, 'blob'), media }]), active: true, reserved: [], cursors }).dispatch).toEqual([]);
    expect(planOutbox({ nowSec: 100, snapshot: snapshot([row(1)]), active: false, reserved: [], cursors }).dispatch).toEqual([]);
  });
  it('bounds impossible clock-jump waits without a sliding deadline and rejects malformed dispatch limits', () => {
    const r = row(1, 'event', { relays: { 'wss://a': { state: 'pending', attempts: 8, nextAt: 1e9 } } });
    expect(planOutbox({ nowSec: 100, snapshot: snapshot([r]), active: true, reserved: [], cursors }).dispatch.some((d) => d.endpoint === 'wss://a')).toBe(true);
    expect(() => planOutbox({ nowSec: 100, snapshot: snapshot([r]), active: true, reserved: [], cursors, limits: { eventSlots: NaN, blobSlots: 1, maxDispatch: 5 } })).toThrow();
  });
});

describe('the relays a change of storage left', () => {
  const left = { previous: [target('wss://old1'), target('wss://old2')], transitions: [{ record: 'r3', relays: ['wss://old1'] }, { record: 'r5', relays: ['wss://old2'] }] };
  const records = ['r1', 'r2', 'r3', 'r4', 'r5', 'r6'].map((eventId) => ({ eventId })), ids = (record: string) => recordTransitionTargets(left, records, record).map((value) => value.id);
  it('also get a copy of that record version and of each one before it, and none of a later one', () => {
    expect(['r1', 'r3', 'r4', 'r5', 'r6'].map(ids)).toEqual([['wss://old1', 'wss://old2'], ['wss://old1', 'wss://old2'], ['wss://old2'], ['wss://old2'], []]);
  });
  it('get nothing of a version that isn\'t in the chain', () => { expect(ids('other')).toEqual([]); });
});
