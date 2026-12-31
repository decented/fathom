import { goto } from '$app/navigation';
import type { RemoveSetupResult } from '../../app/first-run';
import type { PairAgainResult } from '../../app/pair-again';
import type { ReleaseNip55Result } from '../../app/runtime';
import type { SetupPorts, SignInHooks, SignInMode } from '../setup/ports';
import { activeStyle, type Style } from '../style';
import { BOOT_WAIT_MS, type BootProblem, bootProblemOf } from './boot';
import { BOOTING, type ShellState } from './controller';
import { type App, type AppComposition, createApp } from './root';
import { DEFAULT_WEEK_START, readWeekStart, type WeekDay, writeWeekStart } from './week-start';

// The shell as Svelte state (plan Task 12 as-built, Task 13): `t()` is not reactive, so the style the page is painted with is a $state that
// the layout keys on, and every controller change is mirrored into a $state.raw snapshot. A style change that arrives while an editor
// is open (a settings change synced from another tab) is applied only when the editor closes (spec 14 §7: the page is never replaced under a person mid-entry).

type SetupEntry = ReturnType<App['deviceSetup']['camera']> | ReturnType<App['deviceSetup']['source']> | ReturnType<App['deviceSetup']['pending']> | ReturnType<App['deviceSetup']['sourceTransfer']>
  | ReturnType<App['deviceSetup']['childSource']> | ReturnType<App['deviceSetup']['childCamera']>;
/** `closeRejected`: the entry's close rejected (its `ready` failed, or what it closes did not retire), so the entry keeps that rejection and Back can only return it; the page has to be loaded again.
 * Not set when the close was fine and a later step failed (the route change or the profile reload), which Back tries again. */
type SetupBase = { clock: App['deviceSetup']['clock']; timers: App['timers']; failed: boolean; error: unknown; closeRejected?: boolean };
export type DeviceSetupOwner = SetupBase & (
  { kind: 'camera'; entry: ReturnType<App['deviceSetup']['camera']>; value: Awaited<ReturnType<App['deviceSetup']['camera']>['ready']> | null }
  | { kind: 'source'; entry: ReturnType<App['deviceSetup']['source']>; value: Awaited<ReturnType<App['deviceSetup']['source']>['ready']> | null; deliveryAvailable: boolean }
  | { kind: 'source-transfer'; entry: ReturnType<App['deviceSetup']['sourceTransfer']>; value: Awaited<ReturnType<App['deviceSetup']['sourceTransfer']>['ready']> | null }
  | { kind: 'pending'; entry: ReturnType<App['deviceSetup']['pending']> | ReturnType<App['deviceSetup']['sourceTransfer']>; value: Awaited<ReturnType<App['deviceSetup']['pending']>['ready']> | null; profile: string; reservation?: string; remove: boolean; removing?: boolean; carryOn?: boolean }
  | { kind: 'child-source'; entry: ReturnType<App['deviceSetup']['childSource']>; value: Awaited<ReturnType<App['deviceSetup']['childSource']>['ready']> | null; name: string }
  | { kind: 'child-camera'; entry: ReturnType<App['deviceSetup']['childCamera']>; value: Awaited<ReturnType<App['deviceSetup']['childCamera']>['ready']> | null }
);

class Shell {
  /** The controller's latest state. */
  snap = $state.raw<ShellState>(BOOTING);
  /** The style the page is painted with; `{#key shell.painted}` remounts the app when it changes. */
  painted = $state<Style>(activeStyle.get());
  /** The app could not start (spec 01 §4): the device database would not open, or is still held by another tab. Null while all is well. */
  boot = $state<BootProblem | null>(null);
  /** A newer tab upgraded the databases (spec 14 §7): this tab's drafts are saved and its connections closed, and the person is asked to reload. */
  updatedElsewhere = $state(false);
  /** The day "This week" starts on (device setting `week-start`, spec 05 §4, 08 §3): 0 = Sunday .. 6 = Saturday. Monday until the setting has been read. */
  weekStart = $state<WeekDay>(DEFAULT_WEEK_START);
  private app: App | null = null;
  privateSetup = $state.raw<DeviceSetupOwner | null>(null);
  setupMode = $state<ReturnType<App['deviceSetup']['mode']>>('ordinary');
  private retiring: Promise<void> | null = null;
  private finishingSetup: { entry: SetupEntry; promise: Promise<void> } | null = null;
  private saving: Promise<void> | null = null;
  private stops: (() => void)[] = [];
  private latest: Style = activeStyle.get();
  private generation = 0;

  /** Opens the device and shows what it calls for. Returns after the first screen is decided. */
  async start(composition: AppComposition = {}): Promise<void> {
    const generation = ++this.generation;
    // A database another (older) tab still holds open never settles its open: after a while the person is told, and the message goes if it opens after all.
    const waiting = setTimeout(() => { if (generation === this.generation) this.boot ??= 'waiting'; }, BOOT_WAIT_MS);
    let app: App;
    try {
      const retiring = this.retiring;
      if (retiring) { await retiring; if (this.retiring === retiring) this.retiring = null; }
      if (generation !== this.generation) return;
      const deviceSetupHelloTransport = composition.deviceSetupHelloTransport;
      if (generation !== this.generation) return;
      const deviceSetupSourceTransport = composition.deviceSetupSourceTransport;
      if (generation !== this.generation) return;
      const deviceSetupInputTransport = composition.deviceSetupInputTransport;
      if (generation !== this.generation) return;
      const deviceSetupHelloCollector = composition.deviceSetupHelloCollector;
      if (generation !== this.generation) return;
      app = await createApp(window, { onVersionChange: () => this.versionChanged(), deviceSetupHelloTransport, deviceSetupSourceTransport, deviceSetupInputTransport, deviceSetupHelloCollector });
    } catch (e) {
      if (generation !== this.generation) return;
      console.error(e);
      this.boot = bootProblemOf(e);
      return;
    } finally {
      clearTimeout(waiting);
    }
    // A version change may arrive while createApp is still opening its connections.
    if (generation !== this.generation || this.updatedElsewhere) {
      await app.dispose().catch(() => {});
      return;
    }
    this.boot = null;
    this.app = app; this.setupMode = app.deviceSetup.mode(); this.privateSetup = null;
    this.stops.push(app.deviceSetup.subscribe(mode => { this.setupMode = mode; if (mode !== 'ordinary') app.controller.activity(); }));
    void readWeekStart(app.db).then((day) => { if (generation === this.generation) this.weekStart = day; }, (e) => { if (generation === this.generation) console.error(e); });
    this.stops.push(app.controller.subscribe((s) => (this.snap = s)));
    this.snap = app.controller.state;
    this.stops.push(activeStyle.subscribe((style) => this.repaint(style)));
    try {
      await app.controller.start();
    } catch (e) {
      if (generation !== this.generation) return;
      console.error(e);
      this.boot = bootProblemOf(e);
    }
  }

  /**
   * A newer tab wants to upgrade the databases (spec 14 §7: the app never breaks under a person mid-entry): the message goes up at once, the open session's drafts
   * are written (every connection of this tab waits on the same save, then closes), so what was being written is a draft the reloaded tab offers.
   */
  private versionChanged(): Promise<void> {
    this.updatedElsewhere = true;
    if (this.saving) return this.saving;
    const app = this.app;
    // Root disposal fences before clearing UI and keeps actual cleanup owned,
    // including a private controller and SDK work beyond ordinary close caps.
    const closing = app?.dispose() ?? this.retiring ?? Promise.resolve();
    this.stop(); this.snap = BOOTING;
    this.saving = closing.catch(() => {});
    return this.saving;
  }

  stop(): void {
    ++this.generation;
    for (const stop of this.stops.splice(0)) stop();
    const app = this.app;
    if (app) { this.retiring = app.dispose(); void this.retiring.catch(() => {}); }
    this.app = null; this.privateSetup = null; this.setupMode = 'retiring';
  }

  private repaint(style: Style): void {
    this.latest = style;
    if (this.privateSetup !== null || this.setupMode !== 'ordinary') return;
    if (this.app === null) {
      this.painted = style;
      return;
    }
    this.app.controller.whenNotEditing(() => (this.painted = this.latest));
  }

  /**
   * Saves are held: another tab is the writer (spec 05 §4), or a restored profile's recovery has not finished (spec 01 §4 "Resuming, in detail"). Editors and the buttons that save read
   * this; `finishingRestore` says which, for the words.
   */
  get editsHeld(): boolean {
    const s = this.snap.sessionState;
    return s?.readOnly === true || s?.finishingRestore === true;
  }
  /** The open profile's restore is not finished: the app says so and holds new saves. */
  get finishingRestore(): boolean {
    return this.snap.sessionState?.finishingRestore === true;
  }

  /** Readiness is reactive through the shell snapshot, even before app assignment. */
  get ready(): boolean { return this.snap.screen !== 'booting' && this.app !== null; }
  private canStartSetup(): App | null {
    return this.app && this.privateSetup === null && this.setupMode === 'ordinary' ? this.app : null;
  }
  private async activateSetup(owner: DeviceSetupOwner): Promise<void> {
    const app = this.app; this.privateSetup = owner;
    try {
      const value = await owner.entry.ready;
      if (this.app !== app || this.privateSetup?.entry !== owner.entry) { await owner.entry.close().catch(() => {}); return; }
      // The value comes from this exact discriminated owner's closed factory.
      this.privateSetup = { ...owner, value } as DeviceSetupOwner;
      // `ready` failed, so the entry's close rejects with that same failure for good (`setup-lifecycle.ts`): Back could only return it.
    } catch (error) { if (this.app === app && this.privateSetup?.entry === owner.entry) this.privateSetup = { ...owner, failed: true, error, closeRejected: true }; }
  }
  startDeviceSetupCamera(): Promise<void> {
    const app = this.canStartSetup(); if (!app) return Promise.resolve();
    return this.activateSetup({ kind: 'camera', entry: app.deviceSetup.camera(), value: null, clock: app.deviceSetup.clock, timers: app.timers, failed: false, error: null });
  }
  /** A guardian sets up a device for a child (spec 01 §7, M4 task 10). */
  startChildDeviceSetup(child: string, name: string): Promise<void> {
    const app = this.canStartSetup(); if (!app) return Promise.resolve();
    return this.activateSetup({ kind: 'child-source', entry: app.deviceSetup.childSource(child), value: null, name, clock: app.deviceSetup.clock, timers: app.timers, failed: false, error: null });
  }
  /** A child's new device scans the guardian's child code (M4 task 10). */
  startChildDeviceCamera(): Promise<void> {
    const app = this.canStartSetup(); if (!app) return Promise.resolve();
    return this.activateSetup({ kind: 'child-camera', entry: app.deviceSetup.childCamera(), value: null, clock: app.deviceSetup.clock, timers: app.timers, failed: false, error: null });
  }
  /** What has to be so before a set-up code is asked for (02 §3), while the family's sync still runs: opening the set-up stops it. Null once `signal` ends it. */
  async readyForDeviceSetupSource(signal: AbortSignal): Promise<Awaited<ReturnType<typeof import('../../app/ready-for-new-device')['readyForNewDevice']>>> {
    const app = this.canStartSetup(), session = this.snap.session;
    try { if (app && session) return await (await import('../../app/ready-for-new-device')).readyForNewDevice(session, { clock: app.deviceSetup.clock, timers: app.timers }, signal); }
    catch { /* the session closed meanwhile, or a part of the app is missing: no set-up is opened */ }
    return signal.aborted ? null : { ready: false, reason: 'not-yet' };
  }
  startDeviceSetupSource(): Promise<void> {
    const app = this.canStartSetup(); if (!app) return Promise.resolve();
    return this.activateSetup({ kind: 'source', entry: app.deviceSetup.source(), value: null, deliveryAvailable: app.deviceSetup.sourceDeliveryAvailable(), clock: app.deviceSetup.clock, timers: app.timers, failed: false, error: null });
  }
  /** The next part of the source's setup data, for this exact owner (02 §3). */
  async stageDeviceSetupSource(entry: ReturnType<App['deviceSetup']['source']>): Promise<void> {
    const owner = this.privateSetup;
    if (owner?.kind === 'source' && owner.entry === entry && owner.value) await owner.value.stage();
  }
  async transferDeviceSetupSource(entry: ReturnType<App['deviceSetup']['source']>): Promise<void> {
    const owner = this.privateSetup, app = this.app, generation = this.generation;
    if (!app || owner?.kind !== 'source' || owner.entry !== entry || !owner.value || !owner.deliveryAvailable || this.finishingSetup) return;
    let closeRejected = false;
    try {
      // Keep the old private route mounted while its real ceremony retires.
      // Back/stop/version-change may win that await; none may start a new child.
      try { await entry.close(); } catch (error) { closeRejected = true; throw error; }
      if (this.app !== app || this.generation !== generation || this.privateSetup?.entry !== entry || this.finishingSetup || this.updatedElsewhere) return;
      const delivery = app.deviceSetup.sourceTransfer(entry);
      await this.activateSetup({ kind: 'source-transfer', entry: delivery, value: null, clock: app.deviceSetup.clock, timers: app.timers, failed: false, error: null });
    } catch (error) { if (this.app === app && this.generation === generation && this.privateSetup?.entry === entry && !this.finishingSetup) this.privateSetup = { ...owner, failed: true, error, closeRejected }; }
  }
  /** `removing`: the picker's row is already marked for removal, so the screen offers Remove only (02 §3). */
  continueDeviceSetup(profile: string, reservation?: string, remove = false, removing = false): Promise<void> {
    const app = this.canStartSetup(); if (!app) return Promise.resolve();
    return this.activateSetup({ kind: 'pending', entry: app.deviceSetup.pending(), value: null, profile, ...(reservation ? { reservation } : {}), remove, ...(removing ? { removing } : {}),
      clock: app.deviceSetup.clock, timers: app.timers, failed: false, error: null });
  }
  /** Continue on the new device once its setup data is stored (02 §3): what Back and the saved setup's Continue do, in one press, and the person's press also asks for the finishing. */
  async finishStoredDeviceSetup(entry: ReturnType<App['deviceSetup']['camera']>, profile: string, reservation: string): Promise<void> {
    await this.finishDeviceSetup(entry);
    const app = this.canStartSetup(); if (!app) return;
    await this.activateSetup({ kind: 'pending', entry: app.deviceSetup.pending(), value: null, profile, reservation, remove: false, carryOn: true, clock: app.deviceSetup.clock, timers: app.timers, failed: false, error: null });
  }
  finishDeviceSetup(entry: SetupEntry | undefined = this.privateSetup?.entry): Promise<void> {
    const owner = this.privateSetup, app = this.app;
    if (!entry || !owner || owner.entry !== entry || !app) return Promise.resolve();
    if (this.finishingSetup?.entry === entry) return this.finishingSetup.promise;
    let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; });
    const finishing = { entry, promise }; this.finishingSetup = finishing;
    const settled = (): void => { if (this.finishingSetup === finishing) this.finishingSetup = null; resolve(); };
    void (async () => {
      let closeRejected = false;
      try {
        try { await entry.close(); } catch (error) { closeRejected = true; throw error; }
        if (this.app !== app || this.privateSetup?.entry !== entry) return;
        // Change the route while its children remain hidden, so a handoff route
        // cannot mount again and restart a just-closed setup.
        await goto(owner.kind === 'source' || owner.kind === 'source-transfer' || owner.kind === 'child-source' ? '/settings' : '/', { replaceState: true });
        if (this.app !== app || this.privateSetup?.entry !== entry) return;
        // Refresh before exposing ordinary routes: the old empty-device snapshot
        // would otherwise redirect to Welcome while the new profile is loading.
        if (owner.kind === 'source' || owner.kind === 'child-source') { await app.controller.refreshProfile(); app.controller.activity(); }
        else if (owner.kind === 'source-transfer') { await app.controller.reopen(); app.controller.activity(); }
        else await app.controller.reload();
        if (this.app !== app || this.privateSetup?.entry !== entry) return;
        this.privateSetup = null; if (this.finishingSetup === finishing) this.finishingSetup = null; this.repaint(this.latest);
      } catch (error) { if (this.app === app && this.privateSetup?.entry === entry) this.privateSetup = { ...owner, failed: true, error, closeRejected }; }
    })().then(settled, settled); return promise;
  }

  // ---- what the screens call --------------------------------------------------------------------------------------------------
  activity = (): void => this.app?.controller.activity();
  choose = (id: string): Promise<void> => this.app?.controller.choose(id) ?? Promise.resolve();
  unlock = (secret: string): Promise<void> => this.app?.controller.unlock(secret) ?? Promise.resolve();
  unlockBiometric = (): Promise<void> => this.app?.controller.unlockBiometric() ?? Promise.resolve();
  lockNow = (): Promise<void> => this.app?.controller.lockNow() ?? Promise.resolve();
  showPicker = (): Promise<void> => this.app?.controller.showPicker() ?? Promise.resolve();
  reload = (): Promise<void> => this.app?.controller.reload() ?? Promise.resolve();
  /** Own imports, the actual flow body and late finally cleanup as one ordinary admission. */
  ordinary<T>(run: (signal: AbortSignal) => T | PromiseLike<T>): Promise<T> {
    if (!this.app) return Promise.reject(Object.assign(new Error('the shell is not running'), { name: 'AbortError' }));
    return this.app.ordinary(run);
  }
  /** What the first-run screens call (plan Task 14); null until the shell has started. */
  get setup(): SetupPorts | null {
    return this.app?.setup ?? null;
  }
  /** Reads the unfinished setups again; the first-run screens call it after each step. */
  refreshSetups = (): Promise<void> => this.app?.controller.refreshSetups() ?? Promise.resolve();
  /** The person asked to try again now (spec 03 §3: a refusal is retried only then). A press only: over NIP-55 it may open My Signet (01 §2). */
  retryWork = (): void => this.snap.session?.retry();
  /** A timer checks one piece of pending work again. It can't open My Signet (01 §2). */
  recheckWork = (id: string): void => this.snap.session?.recheckPending(id);
  /**
   * Remove an unfinished setup (spec 01 §4 "Resuming, in detail"): its profile is closed first, then its keys, database and row go, and the
   * shell reads the device again. Null before the shell has started.
   */
  async removeSetup(profileId: string): Promise<RemoveSetupResult | null> {
    const app = this.app;
    if (!app) return null;
    if (this.snap.profile?.id === profileId) await app.controller.showPicker();
    const result = await app.setup.removeSetup(profileId);
    // The reminder to disconnect in My Signet is saved before the device is read again, so the screen that follows (the picker, the welcome, or
    // the app itself when one profile is left) shows it (spec 01 §4 "Resuming, in detail": kept until shown).
    if (result.removed) await app.controller.rememberDisconnect(result.disconnect?.shortNpub ?? null);
    await app.controller.reload();
    return result;
  }
  /** A setup was removed some other way (a sign-in given up): the person is still told to disconnect it in My Signet. */
  rememberDisconnect = (shortNpub: string | null): Promise<void> => this.app?.controller.rememberDisconnect(shortNpub) ?? Promise.resolve();
  /** Pairs the open profile with its signer again (spec 01 §2). Null when no session is open. */
  pairAgain = async (mode: SignInMode, hooks: Omit<SignInHooks, 'signal'>, signal: AbortSignal, replace = false): Promise<PairAgainResult | null> => {
    const app = this.app, session = this.snap.session;
    if (!app || !session) return null;
    return session.pairAgain(await app.setup.pairAgainPorts(mode, hooks), signal, { replace });
  };
  /** The person has confirmed moving away from a My Signet that has gone (spec 01 §2). The session clears only the link, and refuses if the signer is back. */
  releaseNip55Link = (): Promise<ReleaseNip55Result | null> => this.snap.session?.releaseNip55Link() ?? Promise.resolve(null);
  /** The person has read the reminder on show. */
  dismissReminders = (): Promise<void> => this.app?.controller.dismissReminders() ?? Promise.resolve();
  /** Whether Remove would go ahead for this setup (`canRemoveSetup`); the screens offer Remove only when it would. */
  canRemoveSetup = (profileId: string): Promise<boolean> => this.app?.setup.canRemoveSetup(profileId) ?? Promise.resolve(false);
  /** The person switcher (spec 15 §1): whose space the screens show. Read `shell.snap.viewing`. */
  setViewing = (person: string): void => this.app?.controller.setViewing(person);

  /** Device settings (spec 05 §4), opaque strings by key: what the Today screen reads for the last export and the export reminder (plan Task 18). Empty before the shell has started. */
  setting = (key: string): Promise<string | null> => this.app?.db.setting(key) ?? Promise.resolve(null);
  putSetting = (key: string, value: string | null): Promise<void> => this.app?.db.putSetting(key, value) ?? Promise.resolve();

  /** Saves the week-start device setting and applies it to the screens at once. False when it could not be saved. */
  async setWeekStart(day: WeekDay): Promise<boolean> {
    const db = this.app?.db;
    if (!db) return false;
    try {
      await writeWeekStart(db, day);
      this.weekStart = day;
      return true;
    } catch (e) {
      console.error(e);
      return false;
    }
  }

  // ---- Settings (plan Task 19) -----------------------------------------------------------------------------------------------------
  /** The device store, for the Settings screens' registry and device-settings reads and writes. Null before the shell has started. */
  get db(): App['db'] | null {
    return this.app?.db ?? null;
  }
  /** A profile's KeyStore object, for the app lock's change, biometric and turn-off (spec 15 §4). Null before the shell has started. */
  keyStore = (profileId: string): ReturnType<App['keyStore']> | null => this.app?.keyStore(profileId) ?? null;
  /** What a change of a profile's lock takes, so that two tabs never make one at once (spec 15 §4). Null before the shell has started. */
  get lockChange(): App['lockChange'] | null {
    return this.app?.lockChange ?? null;
  }
  /** Desktop app only: where the profile's keys are wrapped (spec 14 §5); null elsewhere. */
  keyWrapping = (profileId: string): ReturnType<App['keyWrapping']> => this.app?.keyWrapping(profileId) ?? null;
  /** The family flows' ports with the screens' confirmation dialog and the child-pairing address (spec 15 §3). Null before the shell has started. */
  familyPorts = (ui: Parameters<App['familyPorts']>[0]): ReturnType<App['familyPorts']> | null => this.app?.familyPorts(ui) ?? null;
  /** The ports a file restore and the forgotten-lock re-key need (plan Task 20). Null before the shell has started. */
  restorePorts = (): ReturnType<App['restorePorts']> | null => this.app?.restorePorts() ?? null;
  rekeyPorts = (ui: Parameters<App['rekeyPorts']>[0]): ReturnType<App['rekeyPorts']> | null => this.app?.rekeyPorts(ui) ?? null;
  storagePersisted = (): Promise<boolean | null> => this.app?.storagePersisted() ?? Promise.resolve(null);
  get device(): App['device'] | null {
    return this.app?.device ?? null;
  }
  /** The open profile's registry row changed (lock set or off, role): the shell reads it again. */
  refreshProfile = (): Promise<void> => this.app?.controller.refreshProfile() ?? Promise.resolve();
  /** The lock or inactivity timeout changed in the device settings: the shell reads both again (spec 15 §3-§4). */
  refreshTimeouts = (): Promise<void> => this.app?.controller.refreshTimeouts() ?? Promise.resolve();
  /** Opens the open profile again with what its row says now (a solo adult who added a child is a guardian: the child pass starts). */
  reopen = (): Promise<void> => this.app?.controller.reopen() ?? Promise.resolve();

  /** Runs `fn` once after `ms` through the runtime's timers; returns the cancel. Does nothing before the shell has started. */
  after = (ms: number, fn: () => void): (() => void) => this.app?.timers.schedule(ms, fn) ?? (() => undefined);

  /** Marks an editor open until the returned function is called. Editors (log, plan) call this so nothing replaces the page under them (spec 14 §7). */
  beginEditing = (): (() => void) => this.app?.controller.beginEditing() ?? (() => undefined);
  /** Calls `fn` shortly before the app locks in the background, until the returned function is called. The lock does not wait for it. */
  onLockSoon = (fn: () => void): (() => void) => this.app?.controller.onLockSoon(fn) ?? (() => undefined);

  /** A navigation the app starts itself: it waits while an editor is open. A person's own click is not routed through here. */
  navigate(href: string, opts: { replaceState?: boolean } = {}): void {
    if (this.updatedElsewhere) return;
    const run = (): void => void goto(href, opts);
    if (this.app) this.app.controller.whenNotEditing(run);
    else run();
  }
}

export const shell = new Shell();
