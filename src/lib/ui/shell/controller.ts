import { hasDeviceSetupReservation, type DeviceDb } from '../../app/device-db';
import { rekeyUnderWay, type UnfinishedRekey, unfinishedRekeys } from '../../app/rekey-state';
import { CorruptSetup, firstRunNeeds, type UnfinishedSetup, unfinishedSetups } from '../../app/first-run';
import { adoptedRole, inactivityMinutes, type ProfileRow } from '../../app/profiles';
import type { OpenFailure, ProfileSession, Runtime, SessionState } from '../../app/runtime';
import type { Environment, Timers } from '../../app/runtime-ports';
import type { Clock, Snapshot } from '../../core';
import { type Member, members } from '../../views/people';
import { addReminder, dismissReminders, readReminders, UNNAMED_CONNECTION } from '../setup/reminder';

// The shell's lifecycle (spec 15 §3 profiles and picker, §4 app lock; M2 plan Task 13): which screen is showing, which profile is
// open, when the app locks and when the profile picker returns. Plain TypeScript with injected ports so it is tested with fakes;
// shell.svelte.ts bridges it into Svelte state. Lock and picker are screens of the layout, never routes, so showing them is not a
// navigation and cannot unmount a route from under an open editor by navigating.

/** Spec 15 §4: the default lock timeout, "returning after the lock timeout (default 5 minutes in the background)". */
export const LOCK_TIMEOUT_MS = 5 * 60_000;

/** The device setting holding the lock timeout in minutes (spec 05 §4 device settings, 15 §4); the default is 5. Settings (plan Task 19) writes it. */
export const LOCK_TIMEOUT_KEY = 'lock-timeout-minutes';
export const DEFAULT_LOCK_TIMEOUT_MINUTES = LOCK_TIMEOUT_MS / 60_000;
export const MAX_TIMEOUT_MINUTES = 1440;
/** How long before a background lock `onLockSoon` tells an open editor, so a recording can be finished into its draft (spec 07 §7). Shorter than the shortest lock timeout, one minute. */
export const LOCK_NOTICE_MS = 30_000;

/**
 * The lock timeout the shell uses, in milliseconds: the device's setting (spec 05 §4), else the 5-minute default of spec 15 §4. This is the one place the
 * value is read (plan Task 13 and Task 19); a value that is not a whole number of minutes from 1 to 1440 counts as nothing saved.
 */
export async function lockTimeoutMs(db: Pick<DeviceDb, 'setting'>): Promise<number> {
  const raw = await db.setting(LOCK_TIMEOUT_KEY);
  const n = raw === null ? NaN : Number(raw);
  return (Number.isInteger(n) && n >= 1 && n <= MAX_TIMEOUT_MINUTES ? n : DEFAULT_LOCK_TIMEOUT_MINUTES) * 60_000;
}

/** Saves the lock timeout, in whole minutes from 1 to 1440 (spec 15 §4). */
export async function setLockTimeoutMinutes(db: Pick<DeviceDb, 'putSetting'>, minutes: number): Promise<void> {
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_TIMEOUT_MINUTES) throw new Error('shell: the lock timeout must be 1-1440 minutes');
  await db.putSetting(LOCK_TIMEOUT_KEY, String(minutes));
}

/** The Family view of the person switcher (spec 15 §1): meaningful in Log and Calendar; a screen with no Family view treats it as the guardian's own space. */
export const FAMILY_VIEW = 'family';

export type Screen = 'booting' | 'none' | 'picker' | 'lock' | 'open' | 'failed';

export interface LockView {
  /** `wrong`: the PIN or passphrase did not match. `biometric`: the biometric prompt did not unlock (use the PIN). `biometric-lockout`: too many tries. `biometric-changed`: the phone's biometrics changed, so the copy has gone. `biometric-required`: the lock became mandatory, so the copy has gone. */
  error: 'wrong' | 'biometric' | 'biometric-lockout' | 'biometric-changed' | 'biometric-required' | null;
  /** Spec 15 §4 `KeyLost`: the profile key is gone, so only the forgotten-lock route helps. */
  lost: boolean;
  /** A biometric wrap is stored for this profile. */
  biometric: boolean;
  /** An unlock is in progress. */
  busy: boolean;
}

export interface ShellState {
  screen: Screen;
  /** Every profile on this device, oldest first; refreshed whenever the picker or a session opens. */
  profiles: readonly ProfileRow[];
  /** The chosen profile: the one open, or the one being unlocked. */
  profile: ProfileRow | null;
  lock: LockView;
  /** Desktop app (spec 14 §5): `keychain`, the keychain did not answer for a profile wrapped through it; `keychain-mismatch`, the profile's wrapping is in both keystores. */
  failure: OpenFailure | 'error' | 'keychain' | 'keychain-mismatch' | null;
  session: ProfileSession | null;
  sessionState: SessionState | null;
  /** The family record's people, for the person switcher (empty until the profile has a record). */
  people: readonly Member[];
  /**
   * Whose space is shown (spec 15 §1 person switcher, §7 "person from the switcher"): a person's pubkey, `FAMILY_VIEW`, or null with nothing open.
   * It is the open profile's own person until a guardian picks a child or the family. Log, Plan and Timeline read it; creating something while
   * viewing a child's space creates it for that child (where the guardian may, 06 §4).
   */
  viewing: string | null;
  /**
   * The profiles whose first run is not finished (spec 01 §4 "Resuming, in detail", plan Task 14): the picker lists them with Continue and Remove,
   * and the first-run screens resume from them. Refreshed with `profiles`, and whenever the open profile's first run moves.
   */
  unfinished: readonly UnfinishedSetup[];
  /**
   * The forgotten-lock re-keys under way (spec 15 §4, plan Task 20), by the NEW profile's id and the locked profile's. The new row is in `unfinished` too (its setup is a restore in
   * progress); the picker words it as a re-key to continue, and hides the locked profile, which cannot be opened while the re-key is under way.
   */
  rekeys: readonly UnfinishedRekey[];
  /**
   * The short npubs of removed setups whose connection the person has not yet been told to disconnect in My Signet (spec 01 §4 "Resuming, in detail":
   * kept until shown). Saved in the device settings, so every screen that follows a Remove shows it: the picker, the welcome, or the app itself.
   */
  reminders: readonly string[];
}

/** What the lock screen needs to know about a profile's key at rest, read without unlocking it. */
/** The desktop KeyStore's refusals (platform/desktop/keystore.ts) as the open-failed screen's reasons; null for any other error. */
function keychainFailure(e: unknown): 'keychain' | 'keychain-mismatch' | null {
  const name = e instanceof Error ? e.name : '';
  return name === 'KeychainUnavailable' ? 'keychain' : name === 'KeychainMismatch' ? 'keychain-mismatch' : null;
}

export interface KeyProbe {
  keyState: 'new' | 'grace' | 'protected' | 'lost';
  biometric: boolean;
  /** Why the last biometric try ended, or what looking at the copy found (`ProfileKeyStore.takeBiometricStop`). `required`: this look dropped the copy because the lock is mandatory. Told once. */
  biometricStop?: 'cancelled' | 'lockout' | 'changed' | 'failed' | 'required' | null;
}

/**
 * A mandatory lock is PIN only (15 §3, §4): drops a biometric copy if one is held, and says whether it did. It goes through `disableBiometric`, which leaves the PIN's wrap as it is and works
 * while locked. A drop that fails or is interrupted leaves the copy and the PIN both, says nothing, and is tried again on the next look, since the row stays mandatory.
 */
export async function dropBiometricForMandatoryLock(ks: { biometricEnabled(): boolean; disableBiometric(): Promise<void> }): Promise<boolean> {
  if (!ks.biometricEnabled()) return false;
  try {
    await ks.disableBiometric();
    return true;
  } catch {
    return false;
  }
}

/**
 * What a profile's store says for its lock screen. Whether a copy is held is read again after the provider is asked, because asking can find it dead and remove it. No copy leaves the provider
 * cold. `lockRequired` is the profile's row as it now is: while it holds, a copy goes here, on the way to the lock screen, which says why; and nothing is offered, even if the drop failed.
 */
export async function keyProbe(ks: { keyState(): Promise<KeyProbe['keyState']>; biometricEnabled(): boolean; biometricAvailable(): Promise<boolean>; takeBiometricStop(): Exclude<NonNullable<KeyProbe['biometricStop']>, 'required'> | null; disableBiometric(): Promise<void> }, lockRequired = false): Promise<KeyProbe> {
  const keyState = await ks.keyState();
  const dropped = lockRequired && (await dropBiometricForMandatoryLock(ks));
  const biometric = !lockRequired && ks.biometricEnabled() && (await ks.biometricAvailable()) && ks.biometricEnabled();
  const stop = ks.takeBiometricStop();
  return { keyState, biometric, biometricStop: dropped ? 'required' : stop };
}

export interface ShellDeps {
  runtime: Runtime;
  db: DeviceDb;
  probe(profileId: string): Promise<KeyProbe>;
  /** Desktop app: forget what was cached about a profile's keychain (its refusing store, the start-up status) and ask the shell again. Called by Try again on a keychain refusal. */
  refreshKeychain?(profileId: string): Promise<void>;
  clock: Clock;
  /** Milliseconds on a clock that only runs forward and that nobody can set (the page's `performance.now()`). It may stand still while the device sleeps, so time away is read on both (spec 15 §4). */
  monotonic(): number;
  timers: Timers;
  env: Environment;
  lockTimeoutMs?: number;
  /** UI timers pause while the root owns setup or a cleanup hold. Native admission is separate. */
  ordinaryAvailable?(): boolean;
  onError?(e: unknown): void;
}

/** A moment on both clocks: `wall` in seconds (it can be set back), `mono` in milliseconds (it can stand still). */
interface Moment { wall: number; mono: number }

/** How far the wall clock may go back, in seconds, before the inactivity check takes it for a clock someone set: a device putting its own clock right moves it by less. */
export const CLOCK_CORRECTION_SEC = 5;

const NO_LOCK: LockView = { error: null, lost: false, biometric: false, busy: false };

export const BOOTING: ShellState = { screen: 'booting', profiles: [], profile: null, lock: NO_LOCK, failure: null, session: null, sessionState: null, people: [], viewing: null, unfinished: [], rekeys: [], reminders: [] };

export class ShellController {
  private s: ShellState = BOOTING;
  private readonly listeners = new Set<(s: ShellState) => void>();
  private readonly lockSoon = new Set<() => void>();
  private lockMs = LOCK_TIMEOUT_MS;
  private inactivityMs = 15 * 60_000;
  private fixedLockMs = false;
  private hiddenAt: Moment | null = null;
  private lastActivity: Moment;
  private cancelLock: (() => void) | null = null;
  private cancelIdle: (() => void) | null = null;
  private detachSession: (() => void)[] = [];
  private stops: (() => void)[] = [];
  private editWaiters: (() => void)[] = [];
  /** Bumped by every change of who is open, so an open that finishes after the person moved on is ignored. */
  private epoch = 0;
  private opening: AbortController | null = null;
  /** The open session was opened with a PIN or passphrase that its row does not name (runtime.ts `OpenResult`): it locks in the background as one that has a lock. */
  private unnamedLock = false;
  private stopped = false;

  private nextEpoch(): number {
    this.opening?.abort();
    this.opening = null;
    return ++this.epoch;
  }

  constructor(private readonly deps: ShellDeps) {
    if (deps.lockTimeoutMs !== undefined) this.lockMs = deps.lockTimeoutMs;
    this.fixedLockMs = deps.lockTimeoutMs !== undefined;
    this.lastActivity = this.now();
  }

  get state(): ShellState {
    return this.s;
  }

  subscribe(fn: (s: ShellState) => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  private set(patch: Partial<ShellState>): void {
    if (this.stopped) return;
    this.s = { ...this.s, ...patch };
    // The record is the truth for a name and colour (spec 05 §4: the registry only holds copies). A record that arrives from another device renames this person without any edit here,
    // and a profile made by add-a-device starts with a placeholder name, so the open profile shows what the accepted record says; the registry copy follows in the runtime's label sync.
    const p = this.s.profile, self = p === null ? undefined : this.s.people.find((m) => m.pubkey === p.person);
    if (p !== null && self !== undefined && (self.name !== p.name || self.colour !== p.colour)) this.s = { ...this.s, profile: { ...p, name: self.name, colour: self.colour } };
    // Review R11-00: a profile made by add-a-device is registered `adult`; the runtime writes the role a restore gives (`adoptedRole`: a guardian of a family
    // with a child or a second guardian) on its first open, and the open profile shows it at once rather than after the next start.
    const q = this.s.profile, family = { guardians: this.s.people.filter((m) => m.role === 'guardian'), children: this.s.people.filter((m) => m.role === 'child') };
    if (q !== null && adoptedRole(q.role, family, q.person) === 'guardian') this.s = { ...this.s, profile: { ...q, role: 'guardian' } };
    for (const fn of [...this.listeners]) fn(this.s);
  }

  private fail(e: unknown): void {
    if (this.stopped) return;
    try {
      this.deps.onError?.(e);
    } catch {
      // The reporter's own failure never breaks the shell.
    }
  }

  // ---- launch ---------------------------------------------------------------------------------------------------------------

  /** Launch (spec 15 §3): no profile → first run; one → open it; more than one → the picker. Starts the lock and inactivity timers. */
  async start(): Promise<void> {
    if (this.stopped) return;
    this.stops.push(
      this.deps.runtime.subscribe((session) => {
        for (const d of this.detachSession.splice(0)) d();
        this.set({ session, sessionState: session?.state() ?? null, people: [], viewing: session ? this.s.viewing : null });
        if (session) {
          this.setPeople(session.snapshot());
          this.detachSession.push(
            session.subscribeSnapshot((snap) => this.setPeople(snap)),
            session.subscribe((st) => {
              const was = this.s.sessionState?.editing === true;
              this.set({ sessionState: st });
              if (was && !st.editing) this.flushEditWaiters();
              // First run's work moves the saved progress; the screens follow it (plan Task 14).
              if (this.s.unfinished.some((u) => u.profileId === session.profile.id)) void this.refreshSetups();
            }),
          );
        }
      }),
      this.deps.env.subscribe((e) => {
        if (e === 'hidden') this.onHidden();
        else if (e === 'visible') this.onVisible();
      }),
    );
    await this.reload();
  }

  stop(): void {
    this.stopped = true;
    this.nextEpoch();
    this.editWaiters = [];
    for (const stop of this.stops.splice(0)) stop();
    for (const d of this.detachSession.splice(0)) d();
    this.cancelLock?.();
    this.cancelIdle?.();
    this.cancelLock = this.cancelIdle = null;
    this.listeners.clear();
    this.lockSoon.clear();
  }

  /** Reads the device again and shows what it calls for. First-run screens call this once a profile exists. */
  async reload(): Promise<void> {
    if (this.stopped) return;
    // Try again on a keychain refusal asks the keychain again; the refusal was cached (desktop/keystore.ts), so without this it would be answered again from the cache.
    if (this.s.screen === 'failed' && this.s.failure === 'keychain' && this.s.profile && this.deps.refreshKeychain) {
      try { await this.deps.refreshKeychain(this.s.profile.id); } catch (e) { this.fail(e); }
      if (this.stopped) return;
    }
    const my = this.nextEpoch();
    let profiles: ProfileRow[];
    try {
      profiles = await this.deps.db.profiles();
      await this.readTimeouts();
    } catch (e) {
      this.fail(e);
      this.set({ screen: 'failed', failure: 'error' });
      return;
    }
    if (my !== this.epoch) return;
    const unfinished = await this.readUnfinished();
    await this.reminderWrites;
    const reminders = await this.loadReminders();
    if (my !== this.epoch) return;
    this.set({ profiles, unfinished, reminders });
    if (profiles.length === 0) {
      this.set({ screen: 'none', profile: null });
      this.cancelIdle?.();
    } else if (profiles.length === 1 && unfinished.length === 0) {
      await this.choose(profiles[0]!.id);
    } else {
      this.set({ screen: 'picker', profile: null, lock: NO_LOCK, failure: null });
      this.armIdle();
    }
  }

  /** Reads the lock timeout and the inactivity timeout from the device settings (spec 05 §4, 15 §3-§4). A fixed `deps.lockTimeoutMs` (tests) stays. */
  private async readTimeouts(): Promise<void> {
    this.inactivityMs = (await inactivityMinutes(this.deps.db)) * 60_000;
    if (!this.fixedLockMs) this.lockMs = await lockTimeoutMs(this.deps.db);
  }

  /** Settings changed a timeout (plan Task 19): read both again and start the clocks over with the new values. */
  async refreshTimeouts(): Promise<void> {
    try {
      await this.readTimeouts();
    } catch (e) {
      this.fail(e);
      return;
    }
    this.armIdle();
    // A background lock already counting down keeps its old time; the next time the page is hidden uses the new one.
  }

  /**
   * The open profile's registry row changed (its app lock was set or turned off, its role became guardian): read it again so the lock timer and the
   * screens follow it. Does nothing unless that profile is the one showing.
   */
  async refreshProfile(): Promise<void> {
    const p = this.s.profile;
    if (!p) return;
    try {
      const row = await this.deps.db.profile(p.id);
      const profiles = await this.deps.db.profiles();
      if (row !== null && this.s.profile?.id === p.id) this.set({ profile: row, profiles });
      else this.set({ profiles });
    } catch (e) {
      this.fail(e);
    }
  }

  /**
   * Opens the profile again with what its row says now (plan Task 19): after a solo adult adds a child the row says guardian, and the session registers the
   * child pass only when it is opened (spec 15 §3). A profile with no lock opens at once; a locked one goes to the lock screen, since the shell does not keep the PIN.
   */
  async reopen(): Promise<void> {
    if (this.stopped) return;
    if (!this.s.profile || this.s.screen !== 'open') return;
    await this.refreshProfile();
    if (this.stopped) return;
    const row = this.s.profile;
    if (row === null) return;
    if (row.lock === 'none') await this.choose(row.id);
    else await this.lockNow();
  }

  // ---- profiles and the lock ------------------------------------------------------------------------------------------------

  /** A profile was chosen (the picker, or the only one): a profile without a lock opens at once (spec 15 §3 tap their name), else the lock screen. */
  async choose(id: string): Promise<void> {
    if (this.stopped) return;
    const my = this.nextEpoch();
    let row: ProfileRow | null;
    try {
      row = await this.deps.db.profile(id);
    } catch (e) {
      this.fail(e);
      this.set({ screen: 'failed', failure: 'error' });
      return;
    }
    if (my !== this.epoch) return;
    if (row === null) return this.reload();
    // Spec 01 §4: a setup that is still waiting for the person's answers has nothing to open; its screens run without a session (the KeyStore
    // is unlocked and locked again by those steps, so an open session would lose its keys under it).
    if (!(await this.canOpen(row, my))) return;
    if (my !== this.epoch) return;
    this.set({ profile: row, failure: null });
    if (row.lock === 'none') await this.open(row, {}, my);
    else await this.toLock(row, null, my);
  }

  /** Unlocks the chosen profile with a PIN or passphrase. A wrong one stays on the lock screen (15 §4: no limit in a browser). */
  async unlock(secret: string): Promise<void> {
    const p = this.s.profile;
    if (!p || this.s.screen !== 'lock' || this.s.lock.busy || secret.length === 0) return;
    await this.open(p, { pin: secret }, this.epoch);
  }

  async unlockBiometric(): Promise<void> {
    const p = this.s.profile;
    if (!p || this.s.screen !== 'lock' || this.s.lock.busy) return;
    await this.open(p, { biometric: true }, this.epoch);
  }

  /** `lost`: the open said the sealed data will not open (`KeyLost` or `MetaSealError`, spec 15 §4), whatever the probe says: only signing in again (the forgotten-lock route) helps. */
  private async toLock(profile: ProfileRow, error: LockView['error'], my: number, lost = false): Promise<void> {
    let probe: KeyProbe = { keyState: 'protected', biometric: false };
    try {
      probe = await this.deps.probe(profile.id);
    } catch (e) {
      // The apps say this by throwing, as their stores do for a key that is gone or an image with bad bytes (15 §4). A PIN cannot help, and the screen says so.
      if (e instanceof Error && e.name === 'KeyLost') lost = true;
      else this.fail(e);
      // Desktop app (spec 15 §4): a profile whose keychain does not answer, or whose wrapping is in both keystores, cannot open with any PIN, so the screen says
      // so before the PIN is asked, with Try again.
      const failure = keychainFailure(e);
      if (failure !== null) {
        if (my === this.epoch) this.set({ screen: 'failed', profile, failure, lock: NO_LOCK });
        return;
      }
    }
    if (my !== this.epoch) return;
    // A cancelled prompt says nothing: the person chose it. The other endings have their own words, and a found-dead copy is told even when no one tried.
    const stop = probe.biometricStop;
    const said: LockView['error'] = error === 'wrong' ? 'wrong' : stop === 'changed' ? 'biometric-changed' : stop === 'required' ? 'biometric-required' : stop === 'lockout' ? 'biometric-lockout' : stop === 'cancelled' ? null : error;
    this.set({ screen: 'lock', profile, lock: { error: said, lost: lost || probe.keyState === 'lost', biometric: probe.biometric, busy: false } });
    this.armIdle();
  }

  private async open(profile: ProfileRow, opts: { pin?: string; biometric?: boolean }, my: number): Promise<void> {
    if (this.stopped || my !== this.epoch) return;
    this.opening?.abort();
    const opening = new AbortController();
    this.opening = opening;
    this.unnamedLock = false;
    if (this.s.screen === 'lock') this.set({ lock: { ...this.s.lock, busy: true, error: null } });
    let result: Awaited<ReturnType<Runtime['openProfile']>>;
    try {
      result = await this.deps.runtime.openProfile(profile, { ...opts, signal: opening.signal });
    } catch (e) {
      if (this.opening === opening) this.opening = null;
      if (opening.signal.aborted || this.stopped || my !== this.epoch) return;
      this.fail(e);
      if (my === this.epoch) this.set({ screen: 'failed', failure: keychainFailure(e) ?? 'error', lock: NO_LOCK });
      return;
    }
    if (this.opening === opening) this.opening = null;
    if (opening.signal.aborted || this.stopped || my !== this.epoch) {
      // The person moved on (picked someone else) while this opened: that profile must not stay open.
      if (result.ok && this.deps.runtime.current() === result.session) await this.deps.runtime.closeProfile();
      return;
    }
    if (result.ok) {
      this.unnamedLock = result.unnamedLock === true;
      this.set({ screen: 'open', profile, failure: null, lock: NO_LOCK, viewing: profile.person });
      // Spec 01 §4 / plan Task 8: first run's work runs on every open until it is done, so a setup that was left half-way carries on here.
      if (this.firstRunNeeds(profile) === 'work' || this.firstRunNeeds(profile) === 'allow-always' || this.firstRunNeeds(profile) === 'join') result.session.wantFirstRun();
      // A PIN that opened a store under a row saying `none` made the runtime put the row right (a PIN landed under a stale row): read it back now, or the
      // background lock stays unarmed and Settings offers "Set a lock" (which replaces a PIN without asking for it) until something else re-reads the row.
      if (profile.lock === 'none' && opts.pin !== undefined) await this.refreshProfile();
      // A lock row marked mandatory is cleared by the open when no child profile or family flow holds it (runtime.openProfile, spec 15 §3): read it back, or This device keeps
      // the row it read before the open and says "cannot be turned off", with no biometrics, until a reload.
      else if (profile.lockRequired && profile.role !== 'child') await this.refreshProfile();
      this.refreshProfiles();
      this.armIdle();
      return;
    }
    switch (result.reason) {
      case 'needs-pin':
        return this.toLock(profile, opts.biometric === true ? 'biometric' : null, my);
      case 'wrong-pin':
        return this.toLock(profile, 'wrong', my);
      case 'key-lost':
        return this.toLock(profile, null, my, true);
      default:
        this.set({ screen: 'failed', failure: result.reason, lock: NO_LOCK });
    }
  }

  private refreshProfiles(): void {
    void this.deps.db.profiles().then(
      async (profiles) => {
        this.set({ profiles, unfinished: await this.readUnfinished() });
        this.armIdle();
      },
      (e: unknown) => this.fail(e),
    );
  }

  // ---- first run (spec 01 §4 "Resuming, in detail", plan Task 14) ------------------------------------------------------------------

  private async readUnfinished(): Promise<readonly UnfinishedSetup[]> {
    try {
      const rekeys = await unfinishedRekeys(this.deps.db);
      if (JSON.stringify(rekeys) !== JSON.stringify(this.s.rekeys)) this.set({ rekeys });
    } catch (e) {
      this.fail(e);
    }
    try {
      return await unfinishedSetups(this.deps.db);
    } catch (e) {
      this.fail(e);
      return this.s.unfinished;
    }
  }

  private async loadReminders(): Promise<readonly string[]> {
    try {
      return await readReminders(this.deps.db);
    } catch (e) {
      this.fail(e);
      return this.s.reminders;
    }
  }

  private reminderWrites: Promise<unknown> = Promise.resolve();

  /** Writes to the saved reminders one at a time, so two changes made together do not undo each other. */
  private writeReminders(change: () => Promise<readonly string[]>): Promise<void> {
    const run = this.reminderWrites.then(
      async () => {
        try {
          this.set({ reminders: await change() });
        } catch (e) {
          this.fail(e);
        }
      },
    );
    this.reminderWrites = run;
    return run;
  }

  /** A setup was removed: save the reminder to disconnect it in My Signet before anything else changes, so it survives whatever screen comes next. */
  rememberDisconnect(shortNpub: string | null): Promise<void> {
    return this.writeReminders(() => addReminder(this.deps.db, shortNpub ?? UNNAMED_CONNECTION));
  }

  /** The person has read the reminders on show: they are dropped (spec 01 §4). */
  dismissReminders(): Promise<void> {
    const shown = this.s.reminders;
    return this.writeReminders(() => dismissReminders(this.deps.db, shown));
  }

  /** What first run needs of a profile; unreadable progress is `corrupt`, which only Remove mends. */
  private firstRunNeeds(profile: ProfileRow): ReturnType<typeof firstRunNeeds> | 'corrupt' {
    try {
      return firstRunNeeds(profile);
    } catch (e) {
      if (e instanceof CorruptSetup) return 'corrupt';
      throw e;
    }
  }

  /** Whether a chosen profile is opened: not while its first run still waits for the person's answers (or is unreadable), and not while a re-key of it is under way. If not, the picker shows. */
  private async canOpen(row: ProfileRow, my: number): Promise<boolean> {
    const needs = this.firstRunNeeds(row);
    // Spec 15 §4: "While a re-key is under way the old profile can't be opened" (the re-key reads its database and ends by deleting it). The picker shows the re-key to continue or cancel.
    // Fails closed: if the question cannot be answered the profile stays closed (the re-key's deletions must never find it open).
    let rekeying = true;
    try {
      rekeying = await rekeyUnderWay(this.deps.db, row);
    } catch (e) {
      this.fail(e);
    }
    if (!hasDeviceSetupReservation(row) && !rekeying && needs !== 'used-before' && needs !== 'setup' && needs !== 'restore' && needs !== 'corrupt') return true;
    try {
      await this.deps.runtime.closeProfile();
    } catch (e) {
      this.fail(e);
    }
    if (my !== this.epoch) return false;
    this.set({ screen: 'picker', profile: null, lock: NO_LOCK, failure: null, viewing: null, people: [], unfinished: await this.readUnfinished() });
    return false;
  }

  private refreshing = false;
  private refreshAgain = false;

  /**
   * Reads the unfinished setups again (the first-run screens call this after each step; the open session's changes call it while its first
   * run is unfinished). An open profile whose first run now waits for the person's answers is closed (it needs no session then).
   */
  async refreshSetups(): Promise<void> {
    if (this.refreshing) {
      this.refreshAgain = true;
      return;
    }
    this.refreshing = true;
    try {
      do {
        this.refreshAgain = false;
        let profiles = this.s.profiles;
        try {
          profiles = await this.deps.db.profiles();
        } catch (e) {
          this.fail(e);
        }
        const unfinished = await this.readUnfinished();
        this.set({ profiles, unfinished });
        const open = this.s.screen === 'open' ? this.s.profile : null;
        // A setup step can change the open profile's row (a joining guardian's role, 01 §6): the screens follow it, as `refreshProfile` does.
        const row = open === null ? undefined : profiles.find((p) => p.id === open.id);
        if (open !== null && row !== undefined && this.s.profile?.id === open.id && JSON.stringify(row) !== JSON.stringify(open)) this.set({ profile: row });
        const mine = open === null ? undefined : unfinished.find((u) => u.profileId === open.id);
        if (mine && (mine.next === 'used-before' || mine.next === 'setup' || mine.next === 'restore' || mine.next === 'corrupt')) await this.showPicker();
      } while (this.refreshAgain);
    } finally {
      this.refreshing = false;
    }
  }

  /** Locks the open profile (15 §4 timeout). Goes through `closeProfile()` and never the KeyStore, so an open child pass is aborted at once (Task 7). */
  async lockNow(): Promise<void> {
    if (this.deps.ordinaryAvailable?.() === false) return;
    const p = this.s.profile;
    const pendingProtected = p !== null && p.lock !== 'none' && this.s.screen === 'lock' && this.opening !== null;
    if (!p || (this.s.screen !== 'open' && !pendingProtected)) return;
    const unnamed = this.unnamedLock;
    const my = this.nextEpoch();
    // The screen changes first so nothing of the person's data stays on show while the session closes.
    this.set({ screen: 'lock', lock: { ...NO_LOCK, busy: true }, viewing: null, people: [] });
    try {
      await this.deps.runtime.closeProfile();
    } catch (e) {
      this.fail(e);
    }
    if (my !== this.epoch) return;
    let row = p;
    try {
      row = (await this.deps.db.profile(p.id)) ?? p;
    } catch (e) {
      this.fail(e);
    }
    if (my !== this.epoch) return;
    // The row does not say whether the store still holds the secret that opened it (another tab may have taken it off): the open without one finds out, and comes back to the lock screen if it does.
    if (unnamed && row.lock === 'none') return this.open(row, {}, my);
    await this.toLock(row, null, my);
  }

  /** Back to the profile picker (the switcher, or the inactivity timeout): closes the open profile first so its memory is cleared (spec 15 §3). */
  async showPicker(): Promise<void> {
    if (this.deps.ordinaryAvailable?.() === false) return;
    const my = this.nextEpoch();
    this.set({ screen: 'picker', profile: null, lock: NO_LOCK, failure: null, viewing: null, people: [] });
    try {
      await this.deps.runtime.closeProfile();
    } catch (e) {
      this.fail(e);
    }
    if (my !== this.epoch) return;
    try {
      const profiles = await this.deps.db.profiles();
      const unfinished = await this.readUnfinished();
      if (my !== this.epoch) return;
      this.set({ profiles, unfinished, screen: profiles.length === 0 ? 'none' : 'picker' });
    } catch (e) {
      this.fail(e);
    }
    this.armIdle();
  }

  // ---- the person switcher (spec 15 §1) ----------------------------------------------------------------------------------------

  /** Whether the open profile may show this person's space: its own; for a guardian also each child's and the family's. */
  canView(person: string): boolean {
    const p = this.s.profile;
    if (p === null) return false;
    if (person === p.person) return true;
    return p.role === 'guardian' && (person === FAMILY_VIEW || this.s.people.some((m) => m.role === 'child' && m.pubkey === person));
  }

  setViewing(person: string): void {
    if (this.s.screen === 'open' && this.canView(person)) this.set({ viewing: person });
  }

  private setPeople(snap: Snapshot | null): void {
    this.set({ people: snap ? members(snap) : [] });
    // A child removed from the record while shown: back to the person's own space.
    const p = this.s.profile;
    if (p !== null && this.s.viewing !== null && !this.canView(this.s.viewing)) this.set({ viewing: p.person });
  }

  // ---- timers: lock in the background, picker after inactivity --------------------------------------------------------------

  private lockable(): boolean {
    return this.deps.ordinaryAvailable?.() !== false && this.s.profile !== null && (this.s.profile.lock !== 'none' || this.unnamedLock)
      && (this.s.screen === 'open' || (this.s.screen === 'lock' && this.opening !== null));
  }

  private now(): Moment {
    return { wall: this.deps.clock.nowSeconds(), mono: this.deps.monotonic() };
  }

  /**
   * Milliseconds since `then` (spec 15 §4): the larger of what the two clocks say, since a person can set one back and the other may stop while the device sleeps. A wall clock
   * that went backwards says nothing about how long it was, so it counts as time up; one that went back by `allowBackSec` or less is left out, and the other clock decides.
   */
  private elapsedMs(then: Moment, allowBackSec = 0): number {
    const now = this.now(), wall = now.wall - then.wall;
    if (wall < -allowBackSec) return Infinity;
    return Math.max(wall * 1000, now.mono - then.mono);
  }

  private onHidden(): void {
    this.hiddenAt = this.now();
    this.cancelLock?.();
    this.cancelLock = null;
    if (!this.lockable()) return;
    const notice = this.lockMs > LOCK_NOTICE_MS ? this.deps.timers.schedule(this.lockMs - LOCK_NOTICE_MS, () => {
      if (!this.deps.env.visible() && this.lockable()) this.tellLockSoon();
    }) : null;
    const lock = this.deps.timers.schedule(this.lockMs, () => {
      this.cancelLock = null;
      if (!this.deps.env.visible() && this.lockable()) void this.lockNow();
    });
    this.cancelLock = () => {
      notice?.();
      lock();
    };
  }

  /**
   * Calls `fn` shortly before the background lock (`LOCK_NOTICE_MS`), while the session is still open; returns what stops it. The lock never waits for it, and it is not
   * called at all when the lock comes another way (the clock on return). A hand-over finishes what is under way before it closes the profile (shell/under-way.ts).
   */
  onLockSoon(fn: () => void): () => void {
    this.lockSoon.add(fn);
    return () => void this.lockSoon.delete(fn);
  }

  private tellLockSoon(): void {
    for (const fn of [...this.lockSoon]) {
      try {
        fn();
      } catch (e) {
        this.fail(e);
      }
    }
  }

  private onVisible(): void {
    this.cancelLock?.();
    this.cancelLock = null;
    const away = this.hiddenAt === null ? 0 : this.elapsedMs(this.hiddenAt);
    this.hiddenAt = null;
    // Background timers are throttled or suspended, so the clocks decide when the page comes back (spec 15 §4).
    if (away >= this.lockMs && this.lockable()) void this.lockNow();
    else this.checkIdle();
  }

  /** The person did something (the layout calls this on pointer and key events): the inactivity clock starts again. */
  activity(): void {
    if (this.deps.ordinaryAvailable?.() === false) { this.cancelIdle?.(); this.cancelIdle = null; this.cancelLock?.(); this.cancelLock = null; return; }
    if (this.stopped) return;
    this.lastActivity = this.now();
    this.armIdle();
  }

  private idleApplies(): boolean {
    return this.deps.ordinaryAvailable?.() !== false && this.s.profiles.length > 1 && (this.s.screen === 'open' || this.s.screen === 'lock');
  }

  private armIdle(): void {
    this.cancelIdle?.();
    this.cancelIdle = null;
    if (this.stopped || !this.idleApplies()) return;
    this.cancelIdle = this.deps.timers.schedule(this.inactivityMs, () => {
      this.cancelIdle = null;
      this.checkIdle();
    });
  }

  private checkIdle(): void {
    if (!this.idleApplies()) return;
    // The person may be in the middle of something, so a device putting its own clock right by a second or two must not send them away.
    const idleMs = this.elapsedMs(this.lastActivity, CLOCK_CORRECTION_SEC);
    if (idleMs < this.inactivityMs) return this.armIdle();
    // Spec 14 §7 and 05 §4: nothing is taken from a person with an editor open (dictation makes no key events), so the picker waits.
    if (this.s.sessionState?.editing === true) return this.armIdle();
    void this.showPicker();
  }

  // ---- never under an editor ------------------------------------------------------------------------------------------------

  /** Whether an editor is open in the active session (spec 14 §7, 05 §4). */
  get editing(): boolean {
    return this.s.sessionState?.editing === true;
  }

  /**
   * Runs `fn` now, or as soon as no editor is open (spec 14 §7: the app never reloads or navigates by itself under a person mid-entry).
   * Everything the shell does on its own that would replace the page - a programmatic navigation, a repaint after a style change - goes through here.
   * Returns a function that cancels the wait.
   */
  whenNotEditing(fn: () => void): () => void {
    if (this.stopped) return () => undefined;
    if (!this.editing) {
      fn();
      return () => undefined;
    }
    let live = true;
    const waiter = (): void => {
      if (live) fn();
    };
    this.editWaiters.push(waiter);
    return () => {
      live = false;
      this.editWaiters = this.editWaiters.filter((w) => w !== waiter);
    };
  }

  private flushEditWaiters(): void {
    const waiters = this.editWaiters.splice(0);
    for (const w of waiters) w();
  }

  /** Marks an editor open until the returned function is called (spec 05 §4). A no-op function when no profile is open. */
  beginEditing(): () => void {
    return this.s.session?.beginEditing() ?? (() => undefined);
  }
}
