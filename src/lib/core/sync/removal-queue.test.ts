import { describe, expect, it } from 'vitest';
import { browserEndpointCodec } from '../../platform/browser/sync-endpoint';
import { verifySignedEvent } from '../events/event';
import { newDeviceKey } from '../events/fact-event';
import { parseWire } from '../events/wire';
import { insecureSeededRng } from '../ports';
import { memoryStore } from '../store/memory';
import type { DeletedRow, OutboxRow } from '../store/store';
import type { OutboxConfiguration } from './outbox';
import { finalizeEvent } from 'nostr-tools/pure';
import { wireJson } from '../events/wire';
import { RELAY_SIZES_META } from './relay-size';
import { createRemovalQueue, NIP09_MAX_IDS, parseRemoval, REMOVAL_KEEP_SECONDS, REMOVAL_PREFIX, removalRequests, removalTargets } from './removal-queue';

const NOW = 1_800_000_000, R1 = 'wss://one.example', R2 = 'wss://two.example', M1 = 'https://media.one.example', M2 = 'https://media.two.example';
const device = newDeviceKey(insecureSeededRng('removal-queue')), other = newDeviceKey(insecureSeededRng('removal-queue-other'));
const hex = (n: number): string => n.toString(16).padStart(64, '0');
const target = (id: string) => ({ id, url: id, aliases: [id] });
const mode2 = (relays = [R1, R2], media = [M1, M2]): OutboxConfiguration => ({ mode: 2, revision: 'r', relays: relays.map(target), media: media.map(target), invalid: [] });
const erased = (id: string, author: string | null, type: 'event' | 'blob' = 'event'): DeletedRow => ({ id, type, author, c: type === 'event' ? 1 : null, at: NOW });
const blobRow = (hash: string, relays: OutboxRow['relays']): OutboxRow => ({ id: `blob:${hash}`, type: 'blob', ref: hash, relays, createdAt: NOW });
const ok = { state: 'ok' as const, attempts: 0, nextAt: null };

function queue(configuration: OutboxConfiguration = mode2()) {
  const store = memoryStore(), clock = { now: NOW };
  let config = configuration;
  const q = createRemovalQueue({ store, device, open: () => true, writable: () => true, nowSec: () => clock.now, locked: (fn) => fn(), configuration: () => config, codec: browserEndpointCodec });
  return { store, q, clock, setConfiguration: (value: OutboxConfiguration) => { config = value; } };
}

describe('removal requests at erasure (spec 05 §7)', () => {
  it('signs one kind-5 deletion per hundred events this device authored, naming them, and none for another device\'s', () => {
    const own = Array.from({ length: NIP09_MAX_IDS + 1 }, (_, i) => erased(hex(i + 1), device.pubkey));
    const meta = removalRequests({ erased: [...own, erased(hex(999), other.pubkey)], outbox: [], device, now: NOW });
    const events = Object.entries(meta).map(([name, value]) => [name, verifySignedEvent(parseWire((JSON.parse(value) as { wire: string }).wire))!] as const);
    expect(events).toHaveLength(2);
    for (const [name, event] of events) {
      expect(name).toBe(`${REMOVAL_PREFIX}nip09:${event.id}`);
      expect(event).toMatchObject({ kind: 5, pubkey: device.pubkey, content: '', created_at: NOW });
      expect(event.tags.at(-1)).toEqual(['k', '4460']);
      expect(event.tags.flatMap((tag) => tag[0] === 'e' ? [tag[1]] : [])).not.toContain(hex(999));
    }
    expect(events.reduce((n, [, event]) => n + event.tags.filter((tag) => tag[0] === 'e').length, 0)).toBe(NIP09_MAX_IDS + 1);
  });

  it('lists a blob only for the servers that accepted this device\'s upload', () => {
    const meta = removalRequests({ erased: [erased('aa'.repeat(32), null, 'blob'), erased('bb'.repeat(32), null, 'blob'), erased('cc'.repeat(32), null, 'blob')],
      outbox: [blobRow('aa'.repeat(32), { [M1]: ok, [M2]: { state: 'pending', attempts: 1, nextAt: NOW } }), blobRow('bb'.repeat(32), { [M1]: { state: 'refused', attempts: 1, nextAt: NOW, note: 'no' } })], device, now: NOW });
    expect(Object.keys(meta)).toEqual([`${REMOVAL_PREFIX}blob:${'aa'.repeat(32)}`]);
    expect(JSON.parse(meta[`${REMOVAL_PREFIX}blob:${'aa'.repeat(32)}`]!)).toEqual({ v: 1, servers: [M1], at: NOW, relays: {} });
  });
});

describe('the removal queue (spec 05 §7)', () => {
  it('keeps a request until every family relay has answered, then drops it', async () => {
    const h = queue();
    await h.store.commit({ meta: removalRequests({ erased: [erased(hex(1), device.pubkey)], outbox: [], device, now: NOW }) });
    const [entry] = (await h.q.read()).entries;
    expect(entry?.kind).toBe('event');
    expect(await h.q.complete(entry!, R1, { kind: 'unavailable', reason: 'offline' })).toBe('ignored');
    expect(await h.q.complete(entry!, 'wss://stranger.example', { kind: 'accepted' })).toBe('ignored');
    expect(await h.q.complete(entry!, R1, { kind: 'error', code: 'timeout' })).toBe('applied');
    expect((await h.q.read()).entries[0]?.relays[R1]).toMatchObject({ state: 'pending', attempts: 1, nextAt: NOW + 5 });
    expect(await h.q.complete(entry!, R1, { kind: 'accepted' })).toBe('applied');
    expect((await h.q.read()).entries).toHaveLength(1);
    // spec 05 §5: an accepted deletion shows the relay takes events that large (learned for the fact outbox); a close after one is never a size refusal.
    expect(JSON.parse((await h.store.meta(RELAY_SIZES_META))!)).toEqual({ [R1]: { acceptedUpTo: new TextEncoder().encode(entry!.kind === 'event' ? entry!.wire : '').byteLength } });
    // A relay that refuses the deletion has answered for good: best effort.
    expect(await h.q.complete(entry!, R2, { kind: 'refused', note: 'blocked: not allowed' })).toBe('applied');
    expect((await h.q.read()).entries).toEqual([]);
    expect((await h.store.metaNames(REMOVAL_PREFIX, 8)).names).toEqual([]);
  });

  it('waits in mode 1, gives up after 30 days, and drops an unreadable request', async () => {
    const h = queue({ mode: 1, revision: 'one', relays: [], media: [], invalid: [] });
    await h.store.commit({ meta: { ...removalRequests({ erased: [erased(hex(1), device.pubkey)], outbox: [], device, now: NOW }), [`${REMOVAL_PREFIX}nip09:${hex(2)}`]: '{"v":1}' } });
    expect((await h.q.read()).entries).toHaveLength(1);
    expect((await h.store.metaNames(REMOVAL_PREFIX, 8)).names).toHaveLength(1);
    h.clock.now = NOW + REMOVAL_KEEP_SECONDS;
    expect((await h.q.read()).entries).toEqual([]);
    expect((await h.store.metaNames(REMOVAL_PREFIX, 8)).names).toEqual([]);
  });

  it('a blob goes to the family media servers it was uploaded to; its delete is authorized by this device key for that server only', async () => {
    const h = queue(mode2([R1, R2], [M1]));
    const hash = 'aa'.repeat(32);
    await h.store.commit({ meta: removalRequests({ erased: [erased(hash, null, 'blob')], outbox: [blobRow(hash, { [M1]: ok, [M2]: ok })], device, now: NOW }) });
    const [entry] = (await h.q.read()).entries;
    expect(entry).toMatchObject({ kind: 'blob', id: hash, servers: [M1, M2] });
    expect(await h.q.authorizeBlobDelete(hash, M2)).toEqual({ kind: 'unavailable', reason: 'not-queued' });
    expect(await h.q.authorizeBlobDelete('bb'.repeat(32), M1)).toEqual({ kind: 'unavailable', reason: 'not-queued' });
    const auth = await h.q.authorizeBlobDelete(hash, M1);
    expect(auth.kind).toBe('signed');
    if (auth.kind !== 'signed') return;
    expect(verifySignedEvent(parseWire(auth.eventWire))).toMatchObject({ kind: 24242, pubkey: device.pubkey,
      tags: [['t', 'delete'], ['x', hash], ['server', 'media.one.example'], ['expiration', String(NOW + 300)]] });
    expect(await h.q.complete(entry!, M1, { kind: 'accepted' })).toBe('applied');
    expect((await h.q.read()).entries).toEqual([]);
  });

  it('drops a stored deletion that this device did not sign', async () => {
    const event = finalizeEvent({ kind: 5, created_at: NOW, content: '', tags: [['e', hex(1)], ['k', '4460']] }, other.secretKey);
    const name = `${REMOVAL_PREFIX}nip09:${event.id}`, value = JSON.stringify({ v: 1, wire: wireJson(event), at: NOW, relays: {} });
    expect(parseRemoval(name, value, other.pubkey)).toMatchObject({ kind: 'event', id: event.id });
    expect(parseRemoval(name, value, device.pubkey)).toBeNull();
    const h = queue();
    await h.store.commit({ meta: { [name]: value } });
    expect((await h.q.read()).entries).toEqual([]);
    expect((await h.store.metaNames(REMOVAL_PREFIX, 8)).names).toEqual([]);
  });
});

describe('a request with no valid target waits (spec 05 §7: it never counts as done)', () => {
  const invalid = (role: 'relay' | 'media', reason: string): OutboxConfiguration => ({ ...mode2(), invalid: [{ role, raw: '', reason }] });
  it.each([
    ['a relay address the codec refuses', invalid('relay', 'invalid-endpoint-codec')],
    ['a media policy that failed (both roles invalid)', { ...mode2(), invalid: [{ role: 'relay' as const, raw: '', reason: 'media-policy-error' }, { role: 'media' as const, raw: '', reason: 'media-policy-error' }] }],
  ])('keeps a NIP-09 deletion while %s, and sends it once the configuration is valid again', async (_, broken) => {
    const h = queue(broken);
    await h.store.commit({ meta: removalRequests({ erased: [erased(hex(1), device.pubkey)], outbox: [], device, now: NOW }) });
    expect((await h.q.read()).entries).toHaveLength(1);
    expect((await h.store.metaNames(REMOVAL_PREFIX, 8)).names).toHaveLength(1);
    h.setConfiguration(mode2());
    const [entry] = (await h.q.read()).entries;
    expect(removalTargets(entry!, mode2())).toEqual([R1, R2]);
  });
  it.each([
    ['media marked invalid', { ...mode2(), invalid: [{ role: 'media' as const, raw: 'http://x', reason: 'invalid-media' }] }],
    ['a media policy that failed', { ...mode2(), invalid: [{ role: 'relay' as const, raw: '', reason: 'media-policy-error' }, { role: 'media' as const, raw: '', reason: 'media-policy-error' }] }],
    ['none of the servers that took the upload still configured', mode2([R1, R2], [M2])],
  ])('keeps a Blossom delete while %s, until the 30 days are up', async (_, config) => {
    const h = queue(config), hash = 'aa'.repeat(32);
    await h.store.commit({ meta: removalRequests({ erased: [erased(hash, null, 'blob')], outbox: [blobRow(hash, { [M1]: ok })], device, now: NOW }) });
    expect((await h.q.read()).entries.map((entry) => entry.kind)).toEqual(['blob']);
    h.clock.now = NOW + REMOVAL_KEEP_SECONDS - 1;
    expect((await h.q.read()).entries.map((entry) => entry.kind)).toEqual(['blob']);
    h.clock.now = NOW + REMOVAL_KEEP_SECONDS;
    expect((await h.q.read()).entries).toEqual([]);
    expect((await h.store.metaNames(REMOVAL_PREFIX, 8)).names).toEqual([]);
  });
});

describe('the relays a storage change left (spec 05 §1, §7)', () => {
  const OLD = 'wss://old.example';
  const withOld = (): OutboxConfiguration => ({ ...mode2(), previous: [target(OLD)], transitions: [{ record: hex(9), relays: [OLD] }] });
  it('a NIP-09 deletion goes to them too while they are in repair; a blob delete never does', async () => {
    const h = queue(withOld()), hash = 'aa'.repeat(32);
    await h.store.commit({ meta: removalRequests({ erased: [erased(hex(1), device.pubkey), erased(hash, null, 'blob')], outbox: [blobRow(hash, { [M1]: ok })], device, now: NOW }) });
    const entries = (await h.q.read()).entries, event = entries.find((entry) => entry.kind === 'event')!, blob = entries.find((entry) => entry.kind === 'blob')!;
    expect(removalTargets(event, withOld())).toEqual([R1, R2, OLD]);
    expect(removalTargets(blob, withOld())).toEqual([M1]);
    expect(await h.q.complete(event, R1, { kind: 'accepted' })).toBe('applied');
    expect(await h.q.complete(event, R2, { kind: 'accepted' })).toBe('applied');
    // The old relay is one of this request's own targets: the request waits for its answer.
    expect((await h.q.read()).entries.map((entry) => entry.kind).sort()).toEqual(['blob', 'event']);
    expect(await h.q.complete(event, OLD, { kind: 'accepted' })).toBe('applied');
    expect((await h.q.read()).entries.map((entry) => entry.kind)).toEqual(['blob']);
  });
  it('once the 30 days of repair are over, the request is judged on the family relays alone', async () => {
    const h = queue(withOld());
    await h.store.commit({ meta: removalRequests({ erased: [erased(hex(1), device.pubkey)], outbox: [], device, now: NOW }) });
    const [event] = (await h.q.read()).entries;
    await h.q.complete(event!, R1, { kind: 'accepted' });
    await h.q.complete(event!, R2, { kind: 'refused', note: 'no' });
    expect((await h.q.read()).entries).toHaveLength(1);
    expect(await h.q.complete(event!, 'wss://stranger.example', { kind: 'accepted' })).toBe('ignored');
    h.setConfiguration(mode2());
    expect(await h.q.complete(event!, OLD, { kind: 'accepted' })).toBe('ignored');
    expect((await h.q.read()).entries).toEqual([]);
  });
});
