import { describe, expect, it, vi } from 'vitest';
import { fakeSigner } from '../../../../test/fake-signer';
import { scenario } from '../../../../test/fixtures/scenario';
import { sealedMeta } from '../../../../test/sealed-meta';
import { fromHex, utf8 } from '../bytes';
import { readFactHeader } from '../crypto/fact-cipher';
import { trustStored, type VerifiedEvent } from '../events/event';
import { type DeviceKey, KIND_FACT, newDeviceKey, readFactTags } from '../events/fact-event';
import { parseWire, wireJson } from '../events/wire';
import { deviceItemId } from '../facts/fields';
import { epochIndexName, epochKeyName, rootKeyName, rootsIndexName } from '../keys/keyring';
import { epochId, rootFingerprint, tierKey } from '../keys/vault';
import { inProcessLocks, insecureSeededRng, memoryKeyStore } from '../ports';
import { openFathom } from '../session';
import { memoryStore } from '../store/memory';
import { type EventRow, META } from '../store/store';

// Any key of a tier that a phone holds reads what lies under it (spec 04 §6), in a child's own tier too: where the child's newest root is one that nobody has, the closing batch and the removal of the child's
// device count when they lie under the root before it, in whatever order they come.

vi.setConfig({ testTimeout: 60_000 });

const NOBODYS = rootFingerprint('e7'.repeat(32));
const rowOf = (ev: VerifiedEvent): EventRow => ({ id: ev.id, wire: wireJson(ev), kind: ev.kind, author: ev.pubkey, v: readFactTags(ev)?.tierId ?? null, c: readFactTags(ev)?.counter ?? null, authored: false, storedAt: 0 });
const written = (n: number) => ({ type: 'entry' as const, item: n.toString(16).padStart(32, '0'), op: 'create' as const, set: { date: '2026-01-01', mode: 'write', text: `entry ${n}` } });

/** Mum's phone names that root for Sam's vault; Sam writes; then Mum's new phone removes hers and Sam's. The scenario seals all of it under each vault's first root. */
function family() {
  const fresh = newDeviceKey(insecureSeededRng('new phone')), s = scenario({ fresh: { key: fresh, owner: 'mum' } }), sam = s.fx.vaults.sam, own = sam.tiers.own!, first = rootFingerprint(sam.root);
  s.standardFamily(); for (const [i, record] of s.fx.recordEvents.entries()) s.fact('mumPhone', 'mum', 'family', { type: 'family', item: s.fx.familyId, op: i === 0 ? 'create' : 'edit', set: { record } });
  s.batch('mumPhone'); s.batch('dadPhone'); const before = [...s.events];
  s.fact('mumPhone', 'sam', 'keepers', { type: 'vault.config', item: sam.vaultId, op: 'create', set: { vault: sam.vaultId, roots: { [first]: { current: false, n: 1 }, [NOBODYS]: { current: true, n: 2 } }, tiers: { [own]: { name: 'own', epochs: [{ id: epochId(1, sam.root), root_fp: first }, { id: `e1-${NOBODYS.slice(0, 8)}`, root_fp: NOBODYS }] } } } });
  const wrote = [1, 2].map((n) => s.fact('samPhone', 'sam', 'own', written(n)).id), lost = s.events.slice(before.length), from = s.events.length;
  s.fact(fresh, 'mum', 'family', { type: 'device', item: deviceItemId(fresh.pubkey), op: 'create', set: { device: fresh.pubkey, label: 'New phone', platform: 'web', record_version: s.fx.records.at(-1)!.version } });
  s.removeByIdentity(fresh, 'mumPhone', 'mum', s.closeBy(fresh, 'mumPhone').cut); s.removeByIdentity(fresh, 'samPhone', 'mum', s.closeBy(fresh, 'samPhone', { signer: 'mum' }).cut); s.batch(fresh);
  return { s, fresh, before, lost, made: s.events.slice(from), wrote };
}

/** Dad's phone, with his root and the children's, or Sam's tablet, which has keys and no root. */
async function phone(w: ReturnType<typeof family>, who: 'dad' | 'sam') {
  const { fx } = w.s, keyStore = memoryKeyStore(), store = memoryStore(), device = who === 'dad' ? fx.devices.dadPhone : fx.devices.tabletSam, person = fx.people[who];
  for (const v of who === 'dad' ? [fx.vaults.dad, fx.vaults.sam] : []) { await keyStore.put(rootKeyName(v.vaultId, rootFingerprint(v.root)), fromHex(v.root, 32)); await keyStore.put(rootsIndexName(v.vaultId), utf8(JSON.stringify([rootFingerprint(v.root)]))); }
  for (const [vault, tierName] of who === 'dad' ? [['mum', 'family']] as const : [['sam', 'own'], ['mum', 'family'], ['dad', 'family']] as const) {
    const v = fx.vaults[vault], tier = v.tiers[tierName]!, epoch = epochId(1, v.root); await keyStore.put(epochKeyName(tier, epoch), tierKey(v.root, epoch, tier)); await keyStore.put(epochIndexName(tier), utf8(JSON.stringify([epoch])));
  }
  await store.commit({ events: { put: w.before.map(rowOf) }, meta: await sealedMeta(keyStore, { [META.anchor]: fx.people.mum.pubkey, [META.familyId]: fx.familyId, [META.records]: JSON.stringify(fx.recordEvents.map(wireJson)) }) });
  return openFathom({ store, keyStore, locks: inProcessLocks(), clock: { nowSeconds: () => 1_800_000_000 }, rng: insecureSeededRng(who), device, person: person.pubkey, signer: fakeSigner({ key: person.key }) });
}

describe('the closing batch and the removal of a child\'s device under the root before one that nobody has (spec 02 §2, 04 §6)', () => {
  it.each((['dad', 'sam'] as const).flatMap((who) => ([['as they were written', (e: VerifiedEvent[]) => e], ['the last first', (e: VerifiedEvent[]) => [...e].reverse()]] as const).map(([order, by]) => [who === 'dad' ? 'the other parent\'s phone' : 'another device of the child\'s', order, who, by] as const)))('count on %s, one at a time, %s', async (_whose, _order, who, by) => {
    const w = family(), f = await phone(w, who), { mumPhone, samPhone } = w.s.fx.devices, counts = (d: string): string => { const b = f.snapshot()!.ledger.devices.get(d); return b === undefined ? 'unknown' : b.by ?? 'in use'; };
    expect([mumPhone, samPhone].map((d) => counts(d.pubkey))).toEqual(['in use', 'in use']);
    for (const e of by([...w.lost, ...w.made])) await f.receive([JSON.parse(wireJson(e)) as unknown]);
    const { ledger } = f.snapshot()!;
    if (who === 'dad') expect(await f.save({ vaultOwner: w.s.fx.people.sam.pubkey, tierName: 'own', content: written(9) }), 'his phone lacks the newest root').toMatchObject({ ok: false, reason: 'no-key' });
    expect([mumPhone, samPhone, w.fresh].map((d) => counts(d.pubkey))).toEqual(['identity', 'identity', 'in use']);
    expect([...w.wrote, ...w.made.map((e) => e.id)].map((id) => ledger.status.get(id)?.kind)).toEqual(Array(w.wrote.length + w.made.length).fill('accepted'));
    expect(w.wrote.map((id) => ledger.facts.get(id)?.batchN), 'what the child wrote is confirmed').toEqual([1, 1]);
  });
});

/** A phone of Mum's with her root, and the first root of each child's vault. */
async function mums(s: ReturnType<typeof scenario>, device: DeviceKey, name: string) {
  const { fx } = s, keyStore = memoryKeyStore(), store = memoryStore(), signer = fakeSigner({ key: fx.people.mum.key });
  for (const v of [fx.vaults.mum, fx.vaults.sam, fx.vaults.ada]) { await keyStore.put(rootKeyName(v.vaultId, rootFingerprint(v.root)), fromHex(v.root, 32)); await keyStore.put(rootsIndexName(v.vaultId), utf8(JSON.stringify([rootFingerprint(v.root)]))); }
  const dads = fx.vaults.dad, tier = dads.tiers.family!, epoch = epochId(1, dads.root); await keyStore.put(epochKeyName(tier, epoch), tierKey(dads.root, epoch, tier)); await keyStore.put(epochIndexName(tier), utf8(JSON.stringify([epoch])));
  await store.commit({ events: { put: s.events.map(rowOf) }, meta: await sealedMeta(keyStore, { [META.anchor]: fx.people.mum.pubkey, [META.familyId]: fx.familyId, [META.records]: JSON.stringify(fx.recordEvents.map(wireJson)) }) });
  const f = await openFathom({ store, keyStore, locks: inProcessLocks(), clock: { nowSeconds: () => 1_800_000_000 }, rng: insecureSeededRng(name), device, person: fx.people.mum.pubkey, signer });
  return { f, signer, facts: async () => (await store.readAll()).events.map((r) => trustStored(parseWire(r.wire))!).filter((e) => e.kind === KIND_FACT), state: (d: DeviceKey): string => { const b = f.snapshot()!.ledger.devices.get(d.pubkey); return b === undefined ? 'unknown' : b.by ?? 'in use'; } };
}
/** The family with what the parents' phones wrote; `named`: Dad's phone names the root nobody has for Sam's vault. */
function standard(o: Parameters<typeof scenario>[1] = {}, more: (s: ReturnType<typeof scenario>) => void = () => undefined) {
  const s = scenario({}, o), sam = s.fx.vaults.sam, own = sam.tiers.own!, first = rootFingerprint(sam.root);
  s.standardFamily(); for (const [i, record] of s.fx.recordEvents.entries()) s.fact('mumPhone', 'mum', 'family', { type: 'family', item: s.fx.familyId, op: i === 0 ? 'create' : 'edit', set: { record } });
  more(s); s.batch('mumPhone');
  s.fact('dadPhone', 'sam', 'keepers', { type: 'vault.config', item: sam.vaultId, op: 'create', set: { vault: sam.vaultId, roots: { [first]: { current: false, n: 1 }, [NOBODYS]: { current: true, n: 2 } }, tiers: { [own]: { name: 'own', epochs: [{ id: epochId(1, sam.root), root_fp: first }, { id: `e1-${NOBODYS.slice(0, 8)}`, root_fp: NOBODYS }] } } } }); s.batch('dadPhone');
  return s;
}
const underFirst = (s: ReturnType<typeof scenario>, made: readonly VerifiedEvent[]): boolean[] => made.filter((e) => readFactTags(e)!.tierId === s.fx.vaults.sam.tiers.own).map((e) => readFactHeader(e.content).epochId === epochId(1, s.fx.vaults.sam.root));

describe('a child\'s root nobody has, and what a parent\'s phone still removes (spec 02 §2, 04 §6)', () => {
  it('a child\'s phone removed in Settings: closed and removed under the root before it, with all it wrote kept', async () => {
    const s = standard(), wrote = [1, 2].map((n) => s.fact('samPhone', 'sam', 'own', written(n)).id), { f, facts, signer, state } = await mums(s, s.fx.devices.mumPhone, 'settings'), had = new Set((await facts()).map((e) => e.id));
    expect(await f.save({ vaultOwner: s.fx.people.sam.pubkey, tierName: 'own', content: written(9) })).toMatchObject({ ok: false, reason: 'no-key' });
    expect(await f.closeChildDevice(signer, s.fx.devices.samPhone.pubkey)).toMatchObject({ ok: true, batches: 1 });
    expect(state(s.fx.devices.samPhone)).toBe('identity'); expect(wrote.map((id) => f.snapshot()!.ledger.facts.get(id)?.batchN)).toEqual([1, 1]);
    const made = (await facts()).filter((e) => !had.has(e.id)); expect(underFirst(s, made)).toEqual([true, true]);
  });

  it('a child\'s device that only the lost phone had removed, of a child without a link to this parent: it stays removed, on the other parent\'s phone too in whatever order it comes', async () => {
    const s = standard({ noLink: [['sam', 'mum']] }, (x) => { x.removeByDevice('mumPhone', 'tabletSam', '0'); }), fresh = newDeviceKey(insecureSeededRng('restored')), { mumPhone, tabletSam } = s.fx.devices, { f, facts, signer, state } = await mums(s, fresh, 'restored'), before = [...s.events];
    expect(state(tabletSam)).toBe('device'); expect(f.snapshot()!.model.items.get(`${s.fx.people.sam.pubkey}|${s.fx.vaults.sam.vaultId}|vault.config`)?.result.state).toBeTruthy(); expect(await f.recover(signer, { replaces: [mumPhone.pubkey], stay: [tabletSam.pubkey] })).toMatchObject({ ok: true });
    expect([mumPhone, tabletSam, fresh].map(state)).toEqual(['identity', 'device', 'in use']);
    const made = (await facts()).filter((e) => e.pubkey === fresh.pubkey); expect(underFirst(s, made)).toEqual([true]);
    for (const events of [made, [...made].reverse()]) {
      const dad = await phone({ ...family(), s, before } as never, 'dad'); for (const e of events) await dad.receive([JSON.parse(wireJson(e)) as unknown]);
      const at = (d: DeviceKey) => dad.snapshot()!.ledger.devices.get(d.pubkey)?.by; expect([mumPhone, tabletSam, fresh].map(at)).toEqual(['identity', 'device', null]);
    }
  });

  it('nothing else goes there: neither a removal beside nobody\'s that made it, nor one that repeats none', async () => {
    const s = standard({}, (x) => { x.removeByDevice('mumPhone', 'tabletSam', '0'); }), { f } = await mums(s, s.fx.devices.mumPhone, 'narrow'), { samPhone, tabletSam, tabletAda } = s.fx.devices, sam = s.fx.people.sam.pubkey, epoch = epochId(1, s.fx.vaults.sam.root);
    const by = (d: DeviceKey) => ({ vaultOwner: sam, tierName: 'own' as const, epochId: epoch, content: { type: 'device' as const, item: deviceItemId(d.pubkey), op: 'edit' as const, set: { removal: { by: 'device', cut: '0' } } } });
    const event = s.fx.signAs('mum', { kind: 4469, created_at: 1_700_000_900, tags: [['p', tabletAda.pubkey], ['cut', '0'], ['app', 'fathom']], content: '' }), beside = { vaultOwner: s.fx.people.ada.pubkey, tierName: 'own' as const, content: { type: 'device' as const, item: deviceItemId(tabletAda.pubkey), op: 'edit' as const, set: { removal: { by: 'identity', cut: '0', event: JSON.parse(wireJson(event)) as unknown } } } };
    const no = { ok: false, reason: 'refused', detail: 'named-epoch' };
    expect(await f.save(by(tabletSam))).toEqual(no); expect(await f.saveMany([beside, by(tabletSam)])).toEqual(no); expect(await f.saveMany([beside, by(samPhone)])).toEqual(no); expect(await f.saveMany([beside])).toMatchObject({ ok: true });
  });
});
