import { describe, expect, it } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { shuffled } from '../../../../test/shuffle';
import { epochId, tierKey } from '../keys/vault';
import { readFactTags } from '../events/fact-event';
import { buildLedger, type ErasedFact } from './ledger';
import { buildModel, itemKey } from './model';

const ITEM = 'a1'.repeat(16);
const OTHER = 'a2'.repeat(16);
const PURGE = 'a3'.repeat(16);
const AUDIENCE = 'a4'.repeat(16);
const DAD_AUDIENCE = 'a5'.repeat(16);
const fields = (summary: string) => ({ summary, start: { date: '2026-10-18', time: '12:30', tz: 'Europe/London' }, status: 'confirmed', audience: AUDIENCE });

/** Signed facts in explicit test-only audience tiers; production audience key delivery remains out of scope. */
function setup() {
  const s = scenario();
  s.standardFamily();
  s.fx.vaults.mum.tiers.audience = AUDIENCE;
  s.fx.vaults.dad.tiers.audience = DAD_AUDIENCE;
  const audience = (id: string) => id === AUDIENCE ? s.fx.vaults.mum : id === DAD_AUDIENCE ? s.fx.vaults.dad : null;
  const input = (events = s.events, erased: ErasedFact[] = []) => ({
    ...s.input(events), erased,
    keyFor: (tier: string, epoch: string) => {
      const row = audience(tier);
      return row ? epoch === epochId(1, row.root) ? tierKey(row.root, epoch, tier) : null : s.fx.keyFor(tier, epoch);
    },
    tierIndex: (tier: string) => {
      const row = audience(tier);
      return row ? { vaultOwner: row.owner, tierName: 'audience' as const } : s.fx.tierIndex(tier);
    },
  });
  const model = () => buildModel(buildLedger(input()));
  const state = (m: ReturnType<typeof model>) => m.items.get(itemKey(s.fx.people.mum.pubkey, ITEM, 'cal.event'))?.result;
  return { s, input, model, state };
}

function projection(model: ReturnType<typeof buildModel>) {
  return {
    items: [...model.items.values()].map((item) => [item.key, item.result]).sort(([a], [b]) => String(a).localeCompare(String(b))),
    deleted: [...model.deleted].sort(),
    deletedBy: [...model.deletedBy.entries()].sort(),
    status: [...model.status.entries()].sort(),
  };
}

describe('calendar model and authenticated origin retention', () => {
  it('refuses a destructive purge before dropping the sole owner origin of another guardian replacement', () => {
    const { s, model, state, input } = setup();
    const origin = s.fact('mumPhone', 'mum', 'audience', { type: 'cal.event', item: ITEM, op: 'create', set: fields('Original') });
    const edit = s.fact('dadPhone', 'mum', 'audience', { type: 'cal.event', item: ITEM, op: 'edit', set: { summary: 'Intermediate' } });
    const replacement = s.fact('dadPhone', 'mum', 'audience', { type: 'cal.event', item: ITEM, op: 'create', set: fields('Replacement') });
    const purge = s.fact('dadPhone', 'mum', 'audience', { type: 'purge', item: PURGE, op: 'create', set: { item: ITEM, ids: [origin.id, edit.id] } });
    const result = model();
    expect(state(result)?.state).toMatchObject({ fields: fields('Replacement'), factIds: [origin.id, edit.id, replacement.id] });
    expect(result.deleted.size).toBe(0);
    expect(result.deletedBy.size).toBe(0);
    expect(result.status.get(purge.id)).toEqual({ kind: 'refused', reason: 'purge-would-lose-calendar-origin' });
    // Export/restore or cold receipt of every retained fact recomputes the same refusal.
    for (let n = 0; n < 12; n++) expect(projection(buildModel(buildLedger(input(shuffled(s.events, `cal-origin-retained-${n}`)))))).toEqual(projection(result));
  });

  it('owner-authored reissue remains purgeable and a cold rebuild without old events keeps its identity and fields', () => {
    const { s, input, model, state } = setup();
    const origin = s.fact('mumPhone', 'mum', 'audience', { type: 'cal.event', item: ITEM, op: 'create', set: fields('Original') });
    const replacement = s.fact('mumPhone', 'mum', 'audience', { type: 'cal.event', item: ITEM, op: 'create', set: fields('Owner reissue') });
    const purge = s.fact('dadPhone', 'mum', 'audience', { type: 'purge', item: PURGE, op: 'create', set: { item: ITEM, ids: [origin.id, replacement.id] } });
    const result = model();
    expect(result.deleted).toEqual(new Set([origin.id]));
    expect(result.deletedBy.get(origin.id)).toBe(purge.id);
    expect(state(result)?.state).toMatchObject({ item: ITEM, fields: fields('Owner reissue'), factIds: [replacement.id] });
    const original = buildLedger(input()).facts.get(origin.id)!;
    const erased = [{ id: original.id, author: original.author, c: original.counter, l: original.l }];
    const coldEvents = s.events.filter((event) => event.id !== origin.id);
    for (let n = 0; n < 8; n++) {
      const cold = buildModel(buildLedger(input(shuffled(coldEvents, `cal-owner-cold-${n}`), erased)));
      expect(state(cold)?.state).toMatchObject({ item: ITEM, fields: fields('Owner reissue'), factIds: [replacement.id] });
      expect(state(cold)?.refused).toEqual([]);
    }
  });

  it('a cold device missing owner genesis cannot promote a different guardian create, despite an authenticated sequence barrier', () => {
    const { s, input, state } = setup();
    const origin = s.fact('mumPhone', 'mum', 'audience', { type: 'cal.event', item: ITEM, op: 'create', set: fields('Original') });
    const replacement = s.fact('dadPhone', 'mum', 'audience', { type: 'cal.event', item: ITEM, op: 'create', set: fields('Unsupported foreign-only reissue') });
    const warm = buildModel(buildLedger(input()));
    expect(state(warm)?.state?.factIds).toEqual([origin.id, replacement.id]);
    const original = buildLedger(input()).facts.get(origin.id)!;
    const cold = buildModel(buildLedger(input(s.events.filter((event) => event.id !== origin.id), [{ id: original.id, author: original.author, c: original.counter, l: original.l }])));
    expect(state(cold)?.state).toBeNull();
    expect(state(cold)?.refused).toEqual([{ id: replacement.id, reason: 'not-authorised:create' }]);
  });

  it('can purge obsolete edits while keeping owner genesis before a different guardian replacement', () => {
    const { s, model, state } = setup();
    const origin = s.fact('mumPhone', 'mum', 'audience', { type: 'cal.event', item: ITEM, op: 'create', set: fields('Original') });
    const edit = s.fact('dadPhone', 'mum', 'audience', { type: 'cal.event', item: ITEM, op: 'edit', set: { summary: 'Obsolete' } });
    const replacement = s.fact('dadPhone', 'mum', 'audience', { type: 'cal.event', item: ITEM, op: 'create', set: fields('Replacement') });
    s.fact('dadPhone', 'mum', 'audience', { type: 'purge', item: PURGE, op: 'create', set: { item: ITEM, ids: [edit.id] } });
    const result = model();
    expect(result.deleted).toEqual(new Set([edit.id]));
    expect(state(result)?.state?.factIds).toEqual([origin.id, replacement.id]);
    expect(state(result)?.state?.fields.summary).toBe('Replacement');
  });

  it('multiple purges cannot collectively remove the remaining authenticated origin', () => {
    const { s, model, state } = setup();
    const origin = s.fact('mumPhone', 'mum', 'audience', { type: 'cal.event', item: ITEM, op: 'create', set: fields('Original') });
    const secondOrigin = s.fact('mumPhone', 'mum', 'audience', { type: 'cal.event', item: ITEM, op: 'create', set: fields('Owner reissue') });
    const replacement = s.fact('dadPhone', 'mum', 'audience', { type: 'cal.event', item: ITEM, op: 'create', set: fields('Replacement') });
    const first = s.fact('dadPhone', 'mum', 'audience', { type: 'purge', item: PURGE, op: 'create', set: { item: ITEM, ids: [origin.id] } });
    const second = s.fact('dadPhone', 'mum', 'audience', { type: 'purge', item: OTHER, op: 'create', set: { item: ITEM, ids: [secondOrigin.id] } });
    const result = model();
    expect(result.deleted).toEqual(new Set([origin.id]));
    expect(result.deletedBy.get(origin.id)).toBe(first.id);
    expect(result.status.get(second.id)).toEqual({ kind: 'refused', reason: 'purge-would-lose-calendar-origin' });
    expect(state(result)?.state?.factIds).toEqual([secondOrigin.id, replacement.id]);
  });

  it('a child create/tombstone, a nonowner earlier create, and another type cannot supply calendar provenance', () => {
    const { s, input, state, model } = setup();
    const fake = s.fact('dadPhone', 'mum', 'audience', { type: 'cal.event', item: ITEM, op: 'create', set: fields('Forged first create') });
    const child = s.fact('samPhone', 'mum', 'audience', { type: 'cal.event', item: ITEM, op: 'create', set: fields('Child create') });
    const childDelete = s.fact('samPhone', 'mum', 'audience', { type: 'cal.event', item: ITEM, op: 'tombstone' });
    const unrelated = s.fact('dadPhone', 'mum', 'audience', { type: 'cal.override', item: ITEM, op: 'create', set: { event_id: OTHER, recurrence_id: '2026-10-18', status: 'cancelled' } });
    const noOrigin = model();
    expect(state(noOrigin)?.state).toBeNull();
    expect(state(noOrigin)?.refused.map((refusal) => refusal.id)).toEqual([fake.id, child.id, childDelete.id]);
    expect(noOrigin.items.get(itemKey(s.fx.people.mum.pubkey, ITEM, 'cal.override'))?.result.state?.factIds).toEqual([unrelated.id]);
    const origin = s.fact('mumPhone', 'mum', 'audience', { type: 'cal.event', item: ITEM, op: 'create', set: fields('Real owner event') });
    const result = model();
    expect(state(result)?.state?.factIds).toEqual([origin.id]);
    expect(state(result)?.state?.createDevices).toEqual([s.fx.devices.mumPhone.pubkey]);
    for (let n = 0; n < 8; n++) expect(projection(buildModel(buildLedger(input(shuffled(s.events, `cal-auth-${n}`)))))).toEqual(projection(result));
  });

  it('another guardian may create/reissue/cancel one occurrence without changing series or occurrence identity', () => {
    const { s, model } = setup();
    s.fact('mumPhone', 'mum', 'audience', { type: 'cal.event', item: ITEM, op: 'create', set: { ...fields('Series'), rrule: 'FREQ=DAILY;COUNT=5' } });
    const create = s.fact('dadPhone', 'mum', 'audience', { type: 'cal.override', item: OTHER, op: 'create', set: { event_id: ITEM, recurrence_id: '2026-10-19', summary: 'Moved visit' } });
    const replacement = s.fact('dadPhone', 'mum', 'audience', { type: 'cal.override', item: OTHER, op: 'create', set: { event_id: ITEM, recurrence_id: '2026-10-19', status: 'cancelled' } });
    const purge = s.fact('mumPhone', 'mum', 'audience', { type: 'purge', item: PURGE, op: 'create', set: { item: OTHER, ids: [create.id] } });
    const result = model();
    expect(result.deleted).toEqual(new Set([create.id]));
    expect(result.deletedBy.get(create.id)).toBe(purge.id);
    const state = result.items.get(itemKey(s.fx.people.mum.pubkey, OTHER, 'cal.override'))?.result.state;
    expect(state).toMatchObject({ item: OTHER, fields: { event_id: ITEM, recurrence_id: '2026-10-19', status: 'cancelled' }, factIds: [replacement.id] });
    expect(readFactTags(replacement)?.tierId).toBe(AUDIENCE);
  });
});

describe('an event moved to other readers while another device edited it for the first ones', () => {
  const SECOND = 'a6'.repeat(16);
  /** Facts in Mum's two audiences, and a model that reads both. */
  function two() {
    const { s, input } = setup(), tiers = s.fx.vaults.mum.tiers, root = s.fx.vaults.mum.root;
    const write = (device: 'mumPhone' | 'dadPhone', tier: string, content: Parameters<typeof s.fact>[3]) => { tiers.audience = tier; const f = s.fact(device, 'mum', 'audience', content); tiers.audience = AUDIENCE; return f; };
    const model = () => { const base = input(); return buildModel(buildLedger({ ...base,
      keyFor: (tier: string, epoch: string) => tier === SECOND ? (epoch === epochId(1, root) ? tierKey(root, epoch, tier) : null) : base.keyFor(tier, epoch),
      tierIndex: (tier: string) => tier === SECOND ? base.tierIndex(AUDIENCE) : base.tierIndex(tier) })); };
    return { mum: s.fx.people.mum.pubkey, write, model };
  }

  it.each(['cal.event', 'cal.override', 'cal.calendar'] as const)('%s: keeps the text its present audience has', (type) => {
    const { mum, write, model } = two();
    const set = type === 'cal.event' ? fields('As moved') : type === 'cal.override' ? { event_id: OTHER, recurrence_id: '2026-10-19', summary: 'As moved' } : { name: 'As moved', audience: AUDIENCE };
    const text = type === 'cal.calendar' ? 'name' : 'summary', moved = 'audience' in set ? { ...set, audience: SECOND } : set;
    write('mumPhone', AUDIENCE, { type, item: ITEM, op: 'create', set });
    const reissue = write('mumPhone', SECOND, { type, item: ITEM, op: 'create', set: moved }), late = write('mumPhone', AUDIENCE, { type, item: ITEM, op: 'edit', set: { [text]: 'For the first readers' } });
    const m = model(), state = m.items.get(itemKey(mum, ITEM, type))?.result.state;
    // Both count, so what follows is about the text alone.
    expect([m.acceptedFactIds.has(reissue.id), m.acceptedFactIds.has(late.id), typeof state?.fields[text]]).toEqual([true, true, 'string']);
    expect(state?.fields[text]).toBe('As moved');
  });

  it('shows an event another guardian issued again for the other audience, though only its owner\'s first `create` lets that count', () => {
    const { mum, write, model } = two();
    write('mumPhone', AUDIENCE, { type: 'cal.event', item: ITEM, op: 'create', set: fields('First') });
    const again = write('dadPhone', SECOND, { type: 'cal.event', item: ITEM, op: 'create', set: { ...fields('Again'), audience: SECOND } });
    write('mumPhone', AUDIENCE, { type: 'cal.event', item: ITEM, op: 'edit', set: { summary: 'For the first readers' } });
    expect(model().items.get(itemKey(mum, ITEM, 'cal.event'))?.result).toMatchObject({ refused: [], held: [], state: { fields: { summary: 'Again', audience: SECOND }, factIds: [again.id] } });
  });
});
