import { describe, expect, it } from 'vitest';
import { fakeClock } from '../../../test/fake-signer/clock';
import type { Fathom } from '../core';
import { newDeviceKey } from '../core/events/fact-event';
import { insecureSeededRng } from '../core/ports';
import { memoryStore } from '../core/store/memory';
import type { AttemptOutcome, OutboxConfiguration } from '../core/sync/outbox';
import { createRemovalQueue, REMOVAL_PREFIX, removalRequests } from '../core/sync/removal-queue';
import { browserEndpointCodec } from '../platform/browser/sync-endpoint';
import { createRemovalPublisher, type RemovalTransport } from './removal-publisher';

const NOW = 1_800_000_000, R1 = 'wss://one.example', R2 = 'wss://two.example', M1 = 'https://media.one.example';
const device = newDeviceKey(insecureSeededRng('removal-publisher'));
const target = (id: string) => ({ id, url: id, aliases: [id] });
const HASH = 'aa'.repeat(32), EVENT = 'bb'.repeat(32);

async function harness(options: { configuration?: OutboxConfiguration; outcome?: (endpoint: string) => AttemptOutcome; deleteBlob?: boolean; afterRead?: () => Promise<void> } = {}) {
  const store = memoryStore(), clock = fakeClock(NOW * 1000);
  const configuration = options.configuration ?? { mode: 2, revision: 'r', relays: [R1, R2].map(target), media: [M1].map(target), invalid: [] };
  const queue = createRemovalQueue({ store, device, open: () => true, writable: () => true, nowSec: () => clock.nowSeconds(), locked: (fn) => fn(),
    configuration: () => configuration, codec: browserEndpointCodec });
  await store.commit({ meta: removalRequests({ erased: [{ id: EVENT, type: 'event', author: device.pubkey, c: 1, at: NOW }, { id: HASH, type: 'blob', author: null, c: null, at: NOW }],
    outbox: [{ id: `blob:${HASH}`, type: 'blob', ref: HASH, createdAt: NOW, relays: { [M1]: { state: 'ok', attempts: 0, nextAt: null } } }], device, now: NOW }) });
  const calls: string[] = [], errors: unknown[] = [];
  const outcome = options.outcome ?? (() => ({ kind: 'accepted' }) as AttemptOutcome);
  const transport: RemovalTransport = {
    async send(input) {
      const tags = (JSON.parse(input.payload.kind === 'event' ? input.payload.wire : '{}') as { tags: string[][] }).tags;
      calls.push(`event ${input.endpoint.id} ${tags[0]![1]!.slice(0, 4)}`); return outcome(input.endpoint.id);
    },
    ...(options.deleteBlob === false ? {} : { async deleteBlob(input: { endpoint: { id: string }; sha256: string; authorization: string }) {
      calls.push(`blob ${input.endpoint.id} ${input.sha256.slice(0, 4)} ${(JSON.parse(input.authorization) as { kind: number }).kind}`); return outcome(input.endpoint.id);
    } }),
  };
  const read = queue.read.bind(queue);
  const removals = options.afterRead ? { ...queue, read: async () => { const value = await read(); await options.afterRead!(); return value; } } : queue;
  const publisher = createRemovalPublisher({ core: { removals: () => removals } as unknown as Fathom, live: () => true, transport, clock, timers: clock, onError: (e) => errors.push(e) });
  return { store, clock, calls, errors, publisher, queue };
}

describe('the publish lane\'s removal half (spec 05 §7)', () => {
  it('sends the NIP-09 deletion to every family relay and the authorized Blossom delete to the server it uploaded to, then forgets them', async () => {
    const h = await harness();
    h.publisher.trigger(); await h.publisher.settled();
    expect([...h.calls].sort()).toEqual([`blob ${M1} aaaa 24242`, `event ${R1} bbbb`, `event ${R2} bbbb`]);
    expect((await h.store.metaNames(REMOVAL_PREFIX, 8)).names).toEqual([]);
    expect(h.errors).toEqual([]);
  });

  it('retries a relay that failed, after its backoff, and leaves the one that refused', async () => {
    let fail = true;
    const h = await harness({ outcome: (endpoint) => endpoint === R1 && fail ? { kind: 'error', code: 'connection' } : endpoint === R2 ? { kind: 'refused', note: 'no' } : { kind: 'accepted' } });
    h.publisher.trigger(); await h.publisher.settled();
    expect(h.calls.filter((call) => call.startsWith('event'))).toEqual([`event ${R1} bbbb`, `event ${R2} bbbb`]);
    expect((await h.queue.read()).entries.map((entry) => entry.kind)).toEqual(['event']);
    fail = false;
    await h.clock.advance(6_000); await h.publisher.settled();
    expect(h.calls.filter((call) => call.startsWith('event'))).toEqual([`event ${R1} bbbb`, `event ${R2} bbbb`, `event ${R1} bbbb`]);
    expect((await h.queue.read()).entries).toEqual([]);
  });

  it('sends nothing in mode 1, and without a pool that deletes blobs keeps the blob request', async () => {
    const one = await harness({ configuration: { mode: 1, revision: 'one', relays: [], media: [], invalid: [] } });
    one.publisher.trigger(); await one.publisher.settled();
    expect(one.calls).toEqual([]);
    const noDelete = await harness({ deleteBlob: false });
    noDelete.publisher.trigger(); await noDelete.publisher.settled();
    expect(noDelete.calls).toEqual([`event ${R1} bbbb`, `event ${R2} bbbb`]);
    expect((await noDelete.queue.read()).entries.map((entry) => entry.kind)).toEqual(['blob']);
    noDelete.publisher.stop();
  });

  it('sends the NIP-09 deletion to a relay a storage change left while it is in repair (spec 05 §1), and waits for its answer', async () => {
    const OLD = 'wss://old.example';
    const h = await harness({ configuration: { mode: 2, revision: 'r', relays: [R1, R2].map(target), media: [M1].map(target), invalid: [],
      previous: [target(OLD)], transitions: [{ record: 'cc'.repeat(32), relays: [OLD] }] }, outcome: (endpoint) => endpoint === OLD ? { kind: 'error', code: 'connection' } : { kind: 'accepted' } });
    h.publisher.trigger(); await h.publisher.settled();
    expect(h.calls.filter((call) => call.startsWith('event')).sort()).toEqual([`event ${OLD} bbbb`, `event ${R1} bbbb`, `event ${R2} bbbb`]);
    expect((await h.queue.read()).entries.map((entry) => entry.kind)).toEqual(['event']);
    h.publisher.stop();
  });

  it('a removal queued during the last bounded pass is sent without another trigger (review R5-09: a lost wake-up)', async () => {
    const OTHER = 'cc'.repeat(32);
    let reads = 0, publisher: { trigger(): void } | null = null, store: ReturnType<typeof memoryStore> | null = null;
    // Every pass of the first run reads while a change lands (a trigger); the last one's change is a new removal, queued after that pass read the queue.
    const h = await harness({ afterRead: async () => {
      reads++;
      if (reads > 3) return;
      if (reads === 3) await store!.commit({ meta: removalRequests({ erased: [{ id: OTHER, type: 'event', author: device.pubkey, c: 2, at: NOW }], outbox: [], device, now: NOW }) });
      publisher!.trigger();
    } });
    publisher = h.publisher; store = h.store;
    h.publisher.trigger(); await h.publisher.settled();
    for (let i = 0; i < 10; i++) { await Promise.resolve(); await h.publisher.settled(); }
    expect(h.calls.filter((call) => call.endsWith('cccc'))).toEqual([`event ${R1} cccc`, `event ${R2} cccc`]);
    expect((await h.queue.read()).entries).toEqual([]);
    h.publisher.stop();
  });
});
