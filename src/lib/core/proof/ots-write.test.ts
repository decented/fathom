import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { fromBase64, toBase64, toHex } from '../bytes';
import { cat, pendingLeaf, varbytes } from '../../../../test/fixtures/ots-build';
import * as fx from '../../../../test/fixtures/ots-vectors';
import { MAX_OTS_BYTES, MAX_WORK_BYTES, parseOts, readProof, startsFromBatch } from './ots';
import { batchProof, bitcoinHeight, blindedDigest, graft, mergeNodes, pendingUri, readFragment, readOtsFile, replay, writeFragment, writeOtsFile, type OtsBranch, type OtsNode } from './ots-write';

// The writer (M7 finish, D7). The real proofs are the OpenTimestamps client's own examples (test/fixtures/ots-vectors.ts: source address and
// licence at its top, GNU LGPL v3 or later, used as test data only). Each writer-built file is read back with the existing reader (`parseOts`,
// `readProof`), not with the writer's own tree reader.

const real = { helloWorld: fx.helloWorld, badStamp: fx.badStamp, incomplete: fx.incomplete, twoCalendars: fx.twoCalendars, merkle1: fx.merkle1, unknownNotary: fx.unknownNotary, knownAndUnknownNotary: fx.knownAndUnknownNotary };
const BATCH = 'b7'.repeat(32);
const NONCE = Uint8Array.from({ length: 16 }, (_, i) => i + 1);
const tree = (b64: string) => {
  const r = readOtsFile(fromBase64(b64));
  if (!r.ok) throw new Error(r.error);
  return r.value;
};
const sha = (b: Uint8Array): Uint8Array => new Uint8Array(createHash('sha256').update(b).digest());
const opNext = (b: OtsBranch | undefined): OtsNode => {
  if (b?.kind !== 'op') throw new Error('not an op');
  return b.next;
};

describe('round trip of real proofs', () => {
  for (const [name, b64] of Object.entries(real)) {
    it(`${name} is written back byte for byte`, () => {
      const bytes = fromBase64(b64);
      expect(toHex(writeOtsFile(tree(b64)))).toBe(toHex(bytes));
      // The existing reader still reads it, within its limits.
      const parsed = parseOts(bytes);
      expect(parsed.ok).toBe(true);
      if (parsed.ok) expect(parsed.proof.work).toBeLessThanOrEqual(MAX_WORK_BYTES);
    });
  }

  it('a proof with an operation the reader refuses is refused here too (Keccak-256, SHA-1 file hash, bad version)', () => {
    expect(readOtsFile(fromBase64(fx.differentBlockchains))).toEqual({ ok: false, error: 'unsupported-op' });
    expect(readOtsFile(fromBase64(fx.sha1Collision))).toEqual({ ok: false, error: 'bad-file-op' });
    expect(readOtsFile(fromBase64(fx.badMajorVersion))).toEqual({ ok: false, error: 'unsupported-version' });
    expect(readOtsFile(new Uint8Array(MAX_OTS_BYTES + 1))).toEqual({ ok: false, error: 'too-large' });
  });

  it('replays to the same attestations as the reader (hello-world: block 358391; two-calendars: two promises)', () => {
    const hello = tree(fx.helloWorld);
    const reached = replay(hello.tree, hello.digest);
    if (!reached.ok) throw new Error(reached.error);
    expect(reached.value.map(bitcoinHeight)).toEqual([358391]);
    const p = parseOts(fromBase64(fx.helloWorld));
    if (!p.ok) throw new Error(p.error);
    expect(toHex(reached.value[0]!.message)).toBe(toHex(p.proof.attestations[0]!.message));
    const two = tree(fx.twoCalendars);
    const pend = replay(two.tree, two.digest);
    if (!pend.ok) throw new Error(pend.error);
    expect(pend.value.map(pendingUri)).toEqual(['https://alice.btc.calendar.opentimestamps.org', 'https://bob.btc.calendar.opentimestamps.org']);
  });
});

describe('writer-built proofs', () => {
  // The two calendars' branches of the real two-calendars proof, each as the fragment its calendar sent: its tree is
  // file digest → append(nonce) → sha256 → fork into the two calendars' branches.
  const two = tree(fx.twoCalendars);
  const fork = opNext(opNext(two.tree.branches[0]).branches[0]);
  const alice: OtsNode = { branches: [fork.branches[0]!] };
  const bob: OtsNode = { branches: [fork.branches[1]!] };

  it('the blinded digest is SHA-256(batch id ‖ nonce) and the calendar never gets the batch id', () => {
    const d = blindedDigest(BATCH, NONCE);
    expect(toHex(d)).toBe(toHex(sha(cat(Buffer.from(BATCH, 'hex'), NONCE))));
    expect(toHex(d)).not.toContain(BATCH);
  });

  it('a fork of two calendar branches reads as a pending proof of the batch', () => {
    const bytes = batchProof(BATCH, NONCE, [alice, bob]);
    const parsed = parseOts(bytes);
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.proof.attestations.map((a) => a.kind === 'pending' && a.uri)).toEqual(['https://alice.btc.calendar.opentimestamps.org', 'https://bob.btc.calendar.opentimestamps.org']);
    const b64 = toBase64(bytes);
    expect(startsFromBatch(b64, BATCH)).toBe(true);
    const read = readProof(b64, BATCH);
    expect(read.ok && read.commits).toBe(true);
    // The tree under the blinded digest is exactly the calendars' branches: replaying them from the digest gives the reader's messages.
    const fromDigest = replay(mergeNodes([alice, bob]), blindedDigest(BATCH, NONCE));
    if (!fromDigest.ok) throw new Error(fromDigest.error);
    expect(fromDigest.value.map((a) => toHex(a.message))).toEqual(parsed.proof.attestations.map((a) => toHex(a.message)));
    // And its own reader gives the same bytes back.
    expect(toHex(writeOtsFile(tree(b64)))).toBe(toHex(bytes));
  });

  it('a calendar fragment that itself forks is merged into the node, not written as a fork inside a branch', () => {
    const forked: OtsNode = { branches: [...fork.branches] };
    const bytes = batchProof(BATCH, NONCE, [forked, alice]);
    const parsed = parseOts(bytes);
    expect(parsed.ok && parsed.proof.attestations.length).toBe(3);
  });

  it('a fragment is written and read back unchanged', () => {
    const bytes = writeFragment(alice);
    const back = readFragment(bytes, 16384);
    if (!back.ok) throw new Error(back.error);
    expect(toHex(writeFragment(back.value))).toBe(toHex(bytes));
  });

  it('grafting the upgrade fragment over a pending attestation gives the complete real proof back, byte for byte', () => {
    // Cut hello-world below its sixth operation: the cut part is what a calendar's upgrade would send, and a pending attestation takes its place.
    const whole = tree(fx.helloWorld);
    const cutAt = (file: typeof whole, depth: number): { parent: OtsNode; fragment: OtsNode } => {
      let node = file.tree;
      for (let i = 0; i < depth; i++) node = opNext(node.branches[node.branches.length - 1]);
      return { parent: node, fragment: { branches: [...node.branches] } };
    };
    const pendingFile = tree(fx.helloWorld);
    const { parent } = cutAt(pendingFile, 6);
    const { fragment } = cutAt(whole, 6);
    const leaf = readFragment(Uint8Array.from(pendingLeaf('https://alice.btc.calendar.opentimestamps.org')), 16384);
    if (!leaf.ok) throw new Error(leaf.error);
    parent.branches = leaf.value.branches;
    const pendingBytes = writeOtsFile(pendingFile);
    const pendingParsed = parseOts(pendingBytes);
    expect(pendingParsed.ok && pendingParsed.proof.attestations.map((a) => a.kind)).toEqual(['pending']);

    // The upgrade is asked for the message at the pending attestation; the answer is grafted in its place.
    const back = tree(toBase64(pendingBytes));
    const reached = replay(back.tree, back.digest);
    if (!reached.ok) throw new Error(reached.error);
    const at = reached.value[0]!;
    expect(pendingUri(at)).toBe('https://alice.btc.calendar.opentimestamps.org');
    const answer = readFragment(writeFragment(fragment), 16384);
    if (!answer.ok) throw new Error(answer.error);
    const upgraded = replay(answer.value, at.message);
    expect(upgraded.ok && upgraded.value.map(bitcoinHeight)).toEqual([358391]);
    graft(at, answer.value);
    expect(toHex(writeOtsFile(back))).toBe(toHex(fromBase64(fx.helloWorld)));
  });

  it('a graft into one branch of a writer-built batch proof reads as anchored, the other branch still pending', () => {
    // A fragment that ends in a Bitcoin attestation over a 32-byte message, as a calendar's upgrade would.
    const upgradeFragment = readFragment(Uint8Array.from([0x08, 0x00, 0x05, 0x88, 0x96, 0x0d, 0x73, 0xd7, 0x19, 0x01, ...varbytes([0xf7, 0xef, 0x15])]), 16384);
    if (!upgradeFragment.ok) throw new Error(upgradeFragment.error);
    const proof = tree(toBase64(batchProof(BATCH, NONCE, [alice, bob])));
    const reached = replay(proof.tree, proof.digest);
    if (!reached.ok) throw new Error(reached.error);
    graft(reached.value[0]!, upgradeFragment.value);
    const b64 = toBase64(writeOtsFile(proof));
    const read = readProof(b64, BATCH);
    if (!read.ok) throw new Error(read.error);
    expect(read.commits).toBe(true);
    expect(read.attestations.map((a) => (a.kind === 'bitcoin' ? a.height : a.kind))).toEqual([358391, 'pending']);
  });
});

describe('hostile fragments', () => {
  const att = [0x00, 0x83, 0xdf, 0xe3, 0x0d, 0x2e, 0xf9, 0x0c, 0x8e, 0x01, 0x00];
  it.each([
    ['empty', [], 'too-large'],
    ['a fork marker in branch position', [0xff, 0xff, ...att, ...att], 'unsupported-op'],
    ['SHA-1', [0x02, ...att], 'unsupported-op'],
    ['Keccak-256', [0x67, ...att], 'unsupported-op'],
    ['trailing bytes', [...att, 0x00], 'trailing-bytes'],
    ['truncated', [0xf0, 0x05, 0x01], 'truncated'],
    ['an empty operand', [0xf0, 0x00, ...att], 'bad-length'],
  ] as const)('%s is refused', (_name, bytes, error) => {
    expect(readFragment(Uint8Array.from(bytes), 16384)).toEqual({ ok: false, error });
  });

  it('a reply over the cap is refused before it is read', () => {
    expect(readFragment(new Uint8Array(16385), 16384)).toEqual({ ok: false, error: 'too-large' });
  });

  it('a pending address the reader would refuse is not a pending address', () => {
    const bad = (uri: string) => pendingUri({ tag: '83dfe30d2ef90c8e', payload: Uint8Array.from(varbytes([...uri].map((c) => c.charCodeAt(0)))) });
    expect(bad('https://alice.btc.calendar.opentimestamps.org')).toBe('https://alice.btc.calendar.opentimestamps.org');
    expect(bad('https://evil.example/?q=1')).toBeNull();
  });
});
