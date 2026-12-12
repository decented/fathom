import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProfileSession } from '../../app/runtime';

// The runner's order of things (spec 05 §9): which check runs when another is under way. The check itself is tested in app/auto-backup.test.ts.

const calls = vi.hoisted(() => [] as { profile: string; force: boolean; finish(value: string): void }[]);
vi.mock('../../app/auto-backup', () => ({
  runBackup: (host: { profile: { id: string } }, deps: { force?: boolean }) => new Promise<string>((finish) => calls.push({ profile: host.profile.id, force: deps.force === true, finish })),
}));
vi.mock('../../platform/desktop/files', () => ({ desktopBackup: () => ({}), tauriInvoke: () => () => Promise.resolve() }));

import { backUpNow, startAutoBackup } from './auto-backup-runner';

const session = (id: string): ProfileSession => ({ closed: false, profile: { id, role: 'guardian' }, state: () => ({ finishingRestore: false }), withHost: (run: (h: unknown) => unknown) => run({ profile: { id } }) }) as unknown as ProfileSession;
const profiles = (): string[] => calls.map((c) => c.profile);
/** Long enough for a run that isn't going to start to have started. */
const settled = (): Promise<void> => new Promise((r) => setTimeout(r, 50));

function runner() {
  let tell: (s: ProfileSession | null) => void = () => undefined;
  const win = { setInterval: () => 1, clearInterval: () => undefined } as unknown as Window & typeof globalThis;
  const stop = startAutoBackup(win, { db: { putSetting: () => Promise.resolve() }, subscribe: (l) => { tell = l; return () => undefined; } });
  return { open: (s: ProfileSession | null) => tell(s), stop };
}

describe('the backup runner', () => {
  beforeEach(() => void calls.splice(0));

  it('a profile that opens during a run for the one before gets its own check, after it', async () => {
    const r = runner();
    r.open(session('a'));
    await vi.waitFor(() => expect(profiles()).toEqual(['a']), { timeout: 20_000 });
    r.open(session('b'));
    await settled();
    expect(profiles()).toEqual(['a']);
    calls[0]!.finish('stopped');
    await vi.waitFor(() => expect(profiles()).toEqual(['a', 'b']));
    calls[1]!.finish('done');
    r.stop();
  });

  it.each(['a', 'b'])('a manual request queued for a closed session never forces the next session (%s)', async (next) => {
    const r = runner();
    try {
      r.open(session('a'));
      await vi.waitFor(() => expect(profiles()).toEqual(['a']), { timeout: 20_000 });
      const request = backUpNow();
      r.open(null);
      r.open(session(next));
      calls[0]!.finish('stopped');
      await vi.waitFor(() => expect(profiles()).toEqual(['a', next]));
      calls[1]!.finish('not-due');
      expect({ forced: calls[1]!.force, previous: await request }).toEqual({ forced: false, previous: 'stopped' });
    } finally { r.stop(); }
  });

  it('a new profile can still request Back up now while its own check waits for a previous profile', async () => {
    const r = runner();
    try {
      r.open(session('a'));
      await vi.waitFor(() => expect(profiles()).toEqual(['a']), { timeout: 20_000 });
      r.open(session('b'));
      const request = backUpNow();
      calls[0]!.finish('stopped');
      await vi.waitFor(() => expect(profiles()).toEqual(['a', 'b']));
      calls[1]!.finish('not-due');
      await vi.waitFor(() => expect(profiles()).toEqual(['a', 'b', 'b']));
      expect(calls.map((c) => c.force)).toEqual([false, false, true]);
      calls[2]!.finish('done');
      expect(await request).toBe('done');
    } finally { r.stop(); }
  });

  it('Back up now during a check runs after it, once; a second press joins it', async () => {
    const r = runner();
    r.open(session('a'));
    await vi.waitFor(() => expect(profiles()).toEqual(['a']), { timeout: 20_000 });
    const first = backUpNow();
    const second = backUpNow();
    calls[0]!.finish('not-due');
    await vi.waitFor(() => expect(calls.map((c) => c.force)).toEqual([false, true]));
    await settled();
    expect(calls).toHaveLength(2);
    calls[1]!.finish('done');
    expect(await first).toBe('done');
    expect(await second).toBe('done');
    r.stop();
  });
});
