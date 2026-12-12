import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fakeClock, fakeSigner } from '../../../../test/fake-signer';
import { inProcessLocks, insecureSeededRng } from '../../core/ports';
import { newDeviceKey } from '../../core/events/fact-event';
import { SIGNER_PERMS } from '../../platform/browser/signer';
import type { SignerFactory } from '../setup/signers';
import { createApp } from './root';

// Review R7-02, finding F1: the real shell composition (`createApp`) rebuilds the sign-in hooks it hands to the setup ports. The "Is this you?" hook must go through it, or every first NIP-55 sign-in fails closed.
const person = newDeviceKey(insecureSeededRng('root-nip55-person'));
const fake = vi.hoisted(() => ({ factory: null as unknown as SignerFactory }));
vi.mock('../setup/signers', () => ({ signers: async () => fake.factory }));

class Channel extends EventTarget { onmessage: ((event: MessageEvent) => void) | null = null; postMessage() {} close() {} }
const cleanup: (() => Promise<void>)[] = [];
beforeEach(() => { vi.stubGlobal('IDBKeyRange', IDBKeyRange); vi.stubGlobal('indexedDB', new IDBFactory()); vi.stubGlobal('BroadcastChannel', Channel); });
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function app() {
  const clock = fakeClock(1_800_000_000_000);
  const signer = await fakeSigner({ key: person, clock }).pair({ clientPubkey: 'ab'.repeat(32), perms: [...SIGNER_PERMS] });
  const never = (): never => { throw new Error('not over NIP-55'); };
  fake.factory = { pair: never, pairBunker: never, reconnect: never, checkAllowAlways: async () => {},
    nip55: { status: async () => 'ok', pair: async () => ({ signer }), connect: async () => signer } } as unknown as SignerFactory;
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
  return { made, signer };
}

it('the root hands the screen\'s question to a NIP-55 sign-in, and a yes makes the profile', async () => {
  const { made, signer } = await app();
  const confirmPerson = vi.fn(async (_person: string) => true);
  const result = await made.setup.signIn({ kind: 'nip55' }, { onUri() {}, onChecking() {}, onCheckingSilently() {}, confirmPerson });
  if (!result.ok) throw new Error(`${result.reason} ${'error' in result ? result.error : ''}`);
  expect(confirmPerson).toHaveBeenCalledExactlyOnceWith(signer.pubkey);
  expect(result.profile.person).toBe(signer.pubkey);
});

it('through the root, a no leaves no profile', async () => {
  const { made } = await app();
  const result = await made.setup.signIn({ kind: 'nip55' }, { onUri() {}, onChecking() {}, onCheckingSilently() {}, confirmPerson: async () => false });
  expect(result).toEqual({ ok: false, reason: 'pairing-failed', error: 'AbortError' });
  expect(await made.db.profiles()).toEqual([]);
});
