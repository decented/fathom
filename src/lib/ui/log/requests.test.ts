import { describe, expect, it } from 'vitest';
import { openMumPhone } from '../../../../test/fixtures/open-real';
import { scenario } from '../../../../test/fixtures/scenario';
import { itemId, snapshotOf } from '../../../../test/fixtures/views';
import { itemKey, MAX_CONTENT_CHARS, type SaveRequest } from '../../core';
import { insecureSeededRng } from '../../core/ports';
import { entryDetail, logStream, projects } from '../../views';
import { currentTier, deleteEntryRequest, editEntryRequests, entryTier, estimateSealedSize, nearCap, newEntryRequests, rawFields } from './requests';

// Spec 07 §3-§4, §6, 08 §4, 06 §4: the facts the editor saves, applied to the fixture family and read back through the views.

function world() {
  const s = scenario();
  s.standardFamily();
  const mum = s.fx.people.mum.pubkey;
  const sam = s.fx.people.sam.pubkey;
  /** Applies requests as the owner's device would have sealed them, then rebuilds the snapshot. */
  const apply = (reqs: SaveRequest[], device: 'mumPhone' | 'samPhone', owner: 'mum' | 'sam') => {
    for (const r of reqs) s.fact(device, owner, r.tierName, r.content);
    return snapshotOf(s);
  };
  return { s, mum, sam, apply };
}
const values = { date: '2026-10-14', title: '', text: 'Built a bridge', media: [] as unknown[], projectIds: [] as string[] };
const media = { media_id: itemId(70), type: 'photo', mime: 'image/jpeg', size: 10, sha256: 'a'.repeat(64), key: 'b'.repeat(64) };

describe('new entry', () => {
  it('saves an entry with a new project, the project first, both private, no nulls', () => {
    const { s, mum, apply } = world();
    const snap0 = snapshotOf(s);
    const reqs = newEntryRequests({ snap: snap0, owner: mum, id: itemId(1), values, blobs: [{ sha256: media.sha256, bytes: new Uint8Array([1]) }], newProjects: [{ id: itemId(2), title: 'Bridge' }], sharedProjectLinked: false });
    expect(reqs.map((r) => [r.content.type, r.tierName])).toEqual([['project', 'private'], ['entry', 'private']]);
    expect(reqs[0]!.content.set).toEqual({ title: 'Bridge', owner: mum, status: 'active', deadline: { kind: 'none' } });
    expect(reqs[1]!.content.set).toEqual({ date: '2026-10-14', mode: 'write', text: 'Built a bridge', project_ids: [itemId(2)] });
    expect(reqs[1]!.blobs).toHaveLength(1);
    expect(reqs[0]!.blobs).toBeUndefined();
    const snap = apply(reqs, 'mumPhone', 'mum');
    const stream = logStream(snap, { person: mum }, mum);
    expect(stream[0]!.entries[0]!.projectIds).toEqual([itemId(2)]);
    expect(projects(snap, mum, mum).map((p) => p.title)).toEqual(['Bridge']);
  });

  it('leaves out empty optional fields, and a child writes under `own`', () => {
    const { s, sam, apply } = world();
    const snap0 = snapshotOf(s);
    expect(entryTier(snap0, sam, true)).toBe('own'); // a child has no family tier of their own
    const [req] = newEntryRequests({ snap: snap0, owner: sam, id: itemId(3), values: { ...values, text: '', title: '  Day  ', media: [media] }, blobs: [], newProjects: [], sharedProjectLinked: false });
    expect(req!.tierName).toBe('own');
    expect(req!.content.set).toEqual({ date: '2026-10-14', mode: 'write', title: 'Day', media: [media] });
    expect(entryDetail(apply([req!], 'samPhone', 'sam'), sam, itemId(3), sam)).not.toBeNull();
  });

  it('an entry linked to a shared project is written under `family`', () => {
    const { s, mum } = world();
    expect(entryTier(snapshotOf(s), mum, true)).toBe('family');
    expect(entryTier(snapshotOf(s), mum, false)).toBe('private');
  });
});

describe('edit and delete', () => {
  function seeded() {
    const w = world();
    w.s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(1), op: 'create', set: { date: '2026-10-14', mode: 'write', text: 'first', title: 'Bridge', media: [media], turns: [{ from: 'person', text: 'kept' }] } });
    return { ...w, snap: snapshotOf(w.s) };
  }

  it('sends only the changed keys, and null to clear the title', () => {
    const { mum, snap, apply } = seeded();
    const rng = insecureSeededRng('t');
    const reqs = editEntryRequests({ snap, owner: mum, id: itemId(1), values: { date: '2026-10-14', title: '', text: 'second', media: [media], projectIds: [] }, blobs: [], newProjects: [], isShared: () => false, rng });
    expect(reqs).toHaveLength(1);
    expect(reqs[0]!.content).toEqual({ type: 'entry', item: itemId(1), op: 'edit', set: { text: 'second', title: null } });
    const after = entryDetail(apply(reqs, 'mumPhone', 'mum'), mum, itemId(1), mum)!;
    expect(after.form.text).toBe('second');
    expect(after.form.title).toBeNull();
    expect(after.revisions).toHaveLength(2);
    expect(after.can.edit).toBe(true);
  });

  it('writes nothing when nothing changed, and keeps media references verbatim when they do change', () => {
    const { mum, snap } = seeded();
    const rng = insecureSeededRng('t');
    const same = { date: '2026-10-14', title: 'Bridge', text: 'first', media: [media], projectIds: [] };
    expect(editEntryRequests({ snap, owner: mum, id: itemId(1), values: same, blobs: [], newProjects: [], isShared: () => false, rng })).toEqual([]);
    const [req] = editEntryRequests({ snap, owner: mum, id: itemId(1), values: { ...same, media: [] }, blobs: [], newProjects: [], isShared: () => false, rng });
    expect(req!.content.set).toEqual({ media: [] });
  });

  it('moves an entry to `family` when it now links to a shared project: a fresh create with every field, then a purge of the old events', () => {
    const { s, mum, snap, apply } = seeded();
    s.fact('mumPhone', 'mum', 'family', { type: 'project', item: itemId(5), op: 'create', set: { title: 'Shared', owner: mum, status: 'active', deadline: { kind: 'none' }, shared: true } });
    const snap1 = snapshotOf(s);
    const oldIds = [...snap.model.items.get(`${mum}|${itemId(1)}|entry`)?.result.state?.factIds ?? []];
    const rng = insecureSeededRng('t');
    const reqs = editEntryRequests({ snap: snap1, owner: mum, id: itemId(1), values: { date: '2026-10-14', title: 'Bridge', text: 'first', media: [media], projectIds: [itemId(5)] }, blobs: [], newProjects: [], isShared: (id: string) => id === itemId(5), rng });
    expect(reqs.map((r) => [r.content.type, r.content.op, r.tierName])).toEqual([['entry', 'create', 'family'], ['purge', 'create', 'family']]);
    expect(reqs[0]!.content.set).toMatchObject({ turns: [{ from: 'person', text: 'kept' }], text: 'first', project_ids: [itemId(5)], media: [media] });
    expect(JSON.stringify(reqs[0]!.content.set)).not.toContain('null');
    expect(reqs[1]!.content.set).toMatchObject({ item: itemId(1), ids: oldIds.length > 0 ? oldIds : expect.anything() });
    const after = apply(reqs, 'mumPhone', 'mum');
    expect(currentTier(after, mum, itemId(1))).toBe('family');
    const detail = entryDetail(after, mum, itemId(1), mum)!;
    expect(detail.form.projectIds).toEqual([itemId(5)]);
    expect(detail.form.media).toHaveLength(1);
  });

  describe('only what the person changed since the form opened is written (R9-01)', () => {
    const opened = { date: '2026-10-14', title: 'Bridge', text: 'first', media: [media], projectIds: [] as string[], turns: [{ from: 'person' as const, text: 'kept' }] };
    const args = (snap: ReturnType<typeof snapshotOf>, mum: string, values: typeof opened, extra = {}) => ({ snap, owner: mum, id: itemId(1), values, blobs: [], newProjects: [], isShared: () => false, rng: insecureSeededRng('t'), ...extra });

    it('a title changed on another device while the form was open is not put back', () => {
      const { s, mum } = seeded();
      s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(1), op: 'edit', set: { title: 'Arch' } });
      const later = snapshotOf(s);
      const [req] = editEntryRequests(args(later, mum, { ...opened, text: 'second' }, { base: opened }));
      expect(req!.content.set).toEqual({ text: 'second' });
    });
    it('a field the person did change is written, and one they left alone is not, in every key', () => {
      const { s, mum } = seeded();
      s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(1), op: 'edit', set: { date: '2026-10-13', text: 'elsewhere', media: [] } });
      const later = snapshotOf(s);
      const [req] = editEntryRequests(args(later, mum, { ...opened, title: 'Span' }, { base: opened }));
      expect(req!.content.set).toEqual({ title: 'Span' });
    });
    it('nothing changed since the form opened writes nothing, however far the entry has moved on', () => {
      const { s, mum } = seeded();
      s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(1), op: 'edit', set: { title: 'Arch', text: 'elsewhere' } });
      expect(editEntryRequests(args(snapshotOf(s), mum, opened, { base: opened }))).toEqual([]);
    });
    it('a move keeps what changed elsewhere in the fresh create', () => {
      const { s, mum } = seeded();
      s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(1), op: 'edit', set: { title: 'Arch' } });
      s.fact('mumPhone', 'mum', 'family', { type: 'project', item: itemId(5), op: 'create', set: { title: 'Shared', owner: mum, status: 'active', deadline: { kind: 'none' }, shared: true } });
      const reqs = editEntryRequests(args(snapshotOf(s), mum, { ...opened, text: 'second', projectIds: [itemId(5)] }, { base: opened, isShared: (id: string) => id === itemId(5) }));
      expect(reqs[0]!.content.set).toMatchObject({ title: 'Arch', text: 'second', project_ids: [itemId(5)] });
    });
    // Review V-ui (9e5324e): the tier follows the links the entry will have, the form's only when the person changed them, so tier and links never disagree.
    const shared = (s: ReturnType<typeof world>['s'], mum: string) => s.fact('mumPhone', 'mum', 'family', { type: 'project', item: itemId(5), op: 'create', set: { title: 'Shared', owner: mum, status: 'active', deadline: { kind: 'none' }, shared: true } });
    const onlyShared = (id: string) => id === itemId(5);
    it('opened linked to a shared project that another device then unlinked: a text edit stays private with no link', () => {
      const { s, mum } = seeded(); shared(s, mum);
      const linked = { ...opened, projectIds: [itemId(5)] };
      const reqs = editEntryRequests(args(snapshotOf(s), mum, { ...linked, text: 'second' }, { base: linked, isShared: onlyShared }));
      expect(reqs.map((r) => [r.content.type, r.content.op, r.tierName])).toEqual([['entry', 'edit', 'private']]);
      expect(reqs[0]!.content.set).toEqual({ text: 'second' });
    });
    it('opened unlinked, then linked to a shared project on another device: a text edit stays in the family tier with its link', () => {
      const { s, mum } = world(); shared(s, mum);
      s.fact('mumPhone', 'mum', 'family', { type: 'entry', item: itemId(1), op: 'create', set: { date: '2026-10-14', mode: 'write', title: 'Bridge', text: 'first', project_ids: [itemId(5)] } });
      const unlinked = { ...opened, media: [] as typeof opened.media, turns: [] as typeof opened.turns };
      const reqs = editEntryRequests(args(snapshotOf(s), mum, { ...unlinked, text: 'second' }, { base: unlinked, isShared: onlyShared }));
      expect(reqs.map((r) => [r.content.type, r.content.op, r.tierName])).toEqual([['entry', 'edit', 'family']]);
      expect(reqs[0]!.content.set).toEqual({ text: 'second' });
    });
  });

  it('a move purges every old fact, as many purges as it takes (500 ids each, in one write), review L5', () => {
    const { s, mum } = seeded();
    s.fact('mumPhone', 'mum', 'family', { type: 'project', item: itemId(5), op: 'create', set: { title: 'Shared', owner: mum, status: 'active', deadline: { kind: 'none' }, shared: true } });
    const snap1 = snapshotOf(s);
    const key = `${mum}|${itemId(1)}|entry`;
    const entry = snap1.model.items.get(key)!;
    // Invented edits after the entry's real facts: 1200 in all.
    const real = [...entry.result.state!.factIds], last = snap1.ledger.facts.get(real[real.length - 1]!)!;
    const more = Array.from({ length: 1200 - real.length }, (_, i) => ({ ...last, id: i.toString(16).padStart(64, '0'), content: { ...last.content, op: 'edit' as const } }));
    const many = [...real, ...more.map((f) => f.id)];
    const long = { ...snap1, ledger: { ...snap1.ledger, facts: new Map([...snap1.ledger.facts, ...more.map((f) => [f.id, f] as const)]) }, model: { ...snap1.model, items: new Map(snap1.model.items).set(key, { ...entry, result: { ...entry.result, state: { ...entry.result.state!, factIds: many } } }) } } as typeof snap1;
    const reqs = editEntryRequests({ snap: long, owner: mum, id: itemId(1), values: { date: '2026-10-14', title: 'Bridge', text: 'first', media: [], projectIds: [itemId(5)] }, blobs: [], newProjects: [], isShared: (id: string) => id === itemId(5), rng: insecureSeededRng('t') });
    const purges = reqs.filter((r) => r.content.type === 'purge');
    expect(reqs[0]!.content.type).toBe('entry');
    expect(purges.map((r) => (r.content.set as { ids: string[] }).ids.length)).toEqual([500, 500, 200]);
    expect(purges.flatMap((r) => (r.content.set as { ids: string[] }).ids)).toEqual(many);
    expect(new Set(purges.map((r) => r.content.item)).size).toBe(3); // each purge is its own fact
    for (const r of purges) expect(JSON.stringify(r.content.set).length).toBeLessThan(MAX_CONTENT_CHARS);
  });

  // Within the seven days before the first move's old facts are erased, moving back leaves that move's purge in the tier the entry has just left (05 §7).
  it('an entry linked to a shared project can be unlinked again within the week through the real save, and linked again, and every fact a move replaced stays dropped', async () => {
    const { s, mum } = world();
    s.fact('mumPhone', 'mum', 'family', { type: 'project', item: itemId(2), op: 'create', set: { title: 'Bridge', owner: mum, status: 'active', shared: true, deadline: { kind: 'none' } } });
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(1), op: 'create', set: { date: '2026-10-14', mode: 'write', text: 'mine' } });
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(1), op: 'edit', set: { title: 'Day' } });
    const f = await openMumPhone(s, 1_700_000_100), replaced = new Set<string>();
    const facts = () => f.snapshot()!.model.items.get(itemKey(mum, itemId(1), 'entry'))?.result.state?.factIds ?? [];
    for (const [turn, linked] of [true, false, true, false].entries()) {
      const before = facts();
      const r = await f.saveMany(editEntryRequests({ snap: f.snapshot()!, owner: mum, id: itemId(1), values: { ...values, title: 'Day', text: 'mine', projectIds: linked ? [itemId(2)] : [] }, blobs: [], newProjects: [], isShared: (id) => id === itemId(2), rng: insecureSeededRng(`turn-${turn}`) }));
      expect(r.ok, `turn ${turn}: ${JSON.stringify(r)}`).toBe(true);
      for (const id of before) replaced.add(id);
      const snap = f.snapshot()!, tier = linked ? 'family' : 'private';
      expect(currentTier(snap, mum, itemId(1))).toBe(tier);
      expect([...replaced].filter((id) => !snap.model.deleted.has(id))).toEqual([]);
      expect(facts().every((id) => snap.ledger.facts.get(id)!.tierName === tier)).toBe(true);
      expect(rawFields(snap, mum, itemId(1))).toMatchObject({ title: 'Day', text: 'mine' });
    }
    await f.close();
  });

  it('deletes with a tombstone in the entry’s own tier, and the entry is gone from the stream', () => {
    const { mum, snap, apply } = seeded();
    const req = deleteEntryRequest(snap, mum, itemId(1))!;
    expect(req.content).toEqual({ type: 'entry', item: itemId(1), op: 'tombstone' });
    expect(req.tierName).toBe('private');
    const after = apply([req], 'mumPhone', 'mum');
    expect(entryDetail(after, mum, itemId(1), mum)).toBeNull();
    expect(logStream(after, { person: mum }, mum)).toEqual([]);
    expect(deleteEntryRequest(after, mum, itemId(1))).toBeNull();
  });
});

describe('size warning (06 §4 size cap)', () => {
  it('warns before the cap, and the estimate is never below the real sealed size of Latin text', () => {
    const small = { ...values, text: 'x'.repeat(1000) };
    expect(nearCap(small)).toBe(false);
    const big = { ...values, text: 'x'.repeat(100_000) };
    expect(estimateSealedSize(big)).toBeGreaterThan(133_000);
    expect(nearCap(big)).toBe(false); // 100,000 Latin characters is the entry limit and fits
    const emoji = { ...values, text: '😀'.repeat(50_000) };
    expect(estimateSealedSize(emoji)).toBeGreaterThan(MAX_CONTENT_CHARS * 0.8);
    expect(nearCap(emoji)).toBe(true);
  });
});
