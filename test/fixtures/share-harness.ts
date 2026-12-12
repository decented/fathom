import { scenario } from './scenario';
import { snapshotOf } from './views';
import { itemKey, type FactType, type LedgerFact, type SaveRequest, type Snapshot } from '../../src/lib/core';
import { authorityFor, type AuthorityContext } from '../../src/lib/core/facts/authority';
import { foldItem } from '../../src/lib/core/facts/fold';
import type { CalendarAccess } from '../../src/lib/views/calendar';
import type { SharePort } from '../../src/lib/ui/calendar/community/share-port';

export const MINE = 'a1'.repeat(16), DADS = 'a2'.repeat(16);

/** A family with two guardians (Mum is the viewer), one child and real fact folding under the real calendar authority; only the transport is a stand-in. */
export function harness() {
  const s = scenario();
  s.standardFamily();
  const base = snapshotOf(s);
  const mum = s.fx.people.mum.pubkey, dad = s.fx.people.dad.pubkey, sam = s.fx.people.sam.pubkey;
  const devices: Record<string, string> = { [s.fx.devices.mumPhone.pubkey]: mum, [s.fx.devices.dadPhone.pubkey]: dad };
  const record = { ...base.ledger.record, vaults: base.ledger.record.vaults.map((v) => (v.pubkey === mum ? { ...v, tiers: { ...v.tiers, [`a:${MINE}`]: MINE } } : v.pubkey === dad ? { ...v, tiers: { ...v.tiers, [`a:${DADS}`]: DADS } } : v)) };
  let snap: Snapshot = { ...base, records: [record], ledger: { ...base.ledger, record } };
  const family = { managing: mum, guardians: new Set([mum, dad]), children: new Set([sam]) };
  const authority = (owner: string): AuthorityContext => ({ family, vaultOwner: owner, tierName: 'audience', personOfDevice: (d) => devices[d] ?? null });
  let sequence = 100;
  /** One accepted fact, folded by the real rules: an unauthorised one changes nothing. */
  function add(owner: string, device: 'mumPhone' | 'dadPhone', type: FactType, item: string, op: 'create' | 'edit' | 'tombstone', set?: Record<string, unknown>): void {
    const tierId = owner === mum ? MINE : DADS;
    const fact: LedgerFact = { id: (++sequence).toString(16).padStart(64, '0'), author: s.fx.devices[device].pubkey, vaultOwner: owner, tierName: 'audience', tierId, epochId: '1:00000000', counter: sequence, l: String(sequence), createdAt: 1, batchN: null, content: { v: 1, l: String(sequence), type, item, op, ...(set ? { set } : {}) } };
    const facts = [...snap.ledger.facts.values()].filter((f) => f.vaultOwner === owner && f.content.type === type && f.content.item === item).concat(fact);
    const result = foldItem(facts, authorityFor(authority(owner)));
    snap = { ...snap, ledger: { ...snap.ledger, facts: new Map([...snap.ledger.facts, [fact.id, fact]]) }, model: { ...snap.model, items: new Map([...snap.model.items, [itemKey(owner, item, type), { key: itemKey(owner, item, type), vaultOwner: owner, item, type, result }]]) } };
  }
  const access: CalendarAccess = { canReadAudience: () => true, audienceMembers: (q) => [q.owner, mum, dad, sam] };
  const state = { held: false, saves: 0, refuse: false };
  const port: SharePort = {
    viewer: mum,
    snapshot: () => snap,
    access: () => access,
    held: () => state.held,
    async save(requests: SaveRequest[], options) {
      if (state.refuse) return { ok: false, reason: 'refused', detail: 'stale-item' };
      for (const expected of options.expectedItems ?? []) {
        const actual = snap.model.items.get(itemKey(expected.vaultOwner, expected.item, expected.type))?.result.state?.factIds ?? null;
        if (JSON.stringify(actual === null ? null : [...actual].sort()) !== JSON.stringify(expected.factIds === null ? null : [...expected.factIds].sort())) return { ok: false, reason: 'refused', detail: 'stale-item' };
      }
      state.saves++;
      for (const r of requests) add(r.vaultOwner, r.vaultOwner === mum ? 'mumPhone' : 'dadPhone', r.content.type, r.content.item, r.content.op as 'create', r.content.set);
      return { ok: true, events: [], snapshot: snap };
    },
  };
  return { mum, dad, sam, add, port, state, snap: () => snap, access };
}

export type Harness = ReturnType<typeof harness>;
