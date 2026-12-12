import assert from 'node:assert/strict';
import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import { verifyEvent } from 'nostr-tools/pure';
import { build } from 'vite';
import type { RelayRolesFixture } from './fixtures/relay-roles';

interface BrowserGlobal { relayRoles?: RelayRolesFixture }
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
let directory = '', assets = '', tls: { key: Buffer; cert: Buffer };
test.describe.configure({ mode: 'serial' });
test.use({ ignoreHTTPSErrors: true, launchOptions: { args: ['--ignore-certificate-errors'] } });
test.beforeAll(async () => {
  const temporary = process.env.FATHOM_RELAY_ROLES_TMPDIR ?? tmpdir(); await mkdir(temporary, { recursive: true });
  directory = await mkdtemp(resolve(temporary, 'fathom-native-relay-roles-')); assets = resolve(directory, 'assets');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', resolve(directory, 'key.pem'), '-out', resolve(directory, 'cert.pem'), '-subj', '/CN=localhost', '-days', '1'], { stdio: 'ignore' });
  tls = { key: await readFile(resolve(directory, 'key.pem')), cert: await readFile(resolve(directory, 'cert.pem')) };
  await build({ root: ROOT, configFile: false, publicDir: false, cacheDir: resolve(directory, 'cache'), logLevel: 'silent',
    build: { outDir: assets, lib: { entry: resolve(ROOT, 'test/e2e/fixtures/relay-roles.ts'), formats: ['es'], fileName: () => 'roles.js' } } });
});
test.afterAll(async () => { if (directory && process.env.FATHOM_RELAY_ROLES_KEEP_TMP !== '1') await rm(directory, { recursive: true, force: true }); });

for (const mode of ['separate', 'auth-required', 'capacity', 'cancel', 'calendar'] as const) {
  test(`native relay publication roles ${mode}`, async ({ page }) => {
    const errors: string[] = [], unexpected: string[] = [], snapshots: unknown[] = [];
    const peers: { socket: WebSocket; path: string; frames: string[]; events: { id: string; kind: number; pubkey: string }[]; authenticated: boolean; authKeys: string[] }[] = [];
    let active = 0, maximum = 0, origin = '';
    const server = createServer(tls, (request, response) => { void (async () => {
      const path = new URL(request.url ?? '/', 'https://fixture.invalid').pathname;
      if (path === '/') { response.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': "default-src 'none'; script-src 'self'; connect-src wss://127.0.0.1:*; object-src 'none'; base-uri 'none'" }).end('<!doctype html><title>Relay role proof</title>'); return; }
      const file = resolve(assets, '.' + path);
      if (!file.startsWith(assets + '/') || extname(file) !== '.js') { unexpected.push(path); response.writeHead(404).end(); return; }
      response.writeHead(200, { 'content-type': 'text/javascript' }).end(await readFile(file));
    })().catch(() => { response.writeHead(404).end(); }); });
    const wss = new WebSocketServer({ server });
    wss.on('connection', (socket, request) => {
      active++; maximum = Math.max(maximum, active);
      const peer = { socket, path: request.url ?? '', frames: [] as string[], events: [] as { id: string; kind: number; pubkey: string }[], authenticated: false, authKeys: [] as string[] };
      peers.push(peer);
      const challenge = 'native-role-' + peers.length;
      socket.on('close', () => { active--; });
      socket.on('message', raw => {
        try {
          const frame = raw.toString(); peer.frames.push(frame);
          const [verb, event] = JSON.parse(frame) as [string, { id: string; pubkey: string; kind: number; content: string; created_at: number; tags: string[][]; sig: string }];
          assert.equal(verifyEvent(event), true);
          if (verb === 'AUTH') {
            assert.equal(event.kind, 22242); assert.equal(event.content, '');
            assert.deepEqual(event.tags, [['relay', origin.replace('https:', 'wss:') + peer.path], ['challenge', challenge]]);
            assert.equal(peer.events[0]?.kind, 4460);
            peer.authKeys.push(event.pubkey); peer.authenticated = true;
            socket.send(JSON.stringify(['OK', event.id, true, '']));
          } else {
            assert.equal(verb, 'EVENT'); peer.events.push(event);
            if (mode === 'capacity' || mode === 'cancel' && event.kind === 1059) return;
            if (event.kind === 1059 && mode === 'auth-required') { socket.send(JSON.stringify(['OK', event.id, false, 'auth-required: no identity publication'])); return; }
            if (event.kind === 4460 && !peer.authenticated) {
              socket.send(JSON.stringify(['AUTH', challenge])); socket.send(JSON.stringify(['OK', event.id, false, 'auth-required: device'])); return;
            }
            if (event.kind === 1059) socket.send(JSON.stringify(['AUTH', challenge]));
            // Spec 09 B.4: the relay challenges the calendar socket too; on the refusing path it demands AUTH for the event.
            if (event.kind === 30871) {
              socket.send(JSON.stringify(['AUTH', challenge]));
              if (peer.path.endsWith('/refuse')) { socket.send(JSON.stringify(['OK', event.id, false, 'auth-required: calendar'])); return; }
            }
            socket.send(JSON.stringify(['OK', event.id, true, '']));
          }
        } catch (error) { errors.push(String(error)); }
      });
    });
    await new Promise<void>(yes => server.listen(0, '127.0.0.1', yes));
    origin = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const endpoint = origin.replace('https:', 'wss:') + '/roles/a';
    const report = () => page.evaluate(() => (globalThis as unknown as BrowserGlobal).relayRoles!.report());
    const start = (role: 'device' | 'identity' | 'calendar', label: string, url = endpoint) => page.evaluate(({ role, label, url }) =>
      (globalThis as unknown as BrowserGlobal).relayRoles!.start(role, url, label), { role, label, url });
    const accepted = async (label: string) => { await expect.poll(async () => (await report()).outcomes[label]).toEqual({ kind: 'accepted' }); };
    page.on('pageerror', error => errors.push(error.message));
    try {
      await page.goto(origin);
      await page.evaluate(async () => {
        const path = '/roles.js'; const module = await import(/* @vite-ignore */ path) as { createRelayRolesFixture(): RelayRolesFixture };
        (globalThis as unknown as BrowserGlobal).relayRoles = module.createRelayRolesFixture();
      });
      if (mode === 'separate') {
        const device = await start('device', 'device'); await accepted('device');
        const before = await report();
        const identity = await start('identity', 'identity'); await accepted('identity');
        const after = await report();
        assert.equal(peers.length, 2); assert.equal(after.authCalls, 1); assert.equal(after.authLookups, before.authLookups);
        assert.deepEqual(peers[0]!.authKeys, [after.publicKey]); assert.deepEqual(peers[1]!.authKeys, []);
        assert.deepEqual(peers[1]!.frames, ['["EVENT",' + identity.wire + ']']);
        assert.equal(peers[0]!.frames.filter(frame => frame === '["EVENT",' + device.wire + ']').length, 2);
        assert.equal(after.notifications.length, 1);
        snapshots.push({ phase: 'actual-native-device-auth-then-separate-identity', before, after });
      } else if (mode === 'auth-required') {
        await start('identity', 'identity');
        await expect.poll(async () => (await report()).outcomes.identity).toEqual({ kind: 'unavailable', reason: 'authentication-required' });
        const refused = await report(); assert.equal(refused.authLookups, 0); assert.equal(refused.authCalls, 0);
        await start('identity', 'retry');
        await expect.poll(async () => (await report()).outcomes.retry).toEqual({ kind: 'unavailable', reason: 'authentication-required' });
        assert.equal(peers.length, 1); assert.equal(peers[0]!.frames.length, 1);
        await start('device', 'device'); await accepted('device');
        const beforeRetry = await report(); await start('identity', 'after-device');
        await expect.poll(async () => (await report()).outcomes['after-device']).toEqual({ kind: 'unavailable', reason: 'authentication-required' });
        assert.equal((await report()).authLookups, beforeRetry.authLookups); assert.equal(peers.length, 2);
        snapshots.push({ phase: 'matching-native-refusal-no-challenge-no-auth-fallback-or-churn', refused, after: await report() });
      } else if (mode === 'capacity') {
        for (const [index, role] of (['device', 'identity', 'device', 'identity'] as const).entries())
          await start(role, 'held-' + index, endpoint.replace('/a', index < 2 ? '/a' : '/b'));
        await expect.poll(() => peers.reduce((n, peer) => n + peer.events.length, 0)).toBe(4);
        await start('identity', 'fifth', endpoint.replace('/a', '/c'));
        assert.equal((await report()).connections.length, 4);
        await expect.poll(async () => (await report()).outcomes.fifth).toEqual({ kind: 'unavailable', reason: 'cancelled' });
        assert.equal(peers.length, 4); assert.equal(active, 4);
        peers[0]!.socket.send(JSON.stringify(['OK', peers[0]!.events[0]!.id, true, ''])); await accepted('held-0');
        await start('identity', 'evict', endpoint.replace('/a', '/c'));
        await expect.poll(async () => (await report()).outcomes.evict).toEqual({ kind: 'unavailable', reason: 'cancelled' });
        await expect.poll(async () => (await report()).connections.filter(c => c.retired).length).toBe(1);
        await start('identity', 'fresh', endpoint.replace('/a', '/c'));
        await expect.poll(() => peers.length).toBe(5);
        await expect.poll(() => peers[4]!.events.length).toBe(1);
        peers[4]!.socket.send(JSON.stringify(['OK', peers[4]!.events[0]!.id, true, ''])); await accepted('fresh');
        assert.equal(maximum, 4); assert.equal(active, 4);
        snapshots.push({ phase: 'four-aggregate-native-sockets-and-actual-retirement-before-replacement', maximum, actual: await report() });
      } else if (mode === 'calendar') {
        const device = await start('device', 'device'); await accepted('device');
        const before = await report();
        const calendar = await start('calendar', 'calendar'); await accepted('calendar');
        const after = await report();
        assert.equal(peers.length, 2); assert.equal(after.authCalls, 1); assert.equal(after.authLookups, before.authLookups);
        assert.deepEqual(peers[0]!.authKeys, [after.publicKey]); assert.deepEqual(peers[1]!.authKeys, []);
        assert.deepEqual(peers[1]!.frames, ['["EVENT",' + calendar.wire + ']']);
        assert.equal(peers[0]!.frames.filter(frame => frame === '["EVENT",' + device.wire + ']').length, 2);
        assert.equal(after.notifications.length, 1);
        await start('calendar', 'refused', endpoint.replace('/a', '/refuse'));
        await expect.poll(async () => (await report()).outcomes.refused).toEqual({ kind: 'unavailable', reason: 'authentication-required' });
        // Give a wrongly answering client time to send AUTH before the frames are judged.
        await page.waitForTimeout(250);
        const refused = await report();
        assert.equal(peers.length, 3); assert.deepEqual(peers[2]!.authKeys, []); assert.deepEqual(peers[2]!.frames.map(frame => JSON.parse(frame)[0]), ['EVENT']);
        assert.deepEqual(peers[1]!.authKeys, []); assert.deepEqual(peers[1]!.frames, ['["EVENT",' + calendar.wire + ']']);
        assert.equal(refused.authCalls, 1); assert.equal(refused.authLookups, before.authLookups); assert.equal(refused.notifications.length, 1);
        snapshots.push({ phase: 'actual-native-device-auth-then-separate-calendar-and-refusal-without-auth', before, after, refused });
      } else {
        await start('device', 'device'); await accepted('device');
        const identity = await start('identity', 'identity');
        await expect.poll(() => peers[1]?.events.length ?? 0).toBe(1);
        await page.evaluate(() => (globalThis as unknown as BrowserGlobal).relayRoles!.cancel('identity'));
        await expect.poll(async () => (await report()).outcomes.identity).toEqual({ kind: 'unavailable', reason: 'cancelled' });
        const fresh = await start('identity', 'fresh'); await expect.poll(() => peers[1]!.events.length).toBe(2);
        const before = await report(); peers[1]!.socket.send(JSON.stringify(['OK', identity.id, true, '']));
        await expect.poll(async () => (await report()).connections[1]!.received).toBeGreaterThan(before.connections[1]!.received);
        assert.equal((await report()).outcomes.fresh, null);
        peers[1]!.socket.send(JSON.stringify(['OK', fresh.id, true, ''])); await accepted('fresh');
        assert.equal(peers.length, 2); assert.equal((await report()).authCalls, 1);
        snapshots.push({ phase: 'actual-role-local-cancel-late-old-ack-then-fresh-success', actual: await report() });
      }
      assert.deepEqual(errors, []); assert.deepEqual(unexpected, []);
    } finally {
      if (process.env.FATHOM_RELAY_ROLES_EVIDENCE) await writeFile(process.env.FATHOM_RELAY_ROLES_EVIDENCE + `.${mode}.json`, JSON.stringify({ snapshots,
        peers: peers.map(({ path, frames, events, authKeys }) => ({ path, frames, events, authKeys })), maximum,
        scope: 'Actual native browser/nostr-tools/local TLS WebSockets with page-only synthetic keys. No Core, Root, Runtime, Worker, account, publication authority or anonymity claim.' }, null, 2) + '\n');
      try { await page.evaluate(async () => { await (globalThis as unknown as BrowserGlobal).relayRoles?.close(); }); }
      finally { for (const peer of peers) peer.socket.terminate(); await new Promise<void>(yes => wss.close(() => yes())); server.closeAllConnections(); await new Promise<void>(yes => server.close(() => yes())); }
    }
  });
}
