import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { DeviceDb } from '../../app/device-db';
import type { ProfileRow } from '../../app/profiles';
import type { OpenResult, ProfileSession, Runtime, SessionState } from '../../app/runtime';
import type { SchedulerState } from '../../app/scheduler';
import { fakeClock } from '../../../../test/fake-signer/clock';
import { fakeEnv } from '../../../../test/fakes/runtime-fakes';
import { DEFAULT_LOCK_TIMEOUT_MINUTES, FAMILY_VIEW, keyProbe, LOCK_TIMEOUT_KEY, lockTimeoutMs, setLockTimeoutMinutes, ShellController, type KeyProbe, LOCK_NOTICE_MS, LOCK_TIMEOUT_MS } from './controller';
import { syncIndicator } from './indicator';
import { isActive, isBareRoute, PRIMARY_NAV } from './nav';

// Spec 15 §3 (picker, inactivity), §4 (lock, timeout), 14 §7 (nothing replaced under an editor). Fake runtime, fake clock; test PIN 123456.
const PIN = '123456';
const MIN = 60_000;

const row = (id: string, o: Partial<ProfileRow> = {}): ProfileRow => ({
  id, person: id === 'ann' ? PEOPLE.ann : id === 'kid' ? PEOPLE.kid : id.padEnd(64, 'a'), device: id.padEnd(64, 'b'), role: 'adult', name: id, colour: 'blue', lock: 'none', lockRequired: false,
  setup: null, cursor: 0, published: 0, createdAt: 1, ...o,
});

const PEOPLE = { ann: 'a'.repeat(64), kid: 'c'.repeat(64), pal: 'd'.repeat(64) };
const fakeSnapshot = (children: string[]) =>
  ({
    ledger: { record: { managing: PEOPLE.ann, guardians: [{ pubkey: PEOPLE.ann, name: 'Ann', colour: 'teal' }], children: children.map((pubkey) => ({ pubkey, name: 'Kid', colour: 'red', birth: '2018-04' })) } },
  }) as never;

function fakeSession(profile: ProfileRow, snap: () => unknown = () => fakeSnapshot([PEOPLE.kid]), onWant: () => void = () => undefined) {
  let editors = 0;
  const listeners = new Set<(s: SessionState) => void>();
  const snapListeners = new Set<(s: unknown) => void>();
  const state = (): SessionState => ({
    readOnly: false, keyLost: false, finishingRestore: false, signer: 'none', signerCleared: null, signerLink: null, signerTrouble: null, signerNeedsTap: false, editing: editors > 0,
    scheduler: { busy: false, current: null, offline: false, waiting: [], rounds: 0, lastRoundAt: null },
  });
  const emit = () => listeners.forEach((fn) => fn(state()));
  const session = {
    profile, closed: false, state,
    snapshot: () => snap(),
    subscribeSnapshot: (fn: (s: unknown) => void) => { snapListeners.add(fn); return () => snapListeners.delete(fn); },
    subscribe: (fn: (s: SessionState) => void) => (listeners.add(fn), () => listeners.delete(fn)),
    beginEditing: () => { editors++; emit(); return () => { editors--; emit(); }; },
    wantFirstRun: () => { onWant(); return () => undefined; },
    pushSnapshot: () => snapListeners.forEach((fn) => fn(snap())),
  } as unknown as ProfileSession & { pushSnapshot(): void };
  return session;
}

function harness(profiles: ProfileRow[], o: { pins?: Record<string, string>; probe?: Partial<KeyProbe>; probeError?: Error; refreshKeychain?: (profileId: string) => Promise<void>; inactivity?: string | null; settings?: Map<string, string>; heal?: boolean; unnamedLock?: boolean; biometricRefused?: boolean } = {}) {
  const settings = o.settings ?? new Map<string, string>();
  if (o.inactivity != null) settings.set('inactivity-minutes', o.inactivity);
  const clock = fakeClock();
  const env = fakeEnv();
  const calls: string[] = [];
  const listeners = new Set<(s: ProfileSession | null) => void>();
  let current: ProfileSession | null = null;
  const setCurrent = (s: ProfileSession | null) => { current = s; listeners.forEach((fn) => fn(s)); };
  const runtime: Runtime = {
    current: () => current,
    async openProfile(p, opts = {}) {
      calls.push(`open:${p.id}${opts.pin !== undefined ? `:pin` : ''}${opts.biometric ? ':bio' : ''}`);
      if (current) await runtime.closeProfile();
      const need = o.pins?.[p.id];
      if (need !== undefined && opts.pin === undefined && (!opts.biometric || o.biometricRefused)) return { ok: false, reason: 'needs-pin' } satisfies OpenResult;
      if (need !== undefined && opts.pin !== undefined && opts.pin !== need) return { ok: false, reason: 'wrong-pin' };
      // A PIN that opened a store under a row saying `none` puts the row right in the registry (the real runtime's heal), without telling the shell.
      if (o.heal === true && need !== undefined && opts.pin !== undefined && p.lock === 'none') {
        const at = profiles.findIndex((r) => r.id === p.id);
        if (at >= 0) profiles[at] = { ...profiles[at]!, lock: /^[0-9]+$/.test(opts.pin) ? 'pin' : 'passphrase' };
      }
      const session = fakeSession(p, undefined, () => calls.push(`first-run:${p.id}`));
      setCurrent(session);
      return { ok: true, session, ...(o.unnamedLock === true && opts.pin !== undefined ? { unnamedLock: true as const } : {}) };
    },
    async closeProfile() { calls.push('close'); setCurrent(null); },
    subscribe: (fn) => (listeners.add(fn), () => listeners.delete(fn)),
  };
  const db = {
    profiles: async () => profiles,
    profile: async (id: string) => profiles.find((p) => p.id === id) ?? null,
    setting: async (key: string) => settings.get(key) ?? null,
    putSetting: async (key: string, value: string | null) => void (value === null ? settings.delete(key) : settings.set(key, value)),
  } as unknown as DeviceDb;
  let probeOnce: KeyProbe | null = null;
  const probe = async (): Promise<KeyProbe> => {
    if (o.probeError) throw o.probeError;
    if (probeOnce !== null) { const next = probeOnce; probeOnce = null; return next; }
    return { keyState: 'protected', biometric: false, ...o.probe };
  };
  // The device's two clocks, in ms ahead of the fake one: `wall` is what a person can set, `mono` only runs forward and may stand still while the device sleeps.
  // Moving both without `advance` is a page the system froze: time passes and no timer fires.
  const off = { wall: 0, mono: 0 };
  const wall = { nowSeconds: () => Math.floor((clock.nowMs() + off.wall) / 1000) };
  const c = new ShellController({ runtime, db, probe, ...(o.refreshKeychain ? { refreshKeychain: o.refreshKeychain } : {}), clock: wall, monotonic: () => clock.nowMs() + off.mono, timers: clock, env });
  return { c, off, clock, env, calls, runtime, setCurrent, profiles, settings, db, probeNext(next: KeyProbe) { probeOnce = next; } };
}

const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

describe('launch (spec 15 §3)', () => {
  it('a device with no profile shows the first-run entry', async () => {
    const h = harness([]);
    await h.c.start();
    expect(h.c.state.screen).toBe('none');
  });

  it('one profile without a lock opens at once', async () => {
    const h = harness([row('ann')]);
    await h.c.start();
    expect(h.c.state.screen).toBe('open');
    expect(h.c.state.profile?.id).toBe('ann');
    expect(h.calls).toEqual(['open:ann']);
  });

  it('more than one profile shows the picker, and tapping a name without a lock opens it', async () => {
    const h = harness([row('ann'), row('ben', { role: 'child' })]);
    await h.c.start();
    expect(h.c.state.screen).toBe('picker');
    expect(h.calls).toEqual([]);
    await h.c.choose('ben');
    expect(h.c.state.screen).toBe('open');
    expect(h.c.state.session?.profile.id).toBe('ben');
  });

  describe('what the lock screen says after a biometric try (spec 15 §4)', () => {
    it.each([
      ['cancelled', null],
      ['lockout', 'biometric-lockout'],
      ['changed', 'biometric-changed'],
      ['required', 'biometric-required'],
      ['failed', 'biometric'],
      [undefined, 'biometric'],
    ] as const)('a stop of %s says %s, and the PIN still opens', async (stop, error) => {
      const h = harness([row('ann', { lock: 'pin' })], { pins: { ann: PIN }, probe: { biometric: true }, biometricRefused: true });
      await h.c.start();
      const gone = stop === 'changed' || stop === 'required';
      h.probeNext({ keyState: 'protected', biometric: !gone, ...(stop ? { biometricStop: stop } : {}) });
      await h.c.unlockBiometric();
      expect(h.c.state.screen).toBe('lock');
      expect(h.c.state.lock.error).toBe(error);
      expect(h.c.state.lock.biometric).toBe(!gone);
      await h.c.unlock(PIN);
      expect(h.c.state.screen).toBe('open');
    });

    it('a dead copy found by looking says so as the lock screen first shows, with no try made', async () => {
      const h = harness([row('ann', { lock: 'pin' })], { pins: { ann: PIN }, probe: { biometric: false, biometricStop: 'changed' } });
      await h.c.start();
      expect(h.c.state.screen).toBe('lock');
      expect(h.c.state.lock.error).toBe('biometric-changed');
      expect(h.c.state.lock.biometric).toBe(false);
    });

    it('a wrong PIN says wrong PIN', async () => {
      const h = harness([row('ann', { lock: 'pin' })], { pins: { ann: PIN }, probe: { biometric: false, biometricStop: 'lockout' } });
      await h.c.start();
      await h.c.unlock('000000');
      expect(h.c.state.lock.error).toBe('wrong');
    });
  });

  it('a locked profile goes to the lock screen, a wrong PIN stays there, the right one opens', async () => {
    const h = harness([row('ann', { lock: 'pin' })], { pins: { ann: PIN }, probe: { biometric: true } });
    await h.c.start();
    expect(h.c.state.screen).toBe('lock');
    expect(h.c.state.lock.biometric).toBe(true);
    await h.c.unlock('000000');
    expect(h.c.state.screen).toBe('lock');
    expect(h.c.state.lock.error).toBe('wrong');
    await h.c.unlock(PIN);
    expect(h.c.state.screen).toBe('open');
  });

  it('a lost profile key is flagged so the screen offers only the forgotten-lock route', async () => {
    const thrown = harness([row('ann', { lock: 'pin' })], { pins: { ann: PIN }, probeError: Object.assign(new Error('gone'), { name: 'KeyLost' }) });
    await thrown.c.start(); await thrown.c.choose('ann');
    expect(thrown.c.state.screen).toBe('lock'); expect(thrown.c.state.lock.lost).toBe(true);
    const h = harness([row('ann', { lock: 'pin' })], { pins: { ann: PIN }, probe: { keyState: 'lost' } });
    await h.c.start();
    expect(h.c.state.screen).toBe('lock');
    expect(h.c.state.lock.lost).toBe(true);
  });

  it('desktop: a locked profile whose keychain does not answer, or whose wrapping is in both keystores, is refused before the PIN is asked', async () => {
    for (const [name, failure] of [['KeychainUnavailable', 'keychain'], ['KeychainMismatch', 'keychain-mismatch']] as const) {
      const h = harness([row('ann', { lock: 'pin' })], { pins: { ann: PIN }, probeError: Object.assign(new Error('no'), { name }) });
      await h.c.start();
      expect(h.c.state.screen).toBe('failed');
      expect(h.c.state.failure).toBe(failure);
      expect(h.c.state.profile?.id).toBe('ann');
      expect(h.calls).toEqual([]);
    }
    // Any other probe failure still shows the lock screen.
    const h = harness([row('ann', { lock: 'pin' })], { pins: { ann: PIN }, probeError: new Error('flaky') });
    await h.c.start();
    expect(h.c.state.screen).toBe('lock');
  });

  it('desktop: Try again on a keychain refusal asks the keychain again first, and then the lock screen follows; other failures do not', async () => {
    const asked: string[] = [];
    const o: Parameters<typeof harness>[1] = { pins: { ann: PIN }, probeError: Object.assign(new Error('no'), { name: 'KeychainUnavailable' }),
      refreshKeychain: async id => { asked.push(id); delete o!.probeError; } };
    const h = harness([row('ann', { lock: 'pin' })], o);
    await h.c.start();
    expect(h.c.state.failure).toBe('keychain');
    expect(asked).toEqual([]);
    await h.c.reload();
    expect(asked).toEqual(['ann']);
    expect(h.c.state.screen).toBe('lock');
    // A mismatch is not a keychain that might answer later: nothing is asked.
    const mixed = harness([row('ann', { lock: 'pin' })], { probeError: Object.assign(new Error('no'), { name: 'KeychainMismatch' }), refreshKeychain: async id => { asked.push(id); } });
    await mixed.c.start();
    await mixed.c.reload();
    expect(asked).toEqual(['ann']);
    expect(mixed.c.state.failure).toBe('keychain-mismatch');
  });

  it('a profile that cannot be opened is reported, not shown as a wrong PIN', async () => {
    const h = harness([row('ann')]);
    h.runtime.openProfile = async () => ({ ok: false, reason: 'corrupt' });
    await h.c.start();
    expect(h.c.state.screen).toBe('failed');
    expect(h.c.state.failure).toBe('corrupt');
  });

  it('stopping during a profile open closes its late result instead of reopening the app', async () => {
    const profile = row('ann');
    const h = harness([profile]);
    let release!: (result: OpenResult) => void;
    h.runtime.openProfile = () => new Promise((resolve) => { release = resolve; });
    const starting = h.c.start();
    await flush();
    expect(release).toBeTypeOf('function');
    h.c.stop();
    const session = fakeSession(profile);
    h.setCurrent(session);
    release({ ok: true, session });
    await starting;
    expect(h.runtime.current()).toBeNull();
    expect(h.calls).toEqual(['close']);
    expect(h.c.state.screen).not.toBe('open');
  });

  it.each(['stop', 'picker', 'switch'] as const)('%s aborts the pending opening immediately without showing a failure', async (action) => {
    const h = harness([row('ann'), row('ben')]);
    await h.c.start();
    const original = h.runtime.openProfile;
    let signal!: AbortSignal;
    h.runtime.openProfile = (profile, opts) => {
      if (profile.id !== 'ann') return original(profile, opts);
      signal = opts!.signal!;
      return new Promise((_done, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('cancelled'), { name: 'AbortError' })), { once: true }));
    };
    const opening = h.c.choose('ann');
    await flush();
    expect(signal.aborted).toBe(false);
    if (action === 'stop') h.c.stop();
    else if (action === 'picker') await h.c.showPicker();
    else await h.c.choose('ben');
    expect(signal.aborted).toBe(true);
    await opening;
    expect(h.c.state.failure).toBeNull();
    expect(h.c.state.screen).not.toBe('failed');
    if (action === 'switch') expect(h.c.state.profile?.id).toBe('ben');
  });

  it('ignores a duplicate PIN while busy and cancels the pending unlock when returning to the picker', async () => {
    const h = harness([row('ann')], { pins: { ann: PIN } });
    await h.c.start();
    const original = h.runtime.openProfile;
    let firstSignal!: AbortSignal;
    h.runtime.openProfile = (profile, opts) => {
      if (firstSignal) return original(profile, opts);
      firstSignal = opts!.signal!;
      return new Promise((_done, reject) => firstSignal.addEventListener('abort', () => reject(Object.assign(new Error('cancelled'), { name: 'AbortError' })), { once: true }));
    };
    const first = h.c.unlock(PIN);
    await flush();
    const second = h.c.unlock(PIN);
    expect(firstSignal.aborted).toBe(false);
    await h.c.showPicker();
    expect(firstSignal.aborted).toBe(true);
    await Promise.all([first, second]);
    expect(h.c.state.screen).toBe('picker');
    expect(h.c.state.failure).toBeNull();
  });

  it('a stopped shell cannot reopen after an awaited profile refresh or restart activity timers', async () => {
    const h = harness([row('ann'), row('ben')]);
    await h.c.start();
    await h.c.choose('ann');
    let release!: (profile: ProfileRow) => void;
    h.db.profile = () => new Promise((resolve) => { release = resolve; });
    h.calls.length = 0;
    const reopening = h.c.reopen();
    await flush();
    h.c.stop();
    release(row('ann'));
    await reopening;
    h.c.activity();
    await h.clock.advance(30 * MIN);
    await flush();
    expect(h.calls).toEqual([]);
  });
});

// Spec 01 §4 "Resuming, in detail", plan Task 8 "Task 14 must" and Task 14: an unfinished setup is listed in the picker with Continue and Remove, first run's
// work is registered on every open that needs it, and a setup that waits for the person's answers is not opened (its steps use the KeyStore).
const progress = (state: string, extra: Record<string, unknown> = {}) => ({ v: 1, seq: 3, state, ...extra });
const opened = (calls: string[]) => calls.filter((c) => c.startsWith('open:') || c.startsWith('first-run:'));
const ANSWERS = { kind: 'solo', name: 'Alex', colour: 'teal', familyId: 'a'.repeat(32), settingsItem: 'b'.repeat(32) };

// Spec 15 §4: "While a re-key is under way the old profile can't be opened" (it is read for the import and deleted at the end).
describe('a profile with a re-key under way (spec 15 §4)', () => {
  const OLD = 'a'.repeat(32);
  const NEW = 'e'.repeat(32);
  const rekeying = () => [
    row(OLD, { role: 'adult' }),
    row(NEW, { setup: progress('usedBefore', { rekey: { step: 'recovering', oldId: OLD, oldDevice: OLD.padEnd(64, 'b') } }) }),
  ];

  it('choosing the old profile does not open it; the picker shows', async () => {
    const h = harness(rekeying());
    await h.c.start();
    expect(h.c.state.screen).toBe('picker');
    await h.c.choose(OLD);
    expect(h.c.state.screen).toBe('picker');
    expect(opened(h.calls)).toEqual([]);
  });

  it('if it cannot be told whether a re-key is under way, the profile stays closed and the picker shows (fail closed)', async () => {
    const h = harness([row(OLD), row('ben')]);
    await h.c.start();
    expect(h.c.state.screen).toBe('picker');
    const db = (h.c as unknown as { deps: { db: { profiles: () => Promise<ProfileRow[]> } } }).deps.db;
    const real = db.profiles;
    let armed = true;
    db.profiles = async () => {
      if (armed) {
        armed = false;
        throw new Error('db unavailable');
      }
      return real();
    };
    await h.c.choose(OLD);
    expect(h.c.state.screen).toBe('picker');
    expect(opened(h.calls)).toEqual([]);
  });

  it('once the re-key is over the old profile (if it is still there) opens again', async () => {
    const profiles = rekeying();
    const h = harness(profiles);
    await h.c.start();
    profiles[1] = row(NEW, { setup: progress('done') });
    await h.c.choose(OLD);
    expect(h.c.state.screen).toBe('open');
  });
});

describe('unfinished setups (spec 01 §4 "Resuming, in detail")', () => {
  it('a single unfinished setup is listed in the picker, not opened', async () => {
    const h = harness([row('ann', { setup: progress('signedIn') })]);
    await h.c.start();
    expect(h.c.state.screen).toBe('picker');
    expect(h.c.state.unfinished.map((u) => [u.profileId, u.next])).toEqual([['ann', 'used-before']]);
    expect(opened(h.calls)).toEqual([]);
  });

  it('a finished profile beside an unfinished setup is listed apart', async () => {
    const h = harness([row('ann'), row('ben', { setup: progress('asked') })]);
    await h.c.start();
    expect(h.c.state.screen).toBe('picker');
    expect(h.c.state.unfinished.map((u) => u.profileId)).toEqual(['ben']);
  });

  it.each([['signedIn'], ['asked'], ['usedBefore']])('choosing a setup at "%s" does not open it', async (state) => {
    const h = harness([row('ann'), row('ben', { setup: progress(state) })]);
    await h.c.start();
    await h.c.choose('ben');
    expect(h.c.state.screen).toBe('picker');
    expect(opened(h.calls)).toEqual([]);
  });

  it('opening a setup that has work to do registers first run (Allow always, then every later state)', async () => {
    for (const [state, extra] of [['paired', {}], ['styled', { answers: ANSWERS }]] as const) {
      const h = harness([row('ann'), row('ben', { setup: progress(state, extra) })]);
      await h.c.start();
      await h.c.choose('ben');
      expect(h.c.state.screen, state).toBe('open');
      expect(h.calls, state).toEqual(['open:ben', 'first-run:ben']);
    }
  });

  it('opening a finished profile does not register first run', async () => {
    const h = harness([row('ann', { setup: progress('done') })]);
    await h.c.start();
    expect(h.c.state.screen).toBe('open');
    expect(h.calls).toEqual(['open:ann']);
    expect(h.c.state.unfinished).toEqual([]);
  });

  it('unreadable progress is listed as corrupt and never opened (only Remove mends it)', async () => {
    const h = harness([row('ann'), row('ben', { setup: { v: 2 } })]);
    await h.c.start();
    expect(h.c.state.unfinished).toEqual([expect.objectContaining({ profileId: 'ben', state: null, next: 'corrupt' })]);
    await h.c.choose('ben');
    expect(h.c.state.screen).toBe('picker');
    expect(opened(h.calls)).toEqual([]);
  });

  it('when the open setup reaches a step that needs no session it is closed, and when it finishes it leaves the list', async () => {
    const profiles = [row('ann'), row('ben', { setup: progress('paired') })];
    const h = harness(profiles);
    await h.c.start();
    await h.c.choose('ben');
    expect(h.c.state.screen).toBe('open');
    // the Allow-always check passed: the work wrote `signedIn`, which waits for the person's answers
    profiles[1] = row('ben', { setup: progress('signedIn') });
    await h.c.refreshSetups();
    expect(h.c.state.screen).toBe('picker');
    expect(h.calls).toContain('close');
    profiles[1] = row('ben', { setup: progress('done') });
    await h.c.refreshSetups();
    expect(h.c.state.unfinished).toEqual([]);
  });
});

describe('lock timeout (spec 15 §4)', () => {
  it('locks after 5 minutes in the background through closeProfile, and not before', async () => {
    const h = harness([row('ann', { lock: 'pin' })], { pins: { ann: PIN } });
    await h.c.start();
    await h.c.unlock(PIN);
    h.env.set({ visible: false });
    await h.clock.advance(LOCK_TIMEOUT_MS - 1000);
    expect(h.c.state.screen).toBe('open');
    h.env.set({ visible: true });
    await h.clock.advance(5000);
    expect(h.c.state.screen).toBe('open');
    h.calls.length = 0;
    h.env.set({ visible: false });
    await h.clock.advance(LOCK_TIMEOUT_MS + 1000);
    await flush();
    expect(h.calls).toEqual(['close']);
    expect(h.c.state.screen).toBe('lock');
    expect(h.c.state.session).toBeNull();
  });

  it('a profile without an app lock is not locked by the timeout', async () => {
    const h = harness([row('ann')]);
    await h.c.start();
    h.env.set({ visible: false });
    await h.clock.advance(LOCK_TIMEOUT_MS * 3);
    expect(h.c.state.screen).toBe('open');
  });
});

describe('the notice before the lock (spec 07 §7)', () => {
  const opened = async () => {
    const h = harness([row('ann', { lock: 'pin' })], { pins: { ann: PIN } });
    await h.c.start();
    await h.c.unlock(PIN);
    const heard: string[] = [];
    const stop = h.c.onLockSoon(() => heard.push(h.c.state.screen));
    h.env.set({ visible: false });
    return { h, heard, stop };
  };

  it('comes shortly before the lock while the profile is still open, and does not move the lock', async () => {
    const { h, heard } = await opened();
    await h.clock.advance(LOCK_TIMEOUT_MS - LOCK_NOTICE_MS - 1000);
    expect(heard).toEqual([]);
    await h.clock.advance(1000);
    expect(heard).toEqual(['open']);
    await h.clock.advance(LOCK_NOTICE_MS - 1000);
    expect(h.c.state.screen).toBe('open');
    await h.clock.advance(1000);
    await flush();
    expect(h.c.state.screen).toBe('lock');
    expect(heard).toEqual(['open']);
  });

  it('does not come when the person is back in time, or once the listener has gone', async () => {
    const { h, heard, stop } = await opened();
    await h.clock.advance(LOCK_TIMEOUT_MS - LOCK_NOTICE_MS - 1000);
    h.env.set({ visible: true });
    await h.clock.advance(LOCK_TIMEOUT_MS);
    expect(heard).toEqual([]);
    stop();
    h.env.set({ visible: false });
    await h.clock.advance(LOCK_TIMEOUT_MS + 1000);
    await flush();
    expect(heard).toEqual([]);
    expect(h.c.state.screen).toBe('lock');
  });

  it('a listener that throws or never ends does not hold the lock', async () => {
    const { h } = await opened();
    h.c.onLockSoon(() => { throw new Error('listener'); });
    h.c.onLockSoon(() => void new Promise(() => {}));
    await h.clock.advance(LOCK_TIMEOUT_MS);
    await flush();
    expect(h.c.state.screen).toBe('lock');
  });
});

describe('time away does not trust the clock a person can set (spec 15 §4)', () => {
  const HOUR = 60 * MIN;
  async function opened() {
    const h = harness([row('ann', { lock: 'pin' })], { pins: { ann: PIN } });
    await h.c.start();
    await h.c.unlock(PIN);
    expect(h.c.state.screen).toBe('open');
    h.env.set({ visible: false });
    return h;
  }
  const back = async (h: Awaited<ReturnType<typeof opened>>) => { h.env.set({ visible: true }); await flush(); return h.c.state.screen; };

  it('the clock set back while the frozen app was hidden for an hour: the lock is asked for', async () => {
    const h = await opened();
    h.off.mono += HOUR;
    h.off.wall += HOUR - 2 * HOUR; // an hour passed, and the clock was then set back two
    expect(await back(h)).toBe('lock');
  });
  it('set back to just after it was hidden: the clock that only runs forward still says an hour', async () => {
    const h = await opened();
    h.off.mono += HOUR;
    h.off.wall += 1000;
    expect(await back(h)).toBe('lock');
  });
  it('set back while the other clock stood still (the device slept): a clock that went backwards counts as time up', async () => {
    const h = await opened();
    h.off.wall -= HOUR;
    expect(await back(h)).toBe('lock');
  });
  it('the device slept with its clock left alone: the wall clock says how long', async () => {
    const h = await opened();
    h.off.wall += HOUR;
    expect(await back(h)).toBe('lock');
  });
  it('a short time away on two clocks that agree does not lock', async () => {
    const h = await opened();
    h.off.wall += MIN; h.off.mono += MIN;
    expect(await back(h)).toBe('open');
  });

  async function idle() {
    const h = harness([row('ann'), row('ben')]);
    await h.c.start();
    await h.c.choose('ann');
    return h;
  }
  it('inactivity: the clock set back an hour does not put the picker off', async () => {
    const h = await idle();
    h.off.wall -= HOUR;
    await h.clock.advance(15 * MIN + 1000);
    await flush();
    expect(h.c.state.screen).toBe('picker');
  });
  it('inactivity: set back while the other clock stood still counts as time up', async () => {
    const h = await idle();
    h.env.set({ visible: false });
    h.off.wall -= HOUR;
    h.env.set({ visible: true });
    await flush();
    expect(h.c.state.screen).toBe('picker');
  });
  it('inactivity: a small step back from the device setting its own clock does not send anyone away while they are using the app', async () => {
    const h = await idle();
    await h.clock.advance(MIN);
    h.c.activity();
    h.off.wall -= 2000;
    h.env.set({ visible: false });
    h.env.set({ visible: true });
    await flush();
    expect(h.c.state.screen).toBe('open');
    await h.clock.advance(14 * MIN);
    expect(h.c.state.screen).toBe('open');
    await h.clock.advance(MIN + 1000);
    await flush();
    expect(h.c.state.screen).toBe('picker');
  });
  it('the app is given the page\'s forward-only clock (code check: root)', () => {
    expect(readFileSync(new URL('./root.ts', import.meta.url), 'utf8')).toMatch(/new ShellController\(\{[\s\S]*?monotonic: \(\) => performance\.now\(\)/);
  });
});

describe('inactivity and the picker (spec 15 §3)', () => {
  it('returns to the picker after 15 minutes without activity when there is more than one profile', async () => {
    const h = harness([row('ann'), row('ben')]);
    await h.c.start();
    await h.c.choose('ann');
    await h.clock.advance(14 * MIN);
    expect(h.c.state.screen).toBe('open');
    h.c.activity();
    await h.clock.advance(14 * MIN);
    expect(h.c.state.screen).toBe('open');
    await h.clock.advance(2 * MIN);
    await flush();
    expect(h.c.state.screen).toBe('picker');
    expect(h.c.state.session).toBeNull();
  });

  it('is configurable per device', async () => {
    const h = harness([row('ann'), row('ben')], { inactivity: '2' });
    await h.c.start();
    await h.c.choose('ann');
    await h.clock.advance(2 * MIN + 1000);
    await flush();
    expect(h.c.state.screen).toBe('picker');
  });

  it('does nothing with a single profile', async () => {
    const h = harness([row('ann')]);
    await h.c.start();
    await h.clock.advance(60 * MIN);
    expect(h.c.state.screen).toBe('open');
  });

  it('waits while an editor is open, then returns to the picker', async () => {
    const h = harness([row('ann'), row('ben')]);
    await h.c.start();
    await h.c.choose('ann');
    const end = h.c.beginEditing();
    await h.clock.advance(40 * MIN);
    await flush();
    expect(h.c.state.screen).toBe('open');
    end();
    await h.clock.advance(16 * MIN);
    await flush();
    expect(h.c.state.screen).toBe('picker');
  });

  it('the lock screen also gives way to the picker after inactivity', async () => {
    const h = harness([row('ann', { lock: 'pin' }), row('ben')], { pins: { ann: PIN } });
    await h.c.start();
    await h.c.choose('ann');
    expect(h.c.state.screen).toBe('lock');
    await h.clock.advance(16 * MIN);
    await flush();
    expect(h.c.state.screen).toBe('picker');
  });
});

describe('never under an editor (spec 14 §7)', () => {
  it('whenNotEditing runs at once without an editor, and waits for the editor to close otherwise', async () => {
    const h = harness([row('ann')]);
    await h.c.start();
    const ran: string[] = [];
    h.c.whenNotEditing(() => ran.push('now'));
    expect(ran).toEqual(['now']);
    const end = h.c.beginEditing();
    h.c.whenNotEditing(() => ran.push('later'));
    const cancelled = h.c.whenNotEditing(() => ran.push('never'));
    cancelled();
    expect(ran).toEqual(['now']);
    end();
    expect(ran).toEqual(['now', 'later']);
  });
});

describe('the person switcher (spec 15 §1)', () => {
  it('starts on the open person; a guardian may view each child and the family, and the choice resets on the next profile', async () => {
    const h = harness([row('ann', { role: 'guardian' }), row('ben')]);
    await h.c.start();
    await h.c.choose('ann');
    expect(h.c.state.viewing).toBe(PEOPLE.ann);
    expect(h.c.state.people.map((m) => m.name)).toEqual(['Ann', 'Kid']);
    h.c.setViewing(PEOPLE.kid);
    expect(h.c.state.viewing).toBe(PEOPLE.kid);
    h.c.setViewing(FAMILY_VIEW);
    expect(h.c.state.viewing).toBe(FAMILY_VIEW);
    h.c.setViewing(PEOPLE.pal);
    expect(h.c.state.viewing).toBe(FAMILY_VIEW);
    await h.c.showPicker();
    expect(h.c.state.viewing).toBeNull();
    await h.c.choose('ann');
    expect(h.c.state.viewing).toBe(PEOPLE.ann);
  });

  it('a guardian\'s phone added by camera (its row still `adult`) may view the children at once, as the record makes it a guardian (R11-00)', async () => {
    const h = harness([row('ann')]);
    h.runtime.openProfile = async (p) => {
      const session = fakeSession(p, () => fakeSnapshot([PEOPLE.kid]));
      h.setCurrent(session);
      return { ok: true, session };
    };
    await h.c.start();
    expect(h.c.state.profile?.role).toBe('guardian');
    expect(h.c.canView(PEOPLE.kid)).toBe(true);
  });

  it('a solo adult\'s phone added by camera stays an adult, and a child\'s device never becomes a guardian (R11-00 negatives)', async () => {
    const solo = harness([row('ann')]);
    solo.runtime.openProfile = async (p) => {
      const session = fakeSession(p, () => fakeSnapshot([]));
      solo.setCurrent(session);
      return { ok: true, session };
    };
    await solo.c.start();
    expect(solo.c.state.profile?.role).toBe('adult');
    for (const role of ['child', 'adult'] as const) {
      const kid = harness([row('kid', { role })]);
      kid.runtime.openProfile = async (p) => {
        const session = fakeSession(p, () => fakeSnapshot([PEOPLE.kid]));
        kid.setCurrent(session);
        return { ok: true, session };
      };
      await kid.c.start();
      expect(kid.c.state.profile?.role).toBe(role);
    }
  });

  it('an adult or a child sees only their own space', async () => {
    const h = harness([row('kid', { role: 'child' })]);
    await h.c.start();
    h.c.setViewing(FAMILY_VIEW);
    h.c.setViewing(PEOPLE.ann);
    expect(h.c.state.viewing).toBe(PEOPLE.kid);
  });

  it('falls back to the guardian when the viewed child leaves the record', async () => {
    const h = harness([row('ann', { role: 'guardian' })]);
    let kids = [PEOPLE.kid];
    let push = (): void => undefined;
    h.runtime.openProfile = async (p) => {
      const session = fakeSession(p, () => fakeSnapshot(kids)) as ProfileSession & { pushSnapshot(): void };
      push = () => session.pushSnapshot();
      h.setCurrent(session);
      return { ok: true, session };
    };
    await h.c.start();
    h.c.setViewing(PEOPLE.kid);
    expect(h.c.state.viewing).toBe(PEOPLE.kid);
    kids = [];
    push();
    expect(h.c.state.viewing).toBe(PEOPLE.ann);
  });
});

describe('a name or colour changed by a record from another device (spec 05 §4)', () => {
  it('shows on the open profile at once, without an edit on this device', async () => {
    const h = harness([row('ann', { role: 'guardian' })]);
    let guardian = { pubkey: PEOPLE.ann, name: 'Ann', colour: 'teal' };
    let push = (): void => undefined;
    h.runtime.openProfile = async (p) => {
      const snap = () => ({ ledger: { record: { managing: PEOPLE.ann, guardians: [guardian], children: [] } } }) as never;
      const session = fakeSession(p, snap) as ProfileSession & { pushSnapshot(): void };
      push = () => session.pushSnapshot();
      h.setCurrent(session);
      return { ok: true, session };
    };
    await h.c.start();
    await h.c.choose('ann');
    expect(h.c.state.profile).toMatchObject({ name: 'Ann', colour: 'teal' });
    guardian = { pubkey: PEOPLE.ann, name: 'Annie', colour: 'orange' };
    push();
    expect(h.c.state.profile).toMatchObject({ name: 'Annie', colour: 'orange' });
  });
});

describe('sync indicator (spec 15 §1)', () => {
  const sched = (o: Partial<SchedulerState>): SchedulerState => ({ busy: false, current: null, offline: false, waiting: [], rounds: 1, lastRoundAt: 1, ...o });
  const w = (reason: 'offline' | 'signer-asleep' | 'signer-refused' | 'cant-reach-signer' | 'no-guardian-link' | 'child-busy' | 'working') => ({ what: 'batch', reason, since: 0 });

  it('does not show a success mark before loading or for an unsupported backend', () => {
    expect(syncIndicator(null)).toEqual({ kind: 'unknown' });
    expect(syncIndicator(null, true)).toEqual({ kind: 'problem' });
    expect(syncIndicator(sched({}), false, 3)).toEqual({ kind: 'unavailable' });
    // With relays the scheduler alone can't say it (05 §5): what was sent isn't known here.
    expect(syncIndicator(sched({}), false, 2)).toEqual({ kind: 'unknown' });
    // Keys that are still to come or to go (04 §5): not up to date, and still offline first.
    expect(syncIndicator(sched({}), false, 2, true)).toEqual({ kind: 'syncing' });
    expect(syncIndicator(sched({ offline: true }), false, 2, true)).toMatchObject({ kind: 'offline' });
  });

  it('maps the scheduler state', () => {
    expect(syncIndicator(sched({}))).toEqual({ kind: 'synced' });
    expect(syncIndicator(sched({ busy: true }))).toEqual({ kind: 'syncing' });
    expect(syncIndicator(sched({ waiting: [w('signer-asleep')] }))).toEqual({ kind: 'syncing' });
    expect(syncIndicator(sched({ waiting: [w('child-busy')] }))).toEqual({ kind: 'syncing' }); // wait ruling C1: the new causes are work in hand, never a problem
    expect(syncIndicator(sched({ waiting: [w('working')] }))).toEqual({ kind: 'syncing' });
    expect(syncIndicator(sched({ offline: true, waiting: [w('offline'), w('offline')] }))).toEqual({ kind: 'offline', count: 2 });
    expect(syncIndicator(sched({ waiting: [w('signer-refused')] }))).toEqual({ kind: 'problem' });
    expect(syncIndicator(sched({ offline: true, waiting: [w('cant-reach-signer')] }))).toEqual({ kind: 'problem' });
  });
});

describe('navigation (spec 15 §1, §7)', () => {
  it('has five primary sections including Calendar', () => {
    expect(PRIMARY_NAV.map((n) => n.href)).toEqual(['/', '/log', '/plan', '/calendar', '/timeline']);
  });
  it('matches the active section, and the first-run and verifier routes are bare', () => {
    expect(isActive('/', '/')).toBe(true);
    expect(isActive('/', '/log')).toBe(false);
    expect(isActive('/log', '/log/new')).toBe(true);
    expect(isActive('/log', '/login')).toBe(false);
    expect(isBareRoute('/setup')).toBe(true);
    expect(isBareRoute('/setup/forgotten')).toBe(true);
    expect(isBareRoute('/verify')).toBe(true);
    expect(isBareRoute('/setupx')).toBe(false);
    expect(isBareRoute('/log')).toBe(false);
  });
});

describe('the reminder to disconnect a removed setup in My Signet (spec 01 §4 "Resuming, in detail": kept until shown)', () => {
  const NPUB = 'npub1abcdefg…12345678';

  it('removing one of two profiles: the other opens by itself and the reminder is on show there', async () => {
    const h = harness([row('ann'), row('ben')]);
    await h.c.start();
    expect(h.c.state.screen).toBe('picker');
    expect(h.c.state.reminders).toEqual([]);
    // What the shell does on a Remove: the reminder is saved, the profile goes, the device is read again.
    await h.c.rememberDisconnect(NPUB);
    h.profiles.splice(1, 1);
    await h.c.reload();
    expect(h.c.state.screen).toBe('open');
    expect(h.c.state.profile?.id).toBe('ann');
    expect(h.c.state.reminders).toEqual([NPUB]);
  });

  it('is saved on the device: a restart shows it again until the person dismisses it, and only then is it gone', async () => {
    const first = harness([row('ann')]);
    await first.c.start();
    await first.c.rememberDisconnect(NPUB);
    await first.c.rememberDisconnect(NPUB); // the same one twice is one reminder
    expect(first.c.state.reminders).toEqual([NPUB]);
    const second = harness([row('ann')], { settings: first.settings });
    await second.c.start();
    expect(second.c.state.reminders).toEqual([NPUB]);
    await second.c.dismissReminders();
    expect(second.c.state.reminders).toEqual([]);
    const third = harness([row('ann')], { settings: first.settings });
    await third.c.start();
    expect(third.c.state.reminders).toEqual([]);
  });

  it('a reminder added while another is on show is not lost by dismissing the first', async () => {
    const h = harness([row('ann')]);
    await h.c.start();
    await h.c.rememberDisconnect(NPUB);
    const dismissing = h.c.dismissReminders();
    await h.c.rememberDisconnect('npub1zzzzzzz…87654321');
    await dismissing;
    expect(h.c.state.reminders).toEqual(['npub1zzzzzzz…87654321']);
  });
});

describe('timeouts from the device settings (spec 05 §4, 15 §3-§4; plan Task 19)', () => {
  it('reads the lock timeout from the device setting, 5 minutes unless set, and refuses a value out of range', async () => {
    const settings = new Map<string, string>();
    const db = { setting: async (k: string) => settings.get(k) ?? null, putSetting: async (k: string, v: string | null) => void (v === null ? settings.delete(k) : settings.set(k, v)) };
    expect(await lockTimeoutMs(db)).toBe(DEFAULT_LOCK_TIMEOUT_MINUTES * MIN);
    await setLockTimeoutMinutes(db, 12);
    expect(settings.get(LOCK_TIMEOUT_KEY)).toBe('12');
    expect(await lockTimeoutMs(db)).toBe(12 * MIN);
    await expect(setLockTimeoutMinutes(db, 0)).rejects.toThrow(/lock timeout/);
    await expect(setLockTimeoutMinutes(db, 1.5)).rejects.toThrow(/lock timeout/);
    settings.set(LOCK_TIMEOUT_KEY, 'banana');
    expect(await lockTimeoutMs(db)).toBe(5 * MIN);
  });

  it('locks after the timeout the device setting gives, and takes a new one from refreshTimeouts', async () => {
    const h = harness([row('ann', { lock: 'pin' })], { pins: { ann: PIN }, settings: new Map([[LOCK_TIMEOUT_KEY, '2']]) });
    await h.c.start();
    await h.c.unlock(PIN);
    h.env.set({ visible: false });
    await h.clock.advance(MIN + 30_000);
    expect(h.c.state.screen).toBe('open');
    await h.clock.advance(40_000);
    await flush();
    expect(h.c.state.screen).toBe('lock');
    h.env.set({ visible: true });
    await h.c.unlock(PIN);
    h.settings.set(LOCK_TIMEOUT_KEY, '10');
    await h.c.refreshTimeouts();
    h.env.set({ visible: false });
    await h.clock.advance(9 * MIN);
    expect(h.c.state.screen).toBe('open');
    await h.clock.advance(2 * MIN);
    await flush();
    expect(h.c.state.screen).toBe('lock');
  });

  it.each([
    { method: 'PIN', deadline: 'hidden timer' },
    { method: 'biometric', deadline: 'hidden timer' },
    { method: 'PIN', deadline: 'visible elapsed clock' },
    { method: 'biometric', deadline: 'visible elapsed clock' },
  ])('cancels a pending $method opening at the $deadline lock deadline', async ({ method, deadline }) => {
    const profile = row('ann', { lock: 'pin' });
    const h = harness([profile], { pins: { ann: PIN }, probe: { biometric: true } });
    await h.c.start();
    let signal!: AbortSignal;
    let release!: (result: OpenResult) => void;
    h.runtime.openProfile = (_row, opts) => {
      signal = opts!.signal!;
      // Intentionally ignores cancellation to exercise the shell's late-success defence as well.
      return new Promise((done) => { release = done; });
    };
    const opening = method === 'PIN' ? h.c.unlock(PIN) : h.c.unlockBiometric();
    await flush();
    expect(signal.aborted).toBe(false);
    if (deadline === 'visible elapsed clock') h.clock.schedule = () => () => {};
    h.env.set({ visible: false });
    await h.clock.advance(LOCK_TIMEOUT_MS + 1000);
    if (deadline === 'visible elapsed clock') {
      expect(signal.aborted).toBe(false);
      h.env.set({ visible: true });
    }
    await flush();
    expect(signal.aborted).toBe(true);
    expect(h.c.state.screen).toBe('lock');
    expect(h.c.state.lock.busy).toBe(false);
    expect(h.c.state.lock.error).toBeNull();
    expect(h.c.state.failure).toBeNull();
    const session = fakeSession(profile);
    h.setCurrent(session);
    release({ ok: true, session });
    await opening;
    expect(h.runtime.current()).toBeNull();
    expect(h.c.state.screen).toBe('lock');
    expect(h.c.state.failure).toBeNull();
  });

  it('keeps an ordinary unprotected grace opening through the background lock deadline', async () => {
    const profile = row('ann');
    const h = harness([profile]);
    let signal!: AbortSignal;
    let release!: (result: OpenResult) => void;
    h.runtime.openProfile = (_row, opts) => {
      signal = opts!.signal!;
      return new Promise((done) => { release = done; });
    };
    const starting = h.c.start();
    await flush();
    h.env.set({ visible: false });
    await h.clock.advance(LOCK_TIMEOUT_MS + 1000);
    h.env.set({ visible: true });
    expect(signal.aborted).toBe(false);
    const session = fakeSession(profile);
    h.setCurrent(session);
    release({ ok: true, session });
    await starting;
    expect(h.c.state.screen).toBe('open');
    expect(h.runtime.current()).toBe(session);
  });

  it('takes a new inactivity timeout from refreshTimeouts and starts the clock again', async () => {
    const h = harness([row('ann'), row('ben')]);
    await h.c.start();
    await h.c.choose('ann');
    h.settings.set('inactivity-minutes', '3');
    await h.c.refreshTimeouts();
    await h.clock.advance(2 * MIN);
    expect(h.c.state.screen).toBe('open');
    await h.clock.advance(2 * MIN);
    await flush();
    expect(h.c.state.screen).toBe('picker');
  });

  it('reads the registry row again when the lock is set, so the background lock arms', async () => {
    const h = harness([row('ann')]);
    await h.c.start();
    expect(h.c.state.profile?.lock).toBe('none');
    h.profiles[0] = row('ann', { lock: 'pin' });
    await h.c.refreshProfile();
    expect(h.c.state.profile?.lock).toBe('pin');
    h.env.set({ visible: false });
    await h.clock.advance(LOCK_TIMEOUT_MS + 1000);
    await flush();
    expect(h.c.state.screen).toBe('lock');
  });

  it('a PIN that heals a row saying none is read back at once: the shell knows the lock, so Settings offers Change and Turn off, not Set a lock', async () => {
    const h = harness([row('ann')], { pins: { ann: PIN }, heal: true });
    await h.c.start();
    expect(h.c.state.screen).toBe('lock');
    expect(h.c.state.profile?.lock).toBe('none');
    await h.c.unlock(PIN);
    await flush();
    expect(h.c.state.screen).toBe('open');
    expect(h.profiles[0]!.lock).toBe('pin');
    expect(h.c.state.profile?.lock).toBe('pin'); // what Settings' "Set a lock" and "Change" read
    expect(h.c.state.profiles[0]!.lock).toBe('pin');
  });

  it('a PIN that heals a row saying none arms the background lock: back after the timeout, the app asks for the PIN', async () => {
    const h = harness([row('ann')], { pins: { ann: PIN }, heal: true });
    await h.c.start();
    await h.c.unlock(PIN);
    await flush();
    expect(h.c.state.screen).toBe('open');
    h.calls.length = 0;
    h.env.set({ visible: false });
    await h.clock.advance(LOCK_TIMEOUT_MS + 1000);
    h.env.set({ visible: true });
    await flush();
    expect(h.calls).toEqual(['close']);
    expect(h.c.state.screen).toBe('lock');
  });

  it('a PIN that opened a profile whose row could not be put right still locks it in the background', async () => {
    const pins: Record<string, string> = { ann: PIN };
    const h = harness([row('ann')], { pins, unnamedLock: true });
    await h.c.start();
    await h.c.unlock(PIN);
    await flush();
    expect(h.c.state.screen).toBe('open');
    expect(h.c.state.profile?.lock).toBe('none');
    const away = async () => { h.env.set({ visible: false }); await h.clock.advance(LOCK_TIMEOUT_MS + 1000); h.env.set({ visible: true }); await flush(); };
    await away();
    expect(h.c.state.screen).toBe('lock');
    expect(h.c.state.session).toBeNull();
    // Another tab took the PIN off meanwhile: nothing asks for one the store no longer holds, and the profile no longer locks.
    await h.c.unlock(PIN);
    delete pins['ann'];
    await away();
    expect(h.c.state.screen).toBe('open');
    h.calls.length = 0;
    await away();
    expect(h.calls).toEqual([]);
  });

  it('opens the profile again with its new row: at once without a lock, at the lock screen with one', async () => {
    const open = harness([row('ann')]);
    await open.c.start();
    open.calls.length = 0;
    open.profiles[0] = row('ann', { role: 'guardian' });
    await open.c.reopen();
    expect(open.calls).toEqual(['open:ann', 'close']); // the fake logs the open, then closes the session it replaces
    expect(open.c.state.screen).toBe('open');
    expect(open.c.state.session?.profile.role).toBe('guardian');

    const locked = harness([row('ann', { lock: 'pin' })], { pins: { ann: PIN } });
    await locked.c.start();
    await locked.c.unlock(PIN);
    locked.calls.length = 0;
    locked.profiles[0] = row('ann', { lock: 'pin', role: 'guardian' });
    await locked.c.reopen();
    expect(locked.calls).toEqual(['close']);
    expect(locked.c.state.screen).toBe('lock');
    await locked.c.unlock(PIN);
    expect(locked.c.state.session?.profile.role).toBe('guardian');
  });
});

describe('keyProbe (what the lock screen is told, spec 15 §4)', () => {
  const store = (o: { enabled: boolean[]; available?: boolean; stop?: 'changed' | null }) => {
    const enabled = [...o.enabled], probed = { available: 0 };
    return { probed, keyState: async () => 'protected' as const, biometricEnabled: () => enabled.shift() ?? false, biometricAvailable: async () => { probed.available++; return o.available ?? true; }, takeBiometricStop: () => o.stop ?? null, disableBiometric: async () => undefined };
  };
  it('no copy: asks the provider nothing, which stays cold', async () => {
    const ks = store({ enabled: [false] });
    expect(await keyProbe(ks)).toEqual({ keyState: 'protected', biometric: false, biometricStop: null });
    expect(ks.probed.available).toBe(0);
  });
  it('a copy that can answer is offered', async () => {
    expect((await keyProbe(store({ enabled: [true, true] }))).biometric).toBe(true);
  });
  it('a copy found dead by looking is not offered, and the stop is told', async () => {
    expect(await keyProbe(store({ enabled: [true, false], stop: 'changed' }))).toEqual({ keyState: 'protected', biometric: false, biometricStop: 'changed' });
  });
  describe('a mandatory lock (spec 15 §3, §4; the owner\'s ruling)', () => {
    const held = (o: { fail?: boolean } = {}) => {
      let copy = true;
      return { available: 0, keyState: async () => 'protected' as const, biometricEnabled: () => copy, biometricAvailable: async () => true, takeBiometricStop: () => null, disableBiometric: async () => { if (o.fail) throw new Error('no'); copy = false; } };
    };
    it('a copy goes on the way to the lock screen, which says why, once', async () => {
      const ks = held();
      expect(await keyProbe(ks, true)).toEqual({ keyState: 'protected', biometric: false, biometricStop: 'required' });
      expect(await keyProbe(ks, true)).toEqual({ keyState: 'protected', biometric: false, biometricStop: null });
    });
    it('a drop that fails offers nothing, says nothing, and the lock screen still comes up', async () => {
      expect(await keyProbe(held({ fail: true }), true)).toEqual({ keyState: 'protected', biometric: false, biometricStop: null });
    });
    it('no copy: nothing to drop and nothing to say', async () => {
      const ks = held(); await ks.disableBiometric();
      ks.disableBiometric = async () => { throw new Error('not called'); };
      expect(await keyProbe(ks, true)).toEqual({ keyState: 'protected', biometric: false, biometricStop: null });
    });
    it('not mandatory: a copy stays', async () => {
      const ks = held();
      expect(await keyProbe(ks, false)).toEqual({ keyState: 'protected', biometric: true, biometricStop: null });
      expect(ks.biometricEnabled()).toBe(true);
    });
  });
});
