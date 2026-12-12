import { render } from 'svelte/server';
import { IDBKeyRange } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { nativeSourceFixture } from '../../../../test/fixtures/device-setup-native-source';
import { DEVICE_SETUP_WRAPPING_HOLDER, browserDeviceSetupGrace } from '../../platform/browser/device-setup-wrapping';
import { DeviceSetupSourceTransferHeld } from '../../app/device-setup-source-transfer';
import { createApp } from './root';
import { shell } from './shell.svelte';
import { reloadTo } from './device-setup-frame';

// After a refused key read in the source reader the transfer, and with it this page's resources, stay latched (a hold refused there is not known to be safe to forget). Back can then only
// return the same rejection, and Send only a refusal: the screens must say Reload, which does work. Everything runs through the real Shell and `createApp`; the keychain's refusal is a holder
// on the profile's strings port (the web target reads `localStorage` as the strings port, and a holder on it is what the desktop's keychain port is) that rejects at the hold, the point
// the desktop's `vaultStrings.hold` rejects at. The screens are rendered on the server (no DOM here), from the state the real controllers are left in.
const navigation = vi.hoisted(() => ({ run: async (_href: string): Promise<void> => {} }));
vi.mock('$app/navigation', () => ({ goto: (href: string) => navigation.run(href) }));
const { default: Delivery } = await import('../setup/DeviceSetupSourceDelivery.svelte');
const { default: Frame } = await import('./DeviceSetupFrame.svelte');

const cleanup: (() => void | Promise<void>)[] = [];
class Channel extends EventTarget { onmessage: ((event: MessageEvent) => void) | null = null; postMessage() {} close() {} }
afterEach(async () => {
  shell.stop(); await (Reflect.get(shell, 'retiring') as Promise<void> | null)?.catch(() => {});
  // A latched app's disposal rejects, and the next start would wait on that: a page reload starts clean, so the test does.
  Reflect.set(shell, 'retiring', null);
  vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); navigation.run = async () => {};
});
const named = (name: string): Error => Object.assign(new Error(name), { name });
const buttons = (html: string): string[] => [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]!.trim());
const text = (html: string): string => html.replace(/<!--.*?-->/g, '').replace(/&#39;|&#x27;/g, "'");
const UNLOCK = "Fathom couldn't reach this computer's keychain. Unlock it, press Reload, then start this step again.";
const PAUSED = 'Setup has paused. Press Reload, then start this step again.';
// The two tests that run a whole second app over the same disk take about 15 s alone, and past the default 30 s on a loaded machine: their own limit.
const LONG = 180_000;
const clock = { nowSeconds: () => 100 }, timers = { schedule: () => () => {} };

/** The world: a profile on disk whose key read is refused (by name) from the moment `refuse` is set. `sends` are the transport's, and each can be made to throw. */
async function world() {
  const h = await nativeSourceFixture(cleanup);
  const state = { refuse: null as string | null, sendFails: 0, sends: 0, onSend: (): void => {} };
  Object.defineProperty(h.ports.strings, DEVICE_SETUP_WRAPPING_HOLDER, { value: {
    hold: <T>(profile: string, work: (wrapping: never) => Promise<T>): Promise<T> => state.refuse ? Promise.reject(named(state.refuse))
      : work(Object.freeze({ strings: h.ports.strings, grace: browserDeviceSetupGrace(profile), durable: () => null }) as never),
  } });
  vi.stubGlobal('indexedDB', h.factory); vi.stubGlobal('IDBKeyRange', IDBKeyRange); vi.stubGlobal('BroadcastChannel', Channel); vi.spyOn(Date, 'now').mockReturnValue(h.clock.nowSeconds() * 1000);
  const nativeLocks = { request(name: string, options: unknown, callback?: unknown) {
    const run = (typeof options === 'function' ? options : callback) as (lock: Lock | null) => Promise<unknown>, lock = { name, mode: 'exclusive' } as Lock;
    if (typeof options === 'function') return h.locks.withLock(name, () => run(lock));
    return (async () => { const held = await h.locks.tryHold(name); if (!held) return run(null); try { return await run(lock); } finally { await held.release(); } })();
  } } as unknown as LockManager;
  const win = Object.assign(new EventTarget(), { indexedDB: h.factory, localStorage: h.ports.strings, AbortSignal, BroadcastChannel: Channel, setTimeout, clearTimeout,
    navigator: { locks: nativeLocks, onLine: false, userAgent: 'latched-test', storage: { persist: async () => false } }, document: Object.assign(new EventTarget(), { visibilityState: 'visible' }), location: { hostname: 'fathom.test', origin: 'https://fathom.test' } }) as unknown as Window & typeof globalThis;
  vi.stubGlobal('window', win);
  const send = vi.fn(async () => { state.sends++; state.onSend(); if (state.sendFails > 0) { state.sendFails--; throw new Error('the relay went away'); } });
  const composition = { deviceSetupSourceTransport: { send } };
  return { ...h, state, win, composition, send };
}
type World = Awaited<ReturnType<typeof world>>;
async function start(w: World) {
  await shell.start(w.composition); if (!shell.snap.session) throw Error("Shell session " + String(shell.boot) + " " + shell.snap.screen); await shell.snap.session.ready();
}
/** The existing device's set-up: the ceremony prepared, then handed to the delivery, which is returned. */
async function delivery() {
  await shell.startDeviceSetupSource(); const owner = shell.privateSetup;
  if (owner?.kind !== 'source' || !owner.value) throw Error('Shell source owner');
  const found = await owner.value.inspect(); if (found.kind !== 'preparations' || found.items.length !== 1) throw Error('source discovery');
  if (owner.value.select(found.items[0]!).kind !== 'selected') throw Error('selection');
  const staged = await owner.value.stage(); if (staged.kind !== 'staged' || staged.pending) throw Error('staging');
  await shell.transferDeviceSetupSource(owner.entry);
  const current = shell.privateSetup; if (current?.kind !== 'source-transfer' || !current.value) throw Error('Shell delivery');
  return { owner: current, controller: current.value };
}
const screen = (controller: unknown): string => text(render(Delivery, { props: { controller: controller as never, clock: clock as never, timers: timers as never } }).body);
const frame = (): string => text(render(Frame, { props: { owner: shell.privateSetup as never } }).body);
const failure = (job: Promise<unknown>) => job.then(() => null, (error: unknown) => error);

describe('the delivery after a refused key read: Reload is the way on', () => {
  for (const [label, name, sentence] of [['the keychain', 'KeychainUnavailable', UNLOCK], ['a failure that is not the keychain', 'Busy', PAUSED]] as const) {
    it(`${label}, after a dispatch: latched, no Send, no Back, Reload; Back only returns the rejection; a new app over the same disk sends again and finishes`, async () => {
      const w = await world(); await start(w);
      const { owner, controller } = await delivery();
      w.state.onSend = () => { w.state.refuse = name; };
      const error = await failure(controller.send());
      expect(error).toBeInstanceOf(DeviceSetupSourceTransferHeld);
      expect(controller.state).toMatchObject({ phase: 'held', known: { dispatched: true, settled: true, fulfilled: true }, latched: true });
      const html = screen(controller);
      expect(html).toContain(sentence); expect(html).toContain('Some data may have been sent.');
      expect(html).not.toContain('Back'); expect(html).not.toContain('could not all be sent'); expect(buttons(html)).toEqual([]);
      // The frame draws Reload where it drew Back.
      expect(buttons(frame())).toEqual(['Reload']);
      // Send, pressed anyway, is refused and sends nothing more.
      expect(await controller.send()).toEqual({ kind: 'refused', reason: 'held' }); expect(w.send).toHaveBeenCalledTimes(1);
      // Back, were it pressed, could only return the same rejection: the page is latched.
      await shell.finishDeviceSetup(owner.entry);
      expect(shell.privateSetup).toMatchObject({ failed: true, closeRejected: true });
      expect(await failure(owner.entry.close())).toMatchObject({ name });
      expect(buttons(frame())).toEqual(['Reload']); expect(frame()).toContain(PAUSED); expect(frame()).not.toContain('Back');
      // Reload: a new app over the same disk, with the key read answering again.
      shell.stop(); await (Reflect.get(shell, "retiring") as Promise<void> | null)?.catch(() => {}); w.state.refuse = null; w.state.onSend = () => {};
      const app = await createApp(w.win, w.composition); cleanup.push(() => app.dispose().catch(() => {}));
      const row = await app.db.profile(w.context.profile); if (!row) throw Error('profile');
      const opened = await app.runtime.openProfile(row); if (!opened.ok) throw Error('reopen'); await opened.session.ready();
      const entry = app.deviceSetup.source(); const source = await entry.ready;
      const found = await source.inspect(); if (found.kind !== 'preparations' || found.items.length !== 1) throw Error('discovery again');
      expect(source.select(found.items[0]!).kind).toBe('selected');
      expect(await source.stage()).toMatchObject({ kind: 'staged' }); await entry.close();
      const again = app.deviceSetup.sourceTransfer(entry); const child = await again.ready;
      expect(await child.send()).toMatchObject({ kind: 'finished' }); expect(w.send).toHaveBeenCalledTimes(2);
      await again.close(); expect(app.deviceSetup.mode()).toBe('ordinary');
    }, LONG);
  }
  for (const [label, dispatch] of [['after a dispatch', true], ['with nothing dispatched', false]] as const) {
    it(`a latched delivery that is then closed (hidden past the limit ends it so) ${label}: still the Reload words, never "Press Back" or "This transfer is closed"`, async () => {
      const w = await world(); await start(w);
      const { controller } = await delivery();
      if (dispatch) w.state.onSend = () => { w.state.refuse = 'KeychainUnavailable'; }; else w.state.refuse = 'KeychainUnavailable';
      await failure(controller.send());
      await failure(controller.close());
      expect(['closing', 'closed']).toContain(controller.state.phase); expect(controller.state.latched).toBe(true);
      const html = screen(controller);
      expect(html).toContain(UNLOCK); expect(html).not.toContain('Press Back'); expect(html).not.toContain('This transfer is closed'); expect(buttons(html)).toEqual([]);
      if (dispatch) expect(html).toContain('Some data may have been sent.'); else expect(html).not.toContain('Some data may have been sent');
      expect(buttons(frame())).toEqual(['Reload']);
    });
  }
  it('the keychain, with nothing dispatched: latched, the same words and Reload, and no "may have been sent"', async () => {
    const w = await world(); await start(w);
    const { controller } = await delivery();
    w.state.refuse = 'KeychainUnavailable';
    expect(await failure(controller.send())).toBeInstanceOf(DeviceSetupSourceTransferHeld);
    expect(controller.state).toMatchObject({ phase: 'held', known: { dispatched: false }, latched: true }); expect(w.send).not.toHaveBeenCalled();
    const html = screen(controller);
    expect(html).toContain(UNLOCK); expect(html).not.toContain('Some data may have been sent'); expect(html).not.toContain('Back'); expect(buttons(html)).toEqual([]);
    expect(buttons(frame())).toEqual(['Reload']);
  });
  it('a failure outside the key read keeps the general words and Send, the frame keeps Back, and Send works', async () => {
    const w = await world(); await start(w);
    const { controller } = await delivery();
    w.state.sendFails = 1;
    expect(await failure(controller.send())).toBeInstanceOf(DeviceSetupSourceTransferHeld);
    expect(controller.state).toMatchObject({ phase: 'held', known: { dispatched: true }, latched: false });
    const html = screen(controller);
    expect(html).toContain('The setup data could not all be sent. Press Send setup data to try again.'); expect(buttons(html)).toEqual(['Send setup data']);
    expect(html).not.toContain('Reload'); expect(buttons(frame())).toEqual(['Back']);
    expect(await controller.send()).toMatchObject({ kind: 'finished' }); expect(w.send).toHaveBeenCalledTimes(2);
  });
});

describe('the frame\'s failed screen', () => {
  it('a close that rejected: the second sentence, Reload, no Back', async () => {
    const w = await world(); await start(w);
    const { owner, controller } = await delivery();
    w.state.refuse = 'KeychainUnavailable'; await failure(controller.send());
    await shell.finishDeviceSetup(owner.entry);
    expect(shell.privateSetup).toMatchObject({ failed: true, closeRejected: true });
    const html = frame();
    expect(html).toContain(PAUSED); expect(html).not.toContain('Nothing is lost'); expect(buttons(html)).toEqual(['Reload']);
  });
  it('a close that was fine but the step after it failed: today\'s words, Reload and Back, and Back then works', async () => {
    const w = await world(); await start(w);
    await shell.startDeviceSetupSource(); const owner = shell.privateSetup; if (owner?.kind !== 'source') throw Error('source owner');
    navigation.run = async () => { throw new Error('navigation failed'); };
    await shell.finishDeviceSetup(owner.entry);
    expect(shell.privateSetup).toMatchObject({ failed: true, closeRejected: false });
    const html = frame();
    expect(html).toContain('Setup has paused. Nothing is lost. Press Back, then start this step again.'); expect(buttons(html)).toEqual(['Reload', 'Back']);
    navigation.run = async () => {};
    await shell.finishDeviceSetup(owner.entry); expect(shell.privateSetup).toBeNull();
  });
  it('an entry whose set-up could not be made ready: Back can only return the same rejection, so the same screen', async () => {
    const w = await world(); await start(w);
    // No profile is open, so the ceremony has nothing to prepare.
    await shell.snap.session!.close();
    await shell.startDeviceSetupSource();
    expect(shell.privateSetup).toMatchObject({ kind: 'source', failed: true, closeRejected: true });
    const html = frame(); expect(html).toContain(PAUSED); expect(buttons(html)).toEqual(['Reload']);
    const back = await failure(shell.privateSetup!.entry.close()); expect(back).not.toBeNull();
  });
});

describe('where the frame\'s Reload loads', () => {
  const owner = (kind: string, value: unknown, extra: object = {}) => ({ kind, failed: false, value, ...extra }) as never;
  it('a stuck owner on the camera route loads the first screen, which is the saved set-up; nobody else is moved', () => {
    expect(reloadTo(owner('camera', { stuck: true }))).toBe('/');
    // Not stuck: no Reload is drawn at all, and the route stays.
    expect(reloadTo(owner('camera', { stuck: false }))).toBeUndefined();
    // The paused screen is already on `/`, the delivery and the source on their own routes: a plain reload.
    expect(reloadTo(owner('pending', { stuck: true }))).toBeUndefined();
    expect(reloadTo(owner('source-transfer', { state: { latched: true } }))).toBeUndefined();
    // The camera owner's failed screen goes to the first screen too: it can be reached with a row stored (Back pressed during a Receive that then latched), where a reload of the route would meet the scan.
    // With no row (the owner never became ready) `/` is the welcome page, the picker or Today, each one press from the scan.
    expect(reloadTo(owner('camera', null, { failed: true, closeRejected: true }))).toBe('/');
    expect(reloadTo(owner('camera', null, { failed: true }))).toBe('/');
    // The other owners' failed screens reload the page they are on.
    expect(reloadTo(owner('source', null, { failed: true, closeRejected: true }))).toBeUndefined();
    expect(reloadTo(owner('pending', null, { failed: true, closeRejected: true }))).toBeUndefined();
    expect(reloadTo(owner('child-camera', null, { failed: true, closeRejected: true }))).toBeUndefined();
  });
});

describe('the hand-off from the source ceremony to the delivery', () => {
  it('a close that rejects there is a close that rejected: Reload, no Back', async () => {
    const w = await world(); await start(w);
    await shell.startDeviceSetupSource(); const owner = shell.privateSetup; if (owner?.kind !== 'source' || !owner.value) throw Error('source owner');
    const found = await owner.value.inspect(); if (found.kind !== 'preparations') throw Error('discovery'); owner.value.select(found.items[0]!);
    await owner.value.stage();
    // The entry is frozen: stand in for it with one whose close rejects, as an entry does once the page's resources have latched.
    const stand = Object.freeze({ ...owner.entry, close: () => Promise.reject(named('Busy')) }) as typeof owner.entry;
    Reflect.set(shell, 'privateSetup', { ...owner, entry: stand });
    await shell.transferDeviceSetupSource(stand);
    expect(shell.privateSetup).toMatchObject({ failed: true, closeRejected: true });
    const html = frame(); expect(html).toContain(PAUSED); expect(buttons(html)).toEqual(['Reload']);
  });
});
