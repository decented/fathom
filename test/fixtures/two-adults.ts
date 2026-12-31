import { epochId, tierKey } from '../../src/lib/core/keys/vault';
import { epochIndexName, epochKeyName } from '../../src/lib/core/keys/keyring';
import { utf8 } from '../../src/lib/core/bytes';
import type { DeviceKey } from '../../src/lib/core/events/fact-event';
import { fromHex, inProcessLocks, memoryKeyStore, memoryStore, META, newDeviceKey, openFathom, parseWire, readFactTags, rootFingerprint, rootKeyName, type SaveRequest, type TierName, type VerifiedEvent, wireJson } from '../../src/lib/core';
import { insecureSeededRng } from '../../src/lib/core/ports';
import { browserEndpointCodec } from '../../src/lib/platform/browser/sync-endpoint';
import { currentTier, deleteEntryRequest, editEntryRequests, newEntryRequests } from '../../src/lib/ui/log/requests';
import { deleteItemRequest, editProjectRequests, editTodoRequests, newProjectRequest, newTodoRequest, tickRequest, tierOf } from '../../src/lib/ui/plan/requests';
import { entryDetail, projectDetail, projects, todoById } from '../../src/lib/views';
import { fakeClock, fakeSigner } from '../fake-signer';
import { sealedMeta } from '../sealed-meta';
import { scenario } from './scenario';

// A made-up family of two adults on real sessions: Mum's phone, her laptop, a tablet she may set up later, Dad's phone and a child's. Dad's keys and the child's open Mum's family tier and never her private
// one, so what their sessions have opened is what the family was given. The requests and the views are the app's own; the test carries the events from one device to another.

export type Name = 'phone' | 'laptop' | 'tablet' | 'dad' | 'child';
export interface Device { name: Name; f: Awaited<ReturnType<typeof openFathom>>; store: ReturnType<typeof memoryStore>; keyStore: ReturnType<typeof memoryKeyStore>; reads: ReadonlySet<string>; person: string; key: DeviceKey; /** Closes the app and opens it again on the same store. */ reopen(): Promise<void> }
export type Family = Awaited<ReturnType<typeof twoAdults>>;
export const DAY = 86_400, START = 1_700_001_000;
export const idOf = (n: number): string => n.toString(16).padStart(32, '0');
export const PROJECT = idOf(0xa1), OTHER = idOf(0xa2), ENTRY = idOf(0xe1), TODO = idOf(0xd1);
const CLOCK = { nowSec: 1_800_000_000, tz: 'UTC' }, NONE = { kind: 'none' as const };

export async function twoAdults() {
  const laptopKey = newDeviceKey(insecureSeededRng('mum laptop')), tabletKey = newDeviceKey(insecureSeededRng('mum tablet'));
  const sc = scenario({ mumLaptop: { key: laptopKey, owner: 'mum' }, mumTablet: { key: tabletKey, owner: 'mum' } });
  sc.standardFamily(); sc.bindChild('mumPhone', laptopKey); sc.bindChild('mumPhone', tabletKey); sc.batch('mumPhone');
  const keys: Record<Name, DeviceKey> = { phone: sc.fx.devices.mumPhone, laptop: laptopKey, tablet: tabletKey, dad: sc.fx.devices.dadPhone, child: sc.fx.devices.samPhone };
  const { mum, dad } = sc.fx.people, clock = fakeClock(START * 1000), all: Device[] = [], sent = new Map<string, { v: string; wire: string }>();

  async function open(name: Name): Promise<Device> {
    const who = name === 'dad' ? 'dad' : name === 'child' ? 'sam' : 'mum', person = sc.fx.people[who], key = keys[name], { mum: mumVault, dad: dadVault, sam, ada } = sc.fx.vaults;
    const store = memoryStore(), keyStore = memoryKeyStore(), own = who === 'sam' ? [] : [sc.fx.vaults[who], sam, ada];
    for (const v of own) await keyStore.put(rootKeyName(v.vaultId, rootFingerprint(v.root)), fromHex(v.root, 32));
    // Another person's tier is read with the epoch key they gave (04 §5), never with their root; so is a child's own on the child's device.
    const given = [...(who === 'sam' ? [[sam, sam.tiers.own!] as const] : []), ...(who === 'mum' ? [] : [[mumVault, mumVault.tiers.family!] as const]), ...(who === 'dad' ? [] : [[dadVault, dadVault.tiers.family!] as const])];
    for (const [vault, tier] of given) {
      const epoch = epochId(1, vault.root);
      await keyStore.put(epochKeyName(tier, epoch), tierKey(vault.root, epoch, tier));
      await keyStore.put(epochIndexName(tier), utf8(JSON.stringify([epoch])));
    }
    const reads = new Set([...own.flatMap((v) => Object.values(v.tiers)), ...given.map(([, tier]) => tier)]), mine = sc.events.filter((e) => e.pubkey === key.pubkey).map((e) => readFactTags(e)!.counter);
    await store.commit({
      events: { put: sc.events.filter((e) => reads.has(readFactTags(e)!.tierId)).map((e) => { const t = readFactTags(e)!; return { id: e.id, wire: wireJson(e), kind: e.kind, author: e.pubkey, v: t.tierId, c: t.counter, authored: e.pubkey === key.pubkey, storedAt: 0 }; }) },
      meta: await sealedMeta(keyStore, { [META.anchor]: mum.pubkey, [META.familyId]: sc.fx.familyId, [META.records]: JSON.stringify(sc.fx.recordEvents.map(wireJson)), [META.counter]: String(Math.max(0, ...mine)) }),
    });
    let opened = 0;
    const start = () => openFathom({ store, keyStore, locks: inProcessLocks(), clock, rng: insecureSeededRng(`two adults ${name}${opened++ || ''}`), device: key, person: person.pubkey, signer: who === 'sam' ? null : fakeSigner({ key: person.key, clock }),
      outboxEndpoints: browserEndpointCodec, outboxMediaPolicy: { revision: () => 'agreed', decide: () => 'upload' } });
    const device: Device = { name, f: await start(), store, keyStore, reads, person: person.pubkey, key, reopen: async () => { await device.f.close(); device.f = await start(); } };
    all.push(device);
    return device;
  }
  /** A relay that ignored every request to delete: `to` gets all that was ever handed over and that it can open. */
  async function relay(to: Device): Promise<void> { await to.f.receive([...sent.values()].filter((x) => to.reads.has(x.v)).map((x) => parseWire(x.wire))); }
  return { sc, mum: mum.pubkey, dad: dad.pubkey, clock, all, sent, relay, open, close: async () => { for (const d of all) await d.f.close(); } };
}

export const snapOf = (d: Device) => d.f.snapshot()!;
/** What `from` has written goes to `to`, as far as `to` has the tier's key: a device asks for no other. */
export async function hand(from: Device, to: Device, sent?: Map<string, { v: string; wire: string }>): Promise<void> {
  const have = new Set([...(await to.store.events()).map((r) => r.id), ...(await to.store.deletedRows()).map((r) => r.id)]);
  const rows = (await from.store.events()).filter((r) => r.authored && r.kind === 4460 && r.v !== null && to.reads.has(r.v) && !have.has(r.id));
  for (const r of rows) sent?.set(r.id, { v: r.v!, wire: r.wire });
  if (rows.length > 0) await to.f.receive(rows.map((r) => parseWire(r.wire)));
}
/** Every device gets what every other has written. */
export async function sync(f: Family): Promise<void> { for (const from of f.all) for (const to of f.all) if (from !== to) await hand(from, to, f.sent); }
/** Days of ordinary use: each device writes something of its own, has it signed for, and the others get it. What a move or a deletion left is then really erased. Mum's entries of those days are private, or linked to `links`. */
export async function days(f: Family, n: number, links: string[] = []): Promise<void> {
  for (let i = 0; i < n; i++) {
    await f.clock.advance(DAY * 1000);
    // One batch a day: a batch is itself a change that the next one covers, so asking until nothing is left would never end.
    for (const d of f.all.filter((x) => x.name !== 'child')) { await others(d, 1, d.person === f.mum ? links : []); const asked = await d.f.requestBatch(); if (asked?.state !== 'signed') throw new Error(`the batch was not signed: ${asked?.state}`); }
    await sync(f);
  }
}

// ---- what a person does on a screen ----
const formRng = insecureSeededRng('forms');
export async function write(d: Device, reqs: readonly (SaveRequest | null)[]): Promise<string[]> {
  if (reqs.length === 0 || reqs.includes(null)) throw new Error('nothing to save');
  const r = await d.f.saveMany(reqs as SaveRequest[]);
  if (!r.ok) throw new Error(`save refused: ${JSON.stringify(r)}`);
  return r.events.map((e: VerifiedEvent) => e.id);
}
const isShared = (d: Device) => (id: string): boolean => projects(snapOf(d), d.person, d.person).find((r) => r.id === id)?.shared === true;
export const newProject = (d: Device, id: string, title: string, description: string, shared = false) => write(d, [newProjectRequest(snapOf(d), d.person, id, { title, description, deadline: NONE }, shared)]);
export const newTodo = (d: Device, id: string, title: string, notes: string, projectId: string) => write(d, [newTodoRequest(snapOf(d), d.person, id, { title, notes, projectId, deadline: NONE })]);
export const newEntry = (d: Device, id: string, title: string, text: string, projectIds: string[]) => write(d, newEntryRequests({ snap: snapOf(d), owner: d.person, id, blobs: [], newProjects: [],
  values: { date: '2026-01-01', title, text, media: [], projectIds }, sharedProjectLinked: projectIds.some(isShared(d)) }));
export function editEntry(d: Device, change: { title?: string; text?: string; projectIds?: string[] }, id = ENTRY) {
  const form = entryDetail(snapOf(d), d.person, id, d.person)!.form, base = { date: form.date, title: form.title ?? '', text: form.text, media: [], projectIds: form.projectIds, turns: form.turns };
  return write(d, editEntryRequests({ snap: snapOf(d), owner: d.person, id, values: { ...base, mode: 'write', ...change }, blobs: [], newProjects: [], base, rng: formRng, isShared: isShared(d) }));
}
export function editTodo(d: Device, change: { title?: string; notes?: string; projectId?: string }, id = TODO) {
  const row = todoById(snapOf(d), d.person, id, CLOCK, d.person)!, base = { title: row.title, notes: row.notes ?? '', projectId: row.projectId ?? '', deadline: row.deadline };
  return write(d, editTodoRequests({ snap: snapOf(d), owner: d.person, id, values: { ...base, ...change }, base, rng: formRng }));
}
export function editProject(d: Device, change: { title?: string; description?: string; shared?: boolean }, id = PROJECT) {
  const row = projectDetail(snapOf(d), d.person, id, d.person)!.project, base = { title: row.title, description: row.description ?? '', deadline: row.deadline, shared: row.shared };
  const { shared = base.shared, ...rest } = change;
  return write(d, editProjectRequests({ snap: snapOf(d), owner: d.person, id, values: { ...base, ...rest }, shared, base, rng: formRng }));
}
export const tick = (d: Device, op: 'tick' | 'untick' = 'tick') => write(d, [tickRequest(snapOf(d), d.person, TODO, op)]);
export const remove = (d: Device) => write(d, [deleteEntryRequest(snapOf(d), d.person, ENTRY), deleteItemRequest(snapOf(d), d.person, TODO, 'todo'), deleteItemRequest(snapOf(d), d.person, PROJECT, 'project')]);
let filler = 0x1000;
/** Other entries, private unless one of `links` is a shared project: how a device comes to have written more than another. */
export async function others(d: Device, n: number, links: string[] = []): Promise<void> { for (let i = 0; i < n; i++) await newEntry(d, idOf(++filler), 'other', `other ${filler}`, links); }

// ---- what a device shows and holds ----
/** Mum's entry, to-do and project as this device's screens read them: null for one it has not. */
export function shows(d: Device, owner: string) {
  const s = snapOf(d);
  return { entry: entryDetail(s, owner, ENTRY, d.person)?.form.text ?? null, todo: todoById(s, owner, TODO, CLOCK, d.person)?.notes ?? null, project: projectDetail(s, owner, PROJECT, d.person)?.project.description ?? null };
}
export const isDone = (d: Device, owner: string): boolean | null => todoById(snapOf(d), owner, TODO, CLOCK, d.person)?.done ?? null;
export const tiers = (d: Device): Record<'entry' | 'todo' | 'project', TierName | null> => ({ entry: currentTier(snapOf(d), d.person, ENTRY), todo: tierOf(snapOf(d), d.person, TODO, 'todo'), project: tierOf(snapOf(d), d.person, PROJECT, 'project') });
/** How many of the facts this device has opened hold `words`, whether or not a screen shows them. */
export const reads = (d: Device, words: string): number => [...snapOf(d).ledger.openedContent.values()].filter((c) => JSON.stringify(c).includes(words)).length;
/** Which of these facts are still stored on this device. */
export async function stored(d: Device, ids: readonly string[]): Promise<string[]> { const have = new Set((await d.store.events()).map((r) => r.id)); return ids.filter((id) => have.has(id)); }
