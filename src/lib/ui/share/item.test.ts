import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render } from 'svelte/server';
import { type Device, editEntry, editProject, editTodo, ENTRY, hand, idOf, isDone, newEntry, newProject, newTodo, OTHER, others, PROJECT, reads, remove, snapOf, write, sync, tick, tiers, TODO, twoAdults } from '../../../../test/fixtures/two-adults';
import { stillShared } from '../../core/model/still-shared';
import { insecureSeededRng } from '../../core/ports';
import { wasShared } from '../log/writing-audience';
import { projects, todoById } from '../../views';
import type { TodoForm } from '../plan/actions.svelte';
import { stopSharingRequests } from '../plan/stop-sharing';
import { question } from './asking.svelte';
import { t } from '../t';
import { asked, dialog, flat, joins, press, saying } from './share-harness';
import { at } from './share-shell';
import { shownItem } from './widening';

// One private entry or to-do of a project that is shared (spec 08 §4 "Private things in a shared project"): no edit gives it to the others, its page says who can read it, and one press, answered by name, gives it to
// them. Real sessions; the other adult's device and a child's are watched.

const old = vi.hoisted(() => ({ writes: false }));
vi.mock('../../core/pipeline/written-on', async (real) => { const now = await real<typeof import('../../core/pipeline/written-on')>(); return { ...now, writtenOn: (...a: Parameters<typeof now.writtenOn>) => (old.writes ? a[0] : now.writtenOn(...a)) }; });
vi.mock('../shell/shell.svelte', async () => ({ shell: (await import('./share-shell')).shellAt }));
vi.mock('../log/live.svelte', async () => { const { at } = await import('./share-shell'); return { liveSnapshot: () => ({ get value() { return at.device.f.snapshot(); } }) }; });
vi.mock('$app/navigation', () => ({ goto: () => undefined }));
vi.mock('$app/state', () => ({ page: { url: new URL('http://localhost/plan/project/x'), params: {} } }));
vi.mock('../plan/clock.svelte', () => ({ liveClock: () => ({ value: { nowSec: 1_700_000_000, tz: 'UTC' } }) }));
vi.mock('../log/browser', async (real) => ({ ...await real<object>(), logPlatform: () => ({ rng: insecureSeededRng('log') }) }));
const { PlanActions } = await import('../plan/actions.svelte');
const { shareKept } = await import('./kept');
const { default: KeptPrivate } = await import('./KeptPrivate.svelte');
const { default: TodoItem } = await import('../plan/TodoItem.svelte');
const { default: ProjectView } = await import('../plan/ProjectView.svelte');

const open: Awaited<ReturnType<typeof twoAdults>>[] = [];
afterEach(async () => { question.now?.answer({ kind: 'close' }); old.writes = false; at.readOnly = false; for (const f of open.splice(0)) await f.close(); });
const BUTTON = 'Share it with Dad, Sam and Ada', ONLY = 'Only you can read this.', LINE = 'Share this with Dad, Sam and Ada?', CHANGED = 'This changed while you were looking.', ADDED = 'Added on another of your devices since. Look before you share:';

/** The phone shared the project while the laptop, which had written more, wrote an entry and a to-do in it: they stay with the person. */
async function start() {
  const f = await twoAdults(); open.push(f); const phone = await f.open('phone'), laptop = await f.open('laptop'), dad = await f.open('dad'), child = await f.open('child');
  await newProject(phone, PROJECT, 'Garden', 'fine'); await sync(f); await others(laptop, 5);
  await newTodo(laptop, TODO, 'SECRET errand', 'SECRET notes', PROJECT); await tick(laptop); await newEntry(laptop, ENTRY, 'Day one', 'SECRET day', [PROJECT]);
  await editProject(phone, { shared: true }); await sync(f); at.device = phone;
  expect([tiers(phone), reads(dad, 'SECRET'), reads(child, 'SECRET'), reads(dad, 'fine')]).toEqual([{ entry: 'private', todo: 'private', project: 'family' }, 0, 0, 1]);
  return { f, phone, laptop, dad, child };
}
const THINGS = [['todo', TODO], ['entry', ENTRY]] as const;
const part = (d: Device, type: 'todo' | 'entry', item: string, line = true): string => { at.device = d; return flat(render(KeptPrivate, { props: { item, type, line } }).body); };
const sharing = (d: Device, type: 'todo' | 'entry', item: string) => { at.device = d; const actions = new PlanActions(); return { actions, saved: shareKept(actions, d.person, item, type, shownItem(snapOf(d), d.person, item, type)) }; };

describe('a private thing in a shared project', () => {
  it.each(THINGS)('%s: its page says that only the person can read it, and has the button with everybody\'s name', async (type, item) => {
    const w = await start(); expect(part(w.phone, type, item)).toBe(`${ONLY} ${BUTTON}`); expect(part(w.phone, type, item, false)).toBe(BUTTON);
    // On nobody else's page, not while nothing can be saved, and not for what isn't in a shared project.
    expect(part(w.dad, type, item)).toBe(''); at.readOnly = true; expect(part(w.phone, type, item)).toBe(ONLY); at.readOnly = false;
    await editProject(w.phone, { shared: false }); expect(part(w.phone, type, item)).toBe('');
  });

  it('stands on an entry\'s page, on a to-do\'s, and in a to-do\'s opened row', () => {
    const read = (path: string): string => readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), 'utf8');
    expect(read('log/EntryDetail.svelte')).toMatch(/\{#if live\.value && owner === viewer\}\s*<WritingReaders[^>]*kept \/>\s*\{#if shell\.snap\.profile\?\.role !== 'child'\}<KeptPrivate item=\{id\} type="entry" \/>/);
    expect(read('plan/TodoItem.svelte')).toMatch(/\{#if editing \|\| ownPage\}\s*\{#if row\.owner === shell\.snap\.profile\?\.person\}<KeptPrivate item=\{row\.id\} type="todo" line offered=\{!changed\} /);
  });

  it('is not marked "Only you" while a version of it is still shared, and is marked once that sharing has ended', async () => {
    const f = await twoAdults(); open.push(f); const phone = await f.open('phone'), laptop = await f.open('laptop'), tablet = await f.open('tablet'), page = (): string => { at.device = phone; return flat(render(ProjectView, { props: { id: PROJECT } }).body); };
    await newProject(phone, PROJECT, 'Garden', 'fine'); await sync(f);
    // The tablet gets no further than the project. The laptop shares it, with what is in it, while the phone, which hasn't seen that, shares it and takes it back.
    await newTodo(phone, TODO, 'Dig', 'fine', PROJECT); await newEntry(phone, ENTRY, 'Day one', 'fine', [PROJECT]); await hand(phone, laptop);
    await editProject(laptop, { shared: true }); await others(phone, 40); await editProject(phone, { shared: true }); await editProject(phone, { shared: false });
    // Then the tablet shares the project, which by then is all that it has: what is in it stays as the phone left it.
    await others(tablet, 120); await editProject(tablet, { shared: true }); await sync(f);
    const unended = () => [stillShared(snapOf(phone), f.mum, TODO, 'todo').length, stillShared(snapOf(phone), f.mum, ENTRY, 'entry').length];
    expect([tiers(phone), unended()]).toEqual([{ entry: 'private', todo: 'private', project: 'family' }, [1, 1]]);
    expect(page()).toContain('Shared with the family'); expect(page()).toContain('Day one'); expect(page()).toContain('Dig'); expect(page()).not.toContain('Only you');
    await write(phone, stopSharingRequests({ snap: snapOf(phone), owner: f.mum, items: [{ item: TODO, type: 'todo' }, { item: ENTRY, type: 'entry' }], rng: insecureSeededRng('end') }));
    expect([tiers(phone), unended()]).toEqual([{ entry: 'private', todo: 'private', project: 'family' }, [0, 0]]); expect(page().match(/Only you/g)).toHaveLength(2);
  });

  it('is marked "Only you" in the project\'s list, on the person\'s own page alone, and what the others can read isn\'t', async () => {
    const w = await start(), page = (d: Device): string => { at.device = d; return flat(render(ProjectView, { props: { id: PROJECT } }).body); }; await tick(w.phone, 'untick'); await newTodo(w.phone, idOf(0xd8), 'Weeding', '', PROJECT); await newEntry(w.phone, idOf(0xe8), 'Day two', 'for all', [PROJECT]); await sync(w.f);
    const words = page(w.phone); expect(words).toContain('Shared with the family'); expect(words).toMatch(/SECRET errand Edit Delete Garden Only you/); expect(words).toMatch(/Day one Only you/); expect(words.match(/Only you/g)).toHaveLength(2); expect(words).toContain('Weeding'); expect(words).toContain('Day two');
    const theirs = page(w.dad); expect(theirs).toContain('Weeding'); expect(theirs).not.toContain('Only you');
    await editProject(w.phone, { shared: false }); expect(page(w.phone)).toContain('SECRET errand'); expect(page(w.phone)).not.toContain('Only you');
  });

  it('under a to-do\'s open form the button is there only while nothing in the form has changed, because it gives the to-do as it is saved', async () => {
    const w = await start(), row = todoById(snapOf(w.phone), w.f.mum, TODO, { nowSec: 1, tz: 'UTC' }, w.f.mum)!, was = { title: row.title, notes: row.notes!, projectId: PROJECT, kind: 'none' as const, date: '', time: '' };
    const drawn = (typed: Partial<TodoForm>): string => {
      const actions = new PlanActions(), opened = { title: was.title, notes: was.notes, projectId: PROJECT, deadline: { kind: 'none' as const }, shown: shownItem(snapOf(w.phone), w.f.mum, TODO, 'todo') }; actions.itemForms.set(TODO, { row, ...was, tz: undefined, opened, ...typed });
      return flat(render(TodoItem, { props: { row, actions, clock: { nowSec: 1, tz: 'UTC' }, projects: projects(snapOf(w.phone), w.f.mum, w.f.mum), readOnly: false } }).body);
    };
    expect(drawn({})).toContain(`${ONLY} ${BUTTON}`);
    for (const typed of [{ notes: 'fit for all' }, { title: 'Errand' }, { projectId: '' }, { kind: 'soft' as const }, { kind: 'soft' as const, date: '2026-10-19' }]) { const words = drawn(typed); expect(words, JSON.stringify(typed)).toContain(ONLY); expect(words, JSON.stringify(typed)).not.toContain('Share it with'); }
  });

  it('from an open form, shows what another device has written since the form was opened, and a later save of the form asks nothing more', async () => {
    const w = await start(), actions = new PlanActions(), opened = shownItem(snapOf(w.phone), w.f.mum, TODO, 'todo'); await editTodo(w.laptop, { notes: 'SECRET late' }); await hand(w.laptop, w.phone);
    const saved = shareKept(actions, w.f.mum, TODO, 'todo', opened); await asked(); expect(await dialog()).toMatch(/^Share this with Dad, Sam and Ada\? Added on another of your devices since\. Look before you share: [^?]* 2023 Notes SECRET late Keep it private Share$/); press('share'); expect(await saved).toBe('given');
    const form = { title: 'SECRET errand', notes: 'SECRET late', projectId: PROJECT, deadline: { kind: 'none' as const } };
    expect(await actions.saveTodoForm(w.f.mum, TODO, { ...form, notes: 'SECRET later' }, { ...form, shown: shownItem(snapOf(w.phone), w.f.mum, TODO, 'todo') })).toBe(true); expect(question.now).toBeNull();
    expect(readFileSync(fileURLToPath(new URL('../plan/TodoItem.svelte', import.meta.url)), 'utf8')).toContain('shown={editing ? opened?.shown : undefined} ongiven={(shown) => { if (opened) opened = { ...opened, shown }; }}');
  });

  it.each(THINGS)('%s: an edit stays private and asks nothing', async (type, item) => {
    const w = await start(); if (type === 'entry') await editEntry(w.phone, { text: 'SECRET day, more' }); else await editTodo(w.phone, { notes: 'SECRET notes, more' });
    await sync(w.f); expect([question.now, tiers(w.phone)[type], reads(w.dad, 'SECRET'), reads(w.child, 'SECRET')]).toEqual([null, 'private', 0, 0]); expect(part(w.phone, type, item)).toContain(BUTTON);
  });

  it('stays so, unasked, through everything else that the screens of Plan do to it and to its project', async () => {
    const w = await start(), actions = new PlanActions(), mum = w.f.mum, form = { title: 'Garden', description: 'fine', deadline: { kind: 'none' as const } }, todo = { title: 'SECRET errand', notes: 'SECRET notes', projectId: PROJECT, deadline: { kind: 'none' as const } };
    const did: boolean[] = [];
    // One that asked would wait for an answer, and closing it saves nothing.
    const go = async (act: Promise<boolean>): Promise<void> => { const stop = setInterval(() => question.now?.answer({ kind: 'close' }), 20); did.push(await act); clearInterval(stop); };
    await go(actions.tick({ owner: mum, id: TODO, title: todo.title }, false)); await go(actions.tick({ owner: mum, id: TODO, title: todo.title }, true));
    await go(actions.saveTodoForm(mum, TODO, { ...todo, notes: 'SECRET notes, more' }, { ...todo, shown: { item: TODO, readers: [], facts: [] } }));
    await go(actions.editProject(mum, PROJECT, { ...form, title: 'Kitchen garden' }, true)); await go(actions.setStatus(mum, PROJECT, 'done')); await go(actions.setStatus(mum, PROJECT, 'active'));
    await sync(w.f); expect([did, actions.error]).toEqual([[true, true, true, true, true, true], null]); expect(reads(w.dad, 'Kitchen garden')).toBe(1);
    expect(tiers(w.phone)).toEqual({ entry: 'private', todo: 'private', project: 'family' }); expect([w.dad, w.child].map((d) => [reads(d, 'SECRET'), reads(d, TODO), isDone(d, mum)])).toEqual([[0, 0, null], [0, 0, null]]);
  });

  it.each(THINGS)('%s: "Share" gives this one thing to everybody named, and no other', async (type, item) => {
    const w = await start(), { actions, saved } = sharing(w.phone, type, item); await asked(); expect((await dialog()).startsWith(LINE)).toBe(true); await sync(w.f); expect(reads(w.dad, 'SECRET')).toBe(0);
    press('share'); expect([await saved, actions.error]).toEqual(['given', null]); await sync(w.f);
    const other = type === 'todo' ? 'entry' : 'todo'; expect([tiers(w.phone)[type], tiers(w.phone)[other], part(w.phone, type, item)]).toEqual(['family', 'private', '']);
    expect([reads(w.dad, type === 'todo' ? 'SECRET errand' : 'SECRET day'), reads(w.child, type === 'todo' ? 'SECRET errand' : 'SECRET day'), reads(w.dad, type === 'todo' ? 'SECRET day' : 'SECRET errand')]).toEqual([1, 1, 0]);
    expect([wasShared(snapOf(w.phone), w.f.mum, item), wasShared(snapOf(w.phone), w.f.mum, type === 'todo' ? ENTRY : TODO)]).toEqual([true, false]);
    if (type === 'todo') expect([isDone(w.phone, w.f.mum), isDone(w.dad, w.f.mum)]).toEqual([true, true]);
  });

  it.each(THINGS)('%s: "Keep it private" and closing leave it as it was', async (type, item) => {
    const w = await start(), before = snapOf(w.phone).ledger.facts.size;
    for (const answer of ['keep', 'close'] as const) { const { actions, saved } = sharing(w.phone, type, item); await asked(); press(answer); expect([await saved, actions.error, snapOf(w.phone).ledger.facts.size - before]).toEqual([null, null, 0]); }
    await sync(w.f); expect([reads(w.dad, 'SECRET'), reads(w.child, 'SECRET')]).toEqual([0, 0]); expect(part(w.phone, type, item)).toContain(BUTTON);
  });

  it('is asked again when its words or the readers change meanwhile', async () => {
    const w = await start(), { saved } = sharing(w.phone, 'todo', TODO); await asked(); const seen = saying().key; await editTodo(w.laptop, { notes: 'SECRET late' }); await hand(w.laptop, w.phone);
    press('share', seen); await asked(); expect(await dialog()).toContain(`${CHANGED} ${ADDED}`); expect(await dialog()).toContain('SECRET late'); const now = saying().key; await joins(w.f, w.phone); press('share', now); await asked(); expect(saying().heading).toBe('Share this with Dad, Gran, Sam and Ada?');
    await sync(w.f); expect(reads(w.dad, 'SECRET')).toBe(0);
  });

  it('shared by two devices at once is there once, with the words of both presses\' screens', async () => {
    const w = await start(), one = sharing(w.phone, 'entry', ENTRY); await asked(); press('share'); await one.saved; const two = sharing(w.laptop, 'entry', ENTRY); await asked(); press('share'); await two.saved; await sync(w.f); await sync(w.f);
    expect([tiers(w.phone).entry, tiers(w.laptop).entry, part(w.phone, 'entry', ENTRY)]).toEqual(['family', 'family', '']);
    // A press for one that another device shared meanwhile has nothing left to do.
    const again = sharing(w.phone, 'entry', ENTRY); expect([await again.saved, question.now]).toEqual(['given', null]);
  });

  it.each(THINGS)('%s: when its project is taken back while the question is open, the question closes, nothing is given, and the page says why', async (type, item) => {
    const w = await start(), { actions, saved } = sharing(w.phone, type, item); await asked(); const seen = saying().key; await editProject(w.laptop, { shared: false }); await hand(w.laptop, w.phone);
    // The dialog has nothing to say any more and answers so; a press that came just before it doesn't count either.
    expect(await dialog()).toBe(''); press(type === 'entry' ? 'nobody' : 'share', seen); expect([await saved, question.now, actions.error]).toEqual(['unshared', null, null]);
    await sync(w.f); expect([tiers(w.phone)[type], reads(w.dad, 'SECRET'), reads(w.child, 'SECRET')]).toEqual(['private', 0, 0]);
    expect(t('share.unshared')).toBe("This project isn't shared any more, so nothing was shared."); const page = readFileSync(fileURLToPath(new URL('./KeptPrivate.svelte', import.meta.url)), 'utf8');
    expect(page).toContain("why = became === 'unshared' ? 'share.unshared' : became === 'changed' ? 'share.changed' : null;"); expect(page).toContain('{:else if why}<p bind:this={said} role="status">{t(why)}</p>{/if}');
  });

  it('stays asked while another shared project has it, and says that it changed when it was taken out of the project meanwhile', async () => {
    const f = await twoAdults(); open.push(f); const phone = await f.open('phone'), laptop = await f.open('laptop'); await newProject(phone, PROJECT, 'Garden', ''); await newProject(phone, OTHER, 'Shed', ''); await sync(f); await others(laptop, 5);
    await newEntry(laptop, ENTRY, 'Day one', 'SECRET day', [PROJECT, OTHER]); await editProject(phone, { shared: true }); await editProject(phone, { shared: true }, OTHER); await sync(f); expect(tiers(phone).entry).toBe('private');
    const both = sharing(phone, 'entry', ENTRY); await asked(); await editProject(laptop, { shared: false }, OTHER); await hand(laptop, phone); expect((await dialog()).startsWith(LINE)).toBe(true); press('share'); expect(await both.saved).toBe('given');
    const v = await start(), one = sharing(v.phone, 'todo', TODO); await asked(); await editTodo(v.laptop, { projectId: '' }); await hand(v.laptop, v.phone); expect(await dialog()).toBe(''); press('nobody'); expect(await one.saved).toBe('changed'); await sync(v.f); expect(reads(v.dad, 'SECRET')).toBe(0);
    const gone = sharing(v.phone, 'entry', ENTRY); await asked(); await remove(v.laptop); await hand(v.laptop, v.phone); press('nobody'); expect(await gone.saved).toBeNull();
  });

  it('that was shared once and taken back has the button, and doesn\'t say that only the person can read it', async () => {
    const w = await start(), one = sharing(w.phone, 'todo', TODO); await asked(); press('share'); await one.saved; await editTodo(w.phone, { projectId: '' }); expect([tiers(w.phone).todo, part(w.phone, 'todo', TODO)]).toEqual(['private', '']);
    const values = { title: 'SECRET errand', notes: 'SECRET notes', projectId: PROJECT, deadline: { kind: 'none' as const } }, linked = new PlanActions().editTodo(w.f.mum, TODO, values); await asked(); press('keep'); expect(await linked).toBe(true);
    expect([tiers(w.phone).todo, part(w.phone, 'todo', TODO)]).toEqual(['private', BUTTON]);
  });
});
