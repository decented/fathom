import { render } from 'svelte/server';
import { IDBKeyRange } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deviceSetupPairFixture } from '../../../../test/fixtures/device-setup-pair';
import { nativeSourceFixture } from '../../../../test/fixtures/device-setup-native-source';
import { createDeviceSetupNativeSourceReaderFactory } from '../../app/device-setup-source-reader';
import { DeviceSetupSourceTransferHeld } from '../../app/device-setup-source-transfer';
import { DEVICE_SETUP_WRAPPING_HOLDER, browserDeviceSetupGrace } from '../../platform/browser/device-setup-wrapping';
import { ownerLatched } from '../shell/device-setup-frame';
import { desktopDeviceSetupStrings } from '../../platform/desktop/device-setup-wrapping';
import type { DesktopVault } from '../../platform/desktop/vault';
import * as fixed from './device-setup-ports';
import { createDeviceSetupPendingTarget } from './device-setup-pending.svelte';
import { createDeviceSetupSourceDelivery, heldMessage } from './device-setup-source-delivery.svelte';
import { createDeviceSetupCameraTarget, createDeviceSetupTargetContinuation } from './device-setup-target.svelte';
import { helloFailureMessage, helloThrew, latchedMessage, pendingHold, targetHeldMessage } from './device-setup-held';
import { removalPane, removeFailedShown } from './device-setup-pending-pane';
import { readFileSync } from 'node:fs';
import { fakeSigner } from '../../../../test/fake-signer';

// A keychain that does not answer, told as that wherever a set-up error reaches a person (02 §3, 14 §5). Real route, controllers, holder and screens, over a fake vault that refuses
// every call with `KeychainUnavailable` the way the shell's does; the screens are rendered on the server (no DOM here), from the state the real controllers are left in.
vi.mock('../../platform/browser/setup-network-status', () => ({ onSetupNetworkWaiting: () => () => {}, setupNetworkWaiting: () => false }));
const { default: Pending } = await import('./DeviceSetupPending.svelte');
const { default: Delivery } = await import('./DeviceSetupSourceDelivery.svelte');
const { default: Source } = await import('./DeviceSetupSource.svelte');
const { default: Target } = await import('./DeviceSetupTarget.svelte');

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
const clock = { nowSeconds: () => 100 }, timers = { schedule: () => () => {} };
const buttons = (html: string): string[] => [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]!.trim());
const named = (name: string): Error => Object.assign(new Error(name), { name });
const UNLOCK = "Fathom couldn't reach this computer's keychain.";
const refusing: DesktopVault = {
  async status() { return { keychain: false, profiles: [] }; },
  async load() { throw named('KeychainUnavailable'); }, async commit() { throw named('KeychainUnavailable'); }, async destroy() { throw named('KeychainUnavailable'); },
};
/** The port the strict proofs read through on the desktop, for a profile whose wrapping is in the keychain, which does not answer. */
const away = (browser: Parameters<typeof desktopDeviceSetupStrings>[0]['browser'], locks: Parameters<typeof desktopDeviceSetupStrings>[0]['locks']) =>
  desktopDeviceSetupStrings({ vault: refusing, locks, browser, choice: () => 'keychain' });

async function pendingTarget() {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  const h = await deviceSetupPairFixture(); cleanup.push(() => h.close());
  const issued = await h.source.issueDeviceSetupSource(); if (issued.kind !== 'issued') throw Error('fixture issue');
  const target = await h.target(issued.qr); target.keys.lock();
  const strings = { get length() { return 0; }, key: () => null, getItem: () => null, setItem() {}, removeItem() {} };
  const route = { db: h.db, factory: h.factory, strings: away(strings, h.locks), locks: h.locks };
  const deps = { db: h.db, locks: h.locks, rng: h.ports.rng, clock: h.clock, factory: h.factory, keyStoreFor: h.keyStoreFor };
  const ports = { route, remove: route, recordRemovalReminder: async () => {}, initial: fixed.deviceSetupTargetResumePorts(deps) } as never;
  const controller = createDeviceSetupPendingTarget(async () => ports); cleanup.push(() => controller.close().catch(() => {}));
  return { h, controller, reference: { profile: target.row.id, reservation: target.row.deviceSetup! } };
}
const pendingScreen = (controller: unknown, extra: object = {}): string => render(Pending, { props: { controller: controller as never, profile: 'a'.repeat(32), reservation: 'b'.repeat(32), clock: clock as never, timers: timers as never, onfinished: () => {}, ...extra } }).body;

describe('the paused screen: a keychain that does not answer', () => {
  it('Continue: the route fails on the keychain, and the screen says so beside the Continue that tries again', async () => {
    const { controller, reference } = await pendingTarget();
    await expect(controller.resume(reference)).rejects.toMatchObject({ name: 'KeychainUnavailable' });
    expect(controller.state.phase).toBe('held');
    const html = pendingScreen(controller);
    expect(html).toContain(UNLOCK + ' Unlock it, then press Continue.');
    expect(html).not.toContain('Setup has paused'); expect(html).not.toContain('Nothing is lost');
    expect(buttons(html)).toContain('Continue');
  });
  it('a family too large for this device: said in words, with no Continue, whichever step refused', () => {
    const error = Object.assign(new Error('install'), { cause: Object.assign(new Error('scope-too-large'), { reason: 'scope-too-large' }) });
    const state = { phase: 'held', route: 'incoming', error, input: null, knownRemoval: null, knownCleared: false, lapsed: null, lapseCheck: 'done' };
    const html = pendingScreen({ state, stuck: false, initialState: null, inputAvailable: true, close: async () => {} });
    expect(html).toContain('This family has too much history for this device to be set up this way'); expect(html).toContain('Nothing is lost');
    expect(html).not.toContain('Setup has paused'); expect(buttons(html)).not.toContain('Continue');
  });
  it('Remove: a removal that fails on the keychain says so, and where Remove is drawn', async () => {
    const { controller, reference } = await pendingTarget();
    const failure = await controller.remove(reference).then(() => null, (error: unknown) => error);
    expect(failure).not.toBeNull(); expect(controller.state.removalFailed).toBe(true);
    // The cold open of a row already marked for removal draws Remove (D2); the words name that button.
    const html = pendingScreen(controller, { removing: true });
    expect(html).toContain("Removing this set-up didn't finish. Try Remove again.");
    expect(html).toContain(UNLOCK + ' Unlock it, then press Remove again.');
    expect(buttons(html)).toContain('Remove set-up');
  });
});

describe('the paused screen, from what the real controller is left with', () => {
  const NOT_LOST = 'Nothing is lost';
  it('a hello that fails on the keychain: one alert, the Continue wording, Continue beside it', async () => {
    const { h, controller, reference } = await pendingTarget(), locks = h.locks;
    // The hello's own read refuses, and the transfer's failure closes the continuation: Continue is what is offered.
    const native = { db: h.db, factory: h.factory, strings: away({ get length() { return 0; }, key: () => null, getItem: () => null, setItem() {}, removeItem() {} }, locks), locks, clock: h.clock };
    const sends = createDeviceSetupPendingTarget(async () => ({ transfer: { ...native, send: async () => {} } }) as never); cleanup.push(() => sends.close().catch(() => {}));
    const failure = await sends.transferHello({ ...reference, reservation: reference.reservation }).then(() => null, (error: unknown) => error);
    expect(failure).not.toBeNull(); expect(sends.state.phase).toBe('held');
    const threw = helloThrew(failure, sends.state.phase);
    expect(threw).toEqual({ failed: true, keychain: true }); expect(helloFailureMessage(threw.keychain, 'paused')).toBeNull();
    const html = pendingScreen(sends);
    expect(html.split(UNLOCK).length - 1).toBe(1);
    expect(html).toContain(UNLOCK + ' Unlock it, then press Continue.'); expect(buttons(html)).toContain('Continue');
    await controller.close();
  });
  it('the route itself refuses a row marked since the picker drew it: Remove only, no Nothing is lost', async () => {
    const { h, reference } = await pendingTarget(), row = (await h.db.profile(reference.profile))!;
    const strings = { get length() { return 0; }, key: () => null, getItem: () => null, setItem() {}, removeItem() {} };
    const route = { db: { profile: async () => ({ ...row, deviceSetup: 'rm1:' + reference.reservation }) }, factory: h.factory, strings: away(strings, h.locks), locks: h.locks };
    const marked = createDeviceSetupPendingTarget(async () => ({ route, remove: route }) as never); cleanup.push(() => marked.close().catch(() => {}));
    await expect(marked.resume(reference)).rejects.toMatchObject({ reason: 'removing' });
    expect(marked.state.routeMarked).toBe(true);
    const html = pendingScreen(marked, { removing: false });
    expect(buttons(html)).toEqual(['Remove set-up']); expect(html).not.toContain(NOT_LOST); expect(html).not.toContain('Setup has paused');
    // On the real path the screen's `failed` is set too (server rendering doesn't run the press): it says the removal stopped, and the mark outlasts the press of Remove that clears the error.
    const committed = removalPane({ gone: false, removing: !!marked.state.routeMarked, intent: false, confirming: false }).committed;
    expect(removeFailedShown({ gone: false, removalFailed: false, failed: true, erasing: false, committed })).toBe(true);
    await marked.remove({ profile: reference.profile }).catch(() => {});
    expect(marked.state.routeMarked).toBe(true); expect(buttons(pendingScreen(marked, { removing: false }))).toEqual(['Remove set-up']);
  });
  it('an ordinary refusal of a row not marked keeps what it had', async () => {
    const { controller, reference } = await pendingTarget();
    await controller.resume(reference).catch(() => {});
    expect(controller.state.routeMarked).toBeUndefined(); expect(buttons(pendingScreen(controller))).toContain('Continue');
  });
  it('a latched controller says Reload, keychain or not, and draws nothing that cannot work; Back is named nowhere', () => {
    const away2 = named('KeychainUnavailable');
    for (const [error, sentence] of [[away2, UNLOCK + ' Unlock it, press Reload, then start this step again.'], [named('Busy'), 'Setup has paused. Press Reload, then start this step again.']] as const) {
      const stuck = { state: { phase: 'held', route: 'initial', error, knownRemoval: null, knownRetired: false, knownCleared: false, lapsed: null }, initialState: null, inputAvailable: true, stuck: true, close: async () => {} };
      const html = pendingScreen(stuck, { reservation: 'b'.repeat(32) }).replace(/&#39;|&#x27;/g, "'");
      expect(html).toContain(sentence); expect(html).not.toContain('Back'); expect(html).not.toContain('Nothing is lost'); expect(buttons(html)).toEqual([]);
    }
  });
  it('a latched controller draws no "Remove didn\'t finish" alert, hold line or hello retry beside the Reload words, whatever else its state says', () => {
    const state = { phase: 'held', route: 'initial', error: named('Busy'), knownRemoval: null, knownRetired: false, knownCleared: false, lapsed: null, removalFailed: true };
    const base = { state, initialState: null, inputAvailable: true, close: async () => {} };
    const loose = pendingScreen({ ...base, stuck: false }, { reservation: 'b'.repeat(32) });
    expect(loose.replace(/&#39;|&#x27;/g, "'")).toContain("Removing this set-up didn't finish. Try Remove again.");
    const html = pendingScreen({ ...base, stuck: true }, { reservation: 'b'.repeat(32) });
    expect(html).toContain('Press Reload'); expect(html).not.toContain('Removing this set-up'); expect(html).not.toContain('Try Remove again'); expect(buttons(html)).toEqual([]);
  });
  it('the keychain is said by Back where Continue is not drawn and the controller has not latched', () => {
    const away2 = named('KeychainUnavailable');
    const words = { state: { phase: 'initial', route: 'initial', error: null, knownRemoval: null, knownRetired: false, knownCleared: false, lapsed: null }, initialState: { phase: 'held', dialogue: { words: ['one', 'two'], expiresAt: 1000 }, uri: null, error: away2, pending: null }, inputAvailable: true, stuck: false, close: async () => {} };
    const drawn = pendingScreen(words);
    expect(drawn).toContain(UNLOCK + ' Unlock it, press Back, then start this step again.'); expect(buttons(drawn)).not.toContain('Continue');
  });
  it('a reason the continuation named survives a keychain error beside it', () => {
    const named2 = { state: { phase: 'held', route: 'initial', error: named('KeychainUnavailable'), knownRemoval: null, knownRetired: false, knownCleared: false, lapsed: null }, initialState: { phase: 'pending', dialogue: null, uri: null, error: null, pending: { held: 'busy' } }, inputAvailable: true, stuck: false, close: async () => {} };
    const html = pendingScreen(named2);
    expect(html).not.toContain(UNLOCK); expect(html).toContain('press Continue to try again');
    expect(pendingHold({ failed: false, phase: 'held', error: named('KeychainUnavailable'), initialError: null, initialPending: { held: 'busy' } }).reason).toBe('busy');
  });
  it('the screens read these, not their own copies', () => {
    const pending = readFileSync(new URL('./DeviceSetupPending.svelte', import.meta.url), 'utf8'), target = readFileSync(new URL('./DeviceSetupTarget.svelte', import.meta.url), 'utf8');
    expect(pending).toMatch(/const hold = \$derived\(pendingHold\(\{ failed, phase: view\.phase, error: view\.error, initialError: initial\?\.error, initialPending: initial\?\.pending \}\)\);/);
    expect(pending).toMatch(/const heldKey = \$derived\(pendingHeldMessage\(\{ unsent, reason: heldReason, offersContinue \}\)\);/);
    expect(pending).toMatch(/helloFailureMessage\(hello\.keychain, 'paused'\)/);
    expect(target).toMatch(/const heldKey = \$derived\(targetHeldMessage\(\{ failed, phase: view\.phase, error: view\.error, pending: view\.pending \}\)\);/);
    expect(target).toMatch(/helloFailureMessage\(helloKeychain, 'target'\)/);
    // The pending screen's send lives in its own module; the camera screen keeps its own.
    const send = readFileSync(new URL('./device-setup-hello.svelte.ts', import.meta.url), 'utf8');
    expect(send).toMatch(/const threw = helloThrew\(error, controller\.state\.phase\); failed = threw\.failed; keychain = threw\.keychain;/);
    expect(target).toMatch(/const threw = helloThrew\(error, controller\.state\.phase\); helloFailed = threw\.failed; helloKeychain = threw\.keychain;/);
  });
});

describe('the new device: a Receive that fails on the keychain, from the real continuation', () => {
  it('leaves the error the screen tells as the keychain; closed, it says nothing of it', async () => {
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    const h = await deviceSetupPairFixture(); cleanup.push(() => h.close());
    const issued = await h.source.issueDeviceSetupSource(); if (issued.kind !== 'issued') throw Error('fixture issue');
    const target = await h.target(issued.qr); target.keys.lock();
    const signer = Object.assign(fakeSigner({ key: h.s.fx.people.mum.key, clock: h.clock }), { close() {} });
    const deps = { db: h.db, locks: h.locks, rng: h.ports.rng, clock: h.clock, factory: h.factory, keyStoreFor: h.keyStoreFor };
    const strings = { get length() { return 0; }, key: () => null, getItem: () => null, setItem() {}, removeItem() {} };
    const input = fixed.deviceSetupTargetInputPorts({ db: h.db, factory: h.factory, strings: away(strings, h.locks), locks: h.locks, clock: h.clock }, { collect: async () => {} });
    const controller = createDeviceSetupTargetContinuation(async () => ({ ...fixed.deviceSetupTargetResumePorts(deps), connectSigner: async () => signer }), undefined, undefined, async () => input); cleanup.push(() => controller.close().catch(() => {}));
    const result = await controller.resume({ profile: target.row.id, reservation: target.row.deviceSetup! });
    expect(result).toMatchObject({ kind: 'pending', held: null });
    const failure = await controller.receive().then(() => null, (error: unknown) => error);
    expect(failure).not.toBeNull();
    // Nothing came in, so no native work started and nothing is left unproved: the controller has not latched, and Back works.
    expect(controller.stuck).toBe(false);
    const seen = controller.state;
    expect(seen.phase).toBe('held');
    expect(targetHeldMessage({ failed: true, phase: seen.phase, error: seen.error, pending: seen.pending })).toBe('setup.device.heldKeychain');
    await controller.close();
    const left = controller.state;
    expect(targetHeldMessage({ failed: true, phase: left.phase, error: left.error, pending: left.pending })).toBeNull();
  });
});

describe('the existing device: a keychain that does not answer while sending', () => {
  it('the packet reader refuses on the keychain: held, nothing dispatched, the transfer latched, told as the keychain, and the way on is Reload', async () => {
    const h = await nativeSourceFixture(cleanup);
    const factory = createDeviceSetupNativeSourceReaderFactory({ ...h.ports, strings: away(h.ports.strings, h.locks) }, h.context);
    const send = vi.fn(async () => {});
    const controller = createDeviceSetupSourceDelivery({ open: factory, clock: h.clock, send }, h.bound.fact, new AbortController().signal); cleanup.push(() => controller.close().catch(() => {}));
    const failure = await controller.send().then(() => null, (error: unknown) => error);
    expect(failure).toBeInstanceOf(DeviceSetupSourceTransferHeld);
    expect(controller.state).toMatchObject({ phase: 'held', known: { dispatched: false } }); expect(send).not.toHaveBeenCalled();
    expect(controller.state.latched).toBe(true); expect(latchedMessage(controller.state.error)).toBe('setup.device.heldKeychainReload');
    const html = render(Delivery, { props: { controller: controller as never, clock: clock as never, timers: timers as never } }).body;
    expect(html).toContain(UNLOCK + ' Unlock it, press Reload, then start this step again.');
    expect(html).not.toContain('Setup has paused'); expect(html).not.toContain('Back'); expect(buttons(html)).toEqual([]);
  });
});

describe('the existing device: the keychain goes after a dispatch', () => {
  /** The packet is read before the send and again after it: the send takes the keychain away, or something else fails the second read. */
  async function dispatched(failure: () => Error) {
    const h = await nativeSourceFixture(cleanup);
    const working = createDeviceSetupNativeSourceReaderFactory(h.ports, h.context);
    const refusing = createDeviceSetupNativeSourceReaderFactory({ ...h.ports, strings: away(h.ports.strings, h.locks) }, h.context);
    const world = { away: false, failing: false };
    const open: typeof working = async args => { if (world.failing) throw failure(); return world.away ? refusing(args) : working(args); };
    const send = vi.fn(async (input: { wires: readonly string[] }) => { void input; world.away = failure === keychainAway; world.failing = !world.away; });
    const controller = createDeviceSetupSourceDelivery({ open, clock: h.clock, send: send as never }, h.bound.fact, new AbortController().signal); cleanup.push(() => controller.close().catch(() => {}));
    const screen = (): string => render(Delivery, { props: { controller: controller as never, clock: clock as never, timers: timers as never } }).body;
    return { world, send, controller, screen };
  }
  const keychainAway = (): Error => named('KeychainUnavailable');
  it('says the keychain and the way on that works (Reload), says some may have gone, and draws no Send, which could only be refused', async () => {
    const d = await dispatched(keychainAway);
    await expect(d.controller.send()).rejects.toBeInstanceOf(DeviceSetupSourceTransferHeld);
    expect(d.controller.state.known.dispatched).toBe(true); expect(d.controller.state.latched).toBe(true);
    const html = d.screen().replace(/&#39;|&#x27;/g, "'");
    expect(html).toContain(UNLOCK + ' Unlock it, press Reload, then start this step again.'); expect(html).not.toContain('Back');
    expect(html).not.toContain('could not all be sent'); expect(html).toContain('Some data may have been sent.');
    expect(buttons(html)).toEqual([]);
  });
  it('any other failure after a dispatch keeps the general words, and Send', async () => {
    const d = await dispatched(() => new Error('something else'));
    await expect(d.controller.send()).rejects.toBeInstanceOf(DeviceSetupSourceTransferHeld);
    expect(d.controller.state.known.dispatched).toBe(true);
    const html = d.screen();
    expect(html).toContain('could not all be sent'); expect(html).not.toContain(UNLOCK); expect(buttons(html)).toEqual(['Send setup data']);
  });
  it('pressing Send after a dispatch is safe: after a failure that is not the keychain it reads a fresh packet and sends the same wires again, and finishes', async () => {
    const d = await dispatched(() => new Error('something else'));
    await d.controller.send().catch(() => {});
    d.world.failing = false; d.send.mockImplementationOnce(async () => {});
    expect(await d.controller.send()).toMatchObject({ kind: 'finished' });
    expect(d.send).toHaveBeenCalledTimes(2);
    expect(d.send.mock.calls[1]![0].wires).toEqual(d.send.mock.calls[0]![0].wires);
  });
  it('pressing Send after the keychain went is safe too: nothing more is sent, whether or not it is back', async () => {
    const d = await dispatched(keychainAway);
    await d.controller.send().catch(() => {});
    expect(await d.controller.send()).toEqual({ kind: 'refused', reason: 'held' });
    d.world.away = false;
    expect(await d.controller.send()).toEqual({ kind: 'refused', reason: 'held' });
    expect(d.send).toHaveBeenCalledTimes(1);
  });
});

describe('the new-device and existing-device screens, from the errors their controllers keep', () => {
  // The shapes the real controllers keep: the holder's plain refusal, and it as the cause of the step's own wrapper (Receive's `DeviceSetupTargetInputHeld`, the hello's, a source step's).
  const wrapped = (cause: unknown): Error => Object.assign(new Error('held'), { cause });
  it('the new device: a plain refusal and a wrapped one say the keychain, on Back', () => {
    for (const error of [named('KeychainUnavailable'), wrapped(named('KeychainUnavailable')), new AggregateError([named('KeychainUnavailable'), named('KeychainUnavailable')])]) {
      const controller = { state: { phase: 'held', uri: null, dialogue: null, error, pending: null }, inputAvailable: false, close: async () => {} };
      const html = render(Target, { props: { entry: { kind: 'camera', controller } as never, clock: clock as never, timers: timers as never } }).body;
      expect(html).toContain(UNLOCK + ' Unlock it, press Back, then start this step again.'); expect(html).not.toContain('Setup has paused');
    }
  });
  it('the existing device: a source step that failed on the keychain says so', () => {
    const controller = { state: { phase: 'held', qr: null, words: null, expiresAt: null, bound: { fact: 'f' }, selected: null, error: wrapped(named('KeychainUnavailable')), preparations: [], retirement: null }, close: async () => {} };
    const html = render(Source, { props: { controller: controller as never, clock: clock as never, timers: timers as never, onsend: () => {} } }).body;
    expect(html).toContain(UNLOCK + ' Unlock it, press Back, then start this step again.');
  });
});

describe('the new device: a Receive whose key read is refused after data came in latches the controller', () => {
  /** A holder that answers until `world.refuse`, which the collection sets right after it accepts a wire: the keychain locks between the data arriving and it being stored. */
  async function latched(message: string) {
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    const h = await deviceSetupPairFixture(); cleanup.push(() => h.close());
    const issued = await h.source.issueDeviceSetupSource(); if (issued.kind !== 'issued') throw Error('fixture issue');
    const target = await h.target(issued.qr); target.keys.lock();
    const signer = Object.assign(fakeSigner({ key: h.s.fx.people.mum.key, clock: h.clock }), { close() {} });
    const deps = { db: h.db, locks: h.locks, rng: h.ports.rng, clock: h.clock, factory: h.factory, keyStoreFor: h.keyStoreFor };
    const strings = { get length() { return 0; }, key: () => null, getItem: () => null, setItem() {}, removeItem() {} };
    const world = { refuse: false };
    Object.defineProperty(strings, DEVICE_SETUP_WRAPPING_HOLDER, { value: { hold: <T>(profile: string, work: (wrapping: never) => Promise<T>): Promise<T> => world.refuse ? Promise.reject(named(message))
      : work(Object.freeze({ strings, grace: browserDeviceSetupGrace(profile), durable: () => null }) as never) } });
    const input = { db: h.db, factory: h.factory, strings, locks: h.locks, clock: h.clock, collect: async (args: { accept(wire: string): Promise<void> }) => { await args.accept('{"kind":4460,"content":"x"}'); world.refuse = true; } };
    const controller = createDeviceSetupTargetContinuation(async () => ({ ...fixed.deviceSetupTargetResumePorts(deps), connectSigner: async () => signer }), undefined, undefined, async () => input as never);
    cleanup.push(() => controller.close().catch(() => {}));
    expect(await controller.resume({ profile: target.row.id, reservation: target.row.deviceSetup! })).toMatchObject({ kind: 'pending' });
    expect(controller.stuck).toBe(false);
    return { controller, failure: await controller.receive().then(() => null, (error: unknown) => error) };
  }
  for (const [label, message, sentence] of [['the keychain', 'KeychainUnavailable', UNLOCK + ' Unlock it, press Reload, then start this step again.'], ['anything else', 'Busy', 'Setup has paused. Press Reload, then start this step again.']] as const) {
    it(`${label}: stuck is true, the close rejects, the screen says Reload and draws nothing else`, async () => {
      const { controller, failure } = await latched(message);
      expect(failure).not.toBeNull(); expect(controller.state.input?.known.nativeStarted).toBe(true);
      expect(controller.stuck).toBe(true);
      const html = render(Target, { props: { entry: { kind: 'continue', controller } as never, clock: clock as never, timers: timers as never } }).body.replace(/&#39;|&#x27;/g, "'");
      expect(html).toContain(sentence); expect(html).not.toContain('Back'); expect(buttons(html)).toEqual([]);
      expect(ownerLatched({ failed: false, value: controller })).toBe(true);
      await expect(controller.close()).rejects.toBeDefined();
    });
  }
});

describe('the frame leaves Back for Reload only for an owner that cannot be left', () => {
  it('a failed owner whose close rejected, a latched delivery, a latched paused or new-device controller: yes; anything that can go Back: no', () => {
    expect(ownerLatched({ failed: true, closeRejected: true, value: null })).toBe(true);
    expect(ownerLatched({ failed: true, closeRejected: false, value: null })).toBe(false);
    expect(ownerLatched({ failed: true, value: null })).toBe(false);
    expect(ownerLatched({ failed: false, value: { state: { latched: true } } })).toBe(true);
    expect(ownerLatched({ failed: false, value: { state: { latched: false } } })).toBe(false);
    expect(ownerLatched({ failed: false, value: { state: {}, stuck: true } })).toBe(true);
    expect(ownerLatched({ failed: false, value: { state: {}, stuck: false } })).toBe(false);
    expect(ownerLatched({ failed: false, value: null })).toBe(false);
  });
});

describe('the new device by the camera reports a latch as the continuation does', () => {
  // The frame gives the screen a `camera` controller on the route that ships, so a `stuck` that only the continuation has leaves that route on Back with the old words. The camera controller only latches after a scan,
  // a hello or a Receive (the continuation's Receive above is the same child); this pins that the factory exposes the latch, and that the frame reads it from the camera owner.
  it('both factories expose a boolean `stuck` getter, false while nothing has failed, and the frame reads it from a camera owner', () => {
    const never = async (): Promise<never> => { throw Error('not used'); };
    const camera = createDeviceSetupCameraTarget(never), resume = createDeviceSetupTargetContinuation(never);
    for (const controller of [camera, resume]) { expect(typeof Object.getOwnPropertyDescriptor(controller, 'stuck')?.get).toBe('function'); expect(controller.stuck).toBe(false); }
    expect(ownerLatched({ failed: false, value: camera })).toBe(false);
    expect(ownerLatched({ failed: false, value: Object.freeze({ state: camera.state, stuck: true }) })).toBe(true);
  });
});
