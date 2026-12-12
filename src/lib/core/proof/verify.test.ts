import { describe, expect, it } from 'vitest';
import { signDeterministic } from '../../../../test/deterministic-sign';
import { newDeviceKey } from '../events/fact-event';
import { newId } from '../keys/vault';
import { PROOF_LIMITS, PROOF_MAX_BYTES, type ProofFile } from './format';
import { MAX_WORK_BYTES } from './ots';
import { MAX_PROOF_WORK_PER_FILE, MAX_PROOFS_PER_BATCH, type ProofProblem, verifyProof } from './verify';
import { BITCOIN_TAG, bitcoinLeaf, cat, hexBytes, otsBase64, otsFile, pendingLeaf, varbytes, varuint } from '../../../../test/fixtures/ots-build';
import * as vectors from '../../../../test/fixtures/ots-vectors';
import { sha256 } from '@noble/hashes/sha2.js';
import { fromHex, toBase64, toHex } from '../bytes';
import { batch, bindingOf, disclosed, entry, factKey, link, photo, proofFile, seal, T0, validBundle, withheld, world } from '../../../../test/fixtures/proof';
import { deviceItem } from './util';

// spec 10 §5: every check of the verify screen, over bundles made with the codebase's own sealing, batching and signing.

const run = (file: ProofFile | string) => verifyProof(typeof file === 'string' ? file : JSON.stringify(file));
const kinds = (ps: readonly ProofProblem[]) => ps.map((p) => p.kind);
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

describe('verifyProof: a valid bundle', () => {
  it('checks every signature, chain and hash, shows disclosed text and withholds the rest', () => {
    const { file, a, b, w } = validBundle();
    const r = run(file);
    expect(r.problems).toEqual([]);
    // No timestamp in the file: none of the items has a Bitcoin timestamp, and there is no "checks out".
    expect(r.headline).toEqual({ kind: 'bitcoin', n: 0, m: 2 });
    expect(r.person).toBe(w.person.pubkey);
    expect(r.name).toBe('Sam');
    expect(r.devices).toEqual([{ device: w.device.pubkey, attributed: true, labelConfirmed: true, label: 'Kitchen tablet', platform: 'web', length: 1, gaps: [], forks: [], cut: null, removalPending: false, linkedBy: [w.person.pubkey] }]);
    const shown = r.items.find((i) => i.item === a)!;
    expect(shown).toMatchObject({ type: 'entry', withheld: 'none', confirmed: true, anchor: { kind: 'none' }, failed: false });
    expect(shown.current).toMatchObject({ op: 'current', title: 'Bird box', text: 'Built a bird box.', date: '2026-11-01' });
    expect(shown.versions).toHaveLength(1);
    expect(shown.versions[0]).toMatchObject({ state: 'confirmed', batchN: 1, signer: w.person.pubkey, device: w.device.pubkey });
    expect(shown.versions[0]!.shown).toMatchObject({ op: 'create', title: 'Bird box', text: 'Built a bird box.', date: '2026-11-01' });
    const hidden = r.items.find((i) => i.item === b)!;
    expect(hidden).toMatchObject({ withheld: 'all', confirmed: true, failed: false, current: null });
    // Earlier revisions are carried: two versions, oldest first, neither readable.
    expect(hidden.versions).toHaveLength(2);
    expect(hidden.versions.every((v) => v.shown === null)).toBe(true);
    expect(hidden.versions[0]!.createdAt).toBeLessThan(hidden.versions[1]!.createdAt);
  });

  it('orders a disclosed item\'s revisions by l and shows the current one last', () => {
    const w = world('proof-revisions');
    const item = newId(w.rng);
    const v1 = entry(w, item, { title: 'Kite', text: 'First go.' });
    const v2 = entry(w, item, { text: 'Second go, it flew.' }, 'edit');
    const b1 = batch(w, 1, null, 1, w.facts.length);
    const r = run(proofFile(w, { items: [{ item, type: 'entry', facts: disclosed(w, [v2, v1]) }] }, [b1]));
    expect(r.problems).toEqual([]);
    expect(r.items[0]!.versions.map((v) => v.shown?.text)).toEqual(['First go.', 'Second go, it flew.']);
    // What it says now is the app's own fold of both: the create's title and the edit's text.
    expect(r.items[0]!.current).toMatchObject({ title: 'Kite', text: 'Second go, it flew.' });
  });

  it('chooses the latest version of a fully withheld item the same way whatever order the file lists its facts in', () => {
    const w = world('proof-withheld-order');
    const item = newId(w.rng);
    const f1 = entry(w, item, { title: 'Kite', text: 'First go.' });
    const b1 = batch(w, 1, null, 1, w.facts.length);
    // The second version is in no batch yet, so it is the newer, and the item says what it says: not yet confirmed, with no timestamp, though the first has a Bitcoin block.
    const f2 = entry(w, item, { text: 'Second go.' }, 'edit');
    const stamp = { batch: b1.id, ots: otsBase64(bitcoinLeaf(77), b1.id) };
    const results = [[f1, f2], [f2, f1]].map((order) => run({ ...proofFile(w, { items: [{ item, type: 'entry', facts: withheld(order) }] }, [b1]), timestamps: [stamp] }));
    for (const r of results) {
      expect(r.problems).toEqual([]);
      expect(r.items[0]!.withheld).toBe('all');
      expect(r.items[0]!.versions.map((v) => [v.id, v.state, v.anchor.kind])).toEqual([[f1.id, 'confirmed', 'bitcoin'], [f2.id, 'pending', 'none']]);
      expect(r.items[0]!.anchor).toEqual({ kind: 'none' });
      expect(r.headline).toEqual({ kind: 'bitcoin', n: 0, m: 1 });
    }
    expect(results[1]).toEqual(results[0]);
  });

  it('a proof built over the batch id with a Bitcoin attestation shows its block, not checked against Bitcoin, and the headline never says the file checks out', () => {
    const { file, batch1 } = validBundle('proof-ts');
    const r = run({ ...file, timestamps: [{ batch: batch1.id, ots: otsBase64(bitcoinLeaf(358391), batch1.id) }] });
    expect(r.problems).toEqual([]);
    expect(r.items.every((i) => i.anchor.kind === 'bitcoin' && i.anchor.height === 358391)).toBe(true);
    expect(r.items.flatMap((i) => i.versions).every((v) => v.anchor.kind === 'bitcoin')).toBe(true);
    expect(r.headline).toEqual({ kind: 'bitcoin', n: 2, m: 2 });
    expect(r.headline.kind).not.toBe('checks-out');
  });

  it('a proof with only a calendar promise is pending, and the headline does not count it', () => {
    const { file, batch1 } = validBundle('proof-ts-pending');
    const r = run({ ...file, timestamps: [{ batch: batch1.id, ots: otsBase64(pendingLeaf(), batch1.id) }] });
    expect(r.problems).toEqual([]);
    expect(r.items.every((i) => i.anchor.kind === 'pending')).toBe(true);
    expect(r.headline).toEqual({ kind: 'bitcoin', n: 0, m: 2 });
  });

  it('a proof of an unknown notary only, or a Bitcoin attestation on a message that is not a merkle root, is no timestamp', () => {
    const { file, batch1 } = validBundle('proof-ts-unknown');
    const unknown = [0x00, ...hexBytes('0102030405060708'), ...varbytes([1, 2, 3])];
    const r = run({ ...file, timestamps: [{ batch: batch1.id, ots: otsBase64(unknown, batch1.id) }] });
    expect(r.problems).toEqual([]);
    expect(r.items.every((i) => i.anchor.kind === 'none')).toBe(true);
    // Hashing with RIPEMD-160 gives a 20-byte message: a Bitcoin attestation there is not a merkle root.
    const short = run({ ...file, timestamps: [{ batch: batch1.id, ots: otsBase64([0x03, ...bitcoinLeaf(5)], batch1.id) }] });
    expect(short.problems).toEqual([]);
    expect(short.items.every((i) => i.anchor.kind === 'none')).toBe(true);
  });

  it('a proof with a promise and a block, or two blocks, shows the lowest block, and keeps the higher ones for the online check', () => {
    const { file, batch1 } = validBundle('proof-ts-best');
    const tree = [0xff, ...pendingLeaf(), 0xff, ...bitcoinLeaf(900), ...bitcoinLeaf(700)];
    const r = run({ ...file, timestamps: [{ batch: batch1.id, ots: otsBase64(tree, batch1.id) }] });
    expect(r.problems).toEqual([]);
    expect(r.items[0]!.anchor).toEqual({ kind: 'bitcoin', height: 700, roots: [batch1.id], higher: [{ height: 900, roots: [batch1.id] }] });
    // Two proofs for the batch: the lowest block of either.
    const two = run({ ...file, timestamps: [{ batch: batch1.id, ots: otsBase64(bitcoinLeaf(800), batch1.id) }, { batch: batch1.id, ots: otsBase64(bitcoinLeaf(600), batch1.id) }] });
    expect(two.items[0]!.anchor).toEqual({ kind: 'bitcoin', height: 600, roots: [batch1.id], higher: [{ height: 800, roots: [batch1.id] }] });
  });

  it('keeps every distinct claim for the lowest block, in a fixed order, so the online check can need all of them and the file\'s order decides nothing', () => {
    const { file, batch1 } = validBundle('proof-ts-roots');
    const hashed = toHex(sha256(fromHex(batch1.id)));
    // One proof saying two things about block 700 (the digest itself, and its SHA-256), and a higher block beside them.
    const tree = [0xff, ...bitcoinLeaf(900), 0xff, ...bitcoinLeaf(700), 0x08, ...bitcoinLeaf(700)];
    const r = run({ ...file, timestamps: [{ batch: batch1.id, ots: otsBase64(tree, batch1.id) }] });
    expect(r.problems).toEqual([]);
    expect(r.items[0]!.anchor).toEqual({ kind: 'bitcoin', height: 700, roots: [batch1.id, hashed].sort(), higher: [{ height: 900, roots: [batch1.id] }] });
    // The same claims split over two proofs, in either order, give the same answer; a duplicate claim is one.
    const a = { batch: batch1.id, ots: otsBase64(bitcoinLeaf(700), batch1.id) };
    const b = { batch: batch1.id, ots: otsBase64([0x08, ...bitcoinLeaf(700)], batch1.id) };
    const c = { batch: batch1.id, ots: otsBase64([0xff, ...bitcoinLeaf(700), ...bitcoinLeaf(701)], batch1.id) };
    const ab = run({ ...file, timestamps: [a, b] }).items[0]!.anchor;
    expect(run({ ...file, timestamps: [b, a] }).items[0]!.anchor).toEqual(ab);
    expect(ab).toEqual({ kind: 'bitcoin', height: 700, roots: [batch1.id, hashed].sort() });
    // A higher block in a third proof joins the claims, whichever order the proofs come in; the shown block is still the lowest.
    const abc = run({ ...file, timestamps: [a, b, c] }).items[0]!.anchor;
    expect(run({ ...file, timestamps: [c, b, a] }).items[0]!.anchor).toEqual(abc);
    expect(abc).toEqual({ kind: 'bitcoin', height: 700, roots: [batch1.id, hashed].sort(), higher: [{ height: 701, roots: [batch1.id] }] });
  });

  it('a proof for another batch is a problem, whether it is a real proof of something else or one built over another id', () => {
    const { file, batch1 } = validBundle('proof-ts-other');
    for (const ots of [vectors.helloWorld, vectors.twoCalendars, otsBase64(bitcoinLeaf(5), 'cd'.repeat(32)), toBase64(otsFile(bitcoinLeaf(5), hexBytes(batch1.id), 0x03))]) {
      const r = run({ ...file, timestamps: [{ batch: batch1.id, ots }] });
      expect(kinds(r.problems)).toEqual(['timestamp-batch']);
      expect(r.headline).toEqual({ kind: 'problems' });
      expect(r.items.every((i) => i.anchor.kind === 'none')).toBe(true);
    }
  });

  it('a proof that cannot be read is a problem and never throws', () => {
    const { file, batch1 } = validBundle('proof-ts-garbage');
    const good = otsFile(bitcoinLeaf(5), hexBytes(batch1.id));
    const cases = [
      toBase64(cat(good, [0x00])), // bytes after the tree
      toBase64(good.subarray(0, good.length - 3)), // cut short
      toBase64(otsFile([0x08, ...bitcoinLeaf(5)].slice(0, 1), hexBytes(batch1.id))), // a tree that stops after an operation
      toBase64(otsFile([0x67, ...bitcoinLeaf(5)], hexBytes(batch1.id))), // an operation the reader refuses
      toBase64(otsFile([0x00, ...BITCOIN_TAG, ...varbytes([0xff])], hexBytes(batch1.id))), // a bad attestation payload
    ];
    for (const ots of cases) {
      const r = run({ ...file, timestamps: [{ batch: batch1.id, ots }] });
      expect(kinds(r.problems)).toEqual(['timestamp-unreadable']);
      expect(r.headline).toEqual({ kind: 'problems' });
      expect(r.items.every((i) => i.anchor.kind === 'none')).toBe(true);
    }
    // Not opening like a proof at all is caught by the header check: it does not belong to the batch.
    for (const ots of ['AAAA', 'AE9wZW5UaW1lc3RhbXBz', 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA']) {
      const r = run({ ...file, timestamps: [{ batch: batch1.id, ots }] });
      expect(kinds(r.problems)).toEqual(['timestamp-batch']);
    }
  });

  it('a proof that starts from the batch id but is hostile within the reader\'s bounds is a problem, not a hang', () => {
    const { file, batch1 } = validBundle('proof-ts-deep');
    // 300 nested hashes: past the depth bound.
    const deep = cat(new Array(300).fill(0x08), bitcoinLeaf(1));
    const r = run({ ...file, timestamps: [{ batch: batch1.id, ots: toBase64(otsFile(deep, hexBytes(batch1.id))) }] });
    expect(kinds(r.problems)).toEqual(['timestamp-unreadable']);
  });

  it('a timestamp counts only for the batch that covers the version on the chain followed, not for a fork beside it', () => {
    const w = world('proof-ts-fork');
    const item = newId(w.rng);
    const f1 = entry(w, item, { title: 'One', text: 'one' });
    const b1 = batch(w, 1, null, 1, 2);
    const f2 = entry(w, item, { text: 'two' }, 'edit');
    const b2 = batch(w, 2, b1, 3, 3);
    const f3 = entry(w, item, { text: 'three' }, 'edit');
    const b3 = batch(w, 3, b2, 4, 4);
    // A second batch at n = 2 over the same fact (another salt) with no continuation: the shorter branch, not followed.
    const alt = batch(w, 2, b1, 3, 3);
    const file = proofFile(w, { items: [{ item, type: 'entry', facts: disclosed(w, [f1, f2, f3]) }] }, [b1, alt, b2, b3]);
    const stamp = (id: string) => ({ batch: id, ots: otsBase64(bitcoinLeaf(10), id) });
    const onSide = run({ ...file, timestamps: [stamp(alt.id)] });
    expect(onSide.items[0]!.versions.map((v) => [v.batchN, v.anchor.kind])).toEqual([[1, 'none'], [2, 'none'], [3, 'none']]);
    const onChain = run({ ...file, timestamps: [stamp(b2.id)] });
    expect(onChain.items[0]!.versions.map((v) => [v.batchN, v.anchor.kind])).toEqual([[1, 'none'], [2, 'bitcoin'], [3, 'none']]);
    // The item says what its latest version's batch says, so a proof for an earlier batch alone leaves the item with no timestamp.
    expect(onChain.items[0]!.anchor).toEqual({ kind: 'none' });
    // (The fork beside the chain is itself reported, so this file's headline is "has problems" whatever its timestamps say.)
    expect(kinds(onChain.problems)).toEqual(['fork']);
    const latest = run({ ...file, timestamps: [stamp(b3.id)] });
    expect(latest.items[0]!.anchor).toEqual({ kind: 'bitcoin', height: 10, roots: [b3.id] });
  });

  it('reads at most four proofs for a batch; the rest are not read and count for nothing', () => {
    const { file, batch1 } = validBundle('proof-ts-cap-batch');
    expect(MAX_PROOFS_PER_BATCH).toBe(4);
    const proofs = (heights: number[]) => heights.map((h) => ({ batch: batch1.id, ots: otsBase64(bitcoinLeaf(h), batch1.id) }));
    // The fifth proof would be the lowest block, and is garbage besides: neither shows.
    const r = run({ ...file, timestamps: [...proofs([40, 30, 20, 10]), { batch: batch1.id, ots: otsBase64(bitcoinLeaf(1), batch1.id) }, { batch: batch1.id, ots: toBase64(otsFile([0x67], hexBytes(batch1.id))) }] });
    expect(r.problems).toEqual([]);
    // (Only the four proofs that were read: their blocks 10 to 40, and neither the fifth nor the garbage after it.)
    expect(r.items[0]!.anchor).toEqual({ kind: 'bitcoin', height: 10, roots: [batch1.id], higher: [20, 30, 40].map((height) => ({ height, roots: [batch1.id] })) });
    // The same text repeated is one proof, not four.
    const same = run({ ...file, timestamps: [...proofs([40, 40, 40, 40, 40]), ...proofs([30])] });
    expect(same.items[0]!.anchor).toEqual({ kind: 'bitcoin', height: 30, roots: [batch1.id], higher: [{ height: 40, roots: [batch1.id] }] });
  });

  it('reads the proofs of the batches the items sit in first, however many other timestamped batches the file carries', () => {
    const w = world('proof-ts-many');
    const batches: ReturnType<typeof batch>[] = [];
    let prev: ReturnType<typeof batch> | null = null;
    let from = 1;
    let last = '';
    let lastFact: ReturnType<typeof entry> | null = null;
    // 300 batches, each over one entry; the file includes only the last entry, but carries every batch and a timestamp for each.
    for (let i = 0; i < 300; i++) {
      last = newId(w.rng);
      lastFact = entry(w, last, { title: `T${i}`, text: 'x' });
      const b = batch(w, i + 1, prev, from, w.facts.length);
      from = w.facts.length + 1;
      batches.push(b);
      prev = b;
    }
    const file = proofFile(w, { items: [{ item: last, type: 'entry', facts: disclosed(w, [lastFact!]) }] }, batches);
    const timestamps = batches.map((b, i) => ({ batch: b.id, ots: otsBase64(bitcoinLeaf(1000 + i), b.id) }));
    const r = run({ ...file, timestamps });
    expect(r.problems).toEqual([]);
    expect(r.items[0]!.anchor).toEqual({ kind: 'bitcoin', height: 1299, roots: [batches[batches.length - 1]!.id] });
    expect(r.headline).toEqual({ kind: 'bitcoin', n: 1, m: 1 });
  });

  it('stops reading proofs once the file has used its replay budget, says so, and never reads as clean', () => {
    const w = world('proof-ts-budget');
    const items: ProofFile['items'] = [];
    const batches: ReturnType<typeof batch>[] = [];
    let prev: ReturnType<typeof batch> | null = null;
    let from = 1;
    const n = 30;
    // A valid proof that asks for about 3.6 MB of replay: a 4,000-byte message, then 900 branches that each add a byte to it.
    const heavy = (id: string, height: number): string => {
      const forks = Array.from({ length: 900 }, () => [0xff, 0xf0, 1, 0x01, ...bitcoinLeaf(1)]).flat();
      return otsBase64([0xff, ...bitcoinLeaf(height), 0xf0, ...varuint(3968), ...new Array(3968).fill(7), ...forks, 0xf0, 1, 0x01, ...bitcoinLeaf(1)], id);
    };
    for (let i = 0; i < n; i++) {
      const item = newId(w.rng);
      const f = entry(w, item, { title: `T${i}`, text: 'x' });
      const b = batch(w, i + 1, prev, from, w.facts.length);
      from = w.facts.length + 1;
      batches.push(b);
      prev = b;
      items.push({ item, type: 'entry', facts: disclosed(w, [f]) });
    }
    const file = proofFile(w, { items }, batches);
    const r = run({ ...file, timestamps: batches.map((b, i) => ({ batch: b.id, ots: heavy(b.id, 100 + i) })) });
    const read = r.items.filter((i) => i.anchor.kind === 'bitcoin').length;
    expect(read).toBeGreaterThan(10);
    expect(read).toBeLessThan(n);
    // Each of these costs 3.6 million bytes, and none is read unless a whole proof's worst case (4 MiB) still fits, so the total read never passes the budget.
    const cost = 4000 + 900 * 4001 + 4001;
    expect(read).toBe(Math.floor((MAX_PROOF_WORK_PER_FILE - MAX_WORK_BYTES) / cost) + 1);
    expect(read * cost).toBeLessThanOrEqual(MAX_PROOF_WORK_PER_FILE);
    expect(kinds(r.problems)).toEqual(['timestamps-over']);
    expect(r.headline).toEqual({ kind: 'problems' });
  });

  it('keeps one replay budget for the whole file, not one per batch: several proofs in each of several batches stop at the same total', () => {
    const w = world('proof-ts-budget-total');
    const items: ProofFile['items'] = [];
    const batches: ReturnType<typeof batch>[] = [];
    let prev: ReturnType<typeof batch> | null = null;
    let from = 1;
    const heavy = (id: string, height: number): string => {
      const forks = Array.from({ length: 900 }, () => [0xff, 0xf0, 1, 0x01, ...bitcoinLeaf(1)]).flat();
      return otsBase64([0xff, ...bitcoinLeaf(height), 0xf0, ...varuint(3968), ...new Array(3968).fill(7), ...forks, 0xf0, 1, 0x01, ...bitcoinLeaf(1)], id);
    };
    const cost = 4000 + 900 * 4001 + 4001;
    const n = 6;
    for (let i = 0; i < n; i++) {
      const item = newId(w.rng);
      const f = entry(w, item, { title: `T${i}`, text: 'x' });
      const b = batch(w, i + 1, prev, from, w.facts.length);
      from = w.facts.length + 1;
      batches.push(b);
      prev = b;
      items.push({ item, type: 'entry', facts: disclosed(w, [f]) });
    }
    // Four distinct proofs for each batch, the highest block first, so the block an item shows tells how many of its proofs were read.
    const timestamps = batches.flatMap((b, i) => [3, 2, 1, 0].map((d) => ({ batch: b.id, ots: heavy(b.id, 100 + 10 * i + d) })));
    const r = run({ ...proofFile(w, { items }, batches), timestamps });
    const totalRead = Math.floor((MAX_PROOF_WORK_PER_FILE - MAX_WORK_BYTES) / cost) + 1;
    expect(totalRead).toBe(18);
    // Batches 1 to 4 read all four proofs (16), the fifth two (18 in all), the sixth none: about 65 MB, not the 86 MB that four proofs for every batch would cost.
    const heights = r.items.map((i) => (i.anchor.kind === 'bitcoin' ? i.anchor.height : null));
    expect(heights).toEqual([100, 110, 120, 130, 142, null]);
    expect(totalRead * cost).toBeLessThanOrEqual(MAX_PROOF_WORK_PER_FILE);
    expect(kinds(r.problems)).toEqual(['timestamps-over']);
  });

  it('a proof for a batch that no device tied to the person owns is not read: it counts for nothing and adds no problem of its own', () => {
    const w = world('proof-ts-unlinked');
    const item = newId(w.rng);
    const f1 = entry(w, item, { title: 'Mine', text: 'mine' });
    const stranger = newDeviceKey(w.rng);
    const b1 = batch(w, 1, null, 1, 2, stranger);
    const items = [{ item, type: 'entry' as const, facts: disclosed(w, [f1]) }];
    const stamped = (ots: string) => run({ ...proofFile(w, { items }, [b1]), timestamps: [{ batch: b1.id, ots }] });
    const plain = run(proofFile(w, { items }, [b1]));
    // A readable proof and an unreadable one (right header, refused tree) leave the same problems as no proof at all.
    expect(stamped(otsBase64(bitcoinLeaf(5), b1.id)).problems).toEqual(plain.problems);
    expect(stamped(toBase64(otsFile([0x67], hexBytes(b1.id)))).problems).toEqual(plain.problems);
    expect(stamped(otsBase64(bitcoinLeaf(5), b1.id)).items[0]!.anchor).toEqual({ kind: 'none' });
    // A header that is not this batch's is still found out, since that costs nothing to see.
    expect(kinds(stamped(otsBase64(bitcoinLeaf(5), 'cd'.repeat(32))).problems)).toContain('timestamp-batch');
  });

  it('a timestamp for a batch the file does not carry is a problem', () => {
    const { file } = validBundle('proof-ts-stray');
    const r = run({ ...file, timestamps: [{ batch: 'ab'.repeat(32), ots: 'AAAA' }] });
    expect(kinds(r.problems)).toEqual(['timestamp']);
    expect(r.headline).toEqual({ kind: 'problems' });
  });
});

describe('verifyProof: tampering', () => {
  it('a changed ciphertext breaks the fact\'s signature', () => {
    const { file, a } = validBundle('proof-tamper');
    const bad = clone(file);
    const ev = bad.items[0]!.facts[0]!.event;
    ev.content = ev.content.slice(0, -8) + (ev.content.endsWith('AAAAAAA=') ? 'BBBBBBB=' : 'AAAAAAA=');
    const r = run(bad);
    expect(r.problems).toContainEqual({ kind: 'signature', item: a });
    expect(r.headline).toEqual({ kind: 'problems' });
  });

  it('a different fact re-signed by the device at the same counter is not the one its batch confirmed', () => {
    const w = world('proof-substitute');
    const item = newId(w.rng);
    entry(w, item, { title: 'Original', text: 'What was batched.' });
    const b1 = batch(w, 1, null, 1, w.facts.length);
    // The device signs a substitute at counter 2 (the fixture's counter is the fact count, so drop the original first).
    w.facts.pop();
    const forged = entry(w, item, { title: 'Original', text: 'Something else.' });
    const r = run(proofFile(w, { items: [{ item, type: 'entry', facts: disclosed(w, [forged]) }] }, [b1]));
    expect(r.problems).toEqual([{ kind: 'not-in-batch', item }]);
    expect(r.items[0]!.confirmed).toBe(false);
    // The substitute never becomes what the item says.
    expect(r.items[0]!.versions[0]!.state).toBe('refused');
    expect(r.items[0]!.current).toBeNull();
  });

  it('a wrong key is refused by the key commitment', () => {
    const { file, w, b1 } = validBundle('proof-wrong-key');
    const bad = clone(file);
    bad.items[0]!.facts[0]!.key = factKey(w, b1);
    const r = run(bad);
    expect(kinds(r.problems)).toEqual(['key']);
    expect(r.items[0]!.versions[0]!.shown).toBeNull();
  });

  it('a fact listed twice, in one item or under two withheld items, counts once and is a problem', () => {
    const { file, b, b1 } = validBundle('proof-duplicate');
    const twice = clone(file);
    twice.items[1]!.facts.push({ event: b1 });
    expect(run(twice).problems).toEqual([{ kind: 'duplicate', item: b }]);
    const other = newId(world('proof-duplicate-id').rng);
    const stapled = clone(file);
    stapled.items.push({ item: other, type: 'entry', facts: withheld([b1]) });
    const r = run(stapled);
    expect(r.problems).toEqual([{ kind: 'duplicate', item: other }]);
    expect(r.items.find((i) => i.item === other)!.versions).toEqual([]);
  });

  it('a version filed under another item is a mismatch, so revisions of unrelated items can\'t be stapled together', () => {
    const { file, w, b1, a } = validBundle('proof-mismatch');
    const bad = clone(file);
    // Only item a, so b's version appears once in the file.
    bad.items = [bad.items[0]!];
    bad.items[0]!.facts.push({ event: b1, key: factKey(w, b1) });
    const r = run(bad);
    expect(r.problems).toEqual([{ kind: 'mismatch', item: a }]);
  });
});

describe('verifyProof: chains', () => {
  function threeBatches(seed: string) {
    const w = world(seed);
    const item = newId(w.rng);
    const f1 = entry(w, item, { title: 'One', text: 'one' });
    const b1 = batch(w, 1, null, 1, 2);
    const f2 = entry(w, item, { text: 'two' }, 'edit');
    const b2 = batch(w, 2, b1, 3, 3);
    const f3 = entry(w, item, { text: 'three' }, 'edit');
    const b3 = batch(w, 3, b2, 4, 4);
    return { w, item, f1, f2, f3, b1, b2, b3 };
  }

  it('a missing batch is a gap, and what only later batches cover is unconfirmed', () => {
    const { w, item, f1, f2, f3, b1, b3 } = threeBatches('proof-gap');
    const r = run(proofFile(w, { items: [{ item, type: 'entry', facts: disclosed(w, [f1, f2, f3]) }] }, [b1, b3]));
    expect(r.problems).toEqual([{ kind: 'gap', device: w.device.pubkey, n: 2 }]);
    expect(r.devices[0]).toMatchObject({ length: 1, gaps: [2] });
    expect(r.items[0]!.versions.map((v) => v.batchN)).toEqual([1, null, null]);
    expect(r.items[0]!.confirmed).toBe(false);
  });

  it('a forked chain is reported and the longer valid continuation is followed', () => {
    const { w, item, f1, f2, f3, b1, b2, b3 } = threeBatches('proof-fork');
    // A substitute batch at n = 2 over the same counter, with no continuation.
    const alt = batch(w, 2, b1, 3, 3);
    const r = run(proofFile(w, { items: [{ item, type: 'entry', facts: disclosed(w, [f1, f2, f3]) }] }, [b1, alt, b2, b3]));
    expect(r.problems).toEqual([{ kind: 'fork', device: w.device.pubkey, n: 2 }]);
    expect(r.devices[0]).toMatchObject({ length: 3, forks: [2] });
    expect(r.items[0]!.versions.map((v) => v.batchN)).toEqual([1, 2, 3]);
  });

  it('a batch signed by someone who is neither the person nor a linked guardian is refused', () => {
    const w = world('proof-stranger');
    const item = newId(w.rng);
    const f1 = entry(w, item, { title: 'Mine', text: 'mine' });
    const stranger = newDeviceKey(w.rng);
    const b1 = batch(w, 1, null, 1, 2, stranger);
    const r = run(proofFile(w, { items: [{ item, type: 'entry', facts: disclosed(w, [f1]) }] }, [b1]));
    expect(r.problems).toEqual([{ kind: 'batch-signer', device: w.device.pubkey, n: 1 }, { kind: 'no-batch' }, { kind: 'not-linked', device: w.device.pubkey, item }]);
    expect(r.items[0]!.confirmed).toBe(false);
    expect(r.items[0]!.current).toBeNull();
  });

  it('a guardian may sign a child\'s batch only with a guardian link from the child', () => {
    const w = world('proof-guardian');
    const guardian = newDeviceKey(w.rng);
    const item = newId(w.rng);
    const f1 = entry(w, item, { title: 'Swim', text: 'Swam a length.' });
    const b1 = batch(w, 1, null, 1, 2, guardian);
    const items = [{ item, type: 'entry' as const, facts: disclosed(w, [f1]) }];

    const unlinked = run(proofFile(w, { items }, [b1]));
    expect(unlinked.problems).toEqual([{ kind: 'batch-signer', device: w.device.pubkey, n: 1 }, { kind: 'no-batch' }, { kind: 'not-linked', device: w.device.pubkey, item }]);

    const linked = run(proofFile(w, { items, links: [link(w.person, guardian.pubkey)] }, [b1]));
    expect(linked.problems).toEqual([]);
    expect(linked.guardians).toEqual([guardian.pubkey]);
    expect(linked.items[0]!.confirmed).toBe(true);
    // Each version says who signed the batch that covers it, so a guardian's confirmation never passes as the child's own.
    expect(linked.items[0]!.versions[0]).toMatchObject({ state: 'confirmed', signer: guardian.pubkey });

    // A link signed by anyone but the person is no link at all.
    const forged = run(proofFile(w, { items, links: [link(guardian, guardian.pubkey)] }, [b1]));
    expect(kinds(forged.problems).sort()).toEqual(['batch-signer', 'link', 'no-batch', 'not-linked']);
    // A link from the person that names another guardian doesn't let this one sign.
    const other = run(proofFile(w, { items, links: [link(w.person, newDeviceKey(w.rng).pubkey)] }, [b1]));
    expect(kinds(other.problems).sort()).toEqual(['batch-signer', 'no-batch', 'not-linked']);
    expect(other.guardians).toEqual([]);
  });

  it('a fact in no batch yet shows as not confirmed, without a problem', () => {
    const { w, file } = validBundle('proof-unbatched');
    const late = newId(w.rng);
    const f = entry(w, late, { title: 'Late', text: 'After the batch.' });
    const r = run({ ...file, items: [...file.items, { item: late, type: 'entry', facts: disclosed(w, [f]) }] });
    expect(r.problems).toEqual([]);
    expect(r.items.find((i) => i.item === late)).toMatchObject({ confirmed: false, anchor: { kind: 'none' }, current: { title: 'Late', text: 'After the batch.' } });
    expect(r.items.find((i) => i.item === late)!.versions[0]).toMatchObject({ state: 'pending', batchN: null, signer: null });
    expect(r.headline).toEqual({ kind: 'bitcoin', n: 0, m: 3 });
  });

});

describe('verifyProof: how a device is linked (spec 10 §5)', () => {
  it('a not-yet-confirmed version says its device is linked through the person\'s own batches', () => {
    const { w, file } = validBundle('proof-linked-own');
    const late = newId(w.rng);
    const f = entry(w, late, { title: 'Late', text: 'After the batch.' });
    const r = run({ ...file, items: [...file.items, { item: late, type: 'entry', facts: disclosed(w, [f]) }] });
    expect(r.items.find((i) => i.item === late)!.versions[0]).toMatchObject({ state: 'pending', linkedBy: [w.person.pubkey] });
    expect(r.items.find((i) => i.item !== late)!.versions[0]).toMatchObject({ state: 'confirmed', linkedBy: [w.person.pubkey] });
  });

  it('a version from a device tied only through a guardian\'s batches says so, so a guardian\'s text is never passed off as the person\'s', () => {
    const w = world('proof-linked-guardian');
    const guardian = newDeviceKey(w.rng);
    const item = newId(w.rng);
    const f1 = entry(w, item, { title: 'Swim', text: 'Swam a length.' });
    const b1 = batch(w, 1, null, 1, 2, guardian);
    const f2 = entry(w, item, { text: 'Swam two lengths.' }, 'edit');
    const r = run(proofFile(w, { items: [{ item, type: 'entry', facts: disclosed(w, [f1, f2]) }], links: [link(w.person, guardian.pubkey)] }, [b1]));
    expect(r.problems).toEqual([]);
    expect(r.items[0]!.current).toMatchObject({ text: 'Swam two lengths.' });
    expect(r.items[0]!.versions.map((v) => [v.state, v.linkedBy])).toEqual([['confirmed', [guardian.pubkey]], ['pending', [guardian.pubkey]]]);
    expect(r.devices[0]!.linkedBy).toEqual([guardian.pubkey]);
  });

  it('a device tied through both lists the person first, and a version from a device not linked lists no one', () => {
    const w = world('proof-linked-both');
    const guardian = newDeviceKey(w.rng);
    const item = newId(w.rng);
    const f1 = entry(w, item, { title: 'Swim', text: 'one' });
    const b1 = batch(w, 1, null, 1, 2, guardian);
    const f2 = entry(w, item, { text: 'two' }, 'edit');
    const b2 = batch(w, 2, b1, 3, 3, w.person);
    const stranger = newDeviceKey(w.rng);
    const forged = entry(w, item, { text: 'forged' }, 'edit', stranger);
    const r = run(proofFile(w, { items: [{ item, type: 'entry', facts: disclosed(w, [f1, f2, forged]) }], links: [link(w.person, guardian.pubkey)] }, [b1, b2]));
    expect(r.items[0]!.versions.map((v) => [v.state, v.linkedBy])).toEqual([
      ['confirmed', [w.person.pubkey, guardian.pubkey]],
      ['confirmed', [w.person.pubkey, guardian.pubkey]],
      ['unlinked', []],
    ]);
  });
});

describe('verifyProof: bindings, statements, devices', () => {
  it('a fact from a device the file does not describe is not linked to the person, and a file with no batch is a problem', () => {
    const { file, a } = validBundle('proof-unknown-device');
    const r = run({ ...file, devices: [] });
    expect(r.problems).toContainEqual({ kind: 'not-linked', device: file.items[0]!.facts[0]!.event.pubkey, item: a });
    expect(r.problems).toContainEqual({ kind: 'no-batch' });
    expect(r.headline).toEqual({ kind: 'problems' });
  });

  it('a binding that can\'t be read, or names another device, is a problem', () => {
    const { file, w } = validBundle('proof-binding');
    const noKey = clone(file);
    noKey.devices[0]!.binding = withheld([w.binding]);
    expect(kinds(run(noKey).problems)).toEqual(['binding']);
    expect(run(noKey).devices[0]).toMatchObject({ labelConfirmed: false, label: null });
    // With no binding at all, a device whose facts are in the file is a problem too.
    const none = clone(file);
    none.devices[0]!.binding = [];
    expect(kinds(run(none).problems)).toEqual(['binding']);
  });

  it('a binding fact also listed as an item\'s version is counted once and is a problem', () => {
    const { file, w } = validBundle('proof-binding-twice');
    const bad = clone(file);
    const other = newId(w.rng);
    bad.items.push({ item: other, type: 'entry', facts: withheld([w.binding]) });
    expect(run(bad).problems).toEqual([{ kind: 'duplicate', item: other }]);
  });

  it('a mode-3 statement, which this version can\'t check, is reported, never ignored', () => {
    const w = world('proof-statement');
    const item = newId(w.rng);
    const f1 = entry(w, item, { title: 'x', text: 'y' });
    const st = seal(w, { type: 'device', item: deviceItem(w.device.pubkey), op: 'edit', set: { statement: { kind: 30485 } } });
    const b1 = batch(w, 1, null, 1, w.facts.length);
    const file = proofFile(w, { items: [{ item, type: 'entry', facts: disclosed(w, [f1]) }] }, [b1]);
    file.devices[0]!.binding = disclosed(w, [w.binding, st]);
    expect(run(file).problems).toEqual([{ kind: 'statement', device: w.device.pubkey }]);
  });
});

describe('verifyProof: media', () => {
  it('opens included media, ties it to the signed text, and refuses a changed file', () => {
    const w = world('proof-media');
    const item = newId(w.rng);
    const p = photo(w);
    const f1 = entry(w, item, { title: 'Pond', text: 'Frogspawn.', media: [p.ref] });
    const b1 = batch(w, 1, null, 1, w.facts.length);
    const good = proofFile(w, { items: [{ item, type: 'entry', facts: disclosed(w, [f1]), media: [p.media] }] }, [b1]);
    const r = run(good);
    expect(r.problems).toEqual([]);
    expect(r.items[0]!.media).toEqual([{ sha256: p.media.sha256, opens: true, tie: 'named', type: 'photo', mime: 'image/png', photo: p.plain }]);

    const bad = clone(good);
    bad.items[0]!.media![0]!.data = Buffer.from(new Uint8Array(64)).toString('base64');
    expect(run(bad).problems).toEqual([{ kind: 'media', item }]);

    // With the text withheld the file still opens, but nothing ties it to what was signed.
    const hidden = proofFile(w, { items: [{ item, type: 'entry', facts: withheld([f1]), media: [p.media] }] }, [b1]);
    const h = run(hidden);
    expect(h.problems).toEqual([]);
    expect(h.items[0]!.media[0]).toMatchObject({ opens: true, tie: 'withheld', photo: null });
  });

  it('a media file that no version of a disclosed item names is a problem, never shown as withheld', () => {
    const w = world('proof-media-unnamed');
    const item = newId(w.rng);
    const f1 = entry(w, item, { title: 'Pond', text: 'Frogspawn.' });
    const b1 = batch(w, 1, null, 1, w.facts.length);
    const stray = photo(w);
    const r = run(proofFile(w, { items: [{ item, type: 'entry', facts: disclosed(w, [f1]), media: [stray.media] }] }, [b1]));
    expect(r.problems).toEqual([{ kind: 'media-unnamed', item }]);
    expect(r.items[0]!.media[0]).toMatchObject({ opens: true, tie: 'unnamed', photo: null });
    expect(r.headline).toEqual({ kind: 'problems' });
  });

  it('a media file named by an earlier version that a later edit dropped is still tied to the item', () => {
    const w = world('proof-media-dropped');
    const item = newId(w.rng);
    const p = photo(w);
    const f1 = entry(w, item, { title: 'Pond', text: 'Frogspawn.', media: [p.ref] });
    const f2 = entry(w, item, { media: [] }, 'edit');
    const b1 = batch(w, 1, null, 1, w.facts.length);
    const r = run(proofFile(w, { items: [{ item, type: 'entry', facts: disclosed(w, [f1, f2]), media: [p.media] }] }, [b1]));
    expect(r.problems).toEqual([]);
    expect(r.items[0]!.media[0]).toMatchObject({ opens: true, tie: 'named' });
  });
});

describe('verifyProof: hostile input never throws', () => {
  it('refuses a file over 100 MB before reading it', () => {
    expect(verifyProof(new Uint8Array(PROOF_MAX_BYTES + 1)).problems).toEqual([{ kind: 'too-large' }]);
  });

  it('refuses what is not a bundle', () => {
    for (const text of ['', 'not json', '[]', 'null', '{"format":"fathom-proof"}', JSON.stringify({ format: 'other', version: 1 }), '['.repeat(200_000) + ']'.repeat(200_000)]) {
      const r = run(text);
      expect(r.headline).toEqual({ kind: 'problems' });
      expect(kinds(r.problems)).toEqual(['unreadable']);
    }
    expect(verifyProof(new Uint8Array([0xff, 0xfe, 0x00]))).toMatchObject({ problems: [{ kind: 'unreadable' }] });
  });

  it('says a newer format needs a newer Fathom', () => {
    const { file } = validBundle('proof-newer');
    expect(run({ ...file, version: 2 as 1 }).problems).toEqual([{ kind: 'newer' }]);
  });

  it('refuses counts beyond its bounds before checking any signature', () => {
    const { file } = validBundle('proof-limits');
    const many = Array.from({ length: PROOF_LIMITS.items + 1 }, () => file.items[0]!);
    expect(run({ ...file, items: many }).problems).toEqual([{ kind: 'limits' }]);
    const batches = Array.from({ length: PROOF_LIMITS.batches + 1 }, () => file.devices[0]!.batches[0]!);
    expect(run({ ...file, devices: [{ ...file.devices[0]!, batches }] }).problems).toEqual([{ kind: 'limits' }]);
  });

  it('refuses batches naming more devices than a file may describe, before checking their chains', () => {
    const { file, w } = validBundle('proof-limits-devices');
    const batches = Array.from({ length: PROOF_LIMITS.devices + 1 }, () => {
      const key = newDeviceKey(w.rng);
      seal(w, { type: 'entry', item: newId(w.rng), op: 'create', set: { date: '2026-11-01', mode: 'write', text: 'x' } }, key);
      return batch(w, 1, null, 1, 1, w.person, key);
    });
    expect(run({ ...file, devices: [{ ...file.devices[0]!, batches: [...file.devices[0]!.batches, ...batches] }] }).problems).toEqual([{ kind: 'limits' }]);
  });

  it('an empty bundle is a problem', () => {
    const { file } = validBundle('proof-empty');
    expect(run({ ...file, items: [] }).problems).toEqual([{ kind: 'empty' }]);
  });

  it('survives every single-field corruption of a valid bundle', () => {
    const { file } = validBundle('proof-fuzz');
    const values: unknown[] = [null, 0, -1, 1e300, '', 'x', [], {}, [[]], true, 'f'.repeat(64)];
    const paths: (string | number)[][] = [];
    const walk = (x: unknown, path: (string | number)[]): void => {
      paths.push(path);
      if (Array.isArray(x)) x.forEach((v, i) => walk(v, [...path, i]));
      else if (typeof x === 'object' && x !== null) for (const [k, v] of Object.entries(x)) if (k !== 'sig' && k !== 'content') walk(v, [...path, k]);
    };
    walk(file, []);
    let n = 0;
    for (const path of paths.slice(1)) {
      if (path.length > 6) continue;
      for (const v of values.slice(0, 4)) {
        const bad = clone(file) as unknown as Record<string, unknown>;
        let at: Record<string | number, unknown> = bad;
        for (const k of path.slice(0, -1)) at = at[k] as Record<string | number, unknown>;
        at[path[path.length - 1]!] = v;
        const r = verifyProof(JSON.stringify(bad));
        expect(r.headline.kind).toBeDefined();
        n++;
      }
    }
    expect(n).toBeGreaterThan(50);
  });
});

describe('verifyProof: which devices and versions are tied to the person (spec 03 §1, §3-4)', () => {
  /** A self-bound device of a stranger: its own binding and no batch of the person's. */
  function strangerDevice(w: ReturnType<typeof world>) {
    const key = newDeviceKey(w.rng);
    const binding = bindingOf(w, key, 'Kitchen tablet');
    return { key, entry: { device: key.pubkey, binding: disclosed(w, [binding]), batches: [] } };
  }

  it('a stranger\'s device and a forged edit with a higher l never change what an item says, and are a problem', () => {
    const { file, w, a } = validBundle('proof-probe-forged-edit');
    const s = strangerDevice(w);
    const forged = entry(w, a, { text: 'FORGED TEXT' }, 'edit', s.key);
    const bad = clone(file);
    bad.devices.push(s.entry);
    bad.items[0]!.facts.push(...disclosed(w, [forged]));
    const r = run(bad);
    expect(r.problems).toEqual([{ kind: 'not-linked', device: s.key.pubkey, item: a }]);
    expect(r.headline).toEqual({ kind: 'problems' });
    const item = r.items.find((i) => i.item === a)!;
    expect(item.failed).toBe(true);
    expect(item.current).toMatchObject({ title: 'Bird box', text: 'Built a bird box.' });
    const v = item.versions.find((x) => x.device === s.key.pubkey)!;
    // Never shown as text that matches what was signed.
    expect(v).toMatchObject({ state: 'unlinked', shown: null, batchN: null });
    expect(r.devices.find((d) => d.device === s.key.pubkey)).toMatchObject({ attributed: false, labelConfirmed: false, label: null });
  });

  it('a whole file in someone\'s name with no batch of theirs is a problem, and its text is never shown', () => {
    const w = world('proof-probe-scratch');
    const victim = newDeviceKey(w.rng);
    const item = newId(w.rng);
    const f = entry(w, item, { title: 'Made up', text: 'Never written by them.' });
    const r = run({ ...proofFile(w, { items: [{ item, type: 'entry', facts: disclosed(w, [f]) }] }, []), person: victim.pubkey });
    expect(r.problems).toEqual([{ kind: 'no-batch' }, { kind: 'not-linked', device: w.device.pubkey, item }]);
    expect(r.headline).toEqual({ kind: 'problems' });
    expect(r.items[0]).toMatchObject({ current: null, failed: true });
    expect(r.items[0]!.versions[0]).toMatchObject({ state: 'unlinked', shown: null });
  });

  it('a binding version written by a stranger can\'t relabel a device', () => {
    const { file, w } = validBundle('proof-probe-relabel');
    const stranger = newDeviceKey(w.rng);
    const relabel = seal(w, { type: 'device', item: deviceItem(w.device.pubkey), op: 'create', set: { device: w.device.pubkey, label: 'Forged label', platform: 'web' } }, stranger);
    const bad = clone(file);
    bad.devices[0]!.binding.push(...disclosed(w, [relabel]));
    const r = run(bad);
    expect(r.problems).toEqual([]);
    expect(r.devices[0]).toMatchObject({ labelConfirmed: true, label: 'Kitchen tablet' });
  });

  it('a device bound by another of the person\'s devices shows its label only while that device\'s chain is in the file', () => {
    const w = world('proof-camera-bound');
    const item = newId(w.rng);
    const b1 = batch(w, 1, null, 1, 1);
    // The world's device binds a second device (spec 02 §2): the binding is the first device's fact, confirmed by its chain.
    const second = newDeviceKey(w.rng);
    const bound = bindingOf(w, second, 'Hall phone', w.device);
    const b2 = batch(w, 2, b1, 2, 2);
    const f = entry(w, item, { title: 'From the phone', text: 'Written on the second device.' }, 'create', second);
    const s1 = batch(w, 1, null, 1, 1, w.person, second);
    const items = [{ item, type: 'entry' as const, facts: disclosed(w, [f]) }];
    const withChain = proofFile(w, { items }, [b1, b2]);
    withChain.devices = [{ device: second.pubkey, binding: disclosed(w, [bound]), batches: [s1] }, { device: w.device.pubkey, binding: [], batches: [b1, b2] }];
    const r = run(withChain);
    expect(r.problems).toEqual([]);
    expect(r.devices.find((d) => d.device === second.pubkey)).toMatchObject({ attributed: true, labelConfirmed: true, label: 'Hall phone' });
    // A device in the file only for its chain needs no binding of its own.
    expect(r.devices.find((d) => d.device === w.device.pubkey)).toMatchObject({ attributed: true, labelConfirmed: false });

    const without = clone(withChain);
    without.devices = [without.devices[0]!];
    const r2 = run(without);
    expect(r2.problems).toEqual([]);
    expect(r2.devices).toEqual([expect.objectContaining({ device: second.pubkey, attributed: true, labelConfirmed: false, label: null })]);
    expect(r2.items[0]!.confirmed).toBe(true);
  });

  it('a batch filed under another device\'s entry is a problem, and still counts for the device it is signed for', () => {
    const w = world('proof-misfiled');
    const item = newId(w.rng);
    const f1 = entry(w, item, { title: 'Here', text: 'On the first device.' });
    const b1 = batch(w, 1, null, 1, w.facts.length);
    const second = newDeviceKey(w.rng);
    const sb = bindingOf(w, second, 'Hall phone');
    const other = newId(w.rng);
    const g1 = entry(w, other, { title: 'There', text: 'On the second device.' }, 'create', second);
    const s1 = batch(w, 1, null, 1, 2, w.person, second);
    const file = proofFile(w, { items: [{ item, type: 'entry', facts: disclosed(w, [f1]) }, { item: other, type: 'entry', facts: disclosed(w, [g1]) }] }, [b1, s1]);
    file.devices.push({ device: second.pubkey, binding: disclosed(w, [sb]), batches: [] });
    const r = run(file);
    expect(r.problems).toEqual([{ kind: 'misfiled', device: w.device.pubkey }]);
    expect(r.devices.find((d) => d.device === second.pubkey)).toMatchObject({ attributed: true, length: 1, label: 'Hall phone' });
    expect(r.items.find((i) => i.item === other)!.versions[0]).toMatchObject({ state: 'confirmed', batchN: 1 });
  });

  it('a version not yet in a batch of a linked device shows as what the item says now, without a problem', () => {
    const w = world('proof-pending-edit');
    const item = newId(w.rng);
    const f1 = entry(w, item, { title: 'Kite', text: 'First go.' });
    const b1 = batch(w, 1, null, 1, w.facts.length);
    const f2 = entry(w, item, { text: 'It flew, later.' }, 'edit');
    const r = run(proofFile(w, { items: [{ item, type: 'entry', facts: disclosed(w, [f1, f2]) }] }, [b1]));
    expect(r.problems).toEqual([]);
    expect(r.items[0]!.versions.map((v) => v.state)).toEqual(['confirmed', 'pending']);
    expect(r.items[0]!.current).toMatchObject({ title: 'Kite', text: 'It flew, later.' });
    expect(r.items[0]!.confirmed).toBe(false);
    expect(r.headline).toEqual({ kind: 'bitcoin', n: 0, m: 1 });
  });

  it('a tombstone from a device not linked to the person doesn\'t remove the item', () => {
    const { file, w, a } = validBundle('proof-forged-tombstone');
    const stranger = newDeviceKey(w.rng);
    const gone = entry(w, a, {}, 'tombstone', stranger);
    const bad = clone(file);
    bad.items[0]!.facts.push(...disclosed(w, [gone]));
    const r = run(bad);
    expect(r.problems).toEqual([{ kind: 'not-linked', device: stranger.pubkey, item: a }]);
    expect(r.items.find((i) => i.item === a)!.current).toMatchObject({ op: 'current', text: 'Built a bird box.' });
    // The same tombstone from the person's own device does remove it.
    const own = entry(w, a, {}, 'tombstone');
    const fine = clone(file);
    fine.items[0]!.facts.push(...disclosed(w, [own]));
    const r2 = run(fine);
    expect(r2.problems).toEqual([]);
    expect(r2.items.find((i) => i.item === a)!.current).toMatchObject({ op: 'tombstone' });
  });

  it('a withheld version inside an item whose text is shown is a problem, and what it says now isn\'t worked out', () => {
    const w = world('proof-part-withheld');
    const item = newId(w.rng);
    const f1 = entry(w, item, { title: 'Kite', text: 'First go.' });
    const f2 = entry(w, item, { text: 'Hidden change.' }, 'edit');
    const b1 = batch(w, 1, null, 1, w.facts.length);
    const r = run(proofFile(w, { items: [{ item, type: 'entry', facts: [...disclosed(w, [f1]), ...withheld([f2])] }] }, [b1]));
    expect(r.problems).toEqual([{ kind: 'part-withheld', item }]);
    expect(r.items[0]).toMatchObject({ withheld: 'part', current: null, failed: true });
  });
});

describe('verifyProof: removed devices (spec 02 §4)', () => {
  /** The world's device with a fact in batch 1, and a second device of the person's, batched, that can write the first one's removal. */
  function removedWorld(seed: string) {
    const w = world(seed);
    const item = newId(w.rng);
    const f1 = entry(w, item, { title: 'Before', text: 'before' });
    const b1 = batch(w, 1, null, 1, 2);
    const other = newDeviceKey(w.rng);
    const ob = bindingOf(w, other, 'Hall phone');
    const removal = (cut: string, by = other, extra: Record<string, unknown> = {}) =>
      seal(w, { type: 'device', item: deviceItem(w.device.pubkey), op: 'edit', set: { removal: { cut, by: 'device', ...extra } } }, by);
    return { w, item, f1, b1, other, ob, removal };
  }

  it('a removal written and confirmed by another of the person\'s devices applies its cut without a problem', () => {
    const { w, item, f1, b1, other, ob, removal } = removedWorld('proof-removal-ok');
    const rm = removal(`1:${b1.id}`);
    const o1 = batch(w, 1, null, 1, 2, w.person, other);
    const file = proofFile(w, { items: [{ item, type: 'entry', facts: disclosed(w, [f1]) }] }, [b1]);
    file.devices[0]!.binding = disclosed(w, [w.binding, rm]);
    file.devices.push({ device: other.pubkey, binding: disclosed(w, [ob]), batches: [o1] });
    const r = run(file);
    expect(r.problems).toEqual([]);
    expect(r.devices[0]).toMatchObject({ cut: 1, labelConfirmed: true, label: 'Kitchen tablet' });
    expect(r.items[0]!.versions[0]).toMatchObject({ state: 'confirmed', batchN: 1 });
  });

  it('an unbatched fact of a removed device is a problem and never sets what the item says, and nor does one a later batch covers', () => {
    const { w, item, f1, b1, other, ob, removal } = removedWorld('proof-removal-beyond');
    const f2 = entry(w, item, { text: 'after the removal' }, 'edit');
    const rm = removal(`1:${b1.id}`);
    const o1 = batch(w, 1, null, 1, 2, w.person, other);
    const file = proofFile(w, { items: [{ item, type: 'entry', facts: disclosed(w, [f1, f2]) }] }, [b1]);
    file.devices[0]!.binding = disclosed(w, [w.binding, rm]);
    file.devices.push({ device: other.pubkey, binding: disclosed(w, [ob]), batches: [o1] });
    const r = run(file);
    expect(r.problems).toEqual([{ kind: 'beyond-cut', item }]);
    expect(r.items[0]!.versions.map((v) => [v.state, v.batchN])).toEqual([['confirmed', 1], ['refused', null]]);
    expect(r.items[0]!.current).toMatchObject({ text: 'before' });
    // The same with a later batch (the longest chain) covering it: still beyond the cut.
    const b2 = batch(w, 2, b1, 3, 3);
    const later = clone(file);
    later.devices[0]!.batches = [b1, b2];
    const r2 = run(later);
    expect(r2.problems).toEqual([{ kind: 'beyond-cut', item }]);
    expect(r2.items[0]!.current).toMatchObject({ text: 'before' });
  });

  it('a removal nothing in the file confirms is a problem, and its cut still applies', () => {
    const { w, item, f1, b1 } = removedWorld('proof-removal-unconfirmed');
    const stranger = newDeviceKey(w.rng);
    const f2 = entry(w, item, { text: 'after' }, 'edit');
    const b2 = batch(w, 2, b1, 3, 3);
    const rm = seal(w, { type: 'device', item: deviceItem(w.device.pubkey), op: 'edit', set: { removal: { cut: `1:${b1.id}`, by: 'device' } } }, stranger);
    const file = proofFile(w, { items: [{ item, type: 'entry', facts: disclosed(w, [f1, f2]) }] }, [b1, b2]);
    file.devices[0]!.binding = disclosed(w, [w.binding, rm]);
    const r = run(file);
    expect(r.problems).toEqual([{ kind: 'removal', device: w.device.pubkey }, { kind: 'beyond-cut', item }]);
    expect(r.devices[0]!.cut).toBe(1);
    expect(r.items[0]!.versions.map((v) => v.batchN)).toEqual([1, null]);
  });

  it('a removal written by a linked device that has not batched it yet is accepted as not yet confirmed: its cut applies, and it is no problem', () => {
    const { w, item, f1, b1, other, ob, removal } = removedWorld('proof-removal-pending');
    const rm = removal(`1:${b1.id}`);
    // The other device's batch covers its binding (counter 1) but not the removal it wrote after (counter 2).
    const o1 = batch(w, 1, null, 1, 1, w.person, other);
    const f2 = entry(w, item, { text: 'after the removal' }, 'edit');
    const file = proofFile(w, { items: [{ item, type: 'entry', facts: disclosed(w, [f1, f2]) }] }, [b1]);
    file.devices[0]!.binding = disclosed(w, [w.binding, rm]);
    file.devices.push({ device: other.pubkey, binding: disclosed(w, [ob]), batches: [o1] });
    const r = run(file);
    // The cut applies (the later fact is beyond it) but the removal itself is not a problem.
    expect(r.problems).toEqual([{ kind: 'beyond-cut', item }]);
    expect(r.devices[0]).toMatchObject({ cut: 1, removalPending: true });
    expect(r.items[0]!.current).toMatchObject({ text: 'before' });
    // An honest file made between the removal and the next batch: nothing after the cut, so nothing is wrong.
    const honest = proofFile(w, { items: [{ item, type: 'entry', facts: disclosed(w, [f1]) }] }, [b1]);
    honest.devices[0]!.binding = disclosed(w, [w.binding, rm]);
    honest.devices.push({ device: other.pubkey, binding: disclosed(w, [ob]), batches: [o1] });
    const h = run(honest);
    expect(h.problems).toEqual([]);
    expect(h.headline).toEqual({ kind: 'bitcoin', n: 0, m: 1 });
    expect(h.devices[0]).toMatchObject({ cut: 1, removalPending: true });
    // Once a batch of the other device covers the removal, it is confirmed and says nothing about pending.
    const o1b = batch(w, 1, null, 1, 2, w.person, other);
    const done = clone(honest);
    done.devices[1]!.batches = [o1b];
    expect(run(done).devices[0]).toMatchObject({ cut: 1, removalPending: false });
    expect(run(done).problems).toEqual([]);
  });

  it('a removal from a device no batch ties to the person is still a problem, and so is one from a device removed before it', () => {
    const { w, item, f1, b1 } = removedWorld('proof-removal-unlinked-author');
    const stranger = newDeviceKey(w.rng);
    const rm = seal(w, { type: 'device', item: deviceItem(w.device.pubkey), op: 'edit', set: { removal: { cut: `1:${b1.id}`, by: 'device' } } }, stranger);
    const file = proofFile(w, { items: [{ item, type: 'entry', facts: disclosed(w, [f1]) }] }, [b1]);
    file.devices[0]!.binding = disclosed(w, [w.binding, rm]);
    const r = run(file);
    expect(r.problems).toEqual([{ kind: 'removal', device: w.device.pubkey }]);
    expect(r.devices[0]).toMatchObject({ cut: 1, removalPending: false });
    // The removed device writing its own removal after its cut: nothing about that is accepted.
    const own = seal(w, { type: 'device', item: deviceItem(w.device.pubkey), op: 'edit', set: { removal: { cut: `1:${b1.id}`, by: 'device' } } });
    const self = proofFile(w, { items: [{ item, type: 'entry', facts: disclosed(w, [f1]) }] }, [b1]);
    self.devices[0]!.binding = disclosed(w, [w.binding, own]);
    expect(run(self).problems).toEqual([{ kind: 'removal', device: w.device.pubkey }]);
  });

  it('an identity removal (4469) counts only when an allowed signer signed it for this device and this cut', () => {
    const { w, item, f1, b1 } = removedWorld('proof-removal-4469');
    const stranger = newDeviceKey(w.rng);
    const cut = `1:${b1.id}`;
    const ev = (device: string, c: string, by = w.person) =>
      signDeterministic({ kind: 4469, created_at: T0, tags: [['p', device], ['cut', c], ['app', 'fathom']], content: '' }, by.secretKey);
    const carrier = (event: unknown) => seal(w, { type: 'device', item: deviceItem(w.device.pubkey), op: 'edit', set: { removal: { cut, by: 'identity', event } } }, stranger);
    const check = (event: unknown) => {
      const file = proofFile(w, { items: [{ item, type: 'entry', facts: disclosed(w, [f1]) }] }, [b1]);
      file.devices[0]!.binding = disclosed(w, [w.binding, carrier(event)]);
      return run(file);
    };
    expect(check(ev(w.device.pubkey, cut)).problems).toEqual([]);
    expect(check(ev(w.device.pubkey, cut)).devices[0]!.cut).toBe(1);
    // Signed by someone else, for another device, or for another cut: the removal is not confirmed (and the cut applies all the same).
    expect(check(ev(w.device.pubkey, cut, stranger)).problems).toEqual([{ kind: 'removal', device: w.device.pubkey }]);
    expect(check(ev(stranger.pubkey, cut)).problems).toEqual([{ kind: 'removal', device: w.device.pubkey }]);
    expect(check(ev(w.device.pubkey, '0')).problems).toEqual([{ kind: 'removal', device: w.device.pubkey }]);
  });

  it('a cut that names the shorter branch of a fork confirms what that branch covers, without a problem from the longer branch', () => {
    const w = world('proof-cut-fork');
    const keep = newId(w.rng);
    const f1 = entry(w, keep, { title: 'Kept', text: 'kept' });
    const b1 = batch(w, 1, null, 1, 2);
    // Counter 3 on the short branch: the fact the cut names.
    const x = entry(w, keep, { text: 'on the short branch' }, 'edit');
    const alt2 = batch(w, 2, b1, 3, 3);
    // The device signs a different fact at counter 3 on a longer branch.
    w.facts.pop();
    entry(w, newId(w.rng), { title: 'Other', text: 'on the long branch' });
    const b2 = batch(w, 2, b1, 3, 3);
    entry(w, newId(w.rng), { title: 'More', text: 'more' });
    const b3 = batch(w, 3, b2, 4, 4);
    const other = newDeviceKey(w.rng);
    const ob = bindingOf(w, other, 'Hall phone');
    const rm = seal(w, { type: 'device', item: deviceItem(w.device.pubkey), op: 'edit', set: { removal: { cut: `2:${alt2.id}`, by: 'device' } } }, other);
    const o1 = batch(w, 1, null, 1, 2, w.person, other);
    const file = proofFile(w, { items: [{ item: keep, type: 'entry', facts: disclosed(w, [f1, x]) }] }, [b1, alt2, b2, b3]);
    file.devices[0]!.binding = disclosed(w, [w.binding, rm]);
    file.devices.push({ device: other.pubkey, binding: disclosed(w, [ob]), batches: [o1] });
    const r = run(file);
    expect(r.problems).toEqual([{ kind: 'fork', device: w.device.pubkey, n: 2 }]);
    expect(r.items[0]!.versions.map((v) => [v.state, v.batchN])).toEqual([['confirmed', 1], ['confirmed', 2]]);
    expect(r.items[0]!.current).toMatchObject({ text: 'on the short branch' });
  });
});
