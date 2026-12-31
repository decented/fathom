// As in the 0.4.0 release, unchanged but for where the imports are: a family's other device may still judge by these rules.
import type { FactContent } from './content';
import { sortFacts } from '../../../src/lib/core/facts/order';
import type { FactType } from '../../../src/lib/core/facts/types';

export interface FoldInput {
  id: string;
  /** Device pubkey that signed the fact. */
  author: string;
  content: FactContent;
}

export type EffectiveOp = 'create' | 'replace' | 'edit' | 'tombstone' | 'tick' | 'untick';

export type Decision = { ok: true } | { ok: false; reason: string };

export type Authorise = (f: FoldInput, op: EffectiveOp, state: ItemState | null) => Decision;

export interface ItemState {
  type: FactType;
  item: string;
  fields: Record<string, unknown>;
  /** Id of the first accepted create, or '' when a lone tombstone ended the item (informational; the authority rules do not use it). */
  creatorFactId: string;
  /**
   * Authors (device pubkeys) of every create the type's create rule accepts (pre-pass over the whole fact set,
   * wherever it falls in l order, even after a tombstone), plus authors of accepted replaces; in fold order, deduped.
   * Authority reads this, not just the first create: a forged earlier create must not decide who owns an item.
   */
  createDevices: string[];
  tombstoned: boolean;
  done: boolean;
  doneCites: string[];
  factIds: string[];
  lastL: string;
}

export interface FoldResult {
  state: ItemState | null;
  /** Facts that cannot apply yet but may once other facts arrive (a missing create, a type/item mismatch). A tombstone is never held. */
  held: { id: string; reason: 'no-create' | 'type-mismatch' }[];
  /** Facts the authority rules refused. */
  refused: { id: string; reason: string }[];
  /** Facts after the item's tombstone. */
  ignored: string[];
}

/**
 * Copy `fields` and apply `set` (null clears). Keys are written with defineProperty, never
 * by assignment, so a key named `__proto__` is an ordinary own field and can never change
 * the prototype. The result is a plain object.
 */
export function applySet(fields: Record<string, unknown>, set: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = {};
  const put = (k: string, v: unknown): void => {
    Object.defineProperty(next, k, { value: v, enumerable: true, writable: true, configurable: true });
  };
  for (const [k, v] of Object.entries(fields)) put(k, v);
  for (const [k, v] of Object.entries(set)) {
    if (v === null) delete next[k];
    else put(k, v);
  }
  return next;
}

/**
 * Fold one item's facts (spec 06 §3). Pure: same facts in, same state out.
 * A fact id is folded once: duplicates are dropped silently (keeping the first by input order).
 * A duplicate is the same event delivered twice, so which copy is kept makes no difference.
 */
export function foldItem(facts: readonly FoldInput[], authorise: Authorise, internalTransition?: (fact: FoldInput, op: EffectiveOp) => void): FoldResult {
  const seen = new Set<string>();
  const unique = facts.filter((f) => (seen.has(f.id) ? false : (seen.add(f.id), true)));
  const ordered = sortFacts(unique.map((input) => ({ input, id: input.id, l: input.content.l })));
  // spec 06 §3: collect every create the type's create rule accepts, wherever it falls in l order.
  const preAuthors = new Map<FactType, string[]>();
  for (const { input: f } of ordered) {
    if (f.content.op !== 'create') continue;
    if (!authorise(f, 'create', null).ok) continue;
    const list = preAuthors.get(f.content.type) ?? [];
    if (!list.includes(f.author)) list.push(f.author);
    preAuthors.set(f.content.type, list);
  }
  const held: FoldResult['held'] = [];
  const refused: { id: string; reason: string }[] = [];
  const ignored: string[] = [];
  let state: ItemState | null = null;

  for (const { input: f } of ordered) {
    const c = f.content;
    if (state?.tombstoned) {
      ignored.push(f.id);
      continue;
    }
    if (state && (c.type !== state.type || c.item !== state.item)) {
      held.push({ id: f.id, reason: 'type-mismatch' });
      continue;
    }
    if (!state && c.op === 'tombstone') {
      // spec 06 §3: a tombstone with no earlier accepted create is judged against the pre-pass creators; if allowed it ends the item.
      const lone: ItemState = {
        type: c.type,
        item: c.item,
        fields: {},
        creatorFactId: '',
        createDevices: [...(preAuthors.get(c.type) ?? [])],
        tombstoned: false,
        done: false,
        doneCites: [],
        factIds: [],
        lastL: c.l,
      };
      const d = authorise(f, 'tombstone', lone);
      if (d.ok) { state = { ...lone, tombstoned: true, factIds: [f.id] }; internalTransition?.(f, 'tombstone'); }
      else refused.push({ id: f.id, reason: d.reason });
      continue;
    }
    if (!state && c.op !== 'create') {
      held.push({ id: f.id, reason: 'no-create' });
      continue;
    }
    const op: EffectiveOp = c.op === 'create' && state ? 'replace' : c.op;
    const d = authorise(f, op, state);
    if (!d.ok) {
      refused.push({ id: f.id, reason: d.reason });
      continue;
    }
    switch (op) {
      case 'create':
        state = {
          type: c.type,
          item: c.item,
          fields: applySet({}, c.set ?? {}),
          creatorFactId: f.id,
          createDevices: [...(preAuthors.get(c.type) ?? [f.author])],
          tombstoned: false,
          done: false,
          doneCites: [],
          factIds: [],
          lastL: c.l,
        };
        break;
      case 'replace':
        // A replace sets every field but leaves done/doneCites as they were (spec 06 §3).
        state = {
          ...state!,
          fields: applySet({}, c.set ?? {}),
          createDevices: state!.createDevices.includes(f.author) ? state!.createDevices : [...state!.createDevices, f.author],
        };
        break;
      case 'edit':
        state = { ...state!, fields: applySet(state!.fields, c.set ?? {}) };
        break;
      case 'tombstone':
        // Spec 09 B.1: a tombstoned share's key material leaves the folded state (a re-share is a new item with a new calendar key).
        state = { ...state!, tombstoned: true, ...(state!.type === 'cal.share' ? { fields: {} } : {}) };
        break;
      case 'tick':
        state = { ...state!, done: true, doneCites: [...(c.cites ?? [])] };
        break;
      case 'untick':
        state = { ...state!, done: false, doneCites: [...(c.cites ?? [])] };
        break;
    }
    state = { ...state!, factIds: [...state!.factIds, f.id], lastL: c.l };
    internalTransition?.(f, op);
  }
  return { state, held, refused, ignored };
}
