import { calendarAccess } from '../../app/audience-access';
import { DEFAULT_REMINDER_PREFERENCES, loadReminderPreferences, saveReminderPreferences, type ReminderPreferences } from '../../app/reminders';
import { createNativeReminderSync, type NativeReminderContext, type NativeReminderSync } from '../../app/native-reminder-sync';
import { isScheduledOpenPath, type GenericReminderText, type ScheduledReminders } from '../../app/scheduled-reminders';
import { createReminderScheduler, type Notifications, type ReminderContext, type ReminderPermission, type ReminderScheduler } from '../../app/reminders-scheduler';
import type { ProfileSession } from '../../app/runtime';
import { browserNotifications } from '../../platform/browser/notifications';
import { deviceClock } from '../plan/browser';
import { subscribeCopyFollows } from '../../app/walk-allowances';
import { shell } from '../shell/shell.svelte';
import { t, type MessageId } from '../t';

/** What the native side of this target gives the page (the Android plugin, or the desktop shell): the port, the generic words, the notification state and a tapped screen. */
interface NativeSide {
  scheduled: ScheduledReminders;
  text: () => GenericReminderText;
  notifications: Notifications & { refresh(): Promise<unknown>; exactAlarms(): boolean | null; exactAlarmsSettable(): boolean | null };
  takeOpenPath(): Promise<{ path: string | null }>;
  /** Android only. */
  openSettings?(page: 'notifications' | 'alarms'): Promise<void>;
}

class ReminderHost {
  preferences = $state<ReminderPreferences>({ ...DEFAULT_REMINDER_PREFERENCES });
  permission = $state<ReminderPermission>('unsupported');
  ready = $state(false);
  busy = $state(false);
  issueCount = $state(0);
  /** Android only: false when the system refuses exact alarms, so reminders may be up to about an hour late. Null where it does not apply. */
  exactAlarms = $state<boolean | null>(null);
  /** Android only: whether the system has an "Alarms & reminders" page for the app (API 31 and 32 only). Null where it does not apply. */
  exactAlarmsSettable = $state<boolean | null>(null);
  problem = $state<MessageId | null>(null);
  preferenceIssue = $state<'read' | 'invalid' | 'turn-off' | null>(null);
  private consentGeneration = 0;
  private session: ProfileSession | null = null;
  private notifications: Notifications | null = null;
  private scheduler: ReminderScheduler | null = null;
  private native: { sync: NativeReminderSync; context: NativeReminderContext; side: NativeSide } | null = null;
  private context: ReminderContext | null = null;
  private stops: (() => void)[] = [];
  private cancelTick: (() => void) | null = null;

  private active(session: ProfileSession): boolean {
    if (document.visibilityState !== 'visible' || shell.snap.screen !== 'open' || session.closed || shell.snap.session !== session || shell.snap.profile?.id !== session.profile.id || shell.finishingRestore) return false;
    try { const f = session.fathom(); return f.writable && f.person === session.profile.person; } catch { return false; }
  }
  start(session: ProfileSession): void {
    this.stop(); this.session = session; this.problem = null; this.busy = false;
    // Android and the desktop shell deliver every reminder themselves (native alarms; the shell's poll), so the page's own timers and the browser's Notification are not used there (spec 14 §4). The target is compared inline so other builds fold the branches away.
    const native = import.meta.env.VITE_FATHOM_TARGET === 'android' || import.meta.env.VITE_FATHOM_TARGET === 'desktop';
    this.notifications = native ? null : browserNotifications({ notification: typeof Notification === 'undefined' ? undefined : Notification, focus: () => window.focus() });
    const browser = this.notifications;
    this.permission = this.notifications?.permission() ?? 'unsupported';
    this.context = {
      profileId: session.profile.id, person: session.profile.person, active: () => this.active(session), snapshot: () => session.closed ? null : session.snapshot(),
      clock: () => ({ ...deviceClock(), nowSec: Math.floor(Date.now() / 1000) }),
      access: (snapshot) => calendarAccess(snapshot, session.fathom(), session.profile.id),
      idKey: () => session.fathom().reminderIdKey(),
    };
    if (browser) this.scheduler = createReminderScheduler({
      settings: shell, timers: { schedule: (ms, fn) => shell.after(ms, fn) }, notifications: browser,
      text: (item) => ({ title: t(item.kind === 'event' ? 'reminders.notification.event' : 'reminders.notification.deadline'), body: item.summary }),
      navigate: (href) => { if (this.active(session)) shell.navigate(href); },
      onError: () => { if (this.session === session && !session.closed) this.problem = 'reminders.problem'; },
    });
    let readOnly = session.state().readOnly;
    this.stops.push(session.subscribeSnapshot(() => this.refresh()));
    this.stops.push(session.subscribe((state) => { if (state.readOnly !== readOnly) { readOnly = state.readOnly; this.refresh(); } }));
    // Android: the system settings may have changed while the app was away, and a tapped notification is waiting; ask again whenever the app comes back.
    // Desktop: the same, for the shell's notification service and for a click on a notification, which brings the window forward.
    const returned = (): void => { const current = this.native; if (!current || document.visibilityState !== 'visible') return; void current.side.notifications.refresh().then(() => { if (this.native === current) { this.exactAlarms = current.side.notifications.exactAlarms(); this.exactAlarmsSettable = current.side.notifications.exactAlarmsSettable(); this.refresh(); void this.openTapped(session); } }, () => undefined); };
    const focus = (): void => { this.refresh(); returned(); };
    // On Android the system permission dialog is the person's own action and may pause the page; leaving or locking still ends it (stop).
    const visibility = (): void => { if (document.visibilityState !== 'visible' && !this.native) this.consentGeneration++; this.refresh(); returned(); };
    window.addEventListener('focus', focus); document.addEventListener('visibilitychange', visibility);
    // A page that is going away hands the native alarms its latest list while the session is still open (Android).
    const pagehide = (): void => this.refresh();
    window.addEventListener('pagehide', pagehide);
    this.stops.push(() => { window.removeEventListener('focus', focus); document.removeEventListener('visibilitychange', visibility); window.removeEventListener('pagehide', pagehide); });
    // Which followed calendar each copy came from (device-local copy links), so the copies in the plan spend their follow's walk allowance and not their bucket's; the plan is drawn again when they arrive.
    this.stops.push(subscribeCopyFollows(() => this.refresh()));
    void import('../../app/communities').then(({ readCommunities }) => readCommunities(shell, session.profile.id)).catch(() => undefined);
    const context = this.context;
    void Promise.all([loadReminderPreferences(shell, session.profile.id), native ? this.startNative(session) : Promise.resolve()]).then(([settings]) => {
      if (this.context !== context || session.closed) return;
      this.preferences = settings.preferences; this.preferenceIssue = settings.issue;
      this.ready = true; this.refresh(); void this.openTapped(session);
    }, () => { if (this.session === session && !session.closed) this.problem = 'reminders.problem'; });
    const tick = (): void => { if (this.session !== session || session.closed) return; this.refresh(); this.cancelTick = shell.after(60_000, tick); };
    this.cancelTick = shell.after(60_000, tick);
  }
  /** The native side of this target. Loaded only in the build of that target; null where it is not there (a plain browser opening the Android build) or the target has none. */
  private async nativeSide(session: ProfileSession): Promise<NativeSide | null> {
    if (import.meta.env.VITE_FATHOM_TARGET === 'android') {
      const { androidNotifications, androidReminders, androidScheduledReminders, genericReminderText } = await import('../../platform/android/reminders');
      if (this.session !== session) return null;
      // Without the native plugin (a plain browser opening this build) the page reports reminders as unsupported instead of waiting for it.
      try {
        const reminders = androidReminders(); const notifications = androidNotifications(reminders); await notifications.refresh();
        return { scheduled: androidScheduledReminders(reminders), text: genericReminderText, notifications, takeOpenPath: () => reminders.takeOpenPath(), openSettings: (page) => reminders.openSettings({ page }) };
      } catch { return null; }
    }
    if (import.meta.env.VITE_FATHOM_TARGET === 'desktop') {
      const { desktopNotifications, desktopReminders, desktopScheduledReminders, genericReminderText } = await import('../../platform/desktop/reminders');
      if (this.session !== session) return null;
      // Without the shell (the desktop build opened in a plain browser) the page reports reminders as unsupported.
      try {
        const reminders = desktopReminders(); const notifications = desktopNotifications(reminders); await notifications.refresh();
        return { scheduled: desktopScheduledReminders(reminders), text: genericReminderText, notifications, takeOpenPath: () => reminders.takeOpenPath() };
      } catch { return null; }
    }
    return null;
  }
  /** Android and desktop: the native side replaces the page's own timers, so one reminder never shows twice (spec 14 §4). */
  private async startNative(session: ProfileSession): Promise<void> {
    const side = await this.nativeSide(session);
    if (!side || this.session !== session) return;
    const sync = createNativeReminderSync({ scheduled: side.scheduled, text: side.text, keepWhileServiceMissing: import.meta.env.VITE_FATHOM_TARGET === 'desktop', onError: () => { if (this.session === session && !session.closed) this.problem = 'reminders.problem'; } });
    this.notifications = side.notifications;
    this.native = { sync, side, context: {
      profileId: session.profile.id, person: session.profile.person, snapshot: () => session.closed ? null : session.snapshot(), clock: this.context!.clock, access: this.context!.access, idKey: this.context!.idKey,
      // Not tied to what is on screen or visible: lock and background are exactly when the list is handed over.
      active: () => { if (session.closed || shell.finishingRestore) return false; try { const f = session.fathom(); return f.writable && f.person === session.profile.person; } catch { return false; } },
    } };
    this.permission = side.notifications.permission(); this.exactAlarms = side.notifications.exactAlarms(); this.exactAlarmsSettable = side.notifications.exactAlarmsSettable();
  }
  /** A tapped notification opens a fixed screen, and only after unlock: the host starts only for an open session. */
  private async openTapped(session: ProfileSession): Promise<void> {
    if (!this.native) return;
    try {
      const { path } = await this.native.side.takeOpenPath();
      if (isScheduledOpenPath(path) && this.session === session && !session.closed) shell.navigate(path);
    } catch { /* A path that cannot be read is dropped. */ }
  }
  refresh(): void {
    if (!this.ready || !this.context) return;
    if (this.native) {
      this.permission = this.native.side.notifications.permission();
      try { this.issueCount = this.native.sync.update(this.native.context, this.preferences, this.permission).issues.length; }
      catch { this.problem = 'reminders.problem'; }
      return;
    }
    if (!this.scheduler) return;
    this.permission = this.notifications?.permission() ?? 'unsupported';
    try { this.issueCount = this.scheduler.update(this.context, this.preferences).issues.length; }
    catch { this.scheduler.stop(); this.problem = 'reminders.problem'; }
  }
  stop(): void {
    this.consentGeneration++;
    for (const stop of this.stops.splice(0)) stop();
    this.cancelTick?.(); this.cancelTick = null;
    // The last hand-over of this session: at a lock the screen has changed but the session is still open here, and a closed one hands over nothing (the previous list stands).
    if (this.native) { try { this.native.sync.handOver(this.permission); } catch { /* the previous list stands */ } this.native.sync.forget(); }
    this.native = null;
    this.scheduler?.stop(); this.scheduler = null; this.context = null; this.notifications = null; this.session = null;
    this.ready = false; this.preferenceIssue = null; this.issueCount = 0; this.exactAlarms = null; this.exactAlarmsSettable = null; this.preferences = { ...DEFAULT_REMINDER_PREFERENCES };
  }

  /** Recover the original settings without prompting, saving defaults or reinitialising the native bridge. */
  async retryRead(): Promise<void> {
    const session = this.session; const context = this.context;
    if (!session || session.closed || !context || this.preferenceIssue !== 'read' || this.busy) return;
    this.busy = true; this.problem = null;
    try {
      const settings = await loadReminderPreferences(shell, session.profile.id);
      if (this.context !== context || session.closed) return;
      this.preferences = settings.preferences; this.preferenceIssue = settings.issue; this.refresh();
    } finally { if (this.context === context) this.busy = false; }
  }

  /** Android: the system's own page for notifications or for alarms and reminders. */
  async openSystemSettings(page: 'notifications' | 'alarms'): Promise<void> {
    // The alarms page is offered only where the system has one for the app (API 31 and 32): on 13 and later there is nothing for the person to allow.
    if (page === 'alarms' && this.exactAlarmsSettable !== true) return;
    try { await this.native?.side.openSettings?.(page); } catch { this.problem = 'reminders.problem'; }
  }

  /** The permission call happens directly inside the click, before any await, preserving the browser's explicit user gesture. */
  async enable(): Promise<void> {
    const session = this.session; const notifications = this.notifications;
    if (!session || !notifications || !this.ready || this.busy || !this.active(session)) return;
    if (this.preferenceIssue === 'read' || this.preferenceIssue === 'turn-off') return;
    const context = this.context; const consentGeneration = this.consentGeneration;
    this.busy = true; this.problem = null;
    try {
      const permission = await notifications.requestPermission();
      if (consentGeneration !== this.consentGeneration || this.session !== session || !this.active(session)) return;
      this.permission = permission;
      if (permission !== 'granted') { if (!this.native) this.problem = permission === 'unsupported' ? 'reminders.unsupported' : 'reminders.permissionHelp'; return; } // on Android the notes under the title explain how to allow them
      const preferences = { ...this.preferences, enabled: true };
      await saveReminderPreferences(shell, session.profile.id, preferences);
      // Hiding before permission resolves still cancels consent. Once the authorised write commits,
      // keep the same session in sync with storage. The scheduler checks visibility independently.
      if (this.context === context && !session.closed) {
        this.preferences = preferences; this.preferenceIssue = null; this.refresh();
      }
    } catch { if (this.context === context) this.problem = 'reminders.problem'; }
    finally { if (this.context === context) this.busy = false; }
  }
  /** Ask only from an explicit action when the profile is opted in but permission has been reset. */
  async askAgain(): Promise<void> {
    const session = this.session; const notifications = this.notifications;
    if (!session || !notifications || !this.ready || this.busy || !this.active(session)) return;
    if (!this.preferences.enabled || this.permission !== 'default') return;
    this.busy = true; this.problem = null;
    try { await notifications.requestPermission(); if (this.session === session && this.active(session)) this.refresh(); }
    catch { if (this.session === session) this.problem = 'reminders.problem'; }
    finally { if (this.session === session) this.busy = false; }
  }
  async disable(): Promise<void> {
    const session = this.session;
    if (!session || !this.ready || this.busy || !this.active(session)) return;
    if (this.preferenceIssue === 'read') return;
    this.problem = null; this.busy = true;
    this.preferences = { ...this.preferences, enabled: false }; this.scheduler?.stop();
    // Android: the native alarms are cancelled before the save is awaited, so a session that goes during the save, or a process that dies, cannot leave consent off on disk with alarms still set.
    this.native?.sync.clear(session.profile.id);
    const context = this.context;
    try {
      await saveReminderPreferences(shell, session.profile.id, this.preferences);
      if (this.context === context) this.preferenceIssue = null;
    } catch {
      // Keep delivery paused here. The saved choice may still be on when this profile is opened again.
      if (this.context === context) this.preferenceIssue = 'turn-off';
    } finally { if (this.context === context) { this.busy = false; this.refresh(); } }
  }
  async defaultLead(minutes: number): Promise<void> {
    const session = this.session;
    if (!session || !this.ready || this.busy || !this.active(session)) return;
    if (this.preferenceIssue === 'read' || this.preferenceIssue === 'turn-off') return;
    const context = this.context;
    this.busy = true; this.problem = null;
    try {
      const preferences = { ...this.preferences, defaultLeadMinutes: minutes };
      await saveReminderPreferences(shell, session.profile.id, preferences);
      if (this.context === context && !session.closed) { this.preferences = preferences; this.preferenceIssue = null; this.refresh(); }
    } catch { if (this.context === context) this.problem = 'reminders.problem'; }
    finally { if (this.context === context) this.busy = false; }
  }
}
export const reminderHost = new ReminderHost();
