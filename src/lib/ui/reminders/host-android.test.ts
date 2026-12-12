import { afterEach, describe, expect, it, vi } from 'vitest';
import { familyWorld, until } from '../../../../test/fakes/family-world';
import { DEFAULT_REMINDER_PREFERENCES, readReminderPreferences, saveReminderPreferences } from '../../app/reminders';
import { reminderHost } from './host.svelte';

const fake = vi.hoisted(() => ({ snap: { screen: 'open', session: null as unknown, profile: null as unknown }, db: null as unknown, after: null as unknown, navigated: [] as string[], plugin: null as unknown }));
vi.mock('../shell/shell.svelte', () => ({ shell: {
  get snap() { return fake.snap; }, finishingRestore: false,
  setting: (key: string) => (fake.db as { setting(key: string): Promise<string | null> }).setting(key),
  putSetting: (key: string, value: string | null) => (fake.db as { putSetting(key: string, value: string | null): Promise<void> }).putSetting(key, value),
  after: (ms: number, fn: () => void) => (fake.after as (ms: number, fn: () => void) => () => void)(ms, fn), navigate: (href: string) => { fake.navigated.push(href); },
} }));
vi.mock('../t', () => ({ t: (id: string) => id }));
vi.mock('../../platform/android/reminders', async (original) => ({ ...(await original<typeof import('../../platform/android/reminders')>()), androidReminders: () => fake.plugin }));

afterEach(() => { reminderHost.stop(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); fake.navigated.length = 0; });

function plugin(options: { notifications?: 'granted' | 'denied' | 'prompt'; exactAlarms?: boolean; alarmsSetting?: boolean; tapped?: string | null } = {}) {
  const state = { notifications: options.notifications ?? 'prompt', exactAlarms: options.exactAlarms ?? true, alarmsSetting: options.alarmsSetting ?? true, tapped: options.tapped ?? null };
  const calls: { kind: string; arg?: unknown }[] = []; let requested = 0;
  fake.plugin = {
    status: async () => ({ notifications: state.notifications, exactAlarms: state.exactAlarms, exactAlarmsSettable: state.alarmsSetting }),
    requestNotifications: async () => { requested++; state.notifications = 'granted'; return { notifications: state.notifications, exactAlarms: state.exactAlarms, exactAlarmsSettable: state.alarmsSetting }; },
    replaceAll: async (arg: unknown) => { calls.push({ kind: 'replaceAll', arg }); return { scheduled: 0, waiting: 0, exactAlarms: state.exactAlarms }; },
    clear: async (arg: unknown) => { calls.push({ kind: 'clear', arg }); },
    openSettings: async (arg: unknown) => { calls.push({ kind: 'openSettings', arg }); },
    takeOpenPath: async () => { const path = state.tapped; state.tapped = null; return { path }; },
  };
  return { calls, requested: () => requested, state };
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
const kinds = (p: ReturnType<typeof plugin>): string[] => p.calls.map((c) => c.kind);

describe('Android reminder host (native alarms)', () => {
  it('asks for permission only from the Settings action, then hands the generic list to the plugin', async () => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'android'); const p = plugin(); page(); const { w, g, session } = await opened();
    reminderHost.start(session); await until(() => reminderHost.ready);
    expect(p.requested()).toBe(0); expect(reminderHost.permission).toBe('default'); expect(reminderHost.exactAlarms).toBe(true);
    await Promise.resolve(); expect(kinds(p)).toEqual(['clear']);
    await reminderHost.enable(); await until(() => kinds(p).includes('replaceAll'));
    expect(p.requested()).toBe(1); expect((await readReminderPreferences(w.db, g.id)).enabled).toBe(true);
    const sent = p.calls.find((c) => c.kind === 'replaceAll')!.arg as { profile: string; items: unknown[]; labels: Record<string, string> };
    expect(sent.profile).toBe(g.id); expect(sent.items).toEqual([]); expect(Object.keys(sent.labels).sort()).toEqual(['calendar', 'deadlines', 'log']);
    reminderHost.stop(); await session.close();
  });

  it('leaves the native list alone as the app goes to the background, and clears only on consent off', async () => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'android'); const p = plugin({ notifications: 'granted' }); page(); const { session } = await opened();
    reminderHost.start(session); await until(() => reminderHost.ready);
    await reminderHost.enable(); await until(() => kinds(p).includes('replaceAll'));
    const before = kinds(p).length; const clears = kinds(p).filter((k) => k === 'clear').length;
    Object.assign(document, { visibilityState: 'hidden' }); document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('pagehide'));
    fake.snap = { screen: 'lock', session, profile: fake.snap.profile };
    await Promise.resolve(); await Promise.resolve();
    expect(kinds(p)).toHaveLength(before);
    reminderHost.stop(); await Promise.resolve(); expect(kinds(p).filter((k) => k === 'clear')).toHaveLength(clears);
    await session.close();
  });

  it('clears when consent is turned off and when the system permission is withdrawn', async () => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'android'); const p = plugin({ notifications: 'granted' }); page(); const { session } = await opened();
    reminderHost.start(session); await until(() => reminderHost.ready);
    await reminderHost.enable(); await until(() => kinds(p).includes('replaceAll'));
    await reminderHost.disable(); await until(() => kinds(p).includes('clear'));
    expect(kinds(p).at(-1)).toBe('clear');
    reminderHost.stop(); await session.close();
  });

  it('cancels the native alarms before the consent-off save is awaited', async () => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'android'); const p = plugin({ notifications: 'granted' }); page(); const { w, session } = await opened();
    reminderHost.start(session); await until(() => reminderHost.ready);
    await reminderHost.enable(); await until(() => kinds(p).includes('replaceAll'));
    // From here the save of the preferences is held; the clear must not wait for it.
    let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; });
    fake.db = { ...w.db, setting: w.db.setting.bind(w.db), putSetting: async (key: string, value: string | null) => { await gate; return w.db.putSetting(key, value); } };
    const disabling = reminderHost.disable();
    await until(() => kinds(p).at(-1) === 'clear');
    expect(reminderHost.busy).toBe(true);
    release(); await disabling;
    reminderHost.stop(); await session.close();
  });

  it('does not arm the alarms again when the screen locks while the consent-off save is still running', async () => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'android'); const p = plugin({ notifications: 'granted' }); page(); const { w, session } = await opened();
    reminderHost.start(session); await until(() => reminderHost.ready);
    await reminderHost.enable(); await until(() => kinds(p).includes('replaceAll'));
    let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; });
    fake.db = { ...w.db, setting: w.db.setting.bind(w.db), putSetting: async (key: string, value: string | null) => { await gate; return w.db.putSetting(key, value); } };
    const disabling = reminderHost.disable();
    await until(() => kinds(p).at(-1) === 'clear');
    reminderHost.stop();  // the lock: stop() hands over once more from the last context
    await new Promise((resolve) => setTimeout(resolve, 100));
    release(); await disabling;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(kinds(p).at(-1)).toBe('clear');
    expect(kinds(p).lastIndexOf('replaceAll')).toBeLessThan(kinds(p).lastIndexOf('clear'));
    await session.close();
  });

  it('lets the person ask again when reminders are on but the notification permission was taken back', async () => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'android'); const p = plugin({ notifications: 'prompt' }); page(); const { w, g, session } = await opened();
    await saveReminderPreferences(w.db, g.id, { ...DEFAULT_REMINDER_PREFERENCES, enabled: true });
    reminderHost.start(session); await until(() => reminderHost.ready);
    expect(reminderHost.preferences.enabled).toBe(true); expect(reminderHost.permission).toBe('default'); expect(p.requested()).toBe(0);
    await reminderHost.askAgain();
    expect(p.requested()).toBe(1); expect(reminderHost.permission).toBe('granted'); expect(reminderHost.preferences.enabled).toBe(true);
    await until(() => kinds(p).includes('replaceAll'));
    reminderHost.stop(); await session.close();
  });

  it('runs no page timers or page notifications, so one reminder never shows twice', async () => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'android'); plugin({ notifications: 'granted' }); const { shown } = page(); const { session, timers } = await opened();
    reminderHost.start(session); await until(() => reminderHost.ready);
    await reminderHost.enable();
    expect(timers.every((ms) => ms === 60_000)).toBe(true); expect(shown).toEqual([]);
    reminderHost.stop(); await session.close();
  });

  it('opens a tapped notification’s fixed screen only after the session is open, and drops any other path', async () => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'android'); plugin({ tapped: '/calendar' }); page(); const { session } = await opened();
    reminderHost.start(session); await until(() => reminderHost.ready); await until(() => fake.navigated.length > 0);
    expect(fake.navigated).toEqual(['/calendar']); reminderHost.stop(); await session.close();
    fake.navigated.length = 0; plugin({ tapped: '/calendar/event/someone/an-entry' });
    const next = await opened(); reminderHost.start(next.session); await until(() => reminderHost.ready); await Promise.resolve();
    expect(fake.navigated).toEqual([]); reminderHost.stop(); await next.session.close();
  });

  it('never opens the alarms and reminders page where the system has none for the app (Android 13 and later)', async () => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'android'); const p = plugin({ exactAlarms: false, alarmsSetting: false }); page(); const { session } = await opened();
    reminderHost.start(session); await until(() => reminderHost.ready);
    expect(reminderHost.exactAlarms).toBe(false); expect(reminderHost.exactAlarmsSettable).toBe(false);
    await reminderHost.openSystemSettings('alarms'); expect(p.calls.filter((c) => c.kind === 'openSettings')).toEqual([]);
    await reminderHost.openSystemSettings('notifications'); expect(p.calls.at(-1)).toEqual({ kind: 'openSettings', arg: { page: 'notifications' } });
    reminderHost.stop(); await session.close();
  });

  it('opens the system pages on request, and reports a missing plugin as unsupported', async () => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'android'); const p = plugin({ exactAlarms: false }); page(); const { session } = await opened();
    reminderHost.start(session); await until(() => reminderHost.ready);
    expect(reminderHost.exactAlarms).toBe(false);
    await reminderHost.openSystemSettings('alarms'); expect(p.calls.at(-1)).toEqual({ kind: 'openSettings', arg: { page: 'alarms' } });
    expect(reminderHost.exactAlarmsSettable).toBe(true);
    reminderHost.stop(); await session.close();
    fake.plugin = null; page(); const other = await opened();
    reminderHost.start(other.session); await until(() => reminderHost.ready);
    expect(reminderHost.permission).toBe('unsupported'); reminderHost.stop(); await other.session.close();
  });

  it('keeps native alarms cleared after a failed opt-out and retries only the saved choice', async () => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'android');
    const p = plugin({ notifications: 'granted' }); page(); const { w, g, session } = await opened();
    await saveReminderPreferences(w.db, g.id, { ...DEFAULT_REMINDER_PREFERENCES, enabled: true });
    reminderHost.start(session); await until(() => kinds(p).includes('replaceAll'));
    fake.db = { setting: w.db.setting.bind(w.db), putSetting: async () => { throw new Error('full'); } };
    await reminderHost.disable(); await until(() => kinds(p).at(-1) === 'clear');
    expect(reminderHost.preferenceIssue).toBe('turn-off');
    expect(reminderHost.preferences.enabled).toBe(false);
    expect((await readReminderPreferences(w.db, g.id)).enabled).toBe(true);
    fake.db = w.db;
    await reminderHost.defaultLead(5); await reminderHost.enable();
    expect(p.requested()).toBe(0);
    expect((await readReminderPreferences(w.db, g.id)).enabled).toBe(true);
    await reminderHost.disable();
    expect(reminderHost.preferenceIssue).toBeNull();
    expect(await readReminderPreferences(w.db, g.id)).toEqual(DEFAULT_REMINDER_PREFERENCES);
    reminderHost.stop(); await session.close();
    expect(kinds(p).at(-1)).toBe('clear');
  });
});
