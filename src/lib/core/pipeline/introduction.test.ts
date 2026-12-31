import { describe, expect, it, vi } from 'vitest';
import { fakeSigner } from '../../../../test/fake-signer';
import { type PersonName } from '../../../../test/fixtures/family';
import { listDevices, scenario } from '../../../../test/fixtures/scenario';
import { sealedMeta } from '../../../../test/sealed-meta';
import { buildBatchTemplate } from '../batches/batch';
import { fromHex, utf8 } from '../bytes';
import { readFactHeader } from '../crypto/fact-cipher';
import { trustStored, type VerifiedEvent } from '../events/event';
import { type DeviceKey, newDeviceKey, readFactTags } from '../events/fact-event';
import { openFact, sealFact } from '../events/seal';
import { parseWire, wireJson } from '../events/wire';
import { deviceItemId } from '../facts/fields';
import { epochIndexName, epochKeyName, rootKeyName, rootsIndexName } from '../keys/keyring';
import { epochId, rootFingerprint, tierKey } from '../keys/vault';
import { inProcessLocks, insecureSeededRng, memoryKeyStore } from '../ports';
import { type Fathom, openFathom } from '../session';
import { memoryStore } from '../store/memory';
import { type EventRow, META } from '../store/store';

// A device that takes over from the person's earlier ones introduces itself so that everybody who could read them can read it (spec 02 §2, 04 §6): under the oldest key one of them was introduced
// under, not under the newest. Mum restores one backup on a new phone, and then on another, while Dad's phone is off and has only the first key of her family tier.

vi.setConfig({ testTimeout: 60_000 });

const key = (seed: string): DeviceKey => newDeviceKey(insecureSeededRng(`introduction ${seed}`));
const rowOf = (ev: VerifiedEvent, me: string): EventRow => ({ id: ev.id, wire: wireJson(ev), kind: ev.kind, author: ev.pubkey, v: readFactTags(ev)?.tierId ?? null, c: readFactTags(ev)?.counter ?? null, authored: ev.pubkey === me, storedAt: 0 });
const ROOT_2 = '5a'.repeat(32);

/** The family, with this many keys made for Mum's family tier since her phone was set up, and the devices of hers it names. */
function family(epochs: number, more: Record<string, { key: DeviceKey; owner: PersonName }> = {}) {
  const s = scenario(more); s.standardFamily();
  const v = s.fx.vaults.mum, tier = v.tiers.family!, under = (n: number, root = v.root): string => epochId(n, root), fp = rootFingerprint(v.root);
  for (const [i, record] of s.fx.recordEvents.entries()) s.fact('mumPhone', 'mum', 'family', { type: 'family', item: s.fx.familyId, op: i === 0 ? 'create' : 'edit', set: { record } });
  const config = (count: number) => ({ roots: {}, tiers: { [tier]: { name: 'family', epochs: Array.from({ length: count }, (_, i) => ({ id: under(i + 1), root_fp: fp })) } } });
  s.fact('mumPhone', 'mum', 'private', { type: 'vault.config', item: '81'.repeat(16), op: 'create', set: { vault: v.vaultId, ...config(epochs) } }); s.batch('mumPhone');
  return { s, v, tier, under, config, phone: s.fx.devices.mumPhone, mum: s.fx.people.mum, dad: s.fx.people.dad, on: [...s.events] as VerifiedEvent[] };
}
type World = ReturnType<typeof family>;

let time = 1_800_000_000;
const clock = { nowSeconds: () => time++ };
/** A phone of `who` that holds `events`, with the roots a guardian has; `keys`: the keys of Mum's family tier it has, for one that isn't hers. */
async function phone(w: World, who: 'mum' | 'dad', device: DeviceKey, events: readonly VerifiedEvent[], o: { keys?: readonly string[]; roots?: readonly string[] } = {}) {
  const { s, v, tier } = w, person = s.fx.people[who], store = memoryStore(), keyStore = memoryKeyStore(), own = who === 'mum' ? v : s.fx.vaults.dad, roots = o.roots ?? [own.root];
  for (const root of roots) await keyStore.put(rootKeyName(own.vaultId, rootFingerprint(root)), fromHex(root, 32));
  await keyStore.put(rootsIndexName(own.vaultId), utf8(JSON.stringify(roots.map(rootFingerprint))));
  for (const epoch of o.keys ?? []) await keyStore.put(epochKeyName(tier, epoch), tierKey(v.root, epoch, tier));
  if (o.keys) await keyStore.put(epochIndexName(tier), utf8(JSON.stringify(o.keys)));
  await store.commit({ events: { put: events.map((e) => rowOf(e, device.pubkey)) }, meta: await sealedMeta(keyStore, { [META.anchor]: w.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(s.fx.recordEvents.map(wireJson)) }) });
  const signer = fakeSigner({ key: person.key }), f = await openFathom({ store, keyStore, locks: inProcessLocks(), clock, rng: insecureSeededRng(`introduction ${device.pubkey}`), device, person: person.pubkey, signer });
  /** What it wrote itself: each fact with the key it lies under. */
  const wrote = async () => (await store.events()).filter((r) => r.kind === 4460 && r.author === device.pubkey).map((r) => trustStored(parseWire(r.wire))!).sort((a, b) => readFactTags(a)!.counter - readFactTags(b)!.counter)
    .map((event) => ({ event, epoch: readFactHeader(event.content).epochId, content: f.snapshot()!.ledger.openedContent.get(event.id)! }));
  return { f, store, signer, device, wrote };
}
type Restored = Awaited<ReturnType<typeof phone>>;
const takes = (f: Fathom, device: DeviceKey): string => { const b = f.snapshot()!.ledger.devices.get(device.pubkey); return b === undefined ? 'unknown' : b.cut === null ? 'live' : 'removed'; };
/** The keys its own `device` fact and the batch that confirms it lie under, and those of all else it wrote. */
async function under(p: Restored) {
  const all = await p.wrote(), about = all.filter((x) => x.content.type === 'device' && x.content.item === deviceItemId(p.device.pubkey) || x.content.type === 'batch' && (x.content.set!.batch as { tags: string[][] }).tags[0]![1] === p.device.pubkey);
  return { itself: about.map((x) => [x.content.type, x.epoch]), rest: all.filter((x) => !about.includes(x)).map((x) => [x.content.type, x.epoch]) };
}
/** Mum's backup, `events`, restored on a new phone whose recovery runs to its end; what it wrote comes to the relay. */
async function restoredOn(w: World, seed: string, replaces: readonly DeviceKey[] = [w.phone], o: { roots?: readonly string[] } = {}): Promise<Restored> {
  const p = await phone(w, 'mum', key(seed), w.on, o), r = await p.f.recover(p.signer, { replaces: replaces.map((d) => d.pubkey) });
  expect(r).toMatchObject({ ok: true }); w.on.push(...(await p.wrote()).map((x) => x.event)); return p;
}

/** What a device of Mum's writes under any key of her family tier, as a phone of an earlier version may, after what it has written already. */
function writer(w: World, device: DeviceKey) {
  let counter = Math.max(0, ...w.on.filter((e) => e.pubkey === device.pubkey).map((e) => readFactTags(e)!.counter)), l = 5_000;
  return (epoch: string, content: object, root = w.v.root): VerifiedEvent => {
    const event = sealFact({ key: device, tierId: w.tier, epochId: epoch, tierKey: tierKey(root, epoch, w.tier), content: { v: 1, l: String(++l), ...content } as never, counter: ++counter, createdAt: 1_700_000_500, rng: insecureSeededRng(`writer ${counter}`) });
    w.on.push(event); return event;
  };
}
const binds = (d: DeviceKey) => ({ type: 'device', item: deviceItemId(d.pubkey), op: 'create', set: { device: d.pubkey, label: 'Device', platform: 'web' } });
const removes = (w: World, d: DeviceKey, cut = '0') => ({ type: 'device', item: deviceItemId(d.pubkey), op: 'edit', set: { removal: { by: 'identity', cut, event: w.s.fx.signAs('mum', { kind: 4469, created_at: 1_700_000_400, tags: [['p', d.pubkey], ['cut', cut], ['app', 'fathom']], content: '' }) } } });
/** The tablet takes over from her phone, which it removes at `cut`, and introduces itself under this key, as a phone of an earlier version does. */
function tookOver(w: World, tablet: DeviceKey, epoch: string, cut: string): ReturnType<typeof writer> {
  const by = writer(w, tablet), gone = by(epoch, removes(w, w.phone, cut)), itself = by(epoch, { ...binds(tablet), set: { ...binds(tablet).set, record_version: 2 } });
  const batch = w.s.fx.signAs('mum', buildBatchTemplate({ device: tablet.pubkey, n: 1, prev: null, range: [1, 2], factIds: [gone.id, itself.id], saltHex: '6b'.repeat(16), createdAt: 1_700_000_600 }));
  by(epoch, { type: 'batch', item: batch.id.slice(0, 32), op: 'create', set: { batch } }); return by;
}
/** The next version of the record names another root for Mum's vault, as after a removal. */
function rerooted(w: World): void {
  const last = w.s.fx.recordEvents.at(-1)!, body = JSON.parse(last.content) as { version: number; vaults: { pubkey: string; root_fp: string; root_n: number }[] };
  body.version += 1; Object.assign(body.vaults.find((x) => x.pubkey === w.mum.pubkey)!, { root_fp: rootFingerprint(ROOT_2), root_n: 2 });
  w.s.fx.recordEvents.push(w.s.fx.signAs('mum', { kind: 4464, created_at: last.created_at + 1, tags: [], content: JSON.stringify(body) }));
}

describe('how a new phone introduces itself (spec 02 §2, 04 §6)', () => {
  it('under the key the replaced phone was introduced under, not the one it wrote under last, with the batch that confirms it; all else it writes lies under the newest key', async () => {
    const w = family(3); writer(w, w.phone)(w.under(3), { type: 'entry', item: '0a'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'her last' } });
    const p = await restoredOn(w, 'first'), at = await under(p), hers = [...p.f.snapshot()!.ledger.facts.values()].filter((f) => f.author === w.phone.pubkey).sort((a, b) => a.counter - b.counter);
    expect(hers.at(-1)!.epochId).toBe(w.under(3)); expect(at.itself).toEqual([['device', w.under(1)], ['batch', w.under(1)]]);
    // The old phone's removal is also saved where that one was introduced (04 §6); nothing else is.
    expect(at.rest.filter(([, epoch]) => epoch !== w.under(3))).toEqual([['device', w.under(1)]]); expect(at.rest.some(([, epoch]) => epoch === w.under(3))).toBe(true);
  });

  it('so another parent\'s phone that was off while two were set up takes the second for one in use, and knows the first is removed once the second replaced it', async () => {
    const w = family(2), first = await restoredOn(w, 'first'); listDevices(w.s, 'mum', first.device);
    const second = await restoredOn(w, 'second'), his = await phone(w, 'dad', w.s.fx.devices.dadPhone, w.on, { keys: [w.under(1)] });
    expect([w.phone, first.device, second.device].map((d) => takes(his.f, d))).toEqual(['removed', 'removed', 'live']);
  });

  it('a phone that has only the first key reads of it what introduces it, and the removals it carries, nothing else', async () => {
    const w = family(2), p = await restoredOn(w, 'first'), r = await p.f.save({ vaultOwner: w.mum.pubkey, tierName: 'family', content: { type: 'entry', item: '0b'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'later' } } });
    if (!r.ok) throw new Error(JSON.stringify(r));
    const reads = (await p.wrote()).flatMap(({ event }) => { const o = openFact(event, (tier, epoch) => (tier === w.tier && epoch === w.under(1) ? tierKey(w.v.root, epoch, tier) : null)); return o.ok ? [o.fact.content] : []; });
    expect(reads.map((c) => [c.type, c.op, Object.keys(c.set!).sort().join()])).toEqual([['device', 'create', 'device,label,platform,record_version'], ['device', 'edit', 'removal'], ['batch', 'create', 'batch']]);
    // The batch gives how many facts there were by then and a salted hash of each; the ids are on the relay anyway.
    const batch = reads[2]!.set!.batch as { tags: string[][]; content: string }; expect(batch.tags.map((t) => t[0])).toEqual(['device', 'n', 'range']); expect(Object.keys(JSON.parse(batch.content) as object).sort()).toEqual(['h', 'salt', 'v']);
  });

  it('with several earlier devices it is the oldest of their keys, that of one removed long ago included', async () => {
    // As after a second restore by an earlier version: the tablet took over from her phone and introduced itself under the newest key. This recovery replaces only the tablet.
    const tablet = key('tablet'), w = family(3), { fact, cut } = w.s.closeBy('mumPhone', 'mumPhone'); w.on.push(fact); tookOver(w, tablet, w.under(3), cut);
    const p = await restoredOn(w, 'once more', [tablet]); expect([w.phone, tablet].map((d) => takes(p.f, d))).toEqual(['removed', 'removed']);
    expect((await under(p)).itself).toEqual([['device', w.under(1)], ['batch', w.under(1)]]);
  });

  it('keys go by the order in which the record named their roots, then by number, whichever device came first', async () => {
    // Her phone's own introduction isn't here. The tablet, which took over from it, is under the third key of the first root, and the laptop it set up later under the second, or under the first of the next root.
    for (const next of [false, true]) {
      const tablet = key('tablet'), laptop = key('laptop'), w = family(3); w.on.splice(0, w.on.length, ...w.on.filter((e) => e.id !== w.s.events[0]!.id)); const by = tookOver(w, tablet, w.under(3), '0');
      if (next) { rerooted(w); by(epochId(1, ROOT_2), binds(laptop), ROOT_2); } else by(w.under(2), binds(laptop));
      const p = await restoredOn(w, 'first', [tablet, laptop], { roots: next ? [w.v.root, ROOT_2] : [w.v.root] }), at = await under(p), oldest = w.under(next ? 3 : 2);
      expect(at.itself).toEqual([['device', oldest], ['batch', oldest]]); expect(at.rest.some(([, epoch]) => epoch === (next ? epochId(1, ROOT_2) : w.under(3)))).toBe(true);
    }
  });

  it('where the replaced phone\'s introduction isn\'t here, it is the oldest key held', async () => {
    const w = family(3); w.on.splice(0, w.on.length, ...w.on.filter((e) => e.id !== w.s.events[0]!.id)); rerooted(w);
    const both = await phone(w, 'mum', key('both'), w.on, { roots: [w.v.root, ROOT_2] }); expect(both.f.snapshot()!.ledger.devices.has(w.phone.pubkey)).toBe(false);
    expect(await both.f.recover(both.signer)).toMatchObject({ ok: true }); expect((await under(both)).itself).toEqual([['device', w.under(1)], ['batch', w.under(1)]]);
    const later = await phone(w, 'mum', key('later'), w.on, { roots: [ROOT_2] });
    expect(await later.f.recover(later.signer)).toMatchObject({ ok: true }); expect((await under(later)).itself).toEqual([['device', epochId(1, ROOT_2)], ['batch', epochId(1, ROOT_2)]]);
  });

  it('one that takes its recovery up again keeps the introduction it has, and confirms the rest under the newest key', async () => {
    // The managing guardian says yes to an added device of hers after the recovery, so the restored phone counts for nobody until her identity has removed that one too.
    const w = family(3), p = await restoredOn(w, 'first'), added = key('added'), before = (await under(p)).itself; listDevices(w.s, 'mum', added);
    await p.f.setFamily({ anchor: w.mum.pubkey, familyId: w.s.fx.familyId, records: w.s.fx.recordEvents }); expect(takes(p.f, p.device)).toBe('unknown');
    expect(await p.f.recover(p.signer, { asked: [added.pubkey] })).toEqual({ ok: true, removed: [added.pubkey] }); expect(takes(p.f, p.device)).toBe('live');
    expect(before).toEqual([['device', w.under(1)], ['batch', w.under(1)]]); expect((await under(p)).itself).toEqual([...before, ['batch', w.under(3)]]);
  });

  it('while the newest root of the vault isn\'t here, a recovery the person agreed to is stored whole under the older key named for it, the lost phone\'s closing batch too, and the other parent\'s phone takes it', async () => {
    const w = family(3), last = writer(w, w.phone)(w.under(3), { type: 'entry', item: '0a'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'her last' } }); rerooted(w);
    const p = await phone(w, 'mum', key('first'), w.on), replaces = [w.phone.pubkey], signs = () => p.signer.requests.filter((r) => r.method === 'sign_event').length;
    // Not without that word, and not under a key that isn't here: then the signer is asked for nothing.
    for (const older of [undefined, w.under(1, ROOT_2)]) expect(await p.f.recover(p.signer, { replaces, ...(older ? { under: older } : {}) })).toEqual({ ok: false, reason: 'own-root-missing' });
    expect(signs()).toBe(0);
    expect(await p.f.recover(p.signer, { replaces, under: w.under(3) })).toMatchObject({ ok: true, removed: replaces });
    const at = await under(p), wrote = await p.wrote();
    // The configuration's own tier has had one key, the family tier three: the epoch is this tier's.
    expect(at.itself).toEqual([['device', w.under(1)], ['batch', w.under(1)]]); expect(at.rest).toEqual([['batch', w.under(3)], ['device', w.under(3)], ['device', w.under(1)]]);
    expect(p.f.snapshot()!.ledger.status.get(last.id)?.kind).toBe('accepted');
    const dad = await phone(w, 'dad', w.s.fx.devices.dadPhone, [...w.on, ...wrote.map((x) => x.event)], { keys: [1, 2, 3].map((n) => w.under(n)) });
    expect([takes(dad.f, w.phone), takes(dad.f, p.device), dad.f.snapshot()!.ledger.status.get(last.id)?.kind]).toEqual(['removed', 'live', 'accepted']);
    // Nothing the person writes goes there, nor a change to a device, nor a batch by itself, also of the lost phone.
    const closing = wrote.find((x) => x.content.type === 'batch' && x.epoch === w.under(3))!.content;
    for (const content of [{ type: 'entry', item: '0c'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'mine' } }, { type: 'device', item: deviceItemId(p.device.pubkey), op: 'edit', set: { label: 'Mine' } }, { type: 'family', item: w.s.fx.familyId, op: 'edit', set: { record: w.s.fx.recordEvents.at(-1) } },
      { type: 'batch', item: closing.item, op: 'create', set: closing.set }]) expect(await p.f.save({ vaultOwner: w.mum.pubkey, tierName: 'family', epochId: w.under(3), content: content as never }), content.type).toEqual({ ok: false, reason: 'refused', detail: 'named-epoch' });
    expect(await p.f.save({ vaultOwner: w.mum.pubkey, tierName: 'family', content: { type: 'entry', item: '0c'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'mine' } } })).toMatchObject({ ok: false, reason: 'no-key' });
  });

  it('an older key named for a recovery is left aside once the root is here', async () => {
    const w = family(3); rerooted(w);
    const p = await phone(w, 'mum', key('first'), w.on, { roots: [w.v.root, ROOT_2] }), now = w.under(1, ROOT_2);
    expect(await p.f.recover(p.signer, { replaces: [w.phone.pubkey], under: w.under(3) })).toMatchObject({ ok: true });
    expect((await under(p)).rest.map(([, epoch]) => epoch).filter((epoch) => epoch !== now)).toEqual([w.under(1)]);
  });

  it('nothing else can be saved under an older key: no other device\'s fact, no change to its own, no later batch, nothing the person writes', async () => {
    const w = family(2), p = await restoredOn(w, 'first'), me = p.device.pubkey, other = key('other'), owner = w.mum.pubkey, epoch = w.under(1);
    const batch = (device: string, n: number) => ({ type: 'batch', item: '0d'.repeat(16), op: 'create', set: { batch: w.s.fx.signAs('mum', { kind: 4461, created_at: 1_700_000_600, tags: [['device', device], ['n', String(n)], ...(n > 1 ? [['prev', 'ab'.repeat(32)]] : []), ['range', '1', '1']], content: JSON.stringify({ v: 1, salt: '6b'.repeat(16), h: ['ab'.repeat(32)] }) }) } });
    const no = { ok: false, reason: 'refused', detail: 'named-epoch' };
    for (const content of [binds(other), { type: 'device', item: deviceItemId(me), op: 'edit', set: { label: 'Mine' } }, { type: 'device', item: deviceItemId(me), op: 'edit', set: { device: me, label: 'Mine' } }, batch(me, 2), batch(w.phone.pubkey, 1), batch(other.pubkey, 1),
      { type: 'entry', item: '0c'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'mine' } }]) expect(await p.f.save({ vaultOwner: owner, tierName: 'family', epochId: epoch, content: content as never }), JSON.stringify(content)).toEqual(no);
  });
});
