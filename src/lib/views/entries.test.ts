import { describe, expect, it } from 'vitest';
import { scenario } from '../../../test/fixtures/scenario';
import { itemId, snapshotOf, withCreatedAt } from '../../../test/fixtures/views';
import { entryDetail, logStream } from './entries';

const mk = (date: string, text: string, extra: Record<string, unknown> = {}) => ({ date, mode: 'write', text, ...extra });

function family() {
  const s = scenario();
  s.standardFamily();
  return s;
}

describe('logStream (spec 07 §8)', () => {
  it('groups by date, newest date first, and within a date orders by l, newest first — never by created_at', () => {
    const s = family();
    const a = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(1), op: 'create', set: mk('2026-10-14', 'first') });
    const b = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(2), op: 'create', set: mk('2026-10-14', 'second') });
    const c = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(3), op: 'create', set: mk('2026-10-15', 'third') });
    // The signed times say the opposite of l; they must make no difference.
    const snap = withCreatedAt(snapshotOf(s), { [a.id]: 300, [b.id]: 200, [c.id]: 100 });
    const mum = s.fx.people.mum.pubkey;
    const groups = logStream(snap, { person: mum }, mum);
    expect(groups.map((g) => g.date)).toEqual(['2026-10-15', '2026-10-14']);
    expect(groups[1]!.entries.map((e) => e.title)).toEqual(['second', 'first']);
  });

  it('shows one person, and the Family view shows every child interleaved with each in their colour', () => {
    const s = family();
    s.fact('samPhone', 'sam', 'own', { type: 'entry', item: itemId(1), op: 'create', set: mk('2026-10-15', 'sam day') });
    s.fact('tabletAda', 'ada', 'own', { type: 'entry', item: itemId(2), op: 'create', set: mk('2026-10-15', 'ada day') });
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(3), op: 'create', set: mk('2026-10-15', 'mum day') });
    const snap = snapshotOf(s);
    const { mum, sam } = { mum: s.fx.people.mum.pubkey, sam: s.fx.people.sam.pubkey };
    expect(logStream(snap, { person: sam }, mum).flatMap((g) => g.entries.map((e) => e.title))).toEqual(['sam day']);
    const fam = logStream(snap, 'family', mum).flatMap((g) => g.entries);
    expect(fam.map((e) => [e.title, e.ownerColour])).toEqual([
      ['ada day', 'orange'],
      ['sam day', 'teal'],
    ]);
  });

  it('filters by project, mode and media, and searches text, turns, titles and transcripts', () => {
    const s = family();
    const media = { media_id: itemId(9), type: 'audio', mime: 'audio/webm', size: 10, sha256: 'a'.repeat(64), key: 'b'.repeat(64), transcript: 'we measured the Keel twice' };
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(1), op: 'create', set: mk('2026-10-15', 'Built a bridge', { project_ids: [itemId(50)] }) });
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(2), op: 'create', set: { date: '2026-10-15', mode: 'guided_tree', turns: [{ from: 'fathom', text: 'What went well?' }, { from: 'person', text: 'The glue held' }], title: 'Glue day' } });
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(3), op: 'create', set: mk('2026-10-15', '', { media: [media] }) });
    const snap = snapshotOf(s);
    const mum = s.fx.people.mum.pubkey;
    const titles = (f = {}, q = '') => logStream(snap, { person: mum }, mum, f, q).flatMap((g) => g.entries.map((e) => e.id));
    expect(titles({ projectId: itemId(50) })).toEqual([itemId(1)]);
    expect(titles({ mode: 'guided_tree' })).toEqual([itemId(2)]);
    expect(titles({ hasMedia: true })).toEqual([itemId(3)]);
    expect(titles({ hasMedia: false }).sort()).toEqual([itemId(1), itemId(2)]);
    expect(titles({}, 'BRIDGE')).toEqual([itemId(1)]);
    expect(titles({}, 'glue held')).toEqual([itemId(2)]);
    expect(titles({}, 'keel twice')).toEqual([itemId(3)]);
    expect(titles({}, 'glue bridge')).toEqual([]);
    expect(titles({}, '   ').length).toBe(3);
  });

  it('title falls back to the first line of the text, then the first thing the person said', () => {
    const s = family();
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(1), op: 'create', set: mk('2026-10-15', '\n  First line\nsecond') });
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(2), op: 'create', set: { date: '2026-10-15', mode: 'guided_tree', turns: [{ from: 'fathom', text: 'Q' }, { from: 'person', text: 'Answer\nmore' }] } });
    const snap = snapshotOf(s);
    const mum = s.fx.people.mum.pubkey;
    const rows = Object.fromEntries(logStream(snap, { person: mum }, mum).flatMap((g) => g.entries.map((e) => [e.id, e.title])));
    expect(rows[itemId(1)]).toBe('First line');
    expect(rows[itemId(2)]).toBe('Answer');
  });

  it('hides tombstoned entries', () => {
    const s = family();
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(1), op: 'create', set: mk('2026-10-15', 'gone') });
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(1), op: 'tombstone' });
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(2), op: 'create', set: mk('2026-10-15', 'stays') });
    const snap = snapshotOf(s);
    const mum = s.fx.people.mum.pubkey;
    expect(logStream(snap, { person: mum }, mum).flatMap((g) => g.entries.map((e) => e.title))).toEqual(['stays']);
    expect(entryDetail(snap, mum, itemId(1), mum)).toBeNull();
  });

  it('marks a concern for guardians only (07 §8) and carries the buttons the viewer may use', () => {
    const s = family();
    s.fact('samPhone', 'sam', 'own', { type: 'entry', item: itemId(1), op: 'create', set: mk('2026-10-15', 'rough day') });
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(1), op: 'create', set: mk('2026-10-15', 'different author') });
    s.fact('mumPhone', 'sam', 'keepers', { type: 'entry.concern', item: itemId(2), op: 'create', set: { entry: itemId(1), note: 'check in' } });
    const snap = snapshotOf(s);
    const { mum, sam } = { mum: s.fx.people.mum.pubkey, sam: s.fx.people.sam.pubkey };
    const asMum = logStream(snap, { person: sam }, mum)[0]!.entries[0]!;
    const asSam = logStream(snap, { person: sam }, sam)[0]!.entries[0]!;
    expect(asMum.concern).toBe(true);
    expect(asMum.can).toEqual({ edit: false, delete: true, tick: false });
    expect(asSam.concern).toBe(false);
    expect(asSam.can).toEqual({ edit: true, delete: false, tick: false });
    expect(entryDetail(snap, mum, itemId(1), mum)!.concernNote).toBeNull();
    expect(entryDetail(snap, sam, itemId(1), mum)!.concernNote).toBe('check in');
    expect(entryDetail(snap, sam, itemId(1), sam)!.concernNote).toBeNull();
  });

  it('is cheap: rows are built once per snapshot and viewer, so a keystroke only filters', () => {
    const s = family();
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(1), op: 'create', set: mk('2026-10-15', 'alpha beta') });
    const snap = snapshotOf(s);
    const mum = s.fx.people.mum.pubkey;
    const first = logStream(snap, { person: mum }, mum)[0]!.entries[0]!;
    expect(logStream(snap, { person: mum }, mum, {}, 'a')[0]!.entries[0]).toBe(first);
    expect(logStream(snap, { person: mum }, mum, {}, 'alpha b')[0]!.entries[0]).toBe(first);
  });
});

describe('entryDetail (spec 07 §6, 10 §1)', () => {
  it('lists revisions oldest first by l, each with the entry as it stood, and the current form last', () => {
    const s = family();
    const c = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(1), op: 'create', set: { ...mk('2026-10-15', 'v1'), title: 'Draft' } });
    const e1 = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(1), op: 'edit', set: { text: 'v2', title: null } });
    const e2 = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(1), op: 'edit', set: { project_ids: [itemId(7)] } });
    const snap = withCreatedAt(snapshotOf(s), { [c.id]: 3000, [e1.id]: 2000, [e2.id]: 1000 });
    const mum = s.fx.people.mum.pubkey;
    const d = entryDetail(snap, mum, itemId(1), mum)!;
    expect(d.revisions.map((r) => r.factId)).toEqual([c.id, e1.id, e2.id]);
    expect(d.revisions.map((r) => [r.op, r.form.text, r.form.title])).toEqual([
      ['create', 'v1', 'Draft'],
      ['edit', 'v2', null],
      ['edit', 'v2', null],
    ]);
    expect(d.form.projectIds).toEqual([itemId(7)]);
    expect(d.revisions[2]!.form).toEqual(d.form);
    expect(d.edited).toBe(true);
    expect(d.l).toBe(snap.ledger.facts.get(c.id)!.l);
    expect(d.lastL).toBe(snap.ledger.facts.get(e2.id)!.l);
    expect(d.editedAt).toBe(1000);
  });

  it('is not edited when there is one revision, and a missing entry is null', () => {
    const s = family();
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(1), op: 'create', set: mk('2026-10-15', 'one') });
    const snap = snapshotOf(s);
    const mum = s.fx.people.mum.pubkey;
    const d = entryDetail(snap, mum, itemId(1), mum)!;
    expect(d.edited).toBe(false);
    expect(d.editedAt).toBeNull();
    expect(d.revisions).toHaveLength(1);
    expect(entryDetail(snap, mum, itemId(2), mum)).toBeNull();
  });

  it('shows confirmation from the batch that covers the current form', () => {
    const s = family();
    const a = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(1), op: 'create', set: mk('2026-10-15', 'one') });
    s.batch('mumPhone');
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(1), op: 'edit', set: { text: 'two' } });
    const snap = snapshotOf(s);
    const mum = s.fx.people.mum.pubkey;
    const d = entryDetail(snap, mum, itemId(1), mum)!;
    expect(d.revisions.map((r) => r.confirmation)).toEqual(['confirmed', 'not-yet-confirmed']);
    expect(d.confirmation).toBe('not-yet-confirmed');
    expect(snap.ledger.facts.get(a.id)!.batchN).not.toBeNull();
  });
});
