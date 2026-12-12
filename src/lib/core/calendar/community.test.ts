import { finalizeEvent, getPublicKey } from 'nostr-tools/pure';
import { describe, expect, it } from 'vitest';
import { COMMUNITY_MEMBERS_MAX, communityCalendar, communityEvents } from './community';

const owner = new Uint8Array(32).fill(1);
const organiser = new Uint8Array(32).fill(2);
const outsider = new Uint8Array(32).fill(3);
const address = { publisher: getPublicKey(owner), identifier: 'home-ed' };
const organisers = new Set([getPublicKey(organiser)]);
const member = (kind: number, author: Uint8Array, name: string) => `${kind}:${getPublicKey(author)}:${name}`;

function list(created_at: number, members: string[], secret = owner, title = 'Home education') {
  return finalizeEvent({
    kind: 31924,
    created_at,
    content: '',
    tags: [['d', address.identifier], ['title', title], ...members.map((value) => ['a', value, 'wss://hint.example'])],
  }, secret);
}

function date(name: string, secret: Uint8Array, start: string, end?: string, created_at = 1) {
  const tags = [['d', name], ['title', name], ['start', start]];
  if (end !== undefined) tags.push(['end', end]);
  return finalizeEvent({ kind: 31922, created_at, content: 'Public description', tags }, secret);
}

describe('public community calendar projection', () => {
  it('accepts only signed members from the current list and the approved organisers', () => {
    const listed = member(31922, organiser, 'Forest: morning');
    const removed = member(31922, owner, 'Removed event');
    const stranger = member(31922, outsider, 'Stranger event');
    const old = list(1, [listed, removed]);
    const latest = list(2, [listed, listed, stranger]);
    const untrustedList = list(3, [removed], outsider);
    const forgedList = { ...latest, content: 'edited on the relay' };
    const calendar = communityCalendar(address, organisers, [untrustedList, latest, old, forgedList])!;
    expect(calendar).toEqual({
      id: latest.id,
      title: 'Home education',
      members: [{ kind: 31922, publisher: getPublicKey(organiser), identifier: 'Forest: morning' }],
      leftOut: 1,
      truncated: false,
    });

    const genuine = date('Forest: morning', organiser, '2026-12-02', '2026-12-04');
    const backlink = finalizeEvent({
      kind: 31922, created_at: 4, content: '',
      tags: [['d', 'Requested'], ['title', 'Requested'], ['start', '2026-12-02'],
        ['a', member(31924, owner, address.identifier)]],
    }, organiser);
    expect(communityEvents(calendar, [
      date('Removed event', owner, '2026-12-02'),
      date('Stranger event', outsider, '2026-12-02'),
      date('Forest: morning', outsider, '2026-12-02'),
      { ...genuine, content: 'forged' },
      backlink,
      genuine,
    ])).toEqual([expect.objectContaining({
      title: 'Forest: morning', id: genuine.id, allDay: true, startDate: '2026-12-02', endDate: '2026-12-04',
    })]);
  });

  it('uses the latest signed revision and resolves timestamp ties by the lowest id', () => {
    const ref = member(31922, owner, 'Workshop');
    const alternatives = [list(3, [ref], owner, 'One'), list(3, [ref], owner, 'Two')];
    alternatives.sort((a, b) => a.id < b.id ? -1 : 1);
    const calendar = communityCalendar(address, organisers, [alternatives[1], alternatives[0]])!;
    expect(calendar.id).toBe(alternatives[0]!.id);

    const first = date('Workshop', owner, '2026-12-01', undefined, 1);
    const newer = date('Workshop', owner, '2026-12-02', undefined, 2);
    const stillNewer = date('Workshop', owner, '2026-12-03', undefined, 2);
    expect(communityEvents(calendar, [newer, first, stillNewer])[0]?.id).toBe(
      newer.id < stillNewer.id ? newer.id : stillNewer.id,
    );

    const invalidNewest = date('Workshop', owner, '2026-02-29', undefined, 3);
    expect(communityEvents(calendar, [invalidNewest, newer, first])).toEqual([]);
  });

  it('validates exclusive ends and preserves timed instants and zone hints', () => {
    const calendar = communityCalendar(address, organisers, [list(1, [
      member(31922, owner, 'Invalid'),
      member(31923, organiser, 'Kite building'),
      member(31923, organiser, 'Reverse'),
    ])])!;
    const slots = ['Kite building', 'Reverse'].map((title, index) => finalizeEvent({
      kind: 31923,
      created_at: 1,
      content: '',
      tags: [['d', title], ['title', title], ['start', '1796207400'], ['end', index ? '1796203800' : '1796211000'],
        ['start_tzid', 'Europe/London'], ['location', 'Workshop']],
    }, organiser));
    const events = communityEvents(calendar, [date('Invalid', owner, '2026-12-02', '2026-12-02'), ...slots]);
    expect(events).toEqual([expect.objectContaining({
      title: 'Kite building', allDay: false, startSeconds: 1796207400, endSeconds: 1796211000,
      startZone: 'Europe/London', endZone: 'Europe/London', location: 'Workshop',
    })]);
  });

  it('requires a valid signed list for the followed coordinate', () => {
    const genuine = list(1, []);
    expect(communityCalendar({ ...address, identifier: 'different' }, organisers, [genuine])).toBeUndefined();
    expect(communityCalendar(address, organisers, [{ ...genuine, tags: [['d', address.identifier]] }])).toBeUndefined();
    expect(communityCalendar(address, organisers, [genuine])).toMatchObject({ members: [] });
  });

  it('keeps at most 256 members and counts the listed events another key signed as left out', () => {
    const own = Array.from({ length: 300 }, (_, i) => member(31922, owner, `own-${i}`));
    const theirs = [member(31922, outsider, 'a'), member(31923, outsider, 'a'), member(31922, outsider, 'b'), member(31922, outsider, 'a')];
    const calendar = communityCalendar(address, new Set(), [list(1, [...theirs, ...own, member(31922, organiser, 'c')])])!;
    expect(calendar.members).toHaveLength(256);
    expect(calendar.members[0]!.identifier).toBe('own-0');
    expect(calendar.members.every((m) => m.publisher === address.publisher)).toBe(true);
    expect(calendar.leftOut).toBe(4); // a (two kinds), b, and the organiser's c; the repeated a counts once
  });

  it('looks at a bounded number of listed events', () => {
    const many = Array.from({ length: 2300 }, (_, i) => member(31922, outsider, `x${i}`));
    expect(communityCalendar(address, new Set(), [list(1, many)])!.leftOut).toBe(2048);
  });
});

describe('a capped member list says so (C-M1)', () => {
  const many = (count: number, first = 0) => Array.from({ length: count }, (_, i) => member(31922, owner, `event-${first + i}`));

  it('is not truncated at exactly the member cap, or when only repeats are past it', () => {
    const exact = many(COMMUNITY_MEMBERS_MAX);
    expect(communityCalendar(address, organisers, [list(1, exact)])).toMatchObject({ truncated: false });
    expect(communityCalendar(address, organisers, [list(1, [...exact, exact[0]!, exact[5]!])])).toMatchObject({ truncated: false });
  });

  it('is truncated when a new member is dropped past the cap, and the dropped one is not in members', () => {
    const tail = member(31922, owner, 'the-tail');
    const calendar = communityCalendar(address, organisers, [list(1, [...many(COMMUNITY_MEMBERS_MAX), tail])])!;
    expect(calendar.truncated).toBe(true);
    expect(calendar.members).toHaveLength(COMMUNITY_MEMBERS_MAX);
    expect(calendar.members.map((m) => m.identifier)).not.toContain('the-tail');
  });

  it('is truncated when the list has more tags than are read, even if few of them are members', () => {
    const others = Array.from({ length: 2100 }, (_, i) => member(31922, outsider, `other-${i}`));
    expect(communityCalendar(address, organisers, [list(1, others)])).toMatchObject({ truncated: true });
  });
});
