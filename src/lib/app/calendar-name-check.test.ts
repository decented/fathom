import { describe, expect, it } from 'vitest';
import { addChild, familyWorld, SAM } from '../../../test/fakes/family-world';
import { itemKey, type Fathom, type Snapshot } from '../core';
import { createNamedCalendar, renameNamedCalendar } from '../ui/calendar/named';
import { createCalendarRequest, editCalendarRequest, overrideCalendarRequest, splitSource, type CalendarValues } from '../ui/calendar/requests';
import { splitSeries } from '../core/calendar';
import { pcalPublished } from '../core/calendar/pcal-publish';
import { copyNotShared, shareCapRefusal } from '../ui/calendar/share-caps';
import { shareNameWarning } from '../ui/calendar/share-names';
import { shareSources } from './calendar-publisher';
import { copiesLeftOut } from './calendar-shares';
import { calendarAccess } from './audience-access';
import { beginCalendarAudience, runCalendarAudience } from './calendar-audience';
import { calendarNameMatches, childNamesOf, eventNameMatches, eventShareText, hitNames, renameNameHits, shareNameHits } from './calendar-name-check';
import { insecureSeededRng } from '../core/ports';

// Spec 09 B.7, every place the children's-name check runs: at Share (the calendar's name and every live entry), on rename of a shared calendar, and on every save or move into a
// shared calendar, from any guardian's device (the editor's save path, `shareNameWarning`, which needs only the calendar's `shared` flag and its events).
const CAL = 'ca'.repeat(16), OTHER = 'cb'.repeat(16), SWIM = 'e1'.repeat(16), PLAIN = 'e2'.repeat(16), SERIES = 'e3'.repeat(16);
const TODAY = '2026-12-10';
const values = (summary: string, extra: Partial<CalendarValues> = {}, audience = ''): CalendarValues =>
  ({ summary, description: '', location: '', start: { date: '2026-12-20' }, rrule: '', participants: [], reminders: [], status: 'confirmed', audience, ...extra });

async function setup() {
  const w = familyWorld();
  const row = await w.setUpGuardian();
  const session = await w.open(w.main.runtime, row);
  await addChild(w, session, 'sam', { ...SAM, profile: undefined });
  let audience = '';
  await session.withHost(async (host) => {
    const begun = await beginCalendarAudience(host, w.familyPorts, { children: [] });
    if (!begun.ok) throw new Error('no audience');
    audience = begun.tierId;
    expect(await runCalendarAudience(host, w.familyPorts, new AbortController().signal)).toEqual({ status: 'done' });
  });
  const f = session.fathom() as Fathom;
  const rng = insecureSeededRng('name-check');
  for (const [id, name] of [[CAL, 'Swimming'], [OTHER, 'Chess']] as const) {
    const made = createNamedCalendar(f.snapshot()!, f.person, id, { name, audience });
    if (!made.ok) throw new Error('no calendar ' + made.reason);
    expect((await f.saveMany(made.write.requests, made.write.guards)).ok).toBe(true);
  }
  const snap = (): Snapshot => f.snapshot()!;
  const access = () => calendarAccess(snap(), f, null);
  const add = async (id: string, v: CalendarValues) => { const r = createCalendarRequest(snap(), f.person, id, { ...v, audience }); expect(r).not.toBeNull(); expect((await f.saveMany([r!])).ok).toBe(true); };
  /** Marks the calendar shared, as a co-guardian's device sees it (the flag only; the `cal.share` fact stays on owner devices). */
  const markShared = async (id: string) => { await f.saveMany([{ vaultOwner: f.person, tierName: 'audience', tierId: audience, content: { type: 'cal.calendar', item: id, op: 'edit', set: { shared: true } } }]); };
  /** A copy of a followed calendar's event, as part C saves one: the event with its opaque `source` key. */
  const addCopy = async (id: string, v: CalendarValues) => {
    const r = createCalendarRequest(snap(), f.person, id, { ...v, audience });
    expect(r).not.toBeNull();
    const content = r!.content as { set: Record<string, unknown> };
    expect((await f.saveMany([{ ...r!, content: { ...r!.content, set: { ...content.set, source: 'f0'.repeat(16) } } } as typeof r & object])).ok).toBe(true);
  };
  return { w, session, f, snap, access, add, addCopy, markShared, audience, rng, close: () => session.close() };
}

describe('the children\'s-name check (spec 09 B.7)', () => {
  it('knows the family record\'s children', async () => {
    const h = await setup();
    expect(childNamesOf(h.snap())).toEqual(['Sam']);
    expect(calendarNameMatches(h.snap(), 'Sam\'s swimming')).toEqual(['Sam']);
    expect(calendarNameMatches(h.snap(), 'Swimming')).toEqual([]);
    expect(eventShareText({ eventId: 'x', summary: 'A', start: { date: '2026-12-20' }, location: 'B', description: 'C', overrides: [{ recurrenceId: '2026-12-27', summary: 'D', location: 'E' }] })).toEqual(['A', 'B', 'C', 'D', 'E']);
    await h.close();
  });

  it('at Share: the calendar\'s name and every live entry of that calendar, all matches listed; other calendars, other text and aged-out events are not', async () => {
    const h = await setup();
    const renamed = renameNamedCalendar(h.snap(), h.f.person, h.f.person, CAL, 'Swim club for Sam');
    if (!renamed.ok) throw new Error('no rename');
    expect((await h.f.saveMany(renamed.write.requests, renamed.write.guards)).ok).toBe(true);
    await h.add(SWIM, values('Lesson', { calendar: CAL, description: 'Bring a towel for SAM' }));
    await h.add(PLAIN, values('Gala', { calendar: CAL }));
    await h.add('e4'.repeat(16), values('Sam is away', { calendar: OTHER }));
    await h.add('e5'.repeat(16), values('Sam old gala', { calendar: CAL, start: { date: '2026-01-02' } }));
    const hits = shareNameHits(h.snap(), h.f.person, CAL, TODAY, h.access());
    expect(hits).toEqual([{ kind: 'calendar', text: 'Swim club for Sam', names: ['Sam'] }, { kind: 'event', item: SWIM, text: 'Lesson', names: ['Sam'] }]);
    expect(hitNames(h.snap(), hits)).toEqual(['Sam']);
    expect(shareNameHits(h.snap(), h.f.person, OTHER, TODAY, h.access())).toEqual([{ kind: 'event', item: 'e4'.repeat(16), text: 'Sam is away', names: ['Sam'] }]);
    await h.close();
  });

  it('on rename of a shared calendar the new name is checked; a calendar that is not shared is not, until it is', async () => {
    const h = await setup();
    expect(renameNameHits(h.snap(), h.f.person, CAL, 'Sam and friends')).toEqual([]);
    await h.markShared(CAL);
    expect(renameNameHits(h.snap(), h.f.person, CAL, ' Sam and friends ')).toEqual(['Sam']);
    expect(renameNameHits(h.snap(), h.f.person, CAL, 'Samuel')).toEqual([]);
    expect(renameNameHits(h.snap(), h.f.person, CAL, 'Swimming')).toEqual([]);
    expect(renameNameHits(h.snap(), h.f.person, OTHER, 'Sam')).toEqual([]);
    await h.close();
  });

  it('on a save into a shared calendar: a new event, an edit, a move into it, a series with an override and one occurrence; from the form\'s values or the override', async () => {
    const h = await setup();
    await h.markShared(CAL);
    const check = (id: string, change: Parameters<typeof shareNameWarning>[4], owner = h.f.person) => shareNameWarning(h.snap(), h.f.person, owner, id, change, h.access());
    // A new event with a name in the summary, location, description.
    expect(check(SWIM, { values: values('Sam\'s lesson', { calendar: CAL }, h.audience) })).toEqual(['Sam']);
    expect(check(SWIM, { values: values('Lesson', { calendar: CAL, location: 'Sam\'s school' }, h.audience) })).toEqual(['Sam']);
    expect(check(SWIM, { values: values('Lesson', { calendar: CAL, description: 'for sam' }, h.audience) })).toEqual(['Sam']);
    expect(check(SWIM, { values: values('Lesson', { calendar: CAL }, h.audience) })).toEqual([]);
    // Not shared: no check. Family (''): no check.
    expect(check(SWIM, { values: values('Sam\'s lesson', { calendar: OTHER }, h.audience) })).toEqual([]);
    expect(check(SWIM, { values: values('Sam\'s lesson', { calendar: '' }, h.audience) })).toEqual([]);
    // An existing event in Family moved into the shared calendar is checked as it will be saved.
    await h.add(PLAIN, values('Sam goes swimming'));
    expect(check(PLAIN, { values: values('Sam goes swimming', { calendar: CAL }, h.audience) })).toEqual(['Sam']);
    expect(check(PLAIN, { values: values('Sam goes swimming', { calendar: '' }, h.audience) })).toEqual([]);
    // A save that leaves the calendar as it was (calendar absent) keeps checking an event that is in the shared calendar.
    await h.add(SWIM, values('Lesson', { calendar: CAL }));
    expect(check(SWIM, { values: values('Sam\'s lesson', {}, h.audience) })).toEqual(['Sam']);
    expect(check(SWIM, { values: values('Lesson again', {}, h.audience) })).toEqual([]);
    // A series, and one occurrence's override.
    await h.add(SERIES, values('Club', { calendar: CAL, rrule: 'FREQ=WEEKLY' }));
    const override = { recurrenceId: '2026-12-20', summary: 'Club with Sam', start: { date: '2026-12-20' } } as const;
    expect(check(SERIES, { occurrence: override })).toEqual(['Sam']);
    expect(check(SERIES, { occurrence: { ...override, summary: 'Club' } })).toEqual([]);
    expect(overrideCalendarRequest(h.snap(), h.f.person, h.f.person, SERIES, '2026-12-27', { summary: 'Sam only' }, h.rng)).not.toBeNull();
    await h.close();
  });

  it('is the same on a co-guardian\'s device: it needs the calendar\'s `shared` flag and its events, never the share fact', async () => {
    const h = await setup();
    await h.markShared(CAL);
    const share = [...h.snap().model.items.values()].filter((m) => m.type === 'cal.share');
    expect(share).toEqual([]);
    expect(h.snap().model.items.get(itemKey(h.f.person, CAL, 'cal.calendar'))?.result.state?.fields.shared).toBe(true);
    expect(shareNameWarning(h.snap(), h.f.person, h.f.person, SWIM, { values: values('Sam', { calendar: CAL }, h.audience) }, h.access())).toEqual(['Sam']);
    await h.close();
  });

  it('eventNameMatches reads the overrides of a series too', async () => {
    const h = await setup();
    const event = { eventId: 'x', summary: 'Club', start: { date: '2026-12-20' }, rrule: 'FREQ=WEEKLY', overrides: [{ recurrenceId: '2026-12-27', description: 'Sam brings snacks' }] } as const;
    expect(eventNameMatches(h.snap(), event)).toEqual(['Sam']);
    await h.close();
  });
});

// The session's rule: an event carrying `source` (a copy of a followed calendar's event) is never published in a link-shared calendar. It may be saved or moved into one
// (it is the family's view): the editor says it is not shared by link, the Share screen counts it, and neither the caps nor the name check judge it.
describe('copies of followed calendars\' events in a shared calendar', () => {
  it('are marked copied for the publisher, counted for the Share screen, and left out of the name check at Share', async () => {
    const h = await setup();
    await h.add(PLAIN, values('Gala', { calendar: CAL }));
    await h.addCopy(SWIM, values('Sam\'s club night', { calendar: CAL }));
    await h.addCopy('e6'.repeat(16), values('Old copy', { calendar: CAL, start: { date: '2026-01-02' } }));
    await h.addCopy('e7'.repeat(16), values('Elsewhere', { calendar: OTHER }));
    expect(shareSources(h.f, h.snap(), CAL).map((s) => [s.item, s.copied === true]).sort()).toEqual([[PLAIN, false], [SWIM, true], ['e6'.repeat(16), true]].sort());
    expect(copiesLeftOut(h.f, h.snap(), CAL, TODAY)).toBe(1);
    expect(copiesLeftOut(h.f, h.snap(), OTHER, TODAY)).toBe(1);
    expect(shareNameHits(h.snap(), h.f.person, CAL, TODAY, h.access())).toEqual([]);
    await h.close();
  });

  it('save or move into a shared calendar: allowed whatever its size, no name warning, and the editor\'s line says it is not shared by link', async () => {
    const h = await setup();
    await h.addCopy(SWIM, values('Club night', { calendar: OTHER }));
    await h.add(PLAIN, values('Gala', { calendar: OTHER }));
    await h.markShared(CAL);
    const long = values('Sam\'s club night', { calendar: CAL, description: 'x'.repeat(17_000) }, h.audience);
    expect(shareCapRefusal(h.snap(), h.f.person, h.f.person, SWIM, { values: long }, TODAY, h.access())).toBeNull();
    expect(shareNameWarning(h.snap(), h.f.person, h.f.person, SWIM, { values: long }, h.access())).toEqual([]);
    // The family's own event is still judged.
    expect(shareCapRefusal(h.snap(), h.f.person, h.f.person, PLAIN, { values: long }, TODAY, h.access())).toBe('calendar.share.tooLong');
    expect(shareNameWarning(h.snap(), h.f.person, h.f.person, PLAIN, { values: long }, h.access())).toEqual(['Sam']);
    // The editor's line: a copy, and the chosen calendar shared by link.
    expect(copyNotShared(h.snap(), h.f.person, SWIM, true)).toBe(true);
    expect(copyNotShared(h.snap(), h.f.person, SWIM, false)).toBe(false);
    expect(copyNotShared(h.snap(), h.f.person, PLAIN, true)).toBe(false);
    expect(copyNotShared(h.snap(), h.f.person, null, true)).toBe(false);
    await h.close();
  });
});

// Two ways a copy could be published for a round: the new half of a "this and following" split of a copy, and a copy made by hand through Capture. In both, `source` is in the fact that
// creates the event, so the publisher's plan (`pcalPublished`) never sees it as an ordinary event.
describe('copies that are never published, from the first fact', () => {
  const NEXT = 'e9'.repeat(16), COPY_KEY = 'f0'.repeat(16);
  const published = (h: Awaited<ReturnType<typeof setup>>, calendar: string) => pcalPublished(shareSources(h.f, h.snap(), calendar)).map((s) => s.item).sort();

  /** What CalendarEditor's `commit` writes for "this and following": the earlier half edited, the new half created with `splitSource`. */
  async function split(h: Awaited<ReturnType<typeof setup>>, id: string) {
    const detail = h.snap().model.items.get(itemKey(h.f.person, id, 'cal.event'))!.result.state!;
    const event = { eventId: id, summary: 'Club night', start: { date: '2026-12-20' }, rrule: 'FREQ=WEEKLY;COUNT=6' } as const;
    expect(detail.fields.summary).toBe('Club night');
    const halves = splitSeries(event, '2026-12-27', NEXT);
    const source = splitSource(h.snap(), h.f.person, id, NEXT);
    const before = editCalendarRequest(h.snap(), h.f.person, h.f.person, id, values('Club night', { rrule: halves.previous!.rrule!, calendar: CAL }, h.audience))!;
    const after = createCalendarRequest(h.snap(), h.f.person, NEXT, { ...values('Club night', { rrule: halves.following.rrule!, start: halves.following.start, calendar: CAL }, h.audience), ...(source ? { source } : {}) })!;
    expect((await h.f.saveMany([before, after])).ok).toBe(true);
    return { source, after };
  }

  it('the new half of a split copy is a copy: marked for the publisher, counted, out of the caps and the name check, and the editor\'s line shows', async () => {
    const h = await setup();
    await h.markShared(CAL);
    await h.addCopy(SERIES, values('Club night', { calendar: CAL, rrule: 'FREQ=WEEKLY;COUNT=6' }));
    const { source } = await split(h, SERIES);
    expect(source).toBe(NEXT);
    expect(shareSources(h.f, h.snap(), CAL).map((s) => [s.item, s.copied === true]).sort()).toEqual([[NEXT, true], [SERIES, true]].sort());
    expect(published(h, CAL)).toEqual([]);
    expect(copiesLeftOut(h.f, h.snap(), CAL, TODAY)).toBe(2);
    expect(copyNotShared(h.snap(), h.f.person, NEXT, true)).toBe(true);
    // Before it is saved, the editor's checks already know the new half is a copy: the values carry `source`.
    const long = values('Sam\'s club night', { calendar: CAL, description: 'x'.repeat(17_000), source: NEXT }, h.audience);
    expect(shareCapRefusal(h.snap(), h.f.person, h.f.person, 'e8'.repeat(16), { values: long }, TODAY, h.access())).toBeNull();
    expect(shareNameWarning(h.snap(), h.f.person, h.f.person, 'e8'.repeat(16), { values: long }, h.access())).toEqual([]);
    await h.close();
  });

  it('the new half of a split of an ordinary event is still published', async () => {
    const h = await setup();
    await h.markShared(CAL);
    await h.add(PLAIN, values('Club night', { calendar: CAL, rrule: 'FREQ=WEEKLY;COUNT=6' }));
    const { source } = await split(h, PLAIN);
    expect(source).toBeUndefined();
    expect(published(h, CAL)).toEqual([NEXT, PLAIN].sort());
    expect(copyNotShared(h.snap(), h.f.person, NEXT, true)).toBe(false);
    await h.close();
  });

  it('a copy made by hand has `source` in the fact that creates it, so the publisher never sees it as ordinary', async () => {
    const h = await setup();
    await h.markShared(CAL);
    // Capture's save: one create fact with `source` (CalendarEditor passes `capture.source` as `values.source`).
    const request = createCalendarRequest(h.snap(), h.f.person, SWIM, { ...values('Club night', { calendar: CAL }, h.audience), source: COPY_KEY })!;
    expect((await h.f.saveMany([request])).ok).toBe(true);
    const state = h.snap().model.items.get(itemKey(h.f.person, SWIM, 'cal.event'))!.result.state!;
    expect(state.factIds.length).toBe(1);
    expect(state.fields.source).toBe(COPY_KEY);
    expect(published(h, CAL)).toEqual([]);
    expect(copiesLeftOut(h.f, h.snap(), CAL, TODAY)).toBe(1);
    await h.close();
  });
});
