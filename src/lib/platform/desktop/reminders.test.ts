import { describe, expect, it } from 'vitest';
import type { DeviceDb } from '../../app/device-db';
import { serialNativeReminderWork } from '../../app/native-reminder-queue';
import type { ReminderItem } from '../../app/reminders';
import { toScheduledItem, type ScheduledReminderItem } from '../../app/scheduled-reminders';
import { clearRemindersOnRemoval, desktopNotifications, desktopRemindersOver, desktopScheduledReminders, dropReminderLeftovers } from './reminders';

const GENERIC = { title: 'Fathom: you have a reminder', body: 'Open Fathom to see what it is.' };
const planted: ReminderItem = { id: 'cd'.repeat(32), at: 1_800_000_000, kind: 'deadline', summary: 'Sam’s dentist, Dr Quillfeather', owner: 'owner-pubkey-77', itemId: 'entry-0042', href: '/calendar?view=day&date=2026-11-20' };

function shell(answers: Record<string, unknown> = {}) {
  const calls: { command: string; args?: Record<string, unknown> }[] = [];
  const invoke = async (command: string, args?: Record<string, unknown>): Promise<unknown> => {
    calls.push({ command, args });
    const answer = answers[command];
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { calls, invoke };
}

describe('the desktop reminders over the shell’s commands', () => {
  it('lets nothing but the id, time, channel, generic words and a fixed path reach the shell, even from a careless caller', async () => {
    const s = shell();
    const scheduled = desktopScheduledReminders(desktopRemindersOver(s.invoke), () => GENERIC);
    const honest = toScheduledItem(planted, GENERIC);
    const careless = { ...honest, title: planted.summary, body: 'with Zephyrine at entry-0042', openPath: planted.href, extra: planted.owner } as ScheduledReminderItem;
    await scheduled.replaceAll('profile-a', [honest, careless]);
    const wire = JSON.stringify(s.calls);
    for (const secret of ['Quillfeather', 'Sam', 'Zephyrine', 'entry-0042', 'owner-pubkey-77', '2026-11-20', 'dentist', 'extra']) expect(wire).not.toContain(secret);
    expect(s.calls.map((c) => c.command)).toEqual(['reminders_replace_all']);
    const args = s.calls[0]!.args as { profile: string; items: Record<string, unknown>[] };
    expect(args.profile).toBe('profile-a');
    expect(Object.keys(args).sort()).toEqual(['items', 'profile']);
    for (const entry of args.items) {
      expect(entry).toEqual({ id: planted.id, at: 1_800_000_000_000, channel: 'deadlines', title: GENERIC.title, body: GENERIC.body, path: '/calendar' });
      expect(Object.keys(entry).sort()).toEqual(['at', 'body', 'channel', 'id', 'path', 'title']);
    }
  });

  it('refuses an id that is not the planner’s opaque hash before anything is sent', async () => {
    const s = shell();
    const scheduled = desktopScheduledReminders(desktopRemindersOver(s.invoke), () => GENERIC);
    await expect(scheduled.replaceAll('p', [{ ...toScheduledItem(planted, GENERIC), id: 'entry-0042' }])).rejects.toThrow(RangeError);
    expect(s.calls).toEqual([]);
  });

  it('clears and sweeps by profile with the shell’s own command names, and no command takes a path', async () => {
    const s = shell();
    const scheduled = desktopScheduledReminders(desktopRemindersOver(s.invoke), () => GENERIC);
    await scheduled.clear('profile-a');
    await scheduled.keepOnly(['profile-a', 'profile-b']);
    expect(s.calls).toEqual([{ command: 'reminders_clear', args: { profile: 'profile-a' } }, { command: 'reminders_keep_only', args: { profiles: ['profile-a', 'profile-b'] } }]);
  });

  it('reads the status and a clicked screen, and treats anything else the shell says as no answer', async () => {
    const good = desktopRemindersOver(shell({ reminders_status: { available: true }, reminders_take_open_path: { path: '/log' } }).invoke);
    expect(await good.status()).toEqual({ available: true });
    expect(await good.takeOpenPath()).toEqual({ path: '/log' });
    const odd = desktopRemindersOver(shell({ reminders_status: { available: 'yes' }, reminders_take_open_path: { path: 7 } }).invoke);
    await expect(odd.status()).rejects.toThrow(TypeError);
    expect(await odd.takeOpenPath()).toEqual({ path: null });
    expect(await desktopRemindersOver(shell({ reminders_take_open_path: null }).invoke).takeOpenPath()).toEqual({ path: null });
  });
});

describe('permission through the shell', () => {
  it('is unsupported until the shell answers, granted while it can show a notification, and asks nobody', async () => {
    let available = false; let asked = 0;
    const n = desktopNotifications({ status: async () => { asked++; return { available }; } });
    expect(n.permission()).toBe('unsupported'); expect(n.exactAlarms()).toBeNull();
    await n.refresh(); expect(n.permission()).toBe('unsupported');
    available = true;
    expect(await n.requestPermission()).toBe('granted'); expect(n.permission()).toBe('granted'); expect(asked).toBe(2);
    available = false; await n.refresh(); expect(n.permission()).toBe('unsupported');
    expect(n.show({ id: 'a', title: 't', body: 'b', onclick: () => undefined })).toBeTypeOf('function');
  });
});

describe('forgetting a profile', () => {
  const fakeDb = (events: string[]): DeviceDb => ({ removeProfile: async (id: string) => { events.push(`remove ${id}`); }, profiles: async () => [] } as unknown as DeviceDb);
  it('cancels through the page’s queue first, and a failed cancel does not stop the removal', async () => {
    const events: string[] = [];
    await clearRemindersOnRemoval(fakeDb(events), () => ({ clear: async (id) => { events.push(`clear ${id}`); } })).removeProfile('a');
    await clearRemindersOnRemoval(fakeDb(events), () => ({ clear: async () => { throw new Error('shell down'); } })).removeProfile('b');
    expect(events).toEqual(['clear a', 'remove a', 'remove b']);
  });
  it('sweeps only after the registry was read, and sends nothing for a read that went wrong', async () => {
    const sent: string[][] = [];
    const port = () => ({ keepOnly: async (p: readonly string[]) => { sent.push([...p]); } });
    await dropReminderLeftovers({ profiles: async () => [{ id: 'a' }, { id: 'b' }] as never }, port);
    await dropReminderLeftovers({ profiles: async () => { throw new Error('idb closed'); } }, port);
    await dropReminderLeftovers({ profiles: async () => null as never }, port);
    await dropReminderLeftovers({ profiles: async () => [{ id: 'a' }, {}] as never }, port);
    expect(sent).toEqual([['a', 'b']]);
  });
  it('runs on the page’s one native queue, in order', async () => {
    const order: string[] = [];
    const first = serialNativeReminderWork(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); order.push('hand-over'); });
    await clearRemindersOnRemoval(fakeDb(order), () => ({ clear: async () => { order.push('clear'); } })).removeProfile('c');
    await first;
    expect(order).toEqual(['hand-over', 'clear', 'remove c']);
  });
});
