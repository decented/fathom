import { IDBKeyRange } from 'fake-indexeddb';
import { vi } from 'vitest';
import { deviceSetupPairFixture } from './device-setup-pair';
import { initializeDeviceSetupTarget } from '../../src/lib/app/device-setup-target';
import { readDeviceKey } from '../../src/lib/app/key-names';
import { profileKeyStore, type ProfileKeyStore, type DeviceSetupExistingKeyStore } from '../../src/lib/platform/browser/keystore';
import { idbGraceSlots } from '../../src/lib/platform/browser/keystore-storage';
import { openDeviceDb } from '../../src/lib/platform/browser/device-db';
import { openIdbStore } from '../../src/lib/platform/idb/idb-store';
/** Real source packet and native marked target; no input authentication is replaced. */
export async function nativeInputFixture(cleanup: (() => void | Promise<void>)[]) {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange); const h = await deviceSetupPairFixture(); cleanup.push(() => h.close());
  const db = await openDeviceDb({ factory: h.factory, keyRange: IDBKeyRange }); cleanup.push(() => db.close());
  const map = new Map<string, string>(), grace = idbGraceSlots(h.factory);
  const strings = { get length() { return map.size; }, key(index: number) { return [...map.keys()][index] ?? null; },
    getItem(name: string) { return map.get(name) ?? null; }, setItem(name: string, value: string) { map.set(name, value); }, removeItem(name: string) { map.delete(name); } };
  const keys = new Map<string, ProfileKeyStore & DeviceSetupExistingKeyStore>();
  const keyStoreFor = (profileId: string) => {
    let value = keys.get(profileId); if (!value) { value = profileKeyStore({ idb: h.factory, locks: h.locks, profileId, strings, grace, rp: { rpId: 'fathom.test', rpName: 'Fathom' } }); keys.set(profileId, value); } return value;
  };
  cleanup.push(() => { for (const value of keys.values()) value.lock(); });
  const issued = await h.source.issueDeviceSetupSource(); if (issued.kind !== 'issued') throw Error('native input issue');
  const ports = { ...h.ports, db, keyStoreFor };
  const result = await initializeDeviceSetupTarget(ports, issued.qr, { scope: h.targetScope, check() {}, onUri() {} });
  if (result.kind !== 'pending' || result.held !== null || result.hello !== 'staged') throw Error('native target initialization');
  const row = (await db.profile(result.profile))!, key = keyStoreFor(row.id); if (!await key.unlockGrace()) throw Error('native target grace');
  const device = (await readDeviceKey(key))!; key.lock(); cleanup.push(() => { device.secretKey.fill(0); });
  const store = await openIdbStore({ factory: h.factory, devicePubkey: device.pubkey }); cleanup.push(() => store.close());
  const hello = (await store.events()).find(event => event.kind === 1059)!;
  const candidate = await h.source.acceptDeviceSetupSourceHello(hello.wire); if (candidate.kind !== 'candidate') throw Error('native input hello');
  const bound = await h.source.confirmDeviceSetupSource(candidate.candidate); if (bound.kind !== 'bound') throw Error('native input binding');
  const staged = await h.source.stageDeviceSetupSource(bound.fact, { maxWraps: 32 }); if (staged.kind !== 'staged' || staged.pending) throw Error('native input staging');
  const packet = await h.source.readDeviceSetupSourcePacket(bound.fact); if (packet.kind !== 'packet') throw Error('native input packet');
  return { ...h, db, ports, strings, map, keyStoreFor, result, row, key, device, store, hello, bound, wires: packet.wires };
}
