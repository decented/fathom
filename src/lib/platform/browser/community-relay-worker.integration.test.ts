import { finalizeEvent, getPublicKey } from 'nostr-tools/pure';
import { type AddressInfo } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { communityCalendar, communityEvents } from '../../core/calendar/community';
import { fetchCommunityEvents, type CommunityDeps, type CommunitySocket } from './community-relay-worker';

// The real worker read, over real sockets, against a local relay: the frames it sends, what it never sends, and what it returns.

const owner = new Uint8Array(32).fill(11);
const stranger = new Uint8Array(32).fill(12);
const publisher = getPublicKey(owner);
const identifier = 'forest-club';
const list = finalizeEvent({
  kind: 31924, created_at: 100, content: '',
  tags: [['d', identifier], ['title', 'Forest club'], ['a', `31922:${publisher}:picnic`], ['a', `31923:${publisher}:workshop`], ['a', `31922:${getPublicKey(stranger)}:theirs`]],
}, owner);
const picnic = finalizeEvent({ kind: 31922, created_at: 90, content: 'Bring lunch', tags: [['d', 'picnic'], ['title', 'Picnic'], ['start', '2026-12-05'], ['end', '2026-12-06']] }, owner);
const workshop = finalizeEvent({
  kind: 31923, created_at: 91, content: '', tags: [['d', 'workshop'], ['title', 'Kites'], ['start', '1796207400'], ['end', '1796211000'], ['start_tzid', 'Europe/London']],
}, owner);

interface Fixture { url: string; server: WebSocketServer; received: unknown[]; authReplies: unknown[]; closedSockets: number }
const open: WebSocketServer[] = [];
afterEach(async () => { await Promise.all(open.splice(0).map((s) => new Promise<void>((done) => { for (const c of s.clients) c.terminate(); s.close(() => done()); }))); });

async function relay(options: { challenge?: boolean; auth?: boolean } = {}): Promise<Fixture> {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  open.push(server);
  await new Promise<void>((done) => server.on('listening', done));
  const fixture: Fixture = { url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`, server, received: [], authReplies: [], closedSockets: 0 };
  server.on('connection', (socket) => {
    if (options.challenge) socket.send(JSON.stringify(['AUTH', 'a-challenge']));
    socket.on('close', () => { fixture.closedSockets++; });
    socket.on('message', (raw) => {
      const frame = JSON.parse(String(raw)) as unknown[];
      fixture.received.push(frame);
      if (frame[0] === 'AUTH') fixture.authReplies.push(frame);
      if (frame[0] !== 'REQ') return;
      const filter = frame[2] as { kinds: number[] };
      const events = filter.kinds[0] === 31924 ? [list] : [picnic, workshop];
      for (const event of events) socket.send(JSON.stringify(['EVENT', frame[1], event]));
      socket.send(JSON.stringify(['EOSE', frame[1]]));
    });
  });
  return fixture;
}

// The worker only ever names canonical wss:// relays; the test maps those names onto the local sockets.
const deps = (map: Record<string, string>): CommunityDeps => ({
  socket: (url) => new WebSocket(map[url]!) as unknown as CommunitySocket,
  after: (ms, fn) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); },
});
const settle = () => new Promise((done) => setTimeout(done, 100));

describe('community read against a local relay', () => {
  it('sends the two exact requests and the closes, answers nothing, and returns the signed events', async () => {
    const a = await relay({ challenge: true });
    const reply = await fetchCommunityEvents({ relays: ['wss://relay.test'], publisher, identifier }, deps({ 'wss://relay.test': a.url }));
    await settle();
    expect(a.received).toEqual([
      ['REQ', 'c1', { kinds: [31924], authors: [publisher], '#d': [identifier], limit: 4 }],
      ['CLOSE', 'c1'],
      ['REQ', 'c2', { kinds: [31922, 31923], authors: [publisher], '#d': ['picnic', 'workshop'], limit: 512 }],
      ['CLOSE', 'c2'],
    ]);
    expect(a.authReplies).toEqual([]);
    expect(a.closedSockets).toBe(1);
    expect(reply.relays).toEqual([{ url: 'wss://relay.test', outcome: 'eose' }]);
    expect(reply.events).toEqual([list, picnic, workshop].map((e) => JSON.parse(JSON.stringify(e))));

    // The page re-verifies everything: the returned events project into the calendar and its two events, and the other key's listing is counted out.
    const calendar = communityCalendar({ publisher, identifier }, new Set(), reply.events)!;
    expect(calendar.leftOut).toBe(1);
    expect(communityEvents(calendar, reply.events).map((e) => e.title)).toEqual(['Picnic', 'Kites']);
  });

  it('asks three relays independently and survives one that is down', async () => {
    const a = await relay(), b = await relay();
    const down = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((done) => down.on('listening', done));
    const dead = `ws://127.0.0.1:${(down.address() as AddressInfo).port}`;
    await new Promise<void>((done) => down.close(() => done()));
    const reply = await fetchCommunityEvents(
      { relays: ['wss://a.test', 'wss://b.test', 'wss://c.test'], publisher, identifier },
      deps({ 'wss://a.test': a.url, 'wss://b.test': b.url, 'wss://c.test': dead }),
    );
    await settle();
    expect(reply.relays).toEqual([
      { url: 'wss://a.test', outcome: 'eose' }, { url: 'wss://b.test', outcome: 'eose' }, { url: 'wss://c.test', outcome: 'failed' },
    ]);
    expect(reply.events).toHaveLength(3);
    for (const fixture of [a, b]) {
      expect(fixture.received.map((f) => (f as string[])[0])).toEqual(['REQ', 'CLOSE', 'REQ', 'CLOSE']);
      expect(fixture.closedSockets).toBe(1);
    }
  });
});
