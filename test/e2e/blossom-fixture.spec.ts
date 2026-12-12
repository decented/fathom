import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { request } from 'node:https';
import { test } from '@playwright/test';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { browserEndpointCodec } from '../../src/lib/platform/browser/sync-endpoint';
import { createBlossomServer, type BlossomFixture } from './fixtures/blossom-server';
import { createRelay } from './fixtures/relay';
import { selfSignedTls } from './fixtures/tls';

// Browserless: Node HTTPS requests against the Blossom fixture.
const tls = selfSignedTls();
const owner = generateSecretKey(), stranger = generateSecretKey();
const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
function bearer(secret: Uint8Array, verb: string, hash: string, offset = 900): string {
  const now = Math.floor(Date.now() / 1000);
  const event = finalizeEvent({ kind: 24242, created_at: now - 5, content: `${verb} blob`, tags: [['t', verb], ['x', hash], ['expiration', String(now + offset)]] }, secret);
  return 'Nostr ' + Buffer.from(JSON.stringify(event)).toString('base64');
}
function call(method: string, url: string, headers: Record<string, string> = {}, body?: Uint8Array): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method, headers, rejectUnauthorized: false }, response => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject); req.end(body);
  });
}
async function withBlossom(options: Parameters<typeof createBlossomServer>[0] extends infer O ? Partial<O> : never, body: (server: BlossomFixture) => Promise<void>): Promise<void> {
  const server = await createBlossomServer({ tls, ...options });
  try { await body(server); } finally { await server.close(); }
}

test('PUT stores a blob by hash; GET and HEAD return it', async () => {
  await withBlossom({}, async (server) => {
    const bytes = new TextEncoder().encode('ciphertext, not really'), hash = sha256(bytes);
    const put = await call('PUT', server.uploadUrl, { authorization: bearer(owner, 'upload', hash), 'content-type': 'application/octet-stream', 'x-sha-256': hash }, bytes);
    assert.equal(put.status, 201);
    assert.deepEqual(JSON.parse(put.body.toString()), { url: `${server.origin}/${hash}`, sha256: hash, size: bytes.byteLength, type: 'application/octet-stream', uploaded: JSON.parse(put.body.toString()).uploaded });
    assert.equal((await call('PUT', server.uploadUrl, { authorization: bearer(owner, 'upload', hash) }, bytes)).status, 200);   // already stored
    const get = await call('GET', `${server.origin}/${hash}`);
    assert.equal(get.status, 200); assert.deepEqual(new Uint8Array(get.body), bytes); assert.equal(get.headers['content-type'], 'application/octet-stream');
    assert.equal((await call('GET', `${server.origin}/${hash}.bin`)).status, 200);
    const head = await call('HEAD', `${server.origin}/${hash}`);
    assert.equal(head.status, 200); assert.equal(head.headers['content-length'], String(bytes.byteLength)); assert.equal(head.body.byteLength, 0);
    assert.equal((await call('GET', `${server.origin}/${'0'.repeat(64)}`)).status, 404);
    assert.equal((await call('HEAD', `${server.origin}/${'0'.repeat(64)}`)).status, 404);
    assert.deepEqual(server.blobs().map(blob => blob.sha256), [hash]);
    assert.equal(get.headers['access-control-allow-origin'], '*');
    assert.match(String((await call('OPTIONS', server.uploadUrl)).headers['access-control-allow-methods']), /DELETE/);
  });
});

test('uploads need a valid credential for exactly that body', async () => {
  await withBlossom({}, async (server) => {
    const bytes = new Uint8Array([1, 2, 3]), hash = sha256(bytes), other = sha256(new Uint8Array([9]));
    assert.equal((await call('PUT', server.uploadUrl, {}, bytes)).status, 401);
    assert.equal((await call('PUT', server.uploadUrl, { authorization: bearer(owner, 'upload', other) }, bytes)).status, 401);
    assert.equal((await call('PUT', server.uploadUrl, { authorization: bearer(owner, 'delete', hash) }, bytes)).status, 401);
    assert.equal((await call('PUT', server.uploadUrl, { authorization: bearer(owner, 'upload', hash, -10) }, bytes)).status, 401);   // expired
    assert.equal((await call('PUT', server.uploadUrl, { authorization: bearer(owner, 'upload', hash), 'x-sha-256': other }, bytes)).status, 400);
    assert.deepEqual(server.blobs(), []);
  });
});

test('only the uploader may DELETE, with a delete credential for that blob', async () => {
  await withBlossom({}, async (server) => {
    const bytes = new Uint8Array([7, 7, 7]), hash = sha256(bytes), url = `${server.origin}/${hash}`;
    await call('PUT', server.uploadUrl, { authorization: bearer(owner, 'upload', hash) }, bytes);
    assert.equal((await call('DELETE', url)).status, 401);
    assert.equal((await call('DELETE', url, { authorization: bearer(owner, 'upload', hash) })).status, 401);
    assert.equal((await call('DELETE', url, { authorization: bearer(stranger, 'delete', hash) })).status, 403);
    assert.equal(server.blobs().length, 1);
    assert.equal((await call('DELETE', url, { authorization: bearer(owner, 'delete', hash) })).status, 200);
    assert.equal(server.blobs().length, 0); assert.equal((await call('GET', url)).status, 404);
    assert.equal((await call('DELETE', url, { authorization: bearer(owner, 'delete', hash) })).status, 404);
  });
});

test('authForGet, inject and offline', async () => {
  await withBlossom({ authForGet: true }, async (server) => {
    const bytes = new Uint8Array([4, 5, 6]), hash = server.inject(bytes, getPublicKey(owner)), url = `${server.origin}/${hash}`;
    assert.equal((await call('GET', url)).status, 401);
    assert.equal((await call('GET', url, { authorization: bearer(stranger, 'get', hash) })).status, 200);
    assert.deepEqual(server.bytes(hash), bytes);
    server.goOffline();
    await assert.rejects(call('GET', url, { authorization: bearer(stranger, 'get', hash) }));
    server.goOnline();
    assert.equal((await call('GET', url, { authorization: bearer(stranger, 'get', hash) })).status, 200);
    assert.ok(server.requests.includes(`GET /${hash}`));
  });
});

test('fixture endpoints are accepted by the app endpoint codec', async () => {
  const relay = await createRelay({ tls });
  try {
    await withBlossom({}, async (server) => {
      // The app drops a media target whose host is not a DNS name, so a numeric-IP Blossom origin would silently disable uploads.
      assert.equal(browserEndpointCodec.mediaAuthHost!(server.origin), 'localhost');
      const normalized = browserEndpointCodec.normalize({ mode: 2, relays: [relay.endpoint], media: [server.origin] });
      assert.deepEqual(normalized.invalid, []);
      assert.deepEqual(normalized.relays.map(target => target.id), [relay.endpoint]);
      assert.deepEqual(normalized.media.map(target => target.id), [server.origin]);
    });
  } finally { await relay.close(); }
});
