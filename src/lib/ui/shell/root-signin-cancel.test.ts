import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fakeClock, fakeSigner } from '../../../../test/fake-signer';
import { inProcessLocks, insecureSeededRng } from '../../core/ports';
import { newDeviceKey } from '../../core/events/fact-event';
import { SIGNER_PERMS } from '../../platform/browser/signer';
import type { SignerFactory } from '../setup/signers';
import { createApp } from './root';

// Spec 01 §4 "Resuming, in detail": giving up a sign-in removes the unfinished set-up. The screen stops the attempt (its signal) and then calls the result's `cancel`, so through the real shell composition a cancel must work once the signal has ended.
const person = newDeviceKey(insecureSeededRng('root-signin-cancel-person'));
const fake = vi.hoisted(() => ({ factory: null as unknown as SignerFactory }));
vi.mock('../setup/signers', () => ({ signers: async () => fake.factory }));

class Channel extends EventTarget { onmessage: ((event: MessageEvent) => void) | null = null; postMessage() {} close() {} }
const cleanup: (() => Promise<void>)[] = [];
beforeEach(() => { vi.stubGlobal('IDBKeyRange', IDBKeyRange); vi.stubGlobal('indexedDB', new IDBFactory()); vi.stubGlobal('BroadcastChannel', Channel); });
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function app(checkAllowAlways: () => Promise<void>) {
  const clock = fakeClock(1_800_000_000_000);
  const signer = await fakeSigner({ key: person, clock }).pair({ clientPubkey: 'ab'.repeat(32), perms: [...SIGNER_PERMS] });
  const never = (): never => { throw new Error('not in this test'); };
  fake.factory = { pair: async () => ({ signer, bunkerUri: `bunker://${person.pubkey}?relay=wss%3A%2F%2Frelay.test` }), pairBunker: never, reconnect: never, checkAllowAlways } as unknown as SignerFactory;
  const inner = inProcessLocks();
  const locks = { request: (name: string, options: unknown, callback?: unknown) => {
    const run = (typeof options === 'function' ? options : callback) as (lock: Lock | null) => Promise<unknown>;
    return inner.withLock(name, () => run({ name, mode: 'exclusive' } as Lock));
  } } as unknown as LockManager;
  const values = new Map<string, string>();
  const localStorage = { getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => { values.set(k, v); }, removeItem: (k: string) => { values.delete(k); } };
  const win = Object.assign(new EventTarget(), { indexedDB, localStorage, AbortSignal, BroadcastChannel: Channel, setTimeout, clearTimeout,
    navigator: { locks, onLine: false, userAgent: 'synthetic', storage: { persist: async () => false } },
    document: Object.assign(new EventTarget(), { visibilityState: 'visible' }), location: { hostname: 'fathom.test', origin: 'https://fathom.test' } }) as unknown as Window & typeof globalThis;
  const made = await createApp(win);
  cleanup.push(async () => { made.controller.stop(); await made.dispose().catch(() => {}); });
  return made;
}
const off = (): Error => Object.assign(new Error('off'), { name: 'SignerRejected' });
const hooks = (signal: AbortSignal) => ({ onUri() {}, onChecking() {}, signal });

it('a cancel after the attempt was stopped removes the set-up ("Allow always" off)', async () => {
  const made = await app(async () => { throw off(); }), stop = new AbortController();
  const result = await made.setup.signIn({ kind: 'qr' }, hooks(stop.signal));
  if (result.ok || result.reason !== 'allow-always-off') throw new Error('expected allow-always-off');
  expect(await made.db.profiles()).toHaveLength(1);
  stop.abort();
  expect(await result.cancel()).toMatchObject({ removed: true, disconnect: { shortNpub: expect.stringMatching(/^npub1/) } });
  expect(await made.db.profiles()).toEqual([]);
});

it('a cancel after the attempt was stopped keeps the profile that was already here', async () => {
  const made = await app(async () => {}), stop = new AbortController();
  const first = await made.setup.signIn({ kind: 'qr' }, hooks(new AbortController().signal));
  if (!first.ok) throw new Error(first.reason);
  const second = await made.setup.signIn({ kind: 'qr' }, hooks(stop.signal));
  if (second.ok || second.reason !== 'already-here') throw new Error('expected already-here');
  stop.abort();
  expect(await second.cancel()).toMatchObject({ removed: true });
  expect((await made.db.profiles()).map((row) => row.id)).toEqual([first.profile.id]);
});

it('stopping a retried check that gets no answer removes the set-up without waiting for one', async () => {
  let calls = 0, answer = (): void => {};
  const made = await app(() => (++calls === 1 ? Promise.reject(off()) : new Promise<void>((resolve) => { answer = resolve; }))), stop = new AbortController();
  const result = await made.setup.signIn({ kind: 'qr' }, hooks(stop.signal));
  if (result.ok || result.reason !== 'allow-always-off') throw new Error('expected allow-always-off');
  const again = result.retry();
  await vi.waitFor(() => expect(calls).toBe(2));
  stop.abort();
  expect(await again).toEqual({ ok: false, reason: 'pairing-failed', error: 'AbortError' });
  expect(await made.db.profiles()).toEqual([]);
  answer(); // the request itself still ends on its own (the shell waits for it when it closes down); the set-up has long gone
});

it('a retry after the attempt was stopped is still refused', async () => {
  const made = await app(async () => { throw off(); }), stop = new AbortController();
  const result = await made.setup.signIn({ kind: 'qr' }, hooks(stop.signal));
  if (result.ok || result.reason !== 'allow-always-off') throw new Error('expected allow-always-off');
  stop.abort();
  expect(() => result.retry()).toThrow('cancelled');
  await result.cancel();
});
