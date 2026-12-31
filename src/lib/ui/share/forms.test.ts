import { render } from 'svelte/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Device, editEntry, editProject, editTodo, ENTRY, hand, idOf, newEntry, newProject, newTodo, OTHER, reads, remove, snapOf, sync, tiers, TODO, twoAdults, PROJECT } from '../../../../test/fixtures/two-adults';
import type { DraftBody } from '../../app/drafts';
import type { ProfileSession } from '../../app/runtime';
import { insecureSeededRng } from '../../core/ports';
import { entryDetail, todoById } from '../../views';
import { currentTier } from '../log/requests';
import { tierOf } from '../plan/requests';
import { asked, dialog, flat, joins, press, saying } from './share-harness';
import { at, sessionOf } from './share-shell';
import { question } from './asking.svelte';
import { shownItem, tierReaders } from './widening';

// Linking to a shared project, forms and drafts that were open while things changed, and quick add (spec 08 §4 "The question", 07 §2). Real sessions; the other adult's device and a child's are watched.

const old = vi.hoisted(() => ({ writes: false }));
vi.mock('../../core/pipeline/written-on', async (real) => { const now = await real<typeof import('../../core/pipeline/written-on')>(); return { ...now, writtenOn: (...a: Parameters<typeof now.writtenOn>) => (old.writes ? a[0] : now.writtenOn(...a)) }; });
vi.mock('../shell/shell.svelte', async () => ({ shell: (await import('./share-shell')).shellAt }));
vi.mock('../log/live.svelte', async () => { const { at } = await import('./share-shell'); return { liveSnapshot: () => ({ get value() { return at.device.f.snapshot(); } }) }; });
vi.mock('../log/browser', async (real) => ({ ...await real<object>(), logPlatform: () => ({ rng: insecureSeededRng('log') }) }));
const { PlanActions } = await import('../plan/actions.svelte');
const { EntryEditor, initFromDraft, storedEditInit } = await import('../log/editor.svelte');
type EntryEditor = InstanceType<typeof EntryEditor>;

const open: Awaited<ReturnType<typeof twoAdults>>[] = [];
afterEach(async () => { question.now?.answer({ kind: 'close' }); old.writes = false; for (const f of open.splice(0)) await f.close(); });
const NONE = { kind: 'none' as const }, LINE = 'Share this with Dad, Sam and Ada?', CHANGED = 'This changed while you were looking.', ADDED = 'Added on another of your devices since. Look before you share:';
const NEW = idOf(0xd7);

/** PROJECT is private with a to-do and an entry in it; OTHER is shared with the family. */
async function start() {
  const f = await twoAdults(); open.push(f); const phone = await f.open('phone'), laptop = await f.open('laptop'), dad = await f.open('dad'), child = await f.open('child');
  await newProject(phone, PROJECT, 'Garden', 'fine'); await newTodo(phone, TODO, 'Dig', 'SECRET notes', PROJECT); await newEntry(phone, ENTRY, 'Day one', 'SECRET day', [PROJECT]);
  await newProject(phone, OTHER, 'Shed', 'for all', true); await sync(f); at.device = phone;
  return { f, phone, laptop, dad, child };
}
type World = Awaited<ReturnType<typeof start>>;
const as04 = async (act: () => Promise<unknown>): Promise<void> => { old.writes = true; try { await act(); } finally { old.writes = false; } };
const session = (d: Device): ProfileSession => sessionOf(d) as unknown as ProfileSession;

// ---- the forms, as the screens open and save them ----
function todoForm(d: Device, id = TODO) {
  at.device = d;
  const row = todoById(snapOf(d), d.person, id, { nowSec: 1, tz: 'UTC' }, d.person)!, was = { title: row.title, notes: row.notes ?? '', projectId: row.projectId ?? '', deadline: NONE };
  const opened = { ...was, shown: shownItem(snapOf(d), d.person, id, 'todo') }, actions = new PlanActions();
  actions.itemForms.set(id, { row, ...was, kind: 'none', date: '', time: '', tz: undefined, opened });
  return { actions, save: (change: Partial<typeof was>) => { at.device = d; return actions.saveTodoForm(d.person, id, { ...was, ...change }, opened); } };
}
const entryFormOn = (d: Device, id = ENTRY): EntryEditor => { at.device = d; return new EntryEditor(session(d), storedEditInit(snapOf(d), d.person, id, d.person)!, d.person); };
const newForm = (d: Device, links: string[] = []): EntryEditor => { at.device = d; const e = new EntryEditor(session(d), { kind: 'new', id: NEW, owner: d.person, projectIds: links, linkedFrom: links }, d.person); e.title = 'Fresh'; e.text = 'SECRET fresh'; return e; };
/** Closed with "Finish later" and taken up again. */
const again = (d: Device, e: EntryEditor): EntryEditor => {
  const body: DraftBody = JSON.parse(JSON.stringify(e.draftBody())), init = initFromDraft(e.id, body)!;
  return new EntryEditor(session(d), e.kind === 'edit' ? { ...init, base: storedEditInit(snapOf(d), d.person, e.id, d.person)! } : init, d.person);
};
const given = (w: World, words = 'SECRET'): number[] => [reads(w.dad, words), reads(w.child, words)];
const links = (d: Device, id = ENTRY): string[] => [...entryDetail(snapOf(d), d.person, id, d.person)!.form.projectIds];
const linkOf = (d: Device): string | null => todoById(snapOf(d), d.person, TODO, { nowSec: 1, tz: 'UTC' }, d.person)?.projectId ?? null;

describe('linking a private to-do to a shared project', () => {
  it('asks, and "Share" gives it to everybody named', async () => {
    const w = await start(), { actions, save } = todoForm(w.phone), saved = save({ projectId: OTHER, notes: 'SECRET notes, more' }); await asked();
    expect(await dialog()).toBe(`${LINE} Keep it private Share`); await sync(w.f); expect(given(w)).toEqual([0, 0]);
    // A row drawn anew while the question is open still has its form.
    expect(actions.itemForms.has(TODO)).toBe(true);
    press('share'); expect([await saved, actions.error, actions.itemForms.has(TODO)]).toEqual([true, null, false]); await sync(w.f); expect([given(w), tierOf(snapOf(w.phone), w.f.mum, TODO, 'todo')]).toEqual([[1, 1], 'family']);
  });

  it('"Keep it private" saves the link and the rest, and leaves it private through later changes', async () => {
    const w = await start(), saved = todoForm(w.phone).save({ projectId: OTHER, notes: 'SECRET notes, more' }); await asked(); press('keep');
    expect(await saved).toBe(true); expect([tierOf(snapOf(w.phone), w.f.mum, TODO, 'todo'), linkOf(w.phone)]).toEqual(['private', OTHER]);
    expect(await todoForm(w.phone).save({ title: 'Dig deep' })).toBe(true); expect(question.now).toBeNull();
    await editTodo(w.phone, { notes: 'SECRET again' }); await sync(w.f); expect([given(w), tierOf(snapOf(w.laptop), w.f.mum, TODO, 'todo')]).toEqual([[0, 0], 'private']);
  });

  it('closing the question keeps the form and saves nothing', async () => {
    const w = await start(), { actions, save } = todoForm(w.phone), saved = save({ projectId: OTHER, title: 'typed' }); await asked(); press('close');
    expect([await saved, actions.error, actions.itemForms.get(TODO) !== undefined, linkOf(w.phone)]).toEqual([false, null, true, PROJECT]);
  });
});

describe('linking a private entry to a shared project', () => {
  it.each([['share', [1, 1], 'family'], ['keep', [0, 0], 'private']] as const)('asks, and "%s" does what it says', async (answer, reached, tier) => {
    const w = await start(), e = entryFormOn(w.phone); e.toggleProject(OTHER); e.text = 'SECRET day, more'; const saved = e.save(); await asked();
    expect(await dialog()).toBe(`${LINE} Keep it private Share`); await sync(w.f); expect(given(w)).toEqual([0, 0]);
    press(answer); expect([await saved, e.error]).toEqual([true, null]); await sync(w.f);
    expect([given(w), currentTier(snapOf(w.phone), w.f.mum, ENTRY), links(w.phone)]).toEqual([reached, tier, [PROJECT, OTHER]]);
    if (answer === 'keep') { const next = entryFormOn(w.phone); next.title = 'Day 1'; expect(await next.save()).toBe(true); await sync(w.f); expect([question.now, given(w)]).toEqual([null, [0, 0]]); }
  });

  it('closing the question leaves the editor as it was, with nothing saved', async () => {
    const w = await start(), e = entryFormOn(w.phone); e.toggleProject(OTHER); e.text = 'SECRET typed'; const saved = e.save(); await asked(); press('close');
    expect([await saved, e.error, e.text, e.projectIds, links(w.phone)]).toEqual([false, null, 'SECRET typed', [PROJECT, OTHER], [PROJECT]]);
  });

  it('asks for a shared project even when it is linked to one already and was kept private', async () => {
    const w = await start(); await newProject(w.phone, idOf(0x77), 'Roof', '', true); const e = entryFormOn(w.phone); e.toggleProject(OTHER); const first = e.save(); await asked(); press('keep'); await first;
    const next = entryFormOn(w.phone); next.toggleProject(idOf(0x77)); const saved = next.save(); await asked(); press('keep'); expect(await saved).toBe(true); await sync(w.f); expect(given(w)).toEqual([0, 0]);
  });
});

describe('what the person may not have seen on this device', () => {
  it('a change without the mark, made on another device after the last move, is shown in full', async () => {
    const w = await start(); await editProject(w.phone, { shared: true }); await editProject(w.phone, { shared: false }); await sync(w.f); await as04(() => editTodo(w.laptop, { notes: 'OLD notes' })); await sync(w.f);
    const saved = todoForm(w.phone).save({ projectId: OTHER }); await asked(); const words = await dialog();
    expect([words.includes(ADDED), words.includes('OLD notes'), given(w, 'OLD')]).toEqual([true, true, [0, 0]]); press('keep'); await saved; await sync(w.f); expect(given(w, 'OLD')).toEqual([0, 0]);
  });

  it('what arrives while a form is open is shown at its save', async () => {
    const w = await start(), e = entryFormOn(w.phone); e.toggleProject(OTHER); await editEntry(w.laptop, { text: 'LATE words' }); await hand(w.laptop, w.phone);
    const saved = e.save(); await asked(); const words = await dialog(); expect([words.includes(ADDED), words.includes('LATE words')]).toEqual([true, true]); press('close'); expect(await saved).toBe(false);
  });

  it('words that arrive while the question is open need a new press', async () => {
    const w = await start(), saved = todoForm(w.phone).save({ projectId: OTHER }); await asked(); const seen = saying().key;
    await editTodo(w.laptop, { title: 'LATE title' }); await hand(w.laptop, w.phone); press('share', seen); await asked();
    const words = await dialog(); expect([words.includes(CHANGED), words.includes('LATE title'), given(w, 'LATE')]).toEqual([true, true, [0, 0]]); press('keep'); expect(await saved).toBe(true); await sync(w.f); expect(given(w)).toEqual([0, 0]);
  });

  it('the readers too: somebody who joins while it is open is named before anything goes', async () => {
    const w = await start(), saved = todoForm(w.phone).save({ projectId: OTHER }); await asked(); const seen = saying().key; await joins(w.f, w.phone);
    press('share', seen); await asked(); expect(await dialog()).toContain('Share this with Dad, Gran, Sam and Ada? This changed'); press('close'); expect(await saved).toBe(false);
  });
});

describe('a form or a draft that was open while another device shared the item', () => {
  /** The laptop has the share before the person presses save. */
  async function sharedMeanwhile(w: World): Promise<void> { await editProject(w.phone, { shared: true }); await sync(w.f); expect(tiers(w.laptop)).toEqual({ entry: 'family', todo: 'family', project: 'family' }); }
  const typed = 'TYPED since', ALREADY = 'Dad, Sam and Ada can read this now. Save your changes for them too? Go back Save';

  it.each(['share', 'close'] as const)('an entry\'s edit ("%s")', async (answer) => {
    const w = await start(), e = entryFormOn(w.laptop); e.text = typed; await sharedMeanwhile(w); const saved = e.save(); await asked(); expect(await dialog()).toBe(ALREADY); await sync(w.f); expect(given(w, typed)).toEqual([0, 0]);
    press(answer); expect([await saved, e.error, e.text]).toEqual([answer === 'share', null, typed]); await sync(w.f); expect(given(w, typed)).toEqual(answer === 'share' ? [1, 1] : [0, 0]);
  });

  it.each(['share', 'close'] as const)('the draft of an entry\'s edit ("%s")', async (answer) => {
    const w = await start(), first = entryFormOn(w.laptop); first.text = typed; await sharedMeanwhile(w); const e = again(w.laptop, first), saved = e.save(); await asked(); expect(await dialog()).toBe(ALREADY);
    press(answer); expect([await saved, e.text]).toEqual([answer === 'share', typed]); await sync(w.f); expect(given(w, typed)).toEqual(answer === 'share' ? [1, 1] : [0, 0]);
  });

  it.each(['share', 'close'] as const)('a to-do\'s edit ("%s")', async (answer) => {
    const w = await start(), { actions, save } = todoForm(w.laptop); await sharedMeanwhile(w); const saved = save({ notes: typed }); await asked(); expect(await dialog()).toBe(ALREADY);
    press(answer); expect([await saved, actions.error, actions.itemForms.has(TODO)]).toEqual([answer === 'share', null, answer !== 'share']); await sync(w.f); expect(given(w, typed)).toEqual(answer === 'share' ? [1, 1] : [0, 0]);
  });

  it.each(['share', 'keep'] as const)('the draft of a new entry whose project was private when it was begun ("%s")', async (answer) => {
    const w = await start(), first = newForm(w.laptop, [PROJECT]); await sharedMeanwhile(w); const e = again(w.laptop, first), saved = e.save(); await asked();
    expect(await dialog()).toBe(`${LINE} Keep it private Share`); await sync(w.f); expect(given(w, 'SECRET fresh')).toEqual([0, 0]);
    press(answer); expect([await saved, e.text]).toEqual([answer === 'share', 'SECRET fresh']); await sync(w.f); expect(given(w, 'SECRET fresh')).toEqual(answer === 'share' ? [1, 1] : [0, 0]);
  });

  it('a draft from before readers were kept with it asks', async () => {
    const w = await start(), body: DraftBody = JSON.parse(JSON.stringify(newForm(w.phone, [OTHER]).draftBody())); delete (body.fields as Record<string, unknown>).shown;
    const saved = new EntryEditor(session(w.phone), initFromDraft(NEW, body)!, w.f.mum).save(); await asked(); expect(saying().heading).toBe(LINE); press('close'); expect(await saved).toBe(false);
  });

  it('an entry deleted elsewhere while the question is open: the editor says so and keeps the words', async () => {
    const w = await start(), e = entryFormOn(w.phone); e.toggleProject(OTHER); const saved = e.save(); await asked(); await remove(w.laptop); await hand(w.laptop, w.phone);
    expect(await dialog()).toBe(''); press('nobody'); expect([await saved, e.error === null, e.text]).toEqual([false, false, 'SECRET day']);
  });

  it('taken back meanwhile: the save asks nothing and gives nothing', async () => {
    const w = await start(); await editProject(w.phone, { shared: true }); await sync(w.f); const e = entryFormOn(w.laptop); e.text = typed; await editProject(w.phone, { shared: false }); await sync(w.f);
    expect(await e.save()).toBe(true); await sync(w.f); expect([question.now, given(w, typed)]).toEqual([null, [0, 0]]);
  });

  it('taken back and then saved with a link to a shared project: it asks, though the form was opened when they could read it', async () => {
    const w = await start(); await editProject(w.phone, { shared: true }); await sync(w.f); const e = entryFormOn(w.laptop); await editProject(w.phone, { shared: false }); await sync(w.f);
    e.toggleProject(OTHER); const saved = e.save(); await asked(); press('keep'); expect(await saved).toBe(true); expect(currentTier(snapOf(w.laptop), w.f.mum, ENTRY)).toBe('private');
  });
});

describe('in a child\'s own space', () => {
  it('nothing is asked, because the guardians always read it: not of a draft from before readers were kept, nor when a guardian joined while a form was open, the child\'s or a guardian\'s', async () => {
    const w = await start(), body: DraftBody = JSON.parse(JSON.stringify(newForm(w.child).draftBody())); delete (body.fields as Record<string, unknown>).shown;
    const ask = async (saved: Promise<boolean>): Promise<[boolean, boolean]> => { await Promise.race([saved, asked()]); const came = question.now !== null; if (came) press('close'); return [came, await saved]; };
    expect(await ask(new EntryEditor(session(w.child), initFromDraft(NEW, body)!, w.child.person).save())).toEqual([false, true]);
    await newTodo(w.child, TODO, 'Tidy', 'fine', ''); await sync(w.f); const e = entryFormOn(w.child, NEW), sam = w.child.person; e.text = 'More words';
    const row = todoById(snapOf(w.phone), sam, TODO, { nowSec: 1, tz: 'UTC' }, w.f.mum)!, was = { title: row.title, notes: 'fine', projectId: '', deadline: NONE }, opened = { ...was, shown: shownItem(snapOf(w.phone), sam, TODO, 'todo') };
    await joins(w.f, w.phone); await sync(w.f); expect(await ask(e.save())).toEqual([false, true]);
    at.device = w.phone; expect(await ask(new PlanActions().editTodo(sam, TODO, { ...was, notes: 'by Mum' }, opened))).toEqual([false, true]);
  });
});

describe('taking a project back while a private entry in it is linked to another shared project too', () => {
  it.each(['keep', 'share'] as const)('takes it back, asks nothing and gives nobody anything (links answered with "%s")', async (answer) => {
    const w = await start(); await editProject(w.phone, { shared: true }); await sync(w.f);
    // A new private entry, linked to both and kept private; or shared, and then it stays with those it was shared with.
    const id = idOf(0xe5); await newEntry(w.phone, id, 'About Dad', 'HIDDEN from Dad', []);
    const e = entryFormOn(w.phone, id); e.toggleProject(PROJECT); e.toggleProject(OTHER); const linking = e.save(); await asked(); press(answer); expect(await linking).toBe(true); await sync(w.f);
    const had = answer === 'share' ? [1, 1] : [0, 0]; expect(given(w, 'HIDDEN')).toEqual(had);
    const garden = { title: 'Garden', description: 'fine', deadline: NONE }, actions = new PlanActions(), opened = { ...garden, shared: true, shown: shownItem(snapOf(w.phone), w.f.mum, PROJECT, 'project') };
    const saved = actions.editProject(w.f.mum, PROJECT, garden, false, opened); await Promise.race([saved, asked()]); expect(question.now).toBeNull();
    expect([await saved, actions.error]).toEqual([true, null]); await sync(w.f); expect([tiers(w.phone), currentTier(snapOf(w.phone), w.f.mum, id)]).toEqual([{ entry: 'private', todo: 'private', project: 'private' }, answer === 'share' ? 'family' : 'private']); expect(given(w, 'HIDDEN')).toEqual(had);
  });
});

describe('something newly written', () => {
  it('a new entry in a shared project asks nothing: its page said who will read it', async () => {
    const w = await start(), e = newForm(w.phone); e.toggleProject(OTHER); expect(await e.save()).toBe(true); await sync(w.f); expect([question.now, given(w, 'SECRET fresh')]).toEqual([null, [1, 1]]);
  });

  it('nor when it is taken up from a draft with the same readers', async () => {
    const w = await start(), e = again(w.phone, newForm(w.phone, [OTHER])); expect(await e.save()).toBe(true); expect(question.now).toBeNull();
  });

  it.each(['share', 'keep'] as const)('a new entry whose private project is shared before the save asks ("%s")', async (answer) => {
    const w = await start(), e = newForm(w.laptop, [PROJECT]); await editProject(w.phone, { shared: true }); await sync(w.f); const saved = e.save(); await asked(); expect(await dialog()).toBe(`${LINE} Keep it private Share`);
    press(answer); expect(await saved).toBe(answer === 'share'); await sync(w.f); expect(given(w, 'SECRET fresh')).toEqual(answer === 'share' ? [1, 1] : [0, 0]);
  });

  it('quick add: nothing asked for the readers it named, and asked when somebody joined or the project was shared since', async () => {
    const w = await start(), actions = new PlanActions(), told = tierReaders(snapOf(w.phone), w.f.mum, 'family'), values = { title: 'SECRET quick', notes: '', projectId: OTHER, deadline: NONE };
    expect(await actions.addTodo(w.f.mum, values, told)).toBe(true); await sync(w.f); expect([question.now, given(w, 'SECRET quick')]).toEqual([null, [1, 1]]);
    await joins(w.f, w.phone); const joined = actions.addTodo(w.f.mum, { ...values, title: 'MORE' }, told); await asked(); expect(saying().heading).toBe('Share this with Gran?'); press('keep'); expect(await joined).toBe(false);
    const mine = tierReaders(snapOf(w.phone), w.f.mum, 'private'), since = actions.addTodo(w.f.mum, { ...values, title: 'MORE' }, mine); await asked(); press('close'); expect(await since).toBe(false); await sync(w.f); expect(given(w, 'MORE')).toEqual([0, 0]);
  });
});

describe('what the entry\'s page says beside its projects', () => {
  const page = async (e: EntryEditor, step: EntryEditor['step']): Promise<string> => { e.step = step; const { default: Screen } = await import('../log/EntryEditor.svelte'); return flat(render(Screen, { props: { editor: e, onsaved: () => {}, onlater: () => {}, ondiscarded: () => {} } }).body); };
  const READ = 'Dad, Sam and Ada can read this.', ONLY = 'Only you can read this.';
  it('names everybody for a new one in a shared project, and says "Only you can read this" of a private one, wherever it is linked', async () => {
    const w = await start(), e = newForm(w.phone), before = await page(e, 'write'); expect([before.includes(ONLY), before.includes(READ), (await page(e, 'done')).includes(READ)]).toEqual([true, false, false]);
    e.toggleProject(OTHER); for (const step of ['write', 'done'] as const) { const linked = await page(e, step); expect([linked.includes(ONLY), linked.includes(READ)]).toEqual([false, true]); }
    const kept = entryFormOn(w.phone); kept.toggleProject(OTHER); const saved = kept.save(); await asked(); press('keep'); await saved;
    const later = await page(entryFormOn(w.phone), 'write'); expect([later.includes(ONLY), later.includes(READ)]).toEqual([true, false]);
  });
});
