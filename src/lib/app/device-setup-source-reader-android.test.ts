import { IDBKeyRange } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { deviceSetupPairFixture } from '../../../test/fixtures/device-setup-pair';
import { PALETTE } from '../core';
import { rootKeyName, rootsIndexName } from '../core/keys/keyring';
import { metaKeyName } from '../core/keys/meta-seal';
import { rootFingerprint } from '../core/keys/vault';
import { insecureSeededRng } from '../core/ports';
import { openDeviceDb } from '../platform/browser/device-db';
import { openIdbStore } from '../platform/idb/idb-store';
import { androidProfileKeyStore } from '../platform/android/keystore';
import { androidDeviceSetupStrings } from '../platform/android/device-setup-wrapping';
import type { AndroidVault, AndroidVaultImage } from '../platform/android/vault';
import { createProfile } from './profiles';
import { writeDeviceKey } from './key-names';
import { createDeviceSetupSourceTransfer } from './device-setup-source-transfer';
import { createDeviceSetupNativeSourceReaderFactory, readDeviceSetupSourceAuthKey } from './device-setup-source-reader';

// The native source reader and the source's AUTH key read over the Android app's vault (M5 task 4b): the same packet as over localStorage.
const cleanup: (() => void | Promise<void>)[] = [], unblock: (() => void)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const release of unblock.splice(0)) release(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
const profile = '9a'.repeat(16), tick = () => new Promise(resolve => setTimeout(resolve, 0));
const outcome = <T>(promise: Promise<T>) => promise.then(value => ({ value }), error => ({ error }));
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
async function fixture(strict: boolean) {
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
  // The Android app's KeyStore over a vault in memory, and the strict proofs' strings over the same vault (M5 task 4b).
  const images = new Map<string, AndroidVaultImage>(); let serial = 0;
  const vault: AndroidVault = {
    async load({ namespace }) { return structuredClone(images.get(namespace) ?? { revision: '0', slots: {}, grace: null }); },
    async commit({ namespace, revision, slots, grace }) {
      if ((images.get(namespace)?.revision ?? '0') !== revision) throw Object.assign(new Error('stale'), { name: 'Busy' });
      const image = structuredClone({ revision: (++serial).toString(16).padStart(32, '0'), slots, grace }); images.set(namespace, image); return { revision: image.revision };
    },
    async destroy() { throw new Error('not in this test'); },
  };
  const strings = androidDeviceSetupStrings({ vault, locks: h.locks }), map = images;
  const keys = androidProfileKeyStore({ idb: h.factory, profileId: profile, locks: h.locks, vault }); cleanup.push(() => keys.lock());
  if (strict) { await keys.withFreshDeviceSetupKey(crypto.getRandomValues(new Uint8Array(32)), async scope => { scope.preserve(); }, () => undefined); }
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


for (const strict of [false, true]) it(`reads the source packet and its AUTH key over the Android vault image (${strict ? 'a profile made by strict set-up' : 'an ordinary grace profile'})`, async () => {
  const h = await fixture(strict);
  const reader = await h.reader();
  const result = await outcome(reader.readDeviceSetupSourcePacket(h.bound.fact));
  expect(result).toEqual({ value: { ...h.expected, index: [expect.stringMatching(/"kind":1059/)] } }); await reader.close();
  const transfer = createDeviceSetupSourceTransfer({ open: h.openReader, clock: h.clock, async send() {} }); cleanup.push(() => transfer.close().catch(() => {}));
  expect(await outcome(transfer.send({ fact: h.bound.fact }))).toMatchObject({ value: { kind: 'finished' } });
  const key = await readDeviceSetupSourceAuthKey(h.ports, h.context, new AbortController().signal);
  expect(key.pubkey).toBe(h.context.device); key.secretKey.fill(0);
});

// Review R11-04: the AUTH key copy is wiped on every failure after it was made, and the first failure is the one reported.
it('wipes the AUTH key copy when the lock or the lease fails after it was made, and keeps the first failure', async () => {
  const h = await fixture(false), secret = h.s.fx.devices.mumPhone.secretKey, copies: Uint8Array[] = [], set = Uint8Array.prototype.set;
  vi.spyOn(Uint8Array.prototype, 'set').mockImplementation(function (this: Uint8Array, source: ArrayLike<number>, offset?: number) {
    if (this.length === 32 && source.length === 32 && Array.from(source).every((byte, i) => byte === secret[i])) copies.push(this);
    return set.call(this, source, offset);
  });
  const outer = (name: string) => name.startsWith('fathom-write-');
  const withLock: typeof h.locks.withLock = async (name, fn) => { const value = await h.locks.withLock(name, fn); if (outer(name)) throw new Error('lock manager aborted'); return value; };
  const failingRelease = async (name: string) => { const lease = await h.locks.tryHold(name); return lease && { release: async () => { await lease.release(); throw new Error('release failed'); } }; };
  for (const [locks, message] of [[{ withLock, tryHold: h.locks.tryHold.bind(h.locks) }, 'lock manager aborted'], [{ withLock: h.locks.withLock.bind(h.locks), tryHold: failingRelease }, 'release failed'],
    [{ withLock, tryHold: failingRelease }, 'lock manager aborted']] as const) {
    copies.length = 0;
    await expect(readDeviceSetupSourceAuthKey({ ...h.ports, locks: locks as typeof h.locks }, h.context, new AbortController().signal)).rejects.toThrow(message);
    expect(copies.length).toBeGreaterThan(0);
    for (const copy of copies) expect(copy.every(byte => byte === 0)).toBe(true);
  }
});
