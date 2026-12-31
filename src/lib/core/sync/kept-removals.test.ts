import * as nip44 from 'nostr-tools/nip44';
import { afterEach, describe, expect, it } from 'vitest';
import { signDeterministic } from '../../../../test/deterministic-sign';
import { listDevices, scenario } from '../../../../test/fixtures/scenario';
import { sealedMeta } from '../../../../test/sealed-meta';
import { KEPT_OF_STRANGERS, KEPT_PER_SENDER, KEPT_PER_SIGNER, KEPT_REMOVALS_NAME, keepRemovals, readKeptRemovals, signedRemoval } from '../bindings/kept-removals';
import { removedHere } from '../bindings/signer-only';
import { fromHex, toHex } from '../bytes';
import type { VerifiedEvent } from '../events/event';
import { newDeviceKey, readFactTags, type DeviceKey } from '../events/fact-event';
import { openFact, sealFact } from '../events/seal';
import { wireJson } from '../events/wire';
import { epochIndexName, epochKeyName, rootKeyName, rootsIndexName } from '../keys/keyring';
import { epochId, rootFingerprint, tierKey } from '../keys/vault';
import { buildLedger } from '../model/ledger';
import { fixedClock, inProcessLocks, insecureSeededRng, memoryKeyStore } from '../ports';
import { openFathom, type Fathom } from '../session';
import { memoryStore } from '../store/memory';
import { META, type EventRow } from '../store/store';
import { browserEndpointCodec } from '../../platform/browser/sync-endpoint';

// Removals an identity signed are kept apart from the facts that carry them, and count wherever this device judges a device (spec 02 §4 "Kept removals", "Removed here").

const NOW = 1800000000, cores: Fathom[] = [], TABLET = newDeviceKey(insecureSeededRng('kept tablet')), LAPTOP = newDeviceKey(insecureSeededRng('kept laptop'));
const WRONG = 'ee'.repeat(32), OTHER = 'dd'.repeat(32), OTHER_EPOCH = 'e1-0badc0de';
afterEach(async () => { for (const core of cores.splice(0)) await core.close(); });
type S = ReturnType<typeof scenario>;
const enc = (v: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(v));
const row = (event: VerifiedEvent): EventRow => ({ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey, v: readFactTags(event)?.tierId ?? null, c: readFactTags(event)?.counter ?? null, authored: false, storedAt: NOW });
const entry = (n: number) => ({ type: 'entry' as const, item: n.toString(16).padStart(32, '0'), op: 'create' as const, set: { date: '2026-01-01', mode: 'write', text: `entry ${n}` } });
/** The signed removal alone, as a notice or the sign queue has it. */
const signed = (s: S, who: 'mum' | 'dad', device: string, cut: string) => s.fx.signAs(who, { kind: 4469, created_at: NOW, tags: [['p', device], ['cut', cut], ['app', 'fathom']], content: '' });
const byAnyone = (n: number, device: string, cut = '0') => signDeterministic({ kind: 4469, created_at: NOW, tags: [['p', device], ['cut', cut], ['app', 'fathom']], content: '' }, newDeviceKey(insecureSeededRng(`anyone ${n}`)).secretKey);
const lastCut = (s: S, by: string): string => { const c = s.events.filter((e) => e.pubkey === by).flatMap((e) => { const r = openFact(e, s.fx.keyFor); return r.ok && r.fact.content.type === 'batch' ? [r.fact.content] : []; }); return c.length === 0 ? '0' : `${c.length}:${(c.at(-1)!.set!['batch'] as { id: string }).id}`; };

let nn = 0;
function message(o: { by: DeviceKey; to: string; binding: string; vault: string; tier: string; epochs: Record<string, string> }): string {
  const rng = insecureSeededRng(`kept ${++nn}`), ephemeral = newDeviceKey(rng), key = nip44.getConversationKey(o.by.secretKey, o.to), outer = nip44.getConversationKey(ephemeral.secretKey, o.to);
  const inner = signDeterministic({ kind: 4462, created_at: NOW, tags: [['p', o.to], ['e', o.binding]], content: nip44.encrypt(JSON.stringify({ v: 1, type: 'epochs', vault: o.vault, tiers: { [o.tier]: o.epochs } }), key, rng.bytes(32)) }, o.by.secretKey);
  const seal = signDeterministic({ kind: 13, created_at: NOW, tags: [], content: nip44.encrypt(wireJson(inner), key, rng.bytes(32)) }, o.by.secretKey);
  return wireJson(signDeterministic({ kind: 1059, created_at: NOW, tags: [['p', o.to]], content: nip44.encrypt(wireJson(seal), outer, rng.bytes(32)) }, ephemeral.secretKey));
}
async function open(s: S, device: DeviceKey, person: string, events: readonly VerifiedEvent[], keysIn: (keys: ReturnType<typeof memoryKeyStore>) => Promise<void>) {
  const keys = memoryKeyStore(), store = memoryStore(); await keysIn(keys);
  const top = Math.max(0, ...events.filter((e) => e.pubkey === device.pubkey).map((e) => readFactTags(e)!.counter));
  await store.commit({ events: { put: events.map(row) }, meta: await sealedMeta(keys, { [META.anchor]: s.fx.people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(s.fx.recordEvents.map(wireJson)), [META.counter]: String(top) }) });
  const go = async () => { const core = await openFathom({ store, keyStore: keys, device, person, signer: null, locks: inProcessLocks(), clock: fixedClock(NOW), rng: insecureSeededRng('kept core'), outboxEndpoints: browserEndpointCodec, pause: async () => {}, closeWaitMs: 0 }); cores.push(core); return core; };
  let core = await go();
  const ledger = () => core.snapshot()!.ledger;
  return { keys, store, ledger, core: () => core, reopen: async () => { await core.close(); core = await go(); },
    offer: async (wire: string) => { const r = await core.acceptDeviceEpochEnvelope(wire, { expectedRecord: ledger().record.eventId }); return r.kind === 'accepted' ? 'accepted' : `${r.kind} ${r.reason}`; },
    is: (d: DeviceKey) => (removedHere(ledger(), d.pubkey) ? 'removed' : ledger().devices.has(d.pubkey) ? 'live' : 'unknown'),
    binding: () => ledger().devices.get(device.pubkey)!.bindingFactId };
}

/**
 * Dad's phone beside Mum's devices: her first phone, which bound itself, bound her tablet and laptop, and is bound once more in a fact under an epoch key of its own; and the facts in which
 * her tablet removed the laptop and then the phone. `key`: Dad's phone already holds the family's right first key, from nobody it noted. `both`: the
 * record lists her tablet under Dad too.
 */
async function family(o: { key?: boolean; both?: boolean } = {}) {
  const s = scenario({ mumTablet: { key: TABLET, owner: 'mum' }, mumLaptop: { key: LAPTOP, owner: 'mum' } }); s.standardFamily(); listDevices(s, 'mum', TABLET); listDevices(s, 'mum', LAPTOP); if (o.both) listDevices(s, 'dad', TABLET);
  s.bindChild('mumPhone', TABLET); s.bindChild('mumPhone', LAPTOP); s.batch('mumPhone');
  const { mum, dad } = s.fx.vaults, tier = mum.tiers.family!, e1 = epochId(1, mum.root), first = s.fx.devices.mumPhone, honest = [...s.events], cut = lastCut(s, first.pubkey);
  const { sealWith } = s.fx, rng = insecureSeededRng('other'), from = s.events.length;
  s.fx.sealWith = (_key, _owner, _tierName, content, counter) => sealFact({ key: first, tierId: tier, epochId: OTHER_EPOCH, tierKey: fromHex(OTHER, 32), content: { v: 1, ...content } as never, counter, createdAt: NOW, rng });
  for (const e of honest.filter((x) => x.pubkey === first.pubkey)) { const r = openFact(e, s.fx.keyFor); if (r.ok && r.fact.content.type === 'batch') s.fact('mumPhone', 'mum', 'family', { type: 'batch', item: r.fact.content.item, op: 'create', set: r.fact.content.set! } as never); }
  s.selfBind('mumPhone', 1); s.fx.sealWith = sealWith;
  const again = s.events.slice(from), a = s.events.length;
  s.removeByIdentity(TABLET, LAPTOP, 'mum', '0'); s.batch(TABLET); const laptopGone = s.events.slice(a), b = s.events.length;
  s.removeByIdentity(TABLET, 'mumPhone', 'mum', cut); s.batch(TABLET); const phoneGone = s.events.slice(b);
  const phone = await open(s, s.fx.devices.dadPhone, s.fx.people.dad.pubkey, [...honest, ...again], async (keys) => {
    const fp = rootFingerprint(dad.root); await keys.put(rootKeyName(dad.vaultId, fp), fromHex(dad.root, 32)); await keys.put(rootsIndexName(dad.vaultId), enc([fp]));
    if (o.key) { await keys.put(epochKeyName(tier, e1), tierKey(mum.root, e1, tier)); await keys.put(epochIndexName(tier), enc([e1])); }
  });
  const right = { [e1]: toHex(tierKey(mum.root, e1, tier)) }, wrong = { [OTHER_EPOCH]: OTHER, [e1]: WRONG };
  const send = (by: DeviceKey, epochs: Record<string, string>) => message({ by, to: s.fx.devices.dadPhone.pubkey, binding: phone.binding(), vault: mum.vaultId, tier, epochs });
  /** What goes out at the end: how many messages to her first phone. */
  const end = async () => {
    const staged = await phone.core().ensureFamilyEpochFanout({ expectedRecord: phone.ledger().record.eventId });
    const to = (await phone.store.readAll()).events.filter((r) => r.kind === 1059).flatMap((r) => (JSON.parse(r.wire) as { tags: string[][] }).tags.filter((t) => t[0] === 'p').map((t) => t[1]!));
    return { staged: staged.kind, first: phone.is(first), laptop: phone.is(LAPTOP), toFirst: to.filter((d) => d === first.pubkey).length };
  };
  return { s, phone, first, cut, tier, right, wrong, send, end, laptopGone, phoneGone, signed: signed(s, 'mum', first.pubkey, cut), from: TABLET.pubkey };
}

describe('a removal kept by itself', () => {
  it('counts where no key opens the fact that carries it: the removed device gets nothing', async () => {
    const h = await family(); expect(await h.phone.offer(h.send(h.first, h.wrong))).toBe('accepted'); expect(h.phone.is(h.first)).toBe('live');
    await h.phone.core().receive(h.phoneGone); expect(h.phone.is(h.first)).toBe('live');
    expect(await h.phone.core().keepRemovals([{ event: h.signed, from: h.from }])).toBe(true); expect(h.phone.is(h.first)).toBe('removed');
    await h.phone.reopen(); expect(h.phone.is(h.first)).toBe('removed'); await h.phone.offer(h.send(TABLET, h.right));
    expect(await h.end()).toMatchObject({ first: 'removed', toFirst: 0 });
  });
  it('counts beside an older removal, where the first key came from nobody that was noted', async () => {
    const h = await family({ key: true }); await h.phone.core().receive(h.laptopGone); expect(await h.phone.offer(h.send(h.first, h.wrong))).toBe('held key-conflict'); await h.phone.core().receive(h.phoneGone);
    await h.phone.core().keepRemovals([{ event: h.signed, from: h.from }]); await h.phone.offer(h.send(TABLET, h.right));
    expect(await h.end()).toMatchObject({ first: 'removed', laptop: 'removed', toFirst: 0 });
  });
  it.each([[false], [true]])('counts for two devices removed one after the other, the first of which brought the family key (the tablet had sent it too: %s)', async (confirmed) => {
    const h = await family(); await h.phone.offer(h.send(LAPTOP, h.right)); if (confirmed) await h.phone.offer(h.send(TABLET, h.right));
    expect(await h.phone.offer(h.send(h.first, h.wrong))).toBe('held key-conflict'); await h.phone.core().receive(h.laptopGone);
    for (const { wire } of await h.phone.core().heldKeyMessages()) await h.phone.offer(wire);
    await h.phone.core().receive(h.phoneGone); await h.phone.core().keepRemovals([{ event: h.signed, from: h.from }]); await h.phone.offer(h.send(TABLET, h.right));
    expect(await h.end()).toMatchObject({ first: 'removed', laptop: 'removed', toFirst: 0 });
  });
  it('is kept from a fact that was read, also once the key that opened it is gone', async () => {
    const h = await family({ key: true }); await h.phone.core().receive(h.phoneGone); expect(h.phone.is(h.first)).toBe('removed');
    await h.phone.keys.delete(epochKeyName(h.tier, Object.keys(h.right)[0]!)); await h.phone.keys.delete(epochIndexName(h.tier)); await h.phone.reopen();
    expect(h.phone.ledger().devices.has(h.first.pubkey)).toBe(false); expect(h.phone.is(h.first)).toBe('removed');
    // Nothing binds it, so the bindings alone wouldn't say that anything changed.
    expect(await h.phone.offer(h.send(h.first, h.wrong))).not.toBe('accepted'); expect(await h.end()).toMatchObject({ first: 'removed', toFirst: 0 });
  });
  it('is kept from a delivery that was tried and not taken in', async () => {
    const h = await family(); await h.phone.core().receive(h.phoneGone); expect(h.phone.is(h.first)).toBe('unknown');
    expect(await h.phone.offer(h.send(h.first, h.right))).toBe('held missing-proof'); expect(h.phone.is(h.first)).toBe('removed');
    await h.phone.reopen(); expect(h.phone.is(h.first)).toBe('removed'); expect(await h.phone.offer(h.send(h.first, h.wrong))).not.toBe('accepted');
  });
  it('of a device nothing binds here, by somebody it is listed for, leaves its keys to be read, and counts no more once they show whose it is', async () => {
    const h = await family({ both: true }), event = signed(h.s, 'dad', TABLET.pubkey, '0'); await h.phone.core().keepRemovals([{ event, from: h.from }]); expect(h.phone.is(TABLET)).toBe('removed');
    expect(await h.phone.offer(h.send(TABLET, h.right))).toBe('accepted'); expect(h.phone.is(TABLET)).toBe('live');
  });
  it('and leaves a message of its that is held to be offered again', async () => {
    const h = await family({ both: true }), event = signed(h.s, 'dad', TABLET.pubkey, '0'); expect(await h.phone.offer(h.send(h.first, h.wrong))).toBe('accepted'); expect(await h.phone.offer(h.send(TABLET, h.right))).toBe('held key-conflict');
    await h.phone.core().keepRemovals([{ event, from: h.from }]); expect(h.phone.is(TABLET)).toBe('removed'); expect(await h.phone.core().heldKeyMessages()).toHaveLength(1);
  });
  it('is not pushed out by eight others with the lowest cut that nobody of the family signed, read before or after it', async () => {
    for (const before of [true, false]) {
      const h = await family(), eight = Array.from({ length: 40 }, (_, n) => ({ event: byAnyone(n, h.first.pubkey), from: h.first.pubkey })), real = [{ event: h.signed, from: h.from }];
      await h.phone.offer(h.send(h.first, h.wrong)); for (const found of before ? [eight, real] : [real, eight]) await h.phone.core().keepRemovals(found);
      expect(h.phone.is(h.first)).toBe('removed'); expect(h.phone.core().keptRemovals()).toHaveLength(1 + KEPT_PER_SENDER); await h.phone.reopen(); expect(h.phone.is(h.first)).toBe('removed');
    }
  });
  it('is written again after a write that failed, and what can\'t be read of the item leaves the rest', async () => {
    const h = await family(), { put } = h.phone.keys; h.phone.keys.put = async (name, bytes) => { if (name === KEPT_REMOVALS_NAME) throw new Error('no room'); await put(name, bytes); };
    await h.phone.core().keepRemovals([{ event: h.signed, from: h.from }]); expect(h.phone.is(h.first)).toBe('removed'); expect(await h.phone.keys.get(KEPT_REMOVALS_NAME)).toBeNull();
    h.phone.keys.put = put; await h.phone.core().refreshKeys(); const raw = await h.phone.keys.get(KEPT_REMOVALS_NAME); expect(readKeptRemovals(raw).map((r) => r.event.id)).toEqual([h.signed.id]);
    expect(readKeptRemovals(enc([['{', []], ...(JSON.parse(new TextDecoder().decode(raw!)) as unknown[]), 7])).map((r) => r.event.id)).toEqual([h.signed.id]); expect(readKeptRemovals(enc({}))).toEqual([]);
  });
});

describe('whether a kept removal counts', () => {
  const kept = (event: VerifiedEvent, from = TABLET.pubkey) => signedRemoval(event, from)!;
  it('goes by the person the device is bound to, and by whoever the record lists it under only where no binding can be read', () => {
    const s = scenario(); s.standardFamily(); const { dadPhone } = s.fx.devices, dad = s.fx.people.dad.pubkey;
    // A version that lists Dad's phone under a child too: Mum may sign for the child's devices, not for his.
    const head = s.fx.records.at(-1)!, sam = s.fx.people.sam.pubkey, records = [...s.fx.records, { ...head, version: head.version + 1, devices: { ...head.devices, [sam]: [...(head.devices[sam] ?? []), dadPhone.pubkey] } }];
    const removals = [kept(signed(s, 'mum', dadPhone.pubkey, '0'))];
    const read = buildLedger({ ...s.input(), records, removals }); expect(read.devices.get(dadPhone.pubkey)?.person).toBe(dad); expect(read.devices.get(dadPhone.pubkey)?.cut).toBeNull(); expect(removedHere(read, dadPhone.pubkey)).toBe(false);
    const unread = buildLedger({ ...s.input(s.events.filter((e) => e.pubkey !== dadPhone.pubkey)), records, removals }); expect(unread.devices.has(dadPhone.pubkey)).toBe(false); expect(removedHere(unread, dadPhone.pubkey)).toBe(true);
  });
  it('is the same as if a fact here carried it, closing batches of a recovery included', () => {
    const s = scenario({ mumTablet: { key: TABLET, owner: 'mum' } }); s.standardFamily(); listDevices(s, 'mum', TABLET); s.bindChild('mumPhone', TABLET); s.batch('mumPhone');
    const late = s.fact('mumPhone', 'mum', 'family', entry(1) as never), closed = s.closeBy(TABLET, 'mumPhone'); s.batch(TABLET);
    const without = [...s.events], fact = s.removeByIdentity(TABLET, 'mumPhone', 'mum', closed.cut), carried = buildLedger(s.input([...without, fact])), event = signed(s, 'mum', s.fx.devices.mumPhone.pubkey, closed.cut);
    const alone = buildLedger({ ...s.input(without), removals: [kept(event)] }), key = s.fx.devices.mumPhone.pubkey;
    for (const ledger of [carried, alone]) { expect(ledger.devices.get(key)?.cuts).toEqual([{ cut: closed.cut, by: 'identity' }]); expect(ledger.identityCuts(key, s.fx.people.mum.pubkey)).toEqual([closed.cut]); expect(ledger.status.get(closed.fact.id)?.kind).toBe('accepted'); expect(ledger.facts.get(late.id)?.batchN).not.toBeNull(); }
  });
});

describe('the room for kept removals', () => {
  const s = scenario(), device = LAPTOP.pubkey, family = { records: s.fx.records, devices: new Map() }, cut = (n: number) => `${n}:${n.toString(16).padStart(64, '0')}`;
  const of = (n: number, who: 'mum' | 'dad' = 'mum', named = device) => signedRemoval(signed(s, who, named, cut(n)), TABLET.pubkey)!;
  it('is eight for each device and guardian, the lowest cuts, and the same list where nothing is new', () => {
    const many = Array.from({ length: 12 }, (_, n) => of(12 - n)), list = keepRemovals([], [...many, of(20, 'dad'), of(30, 'mum', TABLET.pubkey)], family);
    expect(list.filter((r) => r.device === device && r.signer === s.fx.people.mum.pubkey).map((r) => r.cut)).toEqual(Array.from({ length: KEPT_PER_SIGNER }, (_, n) => cut(n + 1))); expect(list).toHaveLength(KEPT_PER_SIGNER + 2);
    expect(keepRemovals(list, many, family)).toBe(list);
  });
  it('is 8, 32 and 1,024 (spec 02 §4)', () => { expect([KEPT_PER_SIGNER, KEPT_PER_SENDER, KEPT_OF_STRANGERS]).toEqual([8, 32, 1024]); });
  it('of a guardian stays a guardian\'s once the record names them no more', () => {
    const head = s.fx.records.at(-1)!, dad = s.fx.people.dad.pubkey, later = { records: [...s.fx.records, { ...head, version: head.version + 1, guardians: head.guardians.filter((g) => g.pubkey !== dad) }], devices: new Map() };
    const many = Array.from({ length: 40 }, (_, n) => signedRemoval(byAnyone(n, device), TABLET.pubkey)!), list = keepRemovals([], [...many, of(900, 'dad')], later);
    expect(list.filter((r) => r.signer === dad)).toMatchObject([{ device, from: [] }]); expect(list).toHaveLength(KEPT_PER_SENDER + 1);
  });
  it('of what no guardian signed is each sender\'s own, and one it sent stays while another sender\'s room holds it', () => {
    const real = { event: byAnyone(500, device, cut(9)), from: TABLET.pubkey }, junk = Array.from({ length: 50 }, (_, n) => signedRemoval(byAnyone(n, device), LAPTOP.pubkey)!);
    const list = keepRemovals([], [...junk, signedRemoval(real.event, LAPTOP.pubkey)!, signedRemoval(real.event, real.from)!], family);
    expect(list).toHaveLength(KEPT_PER_SENDER + 1); expect(list.some((r) => r.event.id === real.event.id)).toBe(true);
  });
  it('of what no guardian signed or what names a device nobody here knows has one end for all, which takes nothing from a removal of a device of the family that a guardian signed', () => {
    const known = { records: s.fx.records, devices: new Map([[device, null]]) }, hex = (n: number) => n.toString(16).padStart(64, '0');
    // Every one of these has a lower cut than the family's own two, and they come from many senders.
    const others = Array.from({ length: 40 }, (_, n) => ({ ...signedRemoval(byAnyone(n, device), LAPTOP.pubkey)!, from: [hex(n)] })), low = of(1), unknown = Array.from({ length: KEPT_OF_STRANGERS + 20 }, (_, n) => ({ ...low, event: { ...low.event, id: hex(n) } as VerifiedEvent, device: hex(n + 1) }));
    const own = [of(900), of(901, 'dad')];
    for (const order of [[...own, ...others, ...unknown], [...unknown, ...others, ...own]]) {
      const list = keepRemovals([], order, known); expect(list).toHaveLength(KEPT_OF_STRANGERS + own.length); for (const removal of own) expect(list.map((r) => r.event.id)).toContain(removal.event.id);
      expect(keepRemovals(list, unknown, known).filter((r) => r.device === device && r.from.length === 0)).toHaveLength(own.length);
    }
  });
});
