import { afterEach, describe, expect, it, vi } from 'vitest';
import { familyWorld, until } from '../../../../test/fakes/family-world';
import { calendarAccess } from '../../app/audience-access';
import { beginCalendarAudience, runCalendarAudience } from '../../app/calendar-audience';
import { addFollow, readCommunities, setCopyLink } from '../../app/communities';
import { DEFAULT_REMINDER_PREFERENCES, saveReminderPreferences } from '../../app/reminders';
import { addDays } from '../../core/calendar';
import { calendarSources, copyWalkAllowance, dateIn, resetCopyWalkAllowances } from '../../views';
import { reminderHost } from './host.svelte';

// The copy links arrive after the first draw: the reminder plan is drawn again then, under the follow's allowance, so a copy the bucket's allowance had cut is told in full.
const ITEM = '0'.repeat(31) + '1';
const fake = vi.hoisted(() => ({ snap: { screen: 'open', session: null as unknown, profile: null as unknown }, db: null as unknown, after: null as unknown }));
vi.mock('../shell/shell.svelte', () => ({ shell: {
  get snap() { return fake.snap; }, finishingRestore: false,
  setting: (key: string) => (fake.db as { setting(key: string): Promise<string | null> }).setting(key),
  putSetting: (key: string, value: string | null) => (fake.db as { putSetting(key: string, value: string | null): Promise<void> }).putSetting(key, value),
  after: (ms: number, fn: () => void) => (fake.after as (ms: number, fn: () => void) => () => void)(ms, fn), navigate: () => undefined,
} }));
vi.mock('../t', () => ({ t: (id: string) => id }));

afterEach(() => { reminderHost.stop(); vi.unstubAllGlobals(); resetCopyWalkAllowances(); });

function granted() {
  const env = new EventTarget(); Object.assign(env, { focus: () => undefined });
  vi.stubGlobal('window', env); vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));
  class NotificationApi { static permission: NotificationPermission = 'granted'; static requestPermission(): Promise<NotificationPermission> { return Promise.resolve('granted'); } onclick = null; close(): void { /* none shown */ } }
  vi.stubGlobal('Notification', NotificationApi);
}

describe('the reminder plan is drawn again when the copy links arrive', () => {
  it('a copy the bucket\'s allowance cut is told in full once its follow is known; another profile\'s links change nothing', async () => {
    granted();
    const w = familyWorld(); const g = await w.setUpGuardian(); const session = await w.open(w.main.runtime, g);
    fake.snap = { screen: 'open', session, profile: g }; fake.db = w.db; fake.after = w.clock.schedule.bind(w.clock);
    await saveReminderPreferences(w.db, g.id, { ...DEFAULT_REMINDER_PREFERENCES, enabled: true });
    const f = session.fathom();
    // A calendar audience for the guardian, then a copy of a followed calendar's event in it: daily 01:30 London, counted so that its last date lies in the next few days, with the spring gap in between.
    let tier = '';
    await session.withHost(async (host) => {
      const begun = await beginCalendarAudience(host, w.familyPorts, { children: [] });
      if (!begun.ok) throw new Error('audience');
      tier = begun.tierId;
      expect(await runCalendarAudience(host, w.familyPorts, new AbortController().signal)).toEqual({ status: 'done' });
    });
    const today = dateIn(Math.floor(Date.now() / 1000), 'Europe/London');
    const saved = await f.save({ vaultOwner: g.person, tierName: 'audience', tierId: tier, content: { type: 'cal.event', item: ITEM, op: 'create', set: {
      summary: 'Swim 01:30', start: { date: addDays(today, -1_999), time: '01:30', tz: 'Europe/London' }, rrule: 'FREQ=DAILY;COUNT=2000', status: 'confirmed', audience: tier, source: 'c'.repeat(32), reminders: [0] } } });
    if (!saved.ok) throw new Error(saved.detail);
    const snap = f.snapshot()!;
    const bucket = calendarSources(snap, g.person, calendarAccess(snap, f, g.id))[0]!.walkBucket;
    copyWalkAllowance(bucket).remaining = 0; // the bucket's allowance is spent: the first draw cannot tell the series' last dates
    reminderHost.start(session); await until(() => reminderHost.ready);
    expect(reminderHost.issueCount).toBe(1);
    // The links arrive (the Calendar's community host reads them when it opens).
    const added = await addFollow(w.db, g.id, { publisher: 'ab'.repeat(32), identifier: 'club', relays: ['wss://r.example'] }, 1_800_000_000);
    if (!added.ok) throw new Error('follow');
    await setCopyLink(w.db, g.id, { owner: g.person, event: ITEM, follow: added.follow.id, address: `31922:${'ab'.repeat(32)}:e1`, seenId: 'f'.repeat(64), seenAt: 1 });
    await until(() => reminderHost.issueCount === 0, 'the plan drawn again under the follow\'s allowance');
    // Another profile's links are read: this profile's still stand.
    await readCommunities(w.db, 'another-profile');
    reminderHost.refresh();
    expect(reminderHost.issueCount).toBe(0);
    reminderHost.stop(); await session.close();
  }, 120_000);
});
