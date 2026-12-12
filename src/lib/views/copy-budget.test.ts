import { beforeEach, describe, expect, it } from 'vitest';
import { scenario } from '../../../test/fixtures/scenario';
import { itemId } from '../../../test/fixtures/views';
import { buildLedger, buildModel, epochId, tierKey, type Snapshot } from '../core';
import { addDays, exportCalendarFile, instantToWall, weekday, type WalkAllowance } from '../core/calendar';
import { COPY_WALK_ALLOWANCE, calendarView, copyWalkAllowance, resetCopyWalkAllowances, type CalendarAccess } from './calendar';

// A copy of a followed calendar's event carries the organiser's rule into the family's view. The organiser (outside the family) chooses the rule, so a copy's walks are
// bounded like the followed calendar's own: they are spent from the allowance of the follow the copy came from, or from one shared allowance when this device does not
// know it. A family series is the family's own: exact. See docs/cal-share-with-children.md.

/** What a draw may cost beyond its allowance, or a draw with the allowance spent may cost at all: measured at most 81, with a margin. */
const OVERRUN = 500;
const AUD = 'a1'.repeat(16), TZ = 'Europe/London', ALLOWANCE = 50_000;
/** The work a body does, counted as the zone conversions it makes (each a call to the runtime's formatToParts): the same on every run and every machine. */
function conversions<T>(body: () => T): { value: T; count: number } {
  // A counter, not a spy: a spy keeps every call's arguments, and the walks this bounds make millions of them.
  const proto = Intl.DateTimeFormat.prototype, original = proto.formatToParts;
  let count = 0;
  proto.formatToParts = function (this: Intl.DateTimeFormat, date?: Date | number) { count++; return original.call(this, date); };
  try { const value = body(); return { value, count }; } finally { proto.formatToParts = original; }
}
const springGap = (date: string) => date.slice(5, 7) === '03' && weekday(date) === 6 && Number(date.slice(8)) >= 25;
/** The last occurrence of a daily series at 01:MM London (the spring gap skips 01:00-01:59 on the last Sunday of March), counted by date alone: the `count`-th day from `start` that is not a gap day. */
const lastOf = (start: string, count: number) => { for (let n = 0, d = start; ; d = addDays(d, 1)) if (!springGap(d) && ++n === count) return d; };

function setup() {
  const s = scenario(); s.standardFamily();
  s.fx.vaults.mum.tiers.audience = AUD;
  const records = s.fx.records.map((record) => ({ ...record, vaults: record.vaults.map((vault) => ({ ...vault, tiers: { ...vault.tiers, ...(vault.pubkey === s.fx.people.mum.pubkey ? { 'aud-calendar': AUD } : {}) } })) }));
  const snapshot = (): Snapshot => {
    const ledger = buildLedger({ ...s.input(s.events), records,
      keyFor: (tier, epoch) => tier === AUD ? epoch === epochId(1, s.fx.vaults.mum.root) ? tierKey(s.fx.vaults.mum.root, epoch, tier) : null : s.fx.keyFor(tier, epoch),
      tierIndex: (tier) => tier === AUD ? { vaultOwner: s.fx.vaults.mum.owner, tierName: 'audience' as const } : s.fx.tierIndex(tier),
    });
    return { records, ledger, model: buildModel(ledger), highWater: ledger.openedHighWater };
  };
  /** A timed daily counted series at 01:MM London, ending on the same day whatever `n` (it starts `n / 60` days later with that many fewer occurrences: no gap day lies between);
   * a copy when `source` is given. Distinct (time, start) pairs, so no series reuses another's kept walk. */
  const series = (n: number, base: number, source?: string, overridden = false, extra: Record<string, unknown> = {}, item = itemId(n + 1)) => {
    const skip = Math.floor(n / 60), time = `01:${String(n % 60).padStart(2, '0')}`;
    s.fact('mumPhone', 'mum', 'audience', { type: 'cal.event', item, op: 'create', set: { summary: `Night ${n}`, start: { date: addDays('2000-01-03', skip), time, tz: TZ }, rrule: `FREQ=DAILY;COUNT=${base - skip}`, status: 'confirmed', audience: AUD, ...(source ? { source } : {}), ...extra } });
    // One edited date: the series' last day.
    if (overridden) s.fact('mumPhone', 'mum', 'audience', { type: 'cal.override', item: itemId(n + 10_000), op: 'create', set: { event_id: itemId(n + 1), recurrence_id: lastOf('2000-01-03', base), summary: `Moved ${n}` } });
  };
  const access: CalendarAccess = { canReadAudience: ({ viewer }) => viewer === s.fx.people.mum.pubkey };
  return { s, snapshot, series, access, mum: s.fx.people.mum.pubkey };
}
/** The window around every series' last day (the same for all): the walk past the end of a timed counted series is the expensive one. */
const windowOf = (base: number) => { const end = lastOf('2000-01-03', base); return { from: addDays(end, -1), to: addDays(end, 3) }; };
/** The bucket of a copy in the family calendar (no `calendar` field) with the test audience. */
const familyBucket = (owner: string) => JSON.stringify([owner, null, AUD]);
const source = (n: number) => n.toString(16).padStart(32, '0');
const view = (snap: Snapshot, mum: string, range: { from: string; to: string }, access: CalendarAccess) => calendarView(snap, mum, { view: 'agenda', date: range.from, tz: TZ, range, filters: { types: ['event'] } }, access);

beforeEach(() => resetCopyWalkAllowances());

describe('copies of a followed calendar draw on that follow\'s allowance', () => {
  const N = 1024;
  it('1,024 long copied series from one follow: the first draw costs at most the allowance and a draw\'s fixed cost a series; the next draw costs no walk', () => {
    const w = setup();
    for (let n = 0; n < N; n++) w.series(n, 9_900, source(n + 1));
    const snap = w.snapshot(), range = windowOf(9_900);
    const follow: WalkAllowance = { remaining: ALLOWANCE };
    const access: CalendarAccess = { ...w.access, copyWalkAllowance: () => follow };
    view(snap, w.mum, { from: '2026-12-07', to: '2026-12-08' }, access); // loads the zone
    follow.remaining = ALLOWANCE;
    const first = conversions(() => view(snap, w.mum, range, access));
    const walked = ALLOWANCE - follow.remaining;
    console.info(`1,024 copies, first draw: ${first.count} conversions (walks: ${walked} of ${ALLOWANCE}), cut short: ${first.value.cutShort.length}`);
    expect(walked).toBeLessThanOrEqual(ALLOWANCE + 8);
    // Measured 49,951 (the draw's fixed cost is inside the allowance); spending two allowances, or one and the shared one as well, would be about twice that.
    expect(first.count).toBeLessThanOrEqual(ALLOWANCE + OVERRUN);
    expect(first.value.cutShort.length).toBeGreaterThan(0);
    expect(copyWalkAllowance(familyBucket(w.mum)).remaining).toBe(COPY_WALK_ALLOWANCE);
    const second = conversions(() => view(snap, w.mum, range, access));
    console.info(`1,024 copies, second draw: ${second.count} conversions`);
    expect(second.count).toBeLessThanOrEqual(OVERRUN); // measured 81
  }, 300_000);

  it('a family series with the same start and rule as a cut copy is unaffected: exact on the same draw, with no allowance spent', () => {
    const w = setup();
    const range = windowOf(9_800);
    // Four copies and, for each, a family twin with the same start and rule (so they share one kept walk), at an allowance too small for one walk.
    for (let n = 0; n < 4; n++) { w.series(n, 9_800, source(n + 1)); w.series(n, 9_800, undefined, false, {}, itemId(n + 20_001)); }
    const snap = w.snapshot();
    const follow: WalkAllowance = { remaining: ALLOWANCE };
    const access: CalendarAccess = { ...w.access, copyWalkAllowance: () => follow };
    instantToWall(0, TZ); // loads the zone, which no walk of these series has yet
    follow.remaining = 3_000;
    const drawn = view(snap, w.mum, range, access);
    const copies = (id: (n: number) => string) => [0, 1, 2, 3].map((n) => `${w.mum}:${id(n)}`);
    expect(drawn.cutShort.map((c) => `${c.owner}:${c.id}`).sort()).toEqual(copies((n) => itemId(n + 1)).sort());
    const last = lastOf('2000-01-03', 9_800);
    expect(drawn.events.filter((e) => e.date === last && copies((n) => itemId(n + 20_001)).includes(e.seriesId))).toHaveLength(4);
    expect(follow.remaining).toBeLessThanOrEqual(0);
    expect(follow.remaining).toBeGreaterThanOrEqual(-8);
  }, 120_000);

  it('a copy this device cannot match to a follow (no resolver, or a resolver that does not know it) draws on the shared allowance of copies', () => {
    const w = setup();
    for (let n = 0; n < 512; n++) w.series(n, 9_700, source(n + 1));
    const snap = w.snapshot(), range = windowOf(9_700);
    view(snap, w.mum, { from: '2026-12-07', to: '2026-12-08' }, w.access);
    copyWalkAllowance(familyBucket(w.mum)).remaining = COPY_WALK_ALLOWANCE;
    const first = conversions(() => view(snap, w.mum, range, { ...w.access, copyWalkAllowance: () => undefined }));
    const walked = COPY_WALK_ALLOWANCE - copyWalkAllowance(familyBucket(w.mum)).remaining;
    console.info(`512 copies without a known follow, first draw: ${first.count} conversions (walks: ${walked} of ${COPY_WALK_ALLOWANCE}), cut short: ${first.value.cutShort.length}`);
    expect(walked).toBeGreaterThan(0);
    expect(walked).toBeLessThanOrEqual(COPY_WALK_ALLOWANCE + 8);
    expect(first.count).toBeLessThanOrEqual(COPY_WALK_ALLOWANCE + 512 * 160);
    expect(first.value.cutShort.length).toBeGreaterThan(0);
  }, 300_000);
});

const STAMP = { dtstamp: '20261210T000000Z' };
/** What an export of the 256 copies costs beyond the allowance: measured 1,729 (the fixed cost of a refused walk, about 7 a copy); before the fix, 2,495,030. */
const EXPORT_SLACK = 2_500;
describe('Export and the draw spend the same allowance of a copy (C.7)', () => {
  const N = 256, BASE = 9_900;
  /** 256 copies from one follow, each with one edited date on its last day: the draw cuts most of them; the export must not walk them again. */
  function copies() {
    const w = setup();
    for (let n = 0; n < N; n++) w.series(n, BASE, source(n + 1), true);
    const snap = w.snapshot(), end = lastOf('2000-01-03', BASE);
    const follow: WalkAllowance = { remaining: ALLOWANCE };
    const access: CalendarAccess = { ...w.access, copyWalkAllowance: () => follow };
    view(snap, w.mum, { from: '2026-12-07', to: '2026-12-08' }, access); // loads the zone
    follow.remaining = ALLOWANCE;
    return { w, snap, follow, access, end };
  }
  it('an exported copy costs no more conversions than the allowance the draw left, and the cut copies are named as left out', () => {
    const c = copies();
    const drawn = view(c.snap, c.w.mum, { from: addDays(c.end, -40), to: addDays(c.end, -20) }, c.access);
    const left = Math.max(0, c.follow.remaining);
    expect(drawn.cutShort.length).toBeGreaterThan(200);
    const exported = conversions(() => exportCalendarFile(drawn.exportView, STAMP));
    console.info(`export after the draw: ${exported.count} conversions, ${exported.value.skipped.length} of ${N} left out`);
    expect(exported.count).toBeLessThanOrEqual(left + EXPORT_SLACK);
    for (const cut of drawn.cutShort) expect(exported.value.skipped.some((s) => s.eventId === `${cut.owner}:${cut.id}`)).toBe(true);
  }, 300_000);
  it('a cut copy with no drawn dates in the range still reaches Export, which leaves it out and names it; a copy with no date there at all does not', () => {
    const c = copies();
    c.w.series(300, BASE, source(301)); // a cut copy with no edited date: the rule alone would export, so only the draw can say it was cut
    // A copy that has simply ended: nothing in the range, nothing to cut.
    c.w.s.fact('mumPhone', 'mum', 'audience', { type: 'cal.event', item: itemId(5_000), op: 'create', set: { summary: 'Ended', start: { date: '2000-01-03', time: '01:00', tz: TZ }, rrule: 'FREQ=DAILY;COUNT=3', status: 'confirmed', audience: AUD, source: source(5_000) } });
    const snap = c.w.snapshot();
    const drawn = view(snap, c.w.mum, { from: addDays(c.end, -1), to: addDays(c.end, 3) }, c.access);
    const cut = drawn.cutShort.map((x) => `${x.owner}:${x.id}`);
    console.info(`drawn ${drawn.events.length} dates; cut ${cut.length}; export view holds ${drawn.exportView.events.length}`);
    expect(cut.length).toBeGreaterThan(200);
    expect(cut).toContain(`${c.w.mum}:${itemId(301)}`);
    const exported = exportCalendarFile(drawn.exportView, STAMP);
    const named = new Set(exported.skipped.map((x) => x.eventId));
    for (const id of cut) expect(named.has(id)).toBe(true);
    const ended = `${c.w.mum}:${itemId(5_000)}`;
    expect(drawn.exportView.events.some((e) => e.eventId === ended)).toBe(false);
    expect(named.has(ended)).toBe(false);
  }, 300_000);
});

const CAL = itemId(40);
const EVENT_B = itemId(7_000);
describe('copies this device has no link for draw on the allowance of their calendar and audience (C.7)', () => {
  /** Eight long copies in the family calendar (no calendar field), drawn round their last day: they spend that bucket's allowance. */
  /** Every test draws series no other test does (another COUNT): a walk is kept per start and rule, so a series another test has walked would cost nothing here. */
  function world(base: number) {
    const w = setup();
    w.s.fact('mumPhone', 'mum', 'audience', { type: 'cal.calendar', item: CAL, op: 'create', set: { name: 'Swimming', audience: AUD } });
    for (let n = 0; n < 8; n++) w.series(n, base, source(n + 1));
    // The reviewer's copy: daily 01:30 London, COUNT=400, over the 29 March 2026 gap; its last date is 2027-02-05.
    const b = (copy: boolean) => w.s.fact('mumPhone', 'mum', 'audience', { type: 'cal.event', item: EVENT_B, op: 'create', set: { summary: 'Swim 01:30', start: { date: '2026-01-01', time: '01:30', tz: TZ }, rrule: 'FREQ=DAILY;COUNT=400', status: 'confirmed', audience: AUD, calendar: CAL, ...(copy ? { source: source(7_000) } : {}) } });
    return { w, b };
  }
  const RANGE_B = { from: '2026-12-20', to: '2027-02-15' };
  const dates = (v: ReturnType<typeof view>) => v.events.filter((e) => e.id === EVENT_B).map((e) => e.date);

  it('spending one bucket\'s allowance leaves another bucket\'s copies exact', () => {
    const { w, b } = world(9_600); b(true);
    const snap = w.snapshot();
    view(snap, w.mum, { from: '2026-12-07', to: '2026-12-08' }, w.access); // loads the zone
    const a = view(snap, w.mum, windowOf(9_600), w.access);
    expect(a.cutShort.length).toBeGreaterThan(0); // bucket A (the family calendar) is spent
    const drawn = view(snap, w.mum, RANGE_B, w.access);
    expect(dates(drawn).at(-1)).toBe('2027-02-05');
    expect(drawn.cutShort.some((c) => c.id === EVENT_B)).toBe(false);
  }, 300_000);

  it('copies from two follows in one bucket share one allowance', () => {
    const { w } = world(9_500);
    for (let n = 8; n < 16; n++) w.series(n, 9_500, source(n + 1)); // the second follow's copies: nothing on this device tells them from the first's
    const snap = w.snapshot();
    view(snap, w.mum, { from: '2026-12-07', to: '2026-12-08' }, w.access);
    const first = conversions(() => view(snap, w.mum, windowOf(9_500), w.access));
    expect(first.value.cutShort.length).toBeGreaterThan(0);
    // Everything is drawn once: a fresh allowance for the second group would have walked another 50,000.
    expect(first.count).toBeLessThanOrEqual(COPY_WALK_ALLOWANCE + 16 * 160);
  }, 300_000);
});
