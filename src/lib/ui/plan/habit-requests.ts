import { itemKey, newId, type Rng, type SaveRequest, type Snapshot, type TierName } from '../../core';
import { tierOf } from './requests';

// What the Habits screens save (spec 08 §7, 06 §4). Pure: these build the `SaveRequest`s, the screens hand them to `Fathom.saveMany`.
// A habit and its days sit in the person's own tier and never move: a child's `own`, an adult's `private`.

export interface HabitValues {
  title: string;
  /** Days a week, 1 to 7; 7 is every day. */
  perWeek: number;
  /** Minutes it usually takes, and its usual start (`HH:MM`). Null or left out: not set. */
  minutes?: number | null;
  start?: string | null;
}

/** Spec 06 §4: a length is whole minutes from 1 to a day. Anything else is "not set". */
export function minutesOf(v: number | null | undefined): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= 1 ? Math.min(1440, Math.round(v)) : null;
}
export const startOf = (v: string | null | undefined): string | null => (typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v) ? v : null);

/** Spec 06 §4 habit row: `title` is 1 to 120 characters. */
export const HABIT_TITLE_MAX = 120;

const isChild = (snap: Snapshot, owner: string): boolean => snap.ledger.record.children.some((c) => c.pubkey === owner);
const habitTier = (snap: Snapshot, owner: string): TierName => (isChild(snap, owner) ? 'own' : 'private');
const perWeekOf = (n: number): number => Math.min(7, Math.max(1, Math.trunc(n)));

/** A new habit: for the owner, or by a guardian for a child. */
export function newHabitRequest(snap: Snapshot, owner: string, id: string, v: HabitValues): SaveRequest {
  return { vaultOwner: owner, tierName: habitTier(snap, owner), content: { type: 'habit', item: id, op: 'create', set: { title: v.title.trim(), owner, per_week: perWeekOf(v.perWeek), status: 'active', ...(minutesOf(v.minutes) === null ? {} : { minutes: minutesOf(v.minutes) }), ...(startOf(v.start) === null ? {} : { start: startOf(v.start) }) } } };
}

/**
 * Edits a habit: only the changed keys go in `set`. Null when it is unknown or nothing changed. With `base` (the values the form opened with) a
 * field counts as changed only when it differs from `base` as well as from the habit now, so a change made elsewhere meanwhile is not put back.
 */
export function editHabitRequest(snap: Snapshot, owner: string, id: string, v: HabitValues, base?: HabitValues): SaveRequest | null {
  const tier = tierOf(snap, owner, id, 'habit');
  const fields = snap.model.items.get(itemKey(owner, id, 'habit'))?.result.state?.fields;
  if (tier === null || !fields) return null;
  const set: Record<string, unknown> = {};
  const title = v.title.trim();
  if (title !== '' && title !== fields.title && title !== base?.title.trim()) set.title = title;
  if (perWeekOf(v.perWeek) !== fields.per_week && (!base || perWeekOf(v.perWeek) !== perWeekOf(base.perWeek))) set.per_week = perWeekOf(v.perWeek);
  // Left out of the values: untouched. Null: cleared.
  if (v.minutes !== undefined && minutesOf(v.minutes) !== (fields.minutes ?? null) && (!base || minutesOf(v.minutes) !== minutesOf(base.minutes))) set.minutes = minutesOf(v.minutes);
  if (v.start !== undefined && startOf(v.start) !== (fields.start ?? null) && (!base || startOf(v.start) !== startOf(base.start))) set.start = startOf(v.start);
  return Object.keys(set).length === 0 ? null : { vaultOwner: owner, tierName: tier, content: { type: 'habit', item: id, op: 'edit', set } };
}

/** Stops a habit (its days are kept) or starts it again. Null when it is already so. */
export function habitStatusRequest(snap: Snapshot, owner: string, id: string, status: 'active' | 'archived'): SaveRequest | null {
  const tier = tierOf(snap, owner, id, 'habit');
  const fields = snap.model.items.get(itemKey(owner, id, 'habit'))?.result.state?.fields;
  if (tier === null || !fields || fields.status === status) return null;
  return { vaultOwner: owner, tierName: tier, content: { type: 'habit', item: id, op: 'edit', set: { status } } };
}

/** Deletes a habit: its tombstone (spec 05 §7). Its days stay stored but are no longer shown; nothing else goes. */
export function deleteHabitRequest(snap: Snapshot, owner: string, id: string): SaveRequest | null {
  const tier = tierOf(snap, owner, id, 'habit');
  return tier === null ? null : { vaultOwner: owner, tierName: tier, content: { type: 'habit', item: id, op: 'tombstone' } };
}

/** The live checks of one habit on one day: usually none or one, more when two devices ticked the same day apart. */
function checksOn(snap: Snapshot, owner: string, habitId: string, date: string): { id: string; tier: TierName }[] {
  const out: { id: string; tier: TierName }[] = [];
  for (const item of snap.model.items.values()) {
    const state = item.result.state;
    if (item.type !== 'habit.check' || item.vaultOwner !== owner || !state || state.tombstoned) continue;
    if (state.fields.habit_id !== habitId || state.fields.date !== date) continue;
    const tier = tierOf(snap, owner, item.item, 'habit.check');
    if (tier !== null) out.push({ id: item.item, tier });
  }
  return out;
}

/**
 * Marks a day done (`on`) or takes it back (spec 08 §7: the owner only). Done is one new `habit.check`, unless the day already has one. Taking it
 * back tombstones every check of that day, so a day ticked on two devices is cleared by one press. Nothing for an unknown habit.
 */
export function habitCheckRequests(snap: Snapshot, owner: string, habitId: string, date: string, on: boolean, rng: Rng): SaveRequest[] {
  const tier = tierOf(snap, owner, habitId, 'habit');
  if (tier === null) return [];
  const have = checksOn(snap, owner, habitId, date);
  if (on) return have.length > 0 ? [] : [{ vaultOwner: owner, tierName: tier, content: { type: 'habit.check', item: newId(rng), op: 'create', set: { habit_id: habitId, date } } }];
  return have.map((c) => ({ vaultOwner: owner, tierName: c.tier, content: { type: 'habit.check', item: c.id, op: 'tombstone' } }));
}
