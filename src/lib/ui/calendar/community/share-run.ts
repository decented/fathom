import { readyCalendarAudiences } from '../../../app/calendar-audience';
import {
  addSkip, hasRoomForLink, markSeen, readCommunities, setCopyLink, setShare, type CommunityView, type CopyLink, type Follow, type ShareRule,
} from '../../../app/communities';
import type { DeviceDb } from '../../../app/device-db';
import type { CommunityEvent } from '../../../core/calendar/community';
import { itemKey, type SaveRequest, type Snapshot } from '../../../core';
import { calendarEventDetail } from '../../../views/calendar';
import { calendarValues, createCalendarRequest, editCalendarRequest, eventTier } from '../requests';
import {
  copyCalendar, copyHash, heldContent, communityCopyValues, copyItemId, copyOverrides, deletedOwn, EMPTY_PLAN, familyCopies, overrideChanges, overrideCreates, planShare, planStop, sourceContentHash, sourceEndMs,
  type FamilyCopy, type PlanAction, type SharePlan, type WaitingItem,
} from './share';

// Carries out what `planShare` decides (spec 09 §13, C.3 and C.4), through the open profile's session. It runs after a complete read only (the host decides), never while edits are held, and
// guards every save with the item's accepted facts so a guardian's edit made meanwhile refuses the save instead of being overwritten. A link is written only after its own read-back.

type Settings = Pick<DeviceDb, 'setting' | 'putSetting'>;

export type { SharePort } from './share-port';
import type { SharePort } from './share-port';
export interface ShareContext {
  port: SharePort;
  db: Settings;
  profileId: string;
  /** Seconds. */
  now: () => number;
  /** The audience of the rule's children; `shareAudience` unless a test says otherwise. */
  audience?: (snap: Snapshot, viewer: string, rule: Pick<ShareRule, 'children'>) => string | null;
}

export type ShareFailure = 'held' | 'no-snapshot' | 'no-audience' | 'no-room' | 'refused';
export type ShareRun = { ok: true; done: number } | { ok: false; reason: ShareFailure; done: number };

const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((value, index) => value === b[index]);

/** The audience of exactly the rule's children, when the family record holds one this guardian can reuse. */
export function shareAudience(snap: Snapshot, viewer: string, rule: Pick<ShareRule, 'children'>): string | null {
  const record = snap.records.at(-1);
  if (!record || !rule.children.every((c) => record.children.some((child) => child.pubkey === c))) return null;
  const children = [...rule.children].sort();
  return readyCalendarAudiences(snap, viewer).find((a) => same(a.children, children))?.tierId ?? null;
}

/** The plan for one follow, from what this device holds. Nothing is read from the network and nothing is saved. */
export function sharePlan(port: SharePort, follow: Follow, view: CommunityView | undefined, copies: readonly CopyLink[], now: number): SharePlan {
  const snap = port.snapshot();
  if (!follow.share || !snap || !view) return EMPTY_PLAN;
  const family = familyCopies(snap, port.viewer, port.access(snap));
  return planShare({ follow: { ...follow, share: follow.share }, view, copies, family, deleted: deletedOwn(snap, port.viewer), viewer: port.viewer, now });
}

const tombstone = (snap: Snapshot, owner: string, id: string): SaveRequest | null => {
  const tier = eventTier(snap, owner, id);
  return tier === null ? null : { vaultOwner: owner, tierName: 'audience', tierId: tier, content: { type: 'cal.event', item: id, op: 'tombstone' } };
};

const linkOf = (follow: string, action: { address: string; hash: string; event: { id: string; createdAt: number } }, target: { owner: string; id: string }, now: number, extra: Partial<CopyLink>, ends: number): CopyLink => ({
  owner: target.owner, event: target.id, follow, address: action.address, seenId: action.event.id, seenCreatedAt: action.event.createdAt, seenAt: now, ...endsAt(ends), ...extra,
});

/** A link's `endsAt` (seconds), only when the source ends at a known time: an open-ended series, or one whose end cannot be said, is never evicted. */
const endsAt = (ends: number): { endsAt?: number } => (Number.isFinite(ends) ? { endsAt: Math.floor(ends / 1000) } : {});

async function execute(ctx: ShareContext, follow: Follow & { share: ShareRule }, actions: readonly PlanAction[]): Promise<ShareRun> {
  const { port, db, profileId } = ctx;
  let done = 0;
  const fail = (reason: ShareFailure): ShareRun => ({ ok: false, reason, done });
  // One event whose save is refused is tried again by the next run, and the run says so; the others are still done. A save that fails for another reason would fail for them all.
  let refused = 0;
  for (const action of actions) {
    if (port.held()) return fail('held');
    let snap = port.snapshot();
    if (!snap) return fail('no-snapshot');
    const now = ctx.now();
    if (action.kind === 'adopt') {
      // An item with the deterministic id is Fathom's own earlier copy (another device, or this one before its link was written); only one that still says what the community says is known to be unedited.
      const made = action.copy.owner === port.viewer && action.copy.id === copyItemId(port.viewer, action.source);
      const link = linkOf(follow.id, action, { owner: action.copy.owner, id: action.copy.id }, now,
        { ...(made ? { auto: true as const } : {}), ...(action.copy.hash === action.hash ? { copiedHash: action.copy.hash, sourceHash: action.hash } : {}) }, sourceEndMs(action.event));
      if (await setCopyLink(db, profileId, link, now)) done++;
      continue;
    }
    if (action.kind === 'create') {
      const state = await readCommunities(db, profileId);
      if (!hasRoomForLink(state, now)) return fail('no-room');
      const tier = (ctx.audience ?? shareAudience)(snap, port.viewer, follow.share);
      if (tier === null) return fail('no-audience');
      // The copy goes in the rule's named calendar while it may be used, else the family calendar (C.1). Later updates never move it: the guardian may have moved it since.
      const base = communityCopyValues(action.event, tier);
      const values = base && { ...base, calendar: copyCalendar(snap, port.viewer, port.access(snap), follow.share) };
      const request = values && createCalendarRequest(snap, port.viewer, action.id, values);
      if (!request) continue;
      // A private series is copied with its overrides (C.4, m-6), in the same save and the same audience.
      const overrides = overrideCreates(port.viewer, action.id, tier, copyOverrides(action.event));
      const result = await port.save([{ ...request, content: { ...request.content, set: { ...request.content.set, source: action.source } } }, ...overrides], { expectedItems: [{ vaultOwner: port.viewer, item: action.id, type: 'cal.event', factIds: null }] });
      if (!result.ok) { if (result.reason !== 'refused') return fail('refused'); refused++; continue; }
      snap = result.snapshot ?? port.snapshot();
      const detail = snap && calendarEventDetail(snap, port.viewer, port.viewer, action.id, port.access(snap));
      if (!detail) continue; // not read back: no link now; the next run adopts the item by its source
      await setCopyLink(db, profileId, linkOf(follow.id, action, { owner: port.viewer, id: action.id }, now, { auto: true, copiedHash: copyHash(heldContent(detail)), sourceHash: action.hash }, sourceEndMs(action.event)), now);
      done++;
      continue;
    }
    if (action.kind === 'same') {
      const { gone: _gone, endsAt: _ends, ...rest } = action.link;
      await setCopyLink(db, profileId, { ...rest, seenId: action.event.id, seenCreatedAt: action.event.createdAt, seenAt: now, sourceHash: action.hash, copiedHash: action.hash, ...endsAt(sourceEndMs(action.event)) }, now);
      continue;
    }
    if (action.kind === 'update') {
      const { copy, link } = action;
      const sourceValues = communityCopyValues(action.event, copy.tierId);
      if (!sourceValues) continue;
      const base = calendarValues(copy.detail.event, copy.tierId);
      const request = editCalendarRequest(snap, port.viewer, copy.owner, copy.id, { ...sourceValues, participants: base.participants, reminders: base.reminders });
      // A private series also brings its overrides in step (C.4, m-6): one save, guarded by the event's and each override's accepted facts.
      const overrides = action.event.entry ? overrideChanges(snap, copy.owner, copy.id, copy.tierId, copyOverrides(action.event)) : { requests: [], guards: [] };
      let hash = copy.hash, applied = true;
      if (request || overrides.requests.length > 0) {
        const result = await port.save([...(request ? [request] : []), ...overrides.requests], { expectedItems: [{ vaultOwner: copy.owner, item: copy.id, type: 'cal.event', factIds: copy.factIds }, ...overrides.guards] });
        if (!result.ok) { if (result.reason !== 'refused') return fail('refused'); refused++; continue; }
        snap = result.snapshot ?? port.snapshot();
        const detail = snap && calendarEventDetail(snap, port.viewer, copy.owner, copy.id, port.access(snap));
        if (!detail) continue;
        hash = copyHash(heldContent(detail));
        // The source's version counts as applied only when the saved copy holds its changed dates; until then the next read tries again.
        applied = !action.event.entry || overrideChanges(snap!, copy.owner, copy.id, copy.tierId, copyOverrides(action.event)).requests.length === 0;
      }
      const { gone: _gone, endsAt: _ends, ...rest } = link;
      const seen = applied ? { seenId: action.event.id, seenCreatedAt: action.event.createdAt, seenAt: now, sourceHash: action.hash } : {};
      await setCopyLink(db, profileId, { ...rest, ...seen, copiedHash: hash, ...endsAt(sourceEndMs(action.event)) }, now);
      done++;
      continue;
    }
    // withdraw
    const request = tombstone(snap, action.copy.owner, action.copy.id);
    if (!request) continue;
    const result = await port.save([request], { expectedItems: [{ vaultOwner: action.copy.owner, item: action.copy.id, type: 'cal.event', factIds: action.copy.factIds }] });
    if (!result.ok) { if (result.reason !== 'refused') return fail('refused'); refused++; continue; }
    done++;
  }
  return refused > 0 ? fail('refused') : { ok: true, done };
}

/**
 * After a complete read of a shared follow (C.3): copies (automatic mode), updates, withdrawals and adoptions. Check-first mode makes no copy and no update here; only withdrawals and adoptions, which need no
 * asking. Does nothing while edits are held, or before a complete read has been kept.
 */
export async function runShare(ctx: ShareContext, follow: Follow, view: CommunityView | undefined): Promise<ShareRun> {
  const rule = follow.share;
  if (!rule || !view?.calendar || follow.failed || follow.readAt === null) return { ok: true, done: 0 };
  if (ctx.port.held()) return { ok: false, reason: 'held', done: 0 };
  const state = await readCommunities(ctx.db, ctx.profileId);
  const plan = sharePlan(ctx.port, follow, view, state.copies, ctx.now());
  return execute(ctx, { ...follow, share: rule }, plan.actions);
}

/** "Share with the children" or "Update the children's copy" on one waiting event: the guardian approved it, so it is done as automatic mode would. A "review" item is the capture review's, not done here. */
export async function shareWaiting(ctx: ShareContext, follow: Follow, view: CommunityView | undefined, item: WaitingItem): Promise<ShareRun> {
  const rule = follow.share;
  if (!rule || !view?.calendar || item.kind === 'review') return { ok: true, done: 0 };
  if (ctx.port.held()) return { ok: false, reason: 'held', done: 0 };
  const state = await readCommunities(ctx.db, ctx.profileId);
  // A skip of another version stays: it is what this one was found to differ from.
  const approved: Follow & { share: ShareRule } = { ...follow, share: { ...rule, mode: 'auto', skips: rule.skips.filter((s) => s.address !== item.address || s.hash !== item.hash) } };
  const plan = sharePlan(ctx.port, approved, view, state.copies, ctx.now());
  const mine = plan.actions.filter((a) => ('address' in a ? a.address : a.link.address) === item.address && a.kind !== 'withdraw');
  if (mine.length === 0) return plan.capped ? { ok: false, reason: 'no-room', done: 0 } : { ok: true, done: 0 };
  return execute(ctx, approved, mine);
}

/** "Skip": not offered again until the event's content changes. */
export const skipWaiting = (ctx: ShareContext, follow: Follow, item: WaitingItem): Promise<boolean> => addSkip(ctx.db, ctx.profileId, follow.id, { address: item.address, hash: item.hash });

/**
 * "Keep mine" on a copied event the organiser changed: the person has seen this version. Where the calendar is shared with children its content is also skipped, so it waits no longer
 * and any later change is offered again, a return to an earlier version included; what the copy was made from stays recorded, so the family's edited copy is still treated as edited.
 */
export async function keepMine(db: Settings, profileId: string, copy: CopyLink, current: CommunityEvent, now: number): Promise<void> {
  await markSeen(db, profileId, copy.owner, copy.event, current.id, now, current.createdAt);
  const hash = sourceContentHash(current);
  if (hash !== undefined) await addSkip(db, profileId, copy.follow, { address: copy.address, hash });
}

/**
 * Puts the `source` field on a family event made by hand from a community event (C.2: "Manual copies also get `source` from now on"), as an edit of the saved event, so the calendar editor's save is
 * untouched. Guarded by the item's accepted facts; does nothing when the event already carries this key.
 */
export async function tagSource(port: SharePort, owner: string, id: string, key: string): Promise<boolean> {
  const snap = port.snapshot();
  const state = snap?.model.items.get(itemKey(owner, id, 'cal.event'))?.result.state;
  const tier = snap && eventTier(snap, owner, id);
  if (!snap || !state || state.tombstoned || !tier || state.fields.source === key || port.held()) return false;
  const result = await port.save([{ vaultOwner: owner, tierName: 'audience', tierId: tier, content: { type: 'cal.event', item: id, op: 'edit', set: { source: key } } }],
    { expectedItems: [{ vaultOwner: owner, item: id, type: 'cal.event', factIds: [...state.factIds] }] });
  return result.ok;
}

export type StopChoice = 'remove' | 'keep';

/**
 * Stop sharing with children (C.4): "remove" first tombstones the unedited copies Fathom made whose start is still ahead, then the rule goes. "keep" only removes the rule. If a removal is refused or held, the
 * rule stays so nothing is half done unseen. Copy links stay either way: they keep the change notice on copies that remain.
 */
export async function stopSharing(ctx: ShareContext, follow: Follow, choice: StopChoice): Promise<ShareRun> {
  let done = 0;
  if (choice === 'remove') {
    const state = await readCommunities(ctx.db, ctx.profileId);
    const snap = ctx.port.snapshot();
    if (!snap) return { ok: false, reason: 'no-snapshot', done };
    const targets = planStop({ follow, copies: state.copies, family: familyCopies(snap, ctx.port.viewer, ctx.port.access(snap)), now: ctx.now() });
    for (const { copy } of targets) {
      if (ctx.port.held()) return { ok: false, reason: 'held', done };
      const current = ctx.port.snapshot();
      const request = current && tombstone(current, copy.owner, copy.id);
      if (!request) continue;
      const result = await ctx.port.save([request], { expectedItems: [{ vaultOwner: copy.owner, item: copy.id, type: 'cal.event', factIds: copy.factIds }] });
      if (!result.ok) return { ok: false, reason: 'refused', done };
      done++;
    }
  }
  await setShare(ctx.db, ctx.profileId, follow.id, null);
  return { ok: true, done };
}

export type { FamilyCopy };
