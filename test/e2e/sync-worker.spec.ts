import assert from 'node:assert/strict';
import { expect, test, type Page, type Worker } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, rm, writeFile, cp } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { fathomMessageRegistry } from '../../scripts/message-registry.mjs';
import type { RuntimeRootWorkerFixture } from './fixtures/runtime-root-worker';
import { finalizeEvent, verifyEvent } from 'nostr-tools/pure';
import { WebSocket, WebSocketServer } from 'ws';
import type { OutboxTransport } from '../../src/lib/app/outbox-driver';
import type { AttemptOutcome } from '../../src/lib/core/sync/outbox';
import type { RelayAuthResult } from '../../src/lib/core/sync/device-auth';
import { wireJson } from '../../src/lib/core/events/wire';
// Read the same canonical policy data used by the source export and deployment checker.
const SYNC_WORKER_CSP = (JSON.parse(readFileSync(new URL('../../src/lib/platform/browser/sync-worker-policy.json', import.meta.url), 'utf8')) as { csp: string }).csp;
import { scenario } from '../fixtures/scenario';
import type { BlobUploadAuthResult } from '../../src/lib/core/sync/blob-upload-auth-types';
import { createUploadCoreFixture } from './fixtures/sync-upload';
import type { SessionOwnerUploadFixture } from './fixtures/session-owner-upload';
import { createUploadServer } from './fixtures/upload-server';
import { createReceiveCoreFixture } from './fixtures/sync-receive';
import { createReceiveServer, type ReceiveServerMode } from './fixtures/receive-server';
import type { FiniteFactQuery, FiniteFactIngressResult } from '../../src/lib/core/sync/finite-receive-types';
import type { ExplicitFiniteReceiveResult, ExplicitFiniteReceiveOperation, FiniteReceiveController, FiniteReceiveFacility, FiniteFactReceiveTransport } from '../../src/lib/app/finite-receive';

// This isolated origin deliberately proves a page CSP denial. It therefore imports
// Playwright directly instead of the app-flow guard that rejects every CSP violation.
test.describe.configure({ mode: 'serial' });
test.use({ ignoreHTTPSErrors: true, launchOptions: { args: ['--ignore-certificate-errors'] } });

const PAGE_POLICY = "default-src 'none'; script-src 'self'; worker-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'";
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
let directory = '';
let assets = '';
let tls: { key: Buffer; cert: Buffer };
const fixture = scenario(); fixture.standardFamily();
const event = fixture.events[0]!;
const eventWire = wireJson(event);
const device = fixture.fx.devices.mumPhone;

interface BrowserProof {
  transport: OutboxTransport & FiniteFactReceiveTransport;
  endpoint: string;
  controllers: Map<string, AbortController>;
  outcomes: Record<string, AttemptOutcome | undefined>;
  errors: Record<string, string | undefined>;
  connections: { endpoint: string; connectionId: string }[];
}
interface BrowserGlobal {
  proof?: BrowserProof;
  signFixtureAuth(input: { endpoint: string; challenge: string }): Promise<RelayAuthResult>;
  authorizeFixtureUpload(): Promise<BlobUploadAuthResult>;
  prepareFixtureReceive(options: { limit: number; ids?: readonly string[]; since?: number; until?: number }): Promise<FiniteFactQuery>;
  ingestFixtureReceive(wire: string): Promise<FiniteFactIngressResult>;
  cancelFixtureReceive(): Promise<void>;
  receiveFacility?: FiniteReceiveFacility;
  receiveCancellations?: Promise<void>[];
  receiveProof?: { controller: FiniteReceiveController; result: ExplicitFiniteReceiveResult | null; settled: boolean; operation?: ExplicitFiniteReceiveOperation };
  ownerUpload?: SessionOwnerUploadFixture;
  rootRuntime?: RuntimeRootWorkerFixture;
  policyViolations: { directive: string; blocked: string }[];
}
interface LocalFixture {
  origin: string;
  endpoint: string;
  frames: string[];
  paths: string[];
  errors: string[];
  workerRequests: { preflight: number; execution: number };
  setPolicy(value: 'valid' | 'missing' | 'broad'): void;
  accept(): void;
  publication(wire: string, endpoint: string): void;
  challenge(): void;
  readonly mediaRequests: number;
  close(): Promise<void>;
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((done, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', done); });
  return (server.address() as AddressInfo).port;
}
async function localFixture(options: { deferredAuth?: boolean } = {}): Promise<LocalFixture> {
  let policy: 'valid' | 'missing' | 'broad' = 'valid';
  const frames: string[] = [], paths: string[] = [], errors: string[] = [];
  const workerRequests = { preflight: 0, execution: 0 };
  const relay = createServer(tls, (_request, response) => { response.writeHead(404).end(); });
  const sockets = new WebSocketServer({ server: relay });
  const relayPort = await listen(relay);
  const endpoint = `wss://127.0.0.1:${relayPort}//vault/?z=2&a=1&a=3`;
  let expectedWire = eventWire, expectedId = event.id, authEndpoint = endpoint, challenged = !options.deferredAuth, mediaRequests = 0;
  sockets.on('connection', (socket, request) => {
    paths.push(request.url ?? '');
    let authenticated = false;
    if (challenged) socket.send(JSON.stringify(['AUTH', 'browser-fixture-challenge']));
    socket.on('message', (data) => {
      const raw = data.toString();
      // A Runtime in mode 2 also sends the family record's staged gift wraps (publish lane, M4 task 5): accept them apart; `frames` and these checks are about the stored fact.
      try { const [verb, event] = JSON.parse(raw) as [string, { kind?: unknown; id?: unknown }]; if (verb === 'EVENT' && event?.kind === 1059) { socket.send(JSON.stringify(['OK', event.id, true, ''])); return; } } catch { /* checked below */ }
      frames.push(raw);
      try {
        const frame = JSON.parse(raw) as [string, ReturnType<typeof finalizeEvent>];
        if (frame[0] === 'AUTH') {
          const auth = frame[1];
          if (!verifyEvent({ ...auth }) || auth.pubkey !== device.pubkey || auth.kind !== 22242 || auth.content !== ''
            || JSON.stringify(auth.tags) !== JSON.stringify([['relay', authEndpoint], ['challenge', 'browser-fixture-challenge']])) {
            errors.push('Invalid device AUTH'); socket.send(JSON.stringify(['OK', auth.id, false, 'restricted: invalid AUTH'])); return;
          }
          authenticated = true; socket.send(JSON.stringify(['OK', auth.id, true, '']));
        } else if (frame[0] === 'EVENT') {
          if (raw !== '["EVENT",' + expectedWire + ']') errors.push('Stored EVENT wire changed');
          if (!authenticated) { if (challenged) socket.send(JSON.stringify(['OK', expectedId, false, 'auth-required: device authentication'])); }
          else {
            // These must never acknowledge the stored event. The test releases only
            // the exact matching boolean OK after checking the browser is still waiting.
            socket.send(JSON.stringify(['NOTICE', 'accepted']));
            socket.send(JSON.stringify(['OK', '00'.repeat(32), true, '']));
            socket.send(JSON.stringify(['OK', expectedId, 'true', '']));
          }
        } else errors.push('Unexpected outbound relay frame');
      } catch { errors.push('Malformed outbound relay JSON'); }
    });
  });
  const pageServer = createServer(tls, (request, response) => {
    void (async () => {
      const path = new URL(request.url ?? '/', 'https://fixture.invalid').pathname;
      if (request.method !== 'GET' && request.method !== 'HEAD') { mediaRequests++; response.writeHead(404).end(); return; }
      if (path === '/') {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': PAGE_POLICY })
          .end('<!doctype html><meta charset="utf-8"><title>Isolated worker CSP proof</title>'); return;
      }
      const file = resolve(assets, '.' + path);
      if (!file.startsWith(assets + '/') || extname(file) !== '.js') { response.writeHead(404).end(); return; }
      const body = await readFile(file);
      const isWorker = path.includes('sync-worker-entry');
      const headers: Record<string, string> = { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' };
      if (isWorker) {
        if (request.headers['sec-fetch-dest'] === 'worker') workerRequests.execution++;
        else workerRequests.preflight++;
        if (policy !== 'missing') headers['content-security-policy'] = policy === 'valid' ? SYNC_WORKER_CSP : SYNC_WORKER_CSP.replace('https: wss:', '*');
      }
      response.writeHead(200, headers).end(body);
    })().catch(() => { if (!response.headersSent) response.writeHead(404); response.end(); });
  });
  const pagePort = await listen(pageServer);
  return {
    origin: `https://127.0.0.1:${pagePort}`, endpoint, frames, paths, errors, workerRequests,
    setPolicy(value) { policy = value; },
    accept() { for (const socket of sockets.clients) if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(['OK', expectedId, true, ''])); },
    publication(wire, target) { const parsed = JSON.parse(wire) as { id: string; pubkey: string }; assert.equal(parsed.pubkey, device.pubkey); expectedWire = wire; expectedId = parsed.id; authEndpoint = target; },
    challenge() { challenged = true; for (const socket of sockets.clients) if (socket.readyState === WebSocket.OPEN) { socket.send(JSON.stringify(['AUTH', 'browser-fixture-challenge'])); socket.send(JSON.stringify(['OK', expectedId, false, 'auth-required: device authentication'])); } },
    get mediaRequests() { return mediaRequests; },
    async close() {
      for (const socket of sockets.clients) socket.terminate();
      await new Promise<void>((done) => sockets.close(() => done()));
      relay.closeAllConnections(); pageServer.closeAllConnections();
      await Promise.all([new Promise<void>((done) => relay.close(() => done())), new Promise<void>((done) => pageServer.close(() => done()))]);
    },
  };
}

async function preparePage(page: Page, local: LocalFixture, auth: (input: { endpoint: string; challenge: string }) => Promise<RelayAuthResult>): Promise<void> {
  await page.exposeFunction('signFixtureAuth', auth);
  await page.addInitScript(() => {
    const target = globalThis as unknown as BrowserGlobal; target.policyViolations = [];
    document.addEventListener('securitypolicyviolation', (value) => { target.policyViolations.push({ directive: value.effectiveDirective, blocked: value.blockedURI }); });
  });
  await page.goto(local.origin);
}
async function attach(page: Page, endpoint: string, mode: 1 | 2 = 2): Promise<void> {
  await page.evaluate(async ({ endpoint, mode }) => {
    const target = globalThis as unknown as BrowserGlobal;
    await target.proof?.transport.close();
    const moduleUrl = '/sync-transport.js';
    const module = await import(moduleUrl) as typeof import('../../src/lib/platform/browser/sync-transport');
    const proof: BrowserProof = { endpoint, controllers: new Map(), outcomes: {}, errors: {}, connections: [], transport: null as unknown as OutboxTransport & FiniteFactReceiveTransport };
    proof.transport = module.createBrowserSyncPool().attach({
      clock: { nowSeconds: () => Math.floor(Date.now() / 1000) },
      timers: { schedule(ms, fn) { const timer = setTimeout(fn, ms); return () => clearTimeout(timer); } },
      active: () => true,
      configuration: () => ({ mode, revision: 'fixture-record', relays: [{ id: endpoint, url: endpoint, aliases: [endpoint] }], media: [], invalid: [] }),
      authenticate: (input) => target.signFixtureAuth(input),
    });
    proof.transport.subscribeConnection((value) => { proof.connections.push(value); }); target.proof = proof;
  }, { endpoint, mode });
}
async function send(page: Page, request: string, payload = { eventId: event.id, wire: eventWire }): Promise<void> {
  await page.evaluate(({ eventId, wire, request }) => {
    const proof = (globalThis as unknown as BrowserGlobal).proof!;
    const cancellation = new AbortController(); proof.controllers.set(request, cancellation);
    void proof.transport.send({ endpoint: { id: proof.endpoint, url: proof.endpoint, aliases: [proof.endpoint] }, payload: { kind: 'event', eventId, wire } }, cancellation.signal)
      .then((outcome) => { proof.outcomes[request] = outcome; }, (error: unknown) => { proof.errors[request] = String(error); });
  }, { ...payload, request });
}
async function outcome(page: Page, request: string): Promise<AttemptOutcome | null> {
  return page.evaluate((request) => (globalThis as unknown as BrowserGlobal).proof?.outcomes[request] ?? null, request);
}

async function attachUpload(page: Page, endpoint: string, mode: 1 | 2 = 2): Promise<void> {
  await page.evaluate(async ({ endpoint, mode }) => {
    const target = globalThis as unknown as BrowserGlobal;
    await target.proof?.transport.close();
    const moduleUrl = '/sync-transport.js';
    const module = await import(moduleUrl) as typeof import('../../src/lib/platform/browser/sync-transport');
    const proof: BrowserProof = { endpoint, controllers: new Map(), outcomes: {}, errors: {}, connections: [], transport: null as unknown as OutboxTransport & FiniteFactReceiveTransport };
    proof.transport = module.createBrowserSyncPool().attach({
      clock: { nowSeconds: () => Math.floor(Date.now() / 1000) },
      timers: { schedule(ms, fn) { const timer = setTimeout(fn, ms); return () => clearTimeout(timer); } },
      active: () => true,
      configuration: () => ({ mode, revision: 'fixture-upload-record', relays: [], media: [{ id: endpoint, url: endpoint, aliases: [endpoint] }], invalid: [] }),
      authenticate: async () => ({ kind: 'unavailable', reason: 'cancelled' }),
    });
    proof.transport.subscribeConnection((event) => proof.connections.push(event)); target.proof = proof;
  }, { endpoint, mode });
}

async function sendUpload(page: Page, request: string, bytes: Uint8Array, hash: string, subarray = false) {
  return page.evaluate(({ request, values, hash, subarray }) => {
    const target = globalThis as unknown as BrowserGlobal, proof = target.proof!;
    const backing = new Uint8Array(values.length + (subarray ? 2 : 0));
    if (subarray) { backing[0] = 251; backing[backing.length - 1] = 252; }
    const selected = subarray ? backing.subarray(1, -1) : backing; selected.set(values);
    const cancellation = new AbortController(); proof.controllers.set(request, cancellation);
    void proof.transport.send({ endpoint: { id: proof.endpoint, url: proof.endpoint, aliases: [proof.endpoint] },
      payload: { kind: 'blob', sha256: hash, bytes: selected }, authorizeUpload: () => target.authorizeFixtureUpload() }, cancellation.signal)
      .then((result) => { proof.outcomes[request] = result; }, () => { proof.errors[request] = 'Upload promise rejected'; });
    const evidence = { selectedLength: selected.byteLength, backingLength: backing.byteLength,
      sentinelsIntact: !subarray || backing[0] === 251 && backing[backing.length - 1] === 252 };
    if (subarray) selected.fill(0); // Caller mutation after admission must not alter the owned upload.
    return evidence;
  }, { request, values: [...bytes], hash, subarray });
}

interface UploadProof {
  local: LocalFixture;
  media: Awaited<ReturnType<typeof createUploadServer>>;
  core: Awaited<ReturnType<typeof createUploadCoreFixture>>;
}
async function withUploadProof(page: Page, run: (proof: UploadProof) => Promise<void>): Promise<void> {
  const local = await localFixture();
  let media: UploadProof['media'] | undefined, core: UploadProof['core'] | undefined;
  try {
    media = await createUploadServer(tls, local.origin); core = await createUploadCoreFixture(media.origin);
    media.configure({ hash: core.hash, bytes: core.bytes, devicePubkey: core.devicePubkey });
    await preparePage(page, local, async () => ({ kind: 'unavailable', reason: 'cancelled' }));
    const owner = core;
    await page.exposeFunction('authorizeFixtureUpload', () => owner.authenticate());
    await run({ local, media, core });
  } finally {
    try { if (!page.isClosed()) await page.evaluate(() => (globalThis as unknown as BrowserGlobal).proof?.transport.close()); }
    finally { await Promise.all([core?.close(), media?.close(), local.close()]); }
  }
}
interface OwnerWorkerObservation { worker: Worker; retired: Promise<void>; closed: boolean }
const ownerWorkerReports: unknown[] = [];
async function recordOwnerWorker(value: unknown): Promise<void> {
  ownerWorkerReports.push(value);
  if (process.env.FATHOM_OWNER_WORKER_EVIDENCE) await writeFile(process.env.FATHOM_OWNER_WORKER_EVIDENCE, JSON.stringify({ reports: ownerWorkerReports }, null, 2) + '\n');
}
async function withOwnerUploadProof(page: Page, run: (proof: {
  local: LocalFixture; media: Awaited<ReturnType<typeof createUploadServer>>;
  initial: Awaited<ReturnType<SessionOwnerUploadFixture['evidence']>>; workers: OwnerWorkerObservation[];
}) => Promise<void>): Promise<void> {
  const local = await localFixture(), workers: OwnerWorkerObservation[] = [];
  let media: Awaited<ReturnType<typeof createUploadServer>> | undefined;
  const observe = (worker: Worker) => {
    let closed = false;
    const retired = new Promise<void>(done => worker.once('close', () => { closed = true; done(); }));
    workers.push({ worker, retired, get closed() { return closed; } });
  };
  page.on('worker', observe);
  try {
    media = await createUploadServer(tls, local.origin);
    await preparePage(page, local, async () => ({ kind: 'unavailable', reason: 'cancelled' }));
    await page.bringToFront();
    await page.evaluate(async endpoint => {
      const moduleUrl = '/session-owner-upload.js';
      const module = await import(moduleUrl) as typeof import('./fixtures/session-owner-upload');
      (globalThis as unknown as BrowserGlobal).ownerUpload = await module.createSessionOwnerUploadFixture(endpoint);
    }, media.origin);
    const initial = await page.evaluate(() => (globalThis as unknown as BrowserGlobal).ownerUpload!.settled());
    media.configure({ hash: initial.hash, bytes: new Uint8Array(initial.bytes), devicePubkey: initial.devicePubkey });
    assert.deepEqual(initial.receipt, { blob: null, queue: null }); assert.deepEqual(initial.errors, []);
    assert.notEqual(initial.counterBefore, null); assert.equal(initial.counter, initial.counterBefore);
    assert.deepEqual(media.methods, []); assert.deepEqual(local.workerRequests, { preflight: 0, execution: 0 }); assert.equal(workers.length, 0);
    await run({ local, media, initial, workers });
  } finally {
    try {
      if (!page.isClosed()) await page.evaluate(() => (globalThis as unknown as BrowserGlobal).ownerUpload?.close());
      await Promise.all(workers.map(value => value.retired));
    } finally { page.removeListener('worker', observe); await Promise.all([media?.close(), local.close()]); }
  }
}
function auth(input: { endpoint: string; challenge: string }): RelayAuthResult {
  const signed = finalizeEvent({ kind: 22242, content: '', created_at: Math.floor(Date.now() / 1000), tags: [['relay', input.endpoint], ['challenge', input.challenge]] }, device.secretKey);
  return { kind: 'signed', eventId: signed.id, eventWire: wireJson(signed) };
}

async function attachReceiver(page: Page, endpoint: string): Promise<void> {
  await page.evaluate(async (endpoint) => {
    const target = globalThis as unknown as BrowserGlobal;
    const appUrl = '/finite-receive.js';
    const app = await import(appUrl) as typeof import('../../src/lib/app/finite-receive');
    await target.proof?.transport.close();
    const transportUrl = '/sync-transport.js';
    const transportModule = await import(transportUrl) as typeof import('../../src/lib/platform/browser/sync-transport');
    const transport = transportModule.createBrowserSyncPool().attach({
      clock: { nowSeconds: () => Math.floor(Date.now() / 1000) },
      timers: { schedule(ms, fn) { const timer = setTimeout(fn, ms); return () => clearTimeout(timer); } },
      active: () => true,
      configuration: () => ({ mode: 2, revision: 'fixture-receive-record', relays: [{ id: endpoint, url: endpoint, aliases: [endpoint] }], media: [], invalid: [] }),
      authenticate: (input) => target.signFixtureAuth(input),
    });
    target.proof = { transport, endpoint, controllers: new Map(), outcomes: {}, errors: {}, connections: [] };
    const owner = {
      async openFiniteFactReceive(options: import('../../src/lib/core/sync/finite-receive-types').OpenFiniteFactReceiveOptions) {
        const query = await target.prepareFixtureReceive({ limit: options.limit ?? 128, ...(options.ids === undefined ? {} : { ids: options.ids }),
          ...(options.since === undefined ? {} : { since: options.since }), ...(options.until === undefined ? {} : { until: options.until }) });
        const cancellation = new AbortController();
        return { kind: 'ready' as const, operation: {
          query, signal: cancellation.signal,
          inventory: async () => ({ kind: 'refused' as const, reason: 'nothing-to-query' as const }),
          async ingest(wire: string) {
            const received = await target.ingestFixtureReceive(wire);
            // The actual Node-side core already revoked its own authority. Mirror
            // that notification to this key-free browser bridge before returning.
            if (received.kind === 'processed' && received.scope !== 'live') cancellation.abort(received.scope === 'exhausted' ? 'budget-exhausted' : 'stale-scope');
            return received;
          },
          cancel() {
            if (!cancellation.signal.aborted) cancellation.abort('cancelled');
            (target.receiveCancellations ??= []).push(target.cancelFixtureReceive());
          },
        } };
      },
    };
    target.receiveFacility ??= app.createFiniteReceiveFacility();
    const controller = target.receiveFacility.controller({ owner: () => owner, transport, active: () => true,
      authenticate: (input) => target.signFixtureAuth(input) });
    target.receiveProof = { controller, result: null, settled: false };
  }, endpoint);
}

async function startReceive(page: Page, limit = 128, ids?: readonly string[], at?: number): Promise<void> {
  await page.evaluate(async ({ limit, ids, at }) => {
    const target = globalThis as unknown as BrowserGlobal;
    await Promise.all(target.receiveCancellations?.splice(0) ?? []);
    const proof = target.receiveProof!;
    proof.result = null; proof.settled = false;
    const operation = proof.controller.start({ limit, ...(ids === undefined ? {} : { ids }), ...(at === undefined ? {} : { since: at, until: at }) }); proof.operation = operation;
    void operation.result.then((result) => { proof.result = result; });
    void operation.settled.then(() => { proof.settled = true; });
  }, { limit, ids, at });
}

async function receiveResult(page: Page): Promise<ExplicitFiniteReceiveResult | null> {
  return page.evaluate(() => (globalThis as unknown as BrowserGlobal).receiveProof?.result ?? null);
}

async function withReceiveProof(page: Page, mode: ReceiveServerMode, run: (proof: {
  receiverPage: Page; relay: Awaited<ReturnType<typeof createReceiveServer>>;
  core: Awaited<ReturnType<typeof createReceiveCoreFixture>>; local: LocalFixture;
}) => Promise<void>): Promise<void> {
  const local = await localFixture(), relay = await createReceiveServer(tls);
  const receiverPage = await page.context().newPage();
  let core: Awaited<ReturnType<typeof createReceiveCoreFixture>> | undefined;
  try {
    core = await createReceiveCoreFixture(relay.endpoint); relay.configure(core); relay.setMode(mode);
    const owned = core;
    await preparePage(page, local, (input) => owned.sourceAuthenticate(input));
    await attach(page, relay.endpoint);
    await send(page, 'receive-source', { eventId: core.eventId, wire: core.eventWire });
    await expect.poll(() => outcome(page, 'receive-source')).toEqual({ kind: 'accepted' });
    expect(await core.completePublication({ kind: 'accepted' })).toEqual({ kind: 'applied' });
    await preparePage(receiverPage, local, (input) => owned.receiverAuthenticate(input));
    await receiverPage.exposeFunction('prepareFixtureReceive', async (options: { limit: number; ids?: readonly string[]; since?: number; until?: number }) => {
      const query = await owned.beginReceive(options); relay.query(query); return query;
    });
    await receiverPage.exposeFunction('ingestFixtureReceive', (wire: string) => owned.ingest(wire));
    await receiverPage.exposeFunction('cancelFixtureReceive', () => owned.cancelReceive());
    await attachReceiver(receiverPage, relay.endpoint);
    expect((await core.evidence()).storedWire).toBeNull();
    expect((await core.evidence()).receiverHasSourcePrivateKey).toBe(false);
    await run({ receiverPage, relay, core, local });
  } finally {
    try {
      for (const current of [page, receiverPage]) if (!current.isClosed()) await current.evaluate(async () => {
        const target = globalThis as unknown as BrowserGlobal; target.receiveProof?.controller.close();
        await target.proof?.transport.close();
        await target.receiveProof?.operation?.settled;
        await Promise.allSettled(target.receiveCancellations?.splice(0) ?? []);
      });
    } finally { await receiverPage.close(); await Promise.all([core?.close(), relay.close(), local.close()]); }
  }
}

test.beforeAll(async () => {
  directory = await mkdtemp(resolve(tmpdir(), 'fathom-sync-browser-')); assets = resolve(directory, 'assets');
  const key = resolve(directory, 'key.pem'), cert = resolve(directory, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' });
  tls = { key: await readFile(key), cert: await readFile(cert) };
  // A configless library fixture build only writes mkdtemp. No SvelteKit sync,
  // generated app files, app build directories or product test hooks are involved.
  await build({ root: ROOT, configFile: false, cacheDir: resolve(directory, 'vite-cache'), logLevel: 'silent', plugins: [fathomMessageRegistry(), svelte()],
    resolve: { alias: { '$lib': resolve(ROOT, 'src/lib'), '$app/navigation': resolve(ROOT, 'test/camera-root/navigation.ts'), '$app/state': resolve(ROOT, 'test/camera-root/page.svelte.ts') } },
    define: { __SYNC_BUILD__: JSON.stringify('fixture-build'), __APP_VERSION__: JSON.stringify(JSON.parse(await readFile(resolve(ROOT, 'package.json'), 'utf8')).version), 'import.meta.env.VITE_FATHOM_TEST_SIGNER': '""' }, worker: { format: 'iife' },
    build: { outDir: assets, emptyOutDir: false, lib: { entry: { 'sync-transport': resolve(ROOT, 'src/lib/platform/browser/sync-transport.ts'), 'finite-receive': resolve(ROOT, 'src/lib/app/finite-receive.ts'), 'session-owner-upload': resolve(ROOT, 'test/e2e/fixtures/session-owner-upload.ts'), 'runtime-root-worker': resolve(ROOT, 'test/e2e/fixtures/runtime-root-worker.ts'), 'runtime-root-receive': resolve(ROOT, 'test/e2e/fixtures/runtime-root-receive.ts') }, formats: ['es'], fileName: (_format, name) => name + '.js' } } });
  if (process.env.FATHOM_RUNTIME_ROOT_ASSETS) await cp(assets, process.env.FATHOM_RUNTIME_ROOT_ASSETS, { recursive: true });
});
test.afterAll(async () => { if (directory) await rm(directory, { recursive: true, force: true }); });

test('strict page CSP blocks relay access while validated network worker performs device AUTH and exact-wire publication', async ({ page }) => {
  const local = await localFixture();
  try {
    await preparePage(page, local, async (input) => auth(input));
    expect(await page.evaluate((endpoint) => new Promise<string>((done) => {
      try { const socket = new WebSocket(endpoint); socket.onopen = () => { socket.close(); done('opened'); }; socket.onerror = () => done('blocked'); }
      catch { done('blocked'); }
    }), local.endpoint)).toBe('blocked');
    await expect.poll(() => page.evaluate(() => (globalThis as unknown as BrowserGlobal).policyViolations.filter((value) => value.directive === 'connect-src').length)).toBe(1);
    expect(local.paths).toHaveLength(0);
    await attach(page, local.endpoint); await send(page, 'publish');
    await expect.poll(() => local.frames.filter((frame) => frame.startsWith('["EVENT",')).length).toBe(2);
    // Give the deliberately invalid ACKs a bounded delivery window before the
    // matching ACK is released; transport must still be waiting.
    await page.waitForTimeout(100);
    expect(await outcome(page, 'publish')).toBeNull();
    expect(local.frames.filter((frame) => frame.startsWith('["EVENT",'))).toEqual(['["EVENT",' + eventWire + ']', '["EVENT",' + eventWire + ']']);
    expect(local.frames.filter((frame) => frame.startsWith('["AUTH",'))).toHaveLength(1);
    expect(local.paths).toEqual(['//vault/?z=2&a=1&a=3']);
    local.accept(); await expect.poll(() => outcome(page, 'publish')).toEqual({ kind: 'accepted' });
    expect(local.workerRequests).toEqual({ preflight: 1, execution: 1 }); expect(local.errors).toEqual([]);
    expect(await page.evaluate(() => (globalThis as unknown as BrowserGlobal).proof!.connections.length)).toBe(1);
    expect(await page.evaluate(() => (globalThis as unknown as BrowserGlobal).proof!.errors)).toEqual({});
  } finally {
    try { if (!page.isClosed()) await page.evaluate(() => (globalThis as unknown as BrowserGlobal).proof?.transport.close()); }
    finally { await local.close(); }
  }
});

test('cancelled browser AUTH cannot publish its late signature and a new request reuses the healthy worker socket', async ({ page }) => {
  const local = await localFixture(); let release!: (value: RelayAuthResult) => void, firstInput: { endpoint: string; challenge: string } | null = null;
  const replacementEvent = fixture.events.find(candidate => candidate.pubkey === device.pubkey && candidate.id !== event.id);
  assert(replacementEvent); const replacementWire = wireJson(replacementEvent);
  try {
    await preparePage(page, local, async (input) => {
      if (!firstInput) { firstInput = input; return new Promise<RelayAuthResult>((done) => { release = done; }); }
      return auth(input);
    });
    await attach(page, local.endpoint); await send(page, 'cancelled');
    await expect.poll(() => firstInput !== null).toBe(true);
    await expect.poll(() => local.frames.filter(frame => frame.startsWith('["EVENT",')).length).toBe(1);
    await page.evaluate(() => (globalThis as unknown as BrowserGlobal).proof!.controllers.get('cancelled')!.abort());
    await expect.poll(() => outcome(page, 'cancelled')).toEqual({ kind: 'unavailable', reason: 'cancelled' });
    release(auth(firstInput!));
    // A later completed publication makes the negative late-signature assertion
    // meaningful without relying on an arbitrary sleep.
    // Resolving the Node binding may precede page AUTH retirement. The original
    // event stays exclusive until that actual work drains; a distinct valid fact
    // tests healthy socket reuse without assuming the same-event slot is free.
    local.publication(replacementWire, local.endpoint);
    await send(page, 'replacement', { eventId: replacementEvent.id, wire: replacementWire });
    await expect.poll(() => local.frames.filter((frame) => frame.startsWith('["EVENT",')).length).toBe(3);
    expect(local.frames.filter(frame => frame.startsWith('["EVENT",'))).toEqual(['["EVENT",' + eventWire + ']', '["EVENT",' + replacementWire + ']', '["EVENT",' + replacementWire + ']']);
    expect(local.frames.filter((frame) => frame.startsWith('["AUTH",'))).toHaveLength(1);
    expect(await outcome(page, 'replacement')).toBeNull();
    local.accept(); await expect.poll(() => outcome(page, 'replacement')).toEqual({ kind: 'accepted' });
    expect(local.paths).toHaveLength(1); expect(local.workerRequests.execution).toBe(1); expect(local.errors).toEqual([]);
    expect(await page.evaluate(() => (globalThis as unknown as BrowserGlobal).proof!.connections.length)).toBe(1);
    expect(await page.evaluate(() => (globalThis as unknown as BrowserGlobal).policyViolations)).toEqual([]);
  } finally {
    try { if (!page.isClosed()) await page.evaluate(() => (globalThis as unknown as BrowserGlobal).proof?.transport.close()); }
    finally { await local.close(); }
  }
});

test('mode1 stays inert and missing or broader worker response policy fails closed before worker execution', async ({ page }) => {
  const local = await localFixture();
  try {
    await preparePage(page, local, async (input) => auth(input));
    await attach(page, local.endpoint, 1); await send(page, 'local-only');
    await expect.poll(() => outcome(page, 'local-only')).toEqual({ kind: 'unavailable', reason: 'cancelled' });
    expect(local.workerRequests).toEqual({ preflight: 0, execution: 0 }); expect(local.paths).toHaveLength(0);
    for (const policy of ['missing', 'broad'] as const) {
      local.setPolicy(policy); await attach(page, local.endpoint); await send(page, policy);
      await expect.poll(() => outcome(page, policy)).toEqual({ kind: 'error', code: 'connection' });
      expect(local.workerRequests.execution).toBe(0); expect(local.paths).toHaveLength(0);
    }
    expect(local.workerRequests.preflight).toBe(2); expect(local.errors).toEqual([]);
    expect(await page.evaluate(() => (globalThis as unknown as BrowserGlobal).policyViolations)).toEqual([]);
  } finally {
    try { if (!page.isClosed()) await page.evaluate(() => (globalThis as unknown as BrowserGlobal).proof?.transport.close()); }
    finally { await local.close(); }
  }
});

test('actual session owner remains inert then drives native worker upload and real Core receipts', async ({ page }) => {
  await withOwnerUploadProof(page, async ({ local, media, initial, workers }) => {
    await page.context().addCookies([{ name: 'fixture-owner-cookie', value: 'must-be-omitted', url: media.origin, secure: true, httpOnly: true, sameSite: 'None' }]);
    const value = await page.evaluate(async () => { const owner = (globalThis as unknown as BrowserGlobal).ownerUpload!; owner.start(); return owner.settled(); });
    assert.deepEqual(value.receipt, { blob: 'ok', queue: 'ok' }); assert.equal(value.counter, initial.counterBefore); assert.deepEqual(value.errors, []);
    assert.deepEqual(media.evidence, { preflights: 1, puts: 1, bodyExact: true, hashExact: true, deviceCredential: true, cookieOmitted: true, referrerOmitted: true });
    assert.deepEqual(media.methods, ['OPTIONS /upload', 'PUT /upload']); assert.deepEqual(media.errors, []); assert.equal(media.canaryRequests, 0);
    assert.deepEqual(local.workerRequests, { preflight: 1, execution: 1 }); assert.equal(workers.length, 1); assert.deepEqual(local.paths, []);
    const after = await page.evaluate(() => (globalThis as unknown as BrowserGlobal).ownerUpload!.close());
    await Promise.all(workers.map(worker => worker.retired)); assert.equal(workers.every(worker => worker.closed), true); assert.equal(page.workers().length, 0);
    assert.deepEqual(after.receipt, { blob: 'ok', queue: 'ok' }); assert.equal(after.counter, initial.counterBefore);
    assert.deepEqual(await page.evaluate(() => (globalThis as unknown as BrowserGlobal).policyViolations), []);
    await recordOwnerWorker({ mode: 'complete', before: initial, after, http: media.evidence, workerRequests: local.workerRequests, nativeWorkerClosed: workers.every(worker => worker.closed) });
  });
});

test('actual session owner cancellation retires the native worker and denies held response credit', async ({ page }) => {
  await withOwnerUploadProof(page, async ({ local, media, initial, workers }) => {
    media.setMode('held');
    await page.evaluate(() => (globalThis as unknown as BrowserGlobal).ownerUpload!.start());
    await expect.poll(() => media.completedBodies).toBe(1);
    const before = await page.evaluate(() => (globalThis as unknown as BrowserGlobal).ownerUpload!.evidence());
    assert.notEqual(before.receipt.blob, 'ok'); assert.notEqual(before.receipt.queue, 'ok'); assert.equal(workers.length, 1);
    const after = await page.evaluate(() => (globalThis as unknown as BrowserGlobal).ownerUpload!.close());
    await Promise.all(workers.map(worker => worker.retired)); assert.equal(workers.every(worker => worker.closed), true); assert.equal(page.workers().length, 0);
    media.release();
    const late = await page.evaluate(() => (globalThis as unknown as BrowserGlobal).ownerUpload!.evidence());
    assert.notEqual(after.receipt.blob, 'ok'); assert.notEqual(after.receipt.queue, 'ok'); assert.deepEqual(late.receipt, after.receipt);
    assert.equal(late.counter, initial.counterBefore); assert.deepEqual(late.errors, []); assert.deepEqual(media.errors, []); assert.equal(media.canaryRequests, 0);
    assert.equal(media.evidence.bodyExact, true); assert.equal(media.evidence.deviceCredential, true); assert.deepEqual(local.workerRequests, { preflight: 1, execution: 1 });
    assert.deepEqual(await page.evaluate(() => (globalThis as unknown as BrowserGlobal).policyViolations), []);
    await recordOwnerWorker({ mode: 'cancel', before: initial, pending: before, after: late, http: media.evidence, workerRequests: local.workerRequests, nativeWorkerClosed: workers.every(worker => worker.closed) });
  });
});

for (const status of ['created', 'existing'] as const) {
  test(`validated worker uploads exact owned ciphertext (${status}) and actual core completion alone stores receipts`, async ({ page }) => {
    await withUploadProof(page, async ({ local, media, core }) => {
      media.setMode(status);
      await page.context().addCookies([{ name: 'fixture-upload-cookie', value: 'must-be-omitted', url: media.origin,
        secure: true, httpOnly: true, sameSite: 'None' }]);
      if (status === 'created') {
        expect(await page.evaluate(async (endpoint) => {
          try { await fetch(endpoint + '/upload', { method: 'PUT', body: new Uint8Array([1]) }); return 'opened'; }
          catch { return 'blocked'; }
        }, media.origin)).toBe('blocked');
        expect(media.methods).toEqual([]);
        await expect.poll(() => page.evaluate(() => (globalThis as unknown as BrowserGlobal).policyViolations.length)).toBe(1);
      }
      await attachUpload(page, media.origin);
      const ownership = await sendUpload(page, 'upload', core.bytes, core.hash, status === 'existing');
      expect(ownership).toEqual(status === 'created' ? { selectedLength: 0, backingLength: 0, sentinelsIntact: true }
        : { selectedLength: core.bytes.byteLength, backingLength: core.bytes.byteLength + 2, sentinelsIntact: true });
      await expect.poll(() => outcome(page, 'upload')).toEqual({ kind: 'accepted' });
      expect(media.evidence).toEqual({ preflights: 1, puts: 1, bodyExact: true, hashExact: true,
        deviceCredential: true, cookieOmitted: true, referrerOmitted: true });
      expect(media.methods).toEqual(['OPTIONS /upload', 'PUT /upload']); expect(media.errors).toEqual([]);
      expect(media.canaryRequests).toBe(0); expect(local.paths).toEqual([]);
      expect(await core.receipt()).toEqual({ blob: null, queue: null });
      expect(await core.complete({ kind: 'accepted' })).toEqual({ kind: 'applied' });
      expect(await core.receipt()).toEqual({ blob: 'ok', queue: 'ok' });
      expect(await page.evaluate(() => (globalThis as unknown as BrowserGlobal).proof!.connections)).toEqual([]);
      expect(await page.evaluate(() => (globalThis as unknown as BrowserGlobal).proof!.errors)).toEqual({});
    });
  });
}

for (const mode of ['wrong-hash', 'gzip-oversize', 'redirect'] as const) {
  test(`upload ${mode} cannot produce an accepted receipt or contact a descriptor/redirect target`, async ({ page }) => {
    await withUploadProof(page, async ({ media, core }) => {
      media.setMode(mode); await attachUpload(page, media.origin); await sendUpload(page, 'rejected', core.bytes, core.hash);
      const expected: AttemptOutcome = { kind: 'error', code: mode === 'redirect' ? 'connection' : 'upload-response-invalid' };
      await expect.poll(() => outcome(page, 'rejected')).toEqual(expected);
      expect(media.evidence.puts).toBe(1); expect(media.evidence.bodyExact).toBe(true);
      expect(media.evidence.deviceCredential).toBe(true); expect(media.errors).toEqual([]); expect(media.canaryRequests).toBe(0);
      expect(await core.complete(expected)).toEqual({ kind: 'applied' });
      const receipt = await core.receipt(); expect(receipt.blob).toBeNull(); expect(receipt.queue).toBe('pending');
    });
  });
}

test('cancelling an actual upload before its held response ignores late success and keeps receipts pending', async ({ page }) => {
  await withUploadProof(page, async ({ media, core }) => {
    media.setMode('held'); await attachUpload(page, media.origin); await sendUpload(page, 'cancelled-upload', core.bytes, core.hash);
    await expect.poll(() => media.completedBodies).toBe(1);
    expect(await outcome(page, 'cancelled-upload')).toBeNull();
    await page.evaluate(() => (globalThis as unknown as BrowserGlobal).proof!.controllers.get('cancelled-upload')!.abort());
    await expect.poll(() => outcome(page, 'cancelled-upload')).toEqual({ kind: 'unavailable', reason: 'cancelled' });
    media.release();
    expect(await core.complete({ kind: 'unavailable', reason: 'cancelled' })).toEqual({ kind: 'ignored' });
    expect(await core.receipt()).toEqual({ blob: null, queue: null }); expect(media.canaryRequests).toBe(0);
    expect(media.errors).toEqual([]);
  });
});

test('upload mode1 preserves caller bytes and invalid worker hosting policy never transmits ciphertext', async ({ page }) => {
  await withUploadProof(page, async ({ local, media, core }) => {
    await attachUpload(page, media.origin, 1);
    expect((await sendUpload(page, 'mode1-upload', core.bytes, core.hash)).selectedLength).toBe(core.bytes.byteLength);
    await expect.poll(() => outcome(page, 'mode1-upload')).toEqual({ kind: 'unavailable', reason: 'cancelled' });
    expect(local.workerRequests).toEqual({ preflight: 0, execution: 0 });
    for (const policy of ['missing', 'broad'] as const) {
      local.setPolicy(policy); await attachUpload(page, media.origin); await sendUpload(page, policy, core.bytes, core.hash);
      await expect.poll(() => outcome(page, policy)).toEqual({ kind: 'error', code: 'connection' });
      expect(local.workerRequests.execution).toBe(0);
    }
    expect(media.methods).toEqual([]); expect(media.canaryRequests).toBe(0);
    expect(await core.receipt()).toEqual({ blob: null, queue: null });
  });
});

for (const mode of ['normal', 'short-page', 'auth-hint'] as const) {
  test(`finite worker receive (${mode}) folds a genuine published fact and remains honest on repeat`, async ({ page }) => {
    await withReceiveProof(page, mode, async ({ receiverPage, relay, core, local }) => {
      expect(await receiverPage.evaluate((endpoint) => new Promise<string>((done) => {
        try { const socket = new WebSocket(endpoint); socket.onopen = () => { socket.close(); done('opened'); }; socket.onerror = () => done('blocked'); }
        catch { done('blocked'); }
      }), relay.endpoint)).toBe('blocked');
      expect(relay.evidence.connections).toBe(1);
      for (let iteration = 0; iteration < 2; iteration++) {
        await startReceive(receiverPage);
        await expect.poll(() => receiveResult(receiverPage)).toMatchObject({ kind: 'finished', summary: {
          stop: { kind: 'eose' }, receivedEvents: 1, deliveredEvents: 1, relayComplete: 'unverified',
        }, progress: { attempted: 1, admitted: iteration === 0 ? 1 : 0, dropped: iteration === 0 ? 0 : 1 } });
        await expect.poll(() => receiverPage.evaluate(() => (globalThis as unknown as BrowserGlobal).receiveProof!.settled)).toBe(true);
        const evidence = await core.evidence();
        expect(evidence.storedWire).toBe(core.eventWire);
        expect(evidence.receiverText).toBe(evidence.expectedText); expect(evidence.sourceText).toBe(evidence.expectedText);
        expect(evidence.receiverUnchanged).toBe(true); expect(evidence.receiverAuthored).toBe(false);
        expect(evidence.receiverParked).toBe(false); expect(evidence.sourceReceipt).toBe('ok');
        expect(evidence.receiverHasSourcePrivateKey).toBe(false);
      }
      expect(relay.evidence.sourceAuth).toBe(1); expect(relay.evidence.receiverAuth).toBe(1);
      expect(relay.evidence.connections).toBe(2); expect(relay.evidence.closes).toBeGreaterThanOrEqual(2);
      expect(new Set(relay.subscriptions).size).toBe(relay.subscriptions.length);
      expect(relay.publishedWires).toEqual(['["EVENT",' + core.eventWire + ']', '["EVENT",' + core.eventWire + ']']);
      expect(relay.errors).toEqual([]); expect(local.paths).toEqual([]);
    });
  });
}

for (const mode of ['auth-hint', 'old-id', 'wrong-id'] as const) {
  test(`exact-ID finite fetch (${mode}) preserves one conjunctive TLS request and actual core scope`, async ({ page }) => {
    await withReceiveProof(page, mode, async ({ receiverPage, relay, core }) => {
      await startReceive(receiverPage, 128, [core.eventId], core.eventCreatedAt);
      await expect.poll(() => receiveResult(receiverPage)).toMatchObject({ kind: 'finished', summary: {
        stop: mode === 'wrong-id' ? { kind: 'error', code: 'protocol' } : { kind: 'eose' },
        relayComplete: 'unverified', receivedEvents: mode === 'wrong-id' ? 0 : 1,
      }, progress: { attempted: mode === 'wrong-id' ? 0 : 1, admitted: mode === 'wrong-id' ? 0 : 1 } });
      await expect.poll(() => receiverPage.evaluate(() => (globalThis as unknown as BrowserGlobal).receiveProof!.settled)).toBe(true);
      const evidence = await core.evidence();
      expect(evidence.storedWire).toBe(mode === 'wrong-id' ? null : core.eventWire); expect(evidence.otherStored).toBe(false);
      expect(evidence.receiverUnchanged).toBe(true); expect(evidence.receiverHasSourcePrivateKey).toBe(false);
      expect(relay.filters).toHaveLength(2); expect(relay.filters[0]).toEqual(relay.filters[1]);
      for (const filter of relay.filters) {
        expect(filter.ids).toEqual([core.eventId]); expect(filter.kinds).toEqual([4460]);
        expect(filter.authors).toContain(core.sourceDevice); expect(filter['#v'].length).toBeGreaterThan(0);
        expect(filter.since).toBe(core.eventCreatedAt); expect(filter.until).toBe(core.eventCreatedAt); expect(filter.limit).toBe(128);
      }
      expect(relay.errors).toEqual([]);
    });
  });
}

test('cancelled finite query ignores held old-subscription frames and a fresh query can receive them', async ({ page }) => {
  await withReceiveProof(page, 'held', async ({ receiverPage, relay, core }) => {
    await startReceive(receiverPage);
    await expect.poll(() => relay.heldQueries).toBe(1);
    expect((await core.evidence()).storedWire).toBeNull();
    await receiverPage.evaluate(() => (globalThis as unknown as BrowserGlobal).receiveProof!.controller.cancel());
    await expect.poll(() => receiveResult(receiverPage)).toMatchObject({ kind: 'refused', reason: 'cancelled' });
    await expect.poll(() => receiverPage.evaluate(() => (globalThis as unknown as BrowserGlobal).receiveProof!.settled)).toBe(true);
    core.cancelReceive(); relay.release();
    expect((await core.evidence()).storedWire).toBeNull();
    relay.setMode('normal'); await startReceive(receiverPage);
    await expect.poll(() => receiveResult(receiverPage)).toMatchObject({ kind: 'finished', summary: { stop: { kind: 'eose' }, relayComplete: 'unverified' },
      progress: { attempted: 1, admitted: 1, dropped: 0 } });
    expect((await core.evidence()).storedWire).toBe(core.eventWire);
    expect((await core.evidence()).receiverUnchanged).toBe(true);
    expect(relay.evidence.connections).toBe(2); expect(relay.errors).toEqual([]);
    expect(new Set(relay.subscriptions).size).toBe(relay.subscriptions.length);
  });
});

test('a finite relay flood stops within owned budgets and never reports complete catch-up', async ({ page }) => {
  await withReceiveProof(page, 'flood', async ({ receiverPage, relay, core }) => {
    await startReceive(receiverPage, 4);
    await expect.poll(async () => (await receiveResult(receiverPage))?.kind).toBe('finished');
    const result = await receiveResult(receiverPage);
    if (result?.kind !== 'finished') throw new Error('Finite flood result missing');
    expect(result.summary.stop.kind).toBe('bounded'); expect(result.summary.relayComplete).toBe('unverified');
    expect(result.summary.receivedEvents).toBeLessThanOrEqual(4);
    expect(result.progress.attempted).toBeLessThanOrEqual(4);
    expect(result.summary.receivedBytes).toBeGreaterThan(result.progress.attemptedBytes);
    expect(result.summary.deliveredEvents).toBeLessThan(result.progress.attempted);
    await expect.poll(() => receiverPage.evaluate(() => (globalThis as unknown as BrowserGlobal).receiveProof!.settled)).toBe(true);
    expect((await core.evidence()).receiverUnchanged).toBe(true); expect(relay.errors).toEqual([]);
  });
});

const runtimeRootReports: unknown[] = [];
async function recordRuntimeRoot(value: unknown) {
  runtimeRootReports.push(value);
  if (process.env.FATHOM_RUNTIME_ROOT_EVIDENCE) await writeFile(process.env.FATHOM_RUNTIME_ROOT_EVIDENCE, JSON.stringify({ reports: runtimeRootReports }, null, 2) + '\n');
}
async function withRuntimeRootProof(page: Page, options: { deferredAuth?: boolean; mediaOnly?: boolean }, run: (proof: {
  local: LocalFixture; initial: Awaited<ReturnType<RuntimeRootWorkerFixture['snapshot']>>; workers: OwnerWorkerObservation[];
}) => Promise<void>) {
  const local = await localFixture(options), workers: OwnerWorkerObservation[] = [], browserErrors: string[] = [];
  const pageError = (error: Error) => { browserErrors.push(error.message); };
  const consoleError = (message: import('@playwright/test').ConsoleMessage) => { if (message.type() === 'error' && !message.text().startsWith('Failed to load resource')) browserErrors.push(message.text()); };
  page.on('pageerror', pageError); page.on('console', consoleError);
  const observe = (worker: Worker) => {
    let closed = false;
    const retired = new Promise<void>(done => worker.once('close', () => { closed = true; done(); }));
    workers.push({ worker, retired, get closed() { return closed; } });
  };
  page.on('worker', observe);
  try {
    await page.addInitScript(() => {
      const target = globalThis as unknown as BrowserGlobal; target.policyViolations = [];
      document.addEventListener('securitypolicyviolation', value => target.policyViolations.push({ directive: value.effectiveDirective, blocked: value.blockedURI }));
    });
    await page.goto(local.origin); await page.bringToFront();
    await page.evaluate(async ({ endpoint, mediaOnly }) => {
      const moduleUrl = '/runtime-root-worker.js';
      const module = await import(moduleUrl) as typeof import('./fixtures/runtime-root-worker');
      (globalThis as unknown as BrowserGlobal).rootRuntime = await module.createRuntimeRootWorkerFixture(endpoint, mediaOnly);
    }, { endpoint: local.endpoint, mediaOnly: options.mediaOnly ?? false });
    const initial = await page.evaluate(() => (globalThis as unknown as BrowserGlobal).rootRuntime!.snapshot());
    local.publication(initial.wire, initial.endpoint);
    assert.equal(initial.storage, 'native IndexedDB'); assert.equal(initial.sameCore, true); assert.equal(initial.sessionClosed, false);
    assert.equal(initial.eventReceipt, null); assert.deepEqual(initial.errors, []); assert.notEqual(initial.counter, null);
    assert.equal(workers.length, 0); assert.deepEqual(local.workerRequests, { preflight: 0, execution: 0 }); assert.deepEqual(local.frames, []); assert.equal(local.mediaRequests, 0);
    await run({ local, initial, workers });
    assert.deepEqual(local.errors, []); assert.deepEqual(browserErrors, []); assert.deepEqual(await page.evaluate(() => (globalThis as unknown as BrowserGlobal).policyViolations), []);
  } finally {
    try { if (!page.isClosed()) await page.evaluate(() => (globalThis as unknown as BrowserGlobal).rootRuntime?.close()); await Promise.all(workers.map(worker => worker.retired)); }
    finally { page.removeListener('worker', observe); page.removeListener('pageerror', pageError); page.removeListener('console', consoleError); await local.close(); }
  }
}

test('actual Runtime Root publishes its stored fact through native Worker and actual device AUTH', async ({ page }) => {
  await withRuntimeRootProof(page, {}, async ({ local, initial, workers }) => {
    await page.evaluate(() => (globalThis as unknown as BrowserGlobal).rootRuntime!.request());
    await expect.poll(() => local.frames.some(frame => JSON.parse(frame)[0] === 'AUTH')).toBe(true);
    await expect.poll(() => local.frames.some(frame => JSON.parse(frame)[0] === 'EVENT')).toBe(true);
    const pending = await page.evaluate(() => (globalThis as unknown as BrowserGlobal).rootRuntime!.snapshot()); assert.equal(pending.eventReceipt, 'pending');
    local.accept();
    await expect.poll(() => page.evaluate(() => (globalThis as unknown as BrowserGlobal).rootRuntime!.status().completions.includes('applied'))).toBe(true);
    const after = await page.evaluate(() => (globalThis as unknown as BrowserGlobal).rootRuntime!.snapshot());
    assert.equal(after.eventReceipt, 'ok'); assert.equal(after.counter, initial.counter); assert.equal(after.sameCore, true); assert.equal(after.sessionClosed, false);
    assert.equal(workers.length, 1); assert.deepEqual(local.workerRequests, { preflight: 1, execution: 1 });
    assert(local.frames.filter(frame => JSON.parse(frame)[0] === 'EVENT').every(frame => frame === '["EVENT",' + initial.wire + ']'));
    const credential = JSON.parse(local.frames.find(frame => JSON.parse(frame)[0] === 'AUTH')!)[1];
    assert(verifyEvent({ ...credential })); assert.equal(credential.kind, 22242); assert.equal(credential.pubkey, initial.devicePubkey);
    await page.evaluate(() => (globalThis as unknown as BrowserGlobal).rootRuntime!.close()); await Promise.all(workers.map(worker => worker.retired));
    assert(workers.every(worker => worker.closed));
    await recordRuntimeRoot({ mode: 'complete', initial, pending, after, nativeWorkerClosed: true, workerRequests: local.workerRequests, auth: { device: credential.pubkey, kind: credential.kind, tags: credential.tags }, storedWireExact: true });
  });
});

test('actual Runtime Root Source waits queued real device AUTH after native Worker termination', async ({ page }) => {
  await withRuntimeRootProof(page, { deferredAuth: true }, async ({ local, initial, workers }) => {
    await page.evaluate(() => (globalThis as unknown as BrowserGlobal).rootRuntime!.request());
    await expect.poll(() => local.frames.some(frame => JSON.parse(frame)[0] === 'EVENT')).toBe(true);
    await page.evaluate(() => (globalThis as unknown as BrowserGlobal).rootRuntime!.holdWriter()); local.challenge();
    await expect.poll(() => page.evaluate(() => (globalThis as unknown as BrowserGlobal).rootRuntime!.status().authEntries)).toBe(1);
    await expect.poll(() => page.evaluate(() => (globalThis as unknown as BrowserGlobal).rootRuntime!.pendingWriter())).toBe(true);
    await page.evaluate(() => (globalThis as unknown as BrowserGlobal).rootRuntime!.beginSource());
    const revoking = await page.evaluate(() => (globalThis as unknown as BrowserGlobal).rootRuntime!.status()); assert.deepEqual(revoking.authAborted, [true]);
    assert.equal(workers.length, 1); await workers[0]!.retired;
    const held = await page.evaluate(() => (globalThis as unknown as BrowserGlobal).rootRuntime!.status());
    assert.equal(held.sourceReady, false); assert.equal(held.mode, 'source-preparing'); assert.equal(held.authSettled, 0); assert.equal(held.sessionClosed, false); assert.equal(held.coreWritable, true);
    assert.deepEqual(held.authAborted, [true]); assert.equal(workers[0]!.closed, true);
    await page.evaluate(() => (globalThis as unknown as BrowserGlobal).rootRuntime!.releaseWriter());
    await expect.poll(() => page.evaluate(() => (globalThis as unknown as BrowserGlobal).rootRuntime!.status().sourceReady)).toBe(true);
    const ready = await page.evaluate(() => (globalThis as unknown as BrowserGlobal).rootRuntime!.status());
    assert.equal(ready.authSettled, 1); assert.deepEqual(ready.authResults, [{ kind: 'unavailable', reason: 'cancelled' }]); assert.equal(ready.sameSnapshot, true); assert.equal(ready.sessionClosed, false); assert.equal(ready.sourcePhase, 'idle');
    assert.equal(local.frames.filter(frame => JSON.parse(frame)[0] === 'AUTH').length, 0);
    await page.evaluate(() => (globalThis as unknown as BrowserGlobal).rootRuntime!.closeSource());
    const after = await page.evaluate(() => (globalThis as unknown as BrowserGlobal).rootRuntime!.snapshot());
    assert.equal(after.sameCore, true); assert.equal(after.sessionClosed, false); assert.equal(after.eventReceipt, 'pending'); assert.equal(after.counter, initial.counter);
    await recordRuntimeRoot({ mode: 'source-auth-queued', initial, held, ready, after, nativeWorkerClosed: true, workerRequests: local.workerRequests, noCredentialDispatched: true });
  });
});

test('actual Runtime Root unknown media consent holds bytes without starting native Worker', async ({ page }) => {
  await withRuntimeRootProof(page, { mediaOnly: true }, async ({ local, initial, workers }) => {
    await page.evaluate(() => (globalThis as unknown as BrowserGlobal).rootRuntime!.request());
    await expect.poll(() => page.evaluate(() => (globalThis as unknown as BrowserGlobal).rootRuntime!.status().resets)).toBeGreaterThan(0);
    const after = await page.evaluate(() => (globalThis as unknown as BrowserGlobal).rootRuntime!.snapshot());
    assert.equal(after.blobPresent, true); assert.equal(after.eventPresent, true); assert.equal(after.queueRows, 2); assert.equal(after.eventReceipt, 'pending'); assert.equal(after.blobReceipt, null); assert.equal(after.blobQueueReceipt, 'pending');
    assert.equal(after.counter, initial.counter); assert.equal(after.dispatchable, 0); assert(after.policy.some(value => value.key.type === 'blob' && value.blocked === 'consent-unknown')); assert(after.policy.some(value => value.key.type === 'event' && value.blocked === 'media-not-ready')); assert.equal(workers.length, 0); assert.deepEqual(local.workerRequests, { preflight: 0, execution: 0 }); assert.deepEqual(local.frames, []); assert.equal(local.mediaRequests, 0);
    await recordRuntimeRoot({ mode: 'unknown-media', initial, after, workerRequests: local.workerRequests, mediaRequests: local.mediaRequests, workers: workers.length });
  });
});

async function recordRuntimeProduct(report: unknown): Promise<void> {
  const path = process.env.FATHOM_RUNTIME_PRODUCT_EVIDENCE; if (!path) return;
  let reports: unknown[] = [];
  try { reports = JSON.parse(await readFile(path, 'utf8')).reports; } catch { /* first product report */ }
  reports.push(report); await writeFile(path, JSON.stringify({ reports }, null, 2) + '\n');
}
/** The fixture stops automatic publishing at open, as Settings Stop sending does; the panel's Sync now starts it again. */
async function confirmProductSend(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Sync now', exact: true }).click();
}
test('actual Sync panel stays inert while stopped, then Sync now sends exact stored wire and Stop sending stops the native Worker', async ({ page }) => {
  await withRuntimeRootProof(page, {}, async ({ local, initial, workers }) => {
    await page.evaluate(() => (globalThis as unknown as BrowserGlobal).rootRuntime!.showProduct());
    const start = page.getByRole('button', { name: 'Sync now', exact: true }); await expect(start).toBeEnabled();
    const reviewing = await page.evaluate(() => (globalThis as unknown as BrowserGlobal).rootRuntime!.status());
    assert.equal(reviewing.outboxStatus.kind === 'ready' ? reviewing.outboxStatus.transport.network : reviewing.outboxStatus.kind, 'off');
    const cancelled = await page.evaluate(() => (globalThis as unknown as BrowserGlobal).rootRuntime!.snapshot());
    assert.equal(cancelled.eventReceipt, null); assert.equal(cancelled.counter, initial.counter); assert.equal(workers.length, 0); assert.deepEqual(local.frames, []); assert.deepEqual(local.workerRequests, { preflight: 0, execution: 0 });
    await confirmProductSend(page); await expect.poll(() => local.frames.some(frame => JSON.parse(frame)[0] === 'AUTH')).toBe(true);
    await expect.poll(() => local.frames.some(frame => JSON.parse(frame)[0] === 'EVENT')).toBe(true); local.accept();
    await expect.poll(() => page.evaluate(() => (globalThis as unknown as BrowserGlobal).rootRuntime!.status().completions.includes('applied'))).toBe(true);
    const accepted = await page.evaluate(() => (globalThis as unknown as BrowserGlobal).rootRuntime!.snapshot());
    assert.equal(accepted.eventReceipt, 'ok'); assert.equal(accepted.counter, initial.counter); assert.equal(accepted.sameCore, true); assert.equal(accepted.sessionClosed, false);
    const auth = JSON.parse(local.frames.find(frame => JSON.parse(frame)[0] === 'AUTH')!)[1]; assert(verifyEvent({ ...auth })); assert.equal(auth.kind, 22242); assert.equal(auth.pubkey, initial.devicePubkey);
    assert(local.frames.filter(frame => JSON.parse(frame)[0] === 'EVENT').every(frame => frame === '["EVENT",' + initial.wire + ']'));
    await page.getByRole('button', { name: 'Stop sending', exact: true }).click(); await workers[0]!.retired;
    await expect(start).toBeEnabled(); const after = await page.evaluate(() => (globalThis as unknown as BrowserGlobal).rootRuntime!.snapshot());
    assert.equal(after.sameCore, true); assert.equal(after.sessionClosed, false); assert.equal(after.eventReceipt, 'ok'); assert.equal(workers[0]!.closed, true); assert.equal(local.mediaRequests, 0);
    assert.deepEqual(after.outboxStatus.kind === 'ready' ? after.outboxStatus.transport.network : after.outboxStatus.kind, 'off');
    await recordRuntimeProduct({ mode: 'complete', initial, reviewing, cancelled, accepted, after, nativeWorkerClosed: true, auth: { kind: auth.kind, device: auth.pubkey, tags: auth.tags }, storedWireExact: true, workerRequests: local.workerRequests, mediaRequests: local.mediaRequests });
  });
});
test('actual Sync panel stop waits queued Core AUTH after native Worker termination', async ({ page }) => {
  await withRuntimeRootProof(page, { deferredAuth: true }, async ({ local, initial, workers }) => {
    await page.evaluate(() => (globalThis as unknown as BrowserGlobal).rootRuntime!.showProduct()); await confirmProductSend(page);
    await expect.poll(() => local.frames.some(frame => JSON.parse(frame)[0] === 'EVENT')).toBe(true);
    await page.evaluate(() => (globalThis as unknown as BrowserGlobal).rootRuntime!.holdWriter()); local.challenge();
    await expect.poll(() => page.evaluate(() => (globalThis as unknown as BrowserGlobal).rootRuntime!.status().authEntries)).toBe(1);
    await expect.poll(() => page.evaluate(() => (globalThis as unknown as BrowserGlobal).rootRuntime!.pendingWriter())).toBe(true);
    const stop = page.getByRole('button', { name: 'Stop sending', exact: true }); await stop.click(); await workers[0]!.retired;
    await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => done())));
    const held = await page.evaluate(() => (globalThis as unknown as BrowserGlobal).rootRuntime!.status());
    assert.equal(held.outboxStatus.kind === 'ready' ? held.outboxStatus.transport.network : held.outboxStatus.kind, 'stopping');
    assert.equal(await stop.isDisabled(), true); assert.equal(held.authSettled, 0); assert.deepEqual(held.authAborted, [true]); assert.equal(held.sessionClosed, false); assert.equal(held.coreWritable, true); assert.equal(workers[0]!.closed, true);
    await page.evaluate(() => (globalThis as unknown as BrowserGlobal).rootRuntime!.releaseWriter());
    await expect(page.getByRole('button', { name: 'Sync now', exact: true })).toBeEnabled();
    const after = await page.evaluate(() => (globalThis as unknown as BrowserGlobal).rootRuntime!.snapshot());
    assert.equal(after.authSettled, 1); assert.deepEqual(after.authResults, [{ kind: 'unavailable', reason: 'cancelled' }]); assert.equal(after.sameCore, true); assert.equal(after.sessionClosed, false); assert.equal(after.eventReceipt, 'pending'); assert.equal(after.counter, initial.counter);
    assert.equal(local.frames.filter(frame => JSON.parse(frame)[0] === 'AUTH').length, 0); assert.equal(local.mediaRequests, 0);
    await recordRuntimeProduct({ mode: 'stop-auth-queued', initial, held, after, nativeWorkerClosed: true, workerRequests: local.workerRequests, mediaRequests: local.mediaRequests, noCredentialDispatched: true, stopWaitedActualAuth: true });
  });
});
test('actual Sync panel Sync now holds unknown-consent media without starting native Worker', async ({ page }) => {
  await withRuntimeRootProof(page, { mediaOnly: true }, async ({ local, initial, workers }) => {
    await page.evaluate(() => (globalThis as unknown as BrowserGlobal).rootRuntime!.showProduct()); await confirmProductSend(page);
    await expect.poll(() => page.evaluate(() => (globalThis as unknown as BrowserGlobal).rootRuntime!.status().resets)).toBeGreaterThan(0);
    const held = await page.evaluate(() => (globalThis as unknown as BrowserGlobal).rootRuntime!.snapshot());
    assert.equal(held.dispatchable, 0); assert.equal(held.blobPresent, true); assert.equal(held.eventPresent, true); assert.equal(held.queueRows, 2);
    assert.equal(held.eventReceipt, 'pending'); assert.equal(held.blobReceipt, null); assert.equal(held.blobQueueReceipt, 'pending'); assert.equal(held.counter, initial.counter);
    assert(held.policy.some(value => value.key.type === 'blob' && value.blocked === 'consent-unknown'));
    assert(held.policy.some(value => value.key.type === 'event' && value.blocked === 'media-not-ready'));
    assert.equal(workers.length, 0); assert.deepEqual(local.workerRequests, { preflight: 0, execution: 0 }); assert.deepEqual(local.frames, []); assert.equal(local.mediaRequests, 0);
    await page.getByRole('button', { name: 'Stop sending', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Sync now', exact: true })).toBeEnabled();
    const after = await page.evaluate(() => (globalThis as unknown as BrowserGlobal).rootRuntime!.snapshot());
    assert.equal(after.sameCore, true); assert.equal(after.sessionClosed, false); assert.equal(after.blobPresent, true); assert.equal(after.eventPresent, true); assert.equal(after.queueRows, 2); assert.equal(after.counter, initial.counter);
    await recordRuntimeProduct({ mode: 'unknown-media', initial, held, after, workers: workers.length, workerRequests: local.workerRequests, mediaRequests: local.mediaRequests });
  });
});

async function runtimeReceiveRelay() {
  const server = createServer(tls, (_request, response) => response.writeHead(404).end()), sockets = new WebSocketServer({ server });
  const endpoint = `wss://127.0.0.1:${await listen(server)}/bounded-facts`;
  const family = scenario(), source = family.fx.devices.mumPhone.pubkey, receiver = family.fx.devices.dadPhone.pubkey;
  const errors: string[] = [], publications: string[] = [], filters: unknown[] = [];
  const auth = { source: 0, receiver: 0 }; let wire = '', published: ReturnType<typeof finalizeEvent> | null = null;
  const held: { socket: WebSocket; id: string }[] = [];
  sockets.on('connection', socket => {
    const challenge = 'native-runtime-receive-' + (auth.source + auth.receiver + 1); let authenticated = '';
    socket.send(JSON.stringify(['AUTH', challenge]));
    socket.on('message', data => {
      try {
        const raw = data.toString(), frame = JSON.parse(raw) as unknown[];
        if (frame[0] === 'AUTH') {
          const event = frame[1] as ReturnType<typeof finalizeEvent>;
          assert(verifyEvent({ ...event })); assert.equal(event.kind, 22242); assert.equal(event.content, ''); assert([source, receiver].includes(event.pubkey));
          assert.deepEqual(event.tags, [['relay', endpoint], ['challenge', challenge]]); authenticated = event.pubkey;
          if (authenticated === source) auth.source++; else auth.receiver++; socket.send(JSON.stringify(['OK', event.id, true, '']));
        } else if (frame[0] === 'EVENT' && (frame[1] as { kind?: unknown }).kind === 1059) {
          // The source Runtime's publish lane also sends the family record's staged gift wraps (M4 task 5): accepted apart from the fact under test.
          socket.send(JSON.stringify(['OK', (frame[1] as { id?: unknown }).id, true, '']));
        } else if (frame[0] === 'EVENT') {
          const event = frame[1] as ReturnType<typeof finalizeEvent>; assert(verifyEvent({ ...event })); assert.equal(event.pubkey, source); assert.equal(event.kind, 4460);
          assert.equal(raw, '["EVENT",' + wire + ']'); publications.push(raw);
          if (authenticated !== source) socket.send(JSON.stringify(['OK', event.id, false, 'auth-required: device authentication']));
          else { published = event; socket.send(JSON.stringify(['OK', event.id, true, ''])); }
        } else if (frame[0] === 'REQ') {
          assert.equal(frame.length, 3); assert.equal(typeof frame[1], 'string');
          if (authenticated !== receiver) { socket.send(JSON.stringify(['CLOSED', frame[1], 'auth-required: device authentication'])); return; }
          assert(published); filters.push(frame[2]); held.push({ socket, id: frame[1] as string });
        } else assert.equal(frame[0], 'CLOSE');
      } catch (error) { errors.push(error instanceof Error ? error.message : String(error)); socket.close(); }
    });
  });
  return { endpoint, auth, errors, publications, filters, get held() { return held.length; },
    expectWire(value: string) { wire = value; },
    deliver(query: FiniteFactQuery) {
      assert.equal(query.endpoint, endpoint); assert.deepEqual(filters.at(-1), query.filter);
      assert.deepEqual(query.filter.kinds, [4460]); assert.equal(query.filter.limit, 128); assert(query.filter.authors.includes(source));
      assert(published); for (const { socket, id } of held.splice(0)) if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify(['EVENT', id, published])); socket.send(JSON.stringify(['EOSE', id, ['finish', 'future-hint']]));
      }
    },
    async close() { for (const socket of sockets.clients) socket.terminate(); await new Promise<void>(done => sockets.close(() => done())); server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); },
  };
}
type NativeReceiveGlobal = { nativeReceive: import('./fixtures/runtime-root-receive').RuntimeRootReceiveFixture };
async function withRuntimeReceiveProof(page: Page, run: (proof: {
  source: Page; receiver: Page; relay: Awaited<ReturnType<typeof runtimeReceiveRelay>>; local: LocalFixture;
  sourceInitial: Awaited<ReturnType<NativeReceiveGlobal['nativeReceive']['snapshot']>>;
  receiverInitial: Awaited<ReturnType<NativeReceiveGlobal['nativeReceive']['snapshot']>>;
  sourceWorkers: OwnerWorkerObservation[]; receiverWorkers: OwnerWorkerObservation[];
}) => Promise<void>, sameOrigin = false) {
  const local = await localFixture(), relay = await runtimeReceiveRelay();
  const context = sameOrigin ? page.context() : await page.context().browser()!.newContext({ ignoreHTTPSErrors: true });
  let receiver: Page;
  if (sameOrigin) {
    const popup = page.waitForEvent('popup');
    await page.evaluate(() => { window.open('about:blank', 'native-origin-peer', 'popup,width=1000,height=800'); });
    receiver = await popup;
  } else receiver = await context.newPage();
  const sourceWorkers: OwnerWorkerObservation[] = [], receiverWorkers: OwnerWorkerObservation[] = [], errors: string[] = [];
  function observe(workers: OwnerWorkerObservation[]) { return (worker: Worker) => { let closed = false; const retired = new Promise<void>(done => worker.once('close', () => { closed = true; done(); })); workers.push({ worker, retired, get closed() { return closed; } }); }; }
  const sourceObserve = observe(sourceWorkers), receiverObserve = observe(receiverWorkers), error = (value: Error) => { errors.push(value.message); };
  page.on('worker', sourceObserve); receiver.on('worker', receiverObserve); page.on('pageerror', error); receiver.on('pageerror', error);
  const recordTime = Math.floor(Date.now() / 1000);
  try {
    for (const [target, role] of [[page, 'mum'], [receiver, 'dad']] as const) {
      await target.goto(local.origin); await target.bringToFront();
      await target.evaluate(async ({ endpoint, role, recordTime }) => { const moduleUrl = '/runtime-root-receive.js'; const module = await import(moduleUrl) as typeof import('./fixtures/runtime-root-receive');
        (globalThis as unknown as NativeReceiveGlobal).nativeReceive = await module.createRuntimeRootReceiveFixture(endpoint, role, recordTime);
      }, { endpoint: relay.endpoint, role, recordTime });
    }
    const sourceInitial = await page.evaluate(() => (globalThis as unknown as NativeReceiveGlobal).nativeReceive.snapshot());
    const receiverInitial = await receiver.evaluate(() => (globalThis as unknown as NativeReceiveGlobal).nativeReceive.snapshot());
    assert.equal(sourceInitial.recordId, receiverInitial.recordId); assert.equal(receiverInitial.hasSourcePrivateKey, false);
    assert.equal(sourceInitial.storage, 'native IndexedDB'); assert.equal(receiverInitial.storage, 'native IndexedDB');
    assert.equal(sourceWorkers.length + receiverWorkers.length, 0); assert.deepEqual(local.workerRequests, { preflight: 0, execution: 0 });
    assert(sourceInitial.eventWire); assert(sourceInitial.eventId); relay.expectWire(sourceInitial.eventWire);
    await page.bringToFront(); await page.evaluate(() => (globalThis as unknown as NativeReceiveGlobal).nativeReceive.send());
    await expect.poll(() => page.evaluate(() => (globalThis as unknown as NativeReceiveGlobal).nativeReceive.snapshot().then(value => value.receipt))).toBe('ok');
    await page.evaluate(() => (globalThis as unknown as NativeReceiveGlobal).nativeReceive.stopSending()); await Promise.all(sourceWorkers.map(value => value.retired));
    assert.equal(sourceWorkers.length, 1); assert(relay.auth.source > 0); assert(relay.publications.every(value => value === '["EVENT",' + sourceInitial.eventWire + ']'));
    await receiver.bringToFront();
    await run({ source: page, receiver, relay, local, sourceInitial, receiverInitial, sourceWorkers, receiverWorkers });
    assert.deepEqual(relay.errors, []); assert.deepEqual(errors, []); assert.equal(local.mediaRequests, 0);
  } finally {
    try { for (const target of [receiver, page]) if (!target.isClosed()) await target.evaluate(() => (globalThis as unknown as NativeReceiveGlobal).nativeReceive?.close());
      await Promise.all([...sourceWorkers, ...receiverWorkers].map(value => value.retired)); }
    finally { page.removeListener('worker', sourceObserve); receiver.removeListener('worker', receiverObserve); page.removeListener('pageerror', error); receiver.removeListener('pageerror', error); if (sameOrigin) await receiver.close(); else await context.close(); await relay.close(); await local.close(); }
  }
}
async function recordRuntimeReceive(report: unknown) {
  const path = process.env.FATHOM_RUNTIME_RECEIVE_EVIDENCE; if (!path) return; let reports: unknown[] = [];
  try { reports = JSON.parse(await readFile(path, 'utf8')).reports; } catch { /* First receive witness. */ }
  reports.push(report); await writeFile(path, JSON.stringify({ reports }, null, 2) + '\n');
}
test('actual Runtime bounded receive stores and folds original wire between two native Roots idempotently', async ({ page }) => {
  await withRuntimeReceiveProof(page, async ({ source, receiver, relay, local, sourceInitial, receiverInitial, sourceWorkers, receiverWorkers }) => {
    for (let index = 0; index < 2; index++) {
      await receiver.evaluate(() => (globalThis as unknown as NativeReceiveGlobal).nativeReceive.receive());
      await expect.poll(() => relay.held).toBe(1);
      const query = await receiver.evaluate(() => (globalThis as unknown as NativeReceiveGlobal).nativeReceive.status().query); assert(query); relay.deliver(query);
      await expect.poll(() => receiver.evaluate(() => (globalThis as unknown as NativeReceiveGlobal).nativeReceive.status().receiveSettled)).toBe(true);
      const result = await receiver.evaluate(() => (globalThis as unknown as NativeReceiveGlobal).nativeReceive.status().receiveResult);
      assert.equal(result?.kind, 'finished'); if (result?.kind === 'finished') { assert.equal(result.summary.relayComplete, 'unverified'); assert.equal(result.progress.attempted, 1); }
    }
    const after = await receiver.evaluate(id => (globalThis as unknown as NativeReceiveGlobal).nativeReceive.snapshot(id), sourceInitial.eventId);
    const sender = await source.evaluate(() => (globalThis as unknown as NativeReceiveGlobal).nativeReceive.snapshot());
    assert.equal(after.storedWire, sourceInitial.eventWire); assert.equal(after.occurrences, 1); assert.equal(after.authored, false); assert.equal(after.text, sourceInitial.expectedText);
    assert.equal(after.counter, receiverInitial.counter); assert.deepEqual(after.queues, receiverInitial.queues); assert.equal(after.hasSourcePrivateKey, false);
    assert.equal(after.sameCore, true); assert.equal(after.sessionClosed, false); assert.equal(sender.counter, sourceInitial.counter); assert.equal(sender.receipt, 'ok');
    await Promise.all(receiverWorkers.map(value => value.retired)); assert.equal(receiverWorkers.length, 2); assert(receiverWorkers.every(value => value.closed)); assert(relay.auth.receiver >= 2);
    await recordRuntimeReceive({ mode: 'two-native-roots-idempotent', sourceInitial, receiverInitial, after, sender, sourceWorkers: sourceWorkers.length, receiverWorkers: receiverWorkers.length,
      nativeWorkersClosed: true, auth: relay.auth, workerRequests: local.workerRequests, mediaRequests: local.mediaRequests, nodeAuthBridge: false });
  });
});
test('actual Runtime bounded receive Source waits native writer-queued ingress after Worker termination', async ({ page }) => {
  await withRuntimeReceiveProof(page, async ({ receiver, relay, local, sourceInitial, receiverInitial, receiverWorkers }) => {
    await receiver.evaluate(() => (globalThis as unknown as NativeReceiveGlobal).nativeReceive.receive()); await expect.poll(() => relay.held).toBe(1);
    const query = await receiver.evaluate(() => (globalThis as unknown as NativeReceiveGlobal).nativeReceive.status().query); assert(query);
    await receiver.evaluate(() => (globalThis as unknown as NativeReceiveGlobal).nativeReceive.holdWriter()); relay.deliver(query);
    await expect.poll(() => receiver.evaluate(() => (globalThis as unknown as NativeReceiveGlobal).nativeReceive.pendingWriter())).toBe(true);
    await receiver.evaluate(() => { const actual = (globalThis as unknown as NativeReceiveGlobal).nativeReceive; actual.cancel(); actual.beginSource(); });
    assert.equal(receiverWorkers.length, 1); await receiverWorkers[0]!.retired;
    const held = await receiver.evaluate(() => (globalThis as unknown as NativeReceiveGlobal).nativeReceive.status());
    assert.equal(held.scopeAborted, true); assert.equal(held.receiveSettled, false); assert.equal(held.sourceReady, false); assert.equal(held.mode, 'source-preparing'); assert.equal(held.sessionClosed, false);
    assert.equal(held.receiveResult?.kind, 'refused'); assert.equal(held.coreWritable, true);
    await receiver.evaluate(() => (globalThis as unknown as NativeReceiveGlobal).nativeReceive.releaseWriter());
    await expect.poll(() => receiver.evaluate(() => (globalThis as unknown as NativeReceiveGlobal).nativeReceive.status().sourceReady)).toBe(true);
    const drained = await receiver.evaluate(() => (globalThis as unknown as NativeReceiveGlobal).nativeReceive.status()); assert.equal(drained.receiveSettled, true);
    await receiver.evaluate(() => (globalThis as unknown as NativeReceiveGlobal).nativeReceive.closeSource());
    const after = await receiver.evaluate(id => (globalThis as unknown as NativeReceiveGlobal).nativeReceive.snapshot(id), sourceInitial.eventId);
    assert.equal(after.storedWire, null); assert.equal(after.text, null); assert.equal(after.sameCore, true); assert.equal(after.counter, receiverInitial.counter); assert.deepEqual(after.queues, receiverInitial.queues);
    await recordRuntimeReceive({ mode: 'native-writer-queued-ingress', sourceInitial, receiverInitial, held, drained, after, nativeWorkerClosed: receiverWorkers[0]!.closed,
      workerRequests: local.workerRequests, mediaRequests: local.mediaRequests, nodeAuthBridge: false });
  });
});
test('actual same-origin Runtime roots retain the native sync lease through queued AUTH after Worker termination', async ({ page }) => {
  await withRuntimeReceiveProof(page, async ({ source, receiver, relay, sourceInitial, receiverInitial, sourceWorkers, receiverWorkers, local }) => {
    assert.equal(source.context(), receiver.context());
    assert.equal(await source.evaluate(() => document.visibilityState), 'visible');
    assert.equal(await receiver.evaluate(() => document.visibilityState), 'visible');
    const before = await source.evaluate(() => (globalThis as unknown as NativeReceiveGlobal).nativeReceive.status());
    const pending = await source.evaluate(() => (globalThis as unknown as NativeReceiveGlobal).nativeReceive.savePendingFact()); relay.expectWire(pending.wire);
    await source.evaluate(() => { const actual = (globalThis as unknown as NativeReceiveGlobal).nativeReceive; actual.holdNextAuthentication(); actual.send(); });
    await expect.poll(() => source.evaluate(() => (globalThis as unknown as NativeReceiveGlobal).nativeReceive.status().authEntered)).toBe(before.authEntered + 1);
    await expect.poll(() => source.evaluate(() => (globalThis as unknown as NativeReceiveGlobal).nativeReceive.pendingWriter())).toBe(true);
    const heldCount = () => receiver.evaluate(async () => ((await navigator.locks.query()).held ?? []).filter(lock => lock.name === 'fathom-sync-network').length);
    assert.equal(await heldCount(), 1);
    // Spec 05 §6: while another same-origin root holds the lease, a receive waits for it (status busy) instead of being refused.
    async function waiting() {
      await expect.poll(async () => { const status = await receiver.evaluate(() => (globalThis as unknown as NativeReceiveGlobal).nativeReceive.status()); return status.outboxStatus.kind === 'ready' ? status.outboxStatus.transport.network : null; }).toBe('busy');
      const status = await receiver.evaluate(() => (globalThis as unknown as NativeReceiveGlobal).nativeReceive.status());
      assert.equal(receiverWorkers.length, 0); assert.equal(relay.held, 0); return status;
    }
    await receiver.evaluate(() => (globalThis as unknown as NativeReceiveGlobal).nativeReceive.receive());
    const busy = await waiting();
    await source.evaluate(() => (globalThis as unknown as NativeReceiveGlobal).nativeReceive.beginStopSending());
    assert.equal(sourceWorkers.length, 2); await sourceWorkers[1]!.retired;
    const afterWorker = await source.evaluate(() => (globalThis as unknown as NativeReceiveGlobal).nativeReceive.status());
    assert.equal(afterWorker.authSettled, before.authSettled); assert.equal(afterWorker.authAborted.at(-1), true); assert.equal(afterWorker.stopSettled, false); assert.equal(afterWorker.coreWritable, true);
    assert.equal(await heldCount(), 1); const stillBusy = await waiting();
    await source.evaluate(() => (globalThis as unknown as NativeReceiveGlobal).nativeReceive.releaseWriter());
    await expect.poll(() => source.evaluate(() => (globalThis as unknown as NativeReceiveGlobal).nativeReceive.status().stopSettled)).toBe(true);
    const retired = await source.evaluate(() => (globalThis as unknown as NativeReceiveGlobal).nativeReceive.status());
    assert.equal(retired.authSettled, before.authSettled + 1);
    // The source released the lease; the waiting receive takes it and runs.
    await expect.poll(() => relay.held).toBe(1); assert.equal(await heldCount(), 1);
    const query = await receiver.evaluate(() => (globalThis as unknown as NativeReceiveGlobal).nativeReceive.status().query); assert(query); relay.deliver(query);
    await expect.poll(() => receiver.evaluate(() => (globalThis as unknown as NativeReceiveGlobal).nativeReceive.status().receiveSettled)).toBe(true);
    assert.equal((await receiver.evaluate(() => (globalThis as unknown as NativeReceiveGlobal).nativeReceive.status())).receiveResult?.kind, 'finished');
    const after = await receiver.evaluate(id => (globalThis as unknown as NativeReceiveGlobal).nativeReceive.snapshot(id), sourceInitial.eventId);
    assert.equal(after.storedWire, sourceInitial.eventWire); assert.equal(after.occurrences, 1); assert.equal(after.hasSourcePrivateKey, false); assert.equal(after.sameCore, true);
    assert.equal(after.counter, receiverInitial.counter); assert.deepEqual(after.queues, receiverInitial.queues); await Promise.all(receiverWorkers.map(value => value.retired));
    const path = process.env.FATHOM_RUNTIME_ORIGIN_EVIDENCE;
    if (path) await writeFile(path, JSON.stringify({ mode: 'same-origin-auth-queued', sameBrowserContext: true, actualNativeLocks: true, before, busy, afterWorker, stillBusy, retired, after,
      sourceWorkers: sourceWorkers.length, receiverWorkers: receiverWorkers.length, sourceNativeWorkersClosed: sourceWorkers.every(value => value.closed), receiverNativeWorkersClosed: receiverWorkers.every(value => value.closed),
      auth: relay.auth, mediaRequests: local.mediaRequests, nodeAuthBridge: false }, null, 2) + '\n');
  }, true);
});
