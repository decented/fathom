import type { Notifications, ReminderNotification, ReminderPermission } from '../../app/reminders-scheduler';

/** The browser surface is injected; creating this adapter never requests permission or displays anything. */
export interface BrowserNotificationHandle { close(): void; onclick: ((event: Event) => unknown) | null }
export interface BrowserNotificationApi {
  new(title: string, options?: NotificationOptions): BrowserNotificationHandle;
  readonly permission: NotificationPermission;
  requestPermission(): Promise<NotificationPermission>;
}
export function browserNotifications(env: { notification?: BrowserNotificationApi; focus(): void }): Notifications {
  const permission = (): ReminderPermission => env.notification?.permission ?? 'unsupported';
  return {
    permission,
    async requestPermission() { return env.notification ? env.notification.requestPermission() : 'unsupported'; },
    show(value: ReminderNotification) {
      if (!env.notification || permission() !== 'granted') return () => undefined;
      const notification = new env.notification(value.title, { body: value.body, tag: `fathom-reminder-${value.id}`, silent: false });
      notification.onclick = () => { env.focus(); value.onclick(); notification.close(); };
      return () => { notification.onclick = null; notification.close(); };
    },
  };
}
