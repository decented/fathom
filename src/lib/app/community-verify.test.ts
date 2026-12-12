import { finalizeEvent, getPublicKey, verifyEvent } from 'nostr-tools/pure';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { communityCalendar, communityEvents } from '../core/calendar/community';
import { projectCommunity, trimCache } from './communities';

// Counts the real Schnorr checks: every verification in this file goes through nostr-tools' `verifyEvent`.
vi.mock('nostr-tools/pure', async (original) => {
  const actual = await original<typeof import('nostr-tools/pure')>();
  return { ...actual, verifyEvent: vi.fn(actual.verifyEvent) };
});
const checks = (): number => vi.mocked(verifyEvent).mock.calls.length;

let n = 0;
function world(members: number, versions: number) {
  const secret = new Uint8Array(32).fill(100 + ++n);
  const publisher = getPublicKey(secret);
  const names = Array.from({ length: members }, (_, i) => `m${i}`);
  const lists = Array.from({ length: versions }, (_, v) => finalizeEvent({ kind: 31924, created_at: 10 + v, content: '', tags: [['d', 'club'], ['title', `Club ${v}`], ...names.map((m) => ['a', `31922:${publisher}:${m}`])] }, secret));
  const events = names.flatMap((m) => Array.from({ length: versions }, (_, v) => finalizeEvent({ kind: 31922, created_at: 100 + v, content: '', tags: [['d', m], ['title', `${m} v${v}`], ['start', '2026-12-02']] }, secret)));
  return { secret, publisher, follow: { publisher, identifier: 'club' }, lists, events, names };
}

beforeEach(() => { vi.mocked(verifyEvent).mockClear(); });

describe('checking signatures', () => {
  it('checks only the newest valid list and the newest valid event of each listed member', () => {
    const w = world(20, 5);
    const before = checks();
    const view = projectCommunity(w.follow, [...w.lists, ...w.events].reverse());
    expect(view.calendar?.title).toBe('Club 4');
    expect(view.events).toHaveLength(20);
    expect(view.events.every((e) => e.title.endsWith('v4'))).toBe(true);
    expect(checks() - before).toBe(1 + 20); // 120 events offered
  });

  it('never checks the same event twice in a session, however many times it is projected or trimmed', () => {
    const w = world(15, 3);
    const raw = [...w.lists, ...w.events];
    projectCommunity(w.follow, raw);
    const once = checks();
    expect(once).toBeGreaterThan(0);
    projectCommunity(w.follow, raw);
    trimCache(w.follow, raw);
    trimCache(w.follow, trimCache(w.follow, raw));
    projectCommunity(w.follow, raw, `31922:${w.publisher}:m3`);
    const calendar = communityCalendar(w.follow, new Set(), raw)!;
    communityEvents(calendar, raw);
    expect(checks()).toBe(once);
  });

  it('a copied event\'s notice checks the list and that one event, not the whole cache', () => {
    const w = world(30, 2);
    const view = projectCommunity(w.follow, [...w.lists, ...w.events], `31922:${w.publisher}:m7`);
    expect(view.events.map((e) => e.title)).toEqual(['m7 v1']);
    expect(checks()).toBe(2);
  });

  it('reads past an invalid newest event without trusting it, and a forged copy of a real id does not stand in for it', () => {
    const w = world(1, 2);
    const [old, newest] = [w.events[0]!, w.events[1]!];
    const forged = { ...newest, sig: old.sig }; // the real id and fields, someone else's signature
    const view = projectCommunity(w.follow, [...w.lists, forged, old]);
    expect(view.events.map((e) => e.id)).toEqual([old.id]);
    expect(projectCommunity(w.follow, [...w.lists, forged, old, newest]).events.map((e) => e.id)).toEqual([newest.id]);
  });

  it('does not check events that are not the publisher\'s, not lists of this calendar, or not listed', () => {
    const w = world(2, 1);
    const stranger = new Uint8Array(32).fill(250);
    const noise = [
      finalizeEvent({ kind: 31924, created_at: 99, content: '', tags: [['d', 'club'], ['title', 'Fake']] }, stranger),
      finalizeEvent({ kind: 31924, created_at: 99, content: '', tags: [['d', 'other'], ['title', 'Other list']] }, w.secret),
      finalizeEvent({ kind: 31922, created_at: 99, content: '', tags: [['d', 'unlisted'], ['title', 'u'], ['start', '2026-12-02']] }, w.secret),
      { junk: true },
    ];
    const before = checks();
    const view = projectCommunity(w.follow, [...noise, ...w.lists, ...w.events]);
    expect(view.events).toHaveLength(2);
    expect(checks() - before).toBe(1 + 2);
  });
});
