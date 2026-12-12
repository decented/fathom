import { finalizeEvent, getPublicKey } from 'nostr-tools/pure';
import { describe, expect, it } from 'vitest';
import {
  COMMUNITY_DEADLINE_MS, COMMUNITY_FRAME_MAX_BYTES, COMMUNITY_RELAY_MAX_EVENTS, fetchCommunityEvents, parseCommunityRequest,
  type CommunityDeps, type CommunitySocket,
} from './community-relay-worker';

const owner = new Uint8Array(32).fill(1);
const other = new Uint8Array(32).fill(2);
const publisher = getPublicKey(owner);
const identifier = 'home-ed';
const request = (urls: string[]) => ({ relays: urls, publisher, identifier });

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
  say(frame: unknown): void { this.onmessage?.({ data: typeof frame === 'string' ? frame : JSON.stringify(frame) }); }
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

const calendar = (members: string[], created_at = 10, secret = owner) =>
  finalizeEvent({ kind: 31924, created_at, content: '', tags: [['d', identifier], ['title', 'Home education'], ...members.map((a) => ['a', a])] }, secret);
const dated = (name: string, secret = owner, kind = 31922) =>
  finalizeEvent({ kind, created_at: 5, content: '', tags: [['d', name], ['title', name], ['start', kind === 31922 ? '2026-12-02' : '1796207400']] }, secret);
const ref = (kind: number, name: string, secret = owner) => `${kind}:${getPublicKey(secret)}:${name}`;
const LIST_REQ = ['REQ', 'c1', { kinds: [31924], authors: [publisher], '#d': [identifier], limit: 4 }];

describe('community read: wire behaviour', () => {
  it('asks the list, resolves it in the worker, then asks once for exactly its members, closing each subscription', async () => {
    const h = harness();
    const done = fetchCommunityEvents(request(['wss://one.example']), h.deps);
    const s = h.sockets.get('wss://one.example')!;
    expect(s.sent).toEqual([]);
    s.open();
    expect(s.sent).toEqual([LIST_REQ]);
    const a = dated('Forest'), b = dated('Forest', owner, 31923), c = dated('Walk');
    const strangers = ref(31922, 'Theirs', other);
    const list = calendar([ref(31922, 'Forest'), ref(31923, 'Forest'), ref(31922, 'Walk'), strangers]);
    s.say(['EVENT', 'c1', list]);
    s.say(['EOSE', 'c1']);
    expect(s.sent.slice(1)).toEqual([
      ['CLOSE', 'c1'],
      ['REQ', 'c2', { kinds: [31922, 31923], authors: [publisher], '#d': ['Forest', 'Walk'], limit: 512 }],
    ]);
    s.say(['EVENT', 'c2', a]); s.say(['EVENT', 'c2', b]); s.say(['EVENT', 'c2', c]); s.say(['EVENT', 'c2', a]);
    s.say(['EOSE', 'c2']);
    expect(s.sent.slice(3)).toEqual([['CLOSE', 'c2']]);
    expect(s.closed).toBe(true);
    const reply = await done;
    expect(reply.relays).toEqual([{ url: 'wss://one.example', outcome: 'eose' }]);
    expect(reply.events.map((e) => (e as { id: string }).id).sort()).toEqual([list.id, a.id, b.id, c.id].sort());
    expect(h.timers.every((t) => !t.live)).toBe(true);
  });

  it('counts an event only once it verifies: a forged copy carrying a real id cannot keep the real one out, and junk is not forwarded', async () => {
    const h = harness();
    const done = fetchCommunityEvents(request(['wss://bad.example', 'wss://good.example']), h.deps);
    const bad = h.sockets.get('wss://bad.example')!, good = h.sockets.get('wss://good.example')!;
    bad.open(); good.open();
    const list = calendar([ref(31922, 'Forest')]);
    const forgedList = { ...list, sig: 'f'.repeat(128) }; // the real list's id, nobody's signature
    bad.say(['EVENT', 'c1', forgedList]); bad.say(['EOSE', 'c1']);
    good.say(['EVENT', 'c1', list]); good.say(['EOSE', 'c1']);
    expect(bad.sent.at(-1)).toEqual(['REQ', 'c2', { kinds: [31922, 31923], authors: [publisher], '#d': ['Forest'], limit: 512 }]);
    const real = dated('Forest');
    const forged = { ...real, sig: '0'.repeat(128) };
    const tampered = { ...real, content: 'edited' }; // the id no longer matches
    bad.say(['EVENT', 'c2', forged]); bad.say(['EVENT', 'c2', tampered]); bad.say(['EOSE', 'c2']);
    good.say(['EVENT', 'c2', real]); good.say(['EOSE', 'c2']);
    const reply = await done;
    expect(reply.events.map((e) => (e as { id: string; sig: string }).sig).sort()).toEqual([list.sig, real.sig].sort());
  });

  it('never answers AUTH and records a CLOSED auth-required', async () => {
    const h = harness();
    const done = fetchCommunityEvents(request(['wss://one.example']), h.deps);
    const s = h.sockets.get('wss://one.example')!;
    s.open();
    s.say(['AUTH', 'challenge']);
    s.say(['CLOSED', 'c1', 'auth-required: sign in']);
    expect(s.sent).toEqual([LIST_REQ, ['CLOSE', 'c1']]);
    expect(s.closed).toBe(true);
    expect((await done).relays).toEqual([{ url: 'wss://one.example', outcome: 'auth-required' }]);
  });

  it('records other CLOSED reasons as refused, with the CLOSE and the socket closed', async () => {
    const h = harness();
    const done = fetchCommunityEvents(request(['wss://one.example']), h.deps);
    const s = h.sockets.get('wss://one.example')!;
    s.open(); s.say(['CLOSED', 'c1', 'blocked: no']);
    expect(s.sent).toEqual([LIST_REQ, ['CLOSE', 'c1']]);
    expect((await done).relays[0]!.outcome).toBe('refused');
  });

  it('has a relay without the list wait for the newest valid list from another relay', async () => {
    const h = harness();
    const done = fetchCommunityEvents(request(['wss://a.example', 'wss://b.example']), h.deps);
    const a = h.sockets.get('wss://a.example')!, b = h.sockets.get('wss://b.example')!;
    a.open(); b.open();
    a.say(['EOSE', 'c1']);
    expect(a.sent).toEqual([LIST_REQ, ['CLOSE', 'c1']]); // still waiting: b may have it
    const old = calendar([ref(31922, 'Old')], 1), latest = calendar([ref(31922, 'New')], 2);
    b.say(['EVENT', 'c1', latest]); b.say(['EVENT', 'c1', old]);
    b.say(['EOSE', 'c1']);
    const members = ['REQ', 'c2', { kinds: [31922, 31923], authors: [publisher], '#d': ['New'], limit: 512 }];
    expect(a.sent[2]).toEqual(members);
    expect(b.sent[2]).toEqual(members);
    a.say(['EOSE', 'c2']); b.say(['EOSE', 'c2']);
    expect((await done).relays.map((r) => r.outcome)).toEqual(['eose', 'eose']);
  });

  it('sends no member request when no relay has a valid list, or the list names none of the publisher\'s events', async () => {
    const h = harness();
    const done = fetchCommunityEvents(request(['wss://a.example', 'wss://b.example']), h.deps);
    const a = h.sockets.get('wss://a.example')!, b = h.sockets.get('wss://b.example')!;
    a.open(); b.open();
    a.say(['EOSE', 'c1']);
    b.say(['EVENT', 'c1', calendar([ref(31922, 'Theirs', other)], 3, other)]); // not the followed publisher's: ignored
    b.say(['EOSE', 'c1']);
    expect(a.sent).toEqual([LIST_REQ, ['CLOSE', 'c1']]);
    expect(b.sent).toEqual([LIST_REQ, ['CLOSE', 'c1']]);
    expect((await done).relays.map((r) => r.outcome)).toEqual(['eose', 'eose']);

    const h2 = harness();
    const second = fetchCommunityEvents(request(['wss://a.example']), h2.deps);
    const s = h2.sockets.get('wss://a.example')!;
    s.open(); s.say(['EVENT', 'c1', calendar([ref(31922, 'Theirs', other)])]); s.say(['EOSE', 'c1']);
    expect(s.sent).toEqual([LIST_REQ, ['CLOSE', 'c1']]);
    expect((await second).relays[0]!.outcome).toBe('eose');
  });

  it('asks for at most 256 identifiers', async () => {
    const h = harness();
    void fetchCommunityEvents(request(['wss://a.example']), h.deps);
    const s = h.sockets.get('wss://a.example')!;
    s.open();
    s.say(['EVENT', 'c1', calendar(Array.from({ length: 300 }, (_, i) => ref(31922, `e${i}`)))]);
    s.say(['EOSE', 'c1']);
    const second = s.sent[2] as [string, string, { '#d': string[]; limit: number }];
    expect(second[2]['#d']).toHaveLength(256);
    expect(second[2].limit).toBe(512);
  });

  it('ignores frames for other subscriptions, other authors and other kinds', async () => {
    const h = harness();
    const done = fetchCommunityEvents(request(['wss://a.example']), h.deps);
    const s = h.sockets.get('wss://a.example')!;
    s.open();
    const list = calendar([ref(31922, 'Forest')]);
    s.say(['EVENT', 'zzz', list]); s.say(['EVENT', 'c1', calendar([], 4, other)]); s.say(['EVENT', 'c1', dated('Forest')]); s.say(['NOTICE', 'hi']); s.say(['OK', 'x', true, '']);
    s.say(['EVENT', 'c1', list]); s.say(['EOSE', 'c1']);
    s.say(['EVENT', 'c2', dated('Forest', other)]); s.say(['EVENT', 'c2', dated('Forest')]); s.say(['EOSE', 'c2']);
    const reply = await done;
    expect(reply.events).toHaveLength(2);
  });

  it('ends a relay on a malformed or oversized frame, or too many events or bytes', async () => {
    const cases: [unknown, string][] = [
      ['not json', 'failed'], [{ a: 1 }, 'failed'], [[1, 2], 'failed'], [['EVENT', 'c1'], 'failed'], [['EVENT', 'c1', 'x'], 'failed'],
      ['x'.repeat(COMMUNITY_FRAME_MAX_BYTES + 1), 'limit'],
    ];
    for (const [frame, outcome] of cases) {
      const h = harness();
      const done = fetchCommunityEvents(request(['wss://a.example']), h.deps);
      const s = h.sockets.get('wss://a.example')!;
      s.open(); s.say(frame as string);
      expect(s.closed).toBe(true);
      expect(s.sent).toEqual([LIST_REQ, ['CLOSE', 'c1']]);
      expect((await done).relays[0]!.outcome).toBe(outcome);
    }
    const h = harness();
    const done = fetchCommunityEvents(request(['wss://a.example']), h.deps);
    const s = h.sockets.get('wss://a.example')!;
    s.open();
    const junk = JSON.stringify(['EVENT', 'c1', { id: 'x', kind: 1, pubkey: publisher }]);
    for (let i = 0; i <= COMMUNITY_RELAY_MAX_EVENTS; i++) s.say(junk);
    expect((await done).relays[0]!.outcome).toBe('limit');

    const h2 = harness();
    const second = fetchCommunityEvents(request(['wss://a.example']), h2.deps);
    const t = h2.sockets.get('wss://a.example')!;
    t.open();
    const big = JSON.stringify(['NOTICE', 'x'.repeat(COMMUNITY_FRAME_MAX_BYTES - 100)]);
    for (let i = 0; i < 9 && !t.closed; i++) t.say(big);
    expect((await second).relays[0]!.outcome).toBe('limit');
  });

  it('ends a relay that errors or closes early, and one whose socket cannot be made', async () => {
    const h = harness();
    const done = fetchCommunityEvents(request(['wss://a.example', 'wss://b.example']), h.deps);
    h.sockets.get('wss://a.example')!.onerror?.({});
    h.sockets.get('wss://b.example')!.open(); h.sockets.get('wss://b.example')!.onclose?.({});
    expect((await done).relays.map((r) => r.outcome)).toEqual(['failed', 'failed']);
    const none = await fetchCommunityEvents(request(['wss://a.example']), { ...h.deps, socket() { throw new Error('blocked'); } });
    expect(none).toEqual({ events: [], relays: [{ url: 'wss://a.example', outcome: 'failed' }] });
  });

  it('stops at the deadline: timeout for the silent, auth-required for the challenged, and keeps what it has', async () => {
    const h = harness();
    const done = fetchCommunityEvents(request(['wss://a.example', 'wss://b.example', 'wss://c.example']), h.deps);
    expect(h.timers.filter((t) => t.live).map((t) => t.ms)).toEqual([COMMUNITY_DEADLINE_MS]);
    const [a, b, c] = ['a', 'b', 'c'].map((x) => h.sockets.get(`wss://${x}.example`)!) as [FakeSocket, FakeSocket, FakeSocket];
    a.open(); b.open(); // c never opens
    const list = calendar([ref(31922, 'Forest')]);
    a.say(['EVENT', 'c1', list]);
    b.say(['AUTH', 'challenge']);
    h.fire();
    const reply = await done;
    expect(reply.relays.map((r) => r.outcome)).toEqual(['timeout', 'auth-required', 'timeout']);
    expect(reply.events).toHaveLength(1);
    expect([a, b, c].every((s) => s.closed)).toBe(true);
    expect(a.sent).toEqual([LIST_REQ, ['CLOSE', 'c1']]);
    expect(b.sent.filter((f) => (f as string[])[0] === 'AUTH')).toEqual([]);
    expect(c.sent).toEqual([]);
  });

  it('records a relay that finished its list request and was only waiting as eose at the deadline', async () => {
    const h = harness();
    const done = fetchCommunityEvents(request(['wss://a.example', 'wss://b.example']), h.deps);
    const a = h.sockets.get('wss://a.example')!, b = h.sockets.get('wss://b.example')!;
    a.open(); b.open();
    a.say(['EOSE', 'c1']);
    h.fire();
    expect((await done).relays.map((r) => r.outcome)).toEqual(['eose', 'timeout']);
    expect(a.sent).toEqual([LIST_REQ, ['CLOSE', 'c1']]);
  });

  it('accepts only the three named keys, canonical wss relays (one to three), a hex publisher and an identifier', async () => {
    const ok = request(['wss://a.example']);
    expect(parseCommunityRequest(ok)).toEqual(ok);
    const bad: unknown[] = [
      null, [], 'x', { ...ok, family: 'x' }, { relays: ok.relays, publisher }, { ...ok, relays: [] }, { ...ok, relays: ['ws://a.example'] },
      { ...ok, relays: ['wss://a.example/'] }, { ...ok, relays: ['wss://a.example', 'wss://a.example'] },
      { ...ok, relays: ['wss://a.example', 'wss://b.example', 'wss://c.example', 'wss://d.example'] },
      { ...ok, publisher: 'abc' }, { ...ok, identifier: '' }, { ...ok, identifier: 'x'.repeat(513) }, { ...ok, relays: 'wss://a.example' },
    ];
    for (const input of bad) {
      const h = harness();
      await expect(fetchCommunityEvents(input, h.deps)).rejects.toThrow();
      expect(h.sockets.size).toBe(0);
    }
  });
});
