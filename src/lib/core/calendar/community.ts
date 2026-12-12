import { HEX64 } from '../bytes';
import { pickEvent, verifySignedEvent, type VerifiedEvent, type VerifyCache } from '../events/event';
import type { SignedEvent } from '../ports';
import { isCalendarDate } from './index';
import type { CalendarEvent } from './types';

const CALENDAR_KIND = 31924;
const DATE_KIND = 31922;
const TIME_KIND = 31923;

export interface CommunityCalendarAddress {
  publisher: string;
  identifier: string;
}

export interface CommunityMemberAddress {
  /** 31922 or 31923 for a public calendar's events; 30871 for a private calendar's entry, whose identifier is its `d` (spec 09 B.3). */
  kind: typeof DATE_KIND | typeof TIME_KIND | 30871;
  publisher: string;
  identifier: string;
}

/** The most members of one list the device keeps; any more are ignored. */
export const COMMUNITY_MEMBERS_MAX = 256;
/** How many `a` tags of one list are looked at; the rest are ignored unread. */
const LIST_TAGS_MAX = 2048;

export interface CommunityCalendar {
  id: string;
  title: string;
  members: readonly CommunityMemberAddress[];
  /** How many distinct listed events were left out because another key signed them (C2 follows one organiser, the list's own publisher). */
  leftOut: number;
  /** The list was longer than what is kept (more than `COMMUNITY_MEMBERS_MAX` own members, or more tags than are read), so a member missing from `members` may still be listed: nothing may be withdrawn on the strength of being absent. */
  truncated: boolean;
}

type EventTime =
  | { allDay: true; startDate: string; endDate?: string }
  | { allDay: false; startSeconds: number; endSeconds?: number; startZone?: string; endZone?: string };

export type CommunityEvent = EventTime & {
  address: CommunityMemberAddress;
  id: string;
  /** When the organiser signed this version (seconds). */
  createdAt: number;
  title: string;
  description: string;
  location?: string;
  /** A private calendar's entry as a calendar event (`eventId` is its `d`), for its repeat and overrides; absent for a public event. */
  entry?: CalendarEvent;
};

function tag(event: Pick<SignedEvent, 'tags'>, name: string): string | undefined {
  return event.tags.find(([key]) => key === name)?.[1];
}

function addressKey(address: CommunityMemberAddress): string {
  return `${address.kind}:${address.publisher}:${address.identifier}`;
}

function reference(value: string): CommunityMemberAddress | undefined {
  const [kind, publisher] = value.split(':', 2);
  if ((kind !== String(DATE_KIND) && kind !== String(TIME_KIND)) || !publisher || !HEX64.test(publisher))
    return;
  const identifier = value.slice(kind.length + publisher.length + 2);
  if (!identifier) return;
  return { kind: kind === String(DATE_KIND) ? DATE_KIND : TIME_KIND, publisher, identifier };
}

// A signature is checked at most once per event in a session: the checks that passed are remembered here (id, key and signature together, so a forged copy of a real id
// is still checked, and still fails). The memory is bounded; when it fills it starts again, which only costs a re-check.
const MEMO_MAX = 8192;
const memo: VerifyCache = new Set();

function verify(event: SignedEvent): VerifiedEvent | null {
  if (memo.size >= MEMO_MAX) memo.clear();
  return verifySignedEvent(event, memo);
}

const newestFirst = (a: SignedEvent, b: SignedEvent): number =>
  b.created_at - a.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** The well-formed events that pass `accept` on their (still unverified) fields, newest first with NIP-01's tie-break. Nothing is verified here. */
function candidates(replies: Iterable<unknown>, accept: (event: SignedEvent) => boolean): SignedEvent[] {
  const found: SignedEvent[] = [];
  for (const raw of replies) {
    const event = pickEvent(raw);
    if (event && Number.isSafeInteger(event.created_at) && event.created_at >= 0 && accept(event)) found.push(event);
  }
  return found.sort(newestFirst);
}

/** The first of newest-first candidates whose signature holds. The fields a candidate was ordered by are covered by its id, so a verified one is what its order said. */
function firstValid(sorted: readonly SignedEvent[]): VerifiedEvent | undefined {
  for (const event of sorted) {
    const checked = verify(event);
    if (checked) return checked;
  }
  return undefined;
}

/** The newest valid list for this address among `replies`: only as many signatures are checked as it takes to find it. */
export function newestCommunityList(address: CommunityCalendarAddress, replies: Iterable<unknown>): VerifiedEvent | undefined {
  if (!HEX64.test(address.publisher) || !address.identifier) return;
  return firstValid(candidates(replies, (e) => e.kind === CALENDAR_KIND && e.pubkey === address.publisher && tag(e, 'd') === address.identifier));
}

/** What a verified list says, against the organiser keys the user approved when following it. */
export function communityCalendarOf(latest: VerifiedEvent, address: CommunityCalendarAddress, organisers: ReadonlySet<string>): CommunityCalendar | undefined {
  const title = tag(latest, 'title')?.trim();
  if (!title) return;

  const members = new Map<string, CommunityMemberAddress>();
  const others = new Set<string>();
  let looked = 0, truncated = false;
  for (const [name, value] of latest.tags) {
    if (name !== 'a' || value === undefined) continue;
    if (++looked > LIST_TAGS_MAX) { truncated = true; break; }
    const member = reference(value);
    if (!member) continue;
    if (member.publisher === address.publisher || organisers.has(member.publisher)) {
      if (members.size < COMMUNITY_MEMBERS_MAX || members.has(addressKey(member))) members.set(addressKey(member), member);
      else truncated = true;
    } else others.add(addressKey(member));
  }
  return { id: latest.id, title, members: [...members.values()], leftOut: others.size, truncated };
}

/** Resolve a followed NIP-52 list against the organiser keys the user approved when following it. */
export function communityCalendar(
  address: CommunityCalendarAddress,
  organisers: ReadonlySet<string>,
  replies: Iterable<unknown>,
): CommunityCalendar | undefined {
  const latest = newestCommunityList(address, replies);
  return latest && communityCalendarOf(latest, address, organisers);
}

function seconds(value: string): number | undefined {
  if (!/^-?\d+$/.test(value)) return;
  const result = Number(value);
  return Number.isSafeInteger(result) && Math.abs(result) <= 8_640_000_000_000 ? result : undefined;
}

function eventTime(event: VerifiedEvent): EventTime | undefined {
  const start = tag(event, 'start');
  const end = tag(event, 'end');
  if (start === undefined) return;

  if (event.kind === DATE_KIND) {
    if (!isCalendarDate(start) || (end !== undefined && (!isCalendarDate(end) || end <= start))) return;
    return { allDay: true, startDate: start, endDate: end };
  }

  const startSeconds = seconds(start);
  const endSeconds = end === undefined ? undefined : seconds(end);
  if (startSeconds === undefined || (end !== undefined && (endSeconds === undefined || endSeconds <= startSeconds)))
    return;
  const startZone = tag(event, 'start_tzid') || undefined;
  const endZone = tag(event, 'end_tzid') || startZone;
  return { allDay: false, startSeconds, endSeconds, startZone, endZone };
}

/** The newest valid event for each listed member that has one, by member address. Only as many signatures are checked as it takes to find each member's newest. */
export function communityMemberEvents(calendar: CommunityCalendar, replies: Iterable<unknown>): Map<string, VerifiedEvent> {
  const publishers = new Set(calendar.members.map((member) => member.publisher));
  const members = new Set(calendar.members.map(addressKey));
  const keyOf = (event: SignedEvent): string => `${event.kind}:${event.pubkey}:${tag(event, 'd') ?? ''}`;
  const groups = new Map<string, SignedEvent[]>();
  for (const event of candidates(replies, (e) => (e.kind === DATE_KIND || e.kind === TIME_KIND) && publishers.has(e.pubkey) && members.has(keyOf(e)))) {
    const group = groups.get(keyOf(event));
    if (group) group.push(event); else groups.set(keyOf(event), [event]);
  }
  const latest = new Map<string, VerifiedEvent>();
  for (const [key, group] of groups) {
    const event = firstValid(group);
    if (event) latest.set(key, event);
  }
  return latest;
}

/** Project signed members of the current list. A backlink from an event is a request, even if signed by an organiser. */
export function communityEvents(calendar: CommunityCalendar, replies: Iterable<unknown>): CommunityEvent[] {
  const latest = communityMemberEvents(calendar, replies);
  const events: CommunityEvent[] = [];
  for (const address of calendar.members) {
    const event = latest.get(addressKey(address));
    if (!event) continue;
    const title = (tag(event, 'title') ?? tag(event, 'name'))?.trim();
    const time = eventTime(event);
    if (!title || !time) continue;
    events.push({
      ...time,
      address,
      id: event.id,
      createdAt: event.created_at,
      title,
      description: event.content,
      location: tag(event, 'location')?.trim() || undefined,
    });
  }
  return events;
}
