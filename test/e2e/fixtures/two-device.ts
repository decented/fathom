import { readFileSync } from 'node:fs';
import { type Browser, type BrowserContext, expect, type Page, type TestInfo } from '@playwright/test';
import { decrypt, encrypt, getConversationKey } from 'nostr-tools/nip44';
import { finalizeEvent, getPublicKey, verifyEvent } from 'nostr-tools/pure';
import { WebSocket } from 'ws';
import { type AppOriginFixture, createAppOrigin } from './app-origin';
import type { RecordedFrame, RelayFixture, RelayOptions } from './relay';
import { PERSON } from './sync-family';
import { pairingUriFromQr } from './pairing-uri';
import { selfSignedTls } from './tls';
import { installJoinTraceCollector } from './join-stage';

// Shared steps for the specs that put two browsers on one family through the fixture relays (device-add.spec.ts, two-device.spec.ts): the harness (one app origin, the
// browser contexts and fixture relays of a run, page problems), the person's My Signet answered in Node, B's fake camera, and the add-a-device ceremony itself.

/** The relays the app pairs a signer on (the person's My Signet answers there). */
const signerRelays = JSON.parse(readFileSync('src/lib/app/signer-relays.json', 'utf8')) as string[];

/** The person's My Signet on the signer relays: real NIP-46 crypto, answered here (approval of the nostrconnect URI, then each request). */
export interface EmulatedSigner {
  /** Approves a nostrconnect URI. An adult is answered from the identity itself, as My Signet's primary route does (persona-bunker-routes): `as` is the other route, a child persona's session, answered from a per-dependant transport key that is not the persona. */
  authorize(uri: string, as?: { transport: Uint8Array; persona: Uint8Array }): void;
  /** Signet is asleep: requests wait, unanswered, until it is awake again. */
  sleep(): void;
  wake(): void;
  /** Every frame on the signer relays, both directions, oldest first (signer-wire.ts reads them). */
  readonly frames: RecordedFrame[];
  /** The client key each authorized URI named, oldest first. */
  readonly clients: string[];
  /** Each NIP-46 request answered: the method, with the kind for `sign_event`. */
  readonly methods: string[];
  /** How many signer sockets the page has ever opened. */
  opened(): number;
}
export async function emulateSigner(context: BrowserContext, problems: string[], notes: string[] = [], identity: Uint8Array = PERSON.secretKey): Promise<EmulatedSigner> {
  // An adult's My Signet answers from the identity (persona-bunker-routes.ts, nip46-server.ts), so the relay reads identity-to-client from tags. A random key here would hide that link.
  const transports = new Map<string, { remote: Uint8Array; identity: Uint8Array }>([[getPublicKey(identity), { remote: identity, identity }]]);
  const approvals: { client: string; secret: string; remote: Uint8Array }[] = [];
  let asleep = false, openedSockets = 0;
  const waitingRequests: (() => void)[] = [];
  const responses: ReturnType<typeof finalizeEvent>[] = [];
  const frames: RecordedFrame[] = [], clients: string[] = [], methods: string[] = [];
  const sockets: { send(frame: unknown[]): void; subs: Map<string, { '#p'?: string[]; kinds?: number[] }> }[] = [];
  const approve = (socket: typeof sockets[number]): void => {
    for (const approval of approvals) for (const [id, filter] of socket.subs) {
      if (!filter['#p']?.includes(approval.client) || !filter.kinds?.includes(24133)) continue;
      socket.send(['EVENT', id, finalizeEvent({ kind: 24133, created_at: Math.floor(Date.now() / 1000), tags: [['p', approval.client]],
        content: encrypt(JSON.stringify({ id: 'device-add-approval', result: approval.secret }), getConversationKey(approval.remote, approval.client)) }, approval.remote)]);
    }
  };
  const pattern = new RegExp('^(' + signerRelays.map((url) => url.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')).join('|') + ')/?$');
  await context.routeWebSocket(pattern, (ws) => {
    const connection = ++openedSockets;
    // A send on a socket the page has closed throws; one stale socket must never stop a response reaching the live ones (the page reconnects its signer sockets at will).
    const socket = { send: (frame: unknown[]) => { try { ws.send(JSON.stringify(frame)); frames.push({ connection, direction: 'out', frame }); } catch { /* closed */ } }, subs: new Map<string, { '#p'?: string[]; kinds?: number[] }>() };
    sockets.push(socket);
    ws.onClose(() => { const at = sockets.indexOf(socket); if (at >= 0) sockets.splice(at, 1); });
    // A challenge on connect, as a real relay may send, so that "no AUTH on a signer relay" is a result rather than a silence. Once the route's handler has returned: the socket is open from then.
    setTimeout(() => socket.send(['AUTH', `signer-relay-${connection}`]), 0);
    ws.onMessage((message) => {
      const frame = JSON.parse(String(message)) as unknown[];
      frames.push({ connection, direction: 'in', frame });
      if (frame[0] === 'REQ') {
        const filter = frame[2] as { '#p'?: string[]; kinds?: number[] };
        socket.subs.set(frame[1] as string, filter);
        // Like a relay, hold the responses and replay them to a subscription that opens after they were sent.
        for (const held of responses) if (filter['#p']?.includes(held.tags[0]![1]!)) socket.send(['EVENT', frame[1], held]);
        socket.send(['EOSE', frame[1]]); approve(socket); return;
      }
      if (frame[0] === 'CLOSE') { socket.subs.delete(frame[1] as string); return; }
      if (frame[0] !== 'EVENT') return;
      const event = frame[1] as Parameters<typeof verifyEvent>[0];
      socket.send(['OK', event.id, verifyEvent(event), '']);
      if (asleep) waitingRequests.push(() => answer(event)); else answer(event);
    });
    const answer = (event: Parameters<typeof verifyEvent>[0]): void => {
      const route = transports.get(event.tags.find((tag) => tag[0] === 'p')?.[1] ?? '');
      if (!route) { problems.push('signer: a request to no key this signer answers from'); return; }
      const conversation = getConversationKey(route.remote, event.pubkey);
      const request = JSON.parse(decrypt(event.content, conversation)) as { id: string; method: string; params: string[] };
      const result = nip46Result(request, route.identity);
      if (result === null) { problems.push('signer: unexpected method ' + request.method); return; }
      methods.push(request.method === 'sign_event' ? `sign_event:${(JSON.parse(request.params[0]!) as { kind: number }).kind}` : request.method);
      const response = finalizeEvent({ kind: 24133, created_at: Math.floor(Date.now() / 1000), tags: [['p', event.pubkey]],
        content: encrypt(JSON.stringify({ id: request.id, result }), conversation) }, route.remote);
      responses.push(response);
      let delivered = 0;
      for (const each of sockets) for (const [id, filter] of each.subs) if (filter['#p']?.includes(event.pubkey)) { each.send(['EVENT', id, response]); delivered++; }
      if (process.env['TWO_DEVICE_LOG']) notes.push(`signer ${request.method} answered on ${delivered} of ${sockets.length} sockets`);
    };
  });
  return {
    frames, clients, methods,
    opened: () => openedSockets,
    sleep() { asleep = true; },
    wake() { asleep = false; for (const request of waitingRequests.splice(0)) request(); },
    authorize(uri: string, as?: { transport: Uint8Array; persona: Uint8Array }) {
      const { client, secret } = parseNostrConnect(uri);
      const remote = as?.transport ?? identity;
      if (as) transports.set(getPublicKey(as.transport), { remote: as.transport, identity: as.persona });
      clients.push(client); approvals.push({ client, secret, remote });
      for (const socket of sockets) approve(socket);
    },
  };
}

const parseNostrConnect = (uri: string): { client: string; secret: string } => {
  const parsed = new URL(uri), secret = parsed.searchParams.get('secret');
  if (parsed.protocol !== 'nostrconnect:' || !secret) throw new Error('not a nostrconnect URI: ' + uri);
  return { client: parsed.hostname || parsed.pathname.replace(/^\/+/, ''), secret };
};
/** One NIP-46 answer (real NIP-44 and signatures), as `identity`; null for a method this stand-in does not know. */
function nip46Result(request: { method: string; params: string[] }, identity: Uint8Array): string | null {
  switch (request.method) {
    case 'connect': return 'ack';
    case 'get_public_key': return getPublicKey(identity);
    case 'switch_relays': return 'null';
    case 'ping': return 'pong';
    case 'logout': return 'ack';
    case 'nip44_encrypt': return encrypt(request.params[1]!, getConversationKey(identity, request.params[0]!));
    case 'nip44_decrypt': return decrypt(request.params[1]!, getConversationKey(identity, request.params[0]!));
    case 'sign_event': return JSON.stringify(finalizeEvent(JSON.parse(request.params[0]!), identity));
    default: return null;
  }
}

/** The person's My Signet answering NIP-46 on a fixture relay made with `recordFrames`: approval of the nostrconnect URI, then each request. Answers from the identity, as `emulateSigner` does. The Android trial reaches it by pointing the page's signer sockets at the relay; a laptop browser by `routeSignerRelaysTo`. */
/** `methods` is every request it answered, in order, as `emulateSigner` keeps them: `sign_event:<kind>` for a signature, else the method's name. */
export function relaySigner(relay: RelayFixture, problems: string[], identity: Uint8Array = PERSON.secretKey): { authorize(uri: string): Promise<string>; stop(): void; readonly methods: string[] } {
  const person = getPublicKey(identity);
  const methods: string[] = [];
  let seen = 0;
  const timer = setInterval(() => {
    for (; seen < relay.received.length; seen++) {
      let frame: unknown[];
      try { frame = JSON.parse(relay.received[seen]!) as unknown[]; } catch { continue; }
      if (frame[0] !== 'EVENT') continue;
      const event = frame[1] as { kind: number; pubkey: string; content: string; tags: string[][] };
      if (event.kind !== 24133 || !event.tags.some((tag) => tag[0] === 'p' && tag[1] === person)) continue;
      const conversation = getConversationKey(identity, event.pubkey);
      const request = JSON.parse(decrypt(event.content, conversation)) as { id: string; method: string; params: string[] };
      const result = nip46Result(request, identity);
      if (result === null) { problems.push('signer: unexpected method ' + request.method); continue; }
      methods.push(request.method === 'sign_event' ? `sign_event:${(JSON.parse(request.params[0]!) as { kind: number }).kind}` : request.method);
      relay.inject(finalizeEvent({ kind: 24133, created_at: Math.floor(Date.now() / 1000), tags: [['p', event.pubkey]],
        content: encrypt(JSON.stringify({ id: request.id, result }), conversation) }, identity) as never);
    }
  }, 100);
  return {
    async authorize(uri: string) {
      const { client, secret } = parseNostrConnect(uri);
      // The approval is ephemeral: it reaches the page only once the page reads replies to its key.
      await expect.poll(() => relay.connections.some((c) => c.open && c.reads.some((read) => read.filters.some((f) => f['#p']?.includes(client)))), { timeout: 60_000 }).toBe(true);
      relay.inject(finalizeEvent({ kind: 24133, created_at: Math.floor(Date.now() / 1000), tags: [['p', client]],
        content: encrypt(JSON.stringify({ id: 'device-setup-approval', result: secret }), getConversationKey(identity, client)) }, identity) as never);
      return client;
    },
    stop() { clearInterval(timer); },
    methods,
  };
}

/** Carries the page's signer sockets to a fixture relay on sockets of their own, so one relay can be on both lists (a signer relay and a family relay at one address). No traffic leaves the machine. */
export async function routeSignerRelaysTo(context: BrowserContext, relay: RelayFixture): Promise<void> {
  const pattern = new RegExp('^(' + signerRelays.map((url) => url.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')).join('|') + ')/?$');
  await context.routeWebSocket(pattern, (ws) => {
    const upstream = new WebSocket(relay.endpoint, { rejectUnauthorized: false });
    const waiting: string[] = [];
    upstream.on('error', () => {});
    upstream.on('open', () => { for (const text of waiting.splice(0)) upstream.send(text); });
    upstream.on('message', (data) => { try { ws.send(String(data)); } catch { /* closed */ } });
    upstream.on('close', () => { void ws.close().catch(() => {}); });
    ws.onMessage((message) => { if (upstream.readyState === WebSocket.OPEN) upstream.send(String(message)); else waiting.push(String(message)); });
    ws.onClose(() => upstream.close());
  });
}

/** B's camera: a canvas stream showing A's rendered setup code (decoded from the PNG bytes with createImageBitmap: no URL for the page's policy to block). */
export async function cameraShowing(context: BrowserContext, png: Buffer): Promise<void> {
  await context.addInitScript((encoded: string) => {
    const bytes = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { configurable: true, value: async () => {
      const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      const canvas = document.createElement('canvas'); canvas.width = image.width * 2; canvas.height = image.height * 2;
      const drawing = canvas.getContext('2d')!;
      drawing.imageSmoothingEnabled = false; drawing.fillStyle = 'white'; drawing.fillRect(0, 0, canvas.width, canvas.height);
      drawing.drawImage(image, 0, 0, canvas.width, canvas.height);
      const stream = canvas.captureStream(30);
      // A canvas stream only produces frames when it is drawn on.
      setInterval(() => { drawing.fillStyle = 'white'; drawing.fillRect(0, 0, 1, 1); }, 50);
      return stream;
    } });
  }, png.toString('base64'));
}

export async function deviceKeys(page: Page): Promise<string[]> {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((done, fail) => { const request = indexedDB.open('fathom-device'); request.onsuccess = () => done(request.result); request.onerror = () => fail(request.error); });
    try {
      return await new Promise<string[]>((done, fail) => {
        const request = db.transaction('profiles').objectStore('profiles').getAll();
        request.onsuccess = () => done((request.result as { device: string }[]).map((row) => row.device)); request.onerror = () => fail(request.error);
      });
    } finally { db.close(); }
  });
}

/** Relays that demand AUTH for facts and gift wraps, and serve a gift wrap only to the key it is addressed to (common NIP-42 relay behaviour). */
export const authRelay: Partial<RelayOptions> = { auth: { kinds: [4460, 1059] } };

/** Page console lines a harness keeps, and how many of the last it prints when a test fails (the whole of them is attached to the result). */
const CONSOLE_KEPT = 20_000, CONSOLE_PRINTED = 200;

/** The app origin, the browser contexts and fixture relays of the running test, and the page problems seen. Call `start` in beforeAll, `finish` in afterEach (or `report` when the tests share their browsers) and `stop` in afterAll. */
export function createHarness() {
  const tls = selfSignedTls();
  let origin: AppOriginFixture;
  const relaySets: RelayFixture[][] = [];
  const contexts: BrowserContext[] = [];
  const problems: string[] = [];
  const notes: string[] = [];
  /** Every page's console messages and uncaught errors, with the time and the device's name, kept for a failed test only (bounded: the oldest go first). */
  const consoleLines: string[] = [];
  const logLine = (line: string): void => { consoleLines.push(`${new Date().toISOString().slice(11, 23)} ${line}`); if (consoleLines.length > CONSOLE_KEPT) consoleLines.splice(0, consoleLines.length - CONSOLE_KEPT); };
  let onMachine = false;
  const closeRun = async (): Promise<void> => {
    for (const context of contexts.splice(0)) await context.close().catch(() => {});
    for (const relay of relaySets.splice(0).flat()) await relay.close().catch(() => {});
  };
  return {
    tls, problems, notes,
    /** `root`: a build other than the Playwright webServer's. `onMachine`: a page socket or request to anywhere but this machine is refused and counts as a page problem (a build with the real signer, which the stand-ins answer). */
    async start(options: { root?: string; onMachine?: boolean } = {}): Promise<void> { onMachine = options.onMachine ?? false; origin = await createAppOrigin({ tls, ...(options.root ? { root: options.root } : {}) }); },
    async stop(): Promise<void> { await closeRun(); await origin?.close(); },
    /** Registers fixture relays so the run closes them. */
    track(relays: RelayFixture[]): RelayFixture[] { relaySets.push(relays); return relays; },
    async openDevice(browser: Browser, name: string): Promise<{ context: BrowserContext; page: Page }> {
      const context = await browser.newContext({ baseURL: origin.origin, ignoreHTTPSErrors: true, viewport: { width: 1100, height: 900 } });
      contexts.push(context);
      if (process.env['FATHOM_JOIN_TRACE_COLLECT'] === '1' && name === 'B') await installJoinTraceCollector(context);
      if (onMachine) {
        // Later routes win, so this catches only what a signer stand-in routed afterwards does not answer.
        await context.routeWebSocket(/^wss?:\/\/(?!localhost|127\.0\.0\.1)/, (ws) => { problems.push(`${name}: a socket off this machine: ${ws.url()}`); void ws.close(); });
        await context.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/, (route) => { problems.push(`${name}: a request off this machine: ${route.request().url()}`); return route.abort(); });
      }
      const page = await context.newPage();
      page.on('pageerror', (error) => { problems.push(`${name} pageerror: ${error.message}`); logLine(`${name} pageerror: ${error.stack ?? error.message}`); });
      page.on('console', (message) => {
        logLine(`${name} ${message.type()}: ${message.text()}`);
        if (message.type() === 'error') problems.push(`${name} console: ${message.text()}`);
        else if (message.type() === 'warning' || process.env['TWO_DEVICE_LOG']) notes.push(`${name} ${message.type()}: ${message.text()}`);
      });
      return { context, page };
    },
    /** After a failed test: the page problems seen so far, and every page's console of this test (attached whole to the result, its last lines printed for the hosted log). Every
     * call, passed or failed, ends the test's console and notes, so the next test of a spec that shares its browsers starts with none of this one's (the lines before the
     * first test, from `beforeAll`, go with the first). Page problems are kept: specs assert on them. */
    async report(info: TestInfo): Promise<void> {
      const lines = consoleLines.splice(0), seen = notes.splice(0);
      if (info.status === info.expectedStatus) return;
      console.log(`${info.title}: page problems\n${problems.join('\n') || '(none)'}${seen.length > 0 ? '\nconsole notes:\n' + seen.join('\n') : ''}`);
      await info.attach('page-console.txt', { body: lines.join('\n') || '(none)', contentType: 'text/plain' });
      console.log(`page console, last ${Math.min(lines.length, CONSOLE_PRINTED)} of ${lines.length} lines:\n${lines.slice(-CONSOLE_PRINTED).join('\n')}`);
    },
    /** After each test that has its own browsers and relays: report, then close them before the next starts, so a finished run's sync does not load the next. */
    async finish(info: TestInfo): Promise<void> {
      await this.report(info);
      problems.length = 0;
      await closeRun();
    },
    /** Page problems that are not expected noise. Playwright's routed WebSocket (the signer relays) throws where a browser socket would discard a send after close. */
    unexpectedProblems(): string[] { return problems.filter((problem) => !/net::ERR|Failed to load resource|WebSocket is already in CLOSING or CLOSED state/.test(problem)); },
  };
}
export type Harness = ReturnType<typeof createHarness>;

export interface AddDeviceHooks {
  /** A shows its setup code, before B scans it. */
  codeShowing?(a: Page): Promise<void>;
  /** A's words-match button has just been pressed: it prepares and sends by itself from here. */
  afterConfirm?(a: Page): Promise<void>;
  /** B shows its four check words and A shows the same four (A has not yet linked). */
  afterWords?(device: { aDevice: string; bDevice: string; targetWords: string; b: Page }): Promise<void>;
  /** B has received the setup data (saved on B, not yet continued). */
  afterReceived?(device: { aDevice: string; bDevice: string }): Promise<void>;
  /** Presses B's Continue itself, with the emulated Signet in hand. */
  beforeFinish?(b: Page, signer: EmulatedSigner): Promise<void>;
  /** A has finished sending the setup data and the wraps to B's device key are on every relay (B has not yet received). */
  afterSent?(device: { aDevice: string; bDevice: string }): Promise<void>;
  /** The person's identity secret, when A is not the one fake person (the two-adult run, M4 task 11c). */
  identity?: Uint8Array;
  /** Lists B in the record, when A does not manage the family (the two-adult run: the managing guardian's device confirms the `devices` hello). Default: A's own dialog. */
  list?(device: { aDevice: string; bDevice: string }): Promise<void>;
  /** Reaches A's set-up screen from its open session, as a person does, rather than by loading the page again. */
  samePage?: boolean;
}

/** The add-a-device ceremony of spec 02 §3 through the screens of both devices: A (a signed-in adult in mode 2 on Today) shows its code; a new browser B scans it (its camera shows A's code),
 * signs in as the same person, sends its hello over the relays; the words are compared and A links the device, prepares and sends the setup data; B receives, installs and opens the family;
 * A lists B in the next record version. Ends with both devices on their ordinary screens and B's offer to list itself declined. */
export async function addDeviceByCamera(harness: Harness, browser: Browser, a: Page, relays: RelayFixture[], name: string, hooks: AddDeviceHooks = {}): Promise<{ b: Page; bContext: BrowserContext; aDevice: string; bDevice: string; bSigner: EmulatedSigner }> {
  const aDevice = (await deviceKeys(a))[0]!;
  // A shows its setup code; its collector now reads wraps addressed to A's device key from the family's relays.
  if (hooks.samePage) {
    await a.locator('nav[aria-label="Main navigation"] a[href="/settings"]').first().click();
    await a.locator('main a[href="/settings/device-setup"]').click();
  }
  else await a.goto('/settings/device-setup');
  await a.getByRole('button', { name: 'Show the setup code', exact: true }).click();
  await hooks.codeShowing?.(a);
  const code = await a.locator('svg.qr').screenshot({ timeout: 60_000 });

  const { context: bContext, page: b } = await harness.openDevice(browser, 'B-' + name);
  const signer = await emulateSigner(bContext, harness.problems, harness.notes, hooks.identity);
  await cameraShowing(bContext, code);
  await b.goto('/setup/device');
  await b.getByRole('button', { name: 'Scan the other device’s code', exact: true }).click();
  signer.authorize(await pairingUriFromQr(b));

  // B's hello reaches the relays on its own (no button).
  const words = b.locator('p.words[aria-label="Device check words"]');
  await expect(words).toBeVisible({ timeout: 60_000 });
  const targetWords = (await words.textContent())!.trim();
  expect(targetWords.split(' ')).toHaveLength(4);
  const bDevice = (await deviceKeys(b))[0]!;
  const toA = (event: { kind: number; tags: string[][] }) => event.kind === 1059 && event.tags.some((tag) => tag[0] === 'p' && tag[1] === aDevice);
  await expect.poll(() => relays.every((relay) => relay.events().some(toA)), { timeout: 30_000 }).toBe(true);

  // A read it from the relays: the same four words.
  await expect(a.locator('#source-words')).toHaveText(targetWords, { timeout: 60_000 });
  await hooks.afterWords?.({ aDevice, bDevice, targetWords, b });
  await a.getByRole('button', { name: 'The words match — link this device', exact: true }).click();
  await hooks.afterConfirm?.(a);

  // With no more presses, A prepares the setup data and sends it over the relays: facts first, then the wraps to B's device key, then the packet's index.
  // Not a wait on "The device is linked.": that line shows only until the send takes over, a few hundred milliseconds, which falls between expect's checks once they are a second apart.
  // The line itself is checked in device-setup-screens.test.ts; this one holds, and A cannot reach it without having linked the device.
  await expect(a.locator('#device-setup-source-delivery')).toHaveText('Sending finished. Check the other device to finish setup.', { timeout: 120_000 });
  // A's ordinary sync stays stopped on this screen (02 §3), so it says what to do about anything it has not sent.
  await expect(a.locator('#device-setup-source-send-the-rest')).toHaveText("Press Back when you're done, so this device can send anything still waiting.");
  await expect.poll(() => relays.every((relay) => relay.events().some((event) => event.kind === 1059 && event.tags.some((tag) => tag[0] === 'p' && tag[1] === bDevice))), { timeout: 30_000 }).toBe(true);
  await hooks.afterSent?.({ aDevice, bDevice });

  // B receives it from the relays (wraps to its key, then the index's facts by id) and finishes setup.
  await b.getByRole('button', { name: 'Receive setup data', exact: true }).click();
  await expect(b.locator('#device-setup-target-input')).toHaveText('Setup data is saved on this device. Continue to finish setup.', { timeout: 120_000 });
  // Where the data is saved, before Continue, and nowhere later: nothing on B sees when A has finished, so B says once that some things may still be on their way (02 §3).
  await expect(b.locator('#device-setup-more-on-the-way')).toHaveText("Some things may still be on their way from your other device. If it's still showing set-up, press Back or Reload on it.");
  await hooks.afterReceived?.({ aDevice, bDevice });
  // One Continue, on the screen that says the data is saved, carries on to finishing.
  if (hooks.beforeFinish) await hooks.beforeFinish(b, signer);
  else await b.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(b.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 180_000 });
  // Today says nothing of it: the sentence was on the screen that saved the data, and it does not outlast what is true (it would follow "not listed", which is not "A still holds something").
  await expect(b.getByText(/on their way/)).toHaveCount(0);

  // A, back on its ordinary screens, lists B in the next record version (it manages the family); its lanes publish it.
  await a.getByRole('button', { name: 'Back', exact: true }).click();
  if (hooks.list) await hooks.list({ aDevice, bDevice });
  else {
    // One dialog at a time: a further device the record does not list yet here (this one, if the version listing it has not reached it) is asked about next.
    // At most two: B, and A itself when A was added by camera and the version listing it has not reached it. Each is written down, so a further one fails here with what it said.
    const list = a.getByRole('dialog').getByRole('button', { name: 'List the device' });
    const asked: string[] = [];
    const press = async (): Promise<void> => { asked.push((await a.getByRole('dialog').innerText()).replace(/\s+/g, ' ')); await list.click(); };
    await list.waitFor({ timeout: 60_000 });
    await press();
    await expect(async () => {
      if (await list.isVisible()) await press();
      await expect(a.getByRole('dialog')).toHaveCount(0, { timeout: 2_000 });
    }).toPass({ timeout: 60_000 });
    harness.notes.push(`listing on ${name}: ${JSON.stringify(asked)}`);
    expect(asked.length, `listing dialogs: ${JSON.stringify(asked)}`).toBeLessThanOrEqual(2);
  }

  // B opens the family (its normal lanes run, no setup Worker left).
  // B is a profile of the managing guardian's person too, so it offers to list itself (02 §2); A has listed it already, so B declines (a session's no).
  const offer = b.getByRole('dialog');
  if (await offer.waitFor({ timeout: 30_000 }).then(() => true, () => false)) {
    // One at a time, and each is declined: a further device the record does not list yet here (the chain's earlier one, if the version listing it has not reached this device) is asked about next.
    await expect(async () => {
      if (await offer.isVisible()) {
        await expect(offer.getByRole('heading', { level: 2 })).toHaveText(/^List .+'s new device\?$/);
        await offer.getByRole('button', { name: 'Cancel', exact: true }).click();
      }
      await expect(b.getByRole('dialog')).toHaveCount(0, { timeout: 2_000 });
    }).toPass({ timeout: 60_000 });
  }
  return { b, bContext, aDevice, bDevice, bSigner: signer };
}
