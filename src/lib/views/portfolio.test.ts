import { describe, expect, it } from 'vitest';
import { scenario } from '../../../test/fixtures/scenario';
import { itemId, snapshotOf, utc, withCreatedAt } from '../../../test/fixtures/views';
import { choicesInDates, portfolioChoices, portfolioDetail, portfolioDocument, portfolioFields, portfolioProofSelection, portfolios } from './portfolio';

const H64 = 'cd'.repeat(32);
const photo = (n: number) => ({ media_id: itemId(100 + n), type: 'photo', mime: 'image/jpeg', size: 10, sha256: H64, key: H64 });

function build() {
  const s = scenario();
  s.standardFamily();
  const mum = s.fx.people.mum.pubkey;
  const sam = s.fx.people.sam.pubkey;
  const entry = (n: number, date: string, set: Record<string, unknown> = {}) =>
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(n), op: 'create', set: { date, mode: 'write', text: `text ${n}`, title: `Entry ${n}`, ...set } });
  const portfolio = (n: number, set: Record<string, unknown>) =>
    s.fact('mumPhone', 'mum', 'private', { type: 'portfolio', item: itemId(n), op: 'create', set: { title: `P${n}`, date_from: '2026-09-01', date_to: '2026-10-31', items: [], ...set } });
  return { s, mum, sam, entry, portfolio };
}

describe('portfolios (spec 10 §3)', () => {
  it('reads the fields defensively: order kept, repeats and stray keys dropped, only true photo switches', () => {
    const a = itemId(1);
    const b = itemId(2);
    const f = portfolioFields({ title: 'T', date_from: '2026-01-01', date_to: '2026-02-01', items: [b, a, b], notes: { overall: 'all', items: { [a]: 'one', [itemId(9)]: 'stray', [b]: '' } }, include_media: { [a]: true, [b]: false, [itemId(9)]: true } });
    expect(f.items).toEqual([b, a]);
    expect([...f.itemNotes]).toEqual([[a, 'one']]);
    expect([...f.includeMedia]).toEqual([a]);
    expect(f.overall).toBe('all');
    expect(portfolioFields({}).items).toEqual([]);
  });

  it('lists a person\'s portfolios, newest first, with the buttons the viewer has', () => {
    const { s, mum, sam, portfolio } = build();
    portfolio(1, { title: 'First' });
    portfolio(2, { title: 'Second' });
    s.fact('samPhone', 'sam', 'own', { type: 'portfolio', item: itemId(3), op: 'create', set: { title: 'Sam', date_from: '2026-01-01', date_to: '2026-01-02', items: [] } });
    const snap = snapshotOf(s);
    expect(portfolios(snap, mum, mum).map((p) => p.title)).toEqual(['Second', 'First']);
    expect(portfolios(snap, mum, mum)[0]!.can).toMatchObject({ edit: true, delete: true });
    // Sam's own, seen by Sam and by a guardian; not by the other adult for Mum's.
    expect(portfolios(snap, sam, sam).map((p) => p.title)).toEqual(['Sam']);
    expect(portfolios(snap, sam, mum)[0]!.can).toMatchObject({ edit: true, delete: true });
    expect(portfolios(snap, mum, s.fx.people.dad.pubkey)[0]!.can).toMatchObject({ edit: false, delete: false });
  });

  it('a deleted portfolio is gone, and an edit shows through', () => {
    const { s, mum, portfolio } = build();
    portfolio(1, { title: 'Old' });
    portfolio(2, { title: 'Gone' });
    s.fact('mumPhone', 'mum', 'private', { type: 'portfolio', item: itemId(1), op: 'edit', set: { title: 'New' } });
    s.fact('mumPhone', 'mum', 'private', { type: 'portfolio', item: itemId(2), op: 'tombstone' });
    const snap = snapshotOf(s);
    expect(portfolios(snap, mum, mum).map((p) => p.title)).toEqual(['New']);
    expect(portfolioDetail(snap, mum, itemId(2), mum)).toBeNull();
  });
});

describe('portfolio choices (the builder)', () => {
  function world() {
    const w = build();
    const { s, mum, entry } = w;
    entry(1, '2026-09-10', { media: [photo(1), photo(2)] });
    entry(2, '2026-10-05');
    entry(3, '2026-10-20');
    entry(9, '2026-10-21');
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(9), op: 'tombstone' });
    const p = s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(4), op: 'create', set: { title: 'Bridge', owner: mum, status: 'active', deadline: { kind: 'none' } } });
    const d = s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(4), op: 'edit', set: { status: 'done' } });
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(5), op: 'create', set: { title: 'Glue', owner: mum, deadline: { kind: 'none' } } });
    const tick = s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(5), op: 'tick' });
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(6), op: 'create', set: { title: 'Open', owner: mum, deadline: { kind: 'none' } } });
    const snap = withCreatedAt(snapshotOf(s), { [p.id]: utc(2026, 9, 12), [d.id]: utc(2026, 10, 8), [tick.id]: utc(2026, 10, 9) });
    return { ...w, snap };
  }

  it('offers entries, projects once, and done to-dos; not removed positions or open to-dos', () => {
    const { snap, mum } = world();
    const c = portfolioChoices(snap, mum, 'UTC');
    expect(c.map((x) => [x.id, x.kind, x.date])).toEqual([
      [itemId(3), 'entry', '2026-10-20'],
      [itemId(5), 'todo', '2026-10-09'],
      [itemId(2), 'entry', '2026-10-05'],
      [itemId(4), 'project', '2026-09-12'],
      [itemId(1), 'entry', '2026-09-10'],
    ]);
    expect(c.find((x) => x.id === itemId(4))!.dates).toEqual(['2026-09-12', '2026-10-08']);
    expect(c.find((x) => x.id === itemId(1))!.photos).toBe(2);
    expect(c.find((x) => x.id === itemId(2))!.photos).toBe(0);
  });

  it('"everything in these dates" is oldest first and counts a project by any of its dates', () => {
    const { snap, mum } = world();
    const c = portfolioChoices(snap, mum, 'UTC');
    expect(choicesInDates(c, '2026-10-01', '2026-10-09').map((x) => x.id)).toEqual([itemId(4), itemId(2), itemId(5)]);
    expect(choicesInDates(c, '2026-09-10', '2026-09-10').map((x) => x.id)).toEqual([itemId(1)]);
    expect(choicesInDates(c, '2027-01-01', '2027-02-01')).toEqual([]);
  });
});

describe('the readable document (spec 10 §3 output 1)', () => {
  function world() {
    const w = build();
    const { s, mum, entry, portfolio } = w;
    entry(1, '2026-09-10', { media: [photo(1), { ...photo(2), type: 'audio', mime: 'audio/ogg' }], project_ids: [itemId(4)], text: 'Built the model.' });
    entry(2, '2026-10-05', { mode: 'guided_tree', text: undefined, turns: [{ from: 'fathom', text: 'What did you do?' }, { from: 'person', text: 'I read.' }], summary: 'Reading.' });
    entry(3, '2026-10-20', { media: [photo(3)] });
    s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(4), op: 'create', set: { title: 'Bridge', owner: mum, status: 'active', deadline: { kind: 'none' }, description: 'A bridge.' } });
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(5), op: 'create', set: { title: 'Glue', owner: mum, deadline: { kind: 'none' }, notes: 'PVA', project_id: itemId(4) } });
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(5), op: 'tick' });
    portfolio(7, {
      title: 'Autumn',
      items: [itemId(3), itemId(1), itemId(2), itemId(4), itemId(5)],
      notes: { overall: 'A good term.', items: { [itemId(1)]: 'Proud of this.' } },
      include_media: { [itemId(1)]: true },
    });
    return { ...w, snap: snapshotOf(s) };
  }

  it('keeps the chosen order, and carries date, title, words, answers, project names and comments', () => {
    const { snap, mum } = world();
    const d = portfolioDocument(snap, mum, itemId(7), mum, 'UTC')!;
    expect(d).toMatchObject({ title: 'Autumn', dateFrom: '2026-09-01', dateTo: '2026-10-31', overall: 'A good term.', leftOut: 0 });
    expect(d.items.map((i) => i.id)).toEqual([itemId(3), itemId(1), itemId(2), itemId(4), itemId(5)]);
    const [e3, e1, e2, proj, todo] = d.items as [typeof d.items[0], typeof d.items[0], typeof d.items[0], typeof d.items[0], typeof d.items[0]];
    expect(e1).toMatchObject({ kind: 'entry', title: 'Entry 1', text: 'Built the model.', note: 'Proud of this.', projectNames: ['Bridge'] });
    expect(e2.turns.map((t) => t.text)).toEqual(['What did you do?', 'I read.']);
    expect(e2.summary).toBe('Reading.');
    expect(proj).toMatchObject({ kind: 'project', title: 'Bridge', text: 'A bridge.' });
    expect(todo).toMatchObject({ kind: 'todo', title: 'Glue', text: 'PVA', projectNames: ['Bridge'] });
    expect(e3.note).toBe('');
  });

  it('includes photos only where the portfolio says so, and never audio or video', () => {
    const { snap, mum } = world();
    const d = portfolioDocument(snap, mum, itemId(7), mum, 'UTC')!;
    const by = (n: number) => d.items.find((i) => i.id === itemId(n))!;
    expect(by(1).photos.map((p) => p.type)).toEqual(['photo']);
    expect(by(3).photos).toEqual([]);
  });

  it('leaves out, and counts, items that were deleted, never existed, or are no longer done', () => {
    const w = world();
    const { s, mum, portfolio } = w;
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(2), op: 'tombstone' });
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(5), op: 'untick' });
    portfolio(8, { title: 'Mixed', items: [itemId(1), itemId(2), itemId(5), itemId(99)] });
    const snap = snapshotOf(s);
    const d = portfolioDocument(snap, mum, itemId(8), mum, 'UTC')!;
    expect(d.items.map((i) => i.id)).toEqual([itemId(1)]);
    expect(d.leftOut).toBe(3);
  });

  it('is null for a portfolio that is not there; an empty portfolio is a document with nothing in it', () => {
    const { snap, mum, s, portfolio } = world();
    expect(portfolioDocument(snap, mum, itemId(50), mum, 'UTC')).toBeNull();
    portfolio(9, { title: 'Empty' });
    const d = portfolioDocument(snapshotOf(s), mum, itemId(9), mum, 'UTC')!;
    expect(d.items).toEqual([]);
    expect(d.leftOut).toBe(0);
  });

  it('does not read another person\'s items into a portfolio', () => {
    const { s, mum, sam, portfolio } = world();
    s.fact('samPhone', 'sam', 'own', { type: 'entry', item: itemId(60), op: 'create', set: { date: '2026-10-01', mode: 'write', text: 'sam', title: 'Sam entry' } });
    portfolio(10, { title: 'Stray', items: [itemId(60)] });
    const d = portfolioDocument(snapshotOf(s), mum, itemId(10), mum, 'UTC')!;
    expect(d.items).toEqual([]);
    expect(d.leftOut).toBe(1);
    expect(sam).toBeTruthy();
  });
});

describe('the selection a portfolio hands to the evidence file (spec 10 §3 output 2)', () => {
  function world() {
    const w = build();
    const { s, mum, entry, portfolio } = w;
    entry(1, '2026-09-10', { media: [photo(1)] });
    entry(2, '2026-10-05');
    entry(3, '2026-10-20', { media: [photo(3)] });
    s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(4), op: 'create', set: { title: 'Bridge', owner: mum, status: 'active', deadline: { kind: 'none' } } });
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(5), op: 'create', set: { title: 'Glue', owner: mum, deadline: { kind: 'none' } } });
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(5), op: 'tick' });
    // The portfolio's own order is not the timeline's; photos on for items 3 and 4 (a project has none, so it is never media); item 9 never existed and item 6 is an open to-do.
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(6), op: 'create', set: { title: 'Open', owner: mum, deadline: { kind: 'none' } } });
    portfolio(7, { title: 'Autumn', items: [itemId(3), itemId(1), itemId(9), itemId(2), itemId(4), itemId(6), itemId(5)], include_media: { [itemId(3)]: true, [itemId(4)]: true, [itemId(2)]: false } });
    return { ...w, snap: snapshotOf(s) };
  }

  it('is the portfolio\'s items in its order, text on, photos as its include_media says, with the items this device can\'t offer counted', () => {
    const { snap, mum } = world();
    const sel = portfolioProofSelection(snap, mum, itemId(7), mum, 'UTC')!;
    expect(sel.title).toBe('Autumn');
    expect(sel.items.map((i) => [i.item, i.type, i.showText, i.includeMedia])).toEqual([
      [itemId(3), 'entry', true, true],
      [itemId(1), 'entry', true, false],
      [itemId(2), 'entry', true, false],
      [itemId(4), 'project', true, false],
      [itemId(5), 'todo', true, false],
    ]);
    expect(sel.items[0]).toMatchObject({ title: 'Entry 3', date: '2026-10-20' });
    expect(sel.leftOut).toBe(2);
  });

  it('agrees with the readable document about what is left out', () => {
    const { snap, mum } = world();
    const sel = portfolioProofSelection(snap, mum, itemId(7), mum, 'UTC')!;
    const doc = portfolioDocument(snap, mum, itemId(7), mum, 'UTC')!;
    expect(sel.items.map((i) => i.item)).toEqual(doc.items.map((i) => i.id));
    expect(sel.leftOut).toBe(doc.leftOut);
  });

  it('is null for a portfolio that is not there, and nothing for an empty one', () => {
    const { snap, mum, s, portfolio } = world();
    expect(portfolioProofSelection(snap, mum, itemId(50), mum, 'UTC')).toBeNull();
    portfolio(8, { title: 'Empty' });
    expect(portfolioProofSelection(snapshotOf(s), mum, itemId(8), mum, 'UTC')).toMatchObject({ items: [], leftOut: 0 });
  });
});
