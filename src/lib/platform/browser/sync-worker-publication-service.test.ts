import { expect, it, vi } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { wireJson } from '../../core/events/wire';
import { createSyncWorkerService } from './sync-worker-service';
import { parseHostSyncMessage, parseWorkerSyncMessage } from './sync-worker-protocol';

const scope = { protocol: 5 as const, instance: 'ab'.repeat(16), revision: 'record-1', build: 'fixture-build' };
const endpoint = 'wss://relay.fixture.example';
function publish() {
  const s = scenario(); s.standardFamily(); const event = s.events[0]!;
  return { type: 'publish-owned', scope, request: 'owned-1', endpoint, eventId: event.id, wire: wireJson(event) };
}

it('captures a closed private fact publication and a distinct physical terminal', () => {
  const input = publish();
  expect(parseHostSyncMessage(input)).toEqual(input);
  expect(parseWorkerSyncMessage({ type: 'publication-settled', scope, request: input.request })).toEqual({ type: 'publication-settled', scope, request: input.request });
});

it('dispatches through the binding-owned operation without substituting logical send', async () => {
  const beginSend = vi.fn(() => ({ result: Promise.resolve({ kind: 'accepted' as const }), settled: Promise.resolve() }));
  const send = vi.fn(async () => ({ kind: 'accepted' as const })), post = vi.fn();
  const binding = { beginSend, send, pause() {}, async close() {}, subscribeConnection: () => () => {} };
  const service = createSyncWorkerService({ build: scope.build, post, binding: () => binding });
  service.receive({ type: 'init', scope, relays: [endpoint], media: [] }); service.receive(publish());
  for (let i = 0; i < 20; i++) await Promise.resolve();
  expect(beginSend).toHaveBeenCalledOnce(); expect(send).not.toHaveBeenCalled();
  expect(post.mock.calls.map(([message]) => message.type)).toEqual(['ready', 'publication-result', 'publication-settled']);
  expect(post.mock.calls[1]![0]).toEqual({ type: 'publication-result', scope, request: 'owned-1', outcome: { kind: 'accepted' } });
  await service.close();
});

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (cause: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const flush = async () => { for (let i = 0; i < 25; i++) await Promise.resolve(); };
function harness() {
  const result = deferred<{ kind: 'accepted' }>(), settled = deferred<void>();
  const beginSend = vi.fn(() => ({ result: result.promise, settled: settled.promise }));
  const post = vi.fn(), send = vi.fn(async () => ({ kind: 'accepted' as const }));
  let authenticate!: Parameters<Parameters<typeof createSyncWorkerService>[0]['binding']>[0]['authenticate'];
  const binding = { beginSend, send, pause() {}, close: vi.fn(async () => {}), subscribeConnection: () => () => {} };
  const service = createSyncWorkerService({ build: scope.build, post, binding: input => { authenticate = input.authenticate; return binding; } });
  service.receive({ type: 'init', scope, relays: [endpoint, ...[2, 3, 4, 5].map(n => `wss://relay${n}.fixture.example`)], media: [] });
  const start = (request = 'owned-1', target = endpoint) => service.receive({ ...publish(), request, endpoint: target });
  const messages = (type: string) => post.mock.calls.map(([m]) => m).filter(m => m.type === type);
  return { result, settled, beginSend, send, binding, service, start, messages, authenticate: (signal = new AbortController().signal) => authenticate({ endpoint, challenge: 'actual-challenge' }, signal) };
}

it('keeps endpoint admission after logical success until the actual owned terminal', async () => {
  const h = harness(); h.start(); h.result.resolve({ kind: 'accepted' }); await flush();
  expect(h.messages('publication-result')[0]).toMatchObject({ outcome: { kind: 'accepted' } });
  expect(h.messages('publication-settled')).toHaveLength(0);
  h.start('busy'); expect(h.beginSend).toHaveBeenCalledOnce();
  h.settled.resolve(); await flush(); h.start('fresh'); expect(h.beginSend).toHaveBeenCalledTimes(2); await h.service.close();
});

it('cancels logical AUTH immediately but retains actual publication and drops late acceptance', async () => {
  const h = harness(); h.start(); const auth = h.authenticate();
  h.service.receive({ type: 'cancel', scope, request: 'owned-1' });
  expect(await auth).toEqual({ kind: 'unavailable', reason: 'cancelled' });
  expect(h.beginSend.mock.calls[0]).toBeDefined();
  expect(h.messages('publication-result')[0]).toMatchObject({ outcome: { kind: 'unavailable', reason: 'cancelled' } });
  h.start('busy'); expect(h.beginSend).toHaveBeenCalledOnce();
  h.result.resolve({ kind: 'accepted' }); await flush(); expect(h.messages('publication-result').filter(m => m.request === 'owned-1')).toHaveLength(1);
  expect(h.messages('publication-settled').filter(m => m.request === 'owned-1')).toHaveLength(0);
  h.settled.resolve(); await flush(); expect(h.messages('publication-settled').filter(m => m.request === 'owned-1')).toHaveLength(1); await h.service.close();
});

it.each([false, null, Error('private cleanup')])('quarantines physical rejection %s without serializing its cause', async cause => {
  const h = harness(); h.start(); h.settled.reject(cause); await flush();
  expect(h.messages('publication-retirement-failed')).toEqual([{ type: 'publication-retirement-failed', scope, request: 'owned-1' }]);
  // Spec 05 §6: no relay answered, so no result goes with the failure; the host would take one for a relay's answer.
  expect(h.messages('publication-result').filter(m => m.request === 'owned-1')).toEqual([]);
  h.start('busy'); h.result.resolve({ kind: 'accepted' }); await flush();
  expect(h.messages('publication-result').filter(m => m.request === 'owned-1')).toEqual([]);
  expect(h.beginSend).toHaveBeenCalledOnce(); expect(h.messages('publication-settled').some(m => m.request === 'owned-1')).toBe(false); await h.service.close();
});

it('shares the unchanged four-event limit and endpoint exclusion with ordinary publication', async () => {
  const h = harness(); h.start();
  h.service.receive({ ...publish(), type: 'publish', request: 'ordinary-same' }); expect(h.send).not.toHaveBeenCalled();
  for (const n of [2, 3, 4, 5]) h.start(`owned-${n}`, `wss://relay${n}.fixture.example`);
  expect(h.beginSend).toHaveBeenCalledTimes(4); await h.service.close(); h.result.resolve({ kind: 'accepted' }); h.settled.resolve();
});

it('refuses generic kind1059 and noncanonical or unconfigured inputs on both publication routes', async () => {
  const h = harness(), s = scenario(); s.standardFamily(); const input = publish();
  const wrap = s.fx.signAs('mum', { kind: 1059, created_at: 1800000000, tags: [], content: 'synthetic sealed envelope' });
  for (const type of ['publish', 'publish-owned']) for (const bad of [
    { ...input, eventId: wrap.id, wire: wireJson(wrap) },
    { ...input, endpoint: 'wss://foreign.fixture.example' }, { ...input, wire: ' ' + input.wire },
    { ...input, eventId: '00'.repeat(32) },
  ]) h.service.receive({ ...bad, type });
  expect(h.beginSend).not.toHaveBeenCalled(); expect(h.send).not.toHaveBeenCalled(); await h.service.close();
});

it('refuses a missing owned method without falling back to logical send', async () => {
  const h = harness(); Object.defineProperty(h.binding, 'beginSend', { value: undefined }); h.start(); await flush();
  expect(h.send).not.toHaveBeenCalled(); expect(h.messages('publication-result')[0]).toMatchObject({ outcome: { kind: 'error', code: 'protocol' } });
  // No provider was entered, so the rejected operation itself has no remaining work.
  expect(h.messages('publication-settled')).toHaveLength(1); await h.service.close();
});

it('revokes before callback-bearing method lookup can cancel and does not dispatch afterwards', async () => {
  const h = harness(), actual = h.beginSend;
  Object.defineProperty(h.binding, 'beginSend', { get() { h.service.receive({ type: 'cancel', scope, request: 'owned-1' }); return actual; } });
  h.start(); await flush(); expect(actual).not.toHaveBeenCalled();
  expect(h.messages('publication-result')[0]).toMatchObject({ outcome: { kind: 'unavailable', reason: 'cancelled' } });
  expect(h.messages('publication-settled')).toHaveLength(1); await h.service.close();
});

it('adopts a factory handle returned after reentrant cancellation and waits for it', async () => {
  const h = harness(); h.beginSend.mockImplementation(() => {
    h.service.receive({ type: 'cancel', scope, request: 'owned-1' }); return { result: h.result.promise, settled: h.settled.promise };
  });
  h.start(); await flush(); h.start('busy'); expect(h.beginSend).toHaveBeenCalledOnce();
  expect(h.messages('publication-settled').some(m => m.request === 'owned-1')).toBe(false);
  h.result.resolve({ kind: 'accepted' }); h.settled.resolve(); await flush();
  expect(h.messages('publication-result')[0]).toMatchObject({ outcome: { kind: 'unavailable' } });
  expect(h.messages('publication-settled').some(m => m.request === 'owned-1')).toBe(true); await h.service.close();
});

it.each(['throw', 'missing-terminal'] as const)('retains uncertain %s construction and never substitutes a result', async mode => {
  const h = harness(); h.beginSend.mockImplementation(() => {
    if (mode === 'throw') throw false;
    return { result: Promise.resolve({ kind: 'accepted' as const }), settled: undefined as unknown as Promise<void> };
  });
  h.start(); await flush(); h.start('busy'); expect(h.beginSend).toHaveBeenCalledOnce();
  expect(h.messages('publication-retirement-failed')).toHaveLength(1); expect(h.messages('publication-settled').some(m => m.request === 'owned-1')).toBe(false); await h.service.close();
});

it('suppresses obsolete scopes, duplicate requests, late AUTH and post-close terminals', async () => {
  const h = harness(); h.start(); h.start(); h.service.receive({ ...publish(), scope: { ...scope, instance: 'cd'.repeat(16) }, request: 'foreign' });
  expect(h.beginSend).toHaveBeenCalledOnce(); await h.service.close();
  const count = h.messages('publication-result').length + h.messages('publication-settled').length;
  expect(await h.authenticate()).toEqual({ kind: 'unavailable', reason: 'cancelled' });
  h.result.resolve({ kind: 'accepted' }); h.settled.resolve(); await flush();
  expect(h.messages('publication-result').length + h.messages('publication-settled').length).toBe(count); expect(h.binding.close).toHaveBeenCalledOnce();
});

it('rejects extra fields and stale protocol versions at both private IPC boundaries', () => {
  const input = publish();
  for (const bad of [{ ...input, role: 'identity' }, { ...input, scope: { ...scope, protocol: 4 } }, { ...input, request: 'bad/id' }]) expect(parseHostSyncMessage(bad)).toBeNull();
  for (const type of ['publication-result', 'publication-settled', 'publication-retirement-failed']) {
    const message = { type, scope, request: 'owned-1', ...(type === 'publication-result' ? { outcome: { kind: 'accepted' } } : {}) };
    expect(parseWorkerSyncMessage(message)).toEqual(message);
    expect(parseWorkerSyncMessage({ ...message, cause: null })).toBeNull();
    expect(parseWorkerSyncMessage({ ...message, scope: { ...scope, protocol: 4 } })).toBeNull();
  }
});
