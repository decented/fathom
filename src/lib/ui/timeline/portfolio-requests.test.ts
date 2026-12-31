import { describe, expect, it } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { itemId, snapshotOf } from '../../../../test/fixtures/views';
import { validateFactFields } from '../../core/facts/fields';
import { portfolioChoices, portfolioDetail } from '../../views/portfolio';
import { deletePortfolioRequest, editPortfolioRequests, newPortfolioRequest, type PortfolioValues, valuesOf } from './portfolio-requests';

const A = itemId(1);
const B = itemId(2);
const C = itemId(3);
const base: PortfolioValues = { title: ' Autumn ', dateFrom: '2026-09-01', dateTo: '2026-10-31', items: [A, B, A], overall: '', itemNotes: {}, includePhotos: {} };

function world() {
  const s = scenario();
  s.standardFamily();
  return { s, mum: s.fx.people.mum.pubkey, sam: s.fx.people.sam.pubkey };
}
const accepted = (c: { set?: Record<string, unknown>; op: string }, owner: string, child = false): boolean =>
  validateFactFields({ v: 1, l: '1', type: 'portfolio', item: itemId(7), op: c.op as 'create', ...(c.set ? { set: c.set } : {}) }, { owner, child }, 1_700_000_000);

describe('portfolio requests (spec 10 §3)', () => {
  it('a new portfolio carries only what is set: trimmed title, each item once, no empty notes, no photo switches that are off', () => {
    const { s, mum } = world();
    const r = newPortfolioRequest(snapshotOf(s), mum, itemId(7), { ...base, itemNotes: { [A]: ' ', [C]: 'stray' }, includePhotos: { [A]: false, [C]: true } });
    expect(r).toMatchObject({ vaultOwner: mum, tierName: 'private', content: { type: 'portfolio', item: itemId(7), op: 'create' } });
    expect(r.content.set).toEqual({ title: 'Autumn', date_from: '2026-09-01', date_to: '2026-10-31', items: [A, B] });
    expect(accepted(r.content, mum)).toBe(true);
  });

  it('keeps notes and photo switches for items in the list, and the fact passes the shape', () => {
    const { s, mum } = world();
    const r = newPortfolioRequest(snapshotOf(s), mum, itemId(7), { ...base, overall: 'Well done', itemNotes: { [B]: 'Good', [C]: 'stray' }, includePhotos: { [A]: true, [C]: true } });
    expect(r.content.set).toMatchObject({ notes: { overall: 'Well done', items: { [B]: 'Good' } }, include_media: { [A]: true } });
    expect(accepted(r.content, mum)).toBe(true);
  });

  it('a child\'s portfolio sits in their own tier', () => {
    const { s, sam } = world();
    expect(newPortfolioRequest(snapshotOf(s), sam, itemId(7), base).tierName).toBe('own');
  });

  it('an edit sends only what changed, clears with null, and is accepted by the shape', () => {
    const { s, mum } = world();
    const first = newPortfolioRequest(snapshotOf(s), mum, itemId(7), { ...base, overall: 'x', itemNotes: { [B]: 'n' }, includePhotos: { [A]: true } });
    s.fact('mumPhone', 'mum', 'private', first.content as never);
    const snap = snapshotOf(s);
    const was = valuesOf(portfolioDetail(snap, mum, itemId(7), mum)!);
    expect(editPortfolioRequests(snap, mum, itemId(7), was, mum)).toEqual([]);
    const [one] = editPortfolioRequests(snap, mum, itemId(7), { ...was, title: 'Winter' }, mum);
    expect(one!.content).toMatchObject({ op: 'edit', set: { title: 'Winter' } });
    const [two] = editPortfolioRequests(snap, mum, itemId(7), { ...was, items: [B, A, C], dateTo: '2026-11-30', overall: '', itemNotes: {}, includePhotos: {} }, mum);
    expect(two!.content.set).toEqual({ date_from: '2026-09-01', date_to: '2026-11-30', items: [B, A, C], notes: null, include_media: null });
    expect(accepted(two!.content, mum)).toBe(true);
    // Taking an item out takes its note and switch with it, so the keys stay inside the list.
    const [three] = editPortfolioRequests(snap, mum, itemId(7), { ...was, items: [A] }, mum);
    expect(three!.content.set).toEqual({ items: [A], notes: { overall: 'x' } });
    expect(accepted(three!.content, mum)).toBe(true);
  });

  it('what the form left as it opened is not put back over a change made elsewhere', () => {
    const { s, mum } = world();
    s.fact('mumPhone', 'mum', 'private', newPortfolioRequest(snapshotOf(s), mum, itemId(7), { ...base, items: [A] }).content as never);
    const opened = valuesOf(portfolioDetail(snapshotOf(s), mum, itemId(7), mum)!);
    // Meanwhile, on another device: an item added, a new title, dates and comments, a photo switch.
    s.fact('mumPhone', 'mum', 'private', { type: 'portfolio', item: itemId(7), op: 'edit', set: { title: 'Theirs', date_from: '2026-08-01', date_to: '2026-12-01', items: [A, B], notes: { overall: 'theirs' }, include_media: { [B]: true } } });
    const snap = snapshotOf(s);
    expect(editPortfolioRequests(snap, mum, itemId(7), opened, mum, opened)).toEqual([]);
    expect(editPortfolioRequests(snap, mum, itemId(7), { ...opened, title: 'Mine' }, mum, opened)[0]!.content.set).toEqual({ title: 'Mine' });
    expect(editPortfolioRequests(snap, mum, itemId(7), { ...opened, items: [A, C] }, mum, opened)[0]!.content.set).toEqual({ items: [A, C] });
  });

  it('an edit of a portfolio that is not there, and a delete of one, behave', () => {
    const { s, mum } = world();
    expect(editPortfolioRequests(snapshotOf(s), mum, itemId(7), base, mum)).toEqual([]);
    expect(deletePortfolioRequest(snapshotOf(s), mum, itemId(7))).toBeNull();
    s.fact('mumPhone', 'mum', 'private', newPortfolioRequest(snapshotOf(s), mum, itemId(7), base).content as never);
    expect(deletePortfolioRequest(snapshotOf(s), mum, itemId(7))).toMatchObject({ tierName: 'private', content: { type: 'portfolio', op: 'tombstone' } });
  });

  it('a title-only edit keeps every item, including ones this device cannot offer (an unticked to-do, an item not here)', () => {
    const { s, mum } = world();
    const ghost = itemId(99);
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: A, op: 'create', set: { date: '2026-09-10', mode: 'write', text: 'x', title: 'One' } });
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: B, op: 'create', set: { title: 'Glue', owner: mum, deadline: { kind: 'none' } } });
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: B, op: 'tick' });
    const first = newPortfolioRequest(snapshotOf(s), mum, itemId(7), { ...base, items: [A, B, ghost], itemNotes: { [B]: 'kept note' } });
    s.fact('mumPhone', 'mum', 'private', first.content as never);
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: B, op: 'untick' });
    const snap = snapshotOf(s);
    // The builder offers only the entry now, but it opens with all three ids.
    expect(portfolioChoices(snap, mum, 'UTC').map((c) => c.id)).toEqual([A]);
    const was = valuesOf(portfolioDetail(snap, mum, itemId(7), mum)!);
    expect(was.items).toEqual([A, B, ghost]);
    const [edit] = editPortfolioRequests(snap, mum, itemId(7), { ...was, title: 'Renamed' }, mum);
    expect(edit!.content.set).toEqual({ title: 'Renamed' });
    // Taking one out is the person's explicit act, and the note goes with it.
    const [out] = editPortfolioRequests(snap, mum, itemId(7), { ...was, items: [A, ghost] }, mum);
    expect(out!.content.set).toEqual({ items: [A, ghost], notes: null });
    expect(accepted(out!.content, mum)).toBe(true);
  });
});
