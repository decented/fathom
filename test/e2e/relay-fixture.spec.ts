import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { expect, test } from '@playwright/test';
import { finalizeEvent, generateSecretKey, getPublicKey, type EventTemplate } from 'nostr-tools/pure';
import { WebSocket } from 'ws';
import { casePoints, referenceCases } from '../negentropy/reference-cases';
import { createNegentropyClient } from '../../src/lib/core/sync/negentropy/client';
import { fromHex, toHex } from '../../src/lib/core/bytes';
import type { SignedEvent } from '../../src/lib/core/ports';
import { createRelay, type RelayFixture, type RelayOptions } from './fixtures/relay';
import { createNegentropyResponder } from './fixtures/negentropy-responder';
import { selfSignedTls } from './fixtures/tls';

// Browserless: a Node WebSocket client talks to the relay fixture. Nothing here launches Chromium.
const tls = selfSignedTls();
type Frame = unknown[];
const alice = generateSecretKey(), bob = generateSecretKey();
const aliceKey = getPublicKey(alice), bobKey = getPublicKey(bob);
const sign = (secret: Uint8Array, template: Partial<EventTemplate> & { kind: number }): SignedEvent =>
  finalizeEvent({ created_at: 1_700_000_000, tags: [], content: '', ...template }, secret) as SignedEvent;

class Client {
  readonly frames: Frame[] = [];
  private used = new Set<Frame>();
  private constructor(readonly socket: WebSocket) { socket.on('message', data => this.frames.push(JSON.parse(data.toString()) as Frame)); }
  static async connect(url: string): Promise<Client> {
    const socket = new WebSocket(url, { rejectUnauthorized: false });
    const client = new Client(socket);
    await new Promise<void>((yes, no) => { socket.once('open', yes); socket.once('error', no); socket.once('close', () => no(new Error('closed before open'))); });
    return client;
  }
  send(...frame: unknown[]): void { this.socket.send(JSON.stringify(frame)); }
  /** The next not-yet-consumed frame that matches. */
  async take(match: (frame: Frame) => boolean): Promise<Frame> {
    let found: Frame | undefined;
    await expect.poll(() => { found = this.frames.find(frame => !this.used.has(frame) && match(frame)); return found !== undefined; }, { timeout: 5000 }).toBe(true);
    this.used.add(found!); return found!;
  }
  /** Every event delivered for a subscription up to and including its EOSE. */
  async backlog(sub: string): Promise<string[]> {
    await this.take(frame => frame[0] === 'EOSE' && frame[1] === sub);
    return this.frames.filter(frame => frame[0] === 'EVENT' && frame[1] === sub).map(frame => (frame[2] as SignedEvent).id);
  }
  async ok(id: string): Promise<[boolean, string]> { const frame = await this.take(value => value[0] === 'OK' && value[1] === id); return [frame[2] as boolean, frame[3] as string]; }
  close(): void { this.socket.terminate(); }
}
async function withRelay(options: Partial<RelayOptions>, body: (relay: RelayFixture, connect: () => Promise<Client>) => Promise<void>): Promise<void> {
  const relay = await createRelay({ tls, ...options }), clients: Client[] = [];
  try { await body(relay, async () => { const client = await Client.connect(relay.endpoint); clients.push(client); return client; }); }
  finally { for (const client of clients) client.close(); await relay.close(); }
}

test('EVENT is checked, stored and acknowledged; a repeat is a duplicate', async () => {
  await withRelay({}, async (relay, connect) => {
    const client = await connect(), event = sign(alice, { kind: 1, content: 'hello' });
    client.send('EVENT', event);
    assert.deepEqual(await client.ok(event.id), [true, '']);
    assert.deepEqual(relay.events().map(stored => stored.id), [event.id]);
    client.send('EVENT', event);
    const [accepted, message] = await client.ok(event.id);
    assert.equal(accepted, true); assert.match(message, /^duplicate:/); assert.equal(relay.events().length, 1);
    const forged = { ...sign(alice, { kind: 1, content: 'real' }), content: 'tampered' };
    client.send('EVENT', forged);
    const [forgedOk, forgedMessage] = await client.ok(forged.id);
    assert.equal(forgedOk, false); assert.match(forgedMessage, /^invalid:/); assert.equal(relay.events().length, 1);
    client.send('EVENT', { id: 'nope' });
    await client.take(frame => frame[0] === 'OK' && frame[2] === false);
  });
});

test('REQ filters by kinds, authors, ids, tags, since, until and limit, then ends with EOSE', async () => {
  await withRelay({}, async (relay, connect) => {
    const events = [
      sign(alice, { kind: 1, created_at: 100, tags: [['v', 'x1'], ['p', bobKey]], content: 'a' }),
      sign(alice, { kind: 2, created_at: 200, tags: [['v', 'x2']], content: 'b' }),
      sign(bob, { kind: 1, created_at: 300, tags: [['v', 'x1']], content: 'c' }),
      sign(bob, { kind: 3, created_at: 400, tags: [['e', 'ab'.repeat(32)], ['p', aliceKey]], content: 'd' }),
    ] as SignedEvent[];
    for (const event of events) relay.inject(event);
    const [a, b, c, d] = events.map(event => event.id);
    const client = await connect();
    const ask = async (sub: string, ...filters: object[]): Promise<string[]> => { client.send('REQ', sub, ...filters); return client.backlog(sub); };
    assert.deepEqual(await ask('all', {}), [d, c, b, a]);                                        // newest first
    assert.deepEqual(await ask('kinds', { kinds: [1] }), [c, a]);
    assert.deepEqual(await ask('authors', { authors: [aliceKey] }), [b, a]);
    assert.deepEqual(await ask('ids', { ids: [b, d] }), [d, b]);
    assert.deepEqual(await ask('v', { '#v': ['x1'] }), [c, a]);
    assert.deepEqual(await ask('p', { '#p': [aliceKey] }), [d]);
    assert.deepEqual(await ask('e', { '#e': ['ab'.repeat(32)] }), [d]);
    assert.deepEqual(await ask('range', { since: 200, until: 300 }), [c, b]);                     // inclusive
    assert.deepEqual(await ask('limit', { limit: 2 }), [d, c]);
    assert.deepEqual(await ask('union', { kinds: [2] }, { kinds: [3] }), [d, b]);
    assert.deepEqual(await ask('and', { kinds: [1], authors: [bobKey], '#v': ['x1'] }), [c]);
    assert.deepEqual(await ask('none', { kinds: [9] }), []);
    client.send('REQ', 'bad', { nonsense: 1 });
    const closed = await client.take(frame => frame[0] === 'CLOSED' && frame[1] === 'bad');
    assert.match(String(closed[2]), /^invalid:/);
  });
});

test('a subscription stays open after EOSE and receives matching events live until CLOSE', async () => {
  await withRelay({}, async (relay, connect) => {
    const watcher = await connect(), writer = await connect();
    const old = sign(alice, { kind: 7, created_at: 10 });
    relay.inject(old);
    watcher.send('REQ', 'live', { kinds: [7], limit: 1 });
    assert.deepEqual(await watcher.backlog('live'), [old.id]);
    // Published by another connection, and injected directly: both reach the open subscription, and `limit` does not apply to live events.
    const first = sign(bob, { kind: 7, created_at: 20 }), second = sign(bob, { kind: 7, created_at: 30 }), other = sign(bob, { kind: 8, created_at: 40 });
    writer.send('EVENT', first); relay.inject(second); relay.inject(other);
    await watcher.take(frame => frame[0] === 'EVENT' && frame[1] === 'live' && (frame[2] as SignedEvent).id === first.id);
    await watcher.take(frame => frame[0] === 'EVENT' && frame[1] === 'live' && (frame[2] as SignedEvent).id === second.id);
    watcher.send('CLOSE', 'live');
    watcher.send('REQ', 'after', { kinds: [99] });
    await watcher.backlog('after');
    relay.inject(sign(bob, { kind: 7, created_at: 50 }));
    watcher.send('REQ', 'sync-point', { kinds: [98] });
    await watcher.backlog('sync-point');
    assert.deepEqual(watcher.frames.filter(frame => frame[0] === 'EVENT' && frame[1] === 'live').map(frame => (frame[2] as SignedEvent).created_at).sort(), [10, 20, 30]);
    assert.equal(watcher.frames.some(frame => (frame[2] as SignedEvent | undefined)?.id === other.id), false);
  });
});

test('NIP-42: kinds and filters that need AUTH are refused until the challenge is answered', async () => {
  await withRelay({ auth: { kinds: [4460], req: filters => filters.some(filter => '#v' in filter) } }, async (relay, connect) => {
    const client = await connect();
    const challenge = await client.take(frame => frame[0] === 'AUTH');
    const protectedEvent = sign(alice, { kind: 4460, tags: [['v', 'aa']] }), openEvent = sign(alice, { kind: 1 });
    client.send('EVENT', protectedEvent);
    const [refused, reason] = await client.ok(protectedEvent.id);
    assert.equal(refused, false); assert.match(reason, /^auth-required:/); assert.equal(relay.events().length, 0);
    client.send('EVENT', openEvent); assert.deepEqual(await client.ok(openEvent.id), [true, '']);
    client.send('REQ', 'needs-auth', { '#v': ['aa'] });
    assert.match(String((await client.take(frame => frame[0] === 'CLOSED' && frame[1] === 'needs-auth'))[2]), /^auth-required:/);
    client.send('REQ', 'open', { kinds: [1] }); assert.deepEqual(await client.backlog('open'), [openEvent.id]);
    client.send('NEG-OPEN', 'neg', { '#v': ['aa'] }, '61');
    assert.match(String((await client.take(frame => frame[0] === 'NEG-ERR'))[2]), /^auth-required:/);

    const auth = (secret: Uint8Array, tags: string[][]) => sign(secret, { kind: 22242, created_at: Math.floor(Date.now() / 1000), tags });
    const wrong = auth(alice, [['relay', relay.endpoint], ['challenge', 'not-it']]);
    client.send('AUTH', wrong); assert.equal((await client.ok(wrong.id))[0], false);
    const elsewhere = auth(alice, [['relay', 'wss://other.example/'], ['challenge', String(challenge[1])]]);
    client.send('AUTH', elsewhere); assert.equal((await client.ok(elsewhere.id))[0], false);
    const good = auth(alice, [['relay', relay.endpoint], ['challenge', String(challenge[1])]]);
    client.send('AUTH', good); assert.deepEqual(await client.ok(good.id), [true, '']);
    client.send('EVENT', protectedEvent); assert.deepEqual(await client.ok(protectedEvent.id), [true, '']);
    client.send('REQ', 'now-ok', { '#v': ['aa'] }); assert.deepEqual(await client.backlog('now-ok'), [protectedEvent.id]);
    assert.equal(relay.connections[0]!.authenticated.has(aliceKey), true);
  });
});

test('a relay with no auth options never sends a challenge', async () => {
  await withRelay({}, async (_relay, connect) => {
    const client = await connect();
    client.send('REQ', 'probe', { kinds: [1] }); await client.backlog('probe');
    assert.equal(client.frames.some(frame => frame[0] === 'AUTH'), false);
  });
});

test('NIP-09: only the author deletes, and a deleted event cannot be re-published', async () => {
  await withRelay({}, async (relay, connect) => {
    const client = await connect();
    const mine = sign(alice, { kind: 1, content: 'mine' }), theirs = sign(bob, { kind: 1, content: 'theirs' });
    relay.inject(mine); relay.inject(theirs);
    const strangerDeletion = sign(alice, { kind: 5, tags: [['e', theirs.id]] });
    client.send('EVENT', strangerDeletion); assert.equal((await client.ok(strangerDeletion.id))[0], true);
    assert.equal(relay.events().some(event => event.id === theirs.id), true);
    const deletion = sign(alice, { kind: 5, tags: [['e', mine.id]], created_at: 1_700_000_001 });
    client.send('EVENT', deletion); assert.equal((await client.ok(deletion.id))[0], true);
    assert.equal(relay.events().some(event => event.id === mine.id), false);
    client.send('REQ', 'gone', { ids: [mine.id] }); assert.deepEqual(await client.backlog('gone'), []);
    client.send('EVENT', mine);
    const [again, reason] = await client.ok(mine.id);
    assert.equal(again, false); assert.match(reason, /^blocked:/);
  });
});

test('NIP-77: a Negentropy round trip finds the difference in both directions', async () => {
  await withRelay({}, async (relay, connect) => {
    // 300 stored events and a client that holds 150 of them plus 40 of its own: big enough to need fingerprint splitting, not just id lists.
    const everything = Array.from({ length: 340 }, (_, index) => sign(index % 2 ? alice : bob, { kind: 4460, created_at: 1_700_000_000 + Math.floor(index / 3), content: `item ${index}`, tags: [['v', 'aa']] }));
    const onRelay = everything.slice(0, 300), shared = onRelay.slice(100, 250), clientOnly = everything.slice(300);
    for (const event of onRelay) relay.inject(event);
    relay.inject(sign(alice, { kind: 1, content: 'outside the filter' }));
    const client = await connect();
    const opened = createNegentropyClient([...shared, ...clientOnly].map(event => ({ createdAt: event.created_at, id: event.id })));
    assert.equal(opened.kind, 'ready'); if (opened.kind !== 'ready') return;
    let step = opened.client.start();
    const need = new Set<string>(), have = new Set<string>();
    for (let turn = 0; step.kind === 'continue'; turn++) {
      assert.ok(turn < 20, 'did not converge');
      if (turn === 0) client.send('NEG-OPEN', 'n1', { '#v': ['aa'] }, toHex(step.frame)); else client.send('NEG-MSG', 'n1', toHex(step.frame));
      const reply = await client.take(frame => frame[0] === 'NEG-MSG' && frame[1] === 'n1');
      step = opened.client.receive(fromHex(reply[2] as string));
      if (step.kind !== 'refused' && step.kind !== 'bounded') { for (const id of step.haveIds) have.add(id); for (const id of step.needIds) need.add(id); }
    }
    client.send('NEG-CLOSE', 'n1');
    assert.equal(step.kind, 'finished');
    assert.deepEqual([...need].sort(), [...onRelay.slice(0, 100), ...onRelay.slice(250)].map(event => event.id).sort());
    assert.deepEqual([...have].sort(), clientOnly.map(event => event.id).sort());
    client.send('NEG-MSG', 'n1', '61');
    assert.match(String((await client.take(frame => frame[0] === 'NEG-ERR'))[2]), /^closed:/);
  });
});

test('the Negentropy responder matches the recorded reference responses and the production client finds every difference', () => {
  const packed = readFileSync(new URL('../negentropy/transcripts.json.gz', import.meta.url));
  const provenance = JSON.parse(readFileSync(new URL('../negentropy/provenance.json', import.meta.url), 'utf8')) as { packedSha256: string };
  assert.equal(createHash('sha256').update(packed).digest('hex'), provenance.packedSha256);
  const corpus = JSON.parse(gunzipSync(packed).toString()) as { records: { name: string; exchanges: { query: string; response: string }[] }[] };
  let replayed = 0;
  for (const scenario of referenceCases) {
    const frameBytes = scenario.frameBytes ?? 32768;
    // Byte for byte against the reference responder where no frame budget is involved. Once a frame fills up the reference summarises the unanswered rest from a slightly later
    // index than this fixture (which covers everything not yet answered), so the cases with a small frame size are checked by outcome only.
    const record = corpus.records.find(value => value.name === scenario.name);
    if (record && scenario.frameBytes === undefined) {
      const responder = createNegentropyResponder(casePoints(scenario.remote, scenario), frameBytes);
      for (const [index, exchange] of record.exchanges.entries()) { assert.equal(toHex(responder.respond(fromHex(exchange.query))), exchange.response, `${scenario.name} exchange ${index}`); replayed++; }
    }
    // Outcome for every case: the production client converges on exactly the set differences, or stops at its turn bound where the case says so.
    const local = casePoints(scenario.local, scenario), remote = casePoints(scenario.remote, scenario);
    const responder = createNegentropyResponder(remote, frameBytes);
    const opened = createNegentropyClient(local, { frameBytes, maxItems: 16384 });
    assert.equal(opened.kind, 'ready', scenario.name); if (opened.kind !== 'ready') continue;
    let step = opened.client.start();
    const have = new Set<string>(), need = new Set<string>();
    while (step.kind === 'continue') {
      step = opened.client.receive(responder.respond(step.frame));
      if (step.kind === 'continue' || step.kind === 'finished') { for (const id of step.haveIds) have.add(id); for (const id of step.needIds) need.add(id); }
    }
    if (scenario.expectedBound) { assert.equal(step.kind, 'bounded', scenario.name); continue; }
    assert.equal(step.kind, 'finished', scenario.name + ' ' + JSON.stringify(step));
    const localIds = new Set(local.map(point => point.id)), remoteIds = new Set(remote.map(point => point.id));
    assert.deepEqual([...have].sort(), [...localIds].filter(id => !remoteIds.has(id)).sort(), `${scenario.name} have`);
    assert.deepEqual([...need].sort(), [...remoteIds].filter(id => !localIds.has(id)).sort(), `${scenario.name} need`);
  }
  assert.ok(replayed >= 10, `only ${replayed} recorded exchanges were replayed`);
});

for (const mode of ['flap', 'reject', 'closed'] as const) test(`going offline (${mode}) drops connections and refuses new ones; coming back keeps the URL and the stored events`, async () => {
  await withRelay({}, async (relay, connect) => {
    const first = await connect(), event = sign(alice, { kind: 1 });
    first.send('EVENT', event); await first.ok(event.id);
    const dropped = new Promise<void>(yes => first.socket.once('close', () => yes()));
    await relay.goOffline(mode); await dropped;
    assert.equal(relay.isOnline, false);
    // What a client sees: `flap` opens then closes at once, `reject` fails the handshake (HTTP 503), `closed` fails to connect at all.
    const probe = new WebSocket(relay.endpoint, { rejectUnauthorized: false });
    const seen: string[] = [];
    probe.on('open', () => seen.push('open')); probe.on('unexpected-response', (_request, response) => { seen.push(`http ${response.statusCode}`); probe.terminate(); });
    probe.on('error', (error: NodeJS.ErrnoException) => seen.push(error.code ?? 'error'));
    await new Promise<void>(yes => probe.once('close', () => yes()));
    if (mode === 'flap') assert.equal(seen[0], 'open'); else if (mode === 'reject') assert.ok(seen.includes('http 503'), seen.join()); else assert.ok(seen.includes('ECONNREFUSED'), seen.join());
    const url = relay.endpoint;
    await relay.goOnline();
    assert.equal(relay.endpoint, url);
    const again = await connect();
    again.send('REQ', 'back', { ids: [event.id] }); assert.deepEqual(await again.backlog('back'), [event.id]);
    assert.equal(relay.openConnections, 1);
  });
});

test('NIP-59 gift wraps can only be requested for a pubkey authenticated on the connection', async () => {
  await withRelay({ auth: { kinds: [1059] } }, async (relay, connect) => {
    const wrap = sign(bob, { kind: 1059, tags: [['p', aliceKey]], content: 'sealed' });
    relay.inject(wrap);
    const client = await connect();
    const challenge = await client.take(frame => frame[0] === 'AUTH');
    const refused = async (sub: string, ...filters: object[]): Promise<string> => { client.send('REQ', sub, ...filters); return String((await client.take(frame => frame[0] === 'CLOSED' && frame[1] === sub))[2]); };
    assert.match(await refused('anon', { kinds: [1059], '#p': [aliceKey] }), /^auth-required:/);
    const good = sign(alice, { kind: 22242, created_at: Math.floor(Date.now() / 1000), tags: [['relay', relay.endpoint], ['challenge', String(challenge[1])]] });
    client.send('AUTH', good); await client.ok(good.id);
    assert.match(await refused('other', { kinds: [1059], '#p': [bobKey] }), /^restricted:/);
    assert.match(await refused('mixed', { kinds: [1059], '#p': [aliceKey, bobKey] }), /^restricted:/);
    assert.match(await refused('no-p', { kinds: [1059] }), /^restricted:/);
    client.send('NEG-OPEN', 'neg', { kinds: [1059], '#p': [bobKey] }, '61');
    assert.match(String((await client.take(frame => frame[0] === 'NEG-ERR'))[2]), /^restricted:/);
    client.send('REQ', 'mine', { kinds: [1059], '#p': [aliceKey] }); assert.deepEqual(await client.backlog('mine'), [wrap.id]);
    client.send('REQ', 'other-kinds', { kinds: [1], '#p': [bobKey] }); assert.deepEqual(await client.backlog('other-kinds'), []);
  });
  await withRelay({ auth: { kinds: [1059], giftWrapRecipients: false } }, async (relay, connect) => {
    relay.inject(sign(bob, { kind: 1059, tags: [['p', aliceKey]] }));
    const client = await connect();
    client.send('REQ', 'open', { kinds: [1059], '#p': [aliceKey] }); assert.equal((await client.backlog('open')).length, 1);
  });
  await withRelay({ auth: { kinds: [4460], req: (_filters, authenticated) => authenticated.size === 0 } }, async (_relay, connect) => {
    // The predicate sees the connection's authenticated pubkeys.
    const client = await connect();
    client.send('REQ', 'p', {}); assert.match(String((await client.take(frame => frame[0] === 'CLOSED'))[2]), /^auth-required:/);
  });
});

test('a repeated subscription id replaces the earlier one, and a deletion cannot target a deletion', async () => {
  await withRelay({}, async (relay, connect) => {
    const client = await connect();
    client.send('REQ', 's', { kinds: [1] }); await client.backlog('s');
    client.send('REQ', 's', { kinds: [2] }); await client.take(frame => frame[0] === 'EOSE' && frame[1] === 's');
    assert.deepEqual(relay.connections[0]!.subscriptions, ['s']);
    relay.inject(sign(alice, { kind: 1, created_at: 5 })); const two = sign(alice, { kind: 2, created_at: 6 }); relay.inject(two);
    await client.take(frame => frame[0] === 'EVENT' && (frame[2] as SignedEvent).id === two.id);
    assert.equal(client.frames.filter(frame => frame[0] === 'EVENT').length, 1);
    const deletion = sign(alice, { kind: 5, tags: [['e', two.id]], created_at: 7 }), undo = sign(alice, { kind: 5, tags: [['e', deletion.id]], created_at: 8 });
    relay.inject(deletion); relay.inject(undo);
    assert.equal(relay.events().some(event => event.id === deletion.id), true);
  });
});

test('several relays can run side by side with their own stores and endpoints', async () => {
  const one = await createRelay({ tls }), two = await createRelay({ tls, path: '/relay/?x=1' });
  try {
    assert.notEqual(one.endpoint, two.endpoint); assert.ok(two.endpoint.endsWith('/relay/?x=1'));
    one.inject(sign(alice, { kind: 1 }));
    assert.equal(one.events().length, 1); assert.equal(two.events().length, 0);
    const client = await Client.connect(two.endpoint);
    client.send('REQ', 's', {}); assert.deepEqual(await client.backlog('s'), []);
    client.close();
  } finally { await Promise.all([one.close(), two.close()]); }
});
