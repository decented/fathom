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

  it('keeps a failed read separate from a missing choice and retries without asking for permission', async () => {
    const b = browser(); b.granted(); const { w, g, session } = await opened();
    const key = notificationPreferencesKey(g.id);
    const original = JSON.stringify({ v: 1, enabled: true, defaultLeadMinutes: 15 });
    await w.db.putSetting(key, original);
    fake.db = { setting: async (k: string) => {
      if (k === key) throw new Error('transient read failure');
      return w.db.setting(k);
    }, putSetting: w.db.putSetting.bind(w.db) };
    reminderHost.start(session); await until(() => reminderHost.ready);
    expect(reminderHost.preferenceIssue).toBe('read');
    expect(reminderHost.preferences.enabled).toBe(false);
    await reminderHost.defaultLead(5); await reminderHost.disable();
    expect(await w.db.setting(key)).toBe(original);
    await reminderHost.retryRead();
    expect(reminderHost.preferenceIssue).toBe('read');
    fake.db = w.db;
    await reminderHost.retryRead();
    expect(reminderHost.preferenceIssue).toBeNull();
    expect(reminderHost.preferences).toEqual({ v: 1, enabled: true, defaultLeadMinutes: 15 });
    expect(b.requested()).toBe(0);
    reminderHost.stop(); await session.close();
  });

  it('never applies a late reminder settings retry to the next profile', async () => {
    browser().granted(); const { w, g, session } = await opened();
    const key = notificationPreferencesKey(g.id);
    let finish!: (text: string) => void;
    const slow = new Promise<string>((resolve) => { finish = resolve; });
    let retrying = false;
    fake.db = { setting: async (k: string) => {
      if (k !== key) return w.db.setting(k);
      if (retrying) return slow;
      throw new Error('not ready');
    } };
    reminderHost.start(session); await until(() => reminderHost.ready);
    expect(reminderHost.preferenceIssue).toBe('read');
    retrying = true;
    const old = reminderHost.retryRead();
    reminderHost.stop(); await session.close();
    const next = await opened();
    reminderHost.start(next.session); await until(() => reminderHost.ready);
    finish(JSON.stringify({ v: 1, enabled: true, defaultLeadMinutes: 5 })); await old;
    expect(reminderHost.preferences).toEqual({ v: 1, enabled: false, defaultLeadMinutes: 60 });
    expect(reminderHost.preferenceIssue).toBeNull();
    expect(reminderHost.busy).toBe(false);
    reminderHost.stop(); await next.session.close();
  });

  it('warns on damaged preferences without granting consent or replacing the value on read', async () => {
    const b = browser(); b.granted(); const { w, g, session } = await opened();
    const key = notificationPreferencesKey(g.id);
    await w.db.putSetting(key, '{bad');
    reminderHost.start(session); await until(() => reminderHost.ready);
    expect(reminderHost.preferenceIssue).toBe('invalid');
    expect(reminderHost.preferences.enabled).toBe(false);
    expect(await w.db.setting(key)).toBe('{bad');
    await reminderHost.defaultLead(15);
    expect(reminderHost.preferenceIssue).toBeNull();
    expect(await readReminderPreferences(w.db, g.id)).toEqual({ v: 1, enabled: false, defaultLeadMinutes: 15 });
    expect(b.requested()).toBe(0);
    reminderHost.stop(); await session.close();
  });

  it('can ask for browser permission again only for a visible opted-in profile', async () => {
    const b = browser(); const { w, g, session } = await opened();
    reminderHost.start(session); await until(() => reminderHost.ready);
    await reminderHost.askAgain();
    expect(b.requested()).toBe(0);
    reminderHost.stop();
    const key = notificationPreferencesKey(g.id);
    const original = JSON.stringify({ v: 1, enabled: true, defaultLeadMinutes: 15 });
    await w.db.putSetting(key, original);
    reminderHost.start(session); await until(() => reminderHost.ready);
    expect(reminderHost.permission).toBe('default');
    const result = reminderHost.askAgain();
    expect(b.requested()).toBe(1);
    b.answer('granted'); await result;
    expect(reminderHost.permission).toBe('granted');
    expect(await w.db.setting(key)).toBe(original);
    await reminderHost.askAgain();
    expect(b.requested()).toBe(1);
    reminderHost.stop(); await session.close();
  });

  it.each(['consent', 'time'])('keeps the saved %s when the tab hides during the write, after any prompt', async (choice) => {
    const b = browser(); const { w, g, session } = await opened();
    reminderHost.start(session); await until(() => reminderHost.ready);
    const key = notificationPreferencesKey(g.id);
    let writing = false; let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    fake.db = {
      setting: w.db.setting.bind(w.db),
      putSetting: async (k: string, value: string | null) => {
        if (k === key) { writing = true; await gate; }
        await w.db.putSetting(k, value);
      },
    };
    const pending = choice === 'consent' ? reminderHost.enable() : reminderHost.defaultLead(15);
    if (choice === 'consent') b.answer('granted');
    await until(() => writing);
    Object.assign(document, { visibilityState: 'hidden' }); document.dispatchEvent(new Event('visibilitychange'));
    finish(); await pending;
    Object.assign(document, { visibilityState: 'visible' }); document.dispatchEvent(new Event('visibilitychange'));
    const saved = await readReminderPreferences(w.db, g.id);
    expect(saved).toEqual({ v: 1, enabled: choice === 'consent', defaultLeadMinutes: choice === 'time' ? 15 : 60 });
    expect(reminderHost.preferences).toEqual(saved);
    reminderHost.stop(); await session.close();
  });
});
