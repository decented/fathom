import { itemKey, newId, type Rng, type SaveRequest, type Snapshot, type TierName } from '../../core';
import type { PlanBlock, PlanKind } from '../../views/day-plan';
import { minuteOf, timeOf } from '../../views/day-plan';
import { minutesOf, startOf } from './habit-requests';
import { tierOf } from './requests';

// What the day plan saves (spec 08 §8, 06 §4). Pure. Only the person themselves writes their plan; it sits in their own tier (a child's `own`, an adult's `private`).

/** Spec 06 §4 plan.block row: `title` is 1 to 120 characters. */
export const BLOCK_TITLE_MAX = 120;
/** Room between neighbours, so most moves write two facts and no more. */
const STEP = 1000;

export interface NewBlock {
  kind: PlanKind;
  refId?: string;
  title?: string;
  start?: string | null;
  minutes?: number | null;
}

const blockFields = (snap: Snapshot, owner: string, id: string): Readonly<Record<string, unknown>> | null => {
  const state = snap.model.items.get(itemKey(owner, id, 'plan.block'))?.result.state;
  return state && !state.tombstoned ? state.fields : null;
};

/** The live blocks of a day, as stored. */
function blocksOn(snap: Snapshot, owner: string, date: string): { id: string; fields: Readonly<Record<string, unknown>> }[] {
  const out: { id: string; fields: Readonly<Record<string, unknown>> }[] = [];
  for (const item of snap.model.items.values()) {
    const state = item.result.state;
    if (item.type === 'plan.block' && item.vaultOwner === owner && state && !state.tombstoned && state.fields.date === date) out.push({ id: item.item, fields: state.fields });
  }
  return out;
}

const orderOf = (fields: Readonly<Record<string, unknown>>): number => (typeof fields.order === 'number' ? fields.order : 0);
const edit = (snap: Snapshot, owner: string, id: string, set: Record<string, unknown>): SaveRequest | null => {
  const tier = tierOf(snap, owner, id, 'plan.block');
  return tier === null || Object.keys(set).length === 0 ? null : { vaultOwner: owner, tierName: tier, content: { type: 'plan.block', item: id, op: 'edit', set } };
};

/** Puts a thing into the day, after what is there. Null for a habit that day already has, or a nameless thing. */
export function addBlockRequest(snap: Snapshot, owner: string, date: string, id: string, b: NewBlock): SaveRequest | null {
  const day = blocksOn(snap, owner, date);
  const title = b.title?.trim() ?? '';
  if (b.kind === 'other' ? title === '' : !b.refId) return null;
  if (b.kind === 'habit' && day.some((x) => x.fields.kind === 'habit' && x.fields.ref_id === b.refId)) return null;
  const tierName: TierName = snap.ledger.record.children.some((c) => c.pubkey === owner) ? 'own' : 'private';
  const set: Record<string, unknown> = { date, kind: b.kind, order: Math.max(0, ...day.map((x) => orderOf(x.fields))) + STEP };
  if (b.kind !== 'other') set.ref_id = b.refId;
  if (title !== '') set.title = title.slice(0, BLOCK_TITLE_MAX);
  if (startOf(b.start) !== null) set.start = startOf(b.start);
  if (minutesOf(b.minutes) !== null) set.minutes = minutesOf(b.minutes);
  return { vaultOwner: owner, tierName, content: { type: 'plan.block', item: id, op: 'create', set } };
}

/** What a block's form holds. */
export interface BlockValues {
  start?: string | null;
  minutes?: number | null;
  title?: string;
}

/**
 * Changes a block: only what differs is written. A key left out is untouched; a null start means "any time". With `base` (the values the form
 * opened with) a field is written only when it differs from `base` as well, so a change made elsewhere meanwhile is not put back.
 */
export function editBlockRequest(snap: Snapshot, owner: string, id: string, v: BlockValues & { done?: boolean }, base?: BlockValues): SaveRequest | null {
  const f = blockFields(snap, owner, id);
  if (!f) return null;
  const set: Record<string, unknown> = {};
  if (v.start !== undefined && startOf(v.start) !== (f.start ?? null) && (!base || startOf(v.start) !== startOf(base.start))) set.start = startOf(v.start);
  if (v.minutes !== undefined && minutesOf(v.minutes) !== (f.minutes ?? null) && (!base || minutesOf(v.minutes) !== minutesOf(base.minutes))) set.minutes = minutesOf(v.minutes);
  const title = v.title?.trim() ?? '';
  if (title !== '' && title !== f.title && title !== base?.title?.trim()) set.title = title.slice(0, BLOCK_TITLE_MAX);
  if (v.done !== undefined && v.done !== (f.done === true)) set.done = v.done;
  return edit(snap, owner, id, set);
}

/** Takes a thing out of the day. What it stood for is untouched. A habit planned on two devices leaves in one go. */
export function removeBlockRequests(snap: Snapshot, owner: string, id: string): SaveRequest[] {
  const f = blockFields(snap, owner, id);
  if (!f) return [];
  const ids = f.kind === 'habit' ? blocksOn(snap, owner, String(f.date)).filter((x) => x.fields.kind === 'habit' && x.fields.ref_id === f.ref_id).map((x) => x.id) : [id];
  return ids.flatMap((x) => {
    const tier = tierOf(snap, owner, x, 'plan.block');
    return tier === null ? [] : [{ vaultOwner: owner, tierName: tier, content: { type: 'plan.block', item: x, op: 'tombstone' } } satisfies SaveRequest];
  });
}

/** Moves a thing one place up (-1) or down (1) among `list`, the untimed blocks as shown. */
export function moveBlockRequests(snap: Snapshot, owner: string, list: readonly PlanBlock[], id: string, by: -1 | 1): (SaveRequest | null)[] {
  const from = list.findIndex((b) => b.id === id);
  const to = from + by;
  if (from === -1 || to < 0 || to >= list.length) return [];
  const a = list[from]!;
  const b = list[to]!;
  if (new Set(list.map((x) => x.order)).size === list.length) return [edit(snap, owner, a.id, { order: b.order }), edit(snap, owner, b.id, { order: a.order })];
  // Two devices can give one place twice: number the whole list again.
  const next = [...list];
  next.splice(from, 1);
  next.splice(to, 0, a);
  return next.map((x, i) => (x.order === (i + 1) * STEP ? null : edit(snap, owner, x.id, { order: (i + 1) * STEP })));
}

/** Cuts a thing in two, so something else can go in the middle. A habit is one thing a day and is not cut. */
export function splitBlockRequests(snap: Snapshot, owner: string, date: string, block: PlanBlock, rng: Rng): (SaveRequest | null)[] {
  const tier = tierOf(snap, owner, block.id, 'plan.block');
  if (tier === null || block.kind === 'habit' || block.minutes < 2) return [];
  // To the nearest five minutes when the thing is long enough to allow it.
  const first = block.minutes >= 20 ? Math.round(block.minutes / 10) * 5 : Math.floor(block.minutes / 2);
  const set: Record<string, unknown> = { date, kind: block.kind, order: block.order + 1, minutes: block.minutes - first };
  if (block.refId !== null) set.ref_id = block.refId;
  const own = blockFields(snap, owner, block.id)?.title;
  if (typeof own === 'string') set.title = own;
  if (block.start !== null) set.start = timeOf(minuteOf(block.start) + first);
  return [editBlockRequest(snap, owner, block.id, { minutes: first }), { vaultOwner: owner, tierName: tier, content: { type: 'plan.block', item: newId(rng), op: 'create', set } }];
}
