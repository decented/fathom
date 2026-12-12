import { afterEach, describe, expect, it, vi } from 'vitest';
import { familyWorld, until } from '../../../../test/fakes/family-world';
import { DEFAULT_REMINDER_PREFERENCES, readReminderPreferences, saveReminderPreferences } from '../../app/reminders';
import { desktopRemindersOver } from '../../platform/desktop/reminders';
import { reminderHost } from './host.svelte';

const fake = vi.hoisted(() => ({ snap: { screen: 'open', session: null as unknown, profile: null as unknown }, db: null as unknown, after: null as unknown, navigated: [] as string[], shell: null as unknown }));
vi.mock('../shell/shell.svelte', () => ({ shell: {
  get snap() { return fake.snap; }, finishingRestore: false,
  setting: (key: string) => (fake.db as { setting(key: string): Promise<string | null> }).setting(key),
  putSetting: (key: string, value: string | null) => (fake.db as { putSetting(key: string, value: string | null): Promise<void> }).putSetting(key, value),
  after: (ms: number, fn: () => void) => (fake.after as (ms: number, fn: () => void) => () => void)(ms, fn), navigate: (href: string) => { fake.navigated.push(href); },
} }));
vi.mock('../t', () => ({ t: (id: string) => id }));
vi.mock('../../platform/desktop/reminders', async (original) => ({ ...(await original<typeof import('../../platform/desktop/reminders')>()), desktopReminders: () => { if (!fake.shell) throw Object.assign(new Error('Desktop shell required'), { name: 'NotSupported' }); return fake.shell; } }));

afterEach(() => { reminderHost.stop(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); fake.navigated.length = 0; });

/** The shell’s five commands, as the page sees them. */
function shell(options: { available?: boolean; tapped?: string | null } = {}) {
  const state = { available: options.available ?? true, tapped: options.tapped ?? null };
  const calls: { kind: string; arg?: unknown }[] = []; let statuses = 0;
  fake.shell = desktopRemindersOver(async (command, args) => {
    if (command === 'reminders_status') { statuses++; return { available: state.available }; }
    if (command === 'reminders_take_open_path') { const path = state.tapped; state.tapped = null; return { path }; }
    calls.push({ kind: command.replace('reminders_', ''), arg: args });
    return undefined;
  });
  return { calls, state, statuses: () => statuses };
}
function page() {
  const env = new EventTarget(); Object.assign(env, { focus: () => undefined });
  const shown: string[] = [];
  class NotificationApi { constructor(title: string) { shown.push(title); } static permission = 'granted'; static requestPermission = async () => 'granted'; onclick = null; close(): void { /* none */ } }
  vi.stubGlobal('window', env); vi.stubGlobal('Notification', NotificationApi);
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible', cookie: '' }));
  return { shown };
}
async function opened() {
  const w = familyWorld(); const g = await w.setUpGuardian(); const session = await w.open(w.main.runtime, g);
  const timers: number[] = [];
  fake.snap = { screen: 'open', session, profile: g }; fake.db = w.db; fake.after = (ms: number, fn: () => void) => { timers.push(ms); return w.clock.schedule(ms, fn); };
  return { w, g, session, timers };
}
const kinds = (s: ReturnType<typeof shell>): string[] => s.calls.map((c) => c.kind);

describe('desktop reminder host (the shell shows them)', () => {
  it('needs no permission prompt, and hands the generic list to the shell when reminders are turned on', async () => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'desktop'); const s = shell(); const { shown } = page(); const { w, g, session } = await opened();
    reminderHost.start(session); await until(() => reminderHost.ready);
    expect(reminderHost.permission).toBe('granted'); expect(reminderHost.exactAlarms).toBeNull();
    await Promise.resolve(); expect(kinds(s)).toEqual(['clear']);
    await reminderHost.enable(); await until(() => kinds(s).includes('replace_all'));
    expect((await readReminderPreferences(w.db, g.id)).enabled).toBe(true);
    const sent = s.calls.find((c) => c.kind === 'replace_all')!.arg as { profile: string; items: unknown[] };
    expect(sent.profile).toBe(g.id); expect(sent.items).toEqual([]); expect(Object.keys(sent).sort()).toEqual(['items', 'profile']);
    expect(shown).toEqual([]);
    reminderHost.stop(); await session.close();
  });

  it('leaves the shell’s list alone as the app goes to the background, and clears only on consent off', async () => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'desktop'); const s = shell(); page(); const { session } = await opened();
    reminderHost.start(session); await until(() => reminderHost.ready);
    await reminderHost.enable(); await until(() => kinds(s).includes('replace_all'));
    const before = kinds(s).length;
    Object.assign(document, { visibilityState: 'hidden' }); document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('pagehide'));
    fake.snap = { screen: 'lock', session, profile: fake.snap.profile };
    await Promise.resolve(); await Promise.resolve();
    expect(kinds(s)).toHaveLength(before);
    await reminderHost.disable().catch(() => undefined);
    reminderHost.stop(); await session.close();
  });

  it('clears when consent is turned off', async () => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'desktop'); const s = shell(); page(); const { session } = await opened();
    reminderHost.start(session); await until(() => reminderHost.ready);
    await reminderHost.enable(); await until(() => kinds(s).includes('replace_all'));
    await reminderHost.disable(); await until(() => kinds(s).at(-1) === 'clear');
    reminderHost.stop(); await session.close();
  });

  it('runs no page timers beyond the host’s own tick and no page notifications, so one reminder never shows twice', async () => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'desktop'); shell(); const { shown } = page(); const { session, timers } = await opened();
    reminderHost.start(session); await until(() => reminderHost.ready);
    await reminderHost.enable();
    expect(timers.every((ms) => ms === 60_000)).toBe(true); expect(shown).toEqual([]);
    reminderHost.stop(); await session.close();
  });

  it('opens a clicked notification’s fixed screen only once the session is open, and drops any other path', async () => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'desktop'); shell({ tapped: '/log' }); page(); const { session } = await opened();
    reminderHost.start(session); await until(() => reminderHost.ready); await until(() => fake.navigated.length > 0);
    expect(fake.navigated).toEqual(['/log']); reminderHost.stop(); await session.close();
    fake.navigated.length = 0; shell({ tapped: '/calendar/event/someone/an-entry' });
    const next = await opened(); reminderHost.start(next.session); await until(() => reminderHost.ready); await Promise.resolve();
    expect(fake.navigated).toEqual([]); reminderHost.stop(); await next.session.close();
  });

  it('asks the shell again as the window comes back, so a click that brought it forward is picked up', async () => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'desktop'); const s = shell(); page(); const { session } = await opened();
    reminderHost.start(session); await until(() => reminderHost.ready);
    const before = s.statuses();
    s.state.tapped = '/calendar';
    window.dispatchEvent(new Event('focus'));
    await until(() => fake.navigated.length > 0);
    expect(s.statuses()).toBeGreaterThan(before); expect(fake.navigated).toEqual(['/calendar']);
    reminderHost.stop(); await session.close();
  });

  it('reports a shell with no notification service as unsupported, keeps the choice, and starts handing over when the service appears', async () => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'desktop'); const s = shell({ available: false }); page(); const { w, g, session } = await opened();
    await saveReminderPreferences(w.db, g.id, { ...DEFAULT_REMINDER_PREFERENCES, enabled: true });
    reminderHost.start(session); await until(() => reminderHost.ready);
    expect(reminderHost.permission).toBe('unsupported'); expect(reminderHost.preferences.enabled).toBe(true);
    // A missing service is not a reason to forget the list the shell holds (it waits for the service); only consent off and removal clear it. The list is still kept up to date.
    await until(() => kinds(s).includes('replace_all'));
    expect(kinds(s)).not.toContain('clear');
    await reminderHost.enable(); expect(reminderHost.problem).toBeNull();
    s.state.available = true; window.dispatchEvent(new Event('focus'));
    await until(() => reminderHost.permission === 'granted');
    expect(kinds(s)).not.toContain('clear');
    reminderHost.stop(); await session.close();
  });

  it('still clears the shell’s list when consent is turned off while the service is missing', async () => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'desktop'); const s = shell({ available: false }); page(); const { w, g, session } = await opened();
    await saveReminderPreferences(w.db, g.id, { ...DEFAULT_REMINDER_PREFERENCES, enabled: true });
    reminderHost.start(session); await until(() => reminderHost.ready);
    await until(() => kinds(s).includes('replace_all'));
    await reminderHost.disable();
    expect(kinds(s)).toContain('clear');
    expect((await readReminderPreferences(w.db, g.id)).enabled).toBe(false);
    reminderHost.stop(); await session.close();
  });

  it('reports a missing shell (the desktop build in a plain browser) as unsupported', async () => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'desktop'); fake.shell = null; page(); const { session } = await opened();
    reminderHost.start(session); await until(() => reminderHost.ready);
    expect(reminderHost.permission).toBe('unsupported'); reminderHost.stop(); await session.close();
  });

  it('does not change the web host: the browser’s own notifications and timers', async () => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'web'); const s = shell(); page(); const { session } = await opened();
    reminderHost.start(session); await until(() => reminderHost.ready);
    expect(reminderHost.permission).toBe('granted'); await Promise.resolve(); expect(kinds(s)).toEqual([]);
    reminderHost.stop(); await session.close();
  });
});
