import { IDBKeyRange } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { nativeSourceFixture } from '../../../../test/fixtures/device-setup-native-source';
import { shell } from './shell.svelte';
const navigation = vi.hoisted(() => ({ run: async (_href: string): Promise<void> => {} }));
vi.mock('$app/navigation', () => ({ goto: (href: string) => navigation.run(href) }));
const cleanup: (() => void | Promise<void>)[] = [], unblock: (() => void)[] = [];
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
const outcome = <T>(promise: Promise<T>) => promise.then(value => ({ value }), error => ({ error }));
class Channel extends EventTarget { onmessage: ((event: MessageEvent) => void) | null = null; postMessage() {} close() {} }
afterEach(async () => {
  for (const release of unblock.splice(0)) release(); shell.stop();
  await (Reflect.get(shell, 'retiring') as Promise<void> | null)?.catch(() => {});
  vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); navigation.run = async () => {};
});
async function fixture() {
  const h = await nativeSourceFixture(cleanup); vi.stubGlobal('indexedDB', h.factory); vi.stubGlobal('IDBKeyRange', IDBKeyRange); vi.stubGlobal('BroadcastChannel', Channel); vi.spyOn(Date, 'now').mockReturnValue(h.clock.nowSeconds() * 1000);
  const nativeLocks = { request(name: string, options: unknown, callback?: unknown) {
    const run = (typeof options === 'function' ? options : callback) as (lock: Lock | null) => Promise<unknown>, lock = { name, mode: 'exclusive' } as Lock;
    if (typeof options === 'function') return h.locks.withLock(name, () => run(lock));
    return (async () => { const held = await h.locks.tryHold(name); if (!held) return run(null); try { return await run(lock); } finally { await held.release(); } })();
  } } as unknown as LockManager;
  const win = Object.assign(new EventTarget(), { indexedDB: h.factory, localStorage: h.ports.strings, AbortSignal, BroadcastChannel: Channel, setTimeout, clearTimeout,
    navigator: { locks: nativeLocks, onLine: false, userAgent: 'source-shell-test', storage: { persist: async () => false } }, document: Object.assign(new EventTarget(), { visibilityState: 'visible' }), location: { hostname: 'fathom.test', origin: 'https://fathom.test' } }) as unknown as Window & typeof globalThis;
  vi.stubGlobal('window', win); const send = vi.fn(async () => {}), composition = { deviceSetupSourceTransport: { send } };
  await shell.start(composition); if (!shell.snap.session) throw Error('actual Shell source session'); await shell.snap.session.ready();
  return { ...h, send, composition };
}
async function prepare() {
  await shell.startDeviceSetupSource(); const owner = shell.privateSetup;
  if (owner?.kind !== 'source' || !owner.value) throw Error('actual Shell source owner');
  const result = await owner.value.inspect(); if (result.kind !== 'preparations' || result.items.length !== 1) throw Error('actual Shell source discovery');
  if (owner.value.select(result.items[0]!).kind !== 'selected') throw Error('actual Shell source selection');
  const staged = await owner.value.stage(); if (staged.kind !== 'staged' || staged.pending) throw Error('actual Shell preparation');
  return owner;
}
it('actual Shell old finishing navigation cannot leave a stale marker that blocks a new source handoff after restart', async () => {
  const h = await fixture(), entered = deferred(), release = deferred(); unblock.push(release.resolve);
  await shell.startDeviceSetupSource(); const original = shell.privateSetup; if (original?.kind !== 'source') throw Error('original Shell source');
  navigation.run = async () => { entered.resolve(); await release.promise; };
  const finishing = shell.finishDeviceSetup(original.entry); await entered.promise;
  shell.stop(); await shell.start(h.composition); if (!shell.snap.session) throw Error('restarted actual Shell source'); await shell.snap.session.ready();
  const current = await prepare(); release.resolve(); await finishing;
  expect(Reflect.get(shell, 'finishingSetup')).toBeNull();
  await shell.transferDeviceSetupSource(current.entry); const delivery = shell.privateSetup;
  expect(delivery?.kind).toBe('source-transfer'); if (delivery?.kind !== 'source-transfer' || !delivery.value) throw Error('current delivery did not open');
  expect(await outcome(delivery.value.send())).toMatchObject({ value: { kind: 'finished', delivery: 'unverified', fact: h.bound.fact } }); expect(h.send).toHaveBeenCalledOnce();
});
it('actual Shell repeats source delivery through a new ordinary Core with the same native profile', async () => {
  const h = await fixture(), first = shell.snap.session!.fathom(), source = await prepare();
  await shell.transferDeviceSetupSource(source.entry); const one = shell.privateSetup; if (one?.kind !== 'source-transfer' || !one.value) throw Error('first Shell delivery');
  expect(await one.value.send()).toMatchObject({ kind: 'finished' }); await shell.finishDeviceSetup(one.entry);
  expect(shell.privateSetup).toBeNull(); expect(shell.setupMode).toBe('ordinary'); expect(shell.snap.session?.profile.id).toBe(h.context.profile); expect(shell.snap.session?.fathom()).not.toBe(first);
  const next = await prepare(); await shell.transferDeviceSetupSource(next.entry); const two = shell.privateSetup;
  expect(two?.kind).toBe('source-transfer'); if (two?.kind !== 'source-transfer' || !two.value) throw Error('second Shell delivery');
  expect(await two.value.send()).toMatchObject({ kind: 'finished' }); expect(h.send).toHaveBeenCalledTimes(2);
});
