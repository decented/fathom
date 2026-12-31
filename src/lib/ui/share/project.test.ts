import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Device, editEntry, editProject, editTodo, ENTRY, hand, idOf, newEntry, newProject, newTodo, others, PROJECT, reads, remove, snapOf, sync, tick, tiers, TODO, twoAdults } from '../../../../test/fixtures/two-adults';
import { itemKey } from '../../core';
import { insecureSeededRng } from '../../core/ports';
import { asked, dialog, flat, joins, press, saying } from './share-harness';
import { at } from './share-shell';
import { question } from './asking.svelte';
import { questionOf } from './question';
import { shownItem, tierReaders } from './widening';

// Sharing a project asks first (spec 08 §4 "The question"): who will read it and what goes, and nothing leaves the person's own tier before the press. Real sessions; the other adult's device and a child's are watched.

const old = vi.hoisted(() => ({ writes: false }));
// A device on an older Fathom writes no mark.
vi.mock('../../core/pipeline/written-on', async (real) => { const now = await real<typeof import('../../core/pipeline/written-on')>(); return { ...now, writtenOn: (...a: Parameters<typeof now.writtenOn>) => (old.writes ? a[0] : now.writtenOn(...a)) }; });
vi.mock('../shell/shell.svelte', async () => ({ shell: (await import('./share-shell')).shellAt }));
vi.mock('../log/live.svelte', async () => { const { at } = await import('./share-shell'); return { liveSnapshot: () => ({ get value() { return at.undrawn ? null : at.device.f.snapshot(); } }) }; });
vi.mock('../log/browser', async (real) => ({ ...await real<object>(), logPlatform: () => ({ rng: insecureSeededRng('log') }) }));
const { PlanActions } = await import('../plan/actions.svelte');

const open: Awaited<ReturnType<typeof twoAdults>>[] = [];
afterEach(async () => { question.now?.answer({ kind: 'close' }); old.writes = false; for (const f of open.splice(0)) await f.close(); });
const NONE = { kind: 'none' as const }, FORM = { title: 'Garden', description: 'fine', deadline: NONE };
const PRIVATE = { entry: 'private', todo: 'private', project: 'private' }, FAMILY = { entry: 'family', todo: 'family', project: 'family' };
const CHANGED = 'This changed while you were looking.', ADDED = 'Added on another of your devices since. Look before you share:';

async function start() {
  const f = await twoAdults(); open.push(f); const phone = await f.open('phone'), laptop = await f.open('laptop'), dad = await f.open('dad'), child = await f.open('child');
  await newProject(phone, PROJECT, 'Garden', 'fine'); await newTodo(phone, TODO, 'Dig', 'fine', PROJECT); await newEntry(phone, ENTRY, 'Day one', 'SECRET day', [PROJECT]); await sync(f);
  at.device = phone;
  return { f, phone, laptop, dad, child };
}
/** The person ticks "Share" in the project's form on their phone and saves it. */
function sharing(d: Device, change: Partial<typeof FORM> = {}) {
  at.device = d;
  const actions = new PlanActions(), opened = { ...FORM, shared: false, shown: shownItem(snapOf(d), d.person, PROJECT, 'project') };
  return { actions, saved: actions.editProject(d.person, PROJECT, { ...FORM, ...change }, true, opened) };
}
const as04 = async (act: () => Promise<unknown>): Promise<void> => { old.writes = true; try { await act(); } finally { old.writes = false; } };
/** How many facts of Mum's things this device holds. */
const holds = (d: Device): number => [...snapOf(d).ledger.facts.values()].filter((x) => [PROJECT, TODO, ENTRY].includes(x.content.item)).length;

describe('sharing a project', () => {
  it('asks with everybody\'s name, children too, says what goes, and writes nothing before the press', async () => {
    const { f, phone, dad, child } = await start(), before = holds(phone), { actions, saved } = sharing(phone, { title: 'The garden' }); await asked();
    expect(await dialog()).toBe('Share The garden with Dad, Sam and Ada? 2 other things go too. See them Dig Day one Keep it private Share');
    await sync(f); expect([holds(phone), holds(dad), holds(child), tiers(phone)]).toEqual([before, 0, 0, PRIVATE]);
    press('share'); expect(await saved).toBe(true); expect(actions.error).toBeNull(); await sync(f);
    expect([tiers(phone), reads(dad, 'SECRET day'), reads(child, 'SECRET day')]).toEqual([FAMILY, 1, 1]);
  });

  it.each(['keep', 'close'] as const)('leaves everything as it was after "%s"', async (answer) => {
    const { f, phone, dad, child } = await start(), before = holds(phone), { actions, saved } = sharing(phone, { description: 'typed' }); await asked();
    press(answer); expect([await saved, actions.error, question.now]).toEqual([false, null, null]); await sync(f);
    expect([holds(phone), holds(dad), holds(child), tiers(phone)]).toEqual([before, 0, 0, PRIVATE]);
  });

  it('shows in full what another device changed after the last move without the mark, and only counts the rest', async () => {
    const { f, phone, laptop, dad } = await start(); await editProject(phone, { shared: true }); await editProject(phone, { shared: false }); await sync(f);
    await as04(() => editEntry(laptop, { text: 'OLD words' })); await as04(() => tick(laptop)); await editProject(laptop, { description: 'marked words' }); await sync(f);
    const { saved } = sharing(phone); await asked();
    const words = await dialog();
    expect(words).toContain(`${ADDED} Dig Marked done on`); expect(words).toContain('Day one'); expect(words).toContain('OLD words');
    expect([words.includes('marked words'), words.includes('other thing'), saying().added.map((a) => a.title)]).toEqual([false, false, ['Dig', 'Day one']]);
    expect(reads(dad, 'OLD words')).toBe(0); press('share'); expect(await saved).toBe(true); await sync(f); expect(reads(dad, 'OLD words')).toBe(1);
  });

  it('shows none in full of a project that never moved: they are counted with their titles', async () => {
    const { f, phone, laptop } = await start(); await as04(() => editEntry(laptop, { text: 'OLD words' })); await sync(f);
    sharing(phone); await asked(); expect(saying()).toMatchObject({ added: [], others: [{ title: 'Dig' }, { title: 'Day one' }] });
  });

  it('after an ordinary share and take-back, with changes on both devices, shows nothing in full; from an older Fathom, one piece for each change that still stands', async () => {
    const history = async (write: (act: () => Promise<unknown>) => Promise<void>) => {
      const w = await start(), { f, phone, laptop } = w, more = [idOf(0xc1), idOf(0xc2), idOf(0xc3), idOf(0xc4)]; for (const id of more) await newEntry(phone, id, `Day ${id.slice(-2)}`, 'first', [PROJECT]);
      await editProject(phone, { shared: true }); await sync(f); await editProject(phone, { shared: false }); await sync(f);
      for (const text of ['second', 'third']) for (const id of more.slice(0, 2)) await write(() => editEntry(laptop, { text }, id));
      await write(() => tick(laptop)); await editEntry(phone, { text: 'here' }, more[2]); await editEntry(phone, { title: 'Here' }, more[0]); await sync(f);
      const { saved } = sharing(phone); await asked(); const { added, others: rest } = saying(); press('keep'); await saved; return [added.length, rest.length];
    };
    expect(await history(async (act) => { await act(); })).toEqual([0, 6]); expect(await history(as04)).toEqual([3, 3]);
  });

  it('says so when words change while it is open, and a press for the old ones gives nothing', async () => {
    const { f, phone, laptop, dad, child } = await start(), { saved } = sharing(phone); await asked();
    const seen = saying().key; expect(await dialog()).not.toContain(CHANGED);
    await editTodo(laptop, { notes: 'NEW notes' }); await hand(laptop, phone); expect(saying().key).not.toBe(seen);
    press('share', seen); await asked(); await sync(f);
    expect([reads(dad, 'Dig'), reads(child, 'Dig'), (await dialog()).includes(CHANGED)]).toEqual([0, 0, true]);
    press('share'); expect(await saved).toBe(true); await sync(f); expect(reads(dad, 'NEW notes')).toBe(1);
  });

  it('is there at the first draw, before the live snapshot has come, and doesn\'t say then that something changed', async () => {
    const { default: ShareQuestion } = await import('./ShareQuestion.svelte'), { phone } = await start(), { saved } = sharing(phone); await asked(); const words = await dialog(); expect(words).not.toBe(''); expect(words).not.toContain(CHANGED);
    at.undrawn = true; let first: string; try { first = render(ShareQuestion, { props: { asking: question.now! } }).body; } finally { at.undrawn = false; }
    expect(flat(first)).toBe(words); expect(first).toMatch(/<button[^>]*aria-disabled="false"[^>]*>Share<\/button>/); press('close'); await saved;
  });

  it('waits a second before "Share" can be pressed again, once something has changed', async () => {
    const { default: ShareQuestion } = await import('./ShareQuestion.svelte'), share = (): string => /<button[^>]*aria-disabled="(\w+)"[^>]*>Share<\/button>/.exec(render(ShareQuestion, { props: { asking: question.now! } }).body)?.[1] ?? 'none';
    const { phone, laptop } = await start(), { saved } = sharing(phone); await asked(); expect(share()).toBe('false'); const seen = saying().key;
    await editTodo(laptop, { notes: 'late' }); await hand(laptop, phone); press('share', seen); await asked(); expect(await dialog()).toContain(CHANGED); expect(share()).toBe('true'); press('close'); await saved;
    // It opens so after a press for something else, and any later change starts the second again.
    const source = readFileSync(new URL('./ShareQuestion.svelte', import.meta.url), 'utf8');
    expect(source).toContain('let settled = $state(untrack(() => (asking.changed ? undefined : key)));'); expect(source).toContain('const key = $derived(asked?.key);\n'); expect(source).toMatch(/const held = \$derived\(key !== settled\);\n  \$effect\(\(\) => \{\n    const shown = key;\n    if \(!held\) return;\n    const timer = setTimeout\(\(\) => \{ settled = shown; \}, 1_000\);\n\s*return \(\) => clearTimeout\(timer\);/); expect(source).toContain("onclick={() => { if (!held) asking.answer({ kind: 'share', key: asked.key }); }}");
  });

  it('counts a to-do that another device adds while it is open', async () => {
    const { phone, laptop } = await start(); sharing(phone); await asked(); const seen = saying();
    await newTodo(laptop, 'c'.repeat(32), 'Rake', '', PROJECT); await hand(laptop, phone);
    expect([seen.others.length, saying().others.length, saying().key === seen.key]).toEqual([2, 3, false]);
  });

  it('asks again when somebody joins the family while it is open, now with their name', async () => {
    const { f, phone, dad } = await start(), { saved } = sharing(phone); await asked(); const seen = saying();
    await joins(f, phone); expect(saying().heading).toBe('Share Garden with Dad, Gran, Sam and Ada?');
    press('share', seen.key); await asked(); await sync(f); expect([(await dialog()).startsWith('Share Garden with Dad, Gran, Sam and Ada? This changed while you were looking.'), reads(dad, 'Dig')]).toEqual([true, 0]);
    press('keep'); expect(await saved).toBe(false);
  });

  it('asks again when words arrive between the press and the save itself', async () => {
    const { f, phone, laptop, dad } = await start(), { saved } = sharing(phone); await asked(); await editEntry(laptop, { text: 'LATE words' });
    const { saveMany } = phone.f; phone.f.saveMany = async (...a) => { phone.f.saveMany = saveMany; await hand(laptop, phone); return saveMany(...a); };
    press('share'); await asked(); await sync(f); expect([reads(dad, 'LATE words'), reads(dad, 'Dig')]).toEqual([0, 0]);
    expect(await dialog()).toContain(CHANGED); press('close'); expect(await saved).toBe(false);
  });

  it('asks again when somebody joins between the press and the save itself', async () => {
    const { f, phone, dad } = await start(), { saved } = sharing(phone); await asked();
    const { saveMany } = phone.f; phone.f.saveMany = async (...a) => { phone.f.saveMany = saveMany; await joins(f, phone); return saveMany(...a); };
    press('share'); await asked(); await sync(f); expect(reads(dad, 'Dig')).toBe(0); expect((await dialog()).startsWith(`Share Garden with Dad, Gran, Sam and Ada? ${CHANGED}`)).toBe(true);
  });

  it('ends when another device deletes the project while it is open, and the save says so', async () => {
    const { phone, laptop } = await start(), { actions, saved } = sharing(phone); await asked(); await remove(laptop); await hand(laptop, phone);
    expect(await dialog()).toBe(''); press('nobody'); expect([await saved, actions.error, question.now]).toEqual([false, expect.any(String), null]);
  });

  it('gives them nothing that was not on the screen when two devices share and edit at once', async () => {
    const { f, phone, laptop, dad, child } = await start(); await others(laptop, 5);
    const { saved } = sharing(phone); await asked(); await editEntry(laptop, { text: 'UNSEEN words' }); await editProject(laptop, { description: 'UNSEEN description' });
    press('share'); expect(await saved).toBe(true); await sync(f); await sync(f);
    expect([reads(dad, 'UNSEEN'), reads(child, 'UNSEEN'), reads(dad, 'SECRET day')]).toEqual([0, 0, 1]);
    // A second sharing, now on the laptop, shows what it would take.
    const again = sharing(laptop); expect(await again.saved).toBe(true); expect(question.now).toBeNull(); await sync(f); expect(reads(dad, 'UNSEEN')).toBe(0);
  });

  it.each(['close', 'share'] as const)('asks at the save of a form that was open before another device shared the project ("%s")', async (answer) => {
    const { f, phone, laptop, dad, child } = await start(), opened = { ...FORM, shared: false, shown: shownItem(snapOf(laptop), laptop.person, PROJECT, 'project') };
    await editProject(phone, { shared: true }); await sync(f); expect(reads(dad, 'fine')).toBeGreaterThan(0); at.device = laptop;
    const actions = new PlanActions(), saved = actions.editProject(laptop.person, PROJECT, { ...FORM, description: 'SECRET typed' }, false, opened); await asked();
    expect(await dialog()).toBe('Dad, Sam and Ada can read this now. Save your changes for them too? Go back Save'); await sync(f); expect([reads(dad, 'SECRET typed'), reads(child, 'SECRET typed')]).toEqual([0, 0]);
    press(answer); expect([await saved, actions.error]).toEqual([answer === 'share', null]); await sync(f); expect(reads(dad, 'SECRET typed')).toBe(answer === 'share' ? 1 : 0);
  });

  it('is no question for the taking back, nor for a change to one that is shared already', async () => {
    const { f, phone, dad } = await start(); const first = sharing(phone); await asked(); press('share'); await first.saved;
    const actions = new PlanActions(), shown = shownItem(snapOf(phone), phone.person, PROJECT, 'project');
    expect(await actions.editProject(phone.person, PROJECT, { ...FORM, description: 'for all' }, true, { ...FORM, shared: true, shown })).toBe(true); await sync(f); expect(reads(dad, 'for all')).toBe(1);
    expect(await actions.editProject(phone.person, PROJECT, { ...FORM, description: 'for all' }, false, { ...FORM, description: 'for all', shared: true, shown })).toBe(true);
    expect([question.now, tiers(phone)]).toEqual([null, PRIVATE]);
  });
});

describe('what "this" is', () => {
  it('is named whenever it isn\'t the thing that the person is looking at', async () => {
    const { f, phone } = await start(), snap = snapOf(phone), thing = (item: string, type: 'entry' | 'todo') => ({ vaultOwner: f.mum, item, type, factIds: [] });
    const says = (items: ReturnType<typeof thing>[], looking?: string) => { const q = questionOf({ snap, viewer: f.mum, device: phone.key.pubkey, tz: 'UTC', shown: looking ? { item: looking, readers: [] } : undefined, nameOf: () => undefined }, { widening: { readers: [f.dad], items }, requests: [] }); return [q.heading, q.others.map((o) => o.title)]; };
    expect(says([thing(ENTRY, 'entry')], ENTRY)).toEqual(['Share this with Dad?', []]); expect(says([thing(ENTRY, 'entry')])).toEqual(['Share Day one with Dad?', []]); expect(says([thing(ENTRY, 'entry')], TODO)).toEqual(['Share Day one with Dad?', []]);
    expect(says([thing(ENTRY, 'entry'), thing(TODO, 'todo')], TODO)).toEqual(['Share this with Dad?', ['Day one']]); expect(says([thing(ENTRY, 'entry'), thing(TODO, 'todo')])).toEqual(['Share Day one with Dad?', ['Dig']]);
  });
});

describe('a new project', () => {
  const PLAIN = { title: 'Shed', description: 'PLANS', deadline: NONE };
  it('made shared by a form that named its readers asks nothing, and is asked about when somebody joined since', async () => {
    const { f, phone, dad } = await start(), actions = new PlanActions(), told = tierReaders(snapOf(phone), phone.person, 'family');
    expect(await actions.createProject(phone.person, PLAIN, true, told)).not.toBeNull(); await sync(f); expect([question.now, reads(dad, 'PLANS')]).toEqual([null, 1]);
    await joins(f, phone); const made = actions.createProject(phone.person, { ...PLAIN, description: 'MORE' }, true, told); await asked();
    expect(await dialog()).toBe('Share Shed with Gran? Keep it private Share'); press('keep'); expect(await made).toBeNull(); await sync(f); expect(reads(dad, 'MORE')).toBe(0);
  });

  it('is asked about when the form named nobody', async () => {
    const { phone } = await start(), made = new PlanActions().createProject(phone.person, PLAIN, true); await asked(); expect(saying().heading).toBe('Share Shed with Dad, Sam and Ada?');
    press('close'); expect(await made).toBeNull();
  });

  it('of a child asks nothing', async () => {
    const { child } = await start(); at.device = child;
    expect(await new PlanActions().createProject(child.person, PLAIN, false, tierReaders(snapOf(child), child.person, 'own'))).not.toBeNull(); expect(question.now).toBeNull();
    expect([...snapOf(child).model.items.keys()].some((k) => k.startsWith(itemKey(child.person, '', 'project').split('|')[0]!))).toBe(true);
  });
});
