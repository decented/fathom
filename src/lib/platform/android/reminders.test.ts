import { readFileSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceDb } from '../../app/device-db';
import { NATIVE_CALL_TIMEOUT_MS, NATIVE_START_WAIT_MS, NativeReminderTimeout, serialNativeReminderWork, settledNativeReminderWork, useNativeReminderStart } from '../../app/native-reminder-queue';
import { toScheduledItem, type ScheduledReminderItem } from '../../app/scheduled-reminders';
import type { ReminderItem } from '../../app/reminders';
import { androidNotifications, androidScheduledReminders, clearRemindersOnRemoval, dropReminderLeftovers, openedPath, toNativeItem, type NativeReminderItem } from './reminders';

const GENERIC = { title: 'Fathom: you have a reminder', body: 'Open Fathom to see what it is.' };
const LABELS = { calendar: 'Calendar reminders', deadlines: 'Deadline reminders', log: 'Log nudges' };
const planted: ReminderItem = { id: 'cd'.repeat(32), at: 1_800_000_000, kind: 'deadline', summary: 'Sam’s dentist, Dr Quillfeather', owner: 'owner-pubkey-77', itemId: 'entry-0042', href: '/calendar?view=day&date=2026-11-20' };

describe('the native boundary (the default under M5 question 3)', () => {
  it('lets nothing but the id, time, channel, generic words and a fixed path reach the bridge, even from a careless caller', async () => {
    const calls: unknown[] = [];
    const scheduled = androidScheduledReminders({ replaceAll: async (a) => { calls.push(a); return { scheduled: 1, waiting: 0, exactAlarms: true }; }, clear: async (a) => { calls.push(a); }, keepProfiles: async () => undefined }, () => GENERIC, () => LABELS);
    const honest = toScheduledItem(planted, GENERIC);
    // A caller that puts the real title, a name and an entry id into the port's item and its path.
    const careless = { ...honest, title: planted.summary, body: 'with Zephyrine at entry-0042', openPath: planted.href, extra: planted.owner } as ScheduledReminderItem;
    await scheduled.replaceAll('profile-a', [honest, careless]);
    const wire = JSON.stringify(calls);
    for (const secret of ['Quillfeather', 'Sam', 'Zephyrine', 'entry-0042', 'owner-pubkey-77', '2026-11-20', 'dentist', 'extra']) expect(wire).not.toContain(secret);
    const sent = (calls[0] as { items: NativeReminderItem[] }).items;
    expect(sent).toHaveLength(2);
    for (const entry of sent) expect(entry).toEqual({ id: planted.id, at: 1_800_000_000_000, channel: 'deadlines', title: GENERIC.title, body: GENERIC.body, path: '/calendar' });
    expect(Object.keys(sent[0]!).sort()).toEqual(['at', 'body', 'channel', 'id', 'path', 'title']);
  });
  it('refuses an id that is not the planner’s opaque hash, and a channel it does not know becomes calendar', () => {
    expect(() => toNativeItem({ ...toScheduledItem(planted, GENERIC), id: 'entry-0042' }, GENERIC)).toThrow(RangeError);
    expect(toNativeItem({ ...toScheduledItem(planted, GENERIC), channel: 'x' as never }, GENERIC).channel).toBe('calendar');
  });
  it('writes the exact bridge items for planted values into the fixture the JVM test stores (the stored file is checked against it)', () => {
    const planted_values = ['Quillfeather', 'Zephyrine', 'entry-0042', 'owner-pubkey-77', '2026-11-20', 'dentist'];
    const honest = toScheduledItem(planted, GENERIC);
    const careless = { ...honest, id: 'ef'.repeat(32), at: honest.at + 60_000, title: 'Sam’s dentist, Dr Quillfeather', body: 'with Zephyrine at entry-0042', openPath: planted.href } as ScheduledReminderItem;
    // The planted values really were handed to the boundary: they are in what the caller put into the item.
    const supplied = JSON.stringify([planted, careless]);
    for (const value of planted_values) expect(supplied).toContain(value);
    const out = [honest, careless].map((item) => toNativeItem(item, GENERIC));
    for (const value of planted_values) expect(JSON.stringify(out)).not.toContain(value);
    const text = [...planted_values.map((v) => `planted\t${v}`), ...out.map((o) => `item\t${o.id}\t${o.at}\t${o.channel}\t${o.title}\t${o.body}\t${o.path}`)].join('\n') + '\n';
    const file = new URL('../../../../android/app/src/test/resources/bridge-items.tsv', import.meta.url);
    // Regenerate with UPDATE_BRIDGE_FIXTURE=1 after changing toNativeItem or the generic words.
    if (process.env.UPDATE_BRIDGE_FIXTURE === '1') writeFileSync(file, text);
    expect(readFileSync(file, 'utf8')).toBe(text);
  });
  it('clears by profile', async () => {
    const calls: unknown[] = [];
    await androidScheduledReminders({ replaceAll: async () => ({ scheduled: 0, waiting: 0, exactAlarms: true }), clear: async (a) => { calls.push(a); }, keepProfiles: async () => undefined }, () => GENERIC, () => LABELS).clear('profile-a');
    expect(calls).toEqual([{ profile: 'profile-a' }]);
  });
});

describe('permission through the plugin', () => {
  it('is unsupported until the plugin answers, maps prompt to default, and asks only when told to', async () => {
    let asked = 0; let state: 'granted' | 'denied' | 'prompt' = 'prompt';
    const n = androidNotifications({ status: async () => ({ notifications: state, exactAlarms: false, exactAlarmsSettable: true }), requestNotifications: async () => { asked++; state = 'granted'; return { notifications: state, exactAlarms: true, exactAlarmsSettable: false }; } });
    expect(n.permission()).toBe('unsupported'); expect(n.exactAlarms()).toBeNull(); expect(n.exactAlarmsSettable()).toBeNull();
    await n.refresh(); expect(n.permission()).toBe('default'); expect(n.exactAlarms()).toBe(false); expect(n.exactAlarmsSettable()).toBe(true); expect(asked).toBe(0);
    expect(await n.requestPermission()).toBe('granted'); expect(asked).toBe(1); expect(n.exactAlarms()).toBe(true); expect(n.exactAlarmsSettable()).toBe(false);
    expect(n.show({ id: 'a', title: 't', body: 'b', onclick: () => undefined })).toBeTypeOf('function');
  });
});

describe('forgetting a profile', () => {
  const fakeDb = (events: string[]): DeviceDb => ({ removeProfile: async (id: string) => { events.push(`remove ${id}`); } } as unknown as DeviceDb);
  it('cancels its alarms before the profile goes, and a failing cancel does not block the removal', async () => {
    const events: string[] = [];
    await clearRemindersOnRemoval(fakeDb(events), () => ({ clear: async (id) => { events.push(`clear ${id}`); } })).removeProfile('p1');
    expect(events).toEqual(['clear p1', 'remove p1']);
    // The cancel goes through the page's one queue: a hand-over already in line lands first, never after it.
    const ordered: string[] = [];
    let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; });
    const earlier = serialNativeReminderWork(async () => { await gate; ordered.push('hand-over'); });
    const removal = clearRemindersOnRemoval(fakeDb(ordered), () => ({ clear: async (id) => { ordered.push(`clear ${id}`); } })).removeProfile('p3');
    await Promise.resolve(); release(); await earlier; await removal;
    expect(ordered).toEqual(['hand-over', 'clear p3', 'remove p3']);
    const second: string[] = [];
    await clearRemindersOnRemoval(fakeDb(second), () => ({ clear: async () => { throw new Error('plugin missing'); } })).removeProfile('p2');
    expect(second).toEqual(['remove p2']);
  });
  it('cancels those of a profile that another takes the place of, before that is written, and none for an ordinary new one', async () => {
    const events: string[] = [], inner = { addProfile: async (row: { id: string }) => { events.push(`add ${row.id}`); return row; } } as unknown as DeviceDb;
    const db = clearRemindersOnRemoval(inner, () => ({ clear: async (id) => { events.push(`clear ${id}`); } }));
    await db.addProfile({ id: 'p4', replaced: [{ id: 'p1', device: 'd' }] } as never); await db.addProfile({ id: 'p5' } as never);
    expect(events).toEqual(['clear p1', 'add p4', 'add p5']);
  });
});

describe('a native call that never settles', () => {
  const fakeDb = (events: string[]): DeviceDb => ({ removeProfile: async (id: string) => { events.push(`remove ${id}`); } } as unknown as DeviceDb);
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  it('fails for its caller after ten seconds and lets the queue move on, so a removal still completes', async () => {
    const events: string[] = [];
    const stuck = serialNativeReminderWork(() => new Promise<void>(() => undefined));
    const stuckFailure = stuck.then(() => 'settled', (error: unknown) => error);
    // The clear never settles either (the native side is stuck), and the removal goes ahead once it times out.
    const removal = clearRemindersOnRemoval(fakeDb(events), () => ({ clear: () => new Promise<void>(() => undefined) })).removeProfile('p1');
    await vi.advanceTimersByTimeAsync(9_999);
    expect(events).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await stuckFailure).toBeInstanceOf(NativeReminderTimeout);
    expect(events).toEqual([]);  // the stuck call timed out; the clear is now running, with its own ten seconds
    await vi.advanceTimersByTimeAsync(NATIVE_CALL_TIMEOUT_MS);
    await removal;
    expect(events).toEqual(['remove p1']);
  });
  it('removes the profile whether the native clear succeeds, fails or times out, and later calls still run', async () => {
    const events: string[] = [];
    await clearRemindersOnRemoval(fakeDb(events), () => ({ clear: async (id) => { events.push(`clear ${id}`); } })).removeProfile('a');
    await clearRemindersOnRemoval(fakeDb(events), () => ({ clear: async () => { throw new Error('native down'); } })).removeProfile('b');
    const hung = clearRemindersOnRemoval(fakeDb(events), () => ({ clear: () => new Promise<void>(() => undefined) })).removeProfile('c');
    await vi.advanceTimersByTimeAsync(NATIVE_CALL_TIMEOUT_MS);
    await hung;
    const after: string[] = [];
    await serialNativeReminderWork(async () => { after.push('later call'); });
    expect(events).toEqual(['clear a', 'remove a', 'remove b', 'remove c']);
    expect(after).toEqual(['later call']);
  });
  it('keeps the order of calls that do settle, including one that takes nearly the whole ten seconds', async () => {
    const order: string[] = [];
    const slow = serialNativeReminderWork(() => new Promise<string>((resolve) => { setTimeout(() => { order.push('slow'); resolve('slow'); }, NATIVE_CALL_TIMEOUT_MS - 1); }));
    const second = serialNativeReminderWork(async () => { order.push('second'); return 'second'; });
    const third = serialNativeReminderWork(async () => { order.push('third'); return 'third'; });
    await vi.advanceTimersByTimeAsync(NATIVE_CALL_TIMEOUT_MS);
    expect(await Promise.all([slow, second, third])).toEqual(['slow', 'second', 'third']);
    expect(order).toEqual(['slow', 'second', 'third']);
  });
  it('ignores a call that settles after its timeout, and a synchronous throw is a failure for that caller alone', async () => {
    let late!: () => void;
    const timedOut = serialNativeReminderWork(() => new Promise<void>((resolve) => { late = resolve; })).then(() => 'settled', (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(NATIVE_CALL_TIMEOUT_MS);
    expect(await timedOut).toBeInstanceOf(NativeReminderTimeout);
    late();
    await expect(serialNativeReminderWork((): Promise<void> => { throw new Error('sync'); })).rejects.toThrow('sync');
    await expect(serialNativeReminderWork(async () => 'ok')).resolves.toBe('ok');
  });
});

describe('the first call of the page, queued on the native side behind the start-up registration', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { useNativeReminderStart(null); vi.useRealTimers(); });
  it('starts its ten seconds when the native side reaches it, not while the start-up registration is still running', async () => {
    let reached!: () => void; const gate = new Promise<void>((resolve) => { reached = resolve; });
    useNativeReminderStart(() => gate);
    const started: string[] = [];
    const first = serialNativeReminderWork(() => { started.push('first'); return new Promise<void>(() => undefined); }).then(() => 'settled', (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(NATIVE_CALL_TIMEOUT_MS + 5_000);
    expect(started).toEqual([]);  // still behind the registration: not started, not timed out
    reached();
    await vi.advanceTimersByTimeAsync(NATIVE_CALL_TIMEOUT_MS - 1);
    expect(started).toEqual(['first']);
    await vi.advanceTimersByTimeAsync(1);
    expect(await first).toBeInstanceOf(NativeReminderTimeout);
  });
  it('waits for the registration at most NATIVE_START_WAIT_MS, so a stuck native side still lets the queue move on', async () => {
    useNativeReminderStart(() => new Promise<void>(() => undefined));
    const started: string[] = [];
    const first = serialNativeReminderWork(() => { started.push('first'); return new Promise<void>(() => undefined); }).then(() => 'settled', (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(NATIVE_START_WAIT_MS - 1);
    expect(started).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(started).toEqual(['first']);
    await vi.advanceTimersByTimeAsync(NATIVE_CALL_TIMEOUT_MS);
    expect(await first).toBeInstanceOf(NativeReminderTimeout);
  });
  it('is waited for once only, and a registration that fails does not hold anything up', async () => {
    useNativeReminderStart(() => Promise.reject(new Error('native down')));
    await expect(serialNativeReminderWork(async () => 'one')).resolves.toBe('one');
    let calls = 0; useNativeReminderStart(() => { calls++; return Promise.resolve(); });
    await expect(serialNativeReminderWork(async () => 'two')).resolves.toBe('two');
    await expect(serialNativeReminderWork(async () => 'three')).resolves.toBe('three');
    expect(calls).toBe(1);
    useNativeReminderStart(() => { throw new Error('plugin missing'); });
    await expect(serialNativeReminderWork(async () => 'four')).resolves.toBe('four');
  });
});

describe('the start-up sweep of leftovers', () => {
  const rows = (ids: string[]): Pick<DeviceDb, 'profiles'> => ({ profiles: async () => ids.map((id) => ({ id })) as never });
  it('sends the whole registry once it was read, and an empty registry as empty', async () => {
    const sent: string[][] = [];
    await dropReminderLeftovers(rows(['a', 'b']), () => ({ keepOnly: async (p) => { sent.push([...p]); } }));
    await dropReminderLeftovers(rows([]), () => ({ keepOnly: async (p) => { sent.push([...p]); } }));
    expect(sent).toEqual([['a', 'b'], []]);
  });
  it('sends nothing when the registry read fails, is not a list, or has a row without an id: nothing can be wiped by a bad read', async () => {
    const sent: string[][] = []; const port = () => ({ keepOnly: async (p: readonly string[]) => { sent.push([...p]); } });
    await dropReminderLeftovers({ profiles: async () => { throw new Error('idb closed'); } }, port);
    await dropReminderLeftovers({ profiles: async () => undefined as never }, port);
    await dropReminderLeftovers({ profiles: async () => null as never }, port);
    await dropReminderLeftovers({ profiles: async () => [{ id: 'a' }, {}] as never }, port);
    expect(sent).toEqual([]);
  });
  it('does not throw when the sweep itself fails, and runs in the queue after earlier calls', async () => {
    const order: string[] = [];
    void serialNativeReminderWork(async () => { await Promise.resolve(); order.push('earlier'); });
    await dropReminderLeftovers(rows(['a']), () => ({ keepOnly: async () => { order.push('sweep'); throw new Error('native down'); } }));
    expect(order).toEqual(['earlier', 'sweep']);
    await settledNativeReminderWork();
  });
});

describe('a tapped notification', () => {
  it('opens only the fixed screens', () => {
    expect(openedPath({ path: '/calendar' })).toBe('/calendar');
    expect(openedPath({ path: '/calendar/event/a/b' })).toBeNull(); expect(openedPath({ path: null })).toBeNull(); expect(openedPath({ path: '//evil.example' })).toBeNull();
  });
});
