import { afterEach, describe, expect, it, vi } from 'vitest';
import { familyWorld, until } from '../../../../test/fakes/family-world';
import { readReminderPreferences } from '../../app/reminders';
import { notificationPreferencesKey } from '../../app/device-db';
import { reminderHost } from './host.svelte';

const fake = vi.hoisted(() => ({ snap: { screen: 'open', session: null as unknown, profile: null as unknown }, db: null as unknown, after: null as unknown }));
vi.mock('../shell/shell.svelte', () => ({ shell: {
  get snap() { return fake.snap; }, finishingRestore: false,
  setting: (key: string) => (fake.db as { setting(key: string): Promise<string | null> }).setting(key),
  putSetting: (key: string, value: string | null) => (fake.db as { putSetting(key: string, value: string | null): Promise<void> }).putSetting(key, value),
  after: (ms: number, fn: () => void) => (fake.after as (ms: number, fn: () => void) => () => void)(ms, fn), navigate: () => undefined,
} }));
vi.mock('../t', () => ({ t: (id: string) => id }));

afterEach(() => { reminderHost.stop(); vi.unstubAllGlobals(); });

function browser() {
  const env = new EventTarget(); Object.assign(env, { focus: () => undefined });
  vi.stubGlobal('window', env); vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));
  let requested = 0; let resolve!: (permission: NotificationPermission) => void;
  class NotificationApi {
    static permission: NotificationPermission = 'default';
    static requestPermission(): Promise<NotificationPermission> { requested++; return new Promise((answer) => { resolve = (value) => { NotificationApi.permission = value; answer(value); }; }); }
    onclick: ((event: Event) => unknown) | null = null; close(): void { /* no notification is due in consent tests */ }
  }
  vi.stubGlobal('Notification', NotificationApi);
  return { requested: () => requested, answer: (value: NotificationPermission) => resolve(value), granted: () => { NotificationApi.permission = 'granted'; } };
}
async function opened() {
  const w = familyWorld(); const g = await w.setUpGuardian(); const session = await w.open(w.main.runtime, g);
  fake.snap = { screen: 'open', session, profile: g }; fake.db = w.db; fake.after = w.clock.schedule.bind(w.clock);
  return { w, g, session };
}

describe('explicit current-profile reminder consent', () => {
  it('does not prompt on mount, writes opt-in only after a direct permission action, and keeps it profile-local', async () => {
    const b = browser(); const { w, g, session } = await opened();
    reminderHost.start(session); await until(() => reminderHost.ready);
    expect(b.requested()).toBe(0); expect(reminderHost.preferences.enabled).toBe(false);
    const enabling = reminderHost.enable(); expect(b.requested()).toBe(1);
    expect(await w.db.setting(notificationPreferencesKey(g.id))).toBeNull();
    b.answer('granted'); await enabling;
    expect((await readReminderPreferences(w.db, g.id)).enabled).toBe(true);
    expect((await readReminderPreferences(w.db, 'another-profile')).enabled).toBe(false);
    await reminderHost.defaultLead(15); expect((await readReminderPreferences(w.db, g.id)).defaultLeadMinutes).toBe(15);
    expect(b.requested()).toBe(1);
    await reminderHost.disable(); expect((await readReminderPreferences(w.db, g.id)).enabled).toBe(false);
    reminderHost.stop(); await session.close();
  });

  it('cannot enable another profile when a permission prompt finishes after a switch or lock', async () => {
    const b = browser(); const { w, g, session } = await opened();
    reminderHost.start(session); await until(() => reminderHost.ready);
    const enabling = reminderHost.enable(); expect(b.requested()).toBe(1);
    fake.snap = { screen: 'lock', session, profile: g };
    b.answer('granted'); await enabling;
    expect((await readReminderPreferences(w.db, g.id)).enabled).toBe(false);
    reminderHost.stop(); await session.close();
  });

  it('does not treat origin-wide browser permission as profile consent, and refuses consent changes from a read-only session', async () => {
    const b = browser(); b.granted(); const { w, g, session: writer } = await opened();
    const tab = w.tab(); const reader = await w.open(tab.runtime, g); fake.snap = { screen: 'open', session: reader, profile: g };
    reminderHost.start(reader); await until(() => reminderHost.ready);
    expect(reminderHost.permission).toBe('granted'); expect(reminderHost.preferences.enabled).toBe(false);
    await reminderHost.enable(); expect(b.requested()).toBe(0);
    expect(await w.db.setting(notificationPreferencesKey(g.id))).toBeNull();
    reminderHost.stop(); await reader.close(); await writer.close();
  });

  it('pauses while hidden and refuses a permission result that arrives after the tab hides', async () => {
    const b = browser(); const { w, g, session } = await opened();
    reminderHost.start(session); await until(() => reminderHost.ready);
    const enabling = reminderHost.enable(); expect(b.requested()).toBe(1);
    Object.assign(document, { visibilityState: 'hidden' }); document.dispatchEvent(new Event('visibilitychange'));
    b.answer('granted'); await enabling;
    expect((await readReminderPreferences(w.db, g.id)).enabled).toBe(false);
    expect(reminderHost.issueCount).toBe(0);
    reminderHost.stop(); await session.close();
  });

  it('discards a permission action if the tab hides and becomes visible again before permission resolves', async () => {
    const b = browser(); const { w, g, session } = await opened();
    reminderHost.start(session); await until(() => reminderHost.ready);
    const enabling = reminderHost.enable(); expect(b.requested()).toBe(1);
    Object.assign(document, { visibilityState: 'hidden' }); document.dispatchEvent(new Event('visibilitychange'));
    Object.assign(document, { visibilityState: 'visible' }); document.dispatchEvent(new Event('visibilitychange'));
    b.answer('granted'); await enabling;
    expect(await w.db.setting(notificationPreferencesKey(g.id))).toBeNull();
    expect(reminderHost.preferences.enabled).toBe(false);
    // A new visible, explicit action may grant consent after the discarded one.
    const retried = reminderHost.enable(); expect(b.requested()).toBe(2);
    b.answer('granted'); await retried;
    expect((await readReminderPreferences(w.db, g.id)).enabled).toBe(true);
    reminderHost.stop(); await session.close();
  });

  it('does not save opt-in after permission was denied or dismissed', async () => {
    const b = browser(); const { w, g, session } = await opened();
    reminderHost.start(session); await until(() => reminderHost.ready);
    const enabling = reminderHost.enable(); b.answer('denied'); await enabling;
    expect((await readReminderPreferences(w.db, g.id)).enabled).toBe(false);
    expect(reminderHost.problem).toBe('reminders.permissionHelp');
    reminderHost.stop(); await session.close();
  });
});
