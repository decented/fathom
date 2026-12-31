import { describe, expect, it, vi } from 'vitest';
import { finalizeEvent, getPublicKey } from 'nostr-tools/pure';
import { fromHex } from '../../core/bytes';
import { wireJson } from '../../core/events/wire';
import type { FiniteFactQuery } from '../../core/sync/finite-receive-types';
import { fakeClock } from '../../../../test/fake-signer/clock';
import { captureFactsQuery, captureSyncQuery, parseFactsFrame, wireBytes } from './finite-facts-parser';
import { startFiniteFactsQuery, type FiniteFactsPorts } from './finite-facts';
import { validFiniteFactFilter } from './sync-worker-protocol';
import { PAGE_LIMIT } from '../../app/catch-up-paging';
const secret = fromHex('01'.repeat(32), 32), author = getPublicKey(secret), tier = 'ab'.repeat(16), endpoint = 'wss://relay.fixture.example', NOW = 1800000000;
const event = finalizeEvent({ kind: 4460, created_at: NOW, tags: [['v', tier], ['c', '1']], content: 'opaque' }, secret);
const query: FiniteFactQuery = { endpoint, filter: { kinds: [4460], authors: [author], '#v': [tier], limit: 128 } };
type Row = { id: string; pubkey: string; sig: string; kind: number; created_at: number; tags: string[][]; content: string };
const flush = async () => { for (let i = 0; i < 150; i++) await Promise.resolve(); };
function deferred<T>() { let resolve!: (value: T) => void, reject!: (reason: unknown) => void; const promise = new Promise<T>((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
function fixture(filter = query.filter) {
  const clock = fakeClock(0), controller = new AbortController(), frames: string[] = []; let serial = 0;
  const ports: FiniteFactsPorts = { sendWire: vi.fn((frame) => { frames.push(frame); }), batch: vi.fn(async () => 'ack' as const),
    authenticate: vi.fn(async ({ endpoint, challenge }) => { const auth = finalizeEvent({ kind: 22242, created_at: NOW, tags: [['relay', endpoint], ['challenge', challenge]], content: '' }, secret); return { kind: 'signed' as const, eventId: auth.id, eventWire: wireJson(auth) }; }),
    nextSubscription: () => `query-${++serial}`, monotonicNowMs: () => clock.nowMs(), nowSeconds: () => NOW, timers: clock, yieldTask: vi.fn(async () => {}) };
  const op = startFiniteFactsQuery({ endpoint, filter }, ports, controller.signal);
  return { op, ports, clock, controller, frames, event: () => op.receive(JSON.stringify(['EVENT', `query-${serial}`, event])), eose: (hints?: string[]) => op.receive(JSON.stringify(hints === undefined ? ['EOSE', `query-${serial}`] : ['EOSE', `query-${serial}`, hints])) };
}

describe('finite facts parser', () => {
  it('takes one to 32 counters, spelled as their tag spells them, and lets a fact with another counter through', () => {
    const ask = (counters: unknown) => captureFactsQuery({ endpoint, filter: { ...query.filter, '#c': counters as string[] } }), many = (n: number) => Array.from({ length: n }, (_, i) => String(i + 1));
    expect(ask(['7', '8'])?.filter).toEqual({ ...query.filter, '#c': ['7', '8'] }); expect(ask(many(32))?.filter['#c']).toHaveLength(32);
    for (const bad of [[], many(33), ['0'], ['01'], ['1', '1'], [1], [''], undefined, null]) expect([bad, ask(bad), validFiniteFactFilter({ ...query.filter, '#c': bad })]).toEqual([bad, null, false]);
    expect(validFiniteFactFilter({ ...query.filter, '#c': many(32) })).toBe(true);
    expect(parseFactsFrame(JSON.stringify(['EVENT', 'q', event]), ask(['7'])!.filter, 'q')).toMatchObject({ kind: 'event' });
  });
  it('owns IDs, authors and tiers before later primitive getters can mutate the arrays', () => {
    const ids = [event.id], authors = [author], tiers = [tier];
    const filter = { kinds: [4460] as const, authors, '#v': tiers, ids, get limit() { ids[0] = 'ff'.repeat(32); authors[0] = 'ee'.repeat(32); tiers[0] = 'dd'.repeat(16); return 128; } };
    expect(captureFactsQuery({ endpoint, filter })?.filter).toEqual({ kinds: [4460], authors: [author], '#v': [tier], ids: [event.id], limit: 128 });
  });
  it('retains maximum bounded authors, tiers and256IDs with64character subscription framing', () => {
    const f = { ...query.filter, authors: Array.from({ length: 2048 }, (_, n) => n.toString(16).padStart(64, '0')),
      '#v': Array.from({ length: 512 }, (_, n) => n.toString(16).padStart(32, '0')), ids: Array.from({ length: 256 }, (_, n) => n.toString(16).padStart(64, '0')) };
    const captured = captureFactsQuery({ endpoint, filter: f }); expect(captured?.filter).toEqual(f);
    expect(wireBytes(JSON.stringify(['REQ', 'f'.repeat(64), captured!.filter]))).toBeLessThanOrEqual(262144);
  });
  it('owns exact bounded requested IDs without caller iterators and refuses invalid wire refinements', () => {
    const ids = [event.id]; ids[Symbol.iterator] = () => { throw Error('caller iterator'); };
    const source = { endpoint, filter: { ...query.filter, ids } }, captured = captureFactsQuery(source);
    expect(captured?.filter.ids).toEqual([event.id]); ids[0] = 'ff'.repeat(32); expect(captured?.filter.ids).toEqual([event.id]);
    expect(captureFactsQuery({ endpoint, filter: { ...query.filter, ids: Array.from({ length: 256 }, (_, n) => n.toString(16).padStart(64, '0')) } })?.filter.ids).toHaveLength(256);
    for (const invalid of [[], Array(1), Array(257).fill(event.id), [event.id, event.id], ['a'.repeat(63)], ['A'.repeat(64)], null]) expect(captureFactsQuery({ endpoint, filter: { ...query.filter, ids: invalid as string[] } })).toBeNull();
  });
  it('checks requested ID after old-subscription correlation while retaining author, tier and time conjunction', () => {
    const filter = { ...query.filter, ids: ['ff'.repeat(32)], since: NOW, until: NOW };
    expect(parseFactsFrame(JSON.stringify(['EVENT', 'old', event]), filter, 'new').kind).toBe('other');
    expect(parseFactsFrame(JSON.stringify(['EVENT', 'new', event]), filter, 'new').kind).toBe('invalid');
    expect(parseFactsFrame(JSON.stringify(['EVENT', 'new', event]), { ...filter, ids: [event.id] }, 'new').kind).toBe('event');
    expect(parseFactsFrame(JSON.stringify(['EVENT', 'new', event]), { ...filter, ids: [event.id], authors: ['ff'.repeat(32)] }, 'new').kind).toBe('invalid');
  });
  it('captures legal2048author/512tier scope without truncation and rejects oversized/empty scope', () => {
    const authors = Array.from({ length: 2048 }, (_, n) => n.toString(16).padStart(64, '0')), tiers = Array.from({ length: 512 }, (_, n) => n.toString(16).padStart(32, '0'));
    expect(captureFactsQuery({ endpoint, filter: { ...query.filter, authors, '#v': tiers } })?.filter.authors).toHaveLength(2048);
    expect(captureFactsQuery({ endpoint, filter: { ...query.filter, authors: [...authors, 'f'.repeat(64)] } })).toBeNull();
    expect(captureFactsQuery({ endpoint, filter: { ...query.filter, authors: [] } })).toBeNull();
    expect(captureFactsQuery({ endpoint, filter: { ...query.filter, '#v': [...tiers, 'f'.repeat(32)] } })).toBeNull();
    expect(captureFactsQuery({ endpoint, filter: { ...query.filter, since: 2, until: 1 } })).toBeNull();
  });
  it('produces canonical signed semantic wire and accepts optional unknown/multiple EOSE hints', () => {
    expect(parseFactsFrame(JSON.stringify(['EVENT', 'sub', event]), query.filter)).toMatchObject({ kind: 'event', wire: wireJson(event), subscription: 'sub' });
    for (const hints of [[], ['unknown'], ['finish', 'auth'], ['finish', 'more', 'more']]) expect(parseFactsFrame(JSON.stringify(['EOSE', 'sub', hints]), query.filter).kind).toBe('eose');
    expect(parseFactsFrame('["EOSE","sub",["finish","auth"]]', query.filter)).toMatchObject({ hints: { finish: true, more: false, auth: true } });
  });
  it.each(['kind', 'author', 'tier', 'extra', 'time'] as const)('stops at a row the filter contradicts or a relay changed: %s', (change) => {
    const changed = { ...event, tags: event.tags.map((t) => [...t]) }; let filter = query.filter;
    if (change === 'kind') changed.kind = 1059;
    if (change === 'author') changed.pubkey = 'ff'.repeat(32);
    if (change === 'tier') changed.tags[0]![1] = 'ff'.repeat(16);
    if (change === 'extra') Object.assign(changed, { unknown: {} });
    if (change === 'time') filter = { ...query.filter, until: NOW - 1 };
    expect(parseFactsFrame(JSON.stringify(['EVENT', 'sub', changed]), filter).kind).toBe('invalid');
  });
  // Spec 05 §6, the rule: rows that can be stored go on and count. These replace pins that a row like this is refused before IPC: one such row, from any device in the filter, stopped
  // that relay's catch-up for good, since it is never stored and so stays a difference. IPC and the Core bound each wire again, and the Core drops it. A read by id stays strict.
  it.each([
    ['tags', (e: Row) => { e.tags.reverse(); }],
    ['counter', (e: Row) => { e.tags[1]![1] = '9007199254740992'; }],
    ['too many tags', (e: Row) => { e.tags.push(...Array.from({ length: 38 }, (_, n) => ['x', String(n)])); }],
    ['date below zero', (e: Row) => { e.created_at = -1; }],
    ['unsafe date', (e: Row) => { e.created_at = 1e16; }],
    ['content', (e: Row) => { e.content = 'x'.repeat(262145); }],
  ] as [string, (e: Row) => void][])('hands on a row with malformed %s for the Core to drop, and stops a read by id at it', (_name, change) => {
    const changed: Row = { ...event, tags: event.tags.map((t) => [...t]) }; change(changed);
    const frame = JSON.stringify(['EVENT', 'sub', changed]);
    expect(parseFactsFrame(frame, query.filter)).toMatchObject({ kind: 'event', wire: wireJson(changed as never) });
    expect(parseFactsFrame(frame, { ...query.filter, ids: [event.id] }).kind).toBe('event');
    expect(parseFactsFrame(frame, { ...query.filter }, 'sub', { live: true }).kind).toBe('event');
    expect(parseFactsFrame(frame, { kinds: [4460], ids: [event.id], limit: 1 }).kind).toBe('invalid');
  });
  it('still stops at a malformed row outside a finite window: a relay that ignored the filter', () => {
    const changed = { ...event, created_at: -1, tags: [['v', tier]] };
    expect(parseFactsFrame(JSON.stringify(['EVENT', 'sub', changed]), { ...query.filter, since: 0 }).kind).toBe('invalid');
    expect(parseFactsFrame(JSON.stringify(['EVENT', 'sub', changed]), { ...query.filter, since: 0 }, 'sub', { live: true }).kind).toBe('other');
  });
  it('allows 16384 tokens on an EVENT frame only', () => {
    const many = (count: number) => Array.from({ length: count }, (_, n) => ['x', String(n)]);
    const within = { ...event, tags: many(4000) }, over = { ...event, tags: many(4200) }; // Four tokens a tag of two values.
    expect(parseFactsFrame(JSON.stringify(['EVENT', 'sub', within]), query.filter).kind).toBe('event');
    expect(parseFactsFrame(JSON.stringify(['EVENT', 'sub', over]), query.filter)).toEqual({ kind: 'invalid', reason: 'protocol' });
    expect(parseFactsFrame('["NOTICE",[' + '0,'.repeat(128) + '0]]', query.filter)).toEqual({ kind: 'invalid', reason: 'protocol' });
    expect(parseFactsFrame('["NOTICE",[' + '0,'.repeat(100) + '0]]', query.filter).kind).toBe('other');
  });
  it('separates2MiB EVENT from16KiB controls and bounds preparse depth/tokens', () => {
    expect(parseFactsFrame('["EOSE","sub",[' + '"x",'.repeat(16) + '"x"]]', query.filter).kind).toBe('invalid');
    expect(parseFactsFrame('["NOTICE","' + 'x'.repeat(16384) + '"]', query.filter)).toEqual({ kind: 'invalid', reason: 'frame-limit' });
    expect(parseFactsFrame('["EVENT","sub",' + '['.repeat(9) + '0' + ']'.repeat(9) + ']', query.filter).kind).toBe('invalid');
    expect(parseFactsFrame('["EVENT","sub",[' + '0,'.repeat(16384) + '0]]', query.filter)).toEqual({ kind: 'invalid', reason: 'protocol' });
    const large = JSON.stringify(['EVENT', 'sub', { ...event, content: '\0'.repeat(262144) }]);
    expect(wireBytes(large)).toBeGreaterThan(1048576); expect(parseFactsFrame(large, query.filter).kind).toBe('event');
    expect(parseFactsFrame('["EVENT","sub",' + ' '.repeat(2097152) + '{}]', query.filter)).toEqual({ kind: 'invalid', reason: 'frame-limit' });
  });
});

describe('a wrap read stops at nothing a stranger can publish (spec 05 §6)', () => {
  const device = 'cd'.repeat(32), filter = { kinds: [1059] as [1059], '#p': [device] as [string], limit: 32, since: NOW - 100, until: NOW + 100 };
  const sign = (tags: string[][], created_at = NOW) => finalizeEvent({ kind: 1059, created_at, tags, content: 'junk' }, secret);
  const good = sign([['p', device]]), twoP = sign([['p', device], ['p', 'ab'.repeat(32)]]), other = sign([['p', 'ab'.repeat(32)]]);
  it.each([['finite', false], ['live', true]] as const)('a %s read of device wraps hands on a wrap with a second recipient, and the one below it', async (_name, live) => {
    const clock = fakeClock(0), wires: string[] = []; let serial = 0;
    const ports: FiniteFactsPorts = { sendWire: vi.fn(), batch: vi.fn(async (_s, rows) => { wires.push(...rows); return 'ack' as const; }), authenticate: vi.fn(), nextSubscription: () => `query-${++serial}`, monotonicNowMs: () => clock.nowMs(), nowSeconds: () => NOW, timers: clock, yieldTask: vi.fn(async () => {}), ...(live ? { live } : {}) };
    const op = startFiniteFactsQuery({ endpoint, filter }, ports, new AbortController().signal); await flush();
    for (const row of [twoP, other, good]) op.receive(JSON.stringify(['EVENT', 'query-1', row]));
    op.receive('["EOSE","query-1"]'); await flush();
    expect(wires.map(wire => (JSON.parse(wire) as { id: string }).id)).toEqual([twoP.id, other.id, good.id]);
    if (live) { op.cancel(); expect((await op.result).stop).toEqual({ kind: 'unavailable', reason: 'cancelled' }); }
    else expect((await op.result).stop.kind).toBe('eose');
  });
  it('a device read stops at a real wrap outside its window: that is a relay that ignored the filter, and its pages could not be trusted', () => {
    const late = JSON.stringify(['EVENT', 'sub', sign([['p', device]], NOW + 101)]);
    expect(parseFactsFrame(late, filter, 'sub', { skipJunk: true })).toEqual({ kind: 'invalid', reason: 'protocol' });
    expect(parseFactsFrame(late, filter, 'sub', { skipJunk: true, live: true }).kind).toBe('other');
    expect(parseFactsFrame(late, filter, 'sub', { skipJunk: true, identity: true }).kind).toBe('other');
  });
  it('a wrap the read has no use for is dropped, whatever its date', () => {
    expect(parseFactsFrame(JSON.stringify(['EVENT', 'sub', { ...good, created_at: 1e16 }]), filter, 'sub', { skipJunk: true }).kind).toBe('other');
    expect(parseFactsFrame(JSON.stringify(['EVENT', 'sub', { ...twoP, created_at: NOW + 101 }]), filter, 'sub', { skipJunk: true }).kind).toBe('other');
  });
});

describe('finite query operation', () => {
  it('keeps one exact conjunctive ID filter across AUTH retry and ignores a prior ID set subscription', async () => {
    const ids = [event.id], f = fixture({ ...query.filter, ids, since: NOW, until: NOW }); ids[0] = 'ff'.repeat(32); await flush();
    f.op.receive('["AUTH","challenge"]'); f.eose(['auth']); await flush();
    const auth = JSON.parse(f.frames.find(frame => frame.startsWith('["AUTH",'))!)[1] as { id: string };
    f.op.receive(JSON.stringify(['OK', auth.id, true, ''])); await flush();
    const reqs = f.frames.filter(frame => frame.startsWith('["REQ",')).map(frame => JSON.parse(frame));
    expect(reqs).toHaveLength(2); expect(reqs.every(req => req.length === 3)).toBe(true); expect(reqs[0][2]).toEqual(reqs[1][2]);
    expect(reqs[1][2]).toEqual({ ...query.filter, ids: [event.id], since: NOW, until: NOW });
    f.op.receive(JSON.stringify(['EVENT', 'query-1', { ...event, id: 'ee'.repeat(32) }])); f.event(); f.eose(['finish']);
    expect(await f.op.result).toMatchObject({ stop: { kind: 'eose' }, receivedEvents: 1, deliveredEvents: 1, relayComplete: 'unverified' }); await f.op.settled;
    expect(vi.mocked(f.ports.batch).mock.calls[0]![1]).toEqual([wireJson(event)]);
  });
  it('rejects a current-subscription wrong-ID frame before host ingress and never claims missing IDs complete', async () => {
    const f = fixture({ ...query.filter, ids: ['ff'.repeat(32)] }); await flush(); f.event();
    expect((await f.op.result).stop).toEqual({ kind: 'error', code: 'protocol' }); await f.op.settled; expect(f.ports.batch).not.toHaveBeenCalled();
    const g = fixture({ ...query.filter, ids: [event.id, 'ff'.repeat(32)] }); await flush(); g.event(); g.eose(['finish']);
    expect(await g.op.result).toMatchObject({ stop: { kind: 'eose' }, receivedEvents: 1, relayComplete: 'unverified' }); await g.op.settled;
  });
  it('returns before callbacks, closes at EOSE, drains acknowledged candidates and never claims complete', async () => {
    const f = fixture(), ack = deferred<'ack'>(); vi.mocked(f.ports.batch).mockReturnValue(ack.promise); expect(f.frames).toEqual([]); await flush();
    f.event(); await flush(); f.eose(['finish', 'unknown']); f.event();
    let answered = false; void f.op.result.then(() => { answered = true; }); await flush(); expect(answered).toBe(false);
    expect(f.frames.map((frame) => JSON.parse(frame)[0])).toEqual(['REQ', 'CLOSE']);
    ack.resolve('ack'); expect(await f.op.result).toMatchObject({ stop: { kind: 'eose', hints: { finish: true } }, receivedEvents: 1, deliveredEvents: 1, relayComplete: 'unverified' }); await f.op.settled;
    expect(f.ports.batch).toHaveBeenCalledTimes(1);
  });
  it('stops exactly at requested limit and counts duplicates rather than accepting unlimited replay', async () => {
    const f = fixture({ ...query.filter, limit: 2 }); await flush(); f.event(); f.event(); f.event(); await flush();
    expect(await f.op.result).toMatchObject({ stop: { kind: 'bounded', reason: 'event-limit' }, receivedEvents: 2, deliveredEvents: 2 }); await f.op.settled;
  });
  it('holds one host credit and stops queue overflow without silently discarding then reporting EOSE', async () => {
    const f = fixture(), ack = deferred<'ack'>(); vi.mocked(f.ports.batch).mockReturnValue(ack.promise); await flush(); f.event(); await flush();
    for (let i = 0; i < 64; i++) f.event();
    expect(await f.op.result).toMatchObject({ stop: { kind: 'bounded', reason: 'queue-limit' } }); expect(f.ports.batch).toHaveBeenCalledTimes(1);
    let retired = false; void f.op.settled.then(() => { retired = true; }); await flush(); expect(retired).toBe(false); ack.resolve('ack'); await f.op.settled;
  });
  it('a paged catch-up page sent whole while the Core still takes the first batch ends at its event limit, never at the queue limit (spec 05 §6)', async () => {
    const f = fixture({ ...query.filter, limit: PAGE_LIMIT }), ack = deferred<'ack'>(); vi.mocked(f.ports.batch).mockReturnValue(ack.promise); await flush();
    // A relay that ignores the limit sends 128 at once.
    for (let i = 0; i < 128; i++) f.event();
    await flush(); ack.resolve('ack');
    expect(await f.op.result).toMatchObject({ stop: { kind: 'bounded', reason: 'event-limit' }, receivedEvents: PAGE_LIMIT, deliveredEvents: PAGE_LIMIT }); await f.op.settled;
    // The old page of 128 would end at the queue limit with most of it unread.
    const g = fixture({ ...query.filter, limit: 128 }), slow = deferred<'ack'>(); vi.mocked(g.ports.batch).mockReturnValue(slow.promise); await flush();
    for (let i = 0; i < 128; i++) g.event();
    expect(await g.op.result).toMatchObject({ stop: { kind: 'bounded', reason: 'queue-limit' } }); slow.resolve('ack'); await g.op.settled;
  });
  it('cancels promptly while ignored-abort ingress still holds physical settlement', async () => {
    const f = fixture(), ack = deferred<'ack'>(); vi.mocked(f.ports.batch).mockReturnValue(ack.promise); await flush(); f.event(); await flush(); f.controller.abort();
    expect(await f.op.result).toMatchObject({ stop: { kind: 'unavailable', reason: 'cancelled' } }); let retired = false; void f.op.settled.then(() => { retired = true; }); await flush(); expect(retired).toBe(false);
    ack.resolve('ack'); await f.op.settled; expect(f.ports.batch).toHaveBeenCalledTimes(1);
  });
  it('uses a non-sliding90s total and15s auth deadline despite repeated frames', async () => {
    const f = fixture(); await flush(); await f.clock.advance(89999); f.op.receive('["NOTICE","still here"]'); await f.clock.advance(1);
    expect(await f.op.result).toMatchObject({ stop: { kind: 'error', code: 'timeout' } }); await f.op.settled;
    const g = fixture(); await flush(); g.op.receive('["CLOSED","query-1","auth-required: private"]'); await g.clock.advance(15000);
    expect(await g.op.result).toMatchObject({ stop: { kind: 'error', code: 'timeout' } }); await g.op.settled;
  });
  it('requires preceding challenge for EOSE auth, distinct from finish and restricted', async () => {
    const f = fixture(); await flush(); f.eose(['auth', 'finish']); expect(await f.op.result).toMatchObject({ stop: { kind: 'error', code: 'protocol' } }); await f.op.settled;
    const g = fixture(); await flush(); g.op.receive('["AUTH","challenge"]'); g.op.receive('["CLOSED","query-1","restricted: no"]'); expect(await g.op.result).toMatchObject({ stop: { kind: 'refused', reason: 'restricted' } }); await g.op.settled; expect(g.ports.authenticate).not.toHaveBeenCalled();
  });
  it('authenticates only exact true AUTH ACK before one identical-filter REQ on a fresh subscription', async () => {
    const f = fixture(); await flush(); f.op.receive('["AUTH","challenge"]'); f.eose(['finish', 'auth']); await flush();
    const auth = JSON.parse(f.frames.find((frame) => frame.startsWith('["AUTH",'))!)[1] as { id: string };
    f.op.receive(JSON.stringify(['OK', auth.id, 'true', ''])); f.op.receive(JSON.stringify(['OK', 'ff'.repeat(32), true, ''])); await flush();
    expect(f.frames.filter((frame) => frame.startsWith('["REQ",'))).toHaveLength(1);
    f.op.receive(JSON.stringify(['OK', auth.id, true, ''])); await flush();
    const reqs = f.frames.filter((frame) => frame.startsWith('["REQ",')).map((frame) => JSON.parse(frame)); expect(reqs).toHaveLength(2); expect(reqs[0][2]).toEqual(reqs[1][2]); expect(reqs[0][1]).not.toBe(reqs[1][1]);
    f.op.receive('["EVENT","query-1",' + wireJson(event) + ']'); f.eose(['more']); expect(await f.op.result).toMatchObject({ stop: { kind: 'eose', hints: { more: true } }, receivedEvents: 0 }); await f.op.settled;
  });
  it('revokes delayed AUTH on challenge replacement and refuses retired challenge reuse', async () => {
    const f = fixture(), auth = deferred<Awaited<ReturnType<FiniteFactsPorts['authenticate']>>>(); vi.mocked(f.ports.authenticate).mockReturnValue(auth.promise);
    await flush(); f.op.receive('["AUTH","A"]'); f.op.receive('["CLOSED","query-1","auth-required: x"]'); await flush(); f.op.receive('["AUTH","B"]'); f.op.receive('["AUTH","A"]');
    expect(await f.op.result).toMatchObject({ stop: { kind: 'error', code: 'protocol' } }); let retired = false; void f.op.settled.then(() => { retired = true; }); await flush(); expect(retired).toBe(false);
    auth.resolve({ kind: 'unavailable', reason: 'cancelled' }); await f.op.settled; expect(f.frames.some((frame) => frame.startsWith('["AUTH",'))).toBe(false);
  });
  it('marks failed CLOSE for native retirement and does not turn it into a normal EOSE', async () => {
    const f = fixture(); vi.mocked(f.ports.sendWire).mockImplementation((frame) => { if (frame.startsWith('["CLOSE",')) throw new Error('socket failed'); });
    await flush(); f.eose(); expect(await f.op.result).toMatchObject({ stop: { kind: 'error', code: 'connection' } }); await f.op.settled; expect(f.op.requiresRetirement).toBe(true);
  });
});

it('bounds challenge UTF8 independently of existing publication character limits', async () => {
  const f = fixture(); await flush(); f.op.receive(JSON.stringify(['AUTH', '€'.repeat(1024)]));
  expect(await f.op.result).toMatchObject({ stop: { kind: 'error', code: 'protocol' } }); await f.op.settled; expect(f.ports.authenticate).not.toHaveBeenCalled();
});

it('retains ignored-abort task work and never starts new batches after termination', async () => {
  const f = fixture(), task = deferred<void>(); vi.mocked(f.ports.yieldTask).mockReturnValue(task.promise); await flush();
  for (let n = 0; n < 16; n++) f.op.receive('["NOTICE","bounded"]'); await flush(); expect(f.ports.yieldTask).toHaveBeenCalledTimes(1);
  f.op.cancel(); expect((await f.op.result).stop.kind).toBe('unavailable'); let settled = false; void f.op.settled.then(() => { settled = true; }); await flush(); expect(settled).toBe(false);
  f.event(); task.resolve(); await f.op.settled; expect(f.ports.batch).not.toHaveBeenCalled();
});
it('keeps AUTH replacement in one non-sliding15s phase and permits no second authenticated REQ', async () => {
  const f = fixture(), signing = deferred<Awaited<ReturnType<FiniteFactsPorts['authenticate']>>>(); vi.mocked(f.ports.authenticate).mockReturnValue(signing.promise); await flush();
  f.op.receive('["AUTH","A"]'); f.op.receive('["CLOSED","query-1","auth-required: x"]'); await flush(); await f.clock.advance(14000); f.op.receive('["AUTH","B"]'); await f.clock.advance(1000);
  expect((await f.op.result).stop).toEqual({ kind: 'error', code: 'timeout' }); signing.resolve({ kind: 'unavailable', reason: 'closed' }); await f.op.settled;
  const g = fixture(); await flush(); g.op.receive('["AUTH","A"]'); g.eose(['auth']); await flush(); const auth = JSON.parse(g.frames.find((raw) => raw.startsWith('["AUTH",'))!)[1] as { id: string };
  g.op.receive(JSON.stringify(['OK', auth.id, true, ''])); await flush(); g.eose(['auth', 'finish']); expect((await g.op.result).stop).toEqual({ kind: 'refused', reason: 'auth-required' }); await g.op.settled;
});
it('bounds unrelated control traffic and decoded candidate totals without over-budget summaries', async () => {
  const f = fixture(); await flush(); for (let n = 0; n < 1025; n++) f.op.receive('["NOTICE","small"]'); expect((await f.op.result).stop).toEqual({ kind: 'bounded', reason: 'control-limit' }); await f.op.settled;
  const g = fixture(), large = { ...event, content: '\0'.repeat(262144) }; await flush();
  for (let n = 0; n < 11; n++) { g.op.receive(JSON.stringify(['EVENT', 'query-1', large])); await flush(); }
  const outcome = await g.op.result; expect(outcome.stop).toEqual({ kind: 'bounded', reason: 'byte-limit' }); expect(outcome.receivedBytes).toBeLessThanOrEqual(16777216); await g.op.settled;
});
it.each(['unavailable', 'failed', 'throw'] as const)('maps host-ingress %s to truthful fixed termination', async (reply) => {
  const f = fixture(); if (reply === 'throw') vi.mocked(f.ports.batch).mockRejectedValue(new Error('private storage failure')); else vi.mocked(f.ports.batch).mockResolvedValue(reply);
  await flush(); f.event(); expect((await f.op.result).stop).toEqual(reply === 'unavailable' ? { kind: 'unavailable', reason: 'stale-scope' } : { kind: 'error', code: 'local-ingress' }); await f.op.settled;
});

it('ignores bounded late old-subscription events before applying a new author/tier/time scope', async () => {
  const f = fixture({ ...query.filter, since: NOW, until: NOW }); await flush();
  const old = { ...event, pubkey: 'ff'.repeat(32), created_at: NOW - 100, tags: [['v', 'ff'.repeat(16)], ['c', '1']] };
  f.op.receive(JSON.stringify(['EVENT', 'old-subscription', old])); f.event(); f.eose(['finish']);
  expect(await f.op.result).toMatchObject({ stop: { kind: 'eose' }, receivedEvents: 1, deliveredEvents: 1 }); await f.op.settled;
  expect(f.ports.batch).toHaveBeenCalledTimes(1); expect(vi.mocked(f.ports.batch).mock.calls[0]![1]).toEqual([wireJson(event)]);
});
it('ignores post-EOSE late event scope while draining an actual accepted batch', async () => {
  const f = fixture(), ack = deferred<'ack'>(); vi.mocked(f.ports.batch).mockReturnValue(ack.promise); await flush(); f.event(); await flush(); f.eose();
  f.op.receive(JSON.stringify(['EVENT', 'query-1', { ...event, pubkey: 'ff'.repeat(32) }])); ack.resolve('ack');
  expect((await f.op.result).stop.kind).toBe('eose'); await f.op.settled; expect(f.ports.batch).toHaveBeenCalledTimes(1);
});

describe('spec 05 §6 live subscriptions and device wraps', () => {
  const device = getPublicKey(fromHex('02'.repeat(32), 32));
  const wrap = finalizeEvent({ kind: 1059, created_at: NOW - 3600, tags: [['p', device]], content: 'sealed' }, fromHex('03'.repeat(32), 32));
  const foreign = finalizeEvent({ kind: 1059, created_at: NOW, tags: [['p', author]], content: 'sealed' }, fromHex('03'.repeat(32), 32));
  it('captures the closed device-wrap filter and accepts only wraps naming this device', () => {
    const filter = { kinds: [1059] as const, '#p': [device] as [string], limit: 64, since: 0 };
    expect(captureSyncQuery({ endpoint, filter })).toEqual({ endpoint, filter });
    for (const bad of [{ ...filter, '#p': [device, author] }, { ...filter, '#p': ['A'.repeat(64)] }, { ...filter, authors: [author] }, { ...filter, limit: 257 }])
      expect(captureSyncQuery({ endpoint, filter: bad as unknown as typeof filter })).toBeNull();
    expect(parseFactsFrame(JSON.stringify(['EVENT', 's', wrap]), filter, 's')).toMatchObject({ kind: 'event', wire: wireJson(wrap) });
    expect(parseFactsFrame(JSON.stringify(['EVENT', 's', foreign]), filter, 's').kind).toBe('invalid');
    expect(parseFactsFrame(JSON.stringify(['EVENT', 's', event]), filter, 's').kind).toBe('invalid');
    expect(parseFactsFrame(JSON.stringify(['EVENT', 's', wrap]), query.filter, 's').kind).toBe('invalid');
  });
  it('captures a set-up\'s read of facts by id alone (spec 02 §3) and accepts only the named facts', async () => {
    const { validFactIdsFilter, validSyncFilter } = await import('./sync-worker-protocol');
    const other = finalizeEvent({ kind: 4460, created_at: NOW, tags: [['v', 'cd'.repeat(16)], ['c', '1']], content: 'opaque' }, fromHex('04'.repeat(32), 32));
    const filter = { kinds: [4460] as const, ids: [event.id, other.id], limit: 2 };
    expect(captureSyncQuery({ endpoint, filter })).toEqual({ endpoint, filter });
    expect(validFactIdsFilter(filter) && validSyncFilter(filter)).toBe(true);
    for (const bad of [{ ...filter, limit: 3 }, { ...filter, ids: [] }, { ...filter, ids: [event.id, event.id] }, { ...filter, ids: Array(257).fill(0).map((_, n) => n.toString(16).padStart(64, '0')), limit: 1 },
      { ...filter, since: 0 }, { ...filter, '#p': [device] }, { ...filter, kinds: [1059] }]) {
      expect(captureSyncQuery({ endpoint, filter: bad as unknown as typeof filter })).toBeNull();
      expect(validSyncFilter(bad)).toBe(false);
    }
    // Whoever wrote it and whatever its tier: the install checks it, not the read.
    expect(parseFactsFrame(JSON.stringify(['EVENT', 's', other]), filter, 's')).toMatchObject({ kind: 'event', wire: wireJson(other) });
    expect(parseFactsFrame(JSON.stringify(['EVENT', 's', event]), { ...filter, ids: [other.id], limit: 1 }, 's').kind).toBe('invalid');
    expect(parseFactsFrame(JSON.stringify(['EVENT', 's', wrap]), filter, 's').kind).toBe('invalid');
  });
  it('captures the closed filter for notices of removals, by author alone, and stops at nothing a removed device can publish (spec 05 §6)', async () => {
    const { validSyncFilter } = await import('./sync-worker-protocol'), at = (o: object, key = secret) => finalizeEvent({ kind: 4470, created_at: NOW, tags: [], content: 'opaque', ...o }, key), frame = (row: object) => JSON.stringify(['EVENT', 's', row]);
    const filter = { kinds: [4470] as const, authors: [author, device], limit: 32 };
    for (const good of [filter, { ...filter, since: 0 }, { ...filter, since: 5, until: NOW }]) { expect(captureSyncQuery({ endpoint, filter: good })).toEqual({ endpoint, filter: good }); expect(validSyncFilter(good)).toBe(true); }
    for (const bad of [{ ...filter, authors: [] }, { ...filter, authors: [author, author] }, { ...filter, authors: ['A'.repeat(64)] }, { ...filter, authors: Array(2049).fill(0).map((_, n) => n.toString(16).padStart(64, '0')) }, { ...filter, '#v': [tier] }, { ...filter, '#p': [device] },
      { ...filter, ids: [event.id] }, { ...filter, limit: 257 }, { ...filter, limit: 0 }, { ...filter, since: 6, until: 5 }, { ...filter, since: -1 }, { kinds: [4470], limit: 32 }, { ...filter, kinds: [4470, 4460] }]) {
      expect(captureSyncQuery({ endpoint, filter: bad as unknown as typeof filter })).toBeNull(); expect(validSyncFilter(bad)).toBe(false);
    }
    // Whatever stands in one of a device asked for: with tags, of another length, empty. The page judges it, and what lies below it is read.
    for (const row of [at({}), at({ tags: [['p', device]] }), at({ content: '' })]) for (const live of [false, true]) expect(parseFactsFrame(frame(row), filter, 's', { live })).toMatchObject({ kind: 'event', wire: wireJson(row) });
    for (const row of [at({}, fromHex('05'.repeat(32), 32)), at({ kind: 4460 }), wrap]) expect(parseFactsFrame(frame(row), filter, 's').kind).toBe('invalid');
    expect(parseFactsFrame(frame(at({})), query.filter, 's').kind).toBe('invalid');
    expect(parseFactsFrame(frame(at({})), { ...filter, until: NOW - 1 }, 's').kind).toBe('invalid'); expect(parseFactsFrame(frame(at({})), { ...filter, until: NOW - 1 }, 's', { live: true }).kind).toBe('other');
  });
  it('drops an event outside a live REQ\'s window instead of ending the subscription; a finite query stays strict', () => {
    const wraps = { kinds: [1059] as const, '#p': [device] as [string], limit: 64, since: NOW };
    expect(parseFactsFrame(JSON.stringify(['EVENT', 's', wrap]), wraps, 's').kind).toBe('invalid');
    expect(parseFactsFrame(JSON.stringify(['EVENT', 's', wrap]), wraps, 's', { live: true }).kind).toBe('other');
    expect(parseFactsFrame(JSON.stringify(['EVENT', 's', foreign]), { ...wraps, since: 0 }, 's', { live: true }).kind).toBe('invalid');
    const facts = { ...query.filter, since: event.created_at + 1 };
    expect(parseFactsFrame(JSON.stringify(['EVENT', 's', event]), facts, 's').kind).toBe('invalid');
    expect(parseFactsFrame(JSON.stringify(['EVENT', 's', event]), facts, 's', { live: true }).kind).toBe('other');
    expect(parseFactsFrame(JSON.stringify(['EVENT', 's', event]), { ...facts, since: event.created_at }, 's', { live: true }).kind).toBe('event');
  });
  it('keeps the REQ open after EOSE, reports EOSE once per subscription and keeps delivering without a deadline', async () => {
    const clock = fakeClock(0), frames: string[] = [], eose = vi.fn(), batches: string[][] = [];
    const ports: FiniteFactsPorts = { sendWire: (frame) => { frames.push(frame); }, batch: async (_s, wires) => { batches.push([...wires]); return 'ack'; },
      authenticate: async () => ({ kind: 'unavailable', reason: 'closed' }), nextSubscription: () => 'live-1', monotonicNowMs: () => clock.nowMs(), nowSeconds: () => NOW,
      timers: clock, yieldTask: async () => {}, live: true, eose };
    const op = startFiniteFactsQuery({ endpoint, filter: { ...query.filter, limit: 1 } }, ports, new AbortController().signal); await flush();
    expect(JSON.parse(frames[0]!)[0]).toBe('REQ');
    op.receive(JSON.stringify(['EVENT', 'live-1', event])); op.receive(JSON.stringify(['EOSE', 'live-1'])); await flush();
    expect(eose).toHaveBeenCalledOnce(); expect(frames.some((frame) => JSON.parse(frame)[0] === 'CLOSE')).toBe(false);
    await clock.advance(10 * 60_000);
    const later = finalizeEvent({ kind: 4460, created_at: NOW + 60, tags: [['v', tier], ['c', '2']], content: 'opaque' }, secret);
    op.receive(JSON.stringify(['EVENT', 'live-1', later])); await flush();
    expect(batches.flat()).toEqual([wireJson(event), wireJson(later)]);
    let stopped = false; void op.result.then(() => { stopped = true; }); await flush(); expect(stopped).toBe(false);
    op.cancel(); expect((await op.result).stop).toEqual({ kind: 'unavailable', reason: 'cancelled' }); expect(JSON.parse(frames.at(-1)!)[0]).toBe('CLOSE');
  });
});
