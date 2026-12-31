import { setImmediate } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { fakeClock } from '../../../test/fake-signer';
import type { Fathom } from '../core';
import type { SyncQuery } from '../core/sync/finite-receive-types';
import { browserEndpointCodec } from '../platform/browser/sync-endpoint';
import type { FiniteFactReceiveStop } from './finite-receive';
import { createLook, type LookPorts, type LookResult, type LookTransport } from './look-for-sync';

// Spec 05 §1 "Sync turned off, and on again": one press is one look, with its limits, and what it says of what it could not read. The Core and the relays are stand-ins here;
// sync-on-again.test.ts and its neighbours run the whole app.

const hex = (n: number): string => n.toString(16).padStart(64, '0');
const ME = hex(0xa1), DEVICE = hex(0xd1), OTHER = hex(0xd2), ONE = 'wss://one.example', TWO = 'wss://two.example';
const OFF = { mode: 1 }, on = (...relays: string[]) => ({ mode: 2, relays, media: [] as string[] });
/** A message on a relay. `record`: the version it carries; otherwise something else, or what the signer can't read. */
interface Message { id: string; at: number; record?: { version: number; storage: object }; what?: 'root-lock' | 'hello' | 'other' | 'junk' }
let made = 0;
const message = (at: number, more: Omit<Message, 'id' | 'at'>): Message => ({ id: hex(0x10_0000 + ++made), at, ...more });
type Answer = (query: SyncQuery, turn: number) => Message[] | FiniteFactReceiveStop | Promise<Message[] | FiniteFactReceiveStop>;
const ENDED: FiniteFactReceiveStop = { kind: 'eose', hints: { finish: false, more: false, auth: false } };

function world(o: { listed?: boolean; relays?: string[]; device?: Record<string, Answer>; identity?: Record<string, Answer>; signer?: (id: string) => 'yes' | 'no' | 'silent' } = {}) {
  const clock = fakeClock(), relays = o.relays ?? [ONE], errors: string[] = [], known = new Map<string, Message>();
  const records = [{ version: 1, eventId: hex(1), storage: on(...relays) }, { version: 2, eventId: hex(2), storage: OFF }] as { version: number; eventId: string; storage: object }[];
  const snapshot = () => ({ records: [...records], ledger: { record: { ...records.at(-1)!, managing: hex(0xb1), guardians: [{ pubkey: ME }, { pubkey: hex(0xb1) }], devices: { [ME]: o.listed === false ? [OTHER] : [DEVICE, OTHER] } }, devices: new Map(), identityCuts: () => [] } });
  const asked: { endpoint: string; key: string; at: number }[] = [], opened: string[] = [], handed: string[] = [], auth: unknown[] = [];
  let loads = 0, closed = 0, live = true;
  const take = (m: Message) => {
    handed.push(m.id);
    const now = records.at(-1)!;
    if (!m.record) return { kind: 'refused', reason: 'unsupported-inner' };
    if (m.record.version <= now.version) return { kind: 'unchanged' };
    if (m.record.version > now.version + 1) return { kind: 'held', reason: 'missing-record' };
    records.push({ version: m.record.version, eventId: hex(m.record.version), storage: m.record.storage });
    return { kind: 'accepted', change: 'advanced', recordId: hex(m.record.version) };
  };
  const core = {
    writable: true, person: ME, snapshot,
    acceptDeviceRecordEnvelope: async (wire: string) => take(known.get((JSON.parse(wire) as { id: string }).id)!),
    openIdentityWrap: async (wire: string) => {
      const m = known.get((JSON.parse(wire) as { id: string }).id)!, said = o.signer?.(m.id) ?? 'yes';
      opened.push(m.id);
      if (said === 'silent') return new Promise(() => undefined);
      return said === 'no' ? { kind: 'signer-unavailable' } : m.what === 'junk' ? { kind: 'invalid' } : { kind: 'opened', token: m, what: m.record ? 'record' : m.what };
    },
    acceptIdentityWrap: async (m: Message) => (m.record ? { kind: 'record', result: take(m) } : (handed.push(m.id), { kind: 'none' })),
    authenticateRelay: async (input: unknown) => { auth.push(input); return { kind: 'unavailable', reason: 'unbound-device' }; },
  };
  const answering = (of: Record<string, Answer> | undefined) => (query: SyncQuery, callbacks: { batch(n: number, wires: readonly string[]): Promise<unknown>; authenticate?(challenge: string, signal: AbortSignal): Promise<unknown> }, signal: AbortSignal) => {
    const turn = asked.filter((x) => x.endpoint === query.endpoint).length;
    asked.push({ endpoint: query.endpoint, key: (query.filter as unknown as { '#p': string[] })['#p'][0]!, at: clock.nowMs() });
    const stopped = new Promise<FiniteFactReceiveStop>((yes) => { signal.addEventListener('abort', () => yes({ kind: 'unavailable', reason: 'cancelled' }), { once: true }); });
    const result = (async () => {
      const said = await Promise.race([(of?.[query.endpoint] ?? (() => []))(query, turn), stopped]);
      if (!Array.isArray(said)) return { stop: said, receivedEvents: 0, receivedBytes: 0, deliveredEvents: 0, relayComplete: 'unverified' as const };
      for (const m of said) known.set(m.id, m);
      if (said.length > 0) await callbacks.batch(1, said.map((m) => JSON.stringify({ id: m.id, created_at: m.at })));
      return { stop: ENDED, receivedEvents: said.length, receivedBytes: 0, deliveredEvents: said.length, relayComplete: 'unverified' as const };
    })();
    return { result, settled: result.then(() => undefined), cancel() {} };
  };
  const ports: LookPorts = {
    current: () => (live ? core as unknown as Fathom : null), device: DEVICE, codec: browserEndpointCodec, clock, timers: clock, acquireNetwork: async () => ({ release: async () => undefined }) as never,
    load: async () => { loads++; return { receive: answering(o.device), receiveIdentity: answering(o.identity), close: async () => { closed++; } } as unknown as LookTransport; },
    retiring() {}, onError: (e) => void errors.push(String(e)),
  };
  /** One press; `minutes` go by in steps of a second until it has said something. */
  const press = async (seconds = 0): Promise<LookResult | null> => {
    const action = createLook(ports); let said: LookResult | null = null;
    void (action.operation.result as Promise<LookResult>).then((r) => { said = r; }); action.start();
    for (let s = 0; ; s++) { for (let k = 0; said === null && k < 300; k++) await setImmediate(); if (said !== null || s >= seconds) break; await clock.advance(1000); }
    return said;
  };
  return { clock, records, asked, opened, handed, auth, errors, press, ports, loads: () => loads, closed: () => closed, stop: () => { live = false; } };
}
/** As a relay answers: newest first, down from `until`, at most as many as asked for. */
const holding = (messages: () => readonly Message[]): Answer => ({ filter }) => {
  const { until = Infinity, since = 0, limit } = filter as { until?: number; since?: number; limit: number };
  return messages().filter((m) => m.at <= until && m.at >= since).sort((a, b) => b.at - a.at).slice(0, limit);
};
const T = 1_699_000_000, OFFSTILL: LookResult = { kind: 'looked', sync: 'off', unread: [], gap: false, more: false };

describe('how long and how much one press asks', () => {
  it('gives a relay 30 seconds for a page, names it, and goes on to the next', async () => {
    const found = message(T, { record: { version: 3, storage: on(TWO) } }), w = world({ relays: [ONE, TWO], device: { [ONE]: () => new Promise(() => undefined), [TWO]: holding(() => [found]) } });
    const start = w.clock.nowMs();
    expect(await w.press(60)).toEqual({ ...OFFSTILL, sync: 'on', unread: [ONE] });
    expect(w.asked.find((x) => x.endpoint === TWO)!.at - start).toBe(30_000);
    expect([w.loads(), w.closed()]).toEqual([1, 1]);
  });
  it('ends the reading after three minutes: a relay whose turn has not come counts as not read', async () => {
    const relays = Array.from({ length: 8 }, (_, n) => `wss://r${n}.example`);
    const w = world({ relays, device: Object.fromEntries(relays.map((r) => [r, () => new Promise<Message[]>((yes) => { w.clock.schedule(25_000, () => yes([])); })])) });
    const start = w.clock.nowMs(), said = await w.press(400);
    expect(w.clock.nowMs() - start).toBe(180_000);
    // Seven answered within 175 seconds; the eighth was cut off.
    expect(said).toEqual({ ...OFFSTILL, unread: [relays.at(-1)] });
  });
  it.each<[string, FiniteFactReceiveStop]>([
    ['refuses', { kind: 'refused', reason: 'other' }], ['asks who reads, and gets no answer', { kind: 'unavailable', reason: 'auth-unavailable' }], ['wants an answer first', { kind: 'refused', reason: 'auth-required' }],
    ['loses the connection', { kind: 'error', code: 'connection' }], ['takes too long', { kind: 'error', code: 'timeout' }], ['answers with something else', { kind: 'error', code: 'protocol' }],
    ['is busy', { kind: 'unavailable', reason: 'busy' }], ['is closed', { kind: 'unavailable', reason: 'closed' }], ['stops at a limit before anything has come', { kind: 'bounded', reason: 'byte-limit' }],
  ])('never says "still off" of a relay that has not been read to the end: one that %s, at once or after a page', async (_how, stop) => {
    // "On" lies there, behind a page of other messages.
    const box = [...Array.from({ length: 32 }, (_, k) => message(T - k, {})), message(T - 40, { record: { version: 3, storage: on(ONE) } })];
    for (const at of [0, 1]) {
      const w = world({ relays: [ONE, TWO], device: { [ONE]: (query, turn) => (turn === at ? stop : holding(() => box)(query, turn)) } });
      expect(await w.press()).toEqual({ ...OFFSTILL, unread: [ONE] });
    }
  });
  it('asks a relay for at most 64 pages, and does not call one read that has more', async () => {
    let at = T;
    const w = world({ device: { [ONE]: () => Array.from({ length: 32 }, () => message(--at, {})) } });
    expect(await w.press()).toEqual({ ...OFFSTILL, unread: [ONE] });
    expect(w.asked.length).toBe(64);
  });
});

describe('the messages to the person, where the record does not list the device', () => {
  const others = (n: number, from = T) => Array.from({ length: n }, (_, k) => message(from - k, { what: 'hello' }));
  it('asks for them there alone: a listed device asks for none, and its signer is asked nothing', async () => {
    const box = [message(T, { record: { version: 3, storage: on(ONE) } })], w = world({ identity: { [ONE]: holding(() => box) } });
    expect(await w.press()).toEqual(OFFSTILL);
    expect([[...new Set(w.asked.map((x) => x.key))], w.opened]).toEqual([[DEVICE], []]);
  });
  it('takes a family record from them and nothing else', async () => {
    const box = [message(T, { what: 'root-lock' }), message(T - 1, { what: 'hello' }), message(T - 2, { what: 'junk' }), message(T - 3, { record: { version: 3, storage: on(ONE) } }), message(T - 4, { what: 'other' })];
    const w = world({ listed: false, identity: { [ONE]: holding(() => box) } });
    expect(await w.press()).toEqual({ ...OFFSTILL, sync: 'on' });
    expect([w.opened.length, w.handed]).toEqual([5, [box[3]!.id]]);
  });
  it('leaves them closed once a message to the device has turned sync on', async () => {
    const found = message(T, { record: { version: 3, storage: on(ONE) } }), box = others(3), w = world({ listed: false, device: { [ONE]: holding(() => [found]) }, identity: { [ONE]: holding(() => box) } });
    expect(await w.press()).toEqual({ ...OFFSTILL, sync: 'on' }); expect(w.opened).toEqual([]);
  });
  it('opens at most 16 for a press, and the next press goes on with the others', async () => {
    const box = [...others(20), message(T - 100, { record: { version: 3, storage: on(ONE) } })], w = world({ listed: false, identity: { [ONE]: holding(() => box) } });
    expect(await w.press()).toEqual({ ...OFFSTILL, more: true }); expect(w.opened.length).toBe(16);
    expect(await w.press()).toEqual({ ...OFFSTILL, sync: 'on' });
    expect([w.opened.length, new Set(w.opened).size]).toEqual([21, 21]);
  });
  it('goes on past family records that this device holds already', async () => {
    // Every version is in the messages to the person several times over: those of the time before, and those sent again.
    const held = Array.from({ length: 18 }, (_, k) => message(T - k, { record: { version: 1 + k % 2, storage: OFF } }));
    const w = world({ listed: false, identity: { [ONE]: holding(() => held) } });
    expect(await w.press()).toEqual({ ...OFFSTILL, more: true });
    expect(await w.press()).toEqual(OFFSTILL);
    expect([w.opened.length, new Set(w.opened).size]).toEqual([18, 18]);
  });
  it('goes on past family records that wait for one before them, and says only then that one is missing', async () => {
    const waiting = [...Array.from({ length: 18 }, (_, k) => message(T - k, { record: { version: 21 - k, storage: on(ONE) } })), message(T - 50, { record: { version: 3, storage: OFF } })];
    const w = world({ listed: false, identity: { [ONE]: holding(() => waiting) } });
    // Only "press again" is true so far: nothing says yet that the versions before them are missing.
    expect(await w.press()).toEqual({ ...OFFSTILL, more: true });
    expect(await w.press()).toEqual({ ...OFFSTILL, sync: 'on' });
    expect([w.records.at(-1)!.version, new Set(w.opened).size, w.opened.length]).toEqual([21, 19, 19]);
  });
  it('puts a version that came to the device after one that came to the person', async () => {
    const [third, fourth] = [message(T, { record: { version: 3, storage: OFF } }), message(T, { record: { version: 4, storage: OFF } })];
    const w = world({ listed: false, device: { [ONE]: holding(() => [fourth]) }, identity: { [ONE]: holding(() => [third]) } });
    expect(await w.press()).toEqual(OFFSTILL); expect(w.records.at(-1)!.version).toBe(4);
  });
  it('says so where the signer says no or nothing, and asks it again at the next press', async () => {
    let answer: 'yes' | 'no' | 'silent' = 'no';
    const box = [message(T, { record: { version: 3, storage: on(ONE) } }), ...others(3, T - 5)], w = world({ listed: false, signer: () => answer, identity: { [ONE]: holding(() => box) } });
    expect(await w.press()).toEqual({ ...OFFSTILL, signer: true }); expect(w.opened.length).toBe(1);
    answer = 'silent'; const start = w.clock.nowMs();
    expect(await w.press(90)).toEqual({ ...OFFSTILL, signer: true }); expect([w.opened.length, w.clock.nowMs() - start]).toEqual([2, 60_000]);
    answer = 'yes'; expect(await w.press()).toEqual({ ...OFFSTILL, sync: 'on' });
  });
  it('does not call a relay read that gave the messages to the device and refused those to the person', async () => {
    const w = world({ listed: false, identity: { [ONE]: () => ({ kind: 'unavailable', reason: 'auth-unavailable' }) } });
    expect(await w.press()).toEqual({ ...OFFSTILL, unread: [ONE] });
  });
});

describe('what a look says of what it found', () => {
  it('takes versions one after the other, whatever order they come in', async () => {
    const versions = [3, 4, 5].map((version, k) => message(T + k, { record: { version, storage: version === 4 ? OFF : on(ONE) } })), w = world({ device: { [ONE]: holding(() => versions) } });
    expect(await w.press()).toEqual({ ...OFFSTILL, sync: 'on' }); expect(w.records.map((r) => r.version)).toEqual([1, 2, 3, 4, 5]);
  });
  it('says there is a newer version it can not take when one before it is missing', async () => {
    const found = message(T, { record: { version: 4, storage: on(ONE) } }), w = world({ device: { [ONE]: holding(() => [found]) } });
    expect(await w.press()).toEqual({ ...OFFSTILL, gap: true });
  });
  it('asks a relay nothing where sync was never on, or is on', async () => {
    for (const storage of [[OFF, OFF], [OFF, on(ONE)]]) {
      const w = world(); w.records.splice(0, 2, ...storage.map((s, k) => ({ version: k + 1, eventId: hex(k + 1), storage: s })));
      expect(await w.press()).toEqual({ kind: 'refused', reason: 'not-now' }); expect(w.loads()).toBe(0);
    }
  });
});
