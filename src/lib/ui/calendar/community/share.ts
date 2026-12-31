import { sha256 } from '@noble/hashes/sha2.js';
import { compareFacts, HEX32, itemKey, toHex, utf8, type SaveRequest, type Snapshot } from '../../../core';
import { dayAfter, seriesEnd, wallToInstant, type CalendarEvent, type CalendarTime, type EventOverride } from '../../../core/calendar';
import type { CommunityEvent } from '../../../core/calendar/community';
import { PCAL_ENTRY_KIND } from '../../../core/calendar/pcal-wire';
import { communityCaptureFields } from '../../../core/calendar/community-capture';
import { calendarSources, namedCalendars, type CalendarAccess, type CalendarEventDetail, type NamedCalendar } from '../../../views/calendar';
import {
  AUTO_COPIES_MAX, communityAddress, versionChanged,
  type CommunityView, type CopyLink, type Follow, type ShareRule,
} from '../../../app/communities';
import { eventTier, validCalendarValues, type CalendarValues } from '../requests';

// Sharing a followed community calendar with chosen children (spec 09 §13, C.1 to C.5; docs/cal-share-with-children.md). This file is the pure part: the three keys that identify a
// copy (the follow address, the source address and the change hash) as small functions, so a private follow can supply its own, and the planner that says what to do about each event of
// a follow. It reads nothing and writes nothing; `share-run.ts` carries the plan out.

// ---- the three small functions private follows plug into -------------------------------------------------------------------------------

/** The address of the follow (C.2): `31924:<publisher>:<identifier>` for a public calendar, `pcal:<pub>` for a private one. */
export const followAddress = (follow: { type?: 'public'; publisher: string; identifier: string } | { type: 'private'; pub: string }): string => (follow.type === 'private' ? `pcal:${follow.pub}` : `31924:${follow.publisher}:${follow.identifier}`);

/** The address of one source event within its follow (C.2): the NIP-52 address for a public event, the entry's `d` for a private one (kind 30871). */
export const sourceAddress = (event: Pick<CommunityEvent, 'address'>): string => (event.address.kind === PCAL_ENTRY_KIND ? event.address.identifier : communityAddress(event));

/** The opaque `source` field of a copy (C.2): the first 32 hex of SHA-256("fathom-source:" || follow address || "|" || source address). It carries nothing about the family. */
export const sourceKey = (follow: string, source: string): string => toHex(sha256(utf8(`fathom-source:${follow}|${source}`))).slice(0, 32);

/** The deterministic item id of an automatic copy (C.2): the first 32 hex of SHA-256("fathom-copy:" || vault owner || source key). */
export const copyItemId = (owner: string, key: string): string => toHex(sha256(utf8(`fathom-copy:${owner}${key}`))).slice(0, 32);

/** One occurrence's exception, as a copy of a private series carries it (C.4, m-6). */
export interface CopyOverride {
  recurrenceId: string;
  summary?: string;
  description?: string;
  location?: string;
  start?: CalendarTime;
  end?: CalendarTime;
  status?: 'confirmed' | 'cancelled';
}

/** The content a copy has, and the change hash is taken over (C.4 `copiedHash`): a public event has no overrides; a private series has its overrides (m-6). */
export interface CopyContent {
  summary: string;
  start: CalendarTime;
  end?: CalendarTime;
  rrule?: string;
  location?: string;
  description?: string;
  status?: 'confirmed' | 'cancelled';
  overrides?: CopyOverride[];
}

/** The overrides that belong in a copy and its hash, by date: the fields a private entry's override can carry, nothing else; none is absent, so a public event's hash is unchanged. */
export function overridesOf(list: readonly EventOverride[] | undefined): CopyOverride[] | undefined {
  if (!list?.length) return undefined;
  return list.map((o): CopyOverride => ({
    recurrenceId: o.recurrenceId,
    ...(o.summary !== undefined ? { summary: o.summary } : {}), ...(o.description !== undefined ? { description: o.description } : {}),
    ...(o.location !== undefined ? { location: o.location } : {}), ...(o.start ? { start: o.start } : {}), ...(o.end ? { end: o.end } : {}),
    ...(o.status ? { status: o.status } : {}),
  })).sort((a, b) => (a.recurrenceId < b.recurrenceId ? -1 : a.recurrenceId > b.recurrenceId ? 1 : 0));
}

const canonical = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined && v !== '').sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, canonical(v)]));
  }
  return value;
};

/** SHA-256 of the canonical JSON of the content (keys sorted; empty and absent alike; status defaults to confirmed). The same function hashes what the community says and what the family event holds. */
export function copyHash(content: CopyContent): string {
  const { summary, start, end, rrule, location, description, status, overrides } = content;
  return toHex(sha256(utf8(JSON.stringify(canonical({ summary: summary.trim(), start, end, rrule, location, description, status: status ?? 'confirmed', overrides: overrides?.length ? overrides : undefined })))));
}

/** The content of a family event as it reads back from the snapshot. */
export const contentOf = (event: Pick<CalendarEvent, 'summary' | 'start' | 'end' | 'rrule' | 'location' | 'description' | 'status' | 'overrides'>): CopyContent => ({
  summary: event.summary, start: event.start, end: event.end, rrule: event.rrule, location: event.location, description: event.description, status: event.status,
  overrides: overridesOf(event.overrides),
});

/** What a family event holds, its lapsed changes included: whether a copy was edited is judged on what was written, not on what is drawn. */
export const heldContent = (detail: Pick<CalendarEventDetail, 'event' | 'lapsed'>): CopyContent =>
  contentOf(detail.lapsed.length > 0 ? { ...detail.event, overrides: [...(detail.event.overrides ?? []), ...detail.lapsed] } : detail.event);

// ---- from a community event to a family event ------------------------------------------------------------------------------------------

const PLACEHOLDER_AUDIENCE = '0'.repeat(32);
/** A fixed fallback zone, never the device's: the same community event gives the same content on every device. */
const FALLBACK_ZONE = 'UTC';

/**
 * The one conversion from a community event to a `cal.event` for create, update and both hashes. Undefined when the event cannot be placed or is not a valid family event.
 * A private calendar's entry (`event.entry`) is copied as the organiser wrote it: its own zones, status and repeat (its overrides are `copyOverrides`).
 */
export function communityCopyValues(event: CommunityEvent, audience: string = PLACEHOLDER_AUDIENCE): CalendarValues | undefined {
  if (event.entry) {
    const e = event.entry;
    const values: CalendarValues = {
      summary: e.summary.trim(), description: e.description ?? '', location: e.location ?? '', start: e.start, ...(e.end ? { end: e.end } : {}),
      rrule: e.rrule ?? '', participants: [], reminders: [], status: e.status ?? 'confirmed', audience,
    };
    return validCalendarValues({ ...values, audience: HEX32.test(audience) ? audience : PLACEHOLDER_AUDIENCE }) ? values : undefined;
  }
  const f = communityCaptureFields(event, FALLBACK_ZONE);
  if (!f) return undefined;
  const values: CalendarValues = {
    summary: f.summary.trim(), description: f.description, location: f.location,
    start: f.allDay ? { date: f.startDate } : { date: f.startDate, time: f.startTime ?? '', tz: f.zone ?? '' },
    ...(f.hasEnd ? { end: f.allDay ? { date: f.endDate ?? '' } : { date: f.endDate ?? '', time: f.endTime ?? '', tz: f.endZone ?? '' } } : {}),
    rrule: '', participants: [], reminders: [], status: 'confirmed', audience,
  };
  return validCalendarValues({ ...values, audience: HEX32.test(audience) ? audience : PLACEHOLDER_AUDIENCE }) ? values : undefined;
}

export const valuesContent = (values: CalendarValues): CopyContent => ({
  summary: values.summary, start: values.start, ...(values.end ? { end: values.end } : {}), ...(values.rrule ? { rrule: values.rrule } : {}),
  ...(values.location ? { location: values.location } : {}), ...(values.description ? { description: values.description } : {}), status: values.status,
});

/** The overrides a copy of this event carries: a private series' own (C.4, m-6); none for anything else. */
export const copyOverrides = (event: CommunityEvent): CopyOverride[] | undefined => (event.entry?.rrule !== undefined ? overridesOf(event.entry.overrides) : undefined);

/** The hash of what a community event's copy would contain, or undefined when it cannot be copied. */
export function sourceContentHash(event: CommunityEvent): string | undefined {
  const values = communityCopyValues(event);
  return values ? copyHash({ ...valuesContent(values), overrides: copyOverrides(event) }) : undefined;
}

/**
 * The item id of one override of a copy: deterministic, so two devices make the same one, and never another copy's. A deleted item can never be made again, so a change that comes back
 * for the same date takes a further id, worked out from the one that was deleted. So does one whose change stayed behind in a tier the copy has left.
 */
export const copyOverrideId = (event: string, recurrenceId: string, deleted?: string): string =>
  toHex(sha256(utf8(`fathom-copy-override:${event}|${recurrenceId}${deleted === undefined ? '' : `|${deleted}`}`))).slice(0, 32);

const overrideSet = (o: CopyOverride): Record<string, unknown> => {
  const { recurrenceId: _id, ...fields } = o;
  return fields;
};

/** The `cal.override` creates for a new copy of a private series, sealed in the copy's audience. */
export function overrideCreates(owner: string, event: string, tier: string, overrides: readonly CopyOverride[] | undefined): SaveRequest[] {
  return (overrides ?? []).map((o) => overrideCreate(owner, event, tier, o, copyOverrideId(event, o.recurrenceId)));
}

const overrideCreate = (owner: string, event: string, tier: string, o: CopyOverride, item: string): SaveRequest =>
  ({ vaultOwner: owner, tierName: 'audience', tierId: tier, content: { type: 'cal.override', item, op: 'create', set: { event_id: event, recurrence_id: o.recurrenceId, ...overrideSet(o) } } });

/**
 * The override changes that bring a copy of a private series in step with its source: an edit of the live override for a date that changed, a create for a new one, a tombstone for one the
 * source no longer has. `guards` are the accepted facts of each override touched, so a guardian's change made meanwhile refuses the save. A change that stayed behind in another tier than the copy's `tier`, when
 * the copy moved, is as good as absent: the copy's readers don't get it, and a change to it would be refused (06 §3). It stays in the series' list of what was left out.
 */
export function overrideChanges(snap: Snapshot, owner: string, event: string, tier: string, wanted: readonly CopyOverride[] | undefined): { requests: SaveRequest[]; guards: { vaultOwner: string; item: string; type: 'cal.override'; factIds: string[] | null }[] } {
  const live = new Map<string, { item: string; fields: Readonly<Record<string, unknown>>; factIds: string[]; last: { l: string; id: string } }>();
  for (const m of snap.model.items.values()) {
    const state = m.result.state;
    if (m.vaultOwner !== owner || m.type !== 'cal.override' || !state || state.tombstoned || state.fields.event_id !== event || typeof state.fields.recurrence_id !== 'string' || eventTier(snap, owner, m.item, 'cal.override') !== tier) continue;
    // Of two for one date, the one the calendar draws: the last changed.
    const rid = state.fields.recurrence_id, old = live.get(rid), last = { l: state.lastL, id: state.factIds.at(-1)! }, order = old ? compareFacts(old.last, last) : -1;
    if (!old || order < 0 || (order === 0 && m.item > old.item)) live.set(rid, { item: m.item, fields: state.fields, factIds: [...state.factIds], last });
  }
  const requests: SaveRequest[] = [], guards: { vaultOwner: string; item: string; type: 'cal.override'; factIds: string[] | null }[] = [];
  const want = new Map((wanted ?? []).map((o) => [o.recurrenceId, o]));
  const keys = ['summary', 'description', 'location', 'start', 'end', 'status'] as const;
  for (const [rid, o] of want) {
    const old = live.get(rid), set = overrideSet(o);
    if (old) {
      const patch: Record<string, unknown> = {};
      for (const k of keys) {
        const next = set[k], prev = old.fields[k];
        if (JSON.stringify(next ?? null) !== JSON.stringify(prev ?? null)) patch[k] = next ?? null;
      }
      if (Object.keys(patch).length === 0) continue;
      requests.push({ vaultOwner: owner, tierName: 'audience', tierId: tier, content: { type: 'cal.override', item: old.item, op: 'edit', set: patch } });
      guards.push({ vaultOwner: owner, item: old.item, type: 'cal.override', factIds: old.factIds });
    } else {
      const stateOf = (item: string) => snap.model.items.get(itemKey(owner, item, 'cal.override'))?.result.state;
      let id = copyOverrideId(event, rid);
      for (let state = stateOf(id); state && (state.tombstoned || eventTier(snap, owner, id, 'cal.override') !== tier); state = stateOf(id)) id = copyOverrideId(event, rid, id);
      if (stateOf(id)) continue; // the id is in use by something this does not read as this date's change
      requests.push(overrideCreate(owner, event, tier, o, id));
      guards.push({ vaultOwner: owner, item: id, type: 'cal.override', factIds: null });
    }
  }
  for (const [rid, old] of live) {
    if (want.has(rid)) continue;
    requests.push({ vaultOwner: owner, tierName: 'audience', tierId: tier, content: { type: 'cal.override', item: old.item, op: 'tombstone' } });
    guards.push({ vaultOwner: owner, item: old.item, type: 'cal.override', factIds: old.factIds });
  }
  return { requests, guards };
}

// ---- time ------------------------------------------------------------------------------------------------------------------------------

const DAY = 86_400_000;
/** An instant, or null when the time does not exist. A date alone is read in UTC. */
function instantOf(time: CalendarTime): number | null {
  if ('time' in time) return wallToInstant(time);
  return Date.parse(`${time.date}T00:00:00Z`);
}

/** When a single event ends (ms), null if it cannot be said: its end if it has one, else its start; a date alone lasts its day (an all-day end is inclusive). */
function singleEndMs(start: CalendarTime, end: CalendarTime | undefined): number | null {
  const last = end ?? start;
  const at = instantOf(last);
  if (at === null || Number.isNaN(at)) return null;
  return 'time' in last ? at : at + DAY;
}

/**
 * When an event ends (ms): a series ends with its last occurrence that is not cancelled. An open-ended series ends never (Infinity, C.4 "an open-ended series counts as future"),
 * and so does one too long to work out cheaply (`seriesEnd`, the final review's Major 1: the organiser controls the rule, so the cost is bounded). Null when it cannot be
 * said: such an event is never withdrawn and its link never evicted.
 */
export function lastEndMs(event: Pick<CalendarEvent, 'eventId' | 'summary' | 'start' | 'end' | 'rrule' | 'overrides' | 'status'>): number | null {
  if (event.rrule === undefined) return singleEndMs(event.start, event.end);
  return seriesEnd(event as CalendarEvent).ms;
}

/** When a community event ends (ms): a date event's end is NIP-52's exclusive date; an event with no end ends when it starts. A private series ends with its last occurrence, and never when open-ended or unknown. */
export function sourceEndMs(event: CommunityEvent): number {
  if (event.entry?.rrule !== undefined) return lastEndMs(event.entry) ?? Infinity;
  if (event.allDay) return Date.parse(`${event.endDate ?? dayAfter(event.startDate)}T00:00:00Z`);
  return (event.endSeconds ?? event.startSeconds) * 1000;
}

/** When a family event ends (ms), null if it cannot be said: its end if it has one, else its start (a date alone lasts its day); a series' last occurrence, Infinity when open-ended. */
export const copyEndMs = (event: Pick<CalendarEvent, 'eventId' | 'summary' | 'start' | 'end' | 'rrule' | 'overrides' | 'status'>): number | null => lastEndMs(event);

/** When a family event starts (ms), null if it cannot be said. */
export function copyStartMs(event: Pick<CalendarEvent, 'start'>): number | null {
  const at = instantOf(event.start);
  return at === null || Number.isNaN(at) ? null : at;
}

// ---- what the family calendar holds ----------------------------------------------------------------------------------------------------

/** A readable family event that carries a `source` key. */
export interface FamilyCopy {
  owner: string;
  id: string;
  tierId: string;
  source: string;
  detail: CalendarEventDetail;
  /** The hash of its content as it reads now. */
  hash: string;
  /** The accepted facts of the item, for a save that must refuse when someone else changed it meanwhile. */
  factIds: readonly string[];
}

/** The events this viewer can read that name a source, from every guardian's vault. Nothing here is read from the network. */
export function familyCopies(snap: Snapshot, viewer: string, access: CalendarAccess): FamilyCopy[] {
  const out: FamilyCopy[] = [];
  for (const detail of calendarSources(snap, viewer, access)) {
    const state = snap.model.items.get(itemKey(detail.owner, detail.id, 'cal.event'))?.result.state;
    const source = state?.fields.source;
    if (!state || state.tombstoned || typeof source !== 'string' || !HEX32.test(source)) continue;
    out.push({ owner: detail.owner, id: detail.id, tierId: detail.tierId, source, detail, hash: copyHash(heldContent(detail)), factIds: [...state.factIds] });
  }
  return out;
}

/**
 * The named calendars a guardian may put copies in (spec C.1 "Optional"): the guardian's own, readable here, and not shared outside the family by link. Part B never publishes a
 * copy in a calendar shared by link (it would only be left out of what that calendar's readers see), so such a calendar is never offered and never used.
 */
export function copyCalendars(snap: Snapshot, viewer: string, access: CalendarAccess): NamedCalendar[] {
  return namedCalendars(snap, viewer, access).filter((c) => c.owner === viewer && !c.shared);
}

/** The calendar a new copy goes in: the rule's named calendar while it may still be used (`copyCalendars`), otherwise the family calendar (''). */
export function copyCalendar(snap: Snapshot, viewer: string, access: CalendarAccess, rule: Pick<ShareRule, 'calendar'>): string {
  return rule.calendar !== undefined && copyCalendars(snap, viewer, access).some((c) => c.id === rule.calendar) ? rule.calendar : '';
}

/** The ids of this viewer's own `cal.event` items that were deleted (a tombstoned item can never be created again, so a copy with such an id is never made again). */
export function deletedOwn(snap: Snapshot, viewer: string): Set<string> {
  const ids = new Set<string>();
  for (const item of snap.model.items.values()) if (item.vaultOwner === viewer && item.type === 'cal.event' && item.result.state?.tombstoned) ids.add(item.item);
  return ids;
}

// ---- the plan --------------------------------------------------------------------------------------------------------------------------

export type WaitingKind = 'new' | 'update' | 'review';
export interface WaitingItem {
  kind: WaitingKind;
  /** The community event's address. */
  address: string;
  title: string;
  /** The hash of the event's content now: a Skip keeps this, and the event is offered again only when it changes. */
  hash: string;
  /** The family copy a change is for. */
  copy?: { owner: string; event: string };
}
export interface AlreadyShared { address: string; title: string; owner: string; /** Null when the other guardian's audience cannot be read here. */ children: readonly string[] | null }

export type PlanAction =
  | { kind: 'create'; event: CommunityEvent; address: string; source: string; id: string; hash: string }
  | { kind: 'update'; event: CommunityEvent; address: string; hash: string; link: CopyLink; copy: FamilyCopy }
  | { kind: 'withdraw'; link: CopyLink; copy: FamilyCopy }
  /** The copy already says what the organiser says (another of the guardian's devices saw to it): only this device's link is brought up to date. */
  | { kind: 'same'; event: CommunityEvent; address: string; hash: string; link: CopyLink; copy: FamilyCopy }
  | { kind: 'adopt'; event: CommunityEvent; address: string; hash: string; copy: FamilyCopy; source: string };

export interface SharePlan {
  /** What can be done now without asking: copies, updates, withdrawals, links to adopt or bring up to date. In automatic mode this is all of it; in check-first mode no copy and no update. */
  actions: PlanAction[];
  /** What waits for the guardian (check-first mode). */
  waiting: WaitingItem[];
  /** Events another guardian already shared. */
  already: AlreadyShared[];
  /** The follow holds as many copies as Fathom will make for it: copying stopped. */
  capped: boolean;
  /**
   * A private follow whose events can no longer be trusted to be current (X-9): the organiser stopped sharing, the code has changed, or no key is held. Nothing is copied and nothing is
   * withdrawn, so the children's copies stay as they are, and the share screen says why.
   */
  paused?: SharePause;
}

export type SharePause = 'stopped' | 'newCode' | 'noKey';

/** Why a private follow's sharing is paused, if it is: what the follow saved and what its last projection said. A public follow is never paused. */
export function sharePause(follow: Follow, view: CommunityView | undefined): SharePause | undefined {
  if (follow.type !== 'private') return undefined;
  if (follow.stopped || view?.private?.stopped) return 'stopped';
  if (follow.seenN !== undefined || view?.private?.newCode) return 'newCode';
  if (view?.private?.noKey) return 'noKey';
  return undefined;
}

export interface PlanInput {
  follow: Follow & { share: ShareRule };
  view: CommunityView | undefined;
  copies: readonly CopyLink[];
  family: readonly FamilyCopy[];
  /** Own item ids that were deleted. */
  deleted: ReadonlySet<string>;
  viewer: string;
  /** Seconds. */
  now: number;
}

export const EMPTY_PLAN: SharePlan = { actions: [], waiting: [], already: [], capped: false };

/** The version of an event the guardian last skipped, or pressed "Keep mine" on, since its copy was last made or changed. */
const skippedHash = (rule: ShareRule, address: string): string | undefined => rule.skips.find((s) => s.address === address)?.hash;

/**
 * What to do about each event of a follow (C.3, C.4). Pure: the caller decides when it may run (after a complete read only, and not while edits are held).
 *
 * Only events that have not ended are copied. A copy Fathom made (`auto`) that still equals `copiedHash` is unedited: it is updated, or withdrawn when the community drops the event and the copy has
 * not ended. An edited copy, or one the person made by hand, is never changed here; the existing "The community changed this event" notice marks it. An own item with the same `source` is adopted
 * (it is never created twice), another guardian's is "Already shared", and an own item that was deleted is never made again.
 */
export function planShare(input: PlanInput): SharePlan {
  const { follow, view, copies, family, deleted, viewer, now } = input;
  const plan: SharePlan = { actions: [], waiting: [], already: [], capped: false };
  const paused = sharePause(follow, view);
  if (paused) return { ...plan, paused };
  if (!view?.calendar) return plan;
  const rule = follow.share, fa = followAddress(follow), nowMs = now * 1000;
  const links = copies.filter((c) => c.follow === follow.id);
  let autos = links.filter((c) => c.auto === true).length;
  const byAddress = new Map(links.map((l) => [l.address, l]));
  const inFamily = (owner: string, id: string): FamilyCopy | undefined => family.find((c) => c.owner === owner && c.id === id);
  const listed = new Set<string>();

  for (const event of view.events) {
    // A copy link names the event by its layer address (`communityAddress`); the `source` key uses the source address of C.2 (the entry's `d` for a private calendar).
    const address = communityAddress(event);
    listed.add(address);
    const hash = sourceContentHash(event);
    if (hash === undefined || sourceEndMs(event) <= nowMs) continue;
    const title = event.title;
    const link = byAddress.get(address);
    if (link) {
      const copy = inFamily(link.owner, link.event);
      if (!copy) continue; // deleted or unreadable: what the guardian did stays done
      if (link.auto === true && copy.hash === hash && (link.copiedHash !== hash || link.sourceHash !== hash)) { plan.actions.push({ kind: 'same', event, address, hash, link, copy }); continue; }
      // Compared with the version the guardian last decided on: the one they kept theirs against, else the one the copy was made from.
      const decided = skippedHash(rule, address) ?? link.sourceHash;
      if (!(decided !== undefined ? decided !== hash : versionChanged(link, event))) continue;
      // The organiser went back to what the copy says: there is nothing to do or to ask.
      if (copy.hash === hash) continue;
      const unedited = link.auto === true && link.copiedHash !== undefined && copy.hash === link.copiedHash;
      if (rule.mode === 'auto') { if (unedited) plan.actions.push({ kind: 'update', event, address, hash, link, copy }); } else plan.waiting.push({ kind: unedited ? 'update' : 'review', address, title, hash, copy: { owner: link.owner, event: link.event } });
      continue;
    }
    const key = sourceKey(fa, sourceAddress(event)), id = copyItemId(viewer, key);
    const own = family.find((c) => c.owner === viewer && c.source === key) ?? inFamily(viewer, id);
    if (own) { plan.actions.push({ kind: 'adopt', event, address, hash, copy: own, source: key }); continue; }
    const other = family.find((c) => c.owner !== viewer && c.source === key);
    if (other) { plan.already.push({ address, title, owner: other.owner, children: other.detail.audience ? other.detail.audience.filter((p) => p !== other.owner) : null }); continue; }
    if (deleted.has(id) || skippedHash(rule, address) === hash) continue;
    if (autos >= AUTO_COPIES_MAX) { plan.capped = true; continue; }
    if (rule.mode === 'auto') { plan.actions.push({ kind: 'create', event, address, source: key, id, hash }); autos++; } else { plan.waiting.push({ kind: 'new', address, title, hash }); }
  }

  // Withdrawal: the newest list no longer names the event (never "unknown": a listed event whose own event is missing is left alone), the copy is Fathom's and unedited, and has not ended.
  // A list that was cut short (`truncated`) may still name an event it does not show, so then nothing is withdrawn.
  const named = new Set(view.calendar.members.map((m) => `${m.kind}:${m.publisher}:${m.identifier}`));
  for (const link of view.calendar.truncated ? [] : links) {
    if (link.auto !== true || link.copiedHash === undefined || named.has(link.address) || listed.has(link.address)) continue;
    const copy = inFamily(link.owner, link.event);
    if (!copy || copy.hash !== link.copiedHash) continue;
    const end = copyEndMs(copy.detail.event);
    if (end !== null && end > nowMs) plan.actions.push({ kind: 'withdraw', link, copy });
  }
  return plan;
}

/**
 * The copies "Stop sharing" removes (C.4): the ones Fathom made, still unedited, whose start is in the future. For a series that also means no occurrence has passed: a series that has started
 * has a start in the past. A copy that has started, one the guardian edited, and one made by hand all stay.
 */
export function planStop(input: { follow: Pick<Follow, 'id'>; copies: readonly CopyLink[]; family: readonly FamilyCopy[]; now: number }): { link: CopyLink; copy: FamilyCopy }[] {
  const out: { link: CopyLink; copy: FamilyCopy }[] = [];
  for (const link of input.copies) {
    if (link.follow !== input.follow.id || link.auto !== true || link.copiedHash === undefined) continue;
    const copy = input.family.find((c) => c.owner === link.owner && c.id === link.event);
    if (!copy || copy.hash !== link.copiedHash) continue;
    const start = copyStartMs(copy.detail.event);
    if (start !== null && start > input.now * 1000) out.push({ link, copy });
  }
  return out;
}
