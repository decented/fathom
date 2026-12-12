import { IDBKeyRange } from 'fake-indexeddb';
import { vi } from 'vitest';
import { deviceSetupPairFixture } from './device-setup-pair';
import { PALETTE } from '../../src/lib/core';
import { rootKeyName, rootsIndexName } from '../../src/lib/core/keys/keyring';
import { metaKeyName } from '../../src/lib/core/keys/meta-seal';
import { rootFingerprint } from '../../src/lib/core/keys/vault';
import { insecureSeededRng } from '../../src/lib/core/ports';
import { openDeviceDb } from '../../src/lib/platform/browser/device-db';
import { profileKeyStore } from '../../src/lib/platform/browser/keystore';
import { idbGraceSlots } from '../../src/lib/platform/browser/keystore-storage';
import { openIdbStore } from '../../src/lib/platform/idb/idb-store';
import { createProfile } from '../../src/lib/app/profiles';
import { writeDeviceKey } from '../../src/lib/app/key-names';
import { createDeviceSetupNativeSourceReaderFactory } from '../../src/lib/app/device-setup-source-reader';
const profile = '9a'.repeat(16);
export async function nativeSourceFixture(cleanup: (() => void | Promise<void>)[]) {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange); const h = await deviceSetupPairFixture(); cleanup.push(() => h.close());
  const issued = await h.source.issueDeviceSetupSource(); if (issued.kind !== 'issued') throw Error('fixture issue');
  const target = await h.target(issued.qr); target.keys.lock();
  const candidate = await h.source.acceptDeviceSetupSourceHello(target.original.wire); if (candidate.kind !== 'candidate') throw Error('fixture hello');
  const bound = await h.source.confirmDeviceSetupSource(candidate.candidate); if (bound.kind !== 'bound') throw Error('fixture confirmation');
  const staged = await h.source.stageDeviceSetupSource(bound.fact, { maxWraps: 32 }); if (staged.kind !== 'staged' || staged.pending) throw Error('fixture staging');
  const expected = await h.source.readDeviceSetupSourcePacket(bound.fact); if (expected.kind !== 'packet') throw Error('fixture packet');
  const rows = await h.sourceStore.readAll(), deleted = await h.sourceStore.deletedRows(), page = await h.sourceStore.metaNames('', 8192);
  if (page.more) throw Error('fixture metadata'); const meta: Record<string, string> = {};
  for (const name of page.names) { const value = await h.sourceStore.meta(name); if (value === null) throw Error('fixture metadata row'); meta[name] = value; }
  await h.source.close();
  const sourceStore = await openIdbStore({ factory: h.factory, devicePubkey: h.s.fx.devices.mumPhone.pubkey }); cleanup.push(() => sourceStore.close());
  await sourceStore.commit({ events: { put: rows.events }, parked: { put: rows.parked }, outbox: { put: rows.outbox }, deleted: { put: deleted }, meta });
  const map = new Map<string, string>(), strings = { get length() { return map.size; }, key(index: number) { return [...map.keys()][index] ?? null; },
    getItem(name: string) { return map.get(name) ?? null; }, setItem(name: string, value: string) { map.set(name, value); }, removeItem(name: string) { map.delete(name); } };
  const keys = profileKeyStore({ idb: h.factory, profileId: profile, strings, grace: idbGraceSlots(h.factory), locks: h.locks, rp: { rpId: 'fathom.test', rpName: 'Fathom' } }); cleanup.push(() => keys.lock());
  if (!(await keys.unlockGrace())) throw Error('fixture native grace');
  const names = [metaKeyName, ...Object.values(h.s.fx.vaults).flatMap(vault => [rootKeyName(vault.vaultId, rootFingerprint(vault.root)), rootsIndexName(vault.vaultId)])];
  for (const name of names) { const bytes = await h.sourceKeys.get(name); if (!bytes) throw Error('fixture retained native key'); try { await keys.put(name, bytes); } finally { bytes.fill(0); } }
  await writeDeviceKey(keys, h.s.fx.devices.mumPhone); keys.lock();
  const registry = await openDeviceDb({ factory: h.factory, keyRange: IDBKeyRange }); cleanup.push(() => registry.close());
  await createProfile(registry, { rng: insecureSeededRng('native-source-registry'), clock: h.clock }, { id: profile, person: h.s.fx.people.mum.pubkey, device: h.s.fx.devices.mumPhone.pubkey,
    role: 'guardian', name: 'Source', colour: PALETTE[0]!, familyId: h.s.fx.familyId, anchor: h.s.fx.people.mum.pubkey });
  const context = { profile, person: h.s.fx.people.mum.pubkey, device: h.s.fx.devices.mumPhone.pubkey };
  const ports = { factory: h.factory, strings, locks: h.locks, clock: h.clock }, factory = createDeviceSetupNativeSourceReaderFactory(ports, context);
  async function reader(signal = new AbortController().signal) { const value = await factory({ signal }); cleanup.push(() => value.close().catch(() => {})); return value; }
  return { ...h, target, bound, expected, sourceStore, keys, registry, map, context, ports, openReader: factory, reader };
}
