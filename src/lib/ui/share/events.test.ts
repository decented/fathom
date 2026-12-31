import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { signDeterministic } from '../../../../test/deterministic-sign';
import { type Device, hand, reads, snapOf, sync, twoAdults, write } from '../../../../test/fixtures/two-adults';
import { audienceRecordContent } from '../../app/calendar-audience';
import { familyFact, vaultConfigFact } from '../../app/records';
import { itemKey, tierKey, utf8 } from '../../core';
import { insecureSeededRng } from '../../core/ports';
import { epochIndexName, epochKeyName } from '../../core/keys/keyring';
import { epochId, rootFingerprint } from '../../core/keys/vault';
import { blankCalendarForm } from '../calendar/form';
import { calendarDraftId, readCalendarDraft } from '../calendar/draft';
import { createNamedCalendar, changeCalendarAudience } from '../calendar/named';
import { type CalendarValues, createCalendarRequest, editCalendarRequest, eventTier, moveCalendarRequests, overrideCalendarRequest } from '../calendar/requests';
import { ask, question } from './asking.svelte';
import { audienceChildren, AudiencePress, calendarLook, eventLook, shownAtOpening } from './audience';
import { asked, dialog, joins, press, saying } from './share-harness';
import { at } from './share-shell';

// An event that goes to an audience with someone new, and a named calendar whose readers change (spec 09 §3, §14; 08 §4 "The question"). Real sessions: the other guardian reads every audience, the child only the one
// they are in. The repository has no DOM test environment, so the form's two steps, the audience and then the event, are made here as the editor makes them, and that it does is read from its source.

vi.mock('../shell/shell.svelte', async () => ({ shell: (await import('./share-shell')).shellAt }));
vi.mock('../log/live.svelte', async () => { const { at } = await import('./share-shell'); return { liveSnapshot: () => ({ get value() { return at.device.f.snapshot(); } }) }; });

const open: Awaited<ReturnType<typeof twoAdults>>[] = [];
afterEach(async () => { question.now?.answer({ kind: 'close' }); for (const f of open.splice(0)) await f.close(); });
const GUARDIANS = 'a4'.repeat(16), WITH_SAM = 'a6'.repeat(16), EVENT = 'e1'.repeat(16), CALENDAR = 'e2'.repeat(16), CHANGED = 'This changed while you were looking.', GRAN = 'Gran can read this now. Save your changes for them too?';
const values = (audience: string, change: Partial<CalendarValues> = {}): CalendarValues => ({ summary: 'SECRET party', description: '', location: '', start: { date: '2026-10-19' }, rrule: 'FREQ=DAILY;COUNT=5', participants: [], reminders: [], status: 'confirmed', audience, ...change });

/** The managing guardian has an audience of the guardians alone and one with Sam, and a series for the first with one date changed. */
async function start() {
  const f = await twoAdults(); open.push(f); const phone = await f.open('phone'), laptop = await f.open('laptop'), dad = await f.open('dad'), child = await f.open('child'), sam = child.person, { mum } = f;
  const { recordEvents, people, vaults } = f.sc.fx, root = vaults.mum.root, made = [...recordEvents];
  for (const tier of [GUARDIANS, WITH_SAM]) { const prev = made.at(-1)!; made.push(signDeterministic({ kind: 4464, tags: [], created_at: prev.created_at + 1, content: audienceRecordContent(prev, mum, tier) }, people.mum.key.secretKey)); }
  await write(phone, made.map(familyFact));
  const vault = snapOf(phone).records.at(-1)!.vaults.find((v) => v.pubkey === mum)!;
  await write(phone, [vaultConfigFact(vault, { [`a:${GUARDIANS}`]: [mum, f.dad], [`a:${WITH_SAM}`]: [mum, f.dad, sam] }, rootFingerprint(root), '2026-01-01T00:00:00Z')]);
  for (const [d, tiers] of [[phone, [GUARDIANS, WITH_SAM]], [laptop, [GUARDIANS, WITH_SAM]], [dad, [GUARDIANS, WITH_SAM]], [child, [WITH_SAM]]] as const) {
    for (const tier of tiers) {
      (d.reads as Set<string>).add(tier); if (d.person === mum) continue;
      const epoch = epochId(1, root); await d.keyStore.put(epochKeyName(tier, epoch), tierKey(root, epoch, tier)); await d.keyStore.put(epochIndexName(tier), utf8(JSON.stringify([epoch])));
    }
  }
  await sync(f); for (const d of [laptop, dad, child]) await d.reopen();
  await write(phone, [createCalendarRequest(snapOf(phone), mum, EVENT, values(GUARDIANS))]);
  await write(phone, [overrideCalendarRequest(snapOf(phone), mum, mum, EVENT, '2026-10-21', { summary: 'SECRET cake' }, insecureSeededRng('date'))]); await sync(f);
  expect([reads(dad, 'SECRET'), reads(child, 'SECRET'), audienceChildren(snapOf(phone), mum, WITH_SAM)]).toEqual([2, 0, [sam]]); at.device = phone;
  return { f, phone, laptop, dad, child, sam, mum };
}
type World = Awaited<ReturnType<typeof start>>;

/** The event's form as the editor opens and saves it. `register` stands for the wait between its two steps. */
function form(w: World, d: Device, options: { told?: readonly string[]; register?: () => Promise<void> } = {}) {
  at.device = d;
  const snap = snapOf(d), guards = () => [...snap.model.items.values()].filter((m) => m.vaultOwner === w.mum && (m.item === EVENT || m.result.state?.fields.event_id === EVENT)).map((m) => ({ vaultOwner: w.mum, item: m.item, type: m.type, factIds: m.result.state?.factIds ?? null }));
  const base = guards(), told = options.told ?? shownAtOpening(snap, w.mum, eventTier(snap, w.mum, EVENT));
  return async (children: readonly string[], change: Partial<CalendarValues> = {}): Promise<boolean | string> => {
    const save = new AudiencePress(() => d.f.snapshot(), (s) => eventLook(s, { viewer: d.person, owner: w.mum, item: EVENT, editing: true, scope: 'series', children, told }));
    save.begin(); if (!(await save.allows())) return false;
    await options.register?.();
    const now = await save.allows(); if (!now) return false;
    const tier = children.length > 0 ? WITH_SAM : GUARDIANS, next = values(tier, change), edit = editCalendarRequest(now, d.person, w.mum, EVENT, next);
    const requests = tier === eventTier(now, w.mum, EVENT) ? (edit ? [edit] : []) : moveCalendarRequests(now, d.person, w.mum, EVENT, next, insecureSeededRng('move'));
    const r = await d.f.saveMany(requests, { expectedRecord: now.ledger.record.eventId, expectedItems: base });
    return r.ok || r.detail || r.reason;
  };
}

describe('an event for someone new', () => {
  it('asks with the child\'s name and what goes along, and "Share" gives it to them', async () => {
    const w = await start(), saved = form(w, w.phone)([w.sam]); await asked();
    expect(await dialog()).toBe('Share this with Sam? 1 other thing goes too. See it SECRET cake · For Wednesday, 21 October 2026 only Go back Share'); await sync(w.f); expect(reads(w.child, 'SECRET')).toBe(0);
    press('share'); expect(await saved).toBe(true); await sync(w.f); expect([reads(w.child, 'SECRET party'), reads(w.child, 'SECRET cake')]).toEqual([1, 1]);
  });

  it('shows in full a changed date that another guardian, or another of the person\'s devices, wrote last, before it goes to a child', async () => {
    const w = await start(), date = (d: Device, day: string, patch: Record<string, unknown>, seed: string) => write(d, [overrideCalendarRequest(snapOf(d), d.person, w.mum, EVENT, day, patch, insecureSeededRng(seed))]);
    // The series' form shows the series alone, so none of this is on the screen of the person who adds the child.
    await date(w.dad, '2026-10-22', { description: 'HIDDEN: the surprise is at five', status: 'cancelled' }, 'dad'); await sync(w.f); const mine = form(w, w.phone)([w.sam]); await asked();
    const DAD = /Written by Dad\. Look before you share: For Thursday, 22 October 2026 only [^?]* 2023 Description HIDDEN: the surprise is at five Status Cancelled 1 other thing goes too\. See it SECRET cake · For Wednesday, 21 October 2026 only /;
    expect(await dialog()).toMatch(DAD); await sync(w.f); expect(reads(w.child, 'HIDDEN')).toBe(0);
    // A press for words that have changed since doesn't count.
    const seen = saying().key; await date(w.dad, '2026-10-22', { description: 'HIDDEN: at six' }, 'dad'); await hand(w.dad, w.phone); press('share', seen); await asked(); expect(await dialog()).toContain('HIDDEN: at six'); press('close'); expect(await mine).toBe(false);
    // Changed again on this device: the person has it from here. On another of the person's: it is shown, under its own line.
    await date(w.phone, '2026-10-22', { description: 'SEEN here' }, 'phone'); await date(w.laptop, '2026-10-21', { location: 'LAPTOP pool' }, 'laptop'); await sync(w.f); const again = form(w, w.phone)([w.sam]); await asked();
    const words = await dialog(); expect(words).toMatch(/^Share this with Sam\? Added on another of your devices since\. Look before you share: SECRET cake · For Wednesday, 21 October 2026 only [^?]* 2023 Event title SECRET cake Location LAPTOP pool 1 other thing goes too\. See it /); expect(words).not.toContain('SEEN here'); expect(words).not.toContain('Written by');
    press('share'); expect(await again).toBe(true); await sync(w.f); expect([reads(w.child, 'LAPTOP pool'), reads(w.child, 'SEEN here')]).toEqual([1, 1]);
  });

  it.each(['keep', 'close'] as const)('"Go back" and closing ("%s") leave the form with nothing written', async (answer) => {
    const w = await start(), before = snapOf(w.phone).ledger.facts.size, saved = form(w, w.phone)([w.sam]); await asked(); press(answer);
    expect([await saved, snapOf(w.phone).ledger.facts.size - before]).toEqual([false, 0]); await sync(w.f); expect(reads(w.child, 'SECRET')).toBe(0);
  });

  it('one press holds through the wait for the audience, and not when somebody joins meanwhile', async () => {
    const w = await start(); let waited = 0;
    const plain = form(w, w.phone, { register: async () => { waited++; } })([w.sam]); await asked(); press('share'); expect([await plain, waited, question.now]).toEqual([true, 1, null]);
    const v = await start(), saved = form(v, v.phone, { register: () => joins(v.f, v.phone) })([v.sam]); await asked(); expect(saying().heading).toBe('Share this with Sam?'); press('share'); await asked();
    expect((await dialog()).startsWith(`Share this with Gran and Sam? ${CHANGED}`)).toBe(true); await sync(v.f); expect(reads(v.child, 'SECRET')).toBe(0); press('close'); expect(await saved).toBe(false);
  });

  it('says so when the event changes while it is open, and the save of the old form is refused', async () => {
    const w = await start(), saved = form(w, w.phone)([w.sam]); await asked(); const seen = saying().key;
    await write(w.laptop, [editCalendarRequest(snapOf(w.laptop), w.mum, w.mum, EVENT, values(GUARDIANS, { description: 'SECRET late' }))]); await hand(w.laptop, w.phone);
    press('share', seen); await asked(); expect(await dialog()).toContain(CHANGED); press('share'); expect(await saved).toBe('stale-item'); await sync(w.f); expect(reads(w.child, 'SECRET')).toBe(0);
  });

  it('counts only the changed dates that go: none that another device left in another audience, and none when the event stays in its own', async () => {
    const w = await start(); await write(w.phone, [{ vaultOwner: w.mum, tierName: 'audience', tierId: WITH_SAM, content: { type: 'cal.override', item: 'e3'.repeat(16), op: 'create', set: { event_id: EVENT, recurrence_id: '2026-10-22', summary: 'left behind' } } }]);
    const saved = form(w, w.phone)([w.sam]); await asked(); expect(saying().others.map((o) => o.title)).toEqual(['SECRET cake · For Wednesday, 21 October 2026 only']); press('close'); await saved;
    const again = form(w, w.phone); await joins(w.f, w.phone); const other = again([], { summary: 'SECRET other' }); await asked(); expect([saying().heading, saying().others]).toEqual([GRAN, []]); press('close'); await other;
  });

  it('names nobody who isn\'t in the family, and a question with no name to give is never shown', async () => {
    const w = await start(), snap = snapOf(w.phone), gone = 'cd'.repeat(32), look = (children: string[]) => eventLook(snap, { viewer: w.mum, owner: w.mum, item: EVENT, editing: true, scope: 'series', children, told: shownAtOpening(snap, w.mum, GUARDIANS) });
    expect(look([gone])).toBeNull(); expect(look([gone, w.sam])?.widening.readers).toEqual([w.sam]);
    const made = ask({ look: () => ({ widening: { readers: [gone], items: [{ vaultOwner: w.mum, item: EVENT, type: 'cal.event', factIds: [] }] }, requests: [] }), changed: false }); await asked(); expect(await dialog()).toBe(''); press('close'); expect(await made).toEqual({ kind: 'close' });
    expect(readFileSync(new URL('./ShareQuestion.svelte', import.meta.url), 'utf8')).toMatch(/else if \(now && look === null\) asking\.answer\(\{ kind: 'nobody' \}\);\n\s*else if \(asked\?\.names === ''\) asking\.answer\(\{ kind: 'close' \}\);/);
  });

  it('an answer holds for its own press of Save, not for the next one', async () => {
    const w = await start(), look = (s: ReturnType<typeof snapOf>) => eventLook(s, { viewer: w.mum, owner: w.mum, item: EVENT, editing: true, scope: 'series', children: [w.sam], told: shownAtOpening(s, w.mum, GUARDIANS) }), save = new AudiencePress(() => w.phone.f.snapshot(), look);
    save.begin(); const first = save.allows(); await asked(); press('share'); expect(await first).not.toBeNull(); expect(await save.allows()).not.toBeNull(); expect(question.now).toBeNull();
    save.begin(); const next = save.allows(); await asked(); press('close'); expect(await next).toBeNull();
  });

  it('asks nothing when its readers stay the same, and asks when a guardian joined since the form was opened, on either guardian\'s device', async () => {
    const w = await start(); expect(await form(w, w.phone)([], { summary: 'SECRET feast' })).toBe(true); await sync(w.f); expect([question.now, reads(w.child, 'SECRET')]).toEqual([null, 0]);
    const mine = form(w, w.phone), theirs = form(w, w.dad); await joins(w.f, w.phone); await sync(w.f);
    for (const [d, save] of [[w.phone, mine], [w.dad, theirs]] as const) { at.device = d; const saved = save([], { summary: 'SECRET other' }); await asked(); expect(await dialog()).toBe(`${GRAN} Go back Save`); press('close'); expect(await saved).toBe(false); }
  });

  it('a draft keeps who could read the event, and one from before that was kept asks', async () => {
    const w = await start(), snap = snapOf(w.phone), blank = blankCalendarForm('2026-10-19', 'UTC'), body = (readers?: unknown) => ({ kind: 'calendar-edit', owner: w.mum, media: [], fields: { item: EVENT, form: blank, scope: 'series', nextId: 'e9'.repeat(16),
      base: [{ vaultOwner: w.mum, item: EVENT, type: 'cal.event', factIds: [...snap.model.items.get(itemKey(w.mum, EVENT, 'cal.event'))!.result.state!.factIds] }], related: [{ vaultOwner: w.mum, type: 'cal.override', field: 'event_id', value: EVENT, items: [] }], ...(readers === undefined ? {} : { readers }) } });
    const back = (readers?: unknown) => readCalendarDraft(body(readers) as never, { owner: w.mum, item: EVENT, scope: 'series' })!.readers;
    expect(calendarDraftId(w.mum, EVENT)).toHaveLength(32); expect([back([w.mum, w.f.dad]), back(), back('all'), back(['x'])]).toEqual([[w.mum, w.f.dad], [], [], []]);
    const saved = form(w, w.phone, { told: back() })([], { summary: 'SECRET other' }); await asked(); expect(saying().heading).toBe('Dad can read this now. Save your changes for them too?'); press('close'); expect(await saved).toBe(false);
  });
});

describe('who a save of the form gives something new', () => {
  it('an event that exists: the children it gets; a new one: nobody whom its form named; a part of a series, or another guardian\'s event: no child', async () => {
    const w = await start(), snap = snapOf(w.phone), told = shownAtOpening(snap, w.mum, null), at = { viewer: w.mum, owner: w.mum, item: EVENT, editing: true, scope: 'series' as const, children: [w.sam], told };
    const readers = (change: Partial<Parameters<typeof eventLook>[1]>) => eventLook(snap, { ...at, ...change })?.widening.readers ?? null;
    expect(told).toEqual([w.mum, w.f.dad]); expect(readers({})).toEqual([w.sam]); expect(readers({ told: shownAtOpening(snap, w.mum, WITH_SAM) })).toBeNull();
    expect([readers({ editing: false }), readers({ editing: false, told: [] })]).toEqual([null, [w.f.dad]]);
    expect([readers({ scope: 'occurrence' }), readers({ scope: 'following' }), readers({ viewer: w.f.dad })]).toEqual([null, null, null]);
  });
});

describe('a named calendar\'s readers', () => {
  it.each(['share', 'close'] as const)('asks before its name goes to someone new ("%s")', async (answer) => {
    const w = await start(), d = w.phone, made = createNamedCalendar(snapOf(d), w.mum, CALENDAR, { name: 'SECRET plans', audience: GUARDIANS }); if (!made.ok) throw new Error(made.reason); expect((await d.f.saveMany(made.write.requests, made.write.guards)).ok).toBe(true); await sync(w.f);
    const told = shownAtOpening(snapOf(d), w.mum, GUARDIANS), save = new AudiencePress(() => d.f.snapshot(), (s) => calendarLook(s, { viewer: w.mum, item: CALENDAR, children: [w.sam], told })), allowed = save.allows(); await asked();
    expect(await dialog()).toBe('Share this with Sam? Go back Share'); press(answer); const snap = await allowed; expect(snap !== null).toBe(answer === 'share');
    if (snap) { const next = changeCalendarAudience(snap, w.mum, CALENDAR, WITH_SAM, insecureSeededRng('calendar')); if (!next.ok) throw new Error(next.reason); expect((await d.f.saveMany(next.write.requests, next.write.guards)).ok).toBe(true); }
    await sync(w.f); expect(reads(w.child, 'SECRET plans')).toBe(answer === 'share' ? 1 : 0);
    // Somebody who joined after the form was opened reads every one of the guardians' calendars by now.
    await joins(w.f, d); const late = new AudiencePress(() => d.f.snapshot(), (s) => calendarLook(s, { viewer: w.mum, item: CALENDAR, children: answer === 'share' ? [w.sam] : [], told: answer === 'share' ? [...told, w.sam] : told })).allows(); await asked(); expect(await dialog()).toBe(`${GRAN} Go back Save`); press('close'); expect(await late).toBeNull();
  });
});

describe('where the screens ask', () => {
  const read = (file: string): string => readFileSync(new URL(file, import.meta.url), 'utf8');
  it('the event\'s form asks before it registers an audience, and again, for the same press, before every save', () => {
    const editor = read('../calendar/CalendarEditor.svelte'), save = editor.slice(editor.indexOf('async function save()'), editor.indexOf('async function commit(')), commit = editor.slice(editor.indexOf('async function commit('), editor.indexOf('async function retryDraft('));
    expect(save.indexOf('consent.begin();')).toBeGreaterThan(0); expect(save.indexOf('await allowed()')).toBeGreaterThan(save.indexOf('consent.begin();')); expect(save.indexOf('await allowed()')).toBeLessThan(save.indexOf('familyHost.beginAudience('));
    expect(commit).toMatch(/const snap = await allowed\(\);\n\s*if \(!snap/); expect(commit).not.toContain('snapshot()'); expect(commit.indexOf('await allowed()')).toBeLessThan(commit.indexOf('.saveMany('));
    // Who the form showed: at its opening, and from the draft when it is taken up again.
    expect(editor).toContain('eventLook(snap, { viewer, owner, item: id, editing, scope, children: form.children, told })');
    expect(editor).toContain('told = shownAtOpening(snap, owner, null);'); expect(editor).toContain('told = shownAtOpening(snap, owner, originalTier);'); expect(editor).toContain('told = restored.readers;'); expect(editor).toContain('nextId, readers: told }');
    expect(editor.match(/\btold = /g)).toHaveLength(3);
  });
  it('Settings asks before it registers an audience for a calendar that exists, and again before the save', () => {
    const section = read('../settings/CalendarsSection.svelte'), first = section.slice(section.indexOf('async function withAudience('), section.indexOf('const intent = waiting;')), last = section.slice(section.indexOf('async function commit('), section.indexOf('async function withAudience('));
    expect(first.indexOf('await intent.press.allows()')).toBeGreaterThan(0); expect(first.indexOf('await intent.press.allows()')).toBeLessThan(first.indexOf('familyHost.beginAudience('));
    expect(last.indexOf('await intent.press.allows()')).toBeGreaterThan(0); expect(last.indexOf('await intent.press.allows()')).toBeLessThan(last.indexOf('write(changeCalendarAudience('));
    expect(section).toContain('calendarLook(s, { viewer, item: id, children, told })'); expect(section).toContain('told: snap ? shownAtOpening(snap, viewer, calendar.audience) : []');
  });
});
