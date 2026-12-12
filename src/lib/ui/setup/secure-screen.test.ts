import { afterEach, describe, expect, it, vi } from 'vitest';

// The app's recents picture must never hold a set-up code or its check words (spec 14 §4, 02 §3): the window is marked secure from the moment a screen has them until it has not.
const world = (failures: { set?: Set<number> } = {}) => {
  const calls: boolean[] = []; let attempt = 0;
  const port = { set: vi.fn(async (secure: boolean) => { attempt++; calls.push(secure); if (failures.set?.has(attempt)) throw new Error('native failed'); }) };
  return { port, calls };
};
const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

describe('createSecureScreen', async () => {
  const { createSecureScreen } = await import('./secure-screen');

  it('sets while a screen holds it and clears when it lets go (the screen goes: navigating, a lock, a failure)', async () => {
    const w = world(); const screen = createSecureScreen(w.port);
    const release = screen.hold(); await settle();
    expect(w.calls).toEqual([true]);
    release(); await settle();
    expect(w.calls).toEqual([true, false]);
  });
  it('letting go twice clears once, and never clears for another holder', async () => {
    const w = world(); const screen = createSecureScreen(w.port);
    const first = screen.hold(), second = screen.hold(); await settle();
    first(); first(); await settle();
    expect(w.calls).toEqual([true]);
    second(); await settle();
    expect(w.calls).toEqual([true, false]);
  });
  it('a screen handing over to the next one (code screen to pending screen) is never unsecured in between', async () => {
    const w = world(); const screen = createSecureScreen(w.port);
    const old = screen.hold(); await settle();
    const next = screen.hold(); old(); await settle();
    expect(w.calls).toEqual([true]);
    next(); await settle();
    expect(w.calls).toEqual([true, false]);
  });
  it('holds and releases made back to back reach the window in order, ending where the last one left it', async () => {
    const w = world(); const screen = createSecureScreen(w.port);
    screen.hold()(); screen.hold()(); const keep = screen.hold(); await settle();
    expect(w.calls.at(-1)).toBe(true);
    keep(); await settle();
    expect(w.calls.at(-1)).toBe(false);
  });
  it('a failed native call does not throw into the screen, and is tried once more', async () => {
    const w = world({ set: new Set([1]) }); const screen = createSecureScreen(w.port);
    expect(() => screen.hold()).not.toThrow(); await settle();
    expect(w.calls).toEqual([true, true]);
  });
  it('a clear that fails is tried again by the next change, so a stuck flag does not outlive the next screen', async () => {
    const w = world({ set: new Set([2, 3]) }); const screen = createSecureScreen(w.port);
    const release = screen.hold(); await settle();
    release(); await settle();
    expect(w.calls).toEqual([true, false, false]);
    const again = screen.hold(); await settle(); again(); await settle();
    expect(w.calls.at(-1)).toBe(false);
  });
  it('a native port that throws before it returns a promise is also swallowed', async () => {
    const screen = createSecureScreen({ set: () => { throw new Error('plugin missing'); } });
    expect(() => { screen.hold()(); }).not.toThrow(); await settle();
  });
});

describe('createSecureScreen, a window left secure', async () => {
  const { createSecureScreen } = await import('./secure-screen');
  afterEach(() => { vi.useRealTimers(); });
  const timers = () => {
    const queue: { fn: () => void; cancelled: boolean }[] = [];
    return { queue, schedule: (_ms: number, fn: () => void) => { const item = { fn, cancelled: false }; queue.push(item); return () => { item.cancelled = true; }; },
      fire: async () => { const due = queue.splice(0).filter((t) => !t.cancelled); for (const t of due) t.fn(); await settle(); } };
  };
  const doc = () => Object.assign(new EventTarget(), { visibilityState: 'visible' as DocumentVisibilityState });

  it('when both attempts to clear fail, tries again on a timer until the window is clear, then stops', async () => {
    const w = world({ set: new Set([2, 3, 4]) }), t = timers();
    const screen = createSecureScreen(w.port, { timers: t, document: doc() as never });
    const release = screen.hold(); await settle(); release(); await settle();
    expect(w.calls).toEqual([true, false, false]);
    expect(t.queue.length).toBe(1);
    await t.fire(); expect(w.calls).toEqual([true, false, false, false, false]);
    expect(t.queue.length).toBe(0);
    await t.fire(); expect(w.calls.length).toBe(5);
  });
  it('also tries again when the page becomes visible or hidden', async () => {
    const w = world({ set: new Set([2, 3]) }), t = timers(), d = doc();
    const screen = createSecureScreen(w.port, { timers: t, document: d as never });
    const release = screen.hold(); await settle(); release(); await settle();
    expect(w.calls).toEqual([true, false, false]);
    d.dispatchEvent(new Event('visibilitychange')); await settle();
    expect(w.calls).toEqual([true, false, false, false]);
    d.dispatchEvent(new Event('visibilitychange')); await settle();
    expect(w.calls.length).toBe(4);
  });
  it('gives up after a bounded number of timer tries', async () => {
    const w = world({ set: new Set(Array.from({ length: 200 }, (_, i) => i + 2)) }), t = timers();
    const screen = createSecureScreen(w.port, { timers: t, document: doc() as never });
    const release = screen.hold(); await settle(); release(); await settle();
    for (let i = 0; i < 50; i++) await t.fire();
    expect(t.queue.length).toBe(0);
    expect(w.calls.length).toBeLessThan(40);
  });
  it('a new hold stops the pending tries, since it wants the window secure', async () => {
    const w = world({ set: new Set([2, 3]) }), t = timers();
    const screen = createSecureScreen(w.port, { timers: t, document: doc() as never });
    const first = screen.hold(); await settle(); first(); await settle();
    expect(w.calls).toEqual([true, false, false]);
    const next = screen.hold(); await settle();
    await t.fire();
    expect(w.calls).toEqual([true, false, false]);
    next(); await settle();
    expect(w.calls.at(-1)).toBe(false);
  });
});

describe('holdSecureScreen', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); vi.doUnmock('../../platform/android/screen'); });
  const load = async (target: string) => {
    vi.resetModules(); vi.stubEnv('VITE_FATHOM_TARGET', target);
    const setSecure = vi.fn(async (_: { secure: boolean }) => {});
    vi.doMock('../../platform/android/screen', () => ({ androidScreen: () => ({ setSecure }) }));
    return { setSecure, ...(await import('./secure-screen')) };
  };

  it('on the Android target, calls the plugin to set and to clear', async () => {
    const { holdSecureScreen, setSecure } = await load('android');
    const release = holdSecureScreen(); await settle();
    expect(setSecure.mock.calls).toEqual([[{ secure: true }]]);
    release(); await settle();
    expect(setSecure.mock.calls).toEqual([[{ secure: true }], [{ secure: false }]]);
  });
  it.each(['web', 'desktop', ''])('on the %s target, does nothing and loads nothing', async (target) => {
    const { holdSecureScreen, setSecure } = await load(target);
    holdSecureScreen()(); await settle();
    expect(setSecure).not.toHaveBeenCalled();
  });
});
