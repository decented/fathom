import { fromHex, itemKey, toHex, type Rng, type SaveRequest, type Snapshot } from '../core';
import type { Fathom } from '../core';
import { CAL_SHARE_KEYS_MAX, type CalShare, type CalShareState } from '../core/facts/cal-share';
import { deviceItemId } from '../core/facts/fields';
import { encodePcalLink } from '../core/calendar/pcal-link';
import { pcalPub } from '../core/calendar/pcal-wire';
import { pcalAgedOut, pcalCapsBroken, pcalRefusedEntries, type PcalFailure } from '../core/calendar/pcal-publish';
import { clearRefusals, hasSuccessor, markChecked, heldShares, publisherView, readRecord, resetReadBack, shareCreatedL, shareSources, type HeldShare, type ReadBackState } from './calendar-publisher';

// Private shared calendars (spec 09 B.1, B.2, B.4, B.6): what the Share screen calls. Each function reads the snapshot, checks the spec's rules, and writes in one batch;
// publishing itself is the scheduler task's (calendar-publisher.ts). Only the device a share names as `publisher` makes new links, stops and re-shares (B-2).

export interface ShareContext {
  f: Fathom;
  /** This device's pubkey. */
  device: string;
  rng: Rng;
  /** Today's date on this device (`YYYY-MM-DD`), for the caps at Share (m3; aged-out events do not count). Without it, Share checks only that no event is over
   * 16 KiB, and the publisher's own guard (`ShareStatus.skipped`) covers the rest. */
  today?(): string;
}
export type ShareRefusal =
  /** Another tab holds the writer lock, or there is no family. */
  | 'not-writer'
  /** Sync is off (mode 1, B.2: "Sharing needs sync with relays..."). */
  | 'sync-off'
  /** No live calendar of this person's by that id. */
  | 'no-calendar'
  /** The calendar is already shared (on, paused, or compromised awaiting a re-share). */
  | 'already-shared'
  /** Relays: 1 to 3, distinct, each one of the family's relays. */
  | 'relays'
  /** No such live share of this person's. */
  | 'no-share'
  /** Another device publishes (B-2: "Shared updates are sent from <device>"). */
  | 'not-publisher'
  /** B-2: the read-back found a newer code than this device holds ("This device is behind. Wait for sync, then try again."). */
  | 'behind'
  /** The read-back this needs has not finished yet. */
  | 'not-ready'
  /** The share is not in a state this applies to. */
  | 'state'
  /** The write was refused (stale, or not authorised). */
  | 'save-failed'
  /** m3, B.3: an event in the calendar is over 16 KiB ("This event is too long to share. Shorten the description."). */
  | 'too-long'
  /** m3, B.3: the calendar has more than 256 live events or 2 MiB in all ("This shared calendar is full. Remove some events first."). */
  | 'full';
export type ShareResult = { ok: true; item: string } | { ok: false; reason: ShareRefusal };
const refuse = (reason: ShareRefusal): ShareResult => ({ ok: false, reason });

/** What the Share screen shows (B.2, B.4, B.5). */
export interface ShareStatus {
  item: string;
  state: CalShareState;
  n: number;
  /** The device pubkey that publishes. */
  publisher: string;
  isPublisher: boolean;
  /** Seconds of the last publication a relay took (this device's record; null on another device or before any). */
  lastSent: number | null;
  /** The last failure as a code: `refused`, `unreachable` or `auth-required`. */
  lastError: PcalFailure | null;
  relays: string[];
  /** The `fathom-calendar:` code of the current link. */
  code: string;
  /** B-2: this device is behind (a newer code is on the relays). */
  behind: boolean;
  /** B.2: every chosen relay refuses ("Your family's relays won't carry the shared calendar."). */
  allRefuse: boolean;
  /** Events waiting to be sent from this device. */
  queued: number;
  /** B-2, M3: this device's read-back of the share (`refused`: every relay refuses it). `pending` on another device. */
  readBack: ReadBackState['kind'];
  /** M5: share relays that did not answer the last read-back in time; they are read again at the next open. */
  lagging: string[];
  /** m3: events left out because they are over the caps (B.3). */
  skipped: number;
  /** Share relays that refuse live entries (`invalid:`, too large), each with how many: a lasting state of the record, cleared only when those entries are changed or withdrawn. Empty on another device. */
  refused: { relay: string; count: number }[];
}

// ---- reading ----

/** The share a calendar has now: on, paused or compromised first (a compromised one with a successor is the successor's past), else the newest stopped one. */
export function currentShare(snap: Snapshot, person: string, calendar: string): HeldShare | null {
  const all = heldShares(snap, person), mine = all.filter((h) => h.share.calendar === calendar);
  const newest = (list: HeldShare[]) => list.sort((a, b) => Number((shareCreatedL(snap, person, b.item) ?? 0n) - (shareCreatedL(snap, person, a.item) ?? 0n)))[0] ?? null;
  const active = mine.filter((h) => h.share.state === 'on' || h.share.state === 'paused' || h.share.state === 'compromised' && !hasSuccessor(snap, person, h, all));
  return newest(active) ?? newest(mine.filter((h) => h.share.state === 'stopped' && !hasSuccessor(snap, person, h, all)));
}
const shareByItem = (snap: Snapshot, person: string, item: string): HeldShare | null => heldShares(snap, person).find((h) => h.item === item) ?? null;
const codeOf = (share: CalShare): string => encodePcalLink({ pub: pcalPub(fromHex(share.sk)), key: share.keys[String(share.n)]!, n: share.n, relays: share.relays });

export async function shareStatus(ctx: ShareContext, calendarItem: string): Promise<ShareStatus | null> {
  const snap = ctx.f.snapshot();
  const held = snap ? currentShare(snap, ctx.f.person, calendarItem) : null;
  if (!held) return null;
  const { item, share } = held, isPublisher = share.publisher === ctx.device;
  const record = isPublisher ? await readRecord(ctx.f, item) : undefined;
  const view = publisherView(ctx.f, item, share);
  return {
    item, state: share.state, n: share.n, publisher: share.publisher, isPublisher, lastSent: record?.lastSent ?? null, lastError: record?.lastError ?? null,
    relays: [...share.relays], code: codeOf(share), behind: isPublisher && view.behind, allRefuse: isPublisher && view.allRefuse, queued: isPublisher ? view.queued : 0,
    readBack: isPublisher ? view.readBack : 'pending', lagging: isPublisher ? view.lagging : [], skipped: isPublisher ? view.skipped : 0,
    // The record is the old link's until the round that plans a new code has run: its refusals are not this code's, so none is counted before then.
    refused: record && record.n === share.n ? pcalRefusedEntries(record, share.relays) : [],
  };
}

/** The session's rule: copies of followed calendars' events (they carry `source`) in this calendar that are not aged out. They are never published; the Share screen
 * says "<N> events copied from other calendars won't be shared". */
export function copiesLeftOut(f: Fathom, snap: Snapshot, calendarItem: string, today: string): number {
  return shareSources(f, snap, calendarItem).filter((s) => s.copied === true && !pcalAgedOut(s.event, today)).length;
}

// ---- writing ----

function ready(ctx: ShareContext): Snapshot | null { const snap = ctx.f.snapshot(); return snap && ctx.f.writable ? snap : null; }
const liveCalendar = (snap: Snapshot, owner: string, id: string) => {
  const state = snap.model.items.get(itemKey(owner, id, 'cal.calendar'))?.result.state;
  return state && !state.tombstoned && typeof state.fields.audience === 'string' ? state : null;
};
/** The family's relays in mode 2 (B.2), none in mode 1. */
export const familyRelays = (snap: Snapshot): readonly string[] => { const storage = snap.ledger.record.storage; return storage.mode === 2 ? storage.relays : []; };
function validRelays(snap: Snapshot, relays: readonly string[]): boolean {
  return relays.length >= 1 && relays.length <= 3 && new Set(relays).size === relays.length && relays.every((r) => familyRelays(snap).includes(r));
}
/** A fresh 32-byte secret that is a valid calendar key. */
function secretKey(rng: Rng): string {
  for (;;) { const bytes = rng.bytes(32); try { pcalPub(bytes); return toHex(bytes); } catch { /* out of range: draw again */ } }
}
const shareEdit = (item: string, set: Record<string, unknown>): SaveRequest => ({ vaultOwner: '', tierName: 'private', content: { type: 'cal.share', item, op: 'edit', set } });
const guardShare = (snap: Snapshot, person: string, item: string) => ({ vaultOwner: person, item, type: 'cal.share' as const, factIds: snap.model.items.get(itemKey(person, item, 'cal.share'))?.result.state?.factIds ?? null });
async function save(ctx: ShareContext, snap: Snapshot, requests: SaveRequest[], guards: { vaultOwner: string; item: string; type: 'cal.share' | 'cal.calendar'; factIds: readonly string[] | null }[], item: string): Promise<ShareResult> {
  const r = await ctx.f.saveMany(requests.map((q) => ({ ...q, vaultOwner: ctx.f.person })), { expectedRecord: snap.ledger.record.eventId, expectedItems: guards });
  return r.ok ? { ok: true, item } : refuse('save-failed');
}
/** A device that is cut (removed, 04 §6) publishes nothing again. */
const deviceGone = (snap: Snapshot, device: string): boolean => { const b = snap.ledger.devices.get(device); return !b || b.cut !== null || b.cuts.length > 0; };
function newShareRequests(ctx: ShareContext, calendar: string, relays: readonly string[]): { item: string; request: SaveRequest } {
  const item = toHex(ctx.rng.bytes(16));
  const set: CalShare = { calendar, sk: secretKey(ctx.rng), keys: { '1': toHex(ctx.rng.bytes(32)) }, n: 1, relays: [...relays], state: 'on', publisher: ctx.device };
  return { item, request: { vaultOwner: ctx.f.person, tierName: 'private', content: { type: 'cal.share', item, op: 'create', set: { ...set } } } };
}

/** The calendar key's pubkey of a new share's create request. */
const shareKeyOf = (request: SaveRequest): string => pcalPub(fromHex(String(request.content.set?.sk)));

/** B.1: share a named calendar: a new calendar key, a read key for n = 1, the chosen relays (1 to 3 of the family's), this device as the publisher; `shared` set on the
 * calendar in the same batch. A calendar whose last share was stopped is shared again as a new item (its old item is tombstoned by its publisher once its stopped
 * meta has gone out). */
export async function createShare(ctx: ShareContext, calendarItem: string, relays: readonly string[]): Promise<ShareResult> {
  const snap = ready(ctx);
  if (!snap) return refuse('not-writer');
  if (snap.ledger.record.storage.mode !== 2) return refuse('sync-off');
  const calendar = liveCalendar(snap, ctx.f.person, calendarItem);
  if (!calendar) return refuse('no-calendar');
  if (!validRelays(snap, relays)) return refuse('relays');
  const current = currentShare(snap, ctx.f.person, calendarItem);
  if (current && current.share.state !== 'stopped') return refuse('already-shared');
  // m3: the caps (B.3) hold from the start, so the publisher never has to leave anything out of a calendar as it is shared.
  const broken = pcalCapsBroken(shareSources(ctx.f, snap, calendarItem), ctx.today?.());
  if (broken) return refuse(broken);
  const { item, request } = newShareRequests(ctx, calendarItem, relays);
  const shared: SaveRequest = { vaultOwner: ctx.f.person, tierName: 'audience', tierId: calendar.fields.audience as string, content: { type: 'cal.calendar', item: calendarItem, op: 'edit', set: { shared: true } } };
  const saved = await save(ctx, snap, [request, shared], [{ vaultOwner: ctx.f.person, item: calendarItem, type: 'cal.calendar', factIds: calendar.factIds }], item);
  // Minor 1: a new calendar key has been published by no one else, so this device's read-back needs no relay to answer before it publishes.
  if (saved.ok) await markChecked(ctx.f, item, shareKeyOf(request), 1);
  return saved;
}

/** B-2 "Send from this device instead": this device becomes the publisher, and reads the share back before it publishes anything. */
export async function takeOverPublishing(ctx: ShareContext, shareItem: string): Promise<ShareResult> {
  const snap = ready(ctx);
  if (!snap) return refuse('not-writer');
  const held = shareByItem(snap, ctx.f.person, shareItem);
  if (!held) return refuse('no-share');
  if (held.share.publisher === ctx.device) return { ok: true, item: shareItem };
  resetReadBack(ctx.f, shareItem);
  // Minor 1: whatever this device knew of the share before, another device has published since: every relay must answer its read-back again. Cleared before
  // the save, so a crash between the two never leaves a stale mark on the new publisher (a failed save costs only one full read-back).
  await markChecked(ctx.f, shareItem, pcalPub(fromHex(held.share.sk)), held.share.n, false);
  return save(ctx, snap, [shareEdit(shareItem, { publisher: ctx.device })], [guardShare(snap, ctx.f.person, shareItem)], shareItem);
}

/** B-2: the publisher, and not behind. A share that is on needs this session's read-back first; a paused one contacts nothing, so its new link is read back by the
 * next round before anything is published under it. */
function publisherReady(ctx: ShareContext, held: HeldShare): ShareRefusal | null {
  if (held.share.publisher !== ctx.device) return 'not-publisher';
  const view = publisherView(ctx.f, held.item, held.share);
  if (view.behind) return 'behind';
  return held.share.state === 'on' && view.readBack !== 'done' && view.readBack !== 'refused' ? 'not-ready' : null;
}

/** B.6 New link: epoch n+1 with a fresh read key (the old keys are kept, at most 64), re-published at the same addresses by the next round. A paused share carries on
 * with it (B.2): its relays are `relays` when given, else those of its relays still among the family's, else the family's first three. */
export async function newLink(ctx: ShareContext, shareItem: string, relays?: readonly string[]): Promise<ShareResult> {
  const snap = ready(ctx);
  if (!snap) return refuse('not-writer');
  if (snap.ledger.record.storage.mode !== 2) return refuse('sync-off');
  const held = shareByItem(snap, ctx.f.person, shareItem);
  if (!held) return refuse('no-share');
  if (held.share.state !== 'on' && held.share.state !== 'paused') return refuse('state');
  const why = publisherReady(ctx, held);
  if (why) return refuse(why);
  const family = familyRelays(snap);
  const kept = held.share.relays.filter((r) => family.includes(r));
  const next = relays ? [...relays] : kept.length > 0 ? kept : family.slice(0, 3);
  if (!validRelays(snap, next)) return refuse('relays');
  const n = held.share.n + 1;
  const keys = Object.fromEntries([...Object.entries(held.share.keys), [String(n), toHex(ctx.rng.bytes(32))]].sort((a, b) => Number(a[0]) - Number(b[0])).slice(-CAL_SHARE_KEYS_MAX));
  const saved = await save(ctx, snap, [shareEdit(shareItem, { keys, n, relays: next, state: 'on' })], [guardShare(snap, ctx.f.person, shareItem)], shareItem);
  // Minor 4: relays that refused the old code are tried once again with the new one.
  if (saved.ok) await clearRefusals(ctx.f, shareItem);
  return saved;
}

/** B.6 Stop sharing: `state: stopped` and `shared` cleared on the calendar, in one batch. This device's next round then sends the stopped meta (kept as the terminal
 * marker, never deleted) and a kind 5 for every entry address, from its record, which survives a reload. */
export async function stopSharing(ctx: ShareContext, shareItem: string): Promise<ShareResult> {
  const snap = ready(ctx);
  if (!snap) return refuse('not-writer');
  const held = shareByItem(snap, ctx.f.person, shareItem);
  if (!held) return refuse('no-share');
  if (held.share.state === 'stopped') return { ok: true, item: shareItem };
  if (held.share.publisher !== ctx.device) return refuse('not-publisher');
  const calendar = liveCalendar(snap, ctx.f.person, held.share.calendar);
  const requests: SaveRequest[] = [shareEdit(shareItem, { state: 'stopped' })];
  const guards: Parameters<typeof save>[3] = [guardShare(snap, ctx.f.person, shareItem)];
  // `shared` is cleared only when no other live share names the calendar (a compromised one being replaced keeps it set for its successor).
  const others = heldShares(snap, ctx.f.person).some((h) => h.item !== shareItem && h.share.calendar === held.share.calendar && h.share.state !== 'stopped');
  if (calendar && calendar.fields.shared === true && !others) {
    requests.push({ vaultOwner: ctx.f.person, tierName: 'audience', tierId: calendar.fields.audience as string, content: { type: 'cal.calendar', item: held.share.calendar, op: 'edit', set: { shared: null } } });
    guards.push({ vaultOwner: ctx.f.person, item: held.share.calendar, type: 'cal.calendar', factIds: calendar.factIds });
  }
  return save(ctx, snap, requests, guards, shareItem);
}

/** The removals (02 §4, 04 §6) of this person's own devices, each as the Lamport counter of its earliest removal fact by another device. */
function ownRemovals(snap: Snapshot, person: string): bigint[] {
  const out: bigint[] = [];
  for (const [device, b] of snap.ledger.devices) {
    if (b.person !== person) continue;
    const ids = snap.model.items.get(itemKey(person, deviceItemId(device), 'device'))?.result.state?.factIds ?? [];
    const ls = ids.flatMap((id) => {
      const f = snap.ledger.facts.get(id), set = f?.content.set as Record<string, unknown> | undefined;
      return f && f.author !== device && set && set['removal'] !== undefined ? [BigInt(f.l)] : [];
    });
    if (ls.length) out.push(ls.reduce((a, b) => (a < b ? a : b)));
  }
  return out;
}

/**
 * B.6, M-11: removing a device of this person's (04 §6) that could read a share marks it `compromised`. A share could be read by every device of the person's while it
 * was bound, so any share created before a removal is marked; one created after it (a re-share) is not, so this never undoes a re-share. Run by any device of the
 * owner's, from the removal-rotation round; idempotent. Returns how many it marked.
 */
export async function markCompromisedOnDeviceRemoval(f: Fathom): Promise<number> {
  const snap = f.snapshot();
  if (!snap || !f.writable) return 0;
  const removals = ownRemovals(snap, f.person);
  if (removals.length === 0) return 0;
  const marks = heldShares(snap, f.person).filter((h) => {
    if (h.share.state !== 'on' && h.share.state !== 'paused') return false;
    const created = shareCreatedL(snap, f.person, h.item);
    return created !== null && removals.some((l) => l > created);
  });
  if (marks.length === 0) return 0;
  const r = await f.saveMany(marks.map((h) => ({ vaultOwner: f.person, tierName: 'private' as const, content: { type: 'cal.share' as const, item: h.item, op: 'edit' as const, set: { state: 'compromised' } } })),
    { expectedItems: marks.map((h) => guardShare(snap, f.person, h.item)) });
  return r.ok ? marks.length : 0;
}

/** B.6 "Your shared calendars need new codes": on confirm, a new share (a new calendar key and code) for the same calendar. The compromised share's publisher then sends
 * its stopped meta with the old key and tombstones it. When the named publisher is itself a removed device, this device takes over in the same batch. */
export async function reshareCompromised(ctx: ShareContext, shareItem: string, relays?: readonly string[]): Promise<ShareResult> {
  const snap = ready(ctx);
  if (!snap) return refuse('not-writer');
  if (snap.ledger.record.storage.mode !== 2) return refuse('sync-off');
  const held = shareByItem(snap, ctx.f.person, shareItem);
  if (!held) return refuse('no-share');
  if (held.share.state !== 'compromised' || hasSuccessor(snap, ctx.f.person, held, heldShares(snap, ctx.f.person))) return refuse('state');
  const takeOver = held.share.publisher !== ctx.device && deviceGone(snap, held.share.publisher);
  if (held.share.publisher !== ctx.device && !takeOver) return refuse('not-publisher');
  const family = familyRelays(snap), kept = held.share.relays.filter((r) => family.includes(r));
  const next = relays ? [...relays] : kept.length > 0 ? kept : family.slice(0, 3);
  if (!validRelays(snap, next)) return refuse('relays');
  if (!liveCalendar(snap, ctx.f.person, held.share.calendar)) return refuse('no-calendar');
  const { item, request } = newShareRequests(ctx, held.share.calendar, next);
  if (takeOver) resetReadBack(ctx.f, shareItem);
  const saved = await save(ctx, snap, [...(takeOver ? [shareEdit(shareItem, { publisher: ctx.device })] : []), request], [guardShare(snap, ctx.f.person, shareItem)], item);
  if (saved.ok) await markChecked(ctx.f, item, shareKeyOf(request), 1);
  return saved;
}
