import { type AddressInfo } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { pcalDKey, pcalEntryD, pcalMetaD, pcalPub, signPcalEntry, signPcalMeta, type PcalEntry } from '../../core/calendar/pcal-wire';
import { chooseLive, projectPrivate } from '../../app/private-calendars';
import {
  COMMUNITY_DEADLINE_MS, fetchPrivateCalendar, PRIVATE_GRACE_MS, parsePrivateCalendarRequest, readLiveAnswer, type CommunityDeps, type CommunitySocket,
} from './community-relay-worker';

// The private calendar read (spec 09 B.8): the two exact requests, the page's live list in between, no AUTH, and the same bounds as the public read.

const SK = new Uint8Array(32).fill(21);
const PUB = pcalPub(SK);
const READ = new Uint8Array(32).fill(22);
const dKey = pcalDKey(SK);
const rng = { bytes: (n: number) => crypto.getRandomValues(new Uint8Array(n)) };
const entry = (summary: string, date = '2026-12-12'): PcalEntry => ({ v: 1, summary, start: { date }, status: 'confirmed', rev: 1 });
const dA = pcalEntryD(dKey, 'aa'.repeat(16)), dB = pcalEntryD(dKey, 'bb'.repeat(16)), dGone = pcalEntryD(dKey, 'cc'.repeat(16));
const sealArgs = (d: string, createdAt = 100) => ({ sk: SK, d, n: 1, readKey: READ, createdAt, rng });
const meta = signPcalMeta({ v: 1, title: 'Swimming', rev: 2, live: [dA, dB] }, sealArgs(pcalMetaD(dKey), 200));
const swim = signPcalEntry(entry('Swim'), sealArgs(dA));
const gala = signPcalEntry(entry('Gala', '2026-12-19'), sealArgs(dB));
const withdrawn = signPcalEntry(entry('Old event'), sealArgs(dGone));
const keys = new Map([[1, READ]]);
const follow = { pub: PUB, n: 1 };
const choose = async (metas: unknown[]) => chooseLive(follow, metas, keys);

class FakeSocket implements CommunitySocket {
  sent: unknown[] = [];
  closed = false;
  onopen: CommunitySocket['onopen'] = null;
  onmessage: CommunitySocket['onmessage'] = null;
  onerror: CommunitySocket['onerror'] = null;
  onclose: CommunitySocket['onclose'] = null;
  constructor(readonly url: string) {}
  send(data: string): void { this.sent.push(JSON.parse(data)); }
  close(): void { this.closed = true; }
  open(): void { this.onopen?.({}); }
  say(frame: unknown): void { this.onmessage?.({ data: JSON.stringify(frame) }); }
}
function harness() {
  const sockets = new Map<string, FakeSocket>();
  const timers: { ms: number; fn: () => void; live: boolean }[] = [];
  const deps: CommunityDeps = {
    socket(url) { const s = new FakeSocket(url); sockets.set(url, s); return s; },
    after(ms, fn) { const t = { ms, fn, live: true }; timers.push(t); return () => { t.live = false; }; },
  };
  return { deps, sockets, timers, fire: () => timers.filter((t) => t.live).forEach((t) => { t.live = false; t.fn(); }) };
}
const tick = () => new Promise((done) => setTimeout(done, 0));
const META_REQ = ['REQ', 'p1', { kinds: [30872], authors: [PUB], limit: 4 }];

describe('private calendar read: requests', () => {
  it('accepts exactly relays and pub', () => {
    expect(parsePrivateCalendarRequest({ relays: ['wss://a.example'], pub: PUB })).toEqual({ relays: ['wss://a.example'], pub: PUB });
    for (const bad of [
      { relays: ['wss://a.example'], pub: PUB, key: 'x' }, { relays: [], pub: PUB }, { relays: ['wss://a.example/'], pub: PUB }, { relays: ['ws://a.example'], pub: PUB },
      { relays: ['wss://a.example', 'wss://b.example', 'wss://c.example', 'wss://d.example'], pub: PUB }, { relays: ['wss://a.example'], pub: 'AB'.repeat(32) }, null, [],
    ]) expect(() => parsePrivateCalendarRequest(bad)).toThrow();
  });
  it('takes only a bounded list of distinct 32-hex d from the page', () => {
    expect(readLiveAnswer([dA, dB])).toEqual([dA, dB]);
    for (const bad of [null, [], [dA, dA], ['x'], Array.from({ length: 257 }, (_, i) => i.toString(16).padStart(32, '0')), 'x']) expect(readLiveAnswer(bad)).toBeNull();
  });
});

describe('private calendar read: wire behaviour', () => {
  it('asks the metas, then exactly the live entries, closing each subscription and never answering AUTH', async () => {
    const h = harness();
    let handed: unknown[] = [];
    const done = fetchPrivateCalendar({ relays: ['wss://one.example'], pub: PUB }, async (metas) => { handed = metas; return choose(metas); }, h.deps);
    const s = h.sockets.get('wss://one.example')!;
    s.say(['AUTH', 'challenge']);
    s.open();
    expect(s.sent).toEqual([META_REQ]);
    s.say(['EVENT', 'p1', meta]);
    s.say(['EVENT', 'p1', swim]); // the wrong kind for this subscription: dropped
    s.say(['EOSE', 'p1']);
    await tick();
    expect(handed.map((e) => (e as { id: string }).id)).toEqual([meta.id]);
    expect(s.sent.slice(1)).toEqual([['CLOSE', 'p1'], ['REQ', 'p2', { kinds: [30871], authors: [PUB], '#d': [dA, dB], limit: 512 }]]);
    s.say(['EVENT', 'p2', swim]); s.say(['EVENT', 'p2', gala]); s.say(['EVENT', 'p2', swim]);
    s.say(['EOSE', 'p2']);
    const reply = await done;
    expect(s.sent.slice(3)).toEqual([['CLOSE', 'p2']]);
    expect(s.sent.some((f) => (f as unknown[])[0] === 'AUTH')).toBe(false);
    expect(s.closed).toBe(true);
    expect(reply.relays).toEqual([{ url: 'wss://one.example', outcome: 'eose' }]);
    expect(reply.events.map((e) => (e as { id: string }).id).sort()).toEqual([meta.id, swim.id, gala.id].sort());
  });

  it('sends no second request when the page names no live list (a new code, stopped, or nothing)', async () => {
    const h = harness();
    const done = fetchPrivateCalendar({ relays: ['wss://one.example'], pub: PUB }, async () => null, h.deps);
    const s = h.sockets.get('wss://one.example')!;
    s.open(); s.say(['EVENT', 'p1', meta]); s.say(['EOSE', 'p1']);
    const reply = await done;
    expect(s.sent).toEqual([META_REQ, ['CLOSE', 'p1']]);
    expect(reply.relays[0]!.outcome).toBe('eose');
  });

  it('waits for every relay to answer the meta request before asking the page, once', async () => {
    const h = harness();
    let asked = 0;
    const done = fetchPrivateCalendar({ relays: ['wss://a.example', 'wss://b.example'], pub: PUB }, async (metas) => { asked++; return choose(metas); }, h.deps);
    const a = h.sockets.get('wss://a.example')!, b = h.sockets.get('wss://b.example')!;
    a.open(); b.open();
    a.say(['EOSE', 'p1']);
    await tick();
    expect(asked).toBe(0);
    b.say(['EVENT', 'p1', meta]); b.say(['EOSE', 'p1']);
    await tick();
    expect(asked).toBe(1);
    for (const s of [a, b]) expect(s.sent.at(-1)).toEqual(['REQ', 'p2', { kinds: [30871], authors: [PUB], '#d': [dA, dB], limit: 512 }]);
    a.say(['EOSE', 'p2']); b.say(['CLOSED', 'p2', 'auth-required: no']);
    const reply = await done;
    expect(reply.relays).toEqual([{ url: 'wss://a.example', outcome: 'eose' }, { url: 'wss://b.example', outcome: 'auth-required' }]);
  });

  it('does not let a silent relay hold the others: three seconds after the first answer, the page is asked and the answering relay reads on', async () => {
    const h = harness();
    let asked = 0;
    const done = fetchPrivateCalendar({ relays: ['wss://a.example', 'wss://b.example'], pub: PUB }, async (metas) => { asked++; return choose(metas); }, h.deps);
    const a = h.sockets.get('wss://a.example')!;
    a.open(); // b accepts nothing and never answers
    a.say(['EVENT', 'p1', meta]); a.say(['EOSE', 'p1']);
    await tick();
    expect(asked).toBe(0);
    const grace = h.timers.find((t) => t.ms === PRIVATE_GRACE_MS && t.live)!;
    grace.live = false; grace.fn();
    await tick();
    expect(asked).toBe(1);
    expect(a.sent.at(-1)).toEqual(['REQ', 'p2', { kinds: [30871], authors: [PUB], '#d': [dA, dB], limit: 512 }]);
    a.say(['EVENT', 'p2', swim]); a.say(['EOSE', 'p2']);
    h.fire(); // the deadline ends the silent one
    const reply = await done;
    expect(reply.relays).toEqual([{ url: 'wss://a.example', outcome: 'eose' }, { url: 'wss://b.example', outcome: 'timeout' }]);
    expect(reply.events.map((e) => (e as { id: string }).id).sort()).toEqual([meta.id, swim.id].sort());
  });

  it('a relay still waiting for the page\'s live list at the deadline fetched no entries, so it is not a complete read (B1-m1)', async () => {
    const h = harness();
    const done = fetchPrivateCalendar({ relays: ['wss://one.example'], pub: PUB }, () => new Promise(() => {}), h.deps);
    const s = h.sockets.get('wss://one.example')!;
    s.open(); s.say(['EVENT', 'p1', meta]); s.say(['EOSE', 'p1']);
    await tick();
    h.fire();
    expect((await done).relays[0]!.outcome).toBe('timeout');
  });

  it('ends at the same 15-second deadline, keeping what it has', async () => {
    const h = harness();
    const done = fetchPrivateCalendar({ relays: ['wss://one.example'], pub: PUB }, choose, h.deps);
    expect(h.timers[0]!.ms).toBe(COMMUNITY_DEADLINE_MS);
    const s = h.sockets.get('wss://one.example')!;
    s.open(); s.say(['EVENT', 'p1', meta]);
    h.fire();
    const reply = await done;
    expect(reply.relays[0]!.outcome).toBe('timeout');
    expect(reply.events).toHaveLength(1);
  });
});

// ---- against a local relay ----

interface Fixture { url: string; received: unknown[]; closedSockets: number }
const servers: WebSocketServer[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map((s) => new Promise<void>((done) => { for (const c of s.clients) c.terminate(); s.close(() => done()); }))); });

/** A relay holding `events`: it answers each REQ with what matches kinds, authors and #d, as a NIP-01 relay would, and challenges every connection. */
async function relay(events: unknown[]): Promise<Fixture> {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  servers.push(server);
  await new Promise<void>((done) => server.on('listening', done));
  const fixture: Fixture = { url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`, received: [], closedSockets: 0 };
  server.on('connection', (socket) => {
    socket.send(JSON.stringify(['AUTH', 'a-challenge']));
    socket.on('close', () => { fixture.closedSockets++; });
    socket.on('message', (raw) => {
      const frame = JSON.parse(String(raw)) as unknown[];
      fixture.received.push(frame);
      if (frame[0] !== 'REQ') return;
      const filter = frame[2] as { kinds: number[]; authors: string[]; '#d'?: string[] };
      for (const event of events as { kind: number; pubkey: string; tags: string[][] }[]) {
        if (!filter.kinds.includes(event.kind) || !filter.authors.includes(event.pubkey)) continue;
        if (filter['#d'] && !filter['#d'].includes(event.tags.find((t) => t[0] === 'd')?.[1] ?? '')) continue;
        socket.send(JSON.stringify(['EVENT', frame[1], event]));
      }
      socket.send(JSON.stringify(['EOSE', frame[1]]));
    });
  });
  return fixture;
}
const deps = (map: Record<string, string>): CommunityDeps => ({
  socket: (url) => new WebSocket(map[url]!) as unknown as CommunitySocket,
  after: (ms, fn) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); },
});

describe('private calendar read against a local relay', () => {
  it('sends the two exact requests, answers no AUTH, and the page opens what came back; a withdrawn entry is gone by the manifest', async () => {
    // The relay still holds the withdrawn entry (this reader missed the kind 5); the meta no longer lists it.
    const a = await relay([meta, swim, gala, withdrawn]);
    const reply = await fetchPrivateCalendar({ relays: ['wss://relay.test'], pub: PUB }, choose, deps({ 'wss://relay.test': a.url }));
    await new Promise((done) => setTimeout(done, 100));
    expect(a.received).toEqual([
      ['REQ', 'p1', { kinds: [30872], authors: [PUB], limit: 4 }],
      ['CLOSE', 'p1'],
      ['REQ', 'p2', { kinds: [30871], authors: [PUB], '#d': [dA, dB], limit: 512 }],
      ['CLOSE', 'p2'],
    ]);
    expect(a.closedSockets).toBe(1);
    expect(reply.relays).toEqual([{ url: 'wss://relay.test', outcome: 'eose' }]);
    const view = projectPrivate(follow, [...reply.events, withdrawn], keys);
    expect(view.calendar?.title).toBe('Swimming');
    expect(view.events.map((e) => e.title)).toEqual(['Swim', 'Gala']);
    expect(view.private).toEqual({ unreadable: 0, newCode: false, stopped: false, noKey: false });
  });
});
