import { describe, expect, it } from 'vitest';
import { CHANNEL_OPEN_PATH, isScheduledOpenPath, toScheduledItem } from './scheduled-reminders';
import type { ReminderItem } from './reminders';

const item: ReminderItem = { id: 'ab'.repeat(32), at: 1_800_000_000, kind: 'event', summary: 'Secret title', owner: 'owner-key', itemId: 'entry-id-1', recurrenceId: 'rec-1', href: '/calendar/event/owner-key/entry-id-1?occurrence=rec-1' };

describe('port items', () => {
  it('map the kind to a channel, seconds to milliseconds, and read nothing else from the planner', () => {
    const generic = { title: 'Fathom: you have a reminder', body: 'Open Fathom to see what it is.' };
    const event = toScheduledItem(item, generic);
    expect(event).toEqual({ id: item.id, at: 1_800_000_000_000, channel: 'calendar', title: generic.title, body: generic.body, openPath: '/calendar' });
    expect(toScheduledItem({ ...item, kind: 'deadline' }, generic).channel).toBe('deadlines');
    const wire = JSON.stringify(event);
    for (const secret of ['Secret title', 'owner-key', 'entry-id-1', 'rec-1', 'occurrence']) expect(wire).not.toContain(secret);
  });
  it('open fixed screens only', () => {
    for (const path of Object.values(CHANNEL_OPEN_PATH)) expect(isScheduledOpenPath(path)).toBe(true);
    for (const bad of ['/calendar/event/a/b', '/calendar?view=day', '//evil', 'https://x', '', null, 3]) expect(isScheduledOpenPath(bad)).toBe(false);
  });
});
