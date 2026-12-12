import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { fromBase64, toBase64, toHex } from '../bytes';
import { BITCOIN_TAG, bitcoinLeaf, cat, hexBytes, otsFile, OTS_HEADER, PENDING_TAG, varbytes, varuint } from '../../../../test/fixtures/ots-build';
import * as fx from '../../../../test/fixtures/ots-vectors';
import {
  explorerOrderHex,
  MAX_DEPTH,
  MAX_OTS_BASE64,
  MAX_OTS_BYTES,
  MAX_STEPS,
  commitsTo,
  parseOts,
  parseOtsBase64,
  readProof,
  startsFromBatch,
  type Attestation,
  type OtsErrorCode,
  type OtsProof,
} from './ots';

// Real proofs from the OpenTimestamps project (test/fixtures/ots-vectors.ts), with their expected values worked out by an independent
// reference replay (a short Python script over hashlib), not by this module; then hostile and hand-built proofs.

const HEADER = OTS_HEADER;
const BITCOIN = BITCOIN_TAG;
const PENDING = PENDING_TAG;
const DIGEST = hexBytes('03ba204e50d126e4674c005e04d82e84c21366780af1f43bd54a37816b6ab340');
/** A proof file: sha256 file hash over `DIGEST` followed by the given tree bytes. */
const proof = (tree: Uint8Array | number[], digest = DIGEST): Uint8Array => otsFile(tree, digest);
const code = (bytes: Uint8Array): OtsErrorCode | 'ok' => {
  const r = parseOts(bytes);
  return r.ok ? 'ok' : r.error;
};
const must = (b64: string): OtsProof => {
  const r = parseOtsBase64(b64);
  if (!r.ok) throw new Error(`fixture did not parse: ${r.error}`);
  return r.proof;
};
const kinds = (a: Attestation[]): string[] => a.map((x) => x.kind);

describe('real proofs', () => {
  it('hello-world: a Bitcoin attestation at block 358391, with the commitment the reference replay gives', () => {
    const p = must(fx.helloWorld);
    expect(p.hashOp).toBe('sha256');
    expect(toHex(p.digest)).toBe('03ba204e50d126e4674c005e04d82e84c21366780af1f43bd54a37816b6ab340'); // sha256 of "Hello World!\n"
    expect(p.attestations).toHaveLength(1);
    const a = p.attestations[0]!;
    expect(a.kind).toBe('bitcoin');
    if (a.kind !== 'bitcoin') return;
    expect(a.height).toBe(358391);
    // As produced by the operations, in the byte order of the block header ...
    expect(toHex(a.message)).toBe('007ee445d23ad061af4a36b809501fab1ac4f2d7e7a739817dd0cbb7ec661b8a');
    // ... which is the merkle root of that block reversed (the order explorers print). This constant is the block's published root; it is
    // written down here once so the byte order is pinned. No code path in the app fetches it.
    expect(explorerOrderHex(a.message)).toBe('8a1b66ecb7cbd07d8139a7e7d7f2c41aab1f5009b8364aaf61d03ad245e47e00');
  });

  it('a pending proof keeps its calendar address and the message it asks to attest', () => {
    const p = must(fx.incomplete);
    expect(toHex(p.digest)).toBe('05c4f616a8e5310d19d938cfd769864d7f4ccdc2ca8b479b10af83564b097af9');
    expect(kinds(p.attestations)).toEqual(['pending']);
    const a = p.attestations[0]!;
    if (a.kind !== 'pending') throw new Error('expected pending');
    expect(a.uri).toMatch(/^https:\/\/[a-z0-9.-]+$/);
    expect(toHex(a.message)).toBe('57cfa5c46716df9bd9e83595bce439c58108d8fcc1678f30d4c6731c3f1fa6c79ed712c66fb1ac8d4e4eb0e7');
  });

  it('an unknown notary is kept as unknown, with its tag and payload size', () => {
    const a = must(fx.unknownNotary).attestations;
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ kind: 'unknown', tag: '0102030405060708', payloadBytes: 46 });
    expect(toHex(a[0]!.message)).toBe('57e89d286d747eb37844e2f7a3e47f883487015a068004e8763af2e68e22f5bc558c3b72fd28d6202633185c');
  });

  it('a fork keeps every attestation, in file order', () => {
    expect(kinds(must(fx.knownAndUnknownNotary).attestations)).toEqual(['pending', 'unknown']);
    expect(kinds(must(fx.twoCalendars).attestations)).toEqual(['pending', 'pending']);
    expect(kinds(must(fx.merkle1).attestations)).toEqual(['pending', 'pending']);
    const [first, second] = must(fx.twoCalendars).attestations;
    expect(toHex(first!.message)).toBe('57d46515fdd8c2334c77b1f204338bb2178d73e523988d7dcda13259d3a099f31623755deadd66b1688d5574');
    expect(toHex(second!.message)).toBe('57d4651676e9ac3b3b57c1584828ea5162979c96483a03c87c69a1b8614d1cbaf387e0f5647b90ea1b270a97');
  });

  it('a proof with a keccak256 step (several notaries, one of them Ethereum) is refused whole, by name', () => {
    expect(parseOtsBase64(fx.differentBlockchains)).toEqual({ ok: false, error: 'unsupported-op' });
  });

  it('a proof of a SHA-1 file digest parses, but it can never be about a batch id', () => {
    const p = must(fx.sha1Collision);
    expect(p.hashOp).toBe('sha1');
    expect(p.digest).toHaveLength(20);
    expect(kinds(p.attestations)).toEqual(['pending', 'bitcoin', 'pending', 'pending']);
    expect(p.attestations[1]).toMatchObject({ kind: 'bitcoin', height: 466906 });
    expect(commitsTo(p, toHex(p.digest).padEnd(64, '0'))).toBe(false);
  });

  it('bad-stamp: syntactically fine, claims the same block with another commitment (nothing here checks it against Bitcoin)', () => {
    const real = must(fx.helloWorld).attestations[0]!;
    const fake = must(fx.badStamp).attestations[0]!;
    expect(fake).toMatchObject({ kind: 'bitcoin', height: 358391 });
    expect(toHex(fake.message)).toBe('921f81b9147c9aebe712d7805d810cf0f762479967e4c26008178277b89db41b');
    expect(toHex(fake.message)).not.toBe(toHex(real.message));
  });

  it('the project\'s own invalid examples are refused with a typed reason', () => {
    expect(parseOtsBase64(fx.badMajorVersion)).toEqual({ ok: false, error: 'unsupported-version' });
    expect(parseOtsBase64(fx.invalidFileDigestType)).toEqual({ ok: false, error: 'bad-file-op' });
    // The project's "exceeds max msg length" example grows its message with the hexlify operation (f3), which this reader does not know; the length limit itself is tested below by hand.
    expect(parseOtsBase64(fx.exceedsMaxMsgLength)).toEqual({ ok: false, error: 'unsupported-op' });
  });
});

describe('does the proof commit to this batch', () => {
  const id = '03ba204e50d126e4674c005e04d82e84c21366780af1f43bd54a37816b6ab340';
  it('is true for the exact starting digest, false for any other id or a malformed one', () => {
    expect(readProof(fx.helloWorld, id)).toMatchObject({ ok: true, commits: true });
    expect(readProof(fx.helloWorld, id.replace(/0$/, '1'))).toMatchObject({ ok: true, commits: false });
    expect(readProof(fx.helloWorld, id.toUpperCase())).toMatchObject({ ok: true, commits: false });
    expect(readProof(fx.helloWorld, id.slice(2))).toMatchObject({ ok: true, commits: false });
    expect(readProof(fx.helloWorld, '')).toMatchObject({ ok: true, commits: false });
  });
  it('needs sha256 as the file hash: the same 32 bytes under keccak256 are not a batch commitment', () => {
    const bytes = cat(HEADER, [0x67], DIGEST, bitcoinLeaf(1));
    const p = parseOts(bytes);
    expect(p.ok && p.proof.hashOp).toBe('keccak256');
    expect(p.ok && commitsTo(p.proof, id)).toBe(false);
  });
  it('a refused proof is reported, never matched', () => {
    expect(readProof('not base 64!', id)).toEqual({ ok: false, error: 'bad-base64' });
    expect(readProof('', id)).toEqual({ ok: false, error: 'bad-magic' });
  });
});

describe('the header gate (decided from the first bytes, before any replay)', () => {
  const id = '03ba204e50d126e4674c005e04d82e84c21366780af1f43bd54a37816b6ab340';
  it('is true for a sha256 proof over exactly this id, and does not look at the tree', () => {
    expect(startsFromBatch(fx.helloWorld, id)).toBe(true);
    const text = toBase64(proof([0xf0, 0x01, 0x01, ...bitcoinLeaf(1)]));
    expect(startsFromBatch(text, id)).toBe(true);
    expect(startsFromBatch(toBase64(proof([0x42, 0x42])), id)).toBe(true); // a broken tree: only the full read refuses it
    expect(readProof(toBase64(proof([0x42, 0x42])), id)).toMatchObject({ ok: false });
  });
  it('is false for another id, a malformed id, another file hash, another version, wrong magic, or a text too short to hold the header', () => {
    expect(startsFromBatch(fx.helloWorld, id.replace(/0$/, '1'))).toBe(false);
    expect(startsFromBatch(fx.helloWorld, id.toUpperCase())).toBe(false);
    expect(startsFromBatch(fx.helloWorld, id.slice(2))).toBe(false);
    expect(startsFromBatch(toBase64(cat(HEADER, [0x67], DIGEST, bitcoinLeaf(1))), id)).toBe(false);
    const other = Uint8Array.from(proof(bitcoinLeaf(1)));
    other[31] = 2;
    expect(startsFromBatch(toBase64(other), id)).toBe(false);
    other[31] = 1;
    other[3] = other[3]! ^ 1;
    expect(startsFromBatch(toBase64(other), id)).toBe(false);
    expect(startsFromBatch(toBase64(proof(bitcoinLeaf(1)).subarray(0, 64)), id)).toBe(false);
    expect(startsFromBatch('', id)).toBe(false);
    expect(startsFromBatch('not base 64!', id)).toBe(false);
  });
  it('decodes only the head of a very long text', () => {
    expect(startsFromBatch(toBase64(proof(bitcoinLeaf(1))) + '!'.repeat(MAX_OTS_BASE64), id)).toBe(false); // too long: refused at once
    expect(startsFromBatch(toBase64(proof(bitcoinLeaf(1))).slice(0, 88) + '!!!!', id)).toBe(true); // the tail is not read by the gate
  });
});

describe('the operations', () => {
  it('append and prepend build the message in order; the attestation sees the result', () => {
    const r = parseOts(proof([0xf1, ...varbytes([1, 2]), 0xf0, ...varbytes([3]), ...bitcoinLeaf(7)]));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(toHex(r.proof.attestations[0]!.message)).toBe(`0102${toHex(DIGEST)}03`);
  });
  it('the hash operations hash the message so far (checked against the platform\'s own hashes)', () => {
    const h = (name: string, b: Uint8Array): Uint8Array => new Uint8Array(createHash(name).update(b).digest());
    const sha = h('sha256', DIGEST);
    const rip = h('ripemd160', sha);
    const r = parseOts(proof([0xff, 0x08, ...bitcoinLeaf(1), 0x08, 0x03, ...bitcoinLeaf(2)]));
    expect(r.ok && r.proof.attestations.map((a) => toHex(a.message))).toEqual([toHex(sha), toHex(rip)]);
  });
  it('a fork reads its branches in order, each from the same message', () => {
    const r = parseOts(proof([0xff, 0xf0, ...varbytes([9]), ...bitcoinLeaf(1), 0xff, 0xf1, ...varbytes([8]), ...bitcoinLeaf(2), ...bitcoinLeaf(3)]));
    expect(r.ok && r.proof.attestations.map((a) => (a.kind === 'bitcoin' ? a.height : 0))).toEqual([1, 2, 3]);
    expect(r.ok && toHex(r.proof.attestations[0]!.message)).toBe(`${toHex(DIGEST)}09`);
    expect(r.ok && toHex(r.proof.attestations[1]!.message)).toBe(`08${toHex(DIGEST)}`);
    expect(r.ok && toHex(r.proof.attestations[2]!.message)).toBe(toHex(DIGEST));
  });
});

describe('hostile input never throws and gets a typed error', () => {
  it('every proper prefix of a real proof is refused', () => {
    for (const b64 of [fx.helloWorld, fx.twoCalendars]) {
      const full = fromBase64(b64);
      for (let n = 0; n < full.length; n++) expect(parseOts(full.subarray(0, n)).ok, `prefix ${n}`).toBe(false);
      expect(parseOts(full).ok).toBe(true);
    }
  });
  it('the first fault in a truncated proof is named', () => {
    const full = fromBase64(fx.helloWorld);
    expect(code(full.subarray(0, 10))).toBe('bad-magic');
    expect(code(full.subarray(0, 31))).toBe('truncated');
    expect(code(full.subarray(0, 100))).toBe('truncated');
    expect(code(new Uint8Array(0))).toBe('bad-magic');
  });
  it('bytes after the tree are refused', () => {
    expect(code(cat(fromBase64(fx.helloWorld), [0]))).toBe('trailing-bytes');
  });
  it('flipping any single byte never throws, and a result is either a typed error or a proof that no longer says the same thing', () => {
    const full = fromBase64(fx.helloWorld);
    const original = parseOts(full);
    for (let i = 0; i < full.length; i++) {
      const changed = Uint8Array.from(full);
      changed[i] = changed[i]! ^ 0x55;
      const r = parseOts(changed);
      if (r.ok) expect(JSON.stringify(r.proof, (_k, v) => (v instanceof Uint8Array ? toHex(v) : v))).not.toBe(JSON.stringify(original.ok && original.proof, (_k, v) => (v instanceof Uint8Array ? toHex(v) : v)));
      else expect(typeof r.error).toBe('string');
    }
  });
  it('a proof or its text that is too big is refused before anything is read', () => {
    expect(code(new Uint8Array(MAX_OTS_BYTES + 1))).toBe('too-large');
    expect(parseOtsBase64('A'.repeat(MAX_OTS_BASE64 + 4))).toEqual({ ok: false, error: 'too-large' });
    // The base64 of the largest allowed size is exactly the stored limit.
    expect(Math.ceil(MAX_OTS_BYTES / 3) * 4).toBe(MAX_OTS_BASE64);
    expect(toBase64(new Uint8Array(MAX_OTS_BYTES)).length).toBe(MAX_OTS_BASE64);
  });
  it('text that is not canonical base64 is refused', () => {
    for (const bad of ['AA', 'AA=A', 'A===', '%%%%', 'AAAA\n', 'aGl=']) expect(parseOtsBase64(bad), bad).toEqual({ ok: false, error: 'bad-base64' });
  });
  it('a wrong magic or version or file operation is named', () => {
    const wrong = Uint8Array.from(HEADER);
    wrong[3] = 0x41;
    expect(code(cat(wrong, [0x08], DIGEST, bitcoinLeaf(1)))).toBe('bad-magic');
    expect(code(cat(HEADER.subarray(0, HEADER.length - 1), [2, 0x08], DIGEST, bitcoinLeaf(1)))).toBe('unsupported-version');
    expect(code(cat(HEADER.subarray(0, HEADER.length - 1), [0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01, 0x08], DIGEST, bitcoinLeaf(1)))).toBe('unsupported-version');
    expect(code(cat(HEADER, [0x09], DIGEST, bitcoinLeaf(1)))).toBe('bad-file-op');
  });
  it('an operation this reader does not know is named, not skipped', () => {
    for (const tag of [0x02, 0x67, 0xf2, 0xf3, 0x01, 0x04, 0x7f]) expect(code(proof([tag, ...bitcoinLeaf(1)])), tag.toString(16)).toBe('unsupported-op');
  });
  it('an operand that is empty, or longer than the limit, or past the end, is refused', () => {
    expect(code(proof([0xf0, 0x00, ...bitcoinLeaf(1)]))).toBe('bad-length');
    expect(code(proof([0xf0, ...varuint(4097), ...new Array(4097).fill(1), ...bitcoinLeaf(1)]))).toBe('bad-length');
    expect(code(proof([0xf0, ...varuint(40), 1, 2, 3]))).toBe('truncated');
    expect(code(proof([0xf0, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01, 1]))).toBe('bad-length'); // a length too long to be an integer
  });
  it('an operation whose result would be too long is refused', () => {
    expect(code(proof([0xf0, ...varbytes(new Array(4064).fill(1)), ...bitcoinLeaf(1)]))).toBe('ok'); // 32 + 4064 = 4096
    expect(code(proof([0xf0, ...varbytes(new Array(4065).fill(1)), ...bitcoinLeaf(1)]))).toBe('message-too-long');
  });
  it('a fork marker with nothing after it is refused', () => {
    expect(code(proof([0xff]))).toBe('truncated');
    expect(code(proof([0xff, 0x00]))).toBe('truncated');
  });

  it('nesting is limited to 256 operations on one path', () => {
    expect(code(proof([...new Array(MAX_DEPTH).fill(0x08), ...bitcoinLeaf(1)]))).toBe('ok');
    expect(code(proof([...new Array(MAX_DEPTH + 1).fill(0x08), ...bitcoinLeaf(1)]))).toBe('too-deep');
    // Far deeper than any stack could take if it were recursed without a limit.
    expect(code(proof(new Array(40000).fill(0x08)))).toBe('too-deep');
  });
  it('the number of branches is limited', () => {
    const leaf = [0x00, ...hexBytes('1122334455667788'), 0x00];
    const many = (n: number): number[] => Array.from({ length: n }, () => [0xff, ...leaf]).flat();
    expect(code(proof([...many(MAX_STEPS - 1), ...leaf]))).toBe('ok');
    expect(code(proof([...many(MAX_STEPS), ...leaf]))).toBe('too-many-steps');
  });
  it('the total bytes hashed are limited, even when every step is small', () => {
    // One 4096-byte message hashed by a thousand-odd branches: 12 bytes of file each, 4 MiB of work.
    const branch = [0xff, 0x08, 0x00, ...hexBytes('1122334455667788'), 0x00];
    const tree = [0xf0, ...varbytes(new Array(4064).fill(7)), ...Array.from({ length: 1500 }, () => branch).flat(), 0x08, 0x00, ...hexBytes('1122334455667788'), 0x00];
    expect(tree.length).toBeLessThan(MAX_OTS_BYTES);
    expect(code(proof(tree))).toBe('too-much-work');
  });

  describe('attestations', () => {
    const tagged = (tag: Uint8Array | number[], payload: Uint8Array | number[]) => proof([0x00, ...tag, ...varbytes(payload)]);
    it('a known tag whose payload is not read exactly is a bad attestation, not an unknown one', () => {
      expect(code(tagged(BITCOIN, []))).toBe('bad-attestation');
      expect(code(tagged(BITCOIN, [...varuint(5), 0]))).toBe('bad-attestation');
      expect(code(tagged(BITCOIN, [0x80]))).toBe('bad-attestation');
      expect(code(tagged(BITCOIN, varuint(2 ** 32)))).toBe('bad-attestation');
      expect(code(tagged(BITCOIN, varuint(2 ** 32 - 1)))).toBe('ok');
      expect(code(tagged(PENDING, []))).toBe('bad-attestation');
      expect(code(tagged(PENDING, [...varbytes(hexBytes('6162')), 0]))).toBe('bad-attestation');
      expect(code(tagged(PENDING, varbytes(hexBytes('c328'))))).toBe('bad-attestation'); // not UTF-8
      expect(code(tagged(PENDING, varbytes(hexBytes('68692068692f'))))).toBe('bad-attestation'); // a space is not allowed in an address
      expect(code(tagged(PENDING, varbytes(new Array(1001).fill(0x61))))).toBe('bad-attestation');
      expect(code(tagged(PENDING, varbytes(new Array(1000).fill(0x61))))).toBe('ok');
    });
    it('an unknown tag keeps any payload up to the limit, and not beyond', () => {
      expect(code(tagged([1, 2, 3, 4, 5, 6, 7, 8], new Array(4096).fill(1)))).toBe('ok');
      expect(code(tagged([1, 2, 3, 4, 5, 6, 7, 8], new Array(4097).fill(1)))).toBe('bad-length');
      expect(code(proof([0x00, 1, 2, 3]))).toBe('truncated');
    });
    it('a Bitcoin height is read as a whole number, little-endian base 128', () => {
      const r = parseOts(tagged(BITCOIN, [0xf7, 0xef, 0x15]));
      expect(r.ok && r.proof.attestations[0]).toMatchObject({ kind: 'bitcoin', height: 358391 });
    });
  });
});
