import { IDBKeyRange } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { nativeSourceFixture } from '../../../../test/fixtures/device-setup-native-source';
import { fakeSigner } from '../../../../test/fake-signer';
import { SESSION_KEY_NAME, SIGNER_KEY_NAME } from '../../app/key-names';
import { SIGNER_RELAYS } from '../../app/signer-relays';
import { META, utf8 } from '../../core';
import { createApp } from './root';

// A batch the signer answers while the real Root's source screen is open (02 §3): the Root takes the session's hold when the screen opens and lets go when it closes, so the answer stays signed
// in the queue (`held`) and is saved by the round that follows, with no press. The signer is a stand-in behind the runtime's `reconnectSigner` port; everything else is the real Root and session.
const boundary = vi.hoisted(() => ({ signer: null as unknown as { pubkey: string }, reconnects: 0 }));
vi.mock('../setup/signers', async original => ({ ...await original<object>(), reconnectSigner: async () => { boundary.reconnects++; return boundary.signer; } }));

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
class Channel extends EventTarget { onmessage: ((event: MessageEvent) => void) | null = null; postMessage() {} close() {} }
const until = async (cond: () => boolean | Promise<boolean>, what: string) => { for (let i = 0; i < 600; i++) { if (await cond()) return; await new Promise(next => setTimeout(next, 10)); } throw Error('never became true: ' + what); };

it('a batch answered while the source screen is open stays signed (held): nothing is saved into the chain or the last-batch time until the screen closes, then it is saved with the one sign request (02 §3)', async () => {
  const h = await nativeSourceFixture(cleanup);
  vi.stubGlobal('indexedDB', h.factory); vi.stubGlobal('IDBKeyRange', IDBKeyRange); vi.stubGlobal('BroadcastChannel', Channel); vi.stubGlobal('__SYNC_BUILD__', 'test'); vi.spyOn(Date, 'now').mockReturnValue(h.clock.nowSeconds() * 1000);
  const signer = Object.assign(fakeSigner({ key: h.s.fx.people.mum.key, clock: h.clock }), { close() {} }); boundary.signer = signer; boundary.reconnects = 0; signer.asleep();
  // The profile has a signer connection stored, as an adult's does once paired.
  if (!(await h.keys.unlockGrace())) throw Error('native grace');
  await h.keys.put(SIGNER_KEY_NAME, utf8('bunker://' + 'ab'.repeat(32) + '?relay=' + encodeURIComponent(SIGNER_RELAYS[0]!))); await h.keys.put(SESSION_KEY_NAME, utf8('7a'.repeat(32))); h.keys.lock();
  const nativeLocks = { request(name: string, options: unknown, callback?: unknown) {
    const run = (typeof options === 'function' ? options : callback) as (lock: Lock | null) => Promise<unknown>, lock = { name, mode: 'exclusive' } as Lock;
    if (typeof options === 'function') return h.locks.withLock(name, () => run(lock));
    return (async () => { const held = await h.locks.tryHold(name); if (!held) return run(null); try { return await run(lock); } finally { await held.release(); } })();
  } } as unknown as LockManager;
  const win = Object.assign(new EventTarget(), { indexedDB: h.factory, localStorage: h.ports.strings, AbortSignal, BroadcastChannel: Channel, setTimeout, clearTimeout,
    navigator: { locks: nativeLocks, onLine: true, userAgent: 'source-batch-test', storage: { persist: async () => false } }, document: Object.assign(new EventTarget(), { visibilityState: 'visible' }), location: { hostname: 'fathom.test', origin: 'https://fathom.test' } }) as unknown as Window & typeof globalThis;
  const app = await createApp(win, { deviceSetupSourceTransport: { send: async () => {} }, liveSync: false }); cleanup.push(() => app.dispose().catch(() => {}));
  const row = await app.db.profile(h.context.profile); if (!row) throw Error('source profile');
  const opened = await app.runtime.openProfile(row); if (!opened.ok) throw Error('opening: ' + opened.reason);
  const session = opened.session; await session.ready();
  await until(() => boundary.reconnects > 0, 'the session connects its signer');
  const core = session.fathom(), length = () => core.snapshot()!.ledger.chainFor(h.context.device, h.context.person).length, from = length();
  const entry = app.deviceSetup.source(); cleanup.push(() => entry.close().catch(() => {}));
  await entry.ready;
  const asking = core.requestBatch();
  await new Promise(next => setTimeout(next, 50)); signer.wake();
  expect((await asking)?.state, 'signed, and standing aside').toBe('held');
  // No code is issued here, so there is no ceremony for the save to end; that the ceremony survives is `runtime.test.ts`'s (a real `issue`).
  expect(length()).toBe(from); expect(await h.sourceStore.meta(META.lastBatchAt)).toBeNull();
  await entry.close();
  await until(async () => (await h.sourceStore.meta(META.lastBatchAt)) !== null, 'the batch is saved after the screen closes');
  await until(() => length() === from + 1, 'the snapshot has the batch'); expect(signer.count('sign_event', 4461)).toBe(1);
});
