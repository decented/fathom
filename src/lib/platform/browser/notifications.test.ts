import { describe, expect, it } from 'vitest';
import { browserNotifications } from './notifications';

describe('browser notification adapter', () => {
  it('does nothing without explicit permission and reports unsupported environments', async () => {
    const missing = browserNotifications({ focus: () => undefined });
    expect(missing.permission()).toBe('unsupported'); expect(await missing.requestPermission()).toBe('unsupported');
    expect(() => missing.show({ id: 'id', title: 'Title', body: 'Body', onclick: () => undefined })()).not.toThrow();
  });

  it('requests permission only through the explicit method, uses a stable tag and clears click payload on cancel', async () => {
    let requests = 0; let focused = 0; let clicked = 0; const handles: FakeNotification[] = [];
    class FakeNotification {
      static permission: NotificationPermission = 'default';
      static async requestPermission(): Promise<NotificationPermission> { requests++; return FakeNotification.permission = 'granted'; }
      onclick: ((event: Event) => unknown) | null = null; closed = 0;
      constructor(readonly title: string, readonly options?: NotificationOptions) { handles.push(this); }
      close(): void { this.closed++; }
    }
    const adapter = browserNotifications({ notification: FakeNotification, focus: () => { focused++; } });
    adapter.show({ id: 'id', title: 'Title', body: 'Body', onclick: () => { clicked++; } });
    expect(requests).toBe(0); expect(handles).toEqual([]);
    await adapter.requestPermission(); expect(requests).toBe(1);
    const cancel = adapter.show({ id: 'id', title: 'Title', body: 'Body', onclick: () => { clicked++; } });
    expect(handles[0]!.options).toMatchObject({ body: 'Body', tag: 'fathom-reminder-id' });
    handles[0]!.onclick!(new Event('click')); expect(clicked).toBe(1); expect(focused).toBe(1);
    cancel(); expect(handles[0]!.onclick).toBeNull(); expect(handles[0]!.closed).toBe(2);
  });
});
