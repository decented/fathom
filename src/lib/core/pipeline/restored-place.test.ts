import { describe, expect, it, vi } from 'vitest';
import { fakeSigner } from '../../../../test/fake-signer';
import { scenario } from '../../../../test/fixtures/scenario';
import { sealedMeta } from '../../../../test/sealed-meta';
import { fromHex, utf8 } from '../bytes';
import type { VerifiedEvent } from '../events/event';
import { type DeviceKey, newDeviceKey, readFactTags } from '../events/fact-event';
import { parseWire, wireJson } from '../events/wire';
import { writeExport } from '../export/export';
import { restore } from '../export/restore';
import { epochIndexName, epochKeyName, rootKeyName, rootsIndexName } from '../keys/keyring';
import { buildRootLock } from '../keys/root-lock';
import { epochId, rootFingerprint, tierKey } from '../keys/vault';
import { inProcessLocks, insecureSeededRng, type KeyStore, memoryKeyStore } from '../ports';
import { openFathom } from '../session';
import { memoryStore } from '../store/memory';
import { type EventRow, META, type Store } from '../store/store';

// A parent who isn't the managing guardian restores a file (spec 02 §2, 05 §3). The file has no key of the other parent's family tier, so the new phone can't open the `family` facts there and can't tell how far on
// the newest version of the record is. Its first fact has to come after the version it names all the same: otherwise the other parent's phone never binds it, is never asked about it and shows nothing it writes.

// Each case restores a whole export; give it room on a loaded machine.
vi.setConfig({ testTimeout: 60_000 });

const FAM = '27'.repeat(16), clock = { nowSeconds: () => 1_800_000_000 };
const rowOf = (ev: VerifiedEvent, authored: boolean): EventRow => { const t = readFactTags(ev); return { id: ev.id, wire: wireJson(ev), kind: ev.kind, author: ev.pubkey, v: t?.tierId ?? null, c: t?.counter ?? null, authored, storedAt: 0 }; };
const entry = (n: string) => ({ type: 'entry', item: n.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'x' } }) as const;
const opened = (store: Store, keyStore: KeyStore, device: DeviceKey, person: string) => openFathom({ store, keyStore, locks: inProcessLocks(), clock, rng: insecureSeededRng(`rng-${device.pubkey}`), device, person, signer: null });

describe('where a restored phone\'s first fact comes', () => {
  it.each([
    ['the managing guardian\'s change of the record', null], ['an entry in her own vault after that', 'mum'], ['an entry of his own after that', 'dad'], ['an entry of their child after that', 'sam'],
  ] as const)('the last thing written before the restore is %s: the managing guardian\'s phone binds the new phone, and all it writes counts there', async (_what, last) => {
    const s = scenario(); s.standardFamily(); const { mum, dad } = s.fx.people, { mumPhone, dadPhone } = s.fx.devices;
    s.fx.recordEvents.forEach((record, n) => s.fact('mumPhone', 'mum', 'family', { type: 'family', item: FAM, op: n === 0 ? 'create' : 'edit', set: { record } }));
    if (last === 'mum') s.fact('mumPhone', 'mum', 'family', entry('1a')); else if (last === 'dad') s.fact('dadPhone', 'dad', 'family', entry('1b')); else if (last === 'sam') s.fact('samPhone', 'sam', 'own', entry('1c'));
    s.batch('mumPhone');
    const meta = { [META.anchor]: mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(s.fx.recordEvents.map(wireJson)) };

    // His file, and his new phone from it.
    const src = memoryStore(), srcKeys = memoryKeyStore(), rng = insecureSeededRng('locks'), locks = [s.fx.vaults.dad, s.fx.vaults.sam].map((v) => buildRootLock({ device: dadPhone, recipient: dad.pubkey, vaultId: v.vaultId, root: v.root, rng, clock }));
    await src.commit({ events: { put: [...s.events.map((e) => rowOf(e, e.pubkey === dadPhone.pubkey)), ...locks.map((l) => rowOf(l, false))] }, meta: await sealedMeta(srcKeys, meta) });
    const file = await writeExport({ keyStore: srcKeys, store: src, device: dadPhone, person: dad.pubkey, record: s.fx.record, app: 'fathom-test', rng: insecureSeededRng('exp'), clock });
    const NEW = newDeviceKey(insecureSeededRng('dad-new')), store = memoryStore(), keyStore = memoryKeyStore(), signer = fakeSigner({ key: dad.key }), his = await opened(store, keyStore, NEW, dad.pubkey);
    expect(await restore({ file, signer, fathom: his, store, anchor: mum.pubkey, familyId: s.fx.familyId, keyStore })).toMatchObject({ ok: true, remainingLocks: 0 });
    expect([...his.snapshot()!.ledger.openedContent.values()].filter((c) => c.type === 'family'), 'her family facts don\'t open on his new phone').toEqual([]);
    expect(await his.recover(signer, { replaces: [dadPhone.pubkey] })).toEqual({ ok: true, removed: [dadPhone.pubkey] });
    for (const n of ['2a', '2b']) expect(await his.save({ vaultOwner: dad.pubkey, tierName: 'family', content: entry(n) })).toMatchObject({ ok: true });
    const wrote = (await store.events()).filter((e) => e.author === NEW.pubkey && e.v !== null);

    // Her phone, which holds everything, gets what he wrote.
    const theirs = memoryStore(), keys = memoryKeyStore(), { mum: hers, sam, dad: of } = s.fx.vaults, tier = of.tiers.family!, epoch = epochId(1, of.root);
    for (const v of [hers, sam]) { await keys.put(rootKeyName(v.vaultId, rootFingerprint(v.root)), fromHex(v.root, 32)); await keys.put(rootsIndexName(v.vaultId), utf8(JSON.stringify([rootFingerprint(v.root)]))); }
    await keys.put(epochKeyName(tier, epoch), tierKey(of.root, epoch, tier)); await keys.put(epochIndexName(tier), utf8(JSON.stringify([epoch])));
    await theirs.commit({ events: { put: s.events.map((e) => rowOf(e, e.pubkey === mumPhone.pubkey)) }, meta: await sealedMeta(keys, meta) });
    const managing = await opened(theirs, keys, mumPhone, mum.pubkey); await managing.receive(wrote.map((e) => parseWire(e.wire)));
    const { ledger } = managing.snapshot()!;
    expect([...ledger.conflicts]).toEqual([]);
    expect(ledger.devices.get(NEW.pubkey)).toMatchObject({ person: dad.pubkey, selfBound: true, cut: null });
    expect(ledger.devices.get(dadPhone.pubkey)?.by).toBe('identity');
    expect(wrote.map((e) => ledger.status.get(e.id))).toEqual(wrote.map(() => ({ kind: 'accepted' })));
  });
});
