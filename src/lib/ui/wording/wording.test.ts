import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { deletionNote, pieces } from './wording';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { days, type Device, editEntry, editProject, editTodo, ENTRY, idOf, newEntry, newProject, newTodo, others, PROJECT, snapOf, sync, tick, TODO, twoAdults, write } from '../../../../test/fixtures/two-adults';

// The line and the view for words an item holds and doesn't show (spec 06 §3), drawn by the server renderer (the repository has no DOM test environment) from real sessions.

const at = vi.hoisted(() => ({ device: null as unknown as Device, readOnly: false }));
vi.mock('../shell/shell.svelte', () => ({ shell: { get snap() { return { profile: { person: at.device.person, role: at.device.name === 'child' ? 'child' : 'adult' }, people: [{ pubkey: at.device.person, name: 'Rowan', colour: 'blue', role: 'adult' }], session: { fathom: () => at.device.f }, viewing: null }; }, get editsHeld() { return at.readOnly; } } }));
vi.mock('../log/live.svelte', () => ({ liveSnapshot: () => ({ get value() { return at.device.f.snapshot(); } }) }));
vi.mock('$app/state', () => ({ page: { url: new URL('http://localhost/log'), params: {}, state: {}, route: { id: '/log' } } }));
vi.mock('$app/navigation', () => ({ goto: async () => undefined }));
vi.mock('../plan/clock.svelte', () => ({ liveClock: () => ({ value: { nowSec: 1_800_000_000, tz: 'UTC' } }) }));
const { default: WordingLine } = await import('./WordingLine.svelte');
const { default: OtherWording } = await import('./OtherWording.svelte');
const { default: EntryDetail } = await import('../log/EntryDetail.svelte');
const { default: TodoView } = await import('../plan/TodoView.svelte');
const { default: ProjectView } = await import('../plan/ProjectView.svelte');

const IDS = [[ENTRY, 'entry'], [TODO, 'todo'], [PROJECT, 'project']] as const;

const open: Awaited<ReturnType<typeof twoAdults>>[] = [];
afterEach(async () => { at.readOnly = false; for (const f of open.splice(0)) await f.close(); });

const flat = (body: string): string => body.replace(/<!--.*?-->/g, '').replace(/<[^>]*>/g, ' ').replace(/&#39;|&#x27;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();
const LINE = "There's other wording of this that isn't shown. See it";
const line = (d: Device, item: string, type: 'entry' | 'todo' | 'project', owner = d.person): string => { at.device = d; return flat(render(WordingLine, { props: { owner, item, type } }).body); };
const view = (d: Device, item: string, type: 'entry' | 'todo' | 'project', owner = d.person): string => { at.device = d; return render(OtherWording, { props: { owner, item, type, onclose: () => undefined } }).body; };

async function start() {
  const f = await twoAdults(); open.push(f);
  const phone = await f.open('phone'), laptop = await f.open('laptop'), dad = await f.open('dad'), child = await f.open('child');
  await newProject(phone, PROJECT, 'Garden', 'fine'); await newTodo(phone, TODO, 'Dig', 'fine', PROJECT); await newEntry(phone, ENTRY, 'Day one', 'fine', [PROJECT]); await sync(f);
  return { f, phone, laptop, dad, child };
}
const share = (d: Device) => editProject(d, { shared: true }), unshare = (d: Device) => editProject(d, { shared: false });
const edit = (d: Device, tierName: 'private' | 'family', set: Record<string, unknown>) => write(d, [{ vaultOwner: d.person, tierName, content: { type: 'entry', item: ENTRY, op: 'edit', set } }]);

describe('the line at the foot of an entry', () => {
  it('is drawn only when something is left out, and never for the other adult or a child', async () => {
    const { f, phone, laptop, dad, child } = await start();
    expect(line(phone, ENTRY, 'entry')).toBe('');
    await share(phone); await sync(f); await unshare(phone); await sync(f);
    expect([line(phone, ENTRY, 'entry'), line(laptop, ENTRY, 'entry')]).toEqual(['', '']);
    await others(laptop, 10); await editEntry(laptop, { text: 'SECRET words' }); await share(phone); await sync(f);
    expect([line(phone, ENTRY, 'entry'), line(laptop, ENTRY, 'entry')]).toEqual([LINE, LINE]);
    expect([line(dad, ENTRY, 'entry', f.mum), line(child, ENTRY, 'entry', f.mum)]).toEqual(['', '']);
  });

  it('is never drawn in a child\'s own vault, on the child\'s device or a guardian\'s', async () => {
    const { f, phone, child } = await start(), ITEM = idOf(0xc9);
    await newEntry(child, ITEM, 'Mine', 'first', []); await editEntry(child, { text: 'better' }, ITEM); await sync(f);
    expect([line(child, ITEM, 'entry'), line(phone, ITEM, 'entry', child.person)]).toEqual(['', '']);
  });

  it('stands at the foot of the entry\'s page', async () => {
    const { f, phone, laptop } = await start(); await others(laptop, 10); await editEntry(laptop, { text: 'SECRET words' }); await share(phone); await sync(f);
    at.device = phone; const body = flat(render(EntryDetail, { props: { owner: f.mum, id: ENTRY } }).body);
    expect(body.indexOf(LINE)).toBeGreaterThan(body.indexOf('Print'));
    expect(body).not.toContain('SECRET');
  });
});

describe('the view', () => {
  const media = [{ media_id: idOf(0xf1), type: 'photo', mime: 'image/jpeg', size: 10, sha256: 'ab'.repeat(32), key: 'cd'.repeat(32) }, { media_id: idOf(0xf2), type: 'audio', mime: 'audio/webm', size: 10, sha256: 'ac'.repeat(32), key: 'ce'.repeat(32), transcript: 'SPOKEN words' }];

  it('shows each kind of piece of an entry in full, with its date, and can play and save its photos and recordings', async () => {
    const { f, phone, laptop } = await start(); await others(laptop, 10); const OTHER = idOf(0xa2); await newProject(phone, OTHER, 'Allotment', ''); await sync(f);
    await edit(laptop, 'private', { title: 'A better title', text: 'Line one\nLine two', date: '2025-03-04' }); await edit(laptop, 'private', { media }); await edit(laptop, 'private', { turns: [{ from: 'fathom', text: 'How was it?' }, { from: 'ai', text: 'And then?' }] });
    await edit(laptop, 'private', { summary: 'In short', project_ids: [PROJECT, OTHER] }); await edit(laptop, 'private', { event_ids: [idOf(0x77), idOf(0x78)] }); await edit(laptop, 'private', { title: null }); await share(phone); await sync(f);
    const body = view(phone, ENTRY, 'entry'), words = flat(body);
    expect(words).toContain("Other wording These were written for this and aren't shown in it.");
    for (const part of ['Title A better title', 'Words Line one Line two', 'Date Tuesday, 4 March 2025', 'Guided answers How was it? AI And then?', 'AI summary In short', 'Projects Garden, Allotment', 'Title Removed', "Events An event that isn't here now, An event that isn't here now", 'Voice note', 'Transcript SPOKEN words', 'Save photo 1', 'Save recording 2']) expect(words, part).toContain(part);
    expect(words).not.toMatch(/Something else|0{8}/);
    // Where the event is here, it goes by its name.
    const snap = snapOf(phone), event = { vaultOwner: phone.person, item: idOf(0x77), type: 'cal.event', result: { state: { factIds: [], fields: { summary: 'Swimming' } } } };
    const named = pieces({ snap: { ...snap, model: { ...snap.model, items: new Map([...snap.model.items, ['event', event as never]]) } }, owner: phone.person, viewer: phone.person, tz: 'UTC', nameOf: () => undefined }, ENTRY, 'entry');
    expect(JSON.stringify(named)).toContain("Swimming, An event that isn't here now");
    expect(body).toMatch(/aria-label="View photo 1 of 1"/);
    expect(words).toMatch(/\d{4}/);
    expect(words).not.toContain('Written by');
    expect(body).toContain('<dialog');
    expect(body).toContain('data-noprint');
  });

  const sentences = ['Others were given this.', 'Nothing here shows that anyone else had exactly this.', "This device can't tell whether others had it."];
  const said = (body: string): string[] => sentences.filter((s) => flat(body).includes(s));

  it('says under each piece what is known of who else had it: nothing shows it, or it can\'t be told', async () => {
    const { f, phone, laptop } = await start(); await others(laptop, 20); await editEntry(laptop, { text: 'LAPTOP' }); await share(phone); await sync(f);
    expect(said(view(phone, ENTRY, 'entry'))).toEqual([sentences[1]]);
    await unshare(phone); await sync(f); await days(f, 9);
    expect(said(view(phone, ENTRY, 'entry'))).toEqual([sentences[2]]);
  });

  it('says so when others were given it', async () => {
    const { f, phone, laptop } = await start(); await share(phone); await sync(f); await others(laptop, 10); await editEntry(laptop, { text: 'for the family' }); await unshare(phone); await sync(f);
    expect(said(view(phone, ENTRY, 'entry'))).toEqual([sentences[0]]);
  });

  it('lists the oldest first and nothing to another person', async () => {
    const { f, phone, laptop, dad } = await start(); await others(laptop, 10); await editEntry(laptop, { text: 'FIRST' }); await f.clock.advance(86_400_000); await editEntry(laptop, { text: 'SECOND' }); await share(phone); await sync(f);
    const words = flat(view(phone, ENTRY, 'entry'));
    expect(words.indexOf('FIRST')).toBeGreaterThan(0);
    expect(words.indexOf('SECOND')).toBeGreaterThan(words.indexOf('FIRST'));
    expect(view(dad, ENTRY, 'entry', f.mum)).not.toMatch(/FIRST|SECOND|<li/);
  });
});

describe('to-dos and projects', () => {
  async function crossed() {
    const s = await start(), { f, phone, laptop } = s; await others(laptop, 10);
    const private_ = (type: 'todo' | 'project', item: string, set: Record<string, unknown>) => write(laptop, [{ vaultOwner: f.mum, tierName: 'private', content: { type, item, op: 'edit', set } }]);
    await private_('todo', TODO, { title: 'Dig the bed', notes: 'SECRET notes', deadline: { kind: 'hard', date: '2026-02-01' } }); await private_('todo', TODO, { project_id: null }); await tick(laptop);
    await private_('project', PROJECT, { title: 'Allotment', description: 'SECRET description', status: 'archived', deadline: { kind: 'soft', date: '2026-03-02' } });
    await share(phone); await sync(f); return s;
  }

  it('show each kind of piece in full, ticks included', async () => {
    const { phone } = await crossed();
    const todo = flat(view(phone, TODO, 'todo')), project = flat(view(phone, PROJECT, 'project'));
    for (const part of ['Title Dig the bed', 'Notes SECRET notes', 'Deadline Due Sunday, 1 February 2026', 'Project Removed']) expect(todo, part).toContain(part);
    expect(todo).toMatch(/Marked done on \w+, \d+ \w+ \d{4}/);
    for (const part of ['Title Allotment', 'Description SECRET description', 'Status Archived', 'Deadline Due Monday, 2 March 2026']) expect(project, part).toContain(part);
    expect(todo + project).not.toMatch(/null|\{|Something else/);
  });

  it('say a tick was taken off', async () => {
    const { f, phone, laptop } = await start(); await tick(phone); await sync(f); await others(laptop, 10); await tick(laptop, 'untick'); await share(phone); await sync(f);
    expect(flat(view(phone, TODO, 'todo'))).toMatch(/Marked not done on \w+, \d+ \w+ \d{4}/);
  });

  it('have the line only when there is something, for the owner alone', async () => {
    const before = await start();
    expect([line(before.phone, TODO, 'todo'), line(before.phone, PROJECT, 'project')]).toEqual(['', '']);
    const { f, phone, dad, child } = await crossed();
    expect([line(phone, TODO, 'todo'), line(phone, PROJECT, 'project')]).toEqual([LINE, LINE]);
    for (const d of [dad, child]) expect([line(d, TODO, 'todo', f.mum), line(d, PROJECT, 'project', f.mum), view(d, TODO, 'todo', f.mum).includes('SECRET')]).toEqual(['', '', false]);
  });

  it('have it at the foot of the to-do\'s own page and of the project\'s', async () => {
    const { phone } = await crossed(); at.device = phone;
    const todo = flat(render(TodoView, { props: { id: TODO } }).body), project = flat(render(ProjectView, { props: { id: PROJECT } }).body);
    expect(todo.split(LINE)).toHaveLength(2);
    expect(todo).not.toContain('SECRET');
    expect(project.indexOf(LINE)).toBeGreaterThan(project.indexOf('Linked'));
  });
});

describe('deleting', () => {
  const GO = 'Its other wording, photos and recordings go too.';

  it('the question mentions the other wording only when there is some, after what it says of copies', async () => {
    const { f, phone, laptop, dad } = await start();
    const asks = (d: Device, copies: string | undefined) => IDS.map(([id, type]) => deletionNote(copies, snapOf(d), f.mum, id, type, d.person));
    expect(asks(phone, undefined)).toEqual([undefined, undefined, undefined]);
    expect(asks(phone, 'Copies may stay.')).toEqual(['Copies may stay.', 'Copies may stay.', 'Copies may stay.']);
    await others(laptop, 10); await editEntry(laptop, { text: 'SECRET' }); await editTodo(laptop, { notes: 'SECRET' }); await share(phone); await sync(f);
    expect(asks(phone, undefined)).toEqual([GO, GO, undefined]);
    expect(asks(phone, 'Copies may stay.')).toEqual([`Copies may stay. ${GO}`, `Copies may stay. ${GO}`, 'Copies may stay.']);
    expect(asks(dad, undefined)).toEqual([undefined, undefined, undefined]);
  });

  it('is asked so by each page that deletes an entry, a to-do or a project', () => {
    for (const [file, type] of [['../log/EntryDetail.svelte', 'entry'], ['../plan/TodoItem.svelte', 'todo'], ['../plan/ProjectView.svelte', 'project']] as const) {
      expect(readFileSync(new URL(file, import.meta.url), 'utf8'), file).toMatch(new RegExp(`<ConfirmDialog [^>]*note=\\{deletionNote\\(deleteCopiesNote\\([^)]*\\)[^}]*'${type}', [^}]*\\)\\}`));
    }
  });
});
