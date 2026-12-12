import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export interface MissingPeerPoint { id: string; createdAt: number }
/** Independent small full-range IDList responder. No production codec/client is
 * imported. Development evidence additionally compares every real query with
 * the pinned C++ responder; routine browser runs need no compiler. */
export function createMissingFactsPeer(root: string, input: readonly MissingPeerPoint[]) {
  const points = input.map(point => ({ ...point })).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  assert.ok(points.length < 32); assert.equal(new Set(points.map(point => point.id)).size, points.length);
  for (const point of points) { assert.match(point.id, /^[0-9a-f]{64}$/); assert.ok(Number.isSafeInteger(point.createdAt) && point.createdAt >= 0); }
  const response = Buffer.concat([Buffer.from([0x61, 0, 0, 2, points.length]), ...points.map(point => Buffer.from(point.id, 'hex'))]).toString('hex');
  const provenance = JSON.parse(readFileSync(resolve(root, 'test/negentropy/provenance.json'), 'utf8')) as { revision: string; files: Record<string, string> };
  assert.equal(provenance.revision, 'b3687652922785c6f3b6c00684f51c6977965784');
  const hash = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
  const supplied = process.env.FATHOM_RUNTIME_MISSING_REFERENCE, binary = supplied ? realpathSync(supplied) : null;
  let binarySha256: string | null = null, exactQueriesVerified = 0;
  if (binary) {
    const manifest = JSON.parse(readFileSync(binary + '.json', 'utf8')) as { revision: string; binarySha256: string; adapterSha256: string; provenanceSha256: string; files: Record<string, string> };
    assert.equal(manifest.revision, provenance.revision); assert.deepEqual(manifest.files, provenance.files);
    assert.equal(hash(binary), manifest.binarySha256); binarySha256 = manifest.binarySha256;
    assert.equal(hash(resolve(root, 'test/negentropy/reference-peer.cpp')), manifest.adapterSha256);
    assert.equal(hash(resolve(root, 'test/negentropy/provenance.json')), manifest.provenanceSha256);
    for (const [path, digest] of Object.entries(provenance.files)) assert.equal(hash(resolve(dirname(binary), 'checkout', path)), digest);
  }
  const exchanges: { query: string; response: string; clientIds: string[]; cppVerified: boolean }[] = [];
  return {
    reply(query: string): string {
      assert.match(query, /^[0-9a-f]+$/); const bytes = Buffer.from(query, 'hex');
      assert.deepEqual([...bytes.subarray(0, 4)], [0x61, 0, 0, 2]); const count = bytes[4]!; assert.ok(count < 32); assert.equal(bytes.length, 5 + count * 32);
      const clientIds = Array.from({ length: count }, (_, index) => bytes.subarray(5 + index * 32, 37 + index * 32).toString('hex')); assert.equal(new Set(clientIds).size, count);
      if (binary) {
        const commands = points.map(point => `item ${point.createdAt} ${point.id}\n`).join('') + `seal\nmsg ${query}\n`;
        const output = execFileSync(binary, ['32768'], { input: commands, encoding: 'utf8', timeout: 10000, maxBuffer: 1048576 }).trim().split('\n');
        assert.deepEqual(output, ['ready', response]); exactQueriesVerified++;
      }
      exchanges.push({ query, response, clientIds, cppVerified: binary !== null }); return response;
    },
    evidence() { return { reference: provenance.revision, oracleEnabled: binary !== null, binarySha256, exactQueriesVerified, exchanges, serverIds: points.map(point => point.id) }; },
  };
}
