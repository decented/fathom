import { expect, it, vi } from 'vitest';
import { DAY, days, type Device, editEntry, editProject, editTodo, ENTRY, hand, newEntry, newProject, newTodo, OTHER, others, PROJECT, shows, snapOf, sync, tick, tiers, TODO, twoAdults, write } from '../../../../test/fixtures/two-adults';
import * as rules from '../../../../test/fixtures/rules-0.4.0/rules';
import { itemKey } from '../../core';
import { leftOut } from '../../core/model/left-out';
import { counts, shownFacts } from '../../core/model/dropped';
import { stillShared } from '../../core/model/still-shared';
import { insecureSeededRng } from '../../core/ports';
import { deleteEntryRequest } from '../log/requests';
import { deleteItemRequest } from './requests';
import { stopSharingRequests } from './stop-sharing';

// Three devices of one person, used in any order and in touch now and then, while another adult watches and a child's device is set up at the end. Every value written is found nowhere else, so what the family
// holds can be traced to who gave it. It may reach them in two ways only: its writer's device had the item shared when it was written, or the device that shared the item had it on its page. That leans on the
// page, so the page is watched too, by what is known of each value from when it was written: a shared item shows nothing the family wasn't given, and a private one nothing from a device that hadn't seen it move.
// And no value is lost: at the end each is on the page, in a version of it since the last move, or in the list of what the item doesn't show, unless somebody who had it on their page replaced or deleted it.
// In some runs one of the devices is still on 0.4.0, by whose rules it may give or drop more; then the others still agree on tiers and deletions, and give and lose nothing of their own accord.

const old = vi.hoisted(() => ({ now: false }));
vi.mock('../../core/model/model', async (real) => { const now = await real<typeof import('../../core/model/model')>(), then = await import('../../../../test/fixtures/rules-0.4.0/model');
  return { ...now, buildModel: (ledger: Parameters<typeof now.buildModel>[0]) => (old.now ? then : now).buildModel(ledger) }; });
vi.mock('../../core/pipeline/written-on', async (real) => { const now = await real<typeof import('../../core/pipeline/written-on')>(); return { ...now, writtenOn: (...a: Parameters<typeof now.writtenOn>) => (old.now ? a[0] : now.writtenOn(...a)) }; });
vi.mock('../../core/model/dropped', async (real) => { const now = await real<typeof import('../../core/model/dropped')>(); return { ...now, purgeIds: (...a: Parameters<typeof now.purgeIds>) => (old.now ? rules.purgeIds(a[0], a[1], a[2], a[3]) : now.purgeIds(...a)) }; });
vi.mock('../../core/model/kept', async (real) => { const now = await real<typeof import('../../core/model/kept')>(); return { ...now, keptRequests: (...a: Parameters<typeof now.keptRequests>) => (old.now ? [] : now.keptRequests(...a)) }; });

type Kind = 'entry' | 'todo' | 'project';
const IDS = [[ENTRY, 'entry'], [TODO, 'todo'], [PROJECT, 'project']] as const, KINDS = ['entry', 'todo', 'project'] as const, NONE = { entry: null, todo: null, project: null };
/** The values that can be traced: words, dates after 2100, and ids that start like this one. */
const VALUE = /w\d+x|2[1-9]\d\d-\d\d-\d\d|f00d0{20}[0-9a-f]{8}/g, values = (x: unknown): string[] => [...new Set(JSON.stringify(x ?? null).match(VALUE) ?? [])];
const hexOf = (n: number): string => `f00d${n.toString(16).padStart(28, '0')}`, dateOf = (n: number): string => new Date(Date.UTC(2100, 0, 1) + n * DAY * 1000).toISOString().slice(0, 10);
function dice(seed: number) { let a = seed; const next = () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return { of: <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]!, chance: (p: number) => next() < p }; }

/** Who is still on 0.4.0; whether all three devices now and then write and move before any has seen the others; and whether the person shares all they have: nothing is taken back, and all else they write is shared too. */
interface Way { outdated?: Device['name'] | null; storms?: boolean; sharesAll?: boolean }
async function run(seed: number, steps: number, { outdated = null, storms = false, sharesAll = false }: Way = {}) {
  const f = await twoAdults(), d = dice(seed), log: string[] = [], fail = (what: string): never => { throw new Error(`seed ${seed}: ${what}\n${log.join('\n')}`); };
  const as = async <T>(on: Device, act: () => Promise<T>): Promise<T> => { const was = old.now; old.now = on.name === outdated; try { return await act(); } finally { old.now = was; } };
  const open = async (name: Device['name']) => {
    old.now = name === outdated; const on = await f.open(name); old.now = false; const { receive, requestBatch, saveMany } = on.f;
    on.f.receive = (...a) => as(on, () => receive(...a)); on.f.requestBatch = (...a) => as(on, () => requestBatch(...a)); on.f.saveMany = (...a) => as(on, () => saveMany(...a)); return on;
  };
  try {
    const mine = [await open('phone'), await open('laptop'), await open('tablet')], [phone] = mine as [Device], updated = mine.filter((x) => x.name !== outdated), dad = await open('dad');
    await newProject(phone, PROJECT, 'Garden', 'start'); await newTodo(phone, TODO, 'Dig', 'start', PROJECT); await newEntry(phone, ENTRY, 'Day one', 'start', [PROJECT]); if (sharesAll) await newProject(phone, OTHER, 'Shed', '', true); await sync(f);
    const rest = sharesAll ? [OTHER] : [];
    const given = new Set<string>(), replaced = new Set<string>(), all: { value: string; kind: Kind }[] = [], writtenOn = new Map<string, string>(), deleted = new Set<Kind>(), known = new Set<string>(); let n = 0, shares = 0, kept = 0;
    const state = (on: Device, id: string, kind: Kind) => { const s = snapOf(on).model.items.get(itemKey(f.mum, id, kind))?.result.state; return s && !s.tombstoned ? s : null; }, alive = (on: Device, kind: Kind): boolean => tiers(on)[kind] !== null;
    /** The latest `create` of an item in what `on` has opened, whatever the app makes of it. */
    const latest = (on: Device, id: string, kind: Kind) => {
      const s = snapOf(on), creates = [...s.ledger.facts.values()].filter((x) => x.content.item === id && x.content.type === kind && x.content.op === 'create' && !s.model.deleted.has(x.id));
      return creates.length === 0 ? null : creates.reduce((a, b) => (BigInt(b.l) > BigInt(a.l) || (b.l === a.l && b.id > a.id) ? b : a));
    };
    /** The shares of an item that `on` holds and that nothing has ended, whichever of them won. */
    const familyCreates = (on: Device, id: string, kind: Kind): string[] => { const s = snapOf(on); return [...s.ledger.facts.values()].filter((x) => x.content.item === id && x.content.type === kind && x.content.op === 'create' && x.tierName === 'family' && !s.model.deleted.has(x.id) && counts(s, x)).map((x) => x.id); };
    /** One thing a person does on `on`, and by the rules above what of it the family may have and what nobody has lost. */
    const act = async (on: Device, what: string, doIt: () => Promise<string[]>) => {
      const before = IDS.map(([id, kind]) => { const st = state(on, id, kind), shown = shownFacts(snapOf(on), f.mum, id, kind); return { id, kind, fields: { ...st?.fields }, page: values(st?.fields), had: values(shown.map((x) => x.content.set)), under: shown[0]?.id, shares: shown[0]?.tierName === 'family' ? familyCreates(on, id, kind) : [] }; });
      log.push(`${on.name} ${what}`); let ids: string[];
      // 0.4.0 lets nobody take back a move of its own within the week before the old facts are erased.
      try { ids = await as(on, doIt); } catch (e) { if (on.name === outdated && String(e).includes('would-unaccept-own')) { log.push('  refused'); return; } throw e; }
      const made = ids.map((id) => snapOf(on).ledger.facts.get(id)!);
      for (const { id, kind, fields, page, had, under, shares: held } of before) {
        const facts = made.filter((x) => x.content.item === id && x.content.type === kind), create = facts.find((x) => x.content.op === 'create'), changes = create ? [create] : facts;
        if (create) {
          for (const w of had) if (!page.includes(w)) replaced.add(w); // an earlier version, which a move doesn't take along
          for (const w of page) if (!values(create.content.set).includes(w)) replaced.add(w);
          if (create.tierName === 'private') for (const x of held) known.add(x);
          if (create.tierName === 'family') { shares++; for (const w of page) given.add(w); }
        }
        for (const x of changes) {
          if (x.content.op === 'tombstone') deleted.add(kind);
          for (const [k, v] of Object.entries(x.content.set ?? {})) for (const w of values(fields[k])) if (!values(v).includes(w)) replaced.add(w);
          for (const w of values(x.content.set)) if (!page.includes(w) && !all.some((y) => y.value === w)) { all.push({ value: w, kind }); writtenOn.set(w, create ? create.id : under!); if (x.tierName === 'family') given.add(w); }
        }
        if (create) for (const x of facts) if (x !== create && x.tierName === 'private' && create.tierName === 'private' && x.content.op === 'edit') kept++;
      }
      if (on.name !== outdated) return;
      // What a device on 0.4.0 puts in the family's tier, and what its purges name, is by its own rules.
      for (const x of made) { if (x.tierName === 'family') for (const w of values(x.content.set)) given.add(w); if (x.content.type === 'purge') for (const id of x.content.set!.ids as string[]) for (const w of values(snapOf(on).ledger.facts.get(id)?.content.set)) replaced.add(w); }
    };
    const watch = (w: Device) => {
      for (const c of snapOf(w).ledger.openedContent.values()) for (const x of values(c)) if (!given.has(x)) fail(`${w.name} holds ${x}`);
      // Nor does it point to words the person has withdrawn or that lost: the list of what an item doesn't show is the owner's.
      for (const [id, kind] of IDS) if (leftOut(snapOf(w), f.mum, id, kind, w.person).length > 0) fail(`${w.name} lists words of the ${kind}`);
    };
    const pages = () => { for (const on of updated) for (const [id, kind] of IDS) {
      const create = latest(on, id, kind), st = state(on, id, kind); if (!create || !st) continue;
      // An edit by 0.4.0 has no mark, so a private item may show one that was written before it moved.
      for (const x of values(st.fields)) if (create.tierName === 'family' ? !given.has(x) : outdated === null && !values(create.content.set).includes(x) && writtenOn.get(x) !== create.id) fail(`${on.name} shows ${x} in the ${create.tierName} ${kind}`);
    } };
    const lost = () => { for (const on of updated) for (const { value, kind } of all) {
      const id = IDS.find(([, k]) => k === kind)![0], s = snapOf(on); if (deleted.has(kind) || replaced.has(value)) continue;
      const held = [state(on, id, kind)?.fields, shownFacts(s, f.mum, id, kind).map((x) => x.content.set), leftOut(s, f.mum, id, kind, f.mum).map((p) => p.fields)];
      if (!held.some((x) => values(x).includes(value))) fail(`${on.name} lost ${value} of the ${kind}`);
    } };
    const writes = (on: Device) => {
      const kind = d.of(KINDS), word = `w${++n}x`, id = IDS.find(([, k]) => k === kind)![0]; if (!alive(on, kind)) return Promise.resolve();
      const set = (what: Record<string, unknown>) => () => write(on, [{ vaultOwner: f.mum, tierName: tiers(on)[kind]!, content: { type: kind, item: id, op: 'edit', set: what } }]);
      if (d.chance(0.55)) return act(on, `writes ${word} in the ${kind}`, () => (kind === 'entry' ? editEntry(on, { text: word }) : kind === 'todo' ? editTodo(on, { notes: word }) : editProject(on, { description: word })));
      if (kind === 'project') return act(on, `sets a status and the date ${dateOf(n)} on the project`, set({ status: d.of(['active', 'done', 'archived']), deadline: { kind: 'hard', date: dateOf(n) } }));
      if (kind === 'todo') return act(on, `sets the date ${dateOf(n)} on the to-do`, set({ deadline: { kind: 'soft', date: dateOf(n) } }));
      const photo = { media_id: hexOf(n), type: 'photo', mime: 'image/jpeg', size: 10, sha256: 'ab'.repeat(32), key: 'cd'.repeat(32) }, spoken = { media_id: hexOf(n + 0x10000), type: 'audio', mime: 'audio/webm', size: 10, sha256: 'ac'.repeat(32), key: 'ce'.repeat(32), transcript: word };
      return d.of([() => act(on, `puts the photo ${hexOf(n)} and the recording ${word} in the entry`, set({ media: [photo, spoken] })), () => act(on, `sets the date ${dateOf(n)} on the entry`, set({ date: dateOf(n) })),
        // Another project of the person's, beside the one that is shared or instead of it: then the entry moves by itself.
        () => act(on, `links the entry to ${hexOf(n)}`, () => editEntry(on, { projectIds: [...(d.chance(0.7) ? [PROJECT] : []), hexOf(n), ...rest] }))])();
    };
    const moves = async (on: Device) => { const shared = tiers(on).project === 'family'; if (!(shared && sharesAll)) await act(on, shared ? 'unshares' : 'shares', () => editProject(on, { shared: !shared })); };
    /** All three write and move the item before any of them has seen the others. */
    const storm = async () => {
      log.push('storm');
      for (const on of [...mine].sort(() => (d.chance(0.5) ? 1 : -1))) {
        if (d.chance(0.5)) { log.push(`${on.name} writes on`); await others(on, d.of([1, 4, 9]), rest); } if (d.chance(0.7)) await writes(on);
        if (alive(on, 'project') && d.chance(0.85)) { await moves(on); if (d.chance(0.25) && alive(on, 'project')) await moves(on); } if (d.chance(0.6)) await writes(on);
        if (d.chance(0.2) && alive(on, 'todo')) await act(on, 'ticks', () => tick(on, d.of(['tick', 'untick'] as const)));
      }
      if (d.chance(0.6)) { log.push('all in step'); await sync(f); } else { const from = d.of(mine), to = d.of(mine.filter((x) => x !== from)); log.push(`${from.name} -> ${to.name}`); await hand(from, to, f.sent); }
    };
    const someDays = async () => { await days(f, 1, rest); await f.clock.advance(8 * DAY * 1000); await days(f, 1, rest); };
    for (let i = 0; i < steps; i++) {
      if (storms && d.chance(0.15)) { await storm(); watch(dad); pages(); continue; }
      const on = d.of(mine);
      if (d.chance(0.4)) await writes(on);
      else if (d.chance(0.4)) { if (!alive(on, 'project')) continue; await moves(on); const late = d.of(mine.filter((x) => x !== on));
        // Somebody who changes their mind at once: the other devices see neither move until later. One of them has written more, so what it writes now sorts after both moves.
        if (d.chance(0.3)) { await moves(on); log.push(`${late.name} writes on, and to ${on.name}`); await others(late, 6, rest); await writes(late); await hand(late, on, f.sent); }
        // Or the same move made on another device, which has something newer.
        else if (d.chance(0.5) && alive(late, 'project')) { await writes(late); await moves(late); if (d.chance(0.5)) await sync(f); } }
      else if (d.chance(0.12)) { if (alive(on, 'todo')) await act(on, 'ticks', () => tick(on, d.of(['tick', 'untick'] as const))); }
      else if (d.chance(0.12)) { log.push(`${on.name} writes on`); await others(on, 3, rest); }
      else if (d.chance(0.05)) { log.push('some days'); await someDays(); }
      else if (d.chance(0.05)) { const kind = d.of(KINDS); if (alive(on, kind)) await act(on, `deletes the ${kind}`, () => write(on, [kind === 'entry' ? deleteEntryRequest(snapOf(on), f.mum, ENTRY) : deleteItemRequest(snapOf(on), f.mum, kind === 'todo' ? TODO : PROJECT, kind)])); }
      else { const to = d.of([...mine, dad].filter((x) => x !== on)); log.push(`${on.name} -> ${to.name}`); await hand(on, to, f.sent); }
      watch(dad); pages();
    }
    const agree = () => { for (const on of mine) expect(tiers(on), log.join('\n')).toEqual(tiers(phone)); for (const on of updated) expect(shows(on, f.mum), log.join('\n')).toEqual(shows(updated[0]!, f.mum)); };
    log.push('all in step'); await sync(f); watch(dad); pages(); agree(); lost();
    const listed = () => IDS.reduce((sum, [id, kind]) => sum + leftOut(snapOf(updated[0]!), f.mum, id, kind, f.mum).length, 0);
    const before = listed(); log.push('some days'); await someDays(); watch(dad); pages(); agree(); lost();
    const bare = listed() > 0 && ![...snapOf(phone).ledger.facts.values()].some((x) => x.vaultOwner === f.mum && x.tierName === 'private') ? 1 : 0;
    // A device set up now is given what is shared, and nothing that was taken back or deleted.
    const child = await open('child'); await sync(f); watch(child); const seen = shows(child, f.mum), now = shows(updated[0]!, f.mum); let ended = 0, late = 0;
    for (const [id, kind] of IDS) {
      if (tiers(phone)[kind] === 'family') { expect(seen[kind], log.join('\n')).toBe(now[kind]); continue; }
      // Known limit: a share that sorts before a take-back made without having seen it isn't ended by that one, only by the next (05 §7). One that the device taking it back held has no such excuse.
      const left = alive(phone, kind) ? familyCreates(updated[0]!, id, kind) : []; if (left.length > 0 && !left.some((x) => known.has(x))) { late++; continue; }
      ended++; if (seen[kind] !== NONE[kind]) fail(`the child's device shows the ${kind}, which is ${tiers(phone)[kind] ?? 'deleted'}`);
    }
    // The person sees such a share, whatever it says, and ends it. Then nothing private is given to a device set up after that either, and still nobody has lost anything.
    const still = (on: Device) => IDS.filter(([id, kind]) => stillShared(snapOf(on), f.mum, id, kind).length > 0).map(([item, type]) => ({ item, type })), press = d.of(updated); let pressed = 0;
    for (const on of updated) expect(still(on).length, log.join('\n')).toBe(IDS.filter(([id, kind]) => tiers(on)[kind] === 'private' && familyCreates(on, id, kind).length > 0).length);
    if (outdated === null && still(press).length > 0) {
      pressed = still(press).length; await act(press, 'stops sharing', () => write(press, stopSharingRequests({ snap: snapOf(press), owner: f.mum, items: still(press), rng: insecureSeededRng(`press ${seed}`) })));
      log.push('all in step'); await sync(f); pages(); agree(); lost(); await someDays(); pages(); agree(); lost(); for (const on of updated) expect(still(on), log.join('\n')).toEqual([]);
      const next = await open('child'); await sync(f); watch(next); for (const [, kind] of IDS) if (tiers(phone)[kind] !== 'family' && shows(next, f.mum)[kind] !== null) fail(`the child's second device shows the ${kind}, which nobody shares`);
    }
    return { values: all.length, given: given.size, shares, listed: before, kept, ended, late, bare, pressed, deleted: deleted.size };
  } finally { old.now = false; await f.close(); }
}

const STEPS = 40, RUNS: [number, Way?][] = [[1], [2], [3], [4, { outdated: 'tablet' }],
  // Here a device writes on over another's words, which had replaced its own unseen.
  [90028, { storms: true }],
  // And here nothing private is left at the end, while a share that lost still holds words.
  [7, { storms: true, sharesAll: true }]];
it('gives the family no value that wasn\'t shared, takes back what was, and the person loses none', async () => {
  const seen: Awaited<ReturnType<typeof run>>[] = []; for (const [seed, way] of RUNS) seen.push(await run(seed, STEPS, way));
  // Not idle runs: values that stayed private, shares, values that a share left out, losing shares that a take-back ended, a list in a vault with nothing private in it, shares that the person ended at the end, and items that were taken back or deleted at the end.
  const sum = (k: keyof (typeof seen)[number]) => seen.reduce((t, x) => t + x[k], 0);
  expect(sum('shares')).toBeGreaterThan(RUNS.length); expect(sum('values') - sum('given')).toBeGreaterThan(RUNS.length); for (const k of ['listed', 'kept', 'ended', 'bare', 'pressed', 'deleted'] as const) expect(sum(k), k).toBeGreaterThan(0);
}, 240_000);
