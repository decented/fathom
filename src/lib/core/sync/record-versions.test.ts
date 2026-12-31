import { afterEach, describe, expect, it } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { sealedMeta } from '../../../../test/sealed-meta';
import { browserEndpointCodec } from '../../platform/browser/sync-endpoint';
import { fromHex } from '../bytes';
import { verifySignedEvent, type VerifiedEvent } from '../events/event';
import { newDeviceKey, readFactTags, type DeviceKey } from '../events/fact-event';
import { parseWire, wireJson } from '../events/wire';
import { rootKeyName } from '../keys/keyring';
import { rootFingerprint } from '../keys/vault';
import { OpeningScope } from '../opening';
import { fixedClock, inProcessLocks, insecureSeededRng, memoryKeyStore } from '../ports';
import { openFathom, type Fathom } from '../session';
import { memoryStore } from '../store/memory';
import { META, outboxKeyOf, type EventRow } from '../store/store';
import { openDeviceRecordEnvelope } from './device-record-envelope';

// No version of the family record goes missing (spec 05 §5): a record is taken in version by version, so whoever is owed the newest is owed each one before it.
const NOW = 1_800_000_000, RELAY = 'wss://relay.example', NEW_RELAY = 'wss://new.example';
const closing: Fathom[] = [];
afterEach(async () => { for (const f of closing.splice(0)) await f.close(); });
const rowOf = (event: VerifiedEvent): EventRow => {
  const tags = readFactTags(event);
  return { id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey, v: tags?.tierId ?? null, c: tags?.counter ?? null, authored: true, storedAt: NOW };
};

const FRESH = newDeviceKey(insecureSeededRng('a new phone of mum\'s')), RESTORED = newDeviceKey(insecureSeededRng('the phone mum restored on')), DADS_NEW = newDeviceKey(insecureSeededRng('a new phone of dad\'s'));
/** `fresh`: it is Mum's new phone, which can't read Dad's binding. Either it bound itself on version 2 (or `named`), as after a restore, or her phone from before added it. `after`: it is the next key of the
 * phone she restored on before (`RESTORED`), and takes that one's place. */
async function harness(start: 'dad listed' | 'dad not listed' = 'dad listed', fresh?: 'bound itself' | 'added', named = 2, after = false) {
  const s = scenario({ fresh: { key: FRESH, owner: 'mum' }, restored: { key: RESTORED, owner: 'mum' }, dadsNew: { key: DADS_NEW, owner: 'dad' } }); s.standardFamily();
  const { mum, dad, sam } = s.fx.people, { mumPhone, dadPhone, samPhone } = s.fx.devices, v1 = s.fx.recordEvents[0]!;
  if (after) { s.selfBind(RESTORED, 2); s.removeByIdentity(RESTORED, 'mumPhone', 'mum', '0'); s.batch(RESTORED); }
  if (fresh === 'bound itself') { s.selfBind(FRESH, named); s.removeByIdentity(FRESH, after ? RESTORED : 'mumPhone', 'mum', '0'); s.batch(FRESH); }
  if (fresh === 'added') { s.bindChild('mumPhone', FRESH); s.batch('mumPhone'); }
  const all = { [mum.pubkey]: [mumPhone.pubkey], [dad.pubkey]: [dadPhone.pubkey] };
  const sign = (version: number, devices: Record<string, string[]>, relays: string[], more: object = {}) => s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [],
    content: JSON.stringify({ ...JSON.parse(v1.content) as object, version, storage: { mode: 2, relays, media: [] }, devices, ...more }) });
  let records = [v1, sign(2, start === 'dad listed' ? all : { [mum.pubkey]: [mumPhone.pubkey] }, [RELAY])];
  const store = memoryStore(), keyStore = memoryKeyStore();
  for (const vault of Object.values(s.fx.vaults)) await keyStore.put(rootKeyName(vault.vaultId, rootFingerprint(vault.root)), fromHex(vault.root, 32));
  await store.commit({ events: { put: s.events.filter((e) => !fresh || e.pubkey !== dadPhone.pubkey).map(rowOf) }, meta: await sealedMeta(keyStore, { [META.anchor]: mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(records.map(wireJson)) }) });
  const f = await openFathom({ store, keyStore, locks: inProcessLocks(), clock: fixedClock(NOW), rng: insecureSeededRng('record-versions'), device: fresh ? FRESH : mumPhone,
    person: mum.pubkey, signer: null, outboxEndpoints: browserEndpointCodec });
  closing.push(f);
  /** The managing parent signs the next version. */
  const change = async (devices: Record<string, string[]> = all, relays = [RELAY], more: object = {}) => {
    records = [...records, sign(records.length + 1, devices, relays, more)];
    await f.setFamily({ anchor: mum.pubkey, familyId: s.fx.familyId, records });
  };
  const head = () => f.snapshot()!.ledger.record.eventId;
  const queued = async () => { const ids = new Set((await store.outbox()).map((row) => row.ref)); return (await store.events()).filter((row) => row.kind === 1059 && ids.has(row.id)); };
  const to = (row: EventRow): string => (JSON.parse(row.wire) as { tags: string[][] }).tags[0]![1]!;
  const versionIn = (row: EventRow, key: DeviceKey): number => { const scope = new OpeningScope(); try { return (JSON.parse(openDeviceRecordEnvelope(row.wire, key, scope).record.content) as { version: number }).version; } finally { scope.cancel(); } };
  /** The versions whose copies for a device wait in the queue. */
  const waiting = async (key: DeviceKey) => (await queued()).filter((row) => to(row) === key.pubkey).map((row) => versionIn(row, key)).sort((a, b) => a - b);
  const countFor = async (pubkey: string) => (await queued()).filter((row) => to(row) === pubkey).length;
  /** One round of the publish lane without sending: what is dropped, what is made. */
  const round = async () => {
    const dropped = await f.wrapPublication().retireSuperseded({ expectedRecord: head() });
    const older = await f.ensureGuardianChains({ expectedRecord: head() }), newest = await f.ensureRecordFanout({ expectedRecord: head() });
    return { dropped: dropped.kind === 'retired' ? dropped.count : dropped, older: older.kind === 'stored' ? older.count : older, newest: newest.kind === 'refused' ? newest : newest.created };
  };
  /** What the publish lane would send now, per relay, to a device. */
  const sendable = async (key: DeviceKey, endpoint = RELAY) => {
    const port = f.wrapPublication(), out: number[] = [];
    for (const row of (await queued()).filter((value) => to(value) === key.pubkey)) {
      const ready = await port.prepareRecordPublication({ expectedRecord: head(), wrapId: row.id, endpoint });
      if (ready.kind === 'ready') { out.push(versionIn(row, key)); port.releaseRecordPublication(ready.token); }
    }
    return out.sort((a, b) => a - b);
  };
  /** The relay has taken everything that waits. */
  const taken = async (relay = RELAY) => {
    const wraps = new Set((await queued()).map((row) => outboxKeyOf({ type: 'event', ref: row.id })));
    await store.commit({ outbox: { put: (await store.outbox()).filter((row) => wraps.has(row.id)).map((row) => ({ ...row, relays: { ...row.relays, [relay]: { state: 'ok' as const, attempts: 1, nextAt: null } } })) } });
  };
  const wires = async (key: DeviceKey) => (await queued()).filter((row) => to(row) === key.pubkey).map((row) => row.wire);
  /** The family with Mum's new phone listed as well, and with Dad's new phone beside his old one too. */
  const withFresh = { ...all, [mum.pubkey]: [mumPhone.pubkey, FRESH.pubkey] }, withBoth = { ...withFresh, [dad.pubkey]: [dadPhone.pubkey, DADS_NEW.pubkey] };
  /** Dad has removed his old phone; this device hears of it. */
  const dadsOldGone = () => f.receive([s.removeByIdentity(DADS_NEW, 'dadPhone', 'dad', '0')]);
  /** A phone of Dad's, his new one unless told, which has the versions up to 2 (or `has`); `take` hands it the copy of a version that waits for it here. */
  const dadsNewPhone = async (key = DADS_NEW, has = 2) => {
    const own = memoryStore(), keys = memoryKeyStore(), root = s.fx.vaults.dad; await keys.put(rootKeyName(root.vaultId, rootFingerprint(root.root)), fromHex(root.root, 32));
    await own.commit({ meta: await sealedMeta(keys, { [META.anchor]: mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(records.slice(0, has).map(wireJson)) }) });
    const g = await openFathom({ store: own, keyStore: keys, locks: inProcessLocks(), clock: fixedClock(NOW), rng: insecureSeededRng('dads-new'), device: key, person: dad.pubkey, signer: null, outboxEndpoints: browserEndpointCodec }); closing.push(g);
    const take = async (version: number) => { const row = (await queued()).find((value) => to(value) === key.pubkey && versionIn(value, key) === version)!; return (await g.acceptDeviceRecordEnvelope(row.wire, { expectedRecord: g.snapshot()!.ledger.record.eventId })).kind; };
    return { take, version: () => g.snapshot()!.ledger.record.version };
  };
  return { s, f, store, all, withFresh, withBoth, dadsOldGone, dadsNewPhone, change, round, waiting, countFor, sendable, taken, wires, mum, dad, sam, mumPhone, dadPhone, samPhone };
}

describe('a version of the family record that wasn\'t sent before the next one came', () => {
  it('stays in the queue and is sent, with the newest', async () => {
    const h = await harness(); await h.round(); await h.taken();
    await h.change(); await h.round(); await h.change(); await h.round();
    expect(await h.waiting(h.dadPhone)).toEqual([3, 4]);
    expect(await h.sendable(h.dadPhone)).toEqual([3, 4]);
  });
  it('stays there for the parents\' identities too', async () => {
    const h = await harness(); await h.round(); await h.taken();
    await h.change(); await h.round(); await h.change(); await h.round();
    expect({ mum: await h.countFor(h.mum.pubkey), dad: await h.countFor(h.dad.pubkey) }).toEqual({ mum: 2, dad: 2 });
  });
  it('is made when the next one came before it was even staged, for devices and identities', async () => {
    const h = await harness(); await h.round(); await h.taken();
    await h.change(); await h.change(); await h.round();
    expect(await h.waiting(h.dadPhone)).toEqual([3, 4]);
    expect({ mum: await h.countFor(h.mum.pubkey), dad: await h.countFor(h.dad.pubkey) }).toEqual({ mum: 2, dad: 2 });
  });
  it('goes to the relays a later version left as well: a phone that is behind still reads there', async () => {
    const h = await harness(); await h.round(); await h.taken();
    await h.change(); await h.round(); await h.change(h.all, [NEW_RELAY]); await h.round();
    expect(await h.sendable(h.dadPhone, NEW_RELAY)).toEqual([3, 4]);
  });
  it('is dropped once a relay has it, and not made again', async () => {
    const h = await harness(); await h.round(); await h.taken();
    await h.change(); await h.round(); await h.taken(); await h.change();
    await h.round(); expect(await h.waiting(h.dadPhone)).toEqual([4]);
    expect(await h.round()).toEqual({ dropped: 0, older: 0, newest: 0 });
  });
  it('is dropped when the device it is for is removed, and none is made for it', async () => {
    const h = await harness(); await h.round(); await h.taken();
    await h.change(); await h.round(); await h.change();
    await h.f.receive([h.s.removeByIdentity('mumPhone', 'dadPhone', 'dad', '0')]);
    await h.round();
    expect(await h.waiting(h.dadPhone)).toEqual([]);
    await h.change(); await h.round(); expect(await h.waiting(h.dadPhone)).toEqual([]);
  });
  it('is dropped when the device it is for is no longer listed, or its person no longer in the family', async () => {
    const h = await harness(); await h.round(); await h.taken();
    await h.change(); await h.round();
    await h.change({ [h.mum.pubkey]: [h.mumPhone.pubkey] }); await h.round();
    expect(await h.waiting(h.dadPhone)).toEqual([]);
  });
});

describe('a device that has just been listed', () => {
  it('is sent every version it wasn\'t set up with, once: all of them where another device added it, those after the one it names where it bound itself', async () => {
    const h = await harness('dad not listed'); await h.round(); await h.taken();
    await h.change({ [h.mum.pubkey]: [h.mumPhone.pubkey] }); await h.round(); await h.taken();
    expect(await h.waiting(h.dadPhone)).toEqual([]);
    await h.change({ ...h.all, [h.sam.pubkey]: [h.samPhone.pubkey] }); await h.round();
    expect(await h.waiting(h.dadPhone)).toEqual([2, 3, 4]); expect(await h.waiting(h.samPhone)).toEqual([1, 2, 3, 4]);
    expect(await h.sendable(h.samPhone)).toEqual([1, 2, 3, 4]);
    expect(await h.round()).toEqual({ dropped: 0, older: 0, newest: 0 });
    await h.taken(); await h.change({ ...h.all, [h.sam.pubkey]: [h.samPhone.pubkey] }); await h.round();
    expect(await h.waiting(h.samPhone)).toEqual([5]);
  });
  it('at most 64 copies are stored at a time, oldest first, and the rest on the next rounds', async () => {
    const h = await harness('dad not listed');
    for (let n = 0; n < 67; n++) await h.change({ [h.mum.pubkey]: [h.mumPhone.pubkey] });
    await h.change({ [h.mum.pubkey]: [h.mumPhone.pubkey], [h.sam.pubkey]: [h.samPhone.pubkey], [h.dad.pubkey]: [h.dadPhone.pubkey] });
    const stored: unknown[] = [];
    for (let n = 0; n < 4; n++) { const r = await h.f.ensureGuardianChains({ expectedRecord: h.f.snapshot()!.ledger.record.eventId }); stored.push(r); if (n === 0) expect(Math.max(...await h.waiting(h.samPhone), ...await h.waiting(h.dadPhone))).toBe(33); }
    expect(stored).toEqual([64, 64, 9, 0].map((count) => ({ kind: 'stored', count })));
  });
  it('this phone itself needs none', async () => {
    const h = await harness(); await h.round();
    expect(await h.waiting(h.mumPhone)).toEqual([2]);
  });
});

// The other parent's phone reads who is new from the version that first lists it. Until then it knows nothing of this device, and this device can't read that phone's binding.
describe('the version that first lists this device, which bound itself', () => {
  it('goes to the other parent and their phone, though the next one came before any copy was made', async () => {
    const h = await harness('dad listed', 'bound itself'); await h.change(h.withFresh); await h.change(h.withFresh, [RELAY, NEW_RELAY]); await h.round();
    expect({ phone: await h.waiting(h.dadPhone), dad: await h.countFor(h.dad.pubkey) }).toEqual({ phone: [1, 2, 3, 4], dad: 4 }); expect(await h.sendable(h.dadPhone)).toEqual([1, 2, 3, 4]);
    expect(await h.round()).toEqual({ dropped: 0, older: 0, newest: 0 });
    await h.taken(); await h.taken(NEW_RELAY); await h.change(h.withFresh); await h.round(); expect(await h.waiting(h.dadPhone)).toEqual([5]);
  });
  it.each([[2, 'one of those'], [1, 'one before those']] as const)('and the four right before it, none older unless a copy was made earlier: counted from the one that first lists it, though this device named version %i, %s', async (named, _) => {
    const h = await harness('dad listed', 'bound itself', named); for (let n = 0; n < 4; n++) await h.change(); await h.change(h.withFresh); await h.round();
    expect({ phone: await h.waiting(h.dadPhone), dad: await h.countFor(h.dad.pubkey) }).toEqual({ phone: [3, 4, 5, 6, 7], dad: 5 });
    await h.taken(); await h.change(h.withFresh); await h.round(); expect({ phone: await h.waiting(h.dadPhone), dad: await h.countFor(h.dad.pubkey) }).toEqual({ phone: [8], dad: 1 });
    const g = await harness('dad listed', 'bound itself', named); await g.round(); for (let n = 0; n < 5; n++) await g.change(); await g.change(g.withFresh); await g.change(g.withFresh); await g.round(); expect(await g.waiting(g.dadPhone)).toEqual([2, 3, 4, 5, 6, 7, 8, 9]);
  });
  it('goes to a new phone of the other parent\'s too, which only the next one lists: it doesn\'t take the next one alone', async () => {
    const h = await harness('dad listed', 'bound itself'); await h.change(h.withFresh); await h.dadsOldGone(); await h.change(h.withBoth); await h.round();
    const phone = await h.dadsNewPhone(); expect([await phone.take(4), phone.version()]).toEqual(['held', 2]);
    expect({ phone: await h.waiting(DADS_NEW), old: await h.waiting(h.dadPhone), dad: await h.countFor(h.dad.pubkey) }).toEqual({ phone: [1, 2, 3, 4], old: [], dad: 4 }); expect(await h.sendable(DADS_NEW)).toEqual([1, 2, 3, 4]);
    expect([await phone.take(3), await phone.take(4), phone.version()]).toEqual(['accepted', 'accepted', 4]);
  });
  it('goes to nobody\'s phone while two are listed for that parent, only to the parent', async () => {
    const h = await harness('dad listed', 'bound itself'); await h.change(h.withFresh); await h.change(h.withBoth); await h.round();
    expect({ old: await h.waiting(h.dadPhone), phone: await h.waiting(DADS_NEW), dad: await h.countFor(h.dad.pubkey) }).toEqual({ old: [], phone: [], dad: 4 });
  });
  it('is all that goes there on this ground, with those before it: no keys, and nothing older where the family goes on without relays', async () => {
    const h = await harness('dad listed', 'bound itself'); await h.change(); await h.change(h.withFresh); await h.change(h.withFresh); await h.round();
    await h.f.ensureFamilyEpochFanout({ expectedRecord: h.f.snapshot()!.ledger.record.eventId }); expect(await h.waiting(h.dadPhone)).toEqual([1, 2, 3, 4, 5]);
    await h.change(h.withFresh, [], { storage: { mode: 1 } }); await h.round(); await h.f.ensureRecordHistory({ expectedRecord: h.f.snapshot()!.ledger.record.eventId });
    expect((await h.waiting(h.dadPhone)).filter((version) => version < 4)).toEqual([]);
  });
  it('goes to no phone removed since, made before that or not', async () => {
    const h = await harness('dad listed', 'bound itself'); await h.change(h.withFresh); await h.change(h.withFresh); await h.dadsOldGone(); await h.round();
    expect({ phone: await h.waiting(h.dadPhone), dad: await h.countFor(h.dad.pubkey) }).toEqual({ phone: [], dad: 4 });
    const g = await harness('dad listed', 'bound itself'); await g.change(g.withFresh); await g.change(g.withFresh); await g.round(); expect(await g.sendable(g.dadPhone)).toEqual([1, 2, 3, 4]);
    await g.dadsOldGone(); await g.round(); expect(await g.sendable(g.dadPhone)).toEqual([]);
  });
  it('is owed as well where it was made while the family had no relays', async () => {
    const h = await harness('dad listed', 'bound itself'); await h.change(h.withFresh, [], { storage: { mode: 1 } }); await h.change(h.withFresh); await h.round();
    expect(await h.waiting(h.dadPhone)).toEqual([1, 2, 3, 4]);
  });
  it('the first that lists any device of this person isn\'t one: the person who began the family has nobody to tell', async () => {
    const h = await harness(); await h.change(); await h.round();
    expect({ mum: await h.countFor(h.mum.pubkey), dad: await h.countFor(h.dad.pubkey) }).toEqual({ mum: 1, dad: 1 });
  });
  it('a parent who is in it gets it, and so does the phone listed for them later; one who isn\'t gets of those before it only the ones that name them, and what comes after their first copy, then and on the next round', async () => {
    const h = await harness('dad not listed', 'bound itself'), alone = { [h.mum.pubkey]: [h.mumPhone.pubkey, FRESH.pubkey] }; await h.change(alone); await h.change(h.withFresh); await h.change(h.withFresh); await h.round();
    expect({ phone: await h.waiting(h.dadPhone), dad: await h.countFor(h.dad.pubkey) }).toEqual({ phone: [1, 2, 3, 4, 5], dad: 5 });
    const g = await harness('dad not listed', 'bound itself'), last = JSON.parse(g.s.fx.recordEvents[0]!.content) as Record<'guardians' | 'vaults', { pubkey: string }[]>, others = (of: { pubkey: string }[]) => of.filter((p) => p.pubkey !== g.dad.pubkey), without = { guardians: others(last.guardians), vaults: others(last.vaults) };
    await g.change(alone, [RELAY], without); await g.change(alone, [RELAY], without); await g.change(g.withFresh); await g.change(g.withFresh); await g.round(); expect(await g.waiting(g.dadPhone)).toEqual([1, 2, 6]);
    expect(await g.round()).toEqual({ dropped: 0, older: 0, newest: 0 }); await g.taken(); await g.change(g.withFresh); await g.round(); expect({ phone: await g.waiting(g.dadPhone), dad: await g.countFor(g.dad.pubkey) }).toEqual({ phone: [7], dad: 1 });
  });
  it('a device that another one added keeps to what comes after its first copy', async () => {
    const h = await harness('dad listed', 'added'); await h.change(h.withFresh); await h.change(h.withFresh); await h.round();
    expect({ phone: await h.waiting(h.dadPhone), dad: await h.countFor(h.dad.pubkey) }).toEqual({ phone: [4], dad: 1 });
  });
});

// The device that made a version may never have sent it: it was lost, or got another key, before that. The one that comes in its place is the only one left to send it.
describe('the versions right before the one that first lists this device, which bound itself', () => {
  it('goes out too where the phone that made it is lost: the other parent\'s phone doesn\'t take the one that lists this device without it', async () => {
    const h = await harness('dad listed', 'bound itself', 3); await h.change(h.all, [RELAY, NEW_RELAY]); await h.change(h.withFresh); await h.round();
    const phone = await h.dadsNewPhone(h.dadPhone, 2); expect([await phone.take(4), phone.version()]).toEqual(['held', 2]);
    expect({ phone: await h.waiting(h.dadPhone), sendable: await h.sendable(h.dadPhone) }).toEqual({ phone: [1, 2, 3, 4], sendable: [1, 2, 3, 4] });
    expect([await phone.take(3), await phone.take(4), phone.version()]).toEqual(['accepted', 'accepted', 4]);
  });
  it('goes out too where this is the next key of the restored phone that made it and was closed before it sent it', async () => {
    const h = await harness('dad listed', 'bound itself', 4, true), first = h.s.fx.devices.mumPhone.pubkey, restored = { ...h.all, [h.mum.pubkey]: [first, RESTORED.pubkey] }, again = { ...h.all, [h.mum.pubkey]: [first, RESTORED.pubkey, FRESH.pubkey] };
    await h.change(restored); await h.change(restored, [RELAY, NEW_RELAY]); await h.change(again); await h.round();
    const phone = await h.dadsNewPhone(h.dadPhone, 3); expect([await phone.take(5), phone.version()]).toEqual(['held', 3]);
    expect({ phone: await h.waiting(h.dadPhone), sendable: await h.sendable(h.dadPhone) }).toEqual({ phone: [1, 2, 3, 4, 5], sendable: [1, 2, 3, 4, 5] });
    expect([await phone.take(4), await phone.take(5), phone.version()]).toEqual(['accepted', 'accepted', 5]);
  });
});
