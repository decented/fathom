// As in the 0.4.0 release, unchanged but for where the imports are: a family's other device may still judge by these rules.
import type { DeviceBinding } from '../../../src/lib/core/bindings/bindings';
import { authorisePurge, authorityFor, type AuthorityContext, type TierName } from '../../../src/lib/core/facts/authority';
import { type FoldInput, type FoldResult, foldItem } from './fold';
import { compareFacts } from '../../../src/lib/core/facts/order';
import type { FactType } from '../../../src/lib/core/facts/types';
import { familyViewOf } from '../../../src/lib/core/family/record';
import type { FactStatus, Ledger, LedgerFact } from '../../../src/lib/core/model/ledger';
import { itemKey } from '../../../src/lib/core/model/context';
export { authorityContextOf, itemKey } from '../../../src/lib/core/model/context';

/** Types whose facts feed the ledger; a purge never applies their ids (spec 06 §4: none has a tombstone rule). */
const UNPURGEABLE: ReadonlySet<FactType> = new Set(['device', 'batch', 'family']);

/** A deep copy of parsed JSON content (`set` comes from JSON.parse, spec 05 §6 step 5), so a JSON round trip is exact. */
function jsonCopy<T>(x: T): T {
  return JSON.parse(JSON.stringify(x)) as T;
}

export interface ModelItem {
  key: string;
  vaultOwner: string;
  item: string;
  type: FactType;
  result: FoldResult;
}

export interface FamilyModel {
  items: ReadonlyMap<string, ModelItem>;
  /** Positive item-authority proof, including accepted history retained until physical erasure.
   * Captured before purge removes facts from the display fold. Does not grant transport permission on its own. */
  acceptedFactIds: ReadonlySet<string>;
  /** Fact ids the model deleted: the UI hides them at once (spec 05 §7). */
  deleted: ReadonlySet<string>;
  /** For each id in `deleted`, the tombstone or purge fact that caused it; erasing waits until that fact settles (spec 05 §7). */
  deletedBy: ReadonlyMap<string, string>;
  devices: ReadonlyMap<string, DeviceBinding>;
  /** Devices bound to no one (contested or unsettled binding), passed through from the ledger (spec 02 §4 rule 6). */
  conflicts: ReadonlySet<string>;
  status: ReadonlyMap<string, FactStatus>;
}

/** Fold the ledger's accepted facts into items and apply tombstones and purges (spec 06 §3–4, 05 §7). Pure. */
export function buildModel(ledger: Ledger): FamilyModel {
  const view = familyViewOf(ledger.record);
  const personOfDevice = (d: string) => ledger.devices.get(d)?.person ?? null;
  const ctxFor = (vaultOwner: string, tierName: TierName): AuthorityContext => ({ family: view, vaultOwner, tierName, personOfDevice });

  const all = [...ledger.facts.values()].sort((a, b) => compareFacts({ l: a.l, id: a.id }, { l: b.l, id: b.id }));
  const groups = new Map<string, LedgerFact[]>();
  const purges: LedgerFact[] = [];
  for (const f of all) {
    if (f.content.type === 'purge') {
      purges.push(f);
      continue;
    }
    // spec 06 §3: facts fold per vault, item and type.
    const key = itemKey(f.vaultOwner, f.content.item, f.content.type);
    const group = groups.get(key);
    if (group) group.push(f);
    else groups.set(key, [f]);
  }

  // spec 06 §4: each fact is judged with its own tier.
  function fold(facts: readonly LedgerFact[]): FoldResult {
    const tierOf = new Map(facts.map((f) => [f.id, f.tierName]));
    const owner = facts[0]!.vaultOwner;
    const inputs: FoldInput[] = facts.map((f) => ({
      id: f.id,
      author: f.author,
      content: f.content.set === undefined ? { ...f.content } : { ...f.content, set: jsonCopy(f.content.set) },
    }));
    return foldItem(inputs, (f, op, s) => authorityFor(ctxFor(owner, tierOf.get(f.id)!))(f, op, s));
  }

  const results = new Map<string, FoldResult>();
  for (const [key, facts] of groups) results.set(key, fold(facts));
  const acceptedFactIds = new Set<string>();
  for (const result of results.values()) for (const id of result.state?.factIds ?? []) acceptedFactIds.add(id);

  // spec 05 §7: a purge drops only old events of a living item. It is refused on a tombstoned item; it applies an id only if
  // the id is a fact of that item in the same vault, is not a tombstone, and sorts strictly before the item's latest accepted
  // create (the re-issue) in (l, id) order; the target's tombstone rule must allow it (spec 06 §4 purge row). So a purge never
  // deletes an item or undoes a deletion.
  const deleted = new Set<string>();
  const deletedBy = new Map<string, string>();
  const purgeRefused = new Map<string, string>();
  const touched = new Set<string>();
  for (const p of purges) {
    const target = p.content.set?.item;
    const ids = p.content.set?.ids;
    if (typeof target !== 'string' || !Array.isArray(ids)) {
      purgeRefused.set(p.id, 'purge-no-target');
      continue;
    }
    let lastReason = 'purge-no-target';
    let appliedAny = false;
    for (const [key, facts] of groups) {
      const f0 = facts[0]!;
      if (f0.vaultOwner !== p.vaultOwner || f0.content.item !== target) continue;
      const state = results.get(key)?.state;
      if (!state) continue;
      if (state.tombstoned) {
        lastReason = 'purge-target-tombstoned';
        continue;
      }
      const d = authorisePurge(ctxFor(p.vaultOwner, p.tierName), { id: p.id, author: p.author, content: p.content }, state);
      if (!d.ok) {
        lastReason = d.reason;
        continue;
      }
      // The re-issue: the latest create the fold accepted (state.factIds is in fold order).
      const byId = new Map(facts.map((f) => [f.id, f]));
      const accepted = state.factIds.map((id) => byId.get(id)!);
      const reissue = [...accepted].reverse().find((f) => f.content.op === 'create');
      // spec 06 §4 purge row: a purge sits in the item's tier, that of its latest accepted create.
      if (reissue && p.tierName !== reissue.tierName) {
        lastReason = 'purge-wrong-tier';
        continue;
      }
      // An authorised purge that names nothing purgeable is refused as such (not as a missing item).
      lastReason = 'purge-nothing-purgeable';
      // Defence in depth (spec 02 §4, 06 §4): facts the ledger reads (bindings, removals, chains, the record) are never
      // purged, whatever authority said.
      if (!reissue || UNPURGEABLE.has(f0.content.type)) continue;
      const candidates = ids.flatMap((id) => {
        const f = typeof id === 'string' ? byId.get(id) : undefined;
        return !f || f.content.op === 'tombstone' || compareFacts({ l: f.l, id: f.id }, { l: reissue.l, id: reissue.id }) >= 0 ? [] : [f];
      });
      if (f0.content.type === 'cal.event' && candidates.length > 0) {
        // 09 §3 permits another guardian to replace an owner's event, but the initial
        // create rule still requires its vault owner. A purge must not erase the only
        // authenticated origin and strand that replacement on this or a cold device.
        // Until the protocol carries durable origin proof, retain the original facts.
        const dropping = new Set(candidates.map((f) => f.id));
        const remaining = facts.filter((f) => !deleted.has(f.id) && !dropping.has(f.id));
        if (!fold(remaining).state?.factIds.includes(reissue.id)) {
          lastReason = 'purge-would-lose-calendar-origin';
          continue;
        }
      }
      for (const f of candidates) {
        deleted.add(f.id);
        // The first purge (in fact order) to drop an id is its cause.
        if (!deletedBy.has(f.id)) deletedBy.set(f.id, p.id);
        touched.add(key);
        appliedAny = true;
      }
    }
    if (!appliedAny) purgeRefused.set(p.id, lastReason);
  }
  for (const key of touched) {
    const remaining = groups.get(key)!.filter((f) => !deleted.has(f.id));
    if (remaining.length > 0) results.set(key, fold(remaining));
    else results.delete(key);
  }

  // spec 05 §7: a tombstone removes the item's other facts; the tombstone itself is kept.
  // The cause is the accepted tombstone: fold appends it last to factIds and accepts nothing after it (spec 06 §3).
  // An id a purge already dropped keeps the purge as its cause.
  for (const [key, r] of results) {
    if (!r.state?.tombstoned) continue;
    const cause = r.state.factIds[r.state.factIds.length - 1]!;
    for (const f of groups.get(key)!) {
      if (f.content.op === 'tombstone') continue;
      deleted.add(f.id);
      if (!deletedBy.has(f.id)) deletedBy.set(f.id, cause);
    }
  }

  const items = new Map<string, ModelItem>();
  for (const [key, result] of [...results.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const f0 = groups.get(key)![0]!;
    items.set(key, { key, vaultOwner: f0.vaultOwner, item: f0.content.item, type: f0.content.type, result });
  }
  // A refused purge is shown in `status` as refused; the ledger's own map is copied, never mutated.
  const status = new Map(ledger.status);
  for (const [id, reason] of purgeRefused) status.set(id, { kind: 'refused', reason });
  for (const purge of purges) if (!purgeRefused.has(purge.id)) acceptedFactIds.add(purge.id);
  return { items, acceptedFactIds, deleted, deletedBy, devices: ledger.devices, conflicts: ledger.conflicts, status };
}
