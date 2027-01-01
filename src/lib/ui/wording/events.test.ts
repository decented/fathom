import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { epochId, type FactContent, itemKey, readFactTags, type SaveRequest, type Snapshot, tierKey } from '../../core';
import { buildLedger } from '../../core/model/ledger';
import { buildModel } from '../../core/model/model';
import { insecureSeededRng } from '../../core/ports';
import { editCalendarRequest, eventSet, moveCalendarRequests, overrideCalendarRequest, type CalendarValues } from '../calendar/requests';

// The line and the view for a calendar event's other wording (spec 09 §3, 06 §3 "Left out"), from the history of an event that moved to another audience.

// A date says its year unless it is this one's.
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-10-01T12:00:00Z') }); });
afterEach(() => { vi.useRealTimers(); });

const at = vi.hoisted(() => ({ person: '', other: '', snap: null as unknown as () => unknown }));
vi.mock('../shell/shell.svelte', () => ({ shell: { get snap() { return { profile: { person: at.person, role: 'guardian' }, people: [{ pubkey: at.person, name: 'Rowan', colour: 'blue' }, { pubkey: at.other, name: 'Alex', colour: 'green' }], session: null, viewing: null }; }, editsHeld: false } }));
vi.mock('../log/live.svelte', () => ({ liveSnapshot: () => ({ get value() { return at.snap(); } }) }));
vi.mock('../plan/browser', () => ({ deviceClock: () => ({ nowSec: 1_800_000_000, tz: 'Europe/London' }) }));
const { default: WordingLine } = await import('./WordingLine.svelte');
const { default: OtherWording } = await import('./OtherWording.svelte');

const FIRST = 'a4'.repeat(16), SECOND = 'a6'.repeat(16), EVENT = 'e1'.repeat(16);
const values: CalendarValues = { summary: 'Swimming', description: '', location: '', start: { date: '2026-10-19' }, rrule: 'FREQ=DAILY;COUNT=5', participants: [], reminders: [], status: 'confirmed', audience: FIRST };

function world() {
  const s = scenario(); s.standardFamily(); const tiers = s.fx.vaults.mum.tiers, root = s.fx.vaults.mum.root, mum = s.fx.people.mum.pubkey, erased = new Set<string>();
  const audience = (tier: string) => tier === FIRST || tier === SECOND;
  const write = (device: 'mumPhone' | 'dadPhone', tier: string, content: Omit<FactContent, 'v' | 'l'>) => { tiers.audience = tier; const f = s.fact(device, 'mum', 'audience', content); delete (tiers as Record<string, string>).audience; return f.id; };
  /** What a device makes of what is held: with the keys of the audiences in `reads`, and without the facts in `without`. */
  const snap = (reads: readonly string[] = [FIRST, SECOND], without: (event: { id: string; tier: string }) => boolean = (e) => erased.has(e.id)): Snapshot => {
    tiers.audience = FIRST; const base = s.input(s.events.filter((e) => !without({ id: e.id, tier: readFactTags(e)!.tierId }))); delete (tiers as Record<string, string>).audience;
    const ledger = buildLedger({ ...base, keyFor: (tier: string, epoch: string) => (audience(tier) ? (reads.includes(tier) && epoch === epochId(1, root) ? tierKey(root, epoch, tier) : null) : base.keyFor(tier, epoch)),
      tierIndex: (tier: string) => (audience(tier) ? { vaultOwner: mum, tierName: 'audience' as const } : base.tierIndex(tier)) }), model = buildModel(ledger);
    const record = { ...ledger.record, vaults: ledger.record.vaults.map((v) => (v.pubkey === mum ? { ...v, tiers: { ...v.tiers, [`a:${FIRST}`]: FIRST, [`a:${SECOND}`]: SECOND } } : v)) };
    return { records: [record] as unknown as Snapshot['records'], ledger: Object.assign(Object.create(ledger) as typeof ledger, { record }), model, highWater: '0' };
  };
  const save = (reqs: readonly (SaveRequest | null)[]) => { if (reqs.length === 0 || reqs.includes(null)) throw new Error('nothing to save'); return (reqs as SaveRequest[]).map((r) => write('mumPhone', r.tierId!, r.content)); };
  const rng = insecureSeededRng('dates');
  /** The week after a move, on a device that reads both audiences. */
  const erase = () => { for (const id of snap().model.deleted) erased.add(id); };
  return { mum, dad: s.fx.people.dad.pubkey, sam: s.fx.people.sam.pubkey, write, snap, erase, save, change: (recurrenceId: string, summary: string) => overrideCalendarRequest(snap(), mum, mum, EVENT, recurrenceId, { summary }, rng), move: () => moveCalendarRequests(snap(), mum, mum, EVENT, { ...values, audience: SECOND }, rng) };
}

const flat = (body: string): string => body.replace(/<!--.*?-->/g, '').replace(/<[^>]*>/g, ' ').replace(/&#39;|&#x27;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();
const LINE = "There's other wording of this that isn't shown. See it", GUARDIANS = "The family's other guardians can see this list too.";
const as = (w: ReturnType<typeof world>, person: string, reads?: readonly string[]) => { at.person = person; at.other = person === w.mum ? w.dad : w.mum; at.snap = () => w.snap(reads); };
const line = () => flat(render(WordingLine, { props: { owner: ownerOf, item: EVENT, type: 'cal.event' as const } }).body);
const view = () => flat(render(OtherWording, { props: { owner: ownerOf, item: EVENT, type: 'cal.event' as const, onclose: () => undefined } }).body);
let ownerOf = '';

/** The event is made for the first audience, one device moves it, and then `after` is what another had written for the first one. */
function stayed(after: (w: ReturnType<typeof world>) => SaveRequest | null, device: 'mumPhone' | 'dadPhone' = 'mumPhone') {
  const w = world(); ownerOf = w.mum; w.save([{ vaultOwner: w.mum, tierName: 'audience', tierId: FIRST, content: { type: 'cal.event', item: EVENT, op: 'create', set: eventSet(values) } }]);
  const late = after(w)!; w.save(w.move()); w.write(device, late.tierId!, late.content);
  return w;
}
const edited = (change: Partial<CalendarValues>) => (w: ReturnType<typeof world>) => editCalendarRequest(w.snap(), w.mum, w.mum, EVENT, { ...values, ...change });

describe('an event\'s other wording', () => {
  it('has the line for every guardian, and none for a child or where nothing is left out', () => {
    const w = stayed(edited({ location: 'Pool' }));
    for (const who of [w.mum, w.dad]) { as(w, who); expect(line()).toBe(LINE); }
    as(w, w.sam); expect(line()).toBe('');
    const quiet = world(); ownerOf = quiet.mum; quiet.save([{ vaultOwner: quiet.mum, tierName: 'audience', tierId: FIRST, content: { type: 'cal.event', item: EVENT, op: 'create', set: eventSet(values) } }]); quiet.save(quiet.move());
    as(quiet, quiet.mum); expect(line()).toBe('');
  });

  it('shows each kind of piece in full, says the other guardians see it too, and names who else wrote', () => {
    const w = stayed(edited({ summary: 'Swimming gala', description: 'Bring a towel', location: 'Pool', start: { date: '2026-10-19', time: '17:00', tz: 'Europe/London' }, end: { date: '2026-10-19', time: '18:30', tz: 'Europe/Paris' }, rrule: 'FREQ=WEEKLY;BYDAY=MO;COUNT=3', participants: [world().mum], reminders: [60, 5], status: 'cancelled' }), 'dadPhone');
    as(w, w.mum); const words = view();
    expect(words).toContain(`These were written for this and aren't shown in it. ${GUARDIANS}`);
    for (const part of ['Event title Swimming gala', 'Description Bring a towel', 'Location Pool', 'Start date Monday 19 October, 5:00 pm', 'End date Monday 19 October, 6:30 pm (Europe/Paris)', 'Repeat Every week · Mon · Occurrences: 3', 'For Rowan', 'Reminders before the event 1 hour before, 5 minutes before', 'Status Cancelled', 'Written by Alex']) expect(words, part).toContain(part);
    expect(words).not.toMatch(/null|\{|Something else/);
  });

  it('says which date of a series a piece is for', () => {
    const w = stayed((x) => x.change('2026-10-20', 'Swimming, late'));
    as(w, w.mum); expect(view()).toMatch(/For Tuesday 20 October( 2026)? only/);
    expect(view()).toContain('Event title Swimming, late');
  });

  it('shows what was cleared', () => {
    const w = world(); ownerOf = w.mum; w.save([{ vaultOwner: w.mum, tierName: 'audience', tierId: FIRST, content: { type: 'cal.event', item: EVENT, op: 'create', set: eventSet({ ...values, location: 'Hall', reminders: [60] }) } }]);
    const late = editCalendarRequest(w.snap(), w.mum, w.mum, EVENT, { ...values, location: '', reminders: [], rrule: '' })!; w.save(moveCalendarRequests(w.snap(), w.mum, w.mum, EVENT, { ...values, location: 'Hall', reminders: [60], audience: SECOND }, insecureSeededRng('cleared'))); w.save([late]);
    as(w, w.mum); const words = view();
    for (const part of ['Location Removed', 'Reminders before the event No reminder', 'Repeat Does not repeat']) expect(words, part).toContain(part);
  });
});

describe('what the list says that others had of an event', () => {
  const GIVEN = 'Others were given this.', CANNOT = "This device can't tell whether others had it.", NOT = 'Nothing here shows that anyone else had exactly this.';
  /** The list as a family with one guardian sees it. `members`: whom the vault's settings list for each audience; without them this device can't tell. `before`: an earlier record that had the other guardian too. */
  function alone(members: Record<string, string[]> | null, before = false, w = stayed(edited({ location: 'Pool' }))): string {
    as(w, w.mum); const snap = w.snap;
    at.snap = () => {
      const s = snap(), record = { ...s.ledger.record, guardians: s.ledger.record.guardians.filter((g) => g.pubkey === w.mum) }, vault = record.vaults.find((v) => v.pubkey === w.mum)!, items = new Map(s.model.items);
      if (members) items.set(itemKey(w.mum, vault.vaultId, 'vault.config'), { vaultOwner: w.mum, item: vault.vaultId, type: 'vault.config', result: { state: { tombstoned: false, factIds: [], fields: { vault: vault.vaultId, tiers: Object.fromEntries(Object.entries(members).map(([id, list]) => [id, { name: `a:${id}`, members: list }])) } } } } as never);
      return { ...s, records: [...(before ? [s.ledger.record] : []), record] as unknown as Snapshot['records'], model: { ...s.model, items }, ledger: Object.assign(Object.create(s.ledger) as typeof s.ledger, { record }) };
    };
    return view();
  }
  const only = (words: string, said: string): void => { for (const x of [GIVEN, CANNOT, NOT]) if (x === said) expect(words).toContain(x); else expect(words).not.toContain(x); };

  it('with another guardian, or with a child in that audience, that they were given it', () => {
    const w = stayed(edited({ location: 'Pool' })); as(w, w.mum); only(view(), GIVEN); as(w, w.dad); only(view(), GIVEN);
    only(alone({ [FIRST]: [w.mum, w.sam], [SECOND]: [w.mum] }), GIVEN);
  });
  it('in a family with one guardian, not that others had what only that guardian could read', () => {
    const { mum, sam } = world(); only(alone({ [FIRST]: [mum], [SECOND]: [mum, sam] }), NOT);
    // The same for a date that stayed behind when the series moved.
    only(alone({ [FIRST]: [mum], [SECOND]: [mum, sam] }, false, stayed((x) => x.change('2026-10-21', 'Swimming, no lift'))), NOT);
  });
  it('that this device can\'t tell, where it doesn\'t know who was in that audience, or another guardian has left since', () => {
    const { mum } = world(); only(alone(null), CANNOT); only(alone({ [SECOND]: [mum] }), CANNOT); only(alone({ [FIRST]: [mum], [SECOND]: [mum] }, true), CANNOT);
  });
});

it('the line stands at the foot of the event\'s page and of the form that changes it, and is loaded there', () => {
  const source = (file: string): string => readFileSync(new URL(file, import.meta.url), 'utf8');
  for (const file of ['../calendar/CalendarDetail.svelte', '../calendar/CalendarEditor.svelte']) {
    expect(source(file)).toMatch(/\{#await import\('\.\.\/wording\/WordingLine\.svelte'\) then wording\}\s*<wording\.default [^>]*type="cal\.event" \/>/);
    expect(source(file)).not.toContain('import WordingLine');
  }
});

it('an event taken out of a named calendar, however that was written, is said to be in the family\'s', () => {
  const w = world(); ownerOf = w.mum; const put = (tier: string, op: 'create' | 'edit', set: Record<string, unknown>) => w.write('mumPhone', tier, { type: 'cal.event', item: EVENT, op, set });
  put(FIRST, 'create', eventSet({ ...values, calendar: 'c1'.repeat(16) })); w.save(w.move()); put(SECOND, 'edit', { calendar: 'c1'.repeat(16) }); put(FIRST, 'edit', { calendar: null });
  as(w, w.mum); expect(view()).toContain('Calendar Family');
});
