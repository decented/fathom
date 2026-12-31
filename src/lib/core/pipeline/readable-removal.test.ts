import { afterEach, expect, it, vi } from 'vitest';
import { fakeClock, fakeSigner } from '../../../../test/fake-signer';
import { listDevices, scenario } from '../../../../test/fixtures/scenario';
import { sealedMeta } from '../../../../test/sealed-meta';
import { fromHex } from '../bytes';
import { newDeviceKey, readFactTags } from '../events/fact-event';
import { wireJson } from '../events/wire';
import { rootKeyName, rootsIndexName } from '../keys/keyring';
import { rootFingerprint } from '../keys/vault';
import { inProcessLocks, insecureSeededRng, memoryKeyStore } from '../ports';
import { openFathom, type Fathom } from '../session';
import { memoryStore } from '../store/memory';
import { META } from '../store/store';
import { browserEndpointCodec } from '../../platform/browser/sync-endpoint';

// The identity's own removal is kept as soon as it is signed, before anything is saved (spec 02 §4 "Kept removals").

const cores: Fathom[] = [], TABLET = newDeviceKey(insecureSeededRng('confirm tablet'));
afterEach(async () => { for (const core of cores.splice(0)) await core.close(); });

/** The managing parent's phone, with a tablet of theirs listed and bound, and their signer. */
async function phone(approve?: () => boolean) {
  const s = scenario({ mumTablet: { key: TABLET, owner: 'mum' } }); s.standardFamily(); listDevices(s, 'mum', TABLET); s.bindChild('mumPhone', TABLET); s.batch('mumPhone');
  const keys = memoryKeyStore(), store = memoryStore(), { mum } = s.fx.vaults, device = s.fx.devices.mumPhone, person = s.fx.people.mum.pubkey, fp = rootFingerprint(mum.root), clock = fakeClock(1800000000), signer = fakeSigner({ key: s.fx.people.mum.key, clock, ...(approve ? { approve } : {}) }), sign = vi.spyOn(signer, 'signEvent');
  await keys.put(rootKeyName(mum.vaultId, fp), fromHex(mum.root, 32)); await keys.put(rootsIndexName(mum.vaultId), new TextEncoder().encode(JSON.stringify([fp])));
  const top = Math.max(...s.events.filter((e) => e.pubkey === device.pubkey).map((e) => readFactTags(e)!.counter));
  await store.commit({ events: { put: s.events.map((e) => ({ id: e.id, wire: wireJson(e), kind: e.kind, author: e.pubkey, v: readFactTags(e)?.tierId ?? null, c: readFactTags(e)?.counter ?? null, authored: false, storedAt: clock.nowSeconds() })) },
    meta: await sealedMeta(keys, { [META.anchor]: person, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(s.fx.recordEvents.map(wireJson)), [META.counter]: String(top) }) });
  const core = await openFathom({ store, keyStore: keys, device, person, signer, locks: inProcessLocks(), clock, rng: insecureSeededRng('confirm'), outboxEndpoints: browserEndpointCodec, pause: async () => {}, closeWaitMs: 0 }); cores.push(core);
  return { s, store, person, sign, core, wanted: [{ device: TABLET.pubkey, person, cut: '0' }] };
}

it('a removal just signed counts though it can\'t be saved, and is saved later without asking the signer again', async () => {
  const { store, person, sign, core, wanted } = await phone();
  const { commit } = store; let refuse = true;
  store.commit = async (write) => { if (refuse && write.events?.put?.some((row) => row.kind === 4460)) throw new Error('nothing can be saved'); await commit.call(store, write); };
  await core.confirmRemovals(wanted).catch(() => {}); expect(sign).toHaveBeenCalledTimes(1);
  expect(core.snapshot()!.ledger.devices.get(TABLET.pubkey)?.cuts).toEqual([{ cut: '0', by: 'identity' }]); expect(core.keptRemovals().map((r) => r.device)).toEqual([TABLET.pubkey]);
  refuse = false; expect(await core.confirmRemovals(wanted)).toMatchObject({ ok: true, saved: 1 }); expect(sign).toHaveBeenCalledTimes(1); expect(await core.removalReadable(TABLET.pubkey, person)).toBe(true);
});

it('a removal that came by itself, from another device, is saved in the vault without asking the signer for one', async () => {
  const { s, person, sign, core, wanted } = await phone(), event = s.fx.signAs('mum', { kind: 4469, created_at: 1800000000, tags: [['p', TABLET.pubkey], ['cut', '0'], ['app', 'fathom']], content: '' });
  expect(await core.keepRemovals([{ event, from: s.fx.devices.dadPhone.pubkey }])).toBe(true); expect(await core.removalReadable(TABLET.pubkey, person)).toBe(false);
  expect(await core.confirmRemovals(wanted)).toMatchObject({ ok: true, saved: 1 }); expect(sign).not.toHaveBeenCalled(); expect(await core.removalReadable(TABLET.pubkey, person)).toBe(true);
});

it('refused by the signer, it is asked for again on the person\'s press while a restore isn\'t over, though this device is bound already; else a press leaves it', async () => {
  let yes = false; const { sign, core, wanted } = await phone(() => yes);
  expect(await core.confirmRemovals(wanted, false)).toMatchObject({ ok: false, reason: 'signer-refused' }); yes = true;
  await core.retryRefusedSigning(); expect(await core.confirmRemovals(wanted, false)).toMatchObject({ ok: false, reason: 'signer-refused' }); expect(sign).toHaveBeenCalledTimes(1);
  await core.retryRefusedSigning(undefined, true); expect(await core.confirmRemovals(wanted, false)).toMatchObject({ ok: true }); expect(sign).toHaveBeenCalledTimes(2);
});
