import { expect, it, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { scenario } from '../../../../test/fixtures/scenario';
import { wireJson } from '../../core/events/wire';
import { createSyncWorkerService } from './sync-worker-service';
import { parseHostSyncMessage } from './sync-worker-protocol';
import { EVENT_PUBLISH_MAX_BYTES } from '../../core/sync/publish-limit';
import { RECORD_OUTER_MAX_BYTES } from '../../core/sync/record-wrap';

// Spec 05 §6: identity-addressed gift wraps go on a separate unauthenticated connection; device-addressed wraps on the device connection.
const scope = { protocol: 5 as const, instance: 'cd'.repeat(16), revision: 'record-1', build: 'fixture-build' };
const endpoint = 'wss://relay.fixture.example';
const flush = async () => { for (let i = 0; i < 25; i++) await Promise.resolve(); };
function wrap(tags: string[][] = [['p', getPublicKey(generateSecretKey())]]) {
  const event = finalizeEvent({ kind: 1059, created_at: 1_700_000_000, tags, content: 'ciphertext' }, generateSecretKey());
  return { eventId: event.id, wire: wireJson(event) };
}
function fact() { const s = scenario(); s.standardFamily(); const event = s.events[0]!; return { eventId: event.id, wire: wireJson(event) }; }
function harness(outcome: unknown = { kind: 'accepted' }) {
  const beginSend = vi.fn(() => ({ result: Promise.resolve({ kind: 'accepted' as const }), settled: Promise.resolve() }));
  const beginIdentityPublication = vi.fn((_input: unknown, _signal: AbortSignal, ..._rest: unknown[]) => ({ result: Promise.resolve(outcome), settled: Promise.resolve() }));
  const post = vi.fn(), send = vi.fn(async () => ({ kind: 'accepted' as const }));
  const binding = { beginSend, beginIdentityPublication, send, pause() {}, async close() {}, subscribeConnection: () => () => {} };
  const service = createSyncWorkerService({ build: scope.build, post, binding: () => binding as never });
  service.receive({ type: 'init', scope, relays: [endpoint], media: [] });
  const results = () => post.mock.calls.map(([m]) => m).filter(m => m.type === 'publication-result' || m.type === 'result');
  return { beginSend, beginIdentityPublication, send, service, post, results };
}

it('captures the closed identity publication message', () => {
  const message = { type: 'publish-identity', scope, request: 'identity-1', endpoint, ...wrap() };
  expect(parseHostSyncMessage(message)).toEqual(message);
  expect(parseHostSyncMessage({ ...message, extra: true })).toBeNull();
});

it('takes a published event up to the one publish limit the record producer also uses, counted in UTF-8 bytes (spec 05 §5)', () => {
  expect(RECORD_OUTER_MAX_BYTES).toBe(EVENT_PUBLISH_MAX_BYTES);
  const at = (wire: string) => parseHostSyncMessage({ type: 'publish-owned', scope, request: 'size-1', endpoint, eventId: 'ab'.repeat(32), wire });
  expect(at('x'.repeat(EVENT_PUBLISH_MAX_BYTES))).not.toBeNull();
  expect(at('x'.repeat(EVENT_PUBLISH_MAX_BYTES + 1))).toBeNull();
  expect(at('é'.repeat(EVENT_PUBLISH_MAX_BYTES / 2 + 1))).toBeNull();
});

it('publishes an identity-addressed wrap on the identity role only, with no AUTH callback', async () => {
  const h = harness();
  h.service.receive({ type: 'publish-identity', scope, request: 'identity-1', endpoint, ...wrap() }); await flush();
  expect(h.beginSend).not.toHaveBeenCalled(); expect(h.send).not.toHaveBeenCalled();
  expect(h.beginIdentityPublication).toHaveBeenCalledOnce();
  expect(h.beginIdentityPublication.mock.calls[0]!.length).toBe(2);
  expect(h.results()).toEqual([{ type: 'publication-result', scope, request: 'identity-1', outcome: { kind: 'accepted' } }]);
  await h.service.close();
});

it('reports a relay that demands AUTH on the identity socket as authorization-unavailable (not sent)', async () => {
  const h = harness({ kind: 'unavailable', reason: 'authentication-required' });
  h.service.receive({ type: 'publish-identity', scope, request: 'identity-1', endpoint, ...wrap() }); await flush();
  expect(h.results()[0]).toMatchObject({ outcome: { kind: 'unavailable', reason: 'authorization-unavailable' } });
  await h.service.close();
});

it('takes a device-addressed wrap on the owned device publication', async () => {
  const h = harness();
  h.service.receive({ type: 'publish-owned', scope, request: 'device-1', endpoint, ...wrap() }); await flush();
  expect(h.beginSend).toHaveBeenCalledOnce(); expect(h.beginIdentityPublication).not.toHaveBeenCalled();
  expect(h.results()[0]).toMatchObject({ outcome: { kind: 'accepted' } });
  await h.service.close();
});

it.each([
  ['a fact on the identity role', 'publish-identity', fact],
  ['a wrap with two recipients', 'publish-identity', () => wrap([['p', 'a'.repeat(64)], ['p', 'b'.repeat(64)]])],
  ['a wrap with an extra tag', 'publish-owned', () => wrap([['p', 'a'.repeat(64)], ['e', 'b'.repeat(64)]])],
  ['a wrap on the legacy unowned publish', 'publish', () => wrap()],
])('refuses %s', async (_name, type, payload) => {
  const h = harness();
  h.service.receive({ type, scope, request: 'refused-1', endpoint, ...payload() }); await flush();
  expect(h.beginSend).not.toHaveBeenCalled(); expect(h.beginIdentityPublication).not.toHaveBeenCalled(); expect(h.send).not.toHaveBeenCalled();
  expect(h.results()[0]).toMatchObject({ outcome: { kind: 'error', code: 'protocol' } });
  await h.service.close();
});

// Spec 05 §6: wraps addressed to a person's identity are read on the same unauthenticated identity role, never authenticated.
const identityFilter = { kinds: [1059], '#p': ['c'.repeat(64)], limit: 32, since: 0 };
function readHarness(withIdentity = true) {
  const identityQuery = vi.fn((_query: unknown, _callbacks: Record<string, unknown>, _signal: AbortSignal) => ({
    result: Promise.resolve({ stop: { kind: 'eose', hints: { finish: true, more: false, auth: false } }, receivedEvents: 0, receivedBytes: 0, deliveredEvents: 0, relayComplete: 'unverified' }),
    settled: Promise.resolve(), cancel() {} }));
  const query = vi.fn(), post = vi.fn();
  const binding = { ...(withIdentity ? { identityQuery } : {}), query, send: vi.fn(), pause() {}, async close() {}, subscribeConnection: () => () => {} };
  const service = createSyncWorkerService({ build: scope.build, post, binding: () => binding as never });
  service.receive({ type: 'init', scope, relays: [endpoint], media: [] });
  const results = () => post.mock.calls.map(([m]) => m).filter(m => m.type === 'query-result');
  return { identityQuery, query, service, post, results };
}

it('captures the closed identity read message: a wrap filter only', () => {
  const message = { type: 'identity-query-start', scope, request: 'inbox-1', endpoint, filter: identityFilter };
  expect(parseHostSyncMessage(message)).toEqual(message);
  expect(parseHostSyncMessage({ ...message, extra: true })).toBeNull();
  expect(parseHostSyncMessage({ ...message, filter: { kinds: [4460], authors: ['a'.repeat(64)], '#v': ['b'.repeat(32)], limit: 8 } })).toBeNull();
});

it('reads identity-addressed wraps on the identity role with no AUTH callback', async () => {
  const h = readHarness();
  h.service.receive({ type: 'identity-query-start', scope, request: 'inbox-1', endpoint, filter: identityFilter }); await flush();
  expect(h.query).not.toHaveBeenCalled(); expect(h.identityQuery).toHaveBeenCalledOnce();
  expect(Object.keys(h.identityQuery.mock.calls[0]![1])).toEqual(['batch']);
  expect(h.results()[0]).toMatchObject({ result: { stop: { kind: 'eose' } } });
  await h.service.close();
});

it('refuses an identity read when the binding has no identity role, never falling back to the device query', async () => {
  const h = readHarness(false);
  h.service.receive({ type: 'identity-query-start', scope, request: 'inbox-1', endpoint, filter: identityFilter }); await flush();
  expect(h.query).not.toHaveBeenCalled();
  expect(h.results()[0]).toMatchObject({ result: { stop: { kind: 'unavailable', reason: 'busy' } } });
  await h.service.close();
});

it('takes `ids` (the comparison\'s missing wraps, 1 to 128 distinct) on an identity read only, never on a device read or live subscription', () => {
  const ids = ['ab'.repeat(32), 'cd'.repeat(32)];
  const read = { type: 'identity-query-start', scope, request: 'inbox-2', endpoint, filter: { ...identityFilter, ids } };
  expect(parseHostSyncMessage(read)).toEqual(read);
  expect(parseHostSyncMessage({ ...read, filter: { ...identityFilter, ids: [] } })).toBeNull();
  expect(parseHostSyncMessage({ ...read, filter: { ...identityFilter, ids: [ids[0], ids[0]] } })).toBeNull();
  expect(parseHostSyncMessage({ ...read, filter: { ...identityFilter, ids: Array.from({ length: 129 }, (_, i) => i.toString(16).padStart(64, '0')) } })).toBeNull();
  for (const type of ['query-start', 'live-start']) expect(parseHostSyncMessage({ ...read, type })).toBeNull();
});

it('captures the identity comparison message with the windowless identity scope only, and the device comparison with the fact scope only', () => {
  const initial = '6100000200';
  const identity = { type: 'identity-neg-start', scope, request: 'inbox-neg-1', endpoint, filter: { kinds: [1059], '#p': ['c'.repeat(64)] }, initial };
  expect(parseHostSyncMessage(identity)).toEqual(identity);
  expect(parseHostSyncMessage({ ...identity, filter: { ...identity.filter, since: 1 } })).toBeNull();
  expect(parseHostSyncMessage({ ...identity, filter: { ...identity.filter, limit: 8 } })).toBeNull();
  expect(parseHostSyncMessage({ ...identity, type: 'neg-start' })).toBeNull();
  const facts = { kinds: [4460], authors: ['a'.repeat(64)], '#v': ['b'.repeat(32)] };
  expect(parseHostSyncMessage({ ...identity, filter: facts })).toBeNull();
  expect(parseHostSyncMessage({ ...identity, type: 'neg-start', filter: facts })).not.toBeNull();
});

it('runs an identity comparison on the identity role with no AUTH callback', async () => {
  const identityNegentropy = vi.fn((_scope: unknown, _initial: Uint8Array, _callbacks: Record<string, unknown>, _signal: AbortSignal) => ({
    result: Promise.resolve({ stop: { kind: 'finished', agreement: 'peer-reported' }, sentFrames: 1, receivedFrames: 1, binaryBytes: 8 }), settled: Promise.resolve(), cancel() {} }));
  const negentropy = vi.fn(), post = vi.fn();
  const binding = { identityNegentropy, negentropy, send: vi.fn(), pause() {}, async close() {}, subscribeConnection: () => () => {} };
  const service = createSyncWorkerService({ build: scope.build, post, binding: () => binding as never });
  service.receive({ type: 'init', scope, relays: [endpoint], media: [] });
  service.receive({ type: 'identity-neg-start', scope, request: 'inbox-neg-1', endpoint, filter: { kinds: [1059], '#p': ['c'.repeat(64)] }, initial: '6100000200' }); await flush();
  expect(negentropy).not.toHaveBeenCalled(); expect(identityNegentropy).toHaveBeenCalledOnce();
  expect(Object.keys(identityNegentropy.mock.calls[0]![2])).toEqual(['exchange']);
  expect(post.mock.calls.map(([m]) => m).find(m => m.type === 'neg-result')).toMatchObject({ result: { stop: { kind: 'finished' } } });
  await service.close();
});
