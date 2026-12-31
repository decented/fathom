import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Device, editEntry, editProject, editTodo, ENTRY, newEntry, newProject, newTodo, others, PROJECT, shows, snapOf, sync, tick, TODO, twoAdults } from '../../../../test/fixtures/two-adults';
import { stillShared } from '../../core/model/still-shared';
import { keptRequests } from '../../core/model/kept';
import { saveErrorMessage } from '../log/errors';
import { PlanActions } from '../plan/actions.svelte';
import { endSharing } from './press';
import { stillSharedThings } from './wording';

// A share that a take-back didn't know of (spec 05 §7, 06 §3 "Still shared"): what the screens say of it, and the press that ends it.

const at = vi.hoisted(() => ({ device: null as unknown as Device, readOnly: false }));
vi.mock('../shell/shell.svelte', () => ({ shell: { get snap() { return { profile: { person: at.device.person, role: at.device.name === 'child' ? 'child' : 'adult' }, people: [], session: { fathom: () => at.device.f }, viewing: null }; }, get editsHeld() { return at.readOnly; } } }));
vi.mock('../log/live.svelte', () => ({ liveSnapshot: () => ({ get value() { return at.device.f.snapshot(); } }) }));
const { default: WordingLine } = await import('./WordingLine.svelte');
const { default: OtherWording } = await import('./OtherWording.svelte');
const { default: StillSharedLine } = await import('./StillSharedLine.svelte');
const { default: StillSharedList } = await import('./StillSharedList.svelte');

const open: Awaited<ReturnType<typeof twoAdults>>[] = [];
afterEach(async () => { at.readOnly = false; vi.restoreAllMocks(); for (const f of open.splice(0)) await f.close(); });
const flat = (body: string): string => body.replace(/<!--.*?-->/g, '').replace(/<[^>]*>/g, ' ').replace(/&#39;|&#x27;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();
const LINE = "There's other wording of this that isn't shown. See it";
const SENTENCE = 'A version of this is still shared. It was shared on one of your devices while you took it back on another.';
const TOO_LONG = "This couldn't be taken back: another version of it is too long to keep. Nothing was changed.";
const IDS = [[ENTRY, 'entry'], [TODO, 'todo'], [PROJECT, 'project']] as const, ITEMS = IDS.map(([item, type]) => ({ item, type }));
const share = (d: Device) => editProject(d, { shared: true }), unshare = (d: Device) => editProject(d, { shared: false });
const count = (d: Device, owner = d.person) => IDS.map(([id, type]) => stillShared(snapOf(d), owner, id, type).length);
const body = (d: Device, what: 'line' | 'view' | 'all' | 'list', item: string = ENTRY, type: 'entry' | 'todo' | 'project' = 'entry', owner = d.person): string => {
  at.device = d;
  const nothing = (): void => undefined;
  return what === 'line' ? flat(render(WordingLine, { props: { owner, item, type } }).body) : what === 'view' ? flat(render(OtherWording, { props: { owner, item, type, onclose: nothing } }).body)
    : what === 'all' ? flat(render(StillSharedLine, { props: {} }).body) : flat(render(StillSharedList, { props: { onclose: nothing } }).body);
};

async function start() {
  const f = await twoAdults(); open.push(f); const phone = await f.open('phone'), laptop = await f.open('laptop'), dad = await f.open('dad');
  await newProject(phone, PROJECT, 'Garden', 'fine'); await newTodo(phone, TODO, 'Dig', 'fine', PROJECT); await newEntry(phone, ENTRY, 'Day one', 'fine', [PROJECT]); await sync(f);
  return { f, phone, laptop, dad };
}
/** The laptop shares the project; the phone, which hasn't seen that, shares it and takes it back at once. */
async function unseen(words: string | null = null) {
  const s = await start(), { f, phone, laptop } = s;
  if (words) { await editEntry(laptop, { text: words }); await editTodo(laptop, { notes: words }); await editProject(laptop, { description: words }); }
  await share(laptop); await others(phone, 40); await share(phone); await tick(phone); await unshare(phone); await sync(f);
  return s;
}

describe('the line and the view of something still shared', () => {
  it('say so for the owner also where nothing is left out, with the button', async () => {
    const { f, phone, dad } = await unseen();
    for (const [item, type] of IDS) {
      expect(body(phone, 'line', item, type)).toBe(LINE);
      const view = body(phone, 'view', item, type);
      expect(view).toContain(`${SENTENCE} Stop sharing it`);
      expect(view).not.toContain("These were written for this");
      expect([body(dad, 'line', item, type, f.mum), body(dad, 'view', item, type, f.mum).includes('still shared')]).toEqual(['', false]);
    }
  });

  it('say nothing of it where nothing is still shared, and offer no button while nothing can be saved', async () => {
    const { phone } = await start();
    expect([body(phone, 'line'), body(phone, 'all'), body(phone, 'view').includes('still shared')]).toEqual(['', '', false]);
    const other = await unseen(); at.readOnly = true;
    expect(body(other.phone, 'view')).toContain(SENTENCE);
    expect(body(other.phone, 'view') + body(other.phone, 'list')).not.toContain('Stop sharing');
  });
});

describe('the line above Log and Plan', () => {
  it('counts what is still shared, lists it by title with a way to each, and is nobody else\'s', async () => {
    const { phone, dad } = await unseen();
    expect(body(phone, 'all')).toBe('3 things you took back are still shared. See them');
    const list = body(phone, 'list');
    for (const part of ['Still shared', 'Day one', 'Dig', 'Garden', 'Stop sharing them all']) expect(list, part).toContain(part);
    at.device = phone; const links = [...render(StillSharedList, { props: { onclose: () => undefined } }).body.matchAll(/href="([^"]+)"/g)].map((m) => m[1]).sort();
    expect(links).toEqual([`/log/${ENTRY}`, `/plan/project/${PROJECT}`, `/plan/todo/${TODO}`]);
    expect(body(dad, 'all')).toBe('');
  });

  it('says one thing in the singular', async () => {
    const { phone } = await unseen(); await endSharing(phone.f, phone.person, ITEMS.slice(1));
    expect(body(phone, 'all')).toBe('One thing you took back is still shared. See it');
    expect(body(phone, 'list')).toContain('Stop sharing it');
    expect(body(phone, 'list')).not.toContain('them all');
  });

  it('is worked out once for a snapshot', async () => {
    const { phone } = await unseen(), snap = snapOf(phone);
    expect(stillSharedThings(snap, phone.person)).toBe(stillSharedThings(snap, phone.person));
  });

  it('stands above the lists in Log and Plan, in the person\'s own space', () => {
    const source = (file: string): string => readFileSync(new URL(file, import.meta.url), 'utf8');
    expect(source('../log/LogList.svelte')).toMatch(/\{#if own\}\s*<StillSharedLine \/>\s*\{\/if\}[\s\S]*class="search"/);
    expect(source('../plan/PlanScreen.svelte')).toMatch(/\{#if own\}\s*<StillSharedLine \/>\s*\{\/if\}[\s\S]*<TodoList/);
  });
});

describe('the press', () => {
  it('"Stop sharing it" ends it, and the line and the count go', async () => {
    const { f, phone } = await unseen('LAPTOP words'); const was = shows(phone, f.mum);
    expect(await endSharing(phone.f, f.mum, [{ item: ENTRY, type: 'entry' }])).toBeNull();
    expect([count(phone), stillSharedThings(snapOf(phone), f.mum).map((x) => x.type).sort()]).toEqual([[0, 1, 1], ['project', 'todo']]);
    expect(body(phone, 'view')).not.toContain('still shared');
    expect(body(phone, 'view')).toContain('LAPTOP words');
    expect(shows(phone, f.mum)).toEqual(was);
  });

  it('"Stop sharing them all" is one save', async () => {
    const { f, phone } = await unseen(); const save = vi.spyOn(phone.f, 'saveMany');
    expect(await endSharing(phone.f, f.mum, stillSharedThings(snapOf(phone), f.mum))).toBeNull();
    expect(save).toHaveBeenCalledTimes(1);
    expect([count(phone), body(phone, 'all'), body(phone, 'line')]).toEqual([[0, 0, 0], '', '']);
    expect(await endSharing(phone.f, f.mum, ITEMS)).toBeNull();
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('a save refused as too large says so in words and changes nothing', async () => {
    const { f, phone } = await unseen(); const held = snapOf(phone).ledger.facts.size;
    vi.spyOn(phone.f, 'saveMany').mockResolvedValue({ ok: false, reason: 'fact-too-large', size: 300_000, cap: 262_144 });
    expect(await endSharing(phone.f, f.mum, ITEMS)).toBe(TOO_LONG);
    expect([count(phone), snapOf(phone).ledger.facts.size]).toEqual([[1, 1, 1], held]);
  });

  it('another refusal keeps its own words', async () => {
    const { f, phone } = await unseen(); vi.spyOn(phone.f, 'saveMany').mockResolvedValue({ ok: false, reason: 'refused' });
    expect(await endSharing(phone.f, f.mum, ITEMS)).toBe('That could not be saved. Try again.');
  });
});

it('a take-back that a very long version on a losing share stops says so, and changes nothing; a too long text of one\'s own says what it did', async () => {
  const { f, phone, laptop, dad } = await start(); await share(laptop);
  let lo = 20_000, hi = 90_000; const fits = async (n: number) => (await laptop.f.saveMany([{ vaultOwner: f.mum, tierName: 'family', content: { type: 'entry', item: ENTRY, op: 'edit', set: { text: `xyyy${'語'.repeat(n)}` } } }])).ok;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (await fits(mid)) lo = mid; else hi = mid; }
  expect(await fits(lo)).toBe(true); await others(phone, 60); await share(phone); await sync(f);
  expect(keptRequests(snapOf(phone), f.mum, ENTRY, 'entry').length).toBeGreaterThan(0);
  at.device = phone; const actions = new PlanActions(), held = snapOf(phone).ledger.facts.size;
  expect(await actions.editProject(f.mum, PROJECT, { title: 'Garden', description: 'fine', deadline: { kind: 'none' } }, false)).toBe(false);
  expect([actions.error, snapOf(phone).ledger.facts.size]).toEqual([TOO_LONG, held]);
  const own = { ok: false, reason: 'fact-too-large', size: 300_000, cap: 262_144 } as const;
  expect(saveErrorMessage(own)).toMatch(/^That is too large to save/);
}, 120_000);
