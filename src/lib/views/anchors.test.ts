import { beforeEach, describe, expect, it, vi } from 'vitest';
import { bitcoinLeaf, hexBytes, otsBase64, pendingLeaf, varbytes } from '../../../test/fixtures/ots-build';
import { helloWorld } from '../../../test/fixtures/ots-vectors';
import { scenario } from '../../../test/fixtures/scenario';
import { itemId, snapshotOf } from '../../../test/fixtures/views';
import { readProof } from '../core/proof/ots';
import { anchorKey, forgetReadings, loadAnchors, MAX_PROOFS_PER_BATCH, MAX_PROOFS_PER_LOAD, MAX_REMEMBERED, NO_ANCHORS, shownBatches, storedProofs, withAnchors } from './anchors';
import { confirmationWords } from '../ui/timeline/confirmation';
import { timeline } from './timeline';

// Counts the proofs that are actually replayed (the gate in front of the replay is the thing under test), without changing what the reader does.
vi.mock('../core/proof/ots', async (original) => {
  const real = await original<typeof import('../core/proof/ots')>();
  return { ...real, readProof: vi.fn(real.readProof) };
});
const replays = (): number => vi.mocked(readProof).mock.calls.length;
beforeEach(() => {
  forgetReadings();
  vi.mocked(readProof).mockClear();
});

// Spec 10 §1, 03 §5: the timeline's third state, from `timestamp` facts already in the ledger. Nothing here submits or fetches anything.

function build() {
  const s = scenario();
  s.standardFamily();
  const mum = s.fx.people.mum.pubkey;
  s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(1), op: 'create', set: { date: '2026-10-03', mode: 'write', text: 'covered' } });
  s.batch('mumPhone');
  s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(2), op: 'create', set: { date: '2026-10-04', mode: 'write', text: 'waiting' } });
  const batchId = snapshotOf(s).ledger.chainFor(s.fx.devices.mumPhone.pubkey, mum).at(-1)!.eventId;
  return { s, mum, batchId };
}

/** What the timeline says of the two entries ("covered" is in the batch, "waiting" is not) once the stored proofs are read. */
async function states(s: ReturnType<typeof scenario>, mum: string) {
  const snap = snapshotOf(s);
  const anchors = await loadAnchors(snap, timeline(snap, mum, {}, 'UTC'));
  return Object.fromEntries(withAnchors(snap, timeline(snap, mum, {}, 'UTC'), anchors).flatMap((m) => m.items).map((i) => [i.kind === 'entry' ? i.title : i.kind, i.confirmation]));
}
const stamp = (s: ReturnType<typeof scenario>, n: number, batch: string, ots: string) =>
  s.fact('mumPhone', 'mum', 'family', { type: 'timestamp', item: itemId(n), op: 'create', set: { batch, ots } });

describe('the anchored state on the timeline', () => {
  it('without a timestamp fact nothing changes, and the proof reader is not even loaded', async () => {
    const { s, mum } = build();
    expect(await states(s, mum)).toEqual({ waiting: 'not-yet-confirmed', covered: 'confirmed' });
    expect(await loadAnchors(snapshotOf(s), timeline(snapshotOf(s), mum, {}, 'UTC'))).toBe(NO_ANCHORS);
    expect(replays()).toBe(0);
  });

  it('a proof that attests a Bitcoin block makes the batch\'s items anchored at that block', async () => {
    const { s, mum, batchId } = build();
    stamp(s, 5, batchId, otsBase64(bitcoinLeaf(358391), batchId));
    expect(await states(s, mum)).toEqual({ waiting: 'not-yet-confirmed', covered: { kind: 'anchored', height: 358391 } });
  });

  it('a proof that only promises shows the batch as confirmed, timestamp pending', async () => {
    const { s, mum, batchId } = build();
    stamp(s, 5, batchId, otsBase64(pendingLeaf(), batchId));
    expect((await states(s, mum)).covered).toBe('timestamp-pending');
  });

  it('upgrading is an edit of the same fact: pending, then anchored', async () => {
    const { s, mum, batchId } = build();
    stamp(s, 5, batchId, otsBase64(pendingLeaf(), batchId));
    expect((await states(s, mum)).covered).toBe('timestamp-pending');
    s.fact('mumPhone', 'mum', 'family', { type: 'timestamp', item: itemId(5), op: 'edit', set: { ots: otsBase64([0xff, ...pendingLeaf(), ...bitcoinLeaf(900001)], batchId) } });
    expect((await states(s, mum)).covered).toEqual({ kind: 'anchored', height: 900001 });
  });

  it('a proof that does not commit to its batch is ignored: the item stays confirmed', async () => {
    const { s, mum, batchId } = build();
    const other = batchId.replace(/.$/, (c) => (c === '0' ? '1' : '0'));
    stamp(s, 5, batchId, otsBase64(bitcoinLeaf(358391), other)); // a real-looking proof, but for another digest
    expect((await states(s, mum)).covered).toBe('confirmed');
    // The OpenTimestamps project's own hello-world proof names a block too, and is about some other file.
    stamp(s, 6, batchId, helloWorld);
    expect((await states(s, mum)).covered).toBe('confirmed');
  });

  it('a timestamp fact filed in another person\'s vault does not anchor this person\'s batch', async () => {
    const { s, mum, batchId } = build();
    s.fact('samPhone', 'sam', 'own', { type: 'timestamp', item: itemId(5), op: 'create', set: { batch: batchId, ots: otsBase64(bitcoinLeaf(1), batchId) } });
    expect((await states(s, mum)).covered).toBe('confirmed');
  });

  it('an unreadable proof, or a later bad edit, never removes a good proof that stands', async () => {
    const { s, mum, batchId } = build();
    stamp(s, 5, batchId, 'AAAA');
    expect((await states(s, mum)).covered).toBe('confirmed');
    stamp(s, 6, batchId, otsBase64(bitcoinLeaf(777), batchId));
    s.fact('mumPhone', 'mum', 'family', { type: 'timestamp', item: itemId(6), op: 'edit', set: { ots: 'AAAA' } });
    expect((await states(s, mum)).covered).toEqual({ kind: 'anchored', height: 777 });
  });

  it('with several proofs, the lowest attested block is shown', async () => {
    const { s, mum, batchId } = build();
    stamp(s, 5, batchId, otsBase64(bitcoinLeaf(900), batchId));
    stamp(s, 6, batchId, otsBase64([0xff, ...bitcoinLeaf(850), ...bitcoinLeaf(870)], batchId));
    expect((await states(s, mum)).covered).toEqual({ kind: 'anchored', height: 850 });
  });

  it('a fact not yet in a batch is never anchored, whatever the timestamps say', async () => {
    const { s, mum, batchId } = build();
    stamp(s, 5, batchId, otsBase64(bitcoinLeaf(1), batchId));
    expect((await states(s, mum)).waiting).toBe('not-yet-confirmed');
  });

  it('the same snapshot reads differently with and without the anchors', async () => {
    const { s, mum, batchId } = build();
    stamp(s, 5, batchId, otsBase64(bitcoinLeaf(42), batchId));
    const snap = snapshotOf(s);
    const confirmationOfCovered = (a = NO_ANCHORS) => withAnchors(snap, timeline(snap, mum, {}, 'UTC'), a).flatMap((m) => m.items).find((i) => i.kind === 'entry' && i.title === 'covered')!.confirmation;
    expect(confirmationOfCovered()).toBe('confirmed');
    expect(confirmationOfCovered(await loadAnchors(snap, timeline(snap, mum, {}, 'UTC')))).toEqual({ kind: 'anchored', height: 42 });
    expect(confirmationOfCovered()).toBe('confirmed');
  });

  it('laying anchors over a timeline leaves the cached timeline as it was, and unchanged items are the same objects', async () => {
    const { s, mum, batchId } = build();
    stamp(s, 5, batchId, otsBase64(bitcoinLeaf(42), batchId));
    const snap = snapshotOf(s);
    const plain = timeline(snap, mum, {}, 'UTC');
    const laid = withAnchors(snap, plain, await loadAnchors(snap, plain));
    expect(plain.flatMap((m) => m.items).map((i) => i.confirmation)).not.toContainEqual({ kind: 'anchored', height: 42 });
    const waiting = (months: readonly (typeof plain)[number][]) => months.flatMap((m) => m.items).find((i) => i.kind === 'entry' && i.title === 'waiting');
    expect(waiting(laid)).toBe(waiting(plain)); // an item whose state did not change is not copied
    expect(withAnchors(snap, plain, NO_ANCHORS)).toBe(plain);
    expect(timeline(snap, mum, {}, 'UTC').flatMap((m) => m.items).map((i) => i.confirmation)).toEqual(plain.flatMap((m) => m.items).map((i) => i.confirmation)); // the cached items are untouched
  });

  it('a batch covers an edited entry\'s earlier version and its latest: each version takes its own batch\'s state', async () => {
    const { s, mum, batchId } = build();
    stamp(s, 5, batchId, otsBase64(bitcoinLeaf(10), batchId));
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(1), op: 'edit', set: { text: 'covered, then changed' } });
    const snap = snapshotOf(s);
    const entry = withAnchors(snap, timeline(snap, mum, {}, 'UTC'), await loadAnchors(snap, timeline(snap, mum, {}, 'UTC'))).flatMap((m) => m.items).find((i) => i.kind === 'entry' && i.id === itemId(1))!;
    expect(entry.confirmation).toBe('not-yet-confirmed'); // the edit is not batched yet
    expect(entry.kind === 'entry' && entry.earlier.map((e) => e.confirmation)).toEqual([{ kind: 'anchored', height: 10 }]);
  });
});

describe('stored proofs', () => {
  it('keeps every standing proof of a shown batch, newest first, once each, and only for a well-formed batch id', () => {
    const { s, mum, batchId } = build();
    stamp(s, 5, batchId, 'AAAA');
    s.fact('mumPhone', 'mum', 'family', { type: 'timestamp', item: itemId(5), op: 'edit', set: { ots: 'BBBB' } });
    s.fact('mumPhone', 'mum', 'family', { type: 'timestamp', item: itemId(5), op: 'edit', set: { ots: 'AAAA' } });
    stamp(s, 6, 'not a batch id', 'CCCC');
    const snap = snapshotOf(s);
    const proofs = storedProofs(snap, shownBatches(snap, timeline(snap, mum, {}, 'UTC')));
    expect([...proofs.entries()].map(([k, v]) => [k, v.map((p) => p.ots)])).toEqual([[anchorKey(mum, batchId), ['AAAA', 'BBBB']]]);
    expect(hexBytes(batchId)).toHaveLength(32);
  });

  it('a batch that no item on the timeline sits in is not wanted, and its proofs are not even collected', () => {
    const { s, mum, batchId } = build();
    const elsewhere = 'ab'.repeat(32);
    stamp(s, 5, batchId, 'AAAA');
    stamp(s, 6, elsewhere, 'BBBB');
    const snap = snapshotOf(s);
    const wanted = shownBatches(snap, timeline(snap, mum, {}, 'UTC'));
    expect([...wanted]).toEqual([anchorKey(mum, batchId)]);
    expect([...storedProofs(snap, wanted).keys()]).toEqual([anchorKey(mum, batchId)]);
  });
});

// Spec 03 §5: reading proofs is bounded in total, not only per proof. Every `timestamp` fact a member can write is hostile input to everyone who holds the vault.
describe('bounded work', () => {
  const sha = (n: number): string => n.toString(16).padStart(64, 'c');
  const everything = (snap: ReturnType<typeof snapshotOf>, mum: string) => timeline(snap, mum, {}, 'UTC');

  it('many hostile proofs with random batch values, or a start that is not the batch id, cost no replay at all', async () => {
    const { s, mum, batchId } = build();
    const heavy = (digest: string): string => otsBase64([...Array.from({ length: 200 }, () => [0xf0, 0x01, 0x01]).flat(), ...bitcoinLeaf(1)], digest);
    for (let i = 0; i < 150; i++) stamp(s, 100 + i, sha(i), heavy(sha(i))); // a batch id nobody has, and a proof that matches it
    for (let i = 0; i < 40; i++) stamp(s, 300 + i, batchId, heavy(sha(1000 + i))); // the shown batch, but a proof that starts somewhere else
    stamp(s, 400, batchId, 'AAAA');
    stamp(s, 401, batchId, '!'.repeat(70000));
    const snap = snapshotOf(s);
    expect(await loadAnchors(snap, everything(snap, mum))).toBe(NO_ANCHORS);
    expect(replays()).toBe(0);
    expect((await states(s, mum)).covered).toBe('confirmed');
  });

  it(`at most ${MAX_PROOFS_PER_BATCH} proofs are replayed for a batch, the newest first`, async () => {
    const { s, mum, batchId } = build();
    for (let i = 0; i < 7; i++) stamp(s, 10 + i, batchId, otsBase64(bitcoinLeaf(5000 + i), batchId)); // heights 5000..5006, the oldest lowest
    const snap = snapshotOf(s);
    const anchors = await loadAnchors(snap, everything(snap, mum));
    expect(replays()).toBe(MAX_PROOFS_PER_BATCH);
    expect(anchors.get(anchorKey(mum, batchId))).toEqual({ kind: 'anchored', height: 5003 }); // 5006, 5005, 5004, 5003 were read
  });

  it('proofs that fail the header check do not use up a batch\'s allowance', async () => {
    const { s, mum, batchId } = build();
    stamp(s, 10, batchId, otsBase64(bitcoinLeaf(6001), batchId));
    for (let i = 0; i < 20; i++) stamp(s, 20 + i, batchId, otsBase64(bitcoinLeaf(1), sha(i))); // newer, but about nothing
    const snap = snapshotOf(s);
    expect((await loadAnchors(snap, everything(snap, mum))).get(anchorKey(mum, batchId))).toEqual({ kind: 'anchored', height: 6001 });
    expect(replays()).toBe(1);
  });

  /** 100 batches (one entry each, dated one day apart from 1 June, so the oldest entry is the first), each stamped at its own block (7000 + n). */
  async function hundred() {
    const s = scenario();
    s.standardFamily();
    const mum = s.fx.people.mum.pubkey;
    const dates: string[] = [];
    for (let i = 0; i < 100; i++) {
      const date = new Date(Date.UTC(2026, 5, 1 + i)).toISOString().slice(0, 10);
      dates.push(date);
      s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(1000 + i), op: 'create', set: { date, mode: 'write', title: `batched ${i}`, text: `batched ${i}` } });
      s.batch('mumPhone');
      const id = snapshotOf(s).ledger.chainFor(s.fx.devices.mumPhone.pubkey, mum).at(-1)!.eventId;
      stamp(s, 2000 + i, id, otsBase64(bitcoinLeaf(7000 + i), id));
    }
    return { s, mum, dates, snap: snapshotOf(s) };
  }
  /** The rows of the batches, as `title -> confirmation words`, in the order the timeline shows them (newest first). */
  const rowsOf = (snap: ReturnType<typeof snapshotOf>, mum: string, anchors: Awaited<ReturnType<typeof loadAnchors>>, filters = {}) =>
    withAnchors(snap, timeline(snap, mum, filters, 'UTC'), anchors).flatMap((m) => m.items).flatMap((i) => (i.kind === 'entry' && i.title.startsWith('batched') ? [[i.title, confirmationWords(i.confirmation)] as const] : []));

  it(`a timeline of 100 stamped batches replays at most ${MAX_PROOFS_PER_LOAD} proofs in a load, and the newest rows are the ones shown as Anchored`, async () => {
    const { mum, snap } = await hundred();
    const anchors = await loadAnchors(snap, timeline(snap, mum, {}, 'UTC'));
    expect(replays()).toBe(MAX_PROOFS_PER_LOAD);
    expect(anchors.size).toBe(MAX_PROOFS_PER_LOAD);
    const rows = rowsOf(snap, mum, anchors);
    expect(rows).toHaveLength(100);
    // Newest first: batched 99 down to batched 36 are anchored (blocks 7099 down to 7036), the 36 oldest are still plainly confirmed.
    expect(rows.slice(0, MAX_PROOFS_PER_LOAD)).toEqual(Array.from({ length: MAX_PROOFS_PER_LOAD }, (_, k) => [`batched ${99 - k}`, `Anchored in Bitcoin block ${7099 - k}`]));
    expect(rows.slice(MAX_PROOFS_PER_LOAD).every(([, words]) => !words.startsWith('Anchored'))).toBe(true);
  }, 60_000);

  it('a reading made before does not use up the budget: a load that reaches further down replays only what is new, so every batch ends up anchored', async () => {
    const { mum, dates, snap } = await hundred();
    // The oldest 50 batches come into view first (a date range): 50 replays, all of them anchored.
    const old = await loadAnchors(snap, timeline(snap, mum, { to: dates[49]! }, 'UTC'));
    expect(replays()).toBe(50);
    expect(old.size).toBe(50);
    // Then everything: those 50 are read from memory and cost nothing, so the budget goes to the 50 newest (it would have run out after 14 if they were counted).
    vi.mocked(readProof).mockClear();
    const all = await loadAnchors(snap, timeline(snap, mum, {}, 'UTC'));
    expect(replays()).toBe(50);
    expect(all.size).toBe(100);
    expect(rowsOf(snap, mum, all).every(([, words]) => words.startsWith('Anchored'))).toBe(true);
    // And a third load replays nothing.
    vi.mocked(readProof).mockClear();
    expect((await loadAnchors(snap, timeline(snap, mum, {}, 'UTC'))).size).toBe(100);
    expect(replays()).toBe(0);
  }, 60_000);

  it('the readings kept outnumber the most batches a timeline can hold stamped (the turn-on backfill stamps up to 500), or each load would evict the newest readings it relied on', () => {
    expect(MAX_REMEMBERED).toBeGreaterThanOrEqual(2 * 500);
  });

  it('older months that come into view later have their anchors loaded too, the newest still being kept', async () => {
    const { mum, dates, snap } = await hundred();
    // Only the newest month in view first: June 1 + 99 days is 8 September, so September holds the last 8 days of the 100.
    const newest = await loadAnchors(snap, timeline(snap, mum, { from: '2026-09-01' }, 'UTC'));
    expect(replays()).toBe(8);
    expect(rowsOf(snap, mum, newest, { from: '2026-09-01' }).every(([, words]) => words.startsWith('Anchored'))).toBe(true);
    // Then the person widens the range back to the start: the older months load, newest first, within the budget (92 older, 64 this load; the 8 are remembered).
    vi.mocked(readProof).mockClear();
    const wider = await loadAnchors(snap, timeline(snap, mum, { from: dates[0]! }, 'UTC'));
    expect(replays()).toBe(MAX_PROOFS_PER_LOAD);
    expect(wider.size).toBe(8 + MAX_PROOFS_PER_LOAD);
    // Only a batch in view is read at all: a window of one old month reads that month's batches and nothing newer.
    vi.mocked(readProof).mockClear();
    const june = await loadAnchors(snap, timeline(snap, mum, { from: '2026-06-01', to: '2026-06-30' }, 'UTC'));
    expect(june.size).toBeLessThanOrEqual(30);
    expect([...june.keys()].length).toBe(june.size);
    expect(replays()).toBeLessThanOrEqual(30);
  }, 60_000);

  it('a proof already replayed is not replayed again for a later snapshot, and the answer is the same', async () => {
    const { s, mum, batchId } = build();
    stamp(s, 5, batchId, otsBase64(bitcoinLeaf(8001), batchId));
    stamp(s, 6, batchId, otsBase64(pendingLeaf('https://memo.invalid'), batchId));
    const first = snapshotOf(s);
    expect((await loadAnchors(first, everything(first, mum))).get(anchorKey(mum, batchId))).toEqual({ kind: 'anchored', height: 8001 });
    expect(replays()).toBe(2);
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(3), op: 'create', set: { date: '2026-10-05', mode: 'write', text: 'a new snapshot' } });
    const second = snapshotOf(s);
    expect(second).not.toBe(first);
    expect((await loadAnchors(second, everything(second, mum))).get(anchorKey(mum, batchId))).toEqual({ kind: 'anchored', height: 8001 });
    expect(replays()).toBe(2);
    // An edit is a new fact with new text: only that is replayed.
    s.fact('mumPhone', 'mum', 'family', { type: 'timestamp', item: itemId(5), op: 'edit', set: { ots: otsBase64(bitcoinLeaf(8000), batchId) } });
    const third = snapshotOf(s);
    expect((await loadAnchors(third, everything(third, mum))).get(anchorKey(mum, batchId))).toEqual({ kind: 'anchored', height: 8000 });
    expect(replays()).toBe(3);
  });

  it('a new snapshot does not briefly lose the anchors: the previous answer lays over the new snapshot the same way', async () => {
    const { s, mum, batchId } = build();
    stamp(s, 5, batchId, otsBase64(bitcoinLeaf(8101), batchId));
    const first = snapshotOf(s);
    const previous = await loadAnchors(first, everything(first, mum));
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(3), op: 'create', set: { date: '2026-10-05', mode: 'write', text: 'new since' } });
    const second = snapshotOf(s);
    const plainMonths = everything(second, mum);
    const covered = (months: readonly (typeof plainMonths)[number][]) => months.flatMap((m) => m.items).find((i) => i.kind === 'entry' && i.title === 'covered')!.confirmation;
    // What the screen shows in the moment between the snapshot and the new answer: the old overlay, on the new snapshot.
    expect(covered(withAnchors(second, everything(second, mum), previous))).toEqual({ kind: 'anchored', height: 8101 });
    expect(covered(withAnchors(second, everything(second, mum), await loadAnchors(second, everything(second, mum))))).toEqual({ kind: 'anchored', height: 8101 });
  });
});

describe('what a proof is allowed to say', () => {
  const unknownLeaf = (): number[] => [0x00, ...hexBytes('0102030405060708'), ...varbytes([9, 9])];

  it('a proof whose only attestations are of an unknown notary is not a timestamp at all: the item stays plainly confirmed', async () => {
    const { s, mum, batchId } = build();
    stamp(s, 5, batchId, otsBase64(unknownLeaf(), batchId));
    expect((await states(s, mum)).covered).toBe('confirmed');
  });

  it('an unknown notary beside a real promise still reads as pending, and beside a block as anchored', async () => {
    const { s, mum, batchId } = build();
    stamp(s, 5, batchId, otsBase64([0xff, ...unknownLeaf(), ...pendingLeaf('https://beside.invalid')], batchId));
    expect((await states(s, mum)).covered).toBe('timestamp-pending');
    stamp(s, 6, batchId, otsBase64([0xff, ...unknownLeaf(), ...bitcoinLeaf(8201)], batchId));
    expect((await states(s, mum)).covered).toEqual({ kind: 'anchored', height: 8201 });
  });

  it('a Bitcoin attestation counts only when what it commits to is exactly 32 bytes', async () => {
    const { s, mum, batchId } = build();
    // Append one byte first: the message at the attestation is 33 bytes, which cannot be a merkle root.
    stamp(s, 5, batchId, otsBase64([0xf0, ...varbytes([7]), ...bitcoinLeaf(8301)], batchId));
    expect((await states(s, mum)).covered).toBe('confirmed');
    // Hash it again and it is 32 bytes: counted.
    stamp(s, 6, batchId, otsBase64([0x08, ...bitcoinLeaf(8302)], batchId));
    expect((await states(s, mum)).covered).toEqual({ kind: 'anchored', height: 8302 });
  });

  it('a short Bitcoin attestation beside a promise leaves the promise', async () => {
    const { s, mum, batchId } = build();
    stamp(s, 5, batchId, otsBase64([0xff, 0xf0, ...varbytes([7]), ...bitcoinLeaf(8401), ...pendingLeaf('https://short.invalid')], batchId));
    expect((await states(s, mum)).covered).toBe('timestamp-pending');
  });
});
