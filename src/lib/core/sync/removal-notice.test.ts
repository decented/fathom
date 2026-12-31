import { afterEach, describe, expect, it } from 'vitest';
import { signDeterministic } from '../../../../test/deterministic-sign';
import { listDevices, scenario } from '../../../../test/fixtures/scenario';
import { sealedMeta } from '../../../../test/sealed-meta';
import { keepRemovals, signedRemoval } from '../bindings/kept-removals';
import { removedHere } from '../bindings/signer-only';
import type { VerifiedEvent } from '../events/event';
import { newDeviceKey, readFactTags, type DeviceKey } from '../events/fact-event';
import { KIND_REMOVAL_NOTICE } from '../events/notice-shape';
import { parseWire, wireJson } from '../events/wire';
import { rootKeyName, rootsIndexName } from '../keys/keyring';
import { rootFingerprint } from '../keys/vault';
import { fromBase64, fromHex, toBase64 } from '../bytes';
import { fixedClock, inProcessLocks, insecureSeededRng, memoryKeyStore } from '../ports';
import { openFathom, type Fathom } from '../session';
import { memoryStore } from '../store/memory';
import { META, type EventRow } from '../store/store';
import { browserEndpointCodec } from '../../platform/browser/sync-endpoint';
import { eventProof } from './outbox-session';
import { noticesOwed, openRemovalNotice, owedNotices, sealRemovalNotice } from './removal-notice';

// A removal travels by itself, in an event of a guardian's device that needs no tier key (spec 02 §4 "Notices").

const NOW = 1800000000, RELAY = 'wss://relay.example', FAMILY = 'ab'.repeat(16), cores: Fathom[] = [], TABLET = newDeviceKey(insecureSeededRng('notice tablet')), LAPTOP = newDeviceKey(insecureSeededRng('notice laptop'));
afterEach(async () => { for (const core of cores.splice(0)) await core.close(); });
type S = ReturnType<typeof scenario>;
const signed = (s: S, who: 'mum' | 'dad', device: string, cut = '0', at = NOW) => s.fx.signAs(who, { kind: 4469, created_at: at, tags: [['p', device], ['cut', cut], ['app', 'fathom']], content: '' });
const row = (event: VerifiedEvent): EventRow => ({ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey, v: readFactTags(event)?.tierId ?? null, c: readFactTags(event)?.counter ?? null, authored: false, storedAt: NOW });

/** A family with a tablet and a laptop of Mum's listed, and one person's phone in it. */
async function phone(s: S, who: 'mum' | 'dad' | 'sam', o: { relaySec?: number } = {}) {
  const keys = memoryKeyStore(), store = memoryStore(), device = s.fx.devices[`${who}Phone`], vault = s.fx.vaults[who];
  if (who !== 'sam') { const fp = rootFingerprint(vault.root); await keys.put(rootKeyName(vault.vaultId, fp), fromHex(vault.root, 32)); await keys.put(rootsIndexName(vault.vaultId), new TextEncoder().encode(JSON.stringify([fp]))); }
  const top = Math.max(0, ...s.events.filter((e) => e.pubkey === device.pubkey).map((e) => readFactTags(e)!.counter));
  await store.commit({ events: { put: s.events.map(row) }, meta: await sealedMeta(keys, { [META.anchor]: s.fx.people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(s.fx.recordEvents.map(wireJson)), [META.counter]: String(top), ...(o.relaySec === undefined ? {} : { [META.latestRelaySec]: String(o.relaySec) }) }) });
  const go = async () => { const core = await openFathom({ store, keyStore: keys, device, person: s.fx.people[who].pubkey, signer: null, locks: inProcessLocks(), clock: fixedClock(NOW), rng: insecureSeededRng(`notice ${who}`), outboxEndpoints: browserEndpointCodec, pause: async () => {}, closeWaitMs: 0 }); cores.push(core); return core; };
  let core = await go();
  const sent = async () => { const all = await store.readAll(); return all.events.filter((r) => r.kind === KIND_REMOVAL_NOTICE).map((r) => ({ row: r, queued: all.outbox.some((q) => q.type === 'event' && q.ref === r.id), of: openRemovalNotice(parseWire(r.wire), s.fx.familyId)!.event.id })); };
  const lockOut = async () => { await keys.delete(rootKeyName(vault.vaultId, rootFingerprint(vault.root))); await keys.delete(rootsIndexName(vault.vaultId)); await core.refreshKeys(); };
  /** Whether the queue says this relay took the notice. */
  const taken = async (ref: string, url = RELAY) => (await store.readAll()).outbox.find((q) => q.ref === ref)?.relays[url]?.state ?? null;
  const took = async (ref: string, ...urls: string[]) => { const { outbox } = await store.readAll(), held = outbox.find((q) => q.ref === ref) ?? outbox[0]!; await store.commit({ outbox: { put: [{ ...held, id: `event:${ref}`, ref, relays: Object.fromEntries(urls.map((url) => [url, { state: 'ok' as const, attempts: 1, nextAt: null }])) }] } }); };
  return { device, core: () => core, sent, lockOut, taken, took, store, unqueue: (ref: string) => store.commit({ outbox: { del: [`event:${ref}`] } }), reopen: async () => { await core.close(); core = await go(); } };
}
/** The next version of the record, without this device of that person's. */
function unlist(s: S, who: 'mum' | 'sam', device: DeviceKey) {
  const last = s.fx.recordEvents.at(-1)!, body = JSON.parse(last.content) as { version: number; devices: Record<string, string[]> }, person = s.fx.people[who].pubkey;
  body.version += 1; body.devices[person] = body.devices[person]!.filter((key) => key !== device.pubkey);
  s.fx.recordEvents.push(s.fx.signAs('mum', { kind: 4464, created_at: last.created_at + 1, tags: [], content: JSON.stringify(body) }));
}
const family = () => { const s = scenario({ mumTablet: { key: TABLET, owner: 'mum' } }); s.standardFamily(); listDevices(s, 'mum', TABLET); s.bindChild('mumPhone', TABLET); s.batch('mumPhone'); return s; };

describe('a notice', () => {
  const s = scenario(), removal = signed(s, 'mum', TABLET.pubkey, `7:${'cd'.repeat(32)}`), by: DeviceKey = LAPTOP, rng = insecureSeededRng('seal');
  const notice = sealRemovalNotice(removal, FAMILY, by, NOW, rng);
  it('holds the signed removal word for word, and names nobody', () => {
    const opened = openRemovalNotice(notice, FAMILY)!; expect(wireJson(opened.event)).toBe(wireJson(removal)); expect(opened).toMatchObject({ device: TABLET.pubkey, signer: removal.pubkey, cut: `7:${'cd'.repeat(32)}`, from: [by.pubkey] }); expect(notice.tags).toEqual([]); expect(notice.kind).toBe(4470);
    for (const name of [TABLET.pubkey, removal.pubkey, FAMILY]) expect(wireJson(notice)).not.toContain(name);
  });
  it('has one length whatever it holds, and is never the same twice', () => {
    const other = sealRemovalNotice(signed(s, 'dad', LAPTOP.pubkey, '0', 1), FAMILY, by, NOW, rng), again = sealRemovalNotice(removal, FAMILY, by, NOW, rng);
    expect(other.content).toHaveLength(notice.content.length); expect(again.content).toHaveLength(notice.content.length); expect(again.content.slice(4, 40)).not.toBe(notice.content.slice(4, 40));
  });
  it('is nothing to another family, under another device\'s name, with a tag, changed or cut short', () => {
    expect(openRemovalNotice(notice, 'cd'.repeat(16))).toBeNull(); const again = (o: { content?: string; tags?: string[][]; kind?: number }, key = by) => signDeterministic({ kind: 4470, created_at: NOW, tags: [], content: notice.content, ...o }, key.secretKey);
    expect(openRemovalNotice(again({}), FAMILY)).not.toBeNull(); expect(openRemovalNotice(again({}, TABLET), FAMILY)).toBeNull(); expect(openRemovalNotice(again({ tags: [['p', TABLET.pubkey]] }), FAMILY)).toBeNull(); expect(openRemovalNotice(again({ kind: 4469 }), FAMILY)).toBeNull();
    const bytes = fromBase64(notice.content); expect(openRemovalNotice(again({ content: toBase64(bytes.slice(0, -1)) }), FAMILY)).toBeNull(); bytes[40]! ^= 1; expect(openRemovalNotice(again({ content: toBase64(bytes) }), FAMILY)).toBeNull();
    expect(openRemovalNotice({ ...notice, content: again({}).content, created_at: NOW + 1 }, FAMILY)).toBeNull();
    expect(openRemovalNotice({ ...notice, sig: '0'.repeat(128) }, FAMILY)).toBeNull();
  });
  it('holds nothing but a signed removal', () => {
    expect(openRemovalNotice(sealRemovalNotice(s.fx.signAs('mum', { kind: 1, created_at: NOW, tags: [], content: 'hello' }), FAMILY, by, NOW, rng), FAMILY)).toBeNull();
    expect(openRemovalNotice(sealRemovalNotice({ ...removal, sig: '0'.repeat(128) } as VerifiedEvent, FAMILY, by, NOW, rng), FAMILY)).toBeNull();
  });
});

describe('sending notices', () => {
  it('a guardian\'s device sends one of each removal it keeps, once, through the queue, whoever it learnt it from', async () => {
    const s = family(), dad = await phone(s, 'dad'), removal = signed(s, 'mum', TABLET.pubkey); expect(await dad.sent()).toEqual([]);
    await dad.core().keepRemovals([{ event: removal, from: LAPTOP.pubkey }]);
    const first = await dad.sent(); expect(first).toMatchObject([{ of: removal.id, queued: true }]); expect(eventProof(first[0]!.row, dad.core().snapshot(), new Set())).toEqual({ kind: 'notice' });
    await dad.core().keepRemovals([{ event: removal, from: TABLET.pubkey }]); await dad.reopen(); await dad.core().refreshKeys(); expect(await dad.sent()).toEqual(first);
  });
  it('sends one it read in a fact, and one that names the device itself', async () => {
    const s = family(), before = s.events.length; s.removeByIdentity('mumPhone', TABLET, 'mum', '0'); const carried = s.events.splice(before), mum = await phone(s, 'mum'); await mum.core().receive(carried);
    expect(await mum.sent()).toHaveLength(1); const own = signed(s, 'mum', mum.device.pubkey); await mum.core().keepRemovals([{ event: own, from: TABLET.pubkey }]); expect((await mum.sent()).map((n) => n.of)).toContain(own.id);
  });
  it('a child\'s device sends none, and nobody passes on what no guardian signed or what names no device of the family', async () => {
    const s = family(), sam = await phone(s, 'sam'), dad = await phone(s, 'dad'), removal = signed(s, 'mum', TABLET.pubkey), anyone = signDeterministic({ kind: 4469, created_at: NOW, tags: [['p', TABLET.pubkey], ['cut', '0'], ['app', 'fathom']], content: '' }, newDeviceKey(insecureSeededRng('anyone')).secretKey);
    expect(await sam.core().keepRemovals([{ event: removal, from: LAPTOP.pubkey }])).toBe(true); expect(await sam.sent()).toEqual([]);
    expect(await dad.core().keepRemovals([{ event: anyone, from: TABLET.pubkey }, { event: signed(s, 'mum', LAPTOP.pubkey), from: TABLET.pubkey }])).toBe(true); expect(dad.core().keptRemovals()).toHaveLength(2); expect(await dad.sent()).toEqual([]);
  });
  it('makes one also where nothing can be saved in the vault, and says nothing in the person\'s name with it', async () => {
    const s = family(), mum = await phone(s, 'mum'); await mum.lockOut(); const core = mum.core(), content = { type: 'entry', item: '0a'.repeat(16), op: 'create', set: { date: '2027-01-15', mode: 'write', text: 'x' } } as const;
    expect(await core.save({ vaultOwner: s.fx.people.mum.pubkey, tierName: 'own', content: content as never })).toMatchObject({ ok: false });
    await core.keepRemovals([{ event: signed(s, 'mum', TABLET.pubkey), from: mum.device.pubkey }]); const [notice] = await mum.sent(); expect(notice).toMatchObject({ queued: true, row: { authored: false, v: null, c: null } });
  });
  it('makes none in mode 1, and makes it with the first write after a switch', async () => {
    const s = family(), removal = signed(s, 'mum', TABLET.pubkey), kept = [signedRemoval(removal, LAPTOP.pubkey)!], dad = await phone(s, 'dad'), snapshot = dad.core().snapshot()!, args = { person: s.fx.people.dad.pubkey, device: dad.device, kept, rows: [], made: new Map(), now: NOW, rng: insecureSeededRng('owed'), verify: new Set<string>() };
    const alone = { ...snapshot, ledger: { ...snapshot.ledger, record: { ...snapshot.ledger.record, storage: { mode: 1 as const } } } } as never;
    expect(owedNotices({ ...args, snapshot: alone })).toBeNull(); expect(owedNotices({ ...args, snapshot })?.outbox?.put).toHaveLength(1);
  });
  it('is dated no later than the relays allow for, where this device\'s clock runs ahead', async () => {
    const s = family(), dad = await phone(s, 'dad', { relaySec: NOW - 1_000_000 }); await dad.core().keepRemovals([{ event: signed(s, 'mum', TABLET.pubkey), from: LAPTOP.pubkey }]);
    expect((JSON.parse((await dad.sent())[0]!.row.wire) as { created_at: number }).created_at).toBe(NOW - 1_000_000 + 300);
  });
  it('those made at once are dated a second apart, so that a page of a relay never holds only a part of a second', async () => {
    const s = family(), dad = await phone(s, 'dad'); await dad.core().keepRemovals([TABLET, s.fx.devices.mumPhone, s.fx.devices.samPhone].map(({ pubkey }) => ({ event: signed(s, 'mum', pubkey), from: LAPTOP.pubkey })));
    expect((await dad.sent()).map((n) => parseWire(n.row.wire) as { created_at: number }).map((event) => event.created_at).sort((a, b) => a - b)).toEqual([NOW - 2, NOW - 1, NOW]);
  });
  it('is offered to the relays again where the queue has lost it, with no picture to wait for', async () => {
    const s = family(), dad = await phone(s, 'dad'); await dad.core().keepRemovals([{ event: signed(s, 'mum', TABLET.pubkey), from: LAPTOP.pubkey }]); const [notice] = await dad.sent(); await dad.unqueue(notice!.row.id); expect((await dad.sent())[0]!.queued).toBe(false);
    expect(await dad.core().seedOutboxHistory({ expectedRecord: s.fx.recordEvents.at(-1)!.id, maxRows: 1024 })).toMatchObject({ kind: 'committed' }); expect((await dad.sent())[0]).toMatchObject({ queued: true });
    const planned = (await dad.core().outbox().read()).rows.find((row) => row.row.ref === notice!.row.id)!; expect(planned.source).toEqual({ kind: 'notice' }); expect(planned.dependencies.size).toBe(0);
  });
  it('goes to a relay again that took it and has lost it, and to no other; nothing else does', async () => {
    const s = family(), dad = await phone(s, 'dad'), other = 'wss://other.example/'; await dad.core().keepRemovals([{ event: signed(s, 'mum', TABLET.pubkey), from: LAPTOP.pubkey }, { event: signed(s, 'dad', s.fx.devices.samPhone.pubkey), from: LAPTOP.pubkey }]);
    const [there, lost] = (await dad.sent()).map((n) => n.row.id) as [string, string], fact = s.events.find((e) => e.pubkey === dad.device.pubkey)!.id;
    for (const id of [there, lost, fact]) await dad.took(id, RELAY, other);
    const again = (endpoint: string, held: string[]) => dad.core().offerNoticesAgain(endpoint, new Set(held));
    expect(await again('wss://nowhere.example/', [])).toBe(0); expect(await again(RELAY, [there])).toBe(1); expect([await dad.taken(there), await dad.taken(lost), await dad.taken(lost, other), await dad.taken(fact)]).toEqual(['ok', null, 'ok', 'ok']);
    // One that still waits, or that the relay refused, is left as it is.
    expect(await again(RELAY, [there])).toBe(0);
  });
  it('owes one where the signer is a guardian in an earlier version of the record only', () => {
    const s = family(), dad = s.fx.people.dad.pubkey, removal = signedRemoval(signed(s, 'dad', s.fx.devices.samPhone.pubkey), TABLET.pubkey)!, head = s.fx.records.at(-1)!, later = { ...head, version: head.version + 1, guardians: head.guardians.filter((g) => g.pubkey !== dad) };
    const snapshot = { records: [...s.fx.records, later], ledger: { record: later, devices: new Map() } } as never; expect(noticesOwed(snapshot, s.fx.people.mum.pubkey, keepRemovals([], [removal], { records: s.fx.records, devices: new Map() }), new Set())).toEqual([{ ...removal, from: [] }]);
    expect(noticesOwed(snapshot, s.fx.people.mum.pubkey, [removal], new Set([removal.event.id]))).toEqual([]); expect(noticesOwed(snapshot, dad, [removal], new Set())).toEqual([]);
  });
});

describe('receiving notices', () => {
  it('a phone that reads a notice keeps what it holds, and sends its own; of another family\'s or a changed one nothing stays', async () => {
    const s = family(), dad = await phone(s, 'dad'), mum = await phone(s, 'mum'), removal = signed(s, 'mum', TABLET.pubkey); await mum.core().keepRemovals([{ event: removal, from: mum.device.pubkey }]);
    const wire = parseWire((await mum.sent())[0]!.row.wire); expect(await dad.core().receiveNotices([sealRemovalNotice(removal, FAMILY, mum.device, NOW, insecureSeededRng('x')), 7, { ...(wire as object), content: 'AA==' }])).toBe(false); expect(dad.core().keptRemovals()).toEqual([]); expect(removedHere(dad.core().snapshot()!.ledger, TABLET.pubkey)).toBe(false);
    expect(await dad.core().receiveNotices([wire])).toBe(true); expect(removedHere(dad.core().snapshot()!.ledger, TABLET.pubkey)).toBe(true); expect((await dad.sent()).map((n) => n.of)).toEqual([removal.id]); expect(await dad.core().receiveNotices([wire])).toBe(false);
    // The notice itself isn't stored, by this way or by the ordinary one.
    const id = (wire as { id: string }).id; expect((await dad.core().receive([wire])).dropped).toEqual([{ id, reason: 'kind' }]); expect((await dad.sent()).map((n) => n.row.id)).not.toContain(id);
  });
  it('takes one from every device any version of the record lists, and from nobody else', async () => {
    const s = family(), dad = await phone(s, 'dad'), stranger = newDeviceKey(insecureSeededRng('stranger')), removal = signed(s, 'mum', TABLET.pubkey), by = (device: DeviceKey) => sealRemovalNotice(removal, s.fx.familyId, device, NOW, insecureSeededRng('by'));
    expect(dad.core().noticeAuthors()).toEqual([...new Set([...s.fx.recordEvents.flatMap((event) => Object.values((JSON.parse(event.content) as { devices?: Record<string, string[]> }).devices ?? {}).flat()), dad.device.pubkey])].sort()); expect(dad.core().noticeAuthors()).toContain(TABLET.pubkey);
    expect(await dad.core().receiveNotices([by(stranger)])).toBe(false); expect(dad.core().keptRemovals()).toEqual([]);
    // The tablet is dropped from the list: what it sent, or what somebody sent under its name, is still read.
    unlist(s, 'mum', TABLET); const later = await phone(s, 'dad'); expect(Object.values(later.core().snapshot()!.ledger.record.devices).flat()).not.toContain(TABLET.pubkey);
    expect(await later.core().receiveNotices([by(TABLET)])).toBe(true); expect(later.core().keptRemovals()).toHaveLength(1);
  });
});
