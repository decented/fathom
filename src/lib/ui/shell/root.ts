import { isAndroid, isDesktop } from '../../platform/target';
import type { DeviceSetupInputCollect } from '../../app/device-setup-target-collection';
import type { DeviceSetupSourceSend, DeviceSetupSourceTransferPorts } from '../../app/device-setup-source-transfer';
import type { DeviceSetupNativeSourceIdentity } from '../../app/device-setup-source-reader';
import type { createDeviceSetupSourceDelivery } from '../setup/device-setup-source-delivery.svelte';
import type { DeviceSetupHelloSend } from '../../app/device-setup-target-hello-transfer';
import type { Clock } from '../../core/ports';
import { shortNpub } from '../../app/first-run';
import type { RestorePorts } from '../../app/backup';
import type { DeviceDb } from '../../app/device-db';
import type { Confirm } from '../../app/confirm';
import type { ChildPorts } from '../../app/child-profile';
import type { FamilyPorts } from '../../app/family';
import type { RekeyPorts } from '../../app/rekey';
import { retireRuntimeOutbox, resumeRuntimeOutbox, createRuntime, type Runtime, type ProfileSession } from '../../app/runtime';
import type { LockChangePorts } from '../../app/profiles';
import type { RuntimePorts, SessionKeyStore, Timers } from '../../app/runtime-ports';
import { cryptoRng, systemClock, toHex } from '../../core';
import { openBrowserDeviceDb } from '../../platform/browser/device-db';
import { webLocks } from '../../platform/browser/locks';
import { checkDeviceSetupSignerRetirement } from '../../platform/browser/device-setup-signer-retirement';
import { idbGraceSlots } from '../../platform/browser/keystore-storage';
import type { DeviceSetupExistingKeyStore, ProfileKeyStore } from '../../platform/browser/keystore';
import { browserEnvironment, browserWriterChannel, systemTimers } from '../../platform/browser/runtime-ports';
import { browserEndpointCodec } from '../../platform/browser/sync-endpoint';
import { deleteIdbStore } from '../../platform/browser/store-delete';
import { SIGNER_RELAYS } from '../../app/signer-relays';
import { deviceInfo, type DeviceInfo } from '../setup/device-info';
import { setupPorts, type SetupPorts } from '../setup/ports';
import { oldConnectionReminder } from '../setup/reminder';
import { connectNip55Signer, pairSigner, reconnectSigner } from '../setup/signers';
import { activeStyle } from '../style';
import { keyProbe, ShellController } from './controller';
import { t } from '../t';
import { createPhysicalRetirement } from './physical-retirement';
import { observeRetiringLocks, observeRetiringStore } from './retirement-ports';
import { createSetupLifecycle, type OrdinaryEpoch, type SetupRootEntry, type SetupRootMode } from './setup-lifecycle';
import { bindOrdinaryKeys, createOrdinarySessions } from './ordinary-bindings';
import { createOrdinarySigners } from './ordinary-signers';
import { bindPrivateSetupController } from './private-setup-controller.svelte';
import type { createDeviceSetupCameraTarget } from '../setup/device-setup-target.svelte';
import type { createDeviceSetupTargetContinuation } from '../setup/device-setup-target.svelte';
import type { createDeviceSetupPendingTarget } from '../setup/device-setup-pending.svelte';
import type { createDeviceSetupSource } from '../setup/device-setup-source.svelte';
import type { createChildDeviceSetupSource } from '../setup/child-device-setup-source.svelte';
import type { createChildDeviceSetupTarget } from '../setup/child-device-setup-target.svelte';

// The composition root (plan Task 13, Task 7 hand-off): the only place that joins the runtime's ports to the browser. The runtime is given
// `activeStyle` as its StyleSink, so a profile opening or the `settings` fact changing sets the style `t()` reads (13 §3). Browser globals
// are read here and nowhere in src/lib/app.

export interface App {
  controller: ShellController;
  runtime: Runtime;
  db: DeviceDb;
  /** Fence and own actual private/ordinary retirement before closing the device database. */
  dispose(): Promise<void>;
  /** Actual ordinary workflow body, including imports and late finally cleanup. */
  ordinary<T>(run: (signal: AbortSignal) => T | PromiseLike<T>): Promise<T>;
  /** Private fixed controller factories; route mounting and pending phase routing
   * are separate from these root lifetime owners. */
  deviceSetup: {
    readonly clock: Clock;
    mode(): SetupRootMode;
    subscribe(listener: (mode: SetupRootMode) => void): () => void;
    camera(): SetupRootEntry<ReturnType<typeof createDeviceSetupCameraTarget>>;
    pending(): SetupRootEntry<ReturnType<typeof createDeviceSetupPendingTarget>>;
    source(): SetupRootEntry<ReturnType<typeof createDeviceSetupSource>>;
    sourceDeliveryAvailable(): boolean;
    /** Only an exact previously issued, physically closed source entry. */
    sourceTransfer(entry: SetupRootEntry<ReturnType<typeof createDeviceSetupSource>>): SetupRootEntry<ReturnType<typeof createDeviceSetupSourceDelivery>>;
    initialContinuation(): SetupRootEntry<ReturnType<typeof createDeviceSetupTargetContinuation>>;
    /** A guardian's device sets up a device for `child` (spec 01 §7, M4 task 10): the open guardian profile's core, its ordinary network released meanwhile. */
    childSource(child: string): SetupRootEntry<ReturnType<typeof createChildDeviceSetupSource>>;
    /** A child's new device scans a guardian's child code and installs the child's profile (M4 task 10). */
    childCamera(): SetupRootEntry<ReturnType<typeof createChildDeviceSetupTarget>>;
  };
  /** The runtime's timers, for screens that must refresh on a schedule (the Plan screens' minute clock). */
  timers: Timers;
  /** What a change of a profile's lock takes, so that two tabs never make one at once (spec 15 §4; profiles.ts `changingLock`). */
  lockChange: LockChangePorts;
  /** What the first-run screens call: sign in, the answers, Remove (plan Task 14). */
  setup: SetupPorts;
  /**
   * Makes a NEW child profile's KeyStore with the guardian's escrowed key as its first (`ProfileKeyStore.createWithKey`, spec 15 §3 "Making a child profile"):
   * the `createChildKeyStore` of the family flows' ports (child-profile.ts `ChildPorts`). Rejects as `WrongKey` unless the namespace is new.
   */
  createChildKeyStore(args: { child: { id: string }; profileKey: Uint8Array }): Promise<SessionKeyStore>;
  /** A profile's KeyStore object (the one the runtime and the lock screen use), for the app lock's change, biometric and turn-off (spec 15 §4; plan Task 19). */
  keyStore(profileId: string): ProfileKeyStore;
  /** Desktop app only (spec 14 §5): whether the profile's keys are wrapped through the OS keychain or, with no keychain, by the browser keystore (PIN only); null
   * elsewhere, or when the profile cannot be opened now. */
  keyWrapping(profileId: string): 'keychain' | 'browser' | null;
  /**
   * The ports the family flows need (family.ts `FamilyPorts`, spec 15 §3; plan Task 19): this device's, with the screens' confirmation (spec 01 §2) and the
   * place the child-persona pairing URI is shown (`null` dismisses a settled pairing's code). `pairChildSigner` pairs with the child ceiling (`sign_event:4465` only, spec 01 §2).
   */
  familyPorts(ui: { confirm: Confirm; onChildUri: (uri: string | null) => void }): FamilyPorts;
  /**
   * The ports a file restore needs (backup.ts `RestorePorts`, spec 05 §9; plan Task 20). Types only here: the restore code itself is loaded with `import()` by the screens that use it,
   * so it is never in the initial bundle.
   */
  restorePorts(): RestorePorts;
  /**
   * The ports the forgotten-lock re-key needs (rekey.ts `RekeyPorts`, spec 15 §4): this device's, with the signer pairing, and the screen's way of asking a child's PIN and a new lock.
   */
  rekeyPorts(ui: Pick<RekeyPorts, 'askChildPin' | 'chooseLock'>): RekeyPorts;
  /** Whether the browser keeps this site's storage without asking (spec 05 §4); null when the browser cannot say. */
  storagePersisted(): Promise<boolean | null>;
  /** This device's label and platform, as first run names it (the default for a child profile made here). */
  device: DeviceInfo;
}

/** The WebAuthn relying party for the biometric wrap: this site. */
const RP_NAME = 'Fathom';

/** Trusted host composition only. Product commands never receive a backend. */
export interface AppComposition {
  readonly deviceSetupHelloTransport?: Readonly<{ send: DeviceSetupHelloSend }>;
  readonly deviceSetupSourceTransport?: Readonly<{ send: DeviceSetupSourceSend }>;
  readonly deviceSetupInputTransport?: Readonly<{ collect: DeviceSetupInputCollect }>;
  /** The existing device's hello collector (06 §5 (a), M4 task 6): reads wraps addressed to `device` from `relays` until `signal` aborts, handing each to
   * `accept`; its promise includes all physical I/O. It is given the retained Core's device AUTH for those relays and nothing else. */
  readonly deviceSetupHelloCollector?: Readonly<{ collect(this: void, input: DeviceSetupHelloCollectInput): Promise<void> }>;
}
export type DeviceSetupHelloCollectInput = Readonly<{
  relays: readonly string[]; device: string; signal: AbortSignal;
  /** Offers one wrap to the ceremony; the collector waits for it before reading on. */
  accept(wire: string): Promise<void>;
  /** The collector's display status (M4 task 6): reading, every relay failing, or a flood (the ceremony must start again). */
  report(status: 'reading' | 'failed' | 'flooded'): void;
  authenticate(input: { endpoint: string; challenge: string }, signal: AbortSignal): Promise<import('../../core/sync/device-auth').RelayAuthResult>;
}>;
export interface AppOptions extends AppComposition {
  /** A newer tab wants to upgrade or delete one of this page's databases (spec 14 §7). Awaited briefly before the connection closes, so the page can save its drafts. */
  onVersionChange?: () => void | Promise<void>;
  /** Spec 05 §6 live lane; on unless a test that drives one explicit operation at a time turns it off. */
  liveSync?: boolean;
  /** Spec 05 §1: the family record's media servers allow uploads (default); `false` only in tests that exercise the explicit per-session review. */
  recordMediaConsent?: boolean;
}

export async function createApp(win: Window & typeof globalThis, options: AppOptions = {}): Promise<App> {
  // Capture only an own data callable, without evaluating a send getter or
  // starting I/O. Later mutation of the host object cannot retarget a command.
  const suppliedHelloTransport = options.deviceSetupHelloTransport;
  let capturedHelloTransport: Readonly<{ send: DeviceSetupHelloSend }> | undefined;
  if (suppliedHelloTransport !== undefined) {
    if (!suppliedHelloTransport || typeof suppliedHelloTransport !== 'object') throw new TypeError('Invalid hello transport composition');
    const keys = Reflect.ownKeys(suppliedHelloTransport), descriptor = Object.getOwnPropertyDescriptor(suppliedHelloTransport,'send');
    if (keys.length !== 1 || keys[0] !== 'send' || !descriptor || !Object.hasOwn(descriptor,'value') || typeof descriptor.value !== 'function') throw new TypeError('Invalid hello transport composition');
    capturedHelloTransport = Object.freeze({ send: descriptor.value as DeviceSetupHelloSend });
  }
  const helloTransport = capturedHelloTransport;
  const suppliedSourceTransport = options.deviceSetupSourceTransport;
  let capturedSourceTransport: Readonly<{ send: DeviceSetupSourceSend }> | undefined;
  if (suppliedSourceTransport !== undefined) {
    if (!suppliedSourceTransport || typeof suppliedSourceTransport !== 'object') throw new TypeError('Invalid source transport composition');
    const keys = Reflect.ownKeys(suppliedSourceTransport), descriptor = Object.getOwnPropertyDescriptor(suppliedSourceTransport, 'send');
    if (keys.length !== 1 || keys[0] !== 'send' || !descriptor || !Object.hasOwn(descriptor, 'value') || typeof descriptor.value !== 'function') throw new TypeError('Invalid source transport composition');
    capturedSourceTransport = Object.freeze({ send: descriptor.value as DeviceSetupSourceSend });
  }
  const sourceTransport = capturedSourceTransport;
  const suppliedInputTransport = options.deviceSetupInputTransport;
  let capturedInputTransport: Readonly<{ collect: DeviceSetupInputCollect }> | undefined;
  if (suppliedInputTransport !== undefined) {
    if (!suppliedInputTransport || typeof suppliedInputTransport !== 'object') throw new TypeError('Invalid input transport composition');
    const keys = Reflect.ownKeys(suppliedInputTransport), descriptor = Object.getOwnPropertyDescriptor(suppliedInputTransport, 'collect');
    if (keys.length !== 1 || keys[0] !== 'collect' || !descriptor || !Object.hasOwn(descriptor, 'value') || typeof descriptor.value !== 'function') throw new TypeError('Invalid input transport composition');
    capturedInputTransport = Object.freeze({ collect: descriptor.value as DeviceSetupInputCollect });
  }
  const inputTransport = capturedInputTransport;
  const suppliedCollector = options.deviceSetupHelloCollector;
  let helloCollector: Readonly<{ collect(this: void, input: DeviceSetupHelloCollectInput): Promise<void> }> | undefined;
  if (suppliedCollector !== undefined) {
    if (!suppliedCollector || typeof suppliedCollector !== 'object') throw new TypeError('Invalid hello collector composition');
    const keys = Reflect.ownKeys(suppliedCollector), descriptor = Object.getOwnPropertyDescriptor(suppliedCollector, 'collect');
    if (keys.length !== 1 || keys[0] !== 'collect' || !descriptor || !Object.hasOwn(descriptor, 'value') || typeof descriptor.value !== 'function') throw new TypeError('Invalid hello collector composition');
    helloCollector = Object.freeze({ collect: descriptor.value as (input: DeviceSetupHelloCollectInput) => Promise<void> });
  }
  const androidKeys = import.meta.env.VITE_FATHOM_TARGET === 'android' ? (await import('../../platform/android/bridge')).androidKeyStoreFactory({ biometricWords: () => ({ title: t('lock.prompt.title'), cancel: t('lock.prompt.cancel') }) }) : null;
  const browserKeys = import.meta.env.VITE_FATHOM_TARGET === 'android' ? null : (await import('../../platform/browser/keystore')).profileKeyStore;
  // The desktop shell's vault (spec 14 §5): each profile's wrapping through the OS keychain, or the browser keystore where none answered (desktop/keystore.ts).
  const desktopKeys = import.meta.env.VITE_FATHOM_TARGET === 'desktop' ? await (async () => {
    const { desktopVault, startStatus, tauriInvoke } = await import('../../platform/desktop/vault');
    const { desktopKeyStores } = await import('../../platform/desktop/keystore');
    let vault: ReturnType<typeof desktopVault> | null = null, status: Awaited<ReturnType<ReturnType<typeof desktopVault>['status']>> | null = null;
    try { vault = desktopVault(tauriInvoke(win)); status = await startStatus(vault); } catch { status = null; }
    const unavailable = (): Promise<never> => Promise.reject(Object.assign(new Error('Desktop shell required'), { name: 'KeychainUnavailable' }));
    return desktopKeyStores({ status, ask: () => vault ? startStatus(vault) : Promise.resolve(null), strings: win.localStorage, vault: vault ?? { status: unavailable, load: unavailable, commit: unavailable, destroy: unavailable },
      browser: profileId => browserKeys!({ idb: win.indexedDB, profileId, strings: win.localStorage, grace: grace!, locks, rp: { rpId: win.location.hostname, rpName: RP_NAME } }) });
  })() : null;
  const browserDb = await openBrowserDeviceDb(options.onVersionChange);
  let db = browserDb;
  if (import.meta.env.VITE_FATHOM_TARGET === 'android') {
    const reminders = await import('../../platform/android/reminders');
    db = reminders.clearRemindersOnRemoval(browserDb);
    void reminders.dropReminderLeftovers(browserDb);
  }
  // spec 14 §5: on the desktop, removing a profile forgets its backup folder too, and cancels what the shell holds of its reminders (spec 14 §4, as on Android).
  if (import.meta.env.VITE_FATHOM_TARGET === 'desktop') {
    const reminders = await import('../../platform/desktop/reminders');
    db = reminders.clearRemindersOnRemoval((await import('../desktop/auto-backup-runner')).forgettingDb(win as Window & typeof globalThis, browserDb));
    void reminders.dropReminderLeftovers(browserDb);
  }
  const nativeLocks = webLocks(win.navigator.locks);
  const work = createPhysicalRetirement(), resources = createPhysicalRetirement();
  const locks = observeRetiringLocks(nativeLocks, resources);
  const grace = import.meta.env.VITE_FATHOM_TARGET === 'android' ? null : idbGraceSlots(win.indexedDB);
  // One KeyStore object per profile for the life of the page: the runtime locks it on close and the lock screen reads its state.
  type NativeKeys = ProfileKeyStore & DeviceSetupExistingKeyStore;
  const stores = new Map<string, NativeKeys>();
  const store = (profileId: string): NativeKeys => {
    let ks = stores.get(profileId);
    if (!ks) {
      ks = import.meta.env.VITE_FATHOM_TARGET === 'android' ? androidKeys!({ idb: win.indexedDB, profileId, locks }) : import.meta.env.VITE_FATHOM_TARGET === 'desktop' ? desktopKeys!.store({ idb: win.indexedDB, profileId, locks }) : browserKeys!({ idb: win.indexedDB, profileId, strings: win.localStorage, grace: grace!, locks, rp: { rpId: win.location.hostname, rpName: RP_NAME }, webauthn: 'browser' });
      // A refusing store (desktop: the shell gave no answer, or the profile is in both stores) holds nothing and isn't kept: once the shell answers, the next call makes the real one.
      if (!desktopKeys || desktopKeys.wrapping(profileId) !== null) stores.set(profileId, ks);
    }
    return ks;
  };
  // The press that starts a set-up step (02 §3, 14 §5). A profile the shell gave no answer about is asked about again, as Try again does: a screen's "Unlock it, then press Continue" is true only if the press looks. No-op everywhere else, and for any profile that has its answer.
  const askKeychain = async (profile?: string): Promise<void> => { await desktopKeys?.askUnanswered(profile); };
  const scoped = new WeakMap<OrdinaryEpoch, Map<string, ProfileKeyStore>>();
  let rawRuntime: Runtime;
  let cohort!: OrdinaryEpoch;
  let offRuntime = (): void => {};
  const subscribers = new Set<(session: ProfileSession | null) => void>();
  const lifecycle = createSetupLifecycle({ work, resources, checkPrivateRetirement: checkDeviceSetupSignerRetirement,
    retireOrdinaryNetwork: () => rawRuntime ? retireRuntimeOutbox(rawRuntime) : Promise.resolve(),
    resumeOrdinaryNetwork() { if (rawRuntime) resumeRuntimeOutbox(rawRuntime); },
    stopOrdinary() {
      const current = rawRuntime.current();
      const closing = current ? resources.run(() => lifecycle.native(cohort, () => current.close()), true) : Promise.resolve();
      const queued = rawRuntime.closeProfile();
      let failed = false, failure: unknown;
      for (const keys of stores.values()) { try { keys.lock(); } catch (error) { if (!failed) { failed = true; failure = error; } const done = resources.reserve(); done(true, error); } }
      return Promise.all([closing, queued]).then(() => { if (failed) throw failure; });
    },
    retireSigners: () => ordinarySigners.retire(),
    renewOrdinary(epoch) { cohort = epoch; installRuntime(epoch); },
  });
  const wrapSession = createOrdinarySessions(lifecycle, resources);
  const ordinarySigners = createOrdinarySigners(lifecycle, resources);
  const keysFor = (epoch: OrdinaryEpoch, profile: string): ProfileKeyStore => {
    lifecycle.assertCleanup(epoch); let entries = scoped.get(epoch); if (!entries) { entries = new Map(); scoped.set(epoch, entries); }
    let keys = entries.get(profile); if (!keys) { keys = bindOrdinaryKeys(store(profile), epoch, lifecycle, resources); entries.set(profile, keys); } return keys;
  };
  const publicKeys = new WeakMap<OrdinaryEpoch, Map<string, ProfileKeyStore>>();
  const publicKeysFor = (profile: string): ProfileKeyStore => {
    const epoch = lifecycle.epoch(); return lifecycle.callback(epoch, () => { let entries = publicKeys.get(epoch); if (!entries) { entries = new Map(); publicKeys.set(epoch, entries); }
    let keys = entries.get(profile); if (!keys) { keys = bindOrdinaryKeys(store(profile), epoch, lifecycle, resources, true); entries.set(profile, keys); } return keys; });
  };
  const mergedSignal = (epoch: OrdinaryEpoch, parent?: AbortSignal): AbortSignal => parent ? win.AbortSignal.any([epoch.signal, parent]) : epoch.signal;
  const wrongKey = (): Error => Object.assign(new Error('the escrowed profile key does not open this child profile'), { name: 'WrongKey' });
  const writerChannel = browserWriterChannel(win.BroadcastChannel);
  const timers = systemTimers(win), env = browserEnvironment({ document: win.document, window: win, navigator: win.navigator });
  /** This page load, for the monotonic clock (`monotonic` below): random, so no two loads share one. */
  const joinBoot = toHex(cryptoRng.bytes(16));
  const rngFor = (epoch: OrdinaryEpoch) => ({ bytes(size: number) { lifecycle.assertLive(epoch); return cryptoRng.bytes(size); } });
  const openFor = (epoch: OrdinaryEpoch, devicePubkey: string) => observeRetiringStore(async () => {
    lifecycle.assertLive(epoch); const { openIdbStore } = await import('../../platform/idb/idb-store'); lifecycle.assertLive(epoch);
    const factory = win.indexedDB, onVersionChange = options.onVersionChange;
    return openIdbStore({ factory, devicePubkey, ...(onVersionChange ? { onVersionChange } : {}) });
  }, resources);
  const deleteStoreFor = (epoch: OrdinaryEpoch, devicePubkey: string): Promise<void> => lifecycle.native(epoch,
    () => resources.run(() => deleteIdbStore({ factory: win.indexedDB, devicePubkey }), true));
  const syncPools = new WeakMap<OrdinaryEpoch, import('../../platform/browser/sync-transport').BrowserSyncPool>();
  const portsFor = (epoch: OrdinaryEpoch): RuntimePorts => ({
    observeOpeningRetirement: actual => resources.watch(actual, true),
    observeNetworkRetirement: actual => resources.watch(actual, true),
    outboxEndpoints: browserEndpointCodec,
    // Spec 05 §6: one sync Worker and relay pool per Runtime; every lane operation gets its own view on it.
    loadOutboxTransport: async attachment => {
      lifecycle.assertLive(epoch); const module = await import('../../platform/browser/sync-transport'); lifecycle.assertLive(epoch);
      let pool = syncPools.get(epoch);
      if (!pool) {
        // A poisoned pool is dropped; the next lane trigger builds a fresh Worker (spec 05 §6).
        const created = module.createBrowserSyncPool({ onPoison: () => { if (syncPools.get(epoch) === created) syncPools.delete(epoch); } });
        pool = created; syncPools.set(epoch, created);
        // The pool's Worker already stops when its last view closes; ending the epoch also retires the pool's epoch-long latches.
        epoch.signal.addEventListener('abort', () => { void created.close().catch(() => {}); }, { once: true });
      }
      return pool.attach(attachment);
    },
    // Spec 01 §6 (M4 task 11c): the invited guardian's join reads and replies on the invite's relays in a setup-scoped pool (loaded on first use).
    joinTransport: {
      readWraps: input => { lifecycle.assertLive(epoch); return import('../../platform/browser/device-setup-relays').then(module => module.readIdentityWraps(input)); },
      sendHello: input => { lifecycle.assertLive(epoch); return import('../../platform/browser/device-setup-relays').then(module => module.sendDeviceSetupHello({ wire: input.wire, relays: input.relays, signal: input.signal, watched: input.relays.length })); },
    },
    // The join's junk rule measures time on the page's monotonic clock (Ruling 1, V-join-junk F4); `boot` names this page load, whose clock starts at zero.
    monotonic: () => ({ boot: joinBoot, ms: win.performance.now() }),
    ...(options.liveSync === false ? { liveSync: false } : {}),
    ...(options.recordMediaConsent === false ? { recordMediaConsent: false } : {}),
    db, locks, clock: systemClock, timers, rng: rngFor(epoch), env,
    // Final editor sealing is admitted cleanup, independently of fresh RNG.
    // The callback supplies only a12-byte GCM nonce and expires with this cohort.
    draftNonce: () => lifecycle.native(epoch, () => cryptoRng.bytes(12)),
    writerChannel, style: activeStyle,
    persistStorage: async () => (await win.navigator.storage?.persist?.()) ?? false,
    openStore: device => openFor(epoch, device),
    keyStoreFor: profile => keysFor(epoch, profile),
    reconnectSigner: args => { lifecycle.assertLive(epoch); return lifecycle.native(epoch, () => reconnectSigner({ ...args, signal: epoch.signal }, () => ordinarySigners.factory(epoch))); },
    connectNip55: args => { lifecycle.assertLive(epoch); return lifecycle.native(epoch, () => connectNip55Signer({ ...args, signal: epoch.signal }, () => ordinarySigners.factory(epoch))); },
    rememberDisconnect: shortNpub => controller.rememberDisconnect(oldConnectionReminder(shortNpub)),
    async openChildKeyStore({ child, profileKey }) {
      lifecycle.assertLive(epoch); const keys = keysFor(epoch, child.id); if (!(await keys.unlockWithKey(profileKey))) throw wrongKey(); return keys;
    },
    onError: error => console.error(error),
  });
  const installRuntime = (epoch: OrdinaryEpoch): void => {
    offRuntime(); rawRuntime = createRuntime(portsFor(epoch));
    offRuntime = rawRuntime.subscribe(session => { const value = session ? wrapSession(session, epoch) : null; for (const listener of [...subscribers]) listener(value); });
  };
  cohort = lifecycle.epoch(); installRuntime(cohort);
  const runtime: Runtime = {
    current: () => { const session = rawRuntime.current(); return session ? wrapSession(session, cohort) : null; },
    openProfile: (profile, opts = {}) => lifecycle.admit(epoch => rawRuntime.openProfile(profile, { ...opts, signal: mergedSignal(epoch, opts.signal) }).then(result => result.ok ? { ...result, session: wrapSession(result.session, epoch) } : result).catch(error => {
      // This is a UI hint only. The private cold route independently proves the
      // original protected bootstrap and complete native image before acting.
      if (error instanceof Error && lifecycle.native(epoch, () => error.name) === 'DeviceSetupOpeningHeld') return { ok: false as const, reason: 'device-setup-pending' as const };
      throw error;
    })),
    closeProfile: () => lifecycle.admit(() => rawRuntime.closeProfile()),
    subscribe: listener => { subscribers.add(listener); return () => { subscribers.delete(listener); }; },
  };
  const setupFor = (epoch: OrdinaryEpoch) => setupPorts({ db, locks, rng: rngFor(epoch), clock: systemClock,
    keyStoreFor: profile => keysFor(epoch, profile), openStore: device => openFor(epoch, device), deleteStore: device => deleteStoreFor(epoch, device),
    origin: win.location.origin, userAgent: win.navigator.userAgent, loadSigners: () => ordinarySigners.factory(epoch) });
  const bindSignIn = (result: Awaited<ReturnType<SetupPorts['signIn']>>, epoch: OrdinaryEpoch, signal: AbortSignal): typeof result => {
    if (result.ok) return result;
    const current = (): void => { lifecycle.assertOrdinary(epoch); if (signal.aborted) throw Object.assign(new Error('ordinary sign-in was cancelled'), { name: 'AbortError' }); };
    return { ...result,
      ...('retry' in result ? { retry: () => { current(); return lifecycle.admitFor(epoch, async () => bindSignIn(await result.retry(), epoch, signal)); } } : {}),
      // Giving up is what a stopped attempt still has to do (spec 01 §4): the screen ends its signal first, so only the epoch is asked about here.
      ...('cancel' in result ? { cancel: () => lifecycle.admitFor(epoch, () => result.cancel()) } : {}),
    };
  };
  const setup: SetupPorts = {
    signIn: (mode, hooks) => lifecycle.admit(async epoch => {
      const signal = mergedSignal(epoch, hooks.signal);
      const result = await setupFor(epoch).signIn(mode, { signal,
        onUri: uri => lifecycle.callback(epoch, () => hooks.onUri(uri)), onChecking: detail => lifecycle.callback(epoch, () => hooks.onChecking(detail)),
        ...(hooks.onCheckingSilently ? { onCheckingSilently: () => lifecycle.callback(epoch, () => hooks.onCheckingSilently!()) } : {}),
        // R7-02: the screen's "Is this you?" question. Dropping it would make every first NIP-55 sign-in fail closed (the sign-in refuses to pair with no way to ask).
        ...(hooks.confirmPerson ? { confirmPerson: (person: string) => lifecycle.callback(epoch, () => hooks.confirmPerson!(person)) } : {}) });
      return bindSignIn(result, epoch, signal);
    }),
    nip55Status: () => lifecycle.admit(epoch => setupFor(epoch).nip55Status()),
    pairAgainPorts: (mode, hooks) => lifecycle.admit(async epoch => {
      const made = await setupFor(epoch).pairAgainPorts(mode, { onUri: uri => lifecycle.callback(epoch, () => hooks.onUri(uri)), onChecking: detail => lifecycle.callback(epoch, () => hooks.onChecking(detail)) });
      return { pair: (client, signal) => lifecycle.admitFor(epoch, () => made.pair(client, mergedSignal(epoch, signal))), checkAllowAlways: signer => lifecycle.admitFor(epoch, () => made.checkAllowAlways(signer)) };
    }),
    answerUsedBefore: (profile, used) => lifecycle.admit(epoch => setupFor(epoch).answerUsedBefore(profile, used)),
    chooseSetup: (profile, answers) => lifecycle.admit(epoch => setupFor(epoch).chooseSetup(profile, answers)),
    removeSetup: profile => lifecycle.admit(epoch => setupFor(epoch).removeSetup(profile)),
    beginJoin: (profile, invite) => lifecycle.admit(epoch => setupFor(epoch).beginJoin(profile, invite)),
    canRemoveSetup: profile => lifecycle.admit(epoch => setupFor(epoch).canRemoveSetup(profile)),
  };
  const controller = new ShellController({
    ordinaryAvailable: () => { try { lifecycle.epoch(); return true; } catch { return false; } },
    runtime,
    db,
    clock: systemClock,
    monotonic: () => performance.now(),
    timers,
    env,
    // Try again on a keychain refusal (desktop): the refusing store, its bound copies and the cached status are dropped, and the shell is asked again.
    ...(desktopKeys ? { refreshKeychain: async (profileId: string) => {
      const stale = stores.get(profileId); stores.delete(profileId);
      try { stale?.lock(); } catch { /* a refusing store holds nothing */ }
      try { const epoch = lifecycle.epoch(); scoped.get(epoch)?.delete(profileId); publicKeys.get(epoch)?.delete(profileId); } catch { /* no live epoch: nothing is bound */ }
      await desktopKeys.refresh(profileId);
    } } : {}),
    // The row as it now is: a lock can have become mandatory since this screen last read it, and a mandatory lock is PIN only (15 §3, §4).
    probe: profileId => lifecycle.admit(async epoch => keyProbe(keysFor(epoch, profileId), (await db.profile(profileId))?.lockRequired === true)),
    onError: error => console.error(error),
  });
  // Child profile creation only (child-profile.ts `prepareChildKeys`): the one caller of `createWithKey`.
  const createChildKeysFor = async (epoch: OrdinaryEpoch, args: Parameters<App['createChildKeyStore']>[0]): Promise<SessionKeyStore> => {
    lifecycle.assertLive(epoch); const { child, profileKey } = args, ks = keysFor(epoch, child.id);
    if (!(await ks.createWithKey(profileKey))) throw wrongKey(); return ks;
  };
  const createChildKeyStore: App['createChildKeyStore'] = args => lifecycle.admit(epoch => createChildKeysFor(epoch, args));
  // One displayed child pairing across ports instances; late work cannot replace a newer code.
  let displayedChildPair: object | null = null;
  const familyPorts: App['familyPorts'] = (ui) => {
    const epoch = lifecycle.epoch(); return lifecycle.callback(epoch, () => { const ports = portsFor(epoch);
    const child = {
      db,
      locks,
      clock: ports.clock,
      rng: ports.rng,
      keyStoreFor: ports.keyStoreFor,
      openChildKeyStore: ports.openChildKeyStore,
      createChildKeyStore: args => lifecycle.admitFor(epoch, () => createChildKeysFor(epoch, args)),
      timers: ports.timers,
      env: ports.env,
      openStore: ports.openStore,
      deleteStore: device => deleteStoreFor(epoch, device),
      confirm: (...args) => lifecycle.callback(epoch, () => ui.confirm(...args)),
      onError: error => console.error(error),
    } satisfies ChildPorts;
    return {
      ...child,
      onChildUri: uri => lifecycle.callback(epoch, () => ui.onChildUri(uri)),
      // Spec 01 §2/§5: a short session to the child's persona, with the guardian device's stable client key; it asks for 4465 only (the child ceiling).
      pairChildSigner: args => lifecycle.admitFor(epoch, async () => {
        const { clientKey, onUri, signal } = args;
        const owner = {}; displayedChildPair = owner;
        try {
          return (await pairSigner({ client: clientKey, relays: SIGNER_RELAYS, origin: win.location.origin, onUri: uri => {
            if (displayedChildPair === owner && !signal.aborted) lifecycle.callback(epoch, () => onUri(uri));
          }, scope: 'child', signal: mergedSignal(epoch, signal) }, () => ordinarySigners.factory(epoch))).signer;
        } finally {
          if (displayedChildPair === owner) {
            displayedChildPair = null;
            // Only the live ordinary screen may clear its code; SDK/resource retirement stays separate.
            if (!epoch.signal.aborted && lifecycle.mode() === 'ordinary') lifecycle.callback(epoch, () => ui.onChildUri(null));
          }
        }
      }),
    };
    });
  };
  const restorePorts: App['restorePorts'] = () => {
    const epoch = lifecycle.epoch(), ports = portsFor(epoch); return ({
    db,
    locks,
    clock: ports.clock,
    rng: ports.rng,
    keyStoreFor: ports.keyStoreFor,
    openStore: ports.openStore,
    deleteStore: device => deleteStoreFor(epoch, device),
    reconnectSigner: ports.reconnectSigner,
    ...(ports.connectNip55 ? { connectNip55: ports.connectNip55 } : {}),
    onError: error => console.error(error),
  }); };
  const rekeyPorts: App['rekeyPorts'] = (ui) => {
    const epoch = lifecycle.epoch(); return lifecycle.callback(epoch, () => { const ports = portsFor(epoch); return ({
    db,
    locks,
    clock: ports.clock,
    rng: ports.rng,
    keyStoreFor: ports.keyStoreFor,
    openStore: ports.openStore,
    deleteStore: device => deleteStoreFor(epoch, device),
    // The old profile's own signer connection is sealed in its KeyStore, which the forgotten lock keeps shut: the person signs in again (a new pairing, spec 15 §4).
    pairSigner: args => lifecycle.admitFor(epoch, () => { const { client, onUri, signal } = args; return pairSigner({ client, relays: SIGNER_RELAYS, origin: win.location.origin, onUri: uri => lifecycle.callback(epoch, () => onUri(uri)), signal: mergedSignal(epoch, signal) }, () => ordinarySigners.factory(epoch)); }),
    reconnectSigner: ports.reconnectSigner,
    checkAllowAlways: signer => lifecycle.admitFor(epoch, async () => (await ordinarySigners.factory(epoch)).checkAllowAlways(signer)),
    // The relays are read before anything is cut (spec 02 §2).
    timers: ports.timers, env: ports.env, ...(ports.outboxEndpoints ? { outboxEndpoints: ports.outboxEndpoints } : {}), ...(ports.loadOutboxTransport ? { loadOutboxTransport: ports.loadOutboxTransport } : {}), ...(ports.monotonic ? { monotonic: ports.monotonic } : {}),
    ...(ui.askChildPin ? { askChildPin: (...args: Parameters<NonNullable<RekeyPorts['askChildPin']>>) => lifecycle.callback(epoch, () => ui.askChildPin!(...args)) } : {}),
    ...(ui.chooseLock ? { chooseLock: (...args: Parameters<NonNullable<RekeyPorts['chooseLock']>>) => lifecycle.callback(epoch, () => ui.chooseLock!(...args)) } : {}),
    onError: error => console.error(error),
  }); }); };
  const storagePersisted = async (): Promise<boolean | null> => {
    try {
      return (await win.navigator.storage?.persisted?.()) ?? null;
    } catch {
      return null;
    }
  };
  // The strict device set-up proofs read a profile's wrapping slots: localStorage in a browser, the native vault image in the Android app (14 §4), per profile either of them in the desktop app (14 §5).
  const setupStrings = (owner: typeof locks): Storage | ReturnType<NonNullable<typeof androidKeys>['deviceSetupStrings']> => androidKeys ? androidKeys.deviceSetupStrings(owner) : desktopKeys ? desktopKeys.deviceSetupStrings(owner, win.localStorage) : win.localStorage;
  const privateDeps = { db, locks, rng: cryptoRng, clock: systemClock, factory: win.indexedDB, keyStoreFor: store, strings: setupStrings(locks) };
  const loadInput = inputTransport ? async () => { const { deviceSetupTargetInputPorts } = await import('../setup/device-setup-ports'); return deviceSetupTargetInputPorts(privateDeps, inputTransport); } : undefined;
  const privateController = <T extends { close(): void | Promise<void> }>(kind: 'target' | 'source', value: T): T => bindPrivateSetupController(value, { kind, mode: lifecycle.mode, resources, checkSignerRetirement: checkDeviceSetupSignerRetirement });
  type SourceRecord = { epoch: OrdinaryEpoch; context: Readonly<DeviceSetupNativeSourceIdentity>; controller: ReturnType<typeof createDeviceSetupSource> };
  const sourceEntries = new WeakMap<object, { record: SourceRecord | null }>();
  // Spec 06 §5 (a), M4 task 6: while the source ceremony is open, the composition's collector reads the hellos addressed to this device from the family's
  // relays (the ones its QR names) and offers each distinct one, one at a time, to the bound controller; the collector waits for each judgement before reading
  // on, so nothing piles up here. Its status (and a failure) shows on the ceremony. Closing it first stops the collector and waits for it.
  const withHelloCollector = (controller: ReturnType<typeof createDeviceSetupSource>, core: ReturnType<ProfileSession['fathom']>, device: string): ReturnType<typeof createDeviceSetupSource> => {
    const storage = core.snapshot()?.ledger.record.storage;
    if (!helloCollector || storage?.mode !== 2) return controller;
    const stop = new win.AbortController();
    // The collector stops as soon as the ceremony has nothing more to judge, however it ended (F3 of the task-6 review): a QR that expired, a binding, a held
    // ceremony or the facade's close all end it here, not only this wrapper's close, so the network lock is released at once.
    const judging = controller.judging as AbortSignal | undefined;
    if (judging?.aborted) stop.abort(); else judging?.addEventListener('abort', () => stop.abort(), { once: true });
    let queue = Promise.resolve();
    const accept = (wire: string): Promise<void> => {
      if (stop.signal.aborted) return Promise.resolve();
      return queue = queue.then(() => stop.signal.aborted ? undefined : controller.receive(wire)).then(() => {}, () => {});
    };
    const report = (status: 'reading' | 'failed' | 'flooded'): void => { if (!stop.signal.aborted) controller.report(status); };
    const collecting = Promise.resolve().then(() => helloCollector.collect.call(undefined, Object.freeze({ relays: Object.freeze([...storage.relays]), device, signal: stop.signal, accept, report,
      authenticate: (input: { endpoint: string; challenge: string }, signal: AbortSignal) => core.authenticateRelay(input, signal) }))).catch(() => { report('failed'); });
    let closing: Promise<void> | null = null;
    const close = (): Promise<void> => closing ??= (async () => { stop.abort(); await collecting; await queue; await controller.close(); })();
    return Object.freeze(Object.defineProperties({}, { ...Object.getOwnPropertyDescriptors(controller), close: { value: close, enumerable: true } })) as ReturnType<typeof createDeviceSetupSource>;
  };
  // Device set-up's key proofs run over the browser keystore and, in the Android and desktop apps, over the vault image (*/device-setup-wrapping.ts).
  // Guardian-issued child set-up runs in the browser and the Android app. It has had no trial in the desktop app: adult set-up is open there, and a child's stays refused until it has its own (02 §3).
  const childSetupGuard = (): void => { if (desktopKeys) throw Object.assign(new Error('Child device setup is unavailable in this app'), { name: 'NotSupported' }); };
  const deviceSetup: App['deviceSetup'] = {
    clock: Object.freeze({ nowSeconds: () => systemClock.nowSeconds() }), mode: lifecycle.mode, subscribe: lifecycle.subscribe,
    camera: () => { return lifecycle.target(async () => {
      const { createDeviceSetupCameraTarget } = await import('../setup/device-setup-target.svelte');
      return privateController('target', createDeviceSetupCameraTarget(async () => {
        await askKeychain();
        const { deviceSetupTargetPorts } = await import('../setup/device-setup-ports');
        return deviceSetupTargetPorts({ ...privateDeps, origin: win.location.origin });
      }, async () => { const { deviceSetupTargetHelloPorts } = await import('../setup/device-setup-ports'); return deviceSetupTargetHelloPorts(privateDeps); }, helloTransport ? async () => { const { deviceSetupTargetHelloTransferPorts } = await import('../setup/device-setup-ports'); return deviceSetupTargetHelloTransferPorts(privateDeps, helloTransport); } : undefined, loadInput));
    }); },
    pending: () => { return lifecycle.target(async () => {
      const { createDeviceSetupPendingTarget } = await import('../setup/device-setup-pending.svelte');
      return privateController('target', createDeviceSetupPendingTarget(async profile => {
        await askKeychain(profile);
        const fixed = await import('../setup/device-setup-ports');
        return { route: privateDeps, hello: fixed.deviceSetupTargetHelloPorts(privateDeps), transfer: helloTransport ? fixed.deviceSetupTargetHelloTransferPorts(privateDeps, helloTransport) : undefined, remove: privateDeps, recordRemovalReminder: () => controller.rememberDisconnect(null), initial: fixed.deviceSetupTargetResumePorts(privateDeps), prepare: fixed.deviceSetupTargetPreparePorts(privateDeps),
          install: fixed.deviceSetupTargetInstallPorts(privateDeps), complete: fixed.deviceSetupTargetCompletePorts(privateDeps), retire: fixed.deviceSetupTargetRetirePorts(privateDeps) };
      }, loadInput));
    }); },
    initialContinuation: () => { return lifecycle.target(async () => {
      const { createDeviceSetupTargetContinuation } = await import('../setup/device-setup-target.svelte');
      return privateController('target', createDeviceSetupTargetContinuation(async profile => { await askKeychain(profile); const { deviceSetupTargetResumePorts } = await import('../setup/device-setup-ports'); return deviceSetupTargetResumePorts(privateDeps); }, async () => { const { deviceSetupTargetHelloPorts } = await import('../setup/device-setup-ports'); return deviceSetupTargetHelloPorts(privateDeps); }, helloTransport ? async () => { const { deviceSetupTargetHelloTransferPorts } = await import('../setup/device-setup-ports'); return deviceSetupTargetHelloTransferPorts(privateDeps, helloTransport); } : undefined, loadInput));
    }); },
    source: () => {
      const retained: { record: SourceRecord | null } = { record: null };
      const entry = lifecycle.source(async (_signal, epoch) => {
        lifecycle.assertLive(epoch); _signal.throwIfAborted();
        const session = rawRuntime.current(); if (!session || session.profile.role === 'child') throw Object.assign(new Error('source profile is unavailable'), { name: 'AbortError' });
        const context = Object.freeze({ profile: session.profile.id, person: session.profile.person, device: session.profile.device });
        // A save landing during the ceremony would end it (runtime.ts, `sessionFactHolds`): this device's own `device.session` and `batch` saves stand aside until the ceremony closes. Entering waits for what is
        // already in the write queue. A hold that fails has let itself go, so this `await` needs no `try`; from here on every path ends in `release`, a close that rejects included.
        const release = await session.holdSessionFact();
        try {
          const { createDeviceSetupSource } = await import('../setup/device-setup-source.svelte');
          lifecycle.assertLive(epoch); _signal.throwIfAborted();
          const core = session.fathom(), controller = createDeviceSetupSource(core, systemClock);
          retained.record = { epoch, context, controller };
          const shown = withHelloCollector(privateController('source', controller), core, context.device);
          const close = (): Promise<void> => Promise.resolve().then(() => shown.close()).finally(release);
          return Object.freeze(Object.defineProperties({}, { ...Object.getOwnPropertyDescriptors(shown), close: { value: close, enumerable: true } })) as typeof shown;
        } catch (error) { release(); throw error; }
      });
      sourceEntries.set(entry, retained); return entry;
    },
    childSource: child => {
      if (isAndroid || isDesktop) childSetupGuard();
      return lifecycle.source(async (signal, epoch) => {
        lifecycle.assertLive(epoch); signal.throwIfAborted();
        const session = rawRuntime.current(); if (!session || session.profile.role === 'child') throw Object.assign(new Error('source profile is unavailable'), { name: 'AbortError' });
        const { createChildDeviceSetupSource } = await import('../setup/child-device-setup-source.svelte');
        lifecycle.assertLive(epoch); signal.throwIfAborted();
        return privateController('source', createChildDeviceSetupSource(session.fathom(), child, { ...(helloCollector ? { collect: helloCollector.collect } : {}), ...(sourceTransport ? { send: sourceTransport.send } : {}) }));
      });
    },
    childCamera: () => {
      if (isAndroid || isDesktop) childSetupGuard();
      return lifecycle.target(async () => {
        const { createChildDeviceSetupTarget } = await import('../setup/child-device-setup-target.svelte');
        // The ordinary cohort is retired while a target is set up: the install opens the new profile's KeyStore and database natively, as first run does.
        const openStore = async (devicePubkey: string) => { const { openIdbStore } = await import('../../platform/idb/idb-store'); return openIdbStore({ factory: win.indexedDB, devicePubkey }); };
        return privateController('target', createChildDeviceSetupTarget({ ...(helloTransport ? { send: helloTransport.send } : {}), ...(inputTransport ? { collect: inputTransport.collect } : {}),
          install: { db, rng: cryptoRng, clock: systemClock, locks, keyStoreFor: store, openStore, deleteStore: devicePubkey => deleteIdbStore({ factory: win.indexedDB, devicePubkey }) } }));
      });
    },
    sourceDeliveryAvailable: () => sourceTransport !== undefined,
    sourceTransfer: entry => {
      // Weak identity admission precedes every caller getter. The original
      // ceremony must be physically closed, and its actual cohort/profile must
      // still be current before this separate owner retires that cohort.
      if (lifecycle.mode() !== 'ordinary' || !sourceTransport) throw Object.assign(new Error('source delivery is unavailable'), { name: 'AbortError' });
      const retained = sourceEntries.get(entry), record = retained?.record, session = rawRuntime.current();
      if (!record || record.epoch !== lifecycle.epoch() || !session || session.profile.id !== record.context.profile || session.profile.person !== record.context.person || session.profile.device !== record.context.device) throw Object.assign(new Error('source delivery selection is stale'), { name: 'AbortError' });
      const view = record.controller.state, staged = view.staged, fact = view.bound?.fact ?? view.selected?.fact;
      if (view.phase !== 'closed' || !staged || staged.pending !== 0 || staged.fact !== fact || view.retirement === 'held') throw Object.assign(new Error('source delivery preparation is incomplete'), { name: 'AbortError' });
      const context = record.context, selected = staged.fact, dispatch = sourceTransport.send;
      sourceEntries.delete(entry);
      return lifecycle.sourceTransfer(async signal => {
        const [{ createDeviceSetupNativeSourceReaderFactory, readDeviceSetupSourceAuthKey }, { createDeviceSetupSourceDelivery }, { deviceSetupAuth }] = await Promise.all([
          import('../../app/device-setup-source-reader'), import('../setup/device-setup-source-delivery.svelte'), import('../../core/sync/device-setup-auth'),
        ]);
        if (signal.aborted) throw Object.assign(new Error('source delivery was cancelled'), { name: 'AbortError' });
        const native = { factory: win.indexedDB, strings: setupStrings(nativeLocks), locks: nativeLocks, clock: systemClock };
        const open = createDeviceSetupNativeSourceReaderFactory(native, context);
        // Spec 02 §3, 05 §6 (M4 task 6): a relay's AUTH is answered with this device's key, read under its native owners only when a relay first asks (no
        // reader or writer is held while the packet crosses the network) and wiped when the send settles.
        // Which relays took which wire, across every "send again" of this delivery: only what lacks quorum is sent again (02 §3).
        const delivered = new Map<string, Set<string>>();
        const send = async (input: Parameters<DeviceSetupSourceTransferPorts['send']>[0]): Promise<void> => {
          const held: { key: Promise<import('../../core/events/fact-event').DeviceKey> | null } = { key: null }; let done = false;
          const authenticate = async (auth: { endpoint: string; challenge: string }, authSignal: AbortSignal): Promise<import('../../core/sync/device-auth').RelayAuthResult> => {
            if (done) return { kind: 'unavailable', reason: 'closed' };
            const reading = held.key ??= readDeviceSetupSourceAuthKey(native, context, input.signal);
            // A failed key read (another command holding the writer, say) is not kept: the next AUTH reads again.
            let device; try { device = await reading; } catch { if (held.key === reading) held.key = null; return { kind: 'unavailable', reason: input.signal.aborted ? 'cancelled' : 'not-writer' }; }
            return done ? { kind: 'unavailable', reason: 'closed' } : deviceSetupAuth(device, () => systemClock.nowSeconds())(auth, authSignal);
          };
          try { await dispatch.call(undefined, Object.freeze({ wires: input.wires, index: input.index, relays: input.relays, signal: input.signal, authenticate, delivered })); }
          finally { done = true; (await held.key?.catch(() => null))?.secretKey.fill(0); }
        };
        return privateController('source', createDeviceSetupSourceDelivery(Object.freeze({ open, clock: systemClock, send }), selected, signal));
      });
    },
  };
  // A child's profile that was replaced (spec 01 §7) and that a stop kept from being deleted whole: it isn't in the list any more, and goes now. What fails is tried again at the next start.
  void (async () => {
    if (!(await db.profiles()).some((row) => row.replaced?.length)) return;
    const { clearReplaced } = await import('../../app/child-device-setup');
    await clearReplaced({ db, locks, keyStoreFor: store, deleteStore: devicePubkey => deleteIdbStore({ factory: win.indexedDB, devicePubkey }) });
  })().catch(() => {});
  let disposing: Promise<void> | null = null;
  // spec 14 §5: automatic backup runs in the desktop app only, at unlock and on a timer.
  const stopAutoBackup = import.meta.env.VITE_FATHOM_TARGET === 'desktop' ? (await import('../desktop/auto-backup-runner')).startAutoBackup(win as Window & typeof globalThis, { db, subscribe: runtime.subscribe }) : null;
  const dispose = (): Promise<void> => {
    stopAutoBackup?.();
    if (disposing) return disposing;
    let yes!: () => void, no!: (error: unknown) => void;
    const completion = new Promise<void>((resolve, reject) => { yes = resolve; no = reject; });
    disposing = completion; void completion.catch(() => {});
    let failed = false, failure: unknown;
    const latch = (error: unknown): void => { if (!failed) { failed = true; failure = error; } };
    // Fence admission and publish the physical retirement before controller
    // cleanup or mode observers can synchronously reenter this same App.
    let retirement: Promise<void>;
    try { retirement = lifecycle.dispose(); } catch (error) { latch(error); retirement = Promise.resolve(); }
    void (async () => {
      try { controller.stop(); } catch (error) { latch(error); }
      try { await retirement; } catch (error) { latch(error); }
      try { await db.close(); } catch (error) { latch(error); }
      if (failed) throw failure;
    })().then(yes, no); return completion;
  };
  return { controller, runtime, db, dispose, timers, lockChange: { locks, timers }, setup, createChildKeyStore, keyStore: publicKeysFor, keyWrapping: profileId => desktopKeys?.wrapping(profileId) ?? null, familyPorts, restorePorts, rekeyPorts, storagePersisted,
    ordinary: run => lifecycle.admit(epoch => run(epoch.signal)), deviceSetup, device: deviceInfo(win.navigator.userAgent) };
}
