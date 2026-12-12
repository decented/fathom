import { describe, expect, it } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { shuffled } from '../../../../test/shuffle';
import { newDeviceKey } from '../events/fact-event';
import { deviceItemId } from '../facts/fields';
import { insecureSeededRng } from '../ports';
import { buildLedger } from './ledger';
import { buildModel, itemKey } from './model';

const ITEM = '20'.repeat(16);
const OTHER = '21'.repeat(16);

/** The reason a purge was refused, read from the model's status overlay; undefined if it was not refused. */
function refusedReason(model: ReturnType<typeof buildModel>, id: string): string | undefined {
  const st = model.status.get(id);
  return st?.kind === 'refused' ? st.reason : undefined;
}

function project(model: ReturnType<typeof buildModel>) {
  return {
    items: [...model.items.values()].map((i) => ({ key: i.key, state: i.result.state, held: i.result.held, refused: i.result.refused, ignored: i.result.ignored })).sort((a, b) => (a.key < b.key ? -1 : 1)),
    deleted: [...model.deleted].sort(),
    acceptedFactIds: [...model.acceptedFactIds].sort(),
    refused: [...model.status.entries()].flatMap(([id, st]) => (st.kind === 'refused' ? [[id, st.reason]] : [])).sort(),
    status: [...model.status.entries()].map(([id, st]) => [id, JSON.stringify(st)]).sort(),
  };
}

describe('buildModel', () => {
  it('folds per vault, item and type: a forged create of another type is a separate item', () => {
    const s = scenario();
    s.standardFamily();
    s.fact('mumPhone', 'sam', 'own', { type: 'todo', item: ITEM, op: 'create', set: { owner: s.fx.people.sam.pubkey, deadline: { kind: 'none' }, title: 'Tidy room' } });
    s.fact('samPhone', 'sam', 'own', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'junk' } });
    s.fact('mumPhone', 'sam', 'own', { type: 'todo', item: ITEM, op: 'edit', set: { title: 'Tidy room now' } });
    const m = buildModel(buildLedger(s.input()));
    const sam = s.fx.people.sam.pubkey;
    expect(m.items.get(itemKey(sam, ITEM, 'todo'))?.result.state?.fields.title).toBe('Tidy room now');
    const todo = m.items.get(itemKey(sam, ITEM, 'todo'))!;
    const entry = m.items.get(itemKey(sam, ITEM, 'entry'))!;
    expect(todo.result.state?.factIds.length).toBe(2);
    expect(todo.result.state?.fields.text).toBeUndefined();
    expect(entry.result.state?.fields).toEqual({ date: '2026-01-01', mode: 'write', text: 'junk' });
    expect(entry.result.state?.factIds.length).toBe(1);
    for (const i of [todo, entry]) {
      expect(i.result.held).toEqual([]);
      expect(i.result.refused).toEqual([]);
      expect(i.result.ignored).toEqual([]);
    }
  });

  it('judges each fact with its own tier', () => {
    const s = scenario();
    s.standardFamily();
    // adult.nudge is allowed in an adult's private tier only: the family-tier edit is refused, the private-tier facts are not.
    const mum = s.fx.people.mum.pubkey;
    const c = s.fact('mumPhone', 'mum', 'private', { type: 'adult.nudge', item: ITEM, op: 'create', set: { text: 'a' } });
    const bad = s.fact('mumPhone', 'mum', 'family', { type: 'adult.nudge', item: ITEM, op: 'edit', set: { text: 'b' } });
    const good = s.fact('mumPhone', 'mum', 'private', { type: 'adult.nudge', item: ITEM, op: 'edit', set: { extra: 'c' } });
    const m = buildModel(buildLedger(s.input()));
    const r = m.items.get(itemKey(mum, ITEM, 'adult.nudge'))!.result;
    expect(r.refused).toEqual([{ id: bad.id, reason: 'wrong-tier' }]);
    expect(r.state?.fields).toEqual({ text: 'a', extra: 'c' });
    expect(r.state?.factIds).toEqual([c.id, good.id]);
    expect(m.acceptedFactIds.has(c.id)).toBe(true);
    expect(m.acceptedFactIds.has(good.id)).toBe(true);
    expect(m.acceptedFactIds.has(bad.id)).toBe(false);
  });

  it('a tombstone deletes the item\'s other facts and keeps the tombstone', () => {
    const s = scenario();
    s.standardFamily();
    const c = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'x' } });
    const t = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM, op: 'tombstone' });
    const m = buildModel(buildLedger(s.input()));
    expect(m.deleted.has(c.id)).toBe(true);
    expect(m.deleted.has(t.id)).toBe(false);
    expect(m.acceptedFactIds.has(c.id)).toBe(true);
    expect(m.acceptedFactIds.has(t.id)).toBe(true);
  });

  it('retained authority proof excludes held edits and facts ignored after a tombstone', () => {
    const s = scenario();
    s.standardFamily();
    const held = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: OTHER, op: 'edit', set: { text: 'No create yet' } });
    const create = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'Original' } });
    const tombstone = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM, op: 'tombstone' });
    const ignored = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM, op: 'edit', set: { text: 'After deletion' } });
    const m = buildModel(buildLedger(s.input()));
    expect(m.acceptedFactIds.has(create.id)).toBe(true);
    expect(m.acceptedFactIds.has(tombstone.id)).toBe(true);
    expect(m.acceptedFactIds.has(held.id)).toBe(false);
    expect(m.acceptedFactIds.has(ignored.id)).toBe(false);
  });

  it('purge only removes ids of its own target', () => {
    const s = scenario();
    s.standardFamily();
    const old = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'old' } });
    s.fact('mumPhone', 'mum', 'family', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'moved' } });
    const other = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: OTHER, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'other' } });
    const purge = s.fact('mumPhone', 'mum', 'family', { type: 'purge', item: '22'.repeat(16), op: 'create', set: { item: ITEM, ids: [old.id, other.id] } });
    const m = buildModel(buildLedger(s.input()));
    expect(m.deleted.has(old.id)).toBe(true);
    expect(m.deleted.has(other.id)).toBe(false);
    expect(m.items.get(itemKey(s.fx.people.mum.pubkey, ITEM, 'entry'))?.result.state?.fields.text).toBe('moved');
    expect(m.acceptedFactIds.has(old.id)).toBe(true); // retained ciphertext remains positively authorized before physical erasure
    expect(m.acceptedFactIds.has(purge.id)).toBe(true);
  });

  it('a child cannot purge a guardian-only item', () => {
    const s = scenario();
    s.standardFamily();
    const pol = s.fact('mumPhone', 'sam', 'own', { type: 'child.policy', item: ITEM, op: 'create', set: { ai_enabled: false } });
    const p = s.fact('samPhone', 'sam', 'own', { type: 'purge', item: '23'.repeat(16), op: 'create', set: { item: ITEM, ids: [pol.id] } });
    const m = buildModel(buildLedger(s.input()));
    expect(m.deleted.has(pol.id)).toBe(false);
    expect(refusedReason(m, p.id)).toBeDefined();
  });

  it('shows a refused purge in status as refused with its reason, leaving the ledger status unchanged', () => {
    const s = scenario();
    s.standardFamily();
    const c = s.fact('samPhone', 'sam', 'own', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'x' } });
    const t = s.fact('mumPhone', 'sam', 'own', { type: 'entry', item: ITEM, op: 'tombstone' });
    const p = s.fact('samPhone', 'sam', 'own', { type: 'purge', item: '2a'.repeat(16), op: 'create', set: { item: ITEM, ids: [t.id, c.id] } });
    const ledger = buildLedger(s.input());
    const before = JSON.stringify([...ledger.status.entries()]);
    const ledgerStatus = ledger.status.get(p.id);
    const m = buildModel(ledger);
    expect(m.status.get(p.id)).toEqual({ kind: 'refused', reason: 'purge-target-tombstoned' });
    expect(m.status).not.toBe(ledger.status);
    expect(ledger.status.get(p.id)).toEqual(ledgerStatus);
    expect(ledgerStatus).not.toEqual({ kind: 'refused', reason: 'purge-target-tombstoned' });
    expect(JSON.stringify([...ledger.status.entries()])).toBe(before);
  });

  it('same events in any order give the same model', () => {
    const s = scenario();
    s.standardFamily();
    s.fact('mumPhone', 'sam', 'own', { type: 'todo', item: ITEM, op: 'create', set: { owner: s.fx.people.sam.pubkey, deadline: { kind: 'none' }, title: 'a' } });
    s.fact('samPhone', 'sam', 'own', { type: 'todo', item: ITEM, op: 'tick' });
    s.fact('samPhone', 'sam', 'own', { type: 'entry', item: OTHER, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'b' } });
    s.batch('samPhone');
    const a = project(buildModel(buildLedger(s.input())));
    const b = project(buildModel(buildLedger(s.input([...s.events].reverse()))));
    expect(b).toEqual(a);
  });

  it('model state never shares objects with the ledger', () => {
    const s = scenario();
    s.standardFamily();
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'x', tags: ['a'] } });
    const ledger = buildLedger(s.input());
    const m = buildModel(ledger);
    const tags = m.items.get(itemKey(s.fx.people.mum.pubkey, ITEM, 'entry'))!.result.state!.fields.tags as string[];
    tags.push('mutated');
    const fresh = buildModel(ledger);
    expect(fresh.items.get(itemKey(s.fx.people.mum.pubkey, ITEM, 'entry'))!.result.state!.fields.tags).toEqual(['a']);
  });

  it('shuffled events give identical items, deleted, refused purges and statuses (including tombstone and purge)', () => {
    const s = scenario();
    s.standardFamily();
    const c = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'old' } });
    s.fact('mumPhone', 'mum', 'family', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'moved' } });
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: OTHER, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'gone' } });
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: OTHER, op: 'tombstone' });
    s.fact('mumPhone', 'mum', 'family', { type: 'purge', item: '24'.repeat(16), op: 'create', set: { item: ITEM, ids: [c.id] } });
    const pol = s.fact('mumPhone', 'sam', 'own', { type: 'child.policy', item: '25'.repeat(16), op: 'create', set: { ai_enabled: false } });
    s.fact('samPhone', 'sam', 'own', { type: 'purge', item: '26'.repeat(16), op: 'create', set: { item: '25'.repeat(16), ids: [pol.id] } });
    s.batch('mumPhone');
    s.batch('samPhone');
    const base = project(buildModel(buildLedger(s.input())));
    expect(base.deleted).toContain(c.id);
    expect(base.refused.length).toBe(1);
    for (let round = 0; round < 8; round++) {
      expect(project(buildModel(buildLedger(s.input(shuffled(s.events, `model-shuffle-${round}`)))))).toEqual(base);
    }
  });

  it('passes the ledger\'s conflicts, devices and statuses through', () => {
    const extra = newDeviceKey(insecureSeededRng('model-contested'));
    const s = scenario({ contested: { key: extra, owner: 'mum' } });
    s.standardFamily();
    const create = (by: 'mumPhone' | 'dadPhone', owner: 'mum' | 'dad') =>
      s.fact(by, owner, 'family', { type: 'device', item: deviceItemId(extra.pubkey), op: 'create', set: { device: extra.pubkey, label: 'Shared', platform: 'web' } });
    create('mumPhone', 'mum');
    create('dadPhone', 'dad');
    const parked = s.fact(extra, 'dad', 'private', { type: 'entry', item: '27'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'theirs' } });
    const ledger = buildLedger(s.input());
    const m = buildModel(ledger);
    expect(m.conflicts.has(extra.pubkey)).toBe(true);
    expect(m.conflicts).toBe(ledger.conflicts);
    expect(m.devices.has(extra.pubkey)).toBe(false);
    expect(m.devices.get(s.fx.devices.samPhone.pubkey)?.person).toBe(s.fx.people.sam.pubkey);
    expect(m.status.get(parked.id)).toEqual({ kind: 'parked', reason: 'binding-conflict' });
    expect(m.items.has(itemKey(s.fx.people.dad.pubkey, '27'.repeat(16), 'entry'))).toBe(false);
  });

  it('a purge never reaches the same item id in another vault', () => {
    const s = scenario();
    s.standardFamily();
    const mumOld = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'old' } });
    const samOld = s.fact('samPhone', 'sam', 'own', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'sam old' } });
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'new' } });
    s.fact('samPhone', 'sam', 'own', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'sam new' } });
    const p = s.fact('mumPhone', 'mum', 'private', { type: 'purge', item: '22'.repeat(16), op: 'create', set: { item: ITEM, ids: [mumOld.id, samOld.id] } });
    const m = buildModel(buildLedger(s.input()));
    expect(m.deleted.has(mumOld.id)).toBe(true);
    expect(m.deleted.has(samOld.id)).toBe(false);
    expect(refusedReason(m, p.id)).toBeUndefined();
    expect(m.items.get(itemKey(s.fx.people.sam.pubkey, ITEM, 'entry'))?.result.state?.factIds.length).toBe(2);
  });

  it('a purge cannot undo a tombstone: the item stays deleted and the tombstone id is not in deleted', () => {
    const s = scenario();
    s.standardFamily();
    const c = s.fact('samPhone', 'sam', 'own', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'x' } });
    const t = s.fact('mumPhone', 'sam', 'own', { type: 'entry', item: ITEM, op: 'tombstone' });
    const p = s.fact('samPhone', 'sam', 'own', { type: 'purge', item: '28'.repeat(16), op: 'create', set: { item: ITEM, ids: [t.id, c.id] } });
    const m = buildModel(buildLedger(s.input()));
    const item = m.items.get(itemKey(s.fx.people.sam.pubkey, ITEM, 'entry'));
    expect(item?.result.state?.tombstoned).toBe(true);
    expect(m.deleted.has(t.id)).toBe(false);
    expect(refusedReason(m, p.id)).toBe('purge-target-tombstoned');
  });

  it('a child cannot erase its own entry by purging the create and edits', () => {
    const s = scenario();
    s.standardFamily();
    const c = s.fact('samPhone', 'sam', 'own', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'v1' } });
    const e = s.fact('samPhone', 'sam', 'own', { type: 'entry', item: ITEM, op: 'edit', set: { text: 'v2' } });
    const p = s.fact('samPhone', 'sam', 'own', { type: 'purge', item: '29'.repeat(16), op: 'create', set: { item: ITEM, ids: [c.id, e.id] } });
    const m = buildModel(buildLedger(s.input()));
    expect(m.deleted.size).toBe(0);
    expect(refusedReason(m, p.id)).toBeDefined();
    const item = m.items.get(itemKey(s.fx.people.sam.pubkey, ITEM, 'entry'));
    expect(item?.result.state?.fields.text).toBe('v2');
    expect(item?.result.state?.factIds).toEqual([c.id, e.id]);
  });

  it('a re-issue purge drops the old create and edit, keeps the new content, and ignores the re-issue itself', () => {
    const s = scenario();
    s.standardFamily();
    const c1 = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'old' } });
    const e1 = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM, op: 'edit', set: { more: 'old edit' } });
    const c2 = s.fact('mumPhone', 'mum', 'family', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'new' } });
    const p = s.fact('mumPhone', 'mum', 'family', { type: 'purge', item: '2a'.repeat(16), op: 'create', set: { item: ITEM, ids: [c1.id, e1.id, c2.id] } });
    const m = buildModel(buildLedger(s.input()));
    expect([...m.deleted].sort()).toEqual([c1.id, e1.id].sort());
    expect(refusedReason(m, p.id)).toBeUndefined();
    const state = m.items.get(itemKey(s.fx.people.mum.pubkey, ITEM, 'entry'))?.result.state;
    expect(state?.fields).toEqual({ date: '2026-01-01', mode: 'write', text: 'new' });
    expect(state?.factIds).toEqual([c2.id]);
  });

  it('a purge never applies a tombstone id, even a refused one before the re-issue', () => {
    const s = scenario();
    s.standardFamily();
    const c1 = s.fact('samPhone', 'sam', 'own', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'v1' } });
    // A child cannot tombstone its own entry (guardian-only), so this is refused and the item lives on.
    const t = s.fact('samPhone', 'sam', 'own', { type: 'entry', item: ITEM, op: 'tombstone' });
    s.fact('samPhone', 'sam', 'own', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'v2' } });
    // A guardian purges (a child has no tombstone authority on its own entry, spec 06 §4).
    s.fact('mumPhone', 'sam', 'own', { type: 'purge', item: '2b'.repeat(16), op: 'create', set: { item: ITEM, ids: [t.id, c1.id] } });
    const m = buildModel(buildLedger(s.input()));
    const r = m.items.get(itemKey(s.fx.people.sam.pubkey, ITEM, 'entry'))!.result;
    expect(r.state?.tombstoned).toBe(false);
    expect(m.deleted.has(t.id)).toBe(false);
    expect(m.deleted.has(c1.id)).toBe(true);
  });

  describe('a purge needs tombstone authority on its item (spec 06 §4 purge row)', () => {
    it('P2: a re-issued device item cannot be purged, so a removal stays', () => {
      const tab = newDeviceKey(insecureSeededRng('model-purge-tab'));
      const old = newDeviceKey(insecureSeededRng('model-purge-old'));
      const s = scenario({ mumTab: { key: tab, owner: 'mum' }, mumOld: { key: old, owner: 'mum' } });
      s.standardFamily();
      s.bindChild('mumPhone', tab);
      s.bindChild('mumPhone', old);
      s.batch('mumPhone');
      const rem = s.removeByDevice('mumPhone', old, '0');
      s.batch('mumPhone');
      expect(buildLedger(s.input()).devices.get(old.pubkey)?.cut).toBe('0');
      // Mum's tablet re-issues the old device's item (a replace the device edit rule allows) and purges the removal version.
      s.fact(tab, 'mum', 'family', { type: 'device', item: deviceItemId(old.pubkey), op: 'create', set: { device: old.pubkey, label: 'Old', platform: 'web' } });
      const purge = s.fact(tab, 'mum', 'family', { type: 'purge', item: '2c'.repeat(16), op: 'create', set: { item: deviceItemId(old.pubkey), ids: [rem.id] } });
      s.batch(tab);
      const m = buildModel(buildLedger(s.input()));
      expect(m.deleted.has(rem.id)).toBe(false);
      expect(refusedReason(m, purge.id)).toBe('op-not-allowed:tombstone');
      // Dropping whatever the model deleted (as receivers do) leaves the cut in place.
      const after = buildLedger(s.input(s.events.filter((e) => !m.deleted.has(e.id))));
      expect(after.devices.get(old.pubkey)?.cut).toBe('0');
    });

    it('a family fact cannot be purged', () => {
      const s = scenario();
      s.standardFamily();
      const FAM = '2d'.repeat(16);
      const c1 = s.fact('mumPhone', 'mum', 'family', { type: 'family', item: FAM, op: 'create', set: { record: s.fx.recordEvents[0] } });
      s.fact('mumPhone', 'mum', 'family', { type: 'family', item: FAM, op: 'create', set: { record: s.fx.recordEvents[1] } });
      const p = s.fact('mumPhone', 'mum', 'family', { type: 'purge', item: '2e'.repeat(16), op: 'create', set: { item: FAM, ids: [c1.id] } });
      const m = buildModel(buildLedger(s.input()));
      expect(m.deleted.has(c1.id)).toBe(false);
      expect(refusedReason(m, p.id)).toBe('op-not-allowed:tombstone');
    });

    it('a child cannot purge their own re-issued entry; a guardian can purge its old ids', () => {
      const build = (by: 'samPhone' | 'mumPhone') => {
        const s = scenario();
        s.standardFamily();
        const c1 = s.fact('samPhone', 'sam', 'own', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'v1' } });
        const c2 = s.fact('samPhone', 'sam', 'own', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'v2' } });
        const p = s.fact(by, 'sam', 'own', { type: 'purge', item: '2f'.repeat(16), op: 'create', set: { item: ITEM, ids: [c1.id] } });
        return { m: buildModel(buildLedger(s.input())), c1, c2, p, sam: s.fx.people.sam.pubkey };
      };
      const child = build('samPhone');
      expect(child.m.deleted.has(child.c1.id)).toBe(false);
      expect(refusedReason(child.m, child.p.id)).toBe('not-authorised:tombstone');
      const guardian = build('mumPhone');
      expect(guardian.m.deleted.has(guardian.c1.id)).toBe(true);
      expect(refusedReason(guardian.m, guardian.p.id)).toBeUndefined();
      expect(guardian.m.items.get(itemKey(guardian.sam, ITEM, 'entry'))?.result.state?.factIds).toEqual([guardian.c2.id]);
    });
  });

  describe('purge tier and reasons (spec 06 §4 purge row)', () => {
    it('a purge outside the tier of the item\'s latest create is refused as purge-wrong-tier', () => {
      const s = scenario();
      s.standardFamily();
      const c1 = s.fact('mumPhone', 'mum', 'family', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'old' } });
      s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'now private' } });
      // Written in the family tier, it would show the private item's id and old ids to the whole family.
      const p = s.fact('mumPhone', 'mum', 'family', { type: 'purge', item: '30'.repeat(16), op: 'create', set: { item: ITEM, ids: [c1.id] } });
      const m = buildModel(buildLedger(s.input()));
      expect(m.deleted.has(c1.id)).toBe(false);
      expect(refusedReason(m, p.id)).toBe('purge-wrong-tier');
    });

    it('an authorised purge naming nothing purgeable is purge-nothing-purgeable; one naming no item is purge-no-target', () => {
      const s = scenario();
      s.standardFamily();
      const c1 = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'only' } });
      // The only create is the latest one, so nothing sorts before it.
      const p = s.fact('mumPhone', 'mum', 'private', { type: 'purge', item: '31'.repeat(16), op: 'create', set: { item: ITEM, ids: [c1.id, 'ee'.repeat(32)] } });
      const none = s.fact('mumPhone', 'mum', 'private', { type: 'purge', item: '32'.repeat(16), op: 'create', set: { item: OTHER, ids: [c1.id] } });
      const m = buildModel(buildLedger(s.input()));
      expect(m.deleted.size).toBe(0);
      expect(refusedReason(m, p.id)).toBe('purge-nothing-purgeable');
      expect(refusedReason(m, none.id)).toBe('purge-no-target');
    });
  });

  it('P5: raw events to ledger to model give one result in any order, with device removals, rules 3 and 5, and purges (M8)', () => {
    const tab = newDeviceKey(insecureSeededRng('model-p5-tab'));
    const s = scenario({ mumTab: { key: tab, owner: 'mum' } });
    s.standardFamily();
    s.bindChild('mumPhone', tab);
    s.fact('samPhone', 'sam', 'own', { type: 'entry', item: '40'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'a' } });
    s.batch('samPhone');
    const lost = s.fact('samPhone', 'sam', 'own', { type: 'entry', item: '41'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'b' } });
    s.batch('mumPhone');
    const sb = buildLedger(s.input()).chainFor(s.fx.devices.samPhone.pubkey, s.fx.people.sam.pubkey)[0]!;
    s.removeByDevice('mumPhone', 'samPhone', `1:${sb.eventId}`);
    s.batch('mumPhone');
    // Mum's phone and tablet remove each other: both are rule-3 candidates; the tablet's is void by rule 5 (the phone bound it).
    s.removeByDevice(tab, 'mumPhone', '0');
    s.batch(tab);
    s.removeByDevice('mumPhone', tab, '0');
    s.batch('mumPhone');
    const c1 = s.fact('dadPhone', 'dad', 'private', { type: 'todo', item: '42'.repeat(16), op: 'create', set: { owner: s.fx.people.dad.pubkey, deadline: { kind: 'none' }, title: 'x' } });
    s.fact('dadPhone', 'dad', 'private', { type: 'todo', item: '42'.repeat(16), op: 'create', set: { owner: s.fx.people.dad.pubkey, deadline: { kind: 'none' }, title: 'y' } });
    s.fact('dadPhone', 'dad', 'private', { type: 'purge', item: '43'.repeat(16), op: 'create', set: { item: '42'.repeat(16), ids: [c1.id] } });
    const snap = (events: typeof s.events) => {
      const l = buildLedger(s.input(events));
      const m = buildModel(l);
      return JSON.stringify({
        devices: [...l.devices.entries()].sort(),
        conflicts: [...l.conflicts].sort(),
        status: [...l.status.entries()].sort(),
        items: [...m.items.entries()].map(([k, i]) => [k, i.result]).sort(),
        deleted: [...m.deleted].sort(),
        modelStatus: [...m.status.entries()].sort(),
      });
    };
    // Positive control: the scenario really has the removals, the rule-3 pair and the purge in it.
    const l = buildLedger(s.input());
    const m = buildModel(l);
    expect(l.devices.get(s.fx.devices.samPhone.pubkey)?.cut).toBe(`1:${sb.eventId}`);
    expect(l.status.get(lost.id)).toEqual({ kind: 'beyond-cut' });
    expect(l.devices.get(s.fx.devices.mumPhone.pubkey)?.cut).toBeNull();
    expect(l.devices.get(tab.pubkey)?.cut).toBe('0');
    expect(m.deleted.has(c1.id)).toBe(true);
    const base = snap(s.events);
    for (let i = 0; i < 12; i++) expect(snap(shuffled(s.events, `model-p5-${i}`))).toBe(base);
  }, 60_000);
});
