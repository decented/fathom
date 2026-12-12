import { describe, expect, it } from 'vitest';
import { scenario } from '../../../test/fixtures/scenario';
import { itemId, snapshotOf } from '../../../test/fixtures/views';
import { canDelete, canEdit, canTick, canOf, type ItemRef } from './authority';
import type { DeviceName, PersonName } from '../../../test/fixtures/family';

const PEOPLE: PersonName[] = ['mum', 'dad', 'sam', 'ada'];
const PHONE: Record<PersonName, DeviceName> = { mum: 'mumPhone', dad: 'dadPhone', sam: 'samPhone', ada: 'tabletAda' };

type S = ReturnType<typeof scenario>;
type Seed = (s: S) => void;

const E = itemId(1);
const P = itemId(2);
const T = itemId(3);

function world(seed: Seed): S {
  const s = scenario();
  s.standardFamily();
  seed(s);
  return s;
}

/** The differential check: could `who`'s own device actually get this op folded? Probes the one seeded world with that one extra fact (the world itself is not changed). */
function accepted(s: S, who: PersonName, owner: PersonName, tier: 'own' | 'private' | 'family', type: 'entry' | 'project' | 'todo', item: string, op: 'edit' | 'tombstone' | 'tick'): boolean {
  const set = op === 'edit' ? { title: 'changed', text: 'changed' } : undefined;
  const snap = snapshotOf(s, s.eventsWith(PHONE[who], owner, tier, { type, item, op, ...(set ? { set } : {}) }));
  const state = snap.model.items.get(`${s.fx.people[owner].pubkey}|${item}|${type}`)?.result.state;
  if (!state) return false;
  const ids = new Set(state.factIds);
  const mine = [...snap.ledger.facts.values()].filter((f) => f.author === s.fx.devices[PHONE[who]].pubkey && f.content.op === op && f.content.item === item);
  return mine.some((f) => ids.has(f.id));
}

function check(seed: Seed, owner: PersonName, tier: 'own' | 'private' | 'family', type: 'entry' | 'project' | 'todo', item: string) {
  const s = world(seed);
  const snap = snapshotOf(s);
  const ref: ItemRef = { type, id: item, owner: s.fx.people[owner].pubkey };
  const out = {} as Record<PersonName, { edit: boolean; delete: boolean; tick: boolean }>;
  for (const who of PEOPLE) {
    const viewer = s.fx.people[who].pubkey;
    out[who] = { edit: canEdit(snap, viewer, ref), delete: canDelete(snap, viewer, ref), tick: canTick(snap, viewer, ref) };
    // The helpers must agree with what every receiver would do with a fact from that person's device.
    expect(out[who].edit, `${type} edit by ${who}`).toBe(accepted(s, who, owner, tier, type, item, 'edit'));
    expect(out[who].delete, `${type} delete by ${who}`).toBe(accepted(s, who, owner, tier, type, item, 'tombstone'));
    if (type === 'todo') expect(out[who].tick, `todo tick by ${who}`).toBe(accepted(s, who, owner, tier, type, item, 'tick'));
  }
  return out;
}

const entry = (device: DeviceName, owner: PersonName, tier: 'own' | 'private' | 'family'): Seed => (s) => {
  s.fact(device, owner, tier, { type: 'entry', item: E, op: 'create', set: { date: '2026-10-01', mode: 'write', text: 'hello' } });
};
const project = (device: DeviceName, owner: PersonName, tier: 'own' | 'private' | 'family'): Seed => (s) => {
  s.fact(device, owner, tier, { type: 'project', item: P, op: 'create', set: { title: 'Bridge', owner: s.fx.people[owner].pubkey, status: 'active', deadline: { kind: 'none' } } });
};
const todo = (device: DeviceName, owner: PersonName, tier: 'own' | 'private' | 'family'): Seed => (s) => {
  s.fact(device, owner, tier, { type: 'todo', item: T, op: 'create', set: { title: 'Tidy', owner: s.fx.people[owner].pubkey, deadline: { kind: 'none' } } });
};

describe('authority helpers (spec 06 §4, 07 §6, 08 §2-3)', () => {
  it('an adult entry: only the owner edits or deletes (07 §6)', () => {
    const r = check(entry('mumPhone', 'mum', 'private'), 'mum', 'private', 'entry', E);
    expect(r.mum).toEqual({ edit: true, delete: true, tick: false });
    for (const who of ['dad', 'sam', 'ada'] as const) expect(r[who]).toEqual({ edit: false, delete: false, tick: false });
  });

  it("a shared-with-me adult entry is read-only to others (07 §6)", () => {
    const r = check(entry('mumPhone', 'mum', 'family'), 'mum', 'family', 'entry', E);
    expect(r.dad).toEqual({ edit: false, delete: false, tick: false });
    expect(r.mum.edit).toBe(true);
  });

  it("a child's entry: the child edits, only a guardian deletes, a guardian never edits (07 §6)", () => {
    const r = check(entry('samPhone', 'sam', 'own'), 'sam', 'own', 'entry', E);
    expect(r.sam).toEqual({ edit: true, delete: false, tick: false });
    for (const g of ['mum', 'dad'] as const) expect(r[g]).toEqual({ edit: false, delete: true, tick: false });
    expect(r.ada).toEqual({ edit: false, delete: false, tick: false });
  });

  it("a child's project: the child and any guardian edit, only a guardian deletes (08 §2)", () => {
    const r = check(project('samPhone', 'sam', 'own'), 'sam', 'own', 'project', P);
    expect(r.sam).toEqual({ edit: true, delete: false, tick: false });
    expect(r.mum).toEqual({ edit: true, delete: true, tick: false });
    expect(r.dad).toEqual({ edit: true, delete: true, tick: false });
    expect(r.ada.edit).toBe(false);
  });

  it("an adult's project: the owner only (08 §2)", () => {
    const r = check(project('mumPhone', 'mum', 'private'), 'mum', 'private', 'project', P);
    expect(r.mum).toEqual({ edit: true, delete: true, tick: false });
    expect(r.dad).toEqual({ edit: false, delete: false, tick: false });
  });

  it("a child's own to-do: the child and guardians edit and delete; only the child ticks (08 §3)", () => {
    const r = check(todo('samPhone', 'sam', 'own'), 'sam', 'own', 'todo', T);
    expect(r.sam).toEqual({ edit: true, delete: true, tick: true });
    expect(r.mum).toEqual({ edit: true, delete: true, tick: false });
    expect(r.ada).toEqual({ edit: false, delete: false, tick: false });
  });

  it("a guardian's to-do on a child's list: the child may tick but not edit or delete (08 §3)", () => {
    const r = check(todo('mumPhone', 'sam', 'own'), 'sam', 'own', 'todo', T);
    expect(r.sam).toEqual({ edit: false, delete: false, tick: true });
    expect(r.mum).toEqual({ edit: true, delete: true, tick: false });
    expect(r.dad).toEqual({ edit: true, delete: true, tick: false });
  });

  it("a guardian's re-issue of a child's to-do takes it over (08 §3)", () => {
    const seed: Seed = (s) => {
      todo('samPhone', 'sam', 'own')(s);
      s.fact('mumPhone', 'sam', 'own', { type: 'todo', item: T, op: 'create', set: { title: 'Tidy properly', owner: s.fx.people.sam.pubkey, deadline: { kind: 'none' } } });
    };
    const r = check(seed, 'sam', 'own', 'todo', T);
    expect(r.sam).toEqual({ edit: false, delete: false, tick: true });
    expect(r.mum.edit).toBe(true);
  });

  it("an adult's to-do: the owner edits, deletes and ticks (08 §3)", () => {
    const r = check(todo('mumPhone', 'mum', 'private'), 'mum', 'private', 'todo', T);
    expect(r.mum).toEqual({ edit: true, delete: true, tick: true });
    expect(r.dad).toEqual({ edit: false, delete: false, tick: false });
  });

  it('offers nothing on a deleted or unknown item, and no tick on a non-to-do', () => {
    const s = world((w) => {
      entry('samPhone', 'sam', 'own')(w);
      w.fact('mumPhone', 'sam', 'own', { type: 'entry', item: E, op: 'tombstone' });
    });
    const snap = snapshotOf(s);
    const mum = s.fx.people.mum.pubkey;
    const sam = s.fx.people.sam.pubkey;
    expect(canOf(snap, mum, { type: 'entry', id: E, owner: sam })).toEqual({ edit: false, delete: false, tick: false });
    expect(canOf(snap, mum, { type: 'entry', id: itemId(99), owner: sam })).toEqual({ edit: false, delete: false, tick: false });
    expect(canTick(snap, sam, { type: 'entry', id: E, owner: sam })).toBe(false);
  });

  it('a person outside the family is offered nothing', () => {
    const s = world(entry('mumPhone', 'mum', 'private'));
    const stranger = 'ab'.repeat(32);
    expect(canOf(snapshotOf(s), stranger, { type: 'entry', id: E, owner: s.fx.people.mum.pubkey })).toEqual({ edit: false, delete: false, tick: false });
  });
});
