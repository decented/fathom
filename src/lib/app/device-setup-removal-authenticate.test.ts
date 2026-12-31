import { IDBKeyRange, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { deviceSetupPairFixture } from '../../../test/fixtures/device-setup-pair';
import { fakeSigner } from '../../../test/fake-signer';
import { buildBatchTemplate } from '../core/batches/batch';
import { fromHex, utf8 } from '../core/bytes';
import { verifySignedEvent, type VerifiedEvent } from '../core/events/event';
import { newDeviceKey, readFactTags } from '../core/events/fact-event';
import { deviceItemId } from '../core/facts/fields';
import { buildLedger } from '../core/model/ledger';
import { liveEpochBinding } from '../core/sync/epoch-trial';
import { parseWire, wireJson } from '../core/events/wire';
import * as cipher from '../core/crypto/fact-cipher';
import * as vaultModule from '../core/keys/vault';
import * as trialModule from '../core/sync/epoch-trial';
import { rootKeyName, rootsIndexName } from '../core/keys/keyring';
import { createMetaVault } from '../core/keys/meta-seal';
import { createDeviceSetupMetadata } from '../core/sync/device-setup-metadata';
import { DeviceSetupReads, loadDeviceSetupMetadata } from '../core/sync/device-setup-store';
import { encodeDeviceSetupQr, parseDeviceSetupQr } from '../core/sync/device-setup-qr';
import { rootFingerprint } from '../core/keys/vault';
import { openFact } from '../core/events/seal';
import { OpeningScope } from '../core/opening';
import type { KeyStore } from '../core/ports';
import { buildDeviceSetupRoot, openDeviceSetupMessage } from '../core/sync/device-setup-message';
import * as historyModule from '../core/sync/device-setup-history-closure';
import * as claimsModule from '../core/sync/device-setup-config-claims';
import { readDeviceSetupRemovalImage } from '../platform/idb/device-setup-removal-image';
import { withExistingDeviceSetupCompletionStore, withExistingDeviceSetupJournalStore, withExistingDeviceSetupStore } from '../platform/idb/device-setup-existing-store';
import { authenticateDeviceSetupRemovalImage } from './device-setup-removal-authenticate';
import { withDeviceSetupRemovalCapture } from './device-setup-removal-capture';
import { prepareDeviceSetupTargetInstallation } from './device-setup-target-inspect';
import { installDeviceSetupTargetRoots } from './device-setup-target-install';
import { completeDeviceSetupTarget } from './device-setup-target-complete';
import { DEVICE_SETUP_TARGET_BOOTSTRAP_KEY } from './device-setup-target';

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanups.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
async function harness(phase: 'pending' | 'installing' | 'installed' | 'completed' = 'pending', includeForeign = false) {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange); const h = await deviceSetupPairFixture(); cleanups.push(() => h.close());
  const issued = await h.source.issueDeviceSetupSource(); if (issued.kind !== 'issued') throw Error('fixture issue'); const target = await h.target(issued.qr);
  const accepted = await h.source.acceptDeviceSetupSourceHello(target.original.wire); if (accepted.kind !== 'candidate') throw Error('fixture hello');
  const bound = await h.source.confirmDeviceSetupSource(accepted.candidate); if (bound.kind !== 'bound') throw Error('fixture binding');
  const staged = await h.source.stageDeviceSetupSource(bound.fact, { maxWraps: 32 }); if (staged.kind !== 'staged' || staged.pending) throw Error('fixture staging');
  const vaults = [h.s.fx.vaults.mum, h.s.fx.vaults.sam, h.s.fx.vaults.ada], tiers = new Set(vaults.flatMap(vault => Object.values(vault.tiers)));
  const incoming = (await h.sourceStore.events()).filter(row => row.kind === 4460 && (includeForeign || tiers.has(readFactTags(verifySignedEvent(parseWire(row.wire))!)!.tierId)) || row.kind === 1059 && verifySignedEvent(parseWire(row.wire))!.tags.some(tag => tag[0] === 'p' && tag[1] === target.device.pubkey));
  await target.store.commit({ events: { put: incoming.map(row => ({ ...row, authored: false, imported: true })) } }); target.keys.lock();
  const scope = new OpeningScope(); cleanups.push(() => scope.cancel()); const signer = fakeSigner({ key: h.s.fx.people.mum.key, clock: h.clock });
  if (phase !== 'pending') await prepareDeviceSetupTargetInstallation({ db: h.db, locks: h.locks, rng: h.ports.rng, signer, keyStoreFor: h.keyStoreFor,
    withStore: (device, work, check) => withExistingDeviceSetupJournalStore({ factory: h.factory, device, work, check }) }, target.row.id, target.row.deviceSetup!, h.s.fx.recordEvents.map(wireJson), { scope, check() {} });
  if (phase === 'installed' || phase === 'completed') await installDeviceSetupTargetRoots({ db: h.db, locks: h.locks, signer, keyStoreFor: h.keyStoreFor,
    withStore: (device, work, check) => withExistingDeviceSetupStore({ factory: h.factory, device, work, check }) }, target.row.id, target.row.deviceSetup!, { scope, check() {} });
  if (phase === 'completed') await completeDeviceSetupTarget({ db: h.db, locks: h.locks, signer, rng: h.ports.rng, keyStoreFor: h.keyStoreFor,
    withStore: (device, work, check) => withExistingDeviceSetupCompletionStore({ factory: h.factory, device, work, check }) }, target.row.id, target.row.deviceSetup!, { scope, check() {} });
  const keyNames = new Set(['device', 'signer', 'session', 'meta', DEVICE_SETUP_TARGET_BOOTSTRAP_KEY,
    ...vaults.flatMap(vault => [rootsIndexName(vault.vaultId), rootKeyName(vault.vaultId, rootFingerprint(vault.root))])]);
  async function values() {
    const map = new Map<string, Uint8Array>();
    await target.keys.withExistingDeviceSetupReadKey(async keys => {
      for (const name of [...keyNames].sort()) { const value = await keys.get(name); if (value) map.set(name, new Uint8Array(value)); }
    }, () => {});
    cleanups.push(() => { for (const bytes of map.values()) bytes.fill(0); }); return map;
  }
  async function run(check: () => void = () => {}) {
    const map = await values(), source: KeyStore = { async get(name) { const value = map.get(name); return value ? new Uint8Array(value) : null; }, async put() { throw Error('unexpected put'); }, async delete() { throw Error('unexpected delete'); } };
    const image = await readDeviceSetupRemovalImage({ factory: h.factory, device: target.device.pubkey, check });
    return withDeviceSetupRemovalCapture({ image, source, names: [...map.keys()].sort(), expected: { profile: target.row.id, reservation: target.row.deviceSetup!, person: target.row.person, device: target.row.device }, check,
      work: capture => authenticateDeviceSetupRemovalImage(capture) });
  }
  async function put(name: string, bytes: Uint8Array) { await target.keys.unlockGrace(); try { await target.keys.put(name, bytes); keyNames.add(name); } finally { target.keys.lock(); } }
  async function append(event: VerifiedEvent) {
    const tags = readFactTags(event); await target.store.commit({ events: { put: [{ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey,
      v: tags?.tierId ?? null, c: tags?.counter ?? null, authored: false, imported: true, storedAt: h.clock.nowSeconds() }] } });
  }
  return { ...h, target, bound, incoming, scope, signer, vaults, values, run, put, append };
}

it.each(['pending', 'installing', 'installed', 'completed'] as const)('authenticates actual staged %s ownership without an ordinary session or signer', async phase => {
  const h = await harness(phase), before = await h.target.store.readAll(), sign = vi.spyOn(h.signer, 'signEvent');
  await expect(h.run()).resolves.toBeUndefined(); expect(sign).not.toHaveBeenCalled(); expect(await h.target.store.readAll()).toEqual(before);
  expect((await h.db.profile(h.target.row.id))!.deviceSetup).toBe(h.target.row.deviceSetup);
});
it.each(['pending', 'completed'] as const)('authenticates a %s image that holds a session value (spec 01 §2): a known name, not a root', async phase => {
  const h = await harness(phase); await h.put('session', utf8('11'.repeat(32)));
  await expect(h.run()).resolves.toBeUndefined();
});
it('accepts an authenticated installing index-first prefix without its raw root value', async () => {
  const h = await harness('installing'), vault = h.vaults[0]!, fp = rootFingerprint(vault.root); await h.put(rootsIndexName(vault.vaultId), utf8(JSON.stringify([fp])));
  await expect(h.run()).resolves.toBeUndefined();
});
it('opens each actual fact ciphertext exactly once across all rooted positive, negative and replay trials', async () => {
  const h = await harness('completed'), decrypt = vi.spyOn(cipher, 'decryptFactContent');
  await expect(h.run()).resolves.toBeUndefined();
  const ciphers = h.incoming.filter(row => row.kind === 4460).map(row => verifySignedEvent(parseWire(row.wire))!.content);
  expect(decrypt).toHaveBeenCalledTimes(ciphers.length);
  for (const content of ciphers) expect(decrypt.mock.calls.filter(([wire]) => wire === content)).toHaveLength(1);
});
it('omits every unavailable-key predecessor from a trial cache rather than lending later decoded knowledge', async () => {
  const h = await harness(), actual = historyModule.closeDeviceSetupHistory; let checked = false;
  vi.spyOn(historyModule, 'closeDeviceSetupHistory').mockImplementation(async args => { expect(args.openedForBasis!(() => null).size).toBe(0); checked = true; return actual(args); });
  await expect(h.run()).resolves.toBeUndefined(); expect(checked).toBe(true);
});
it('rejects a 32-byte wrong trial key instead of reusing a cached plaintext', async () => {
  const h = await harness(), borrowed: Uint8Array[] = [];
  const close = historyModule.closeDeviceSetupHistory;
  vi.spyOn(historyModule, 'closeDeviceSetupHistory').mockImplementation(async args => { args.openedForBasis!(() => { const bytes = new Uint8Array(32).fill(9); borrowed.push(bytes); return bytes; }); return close(args); });
  await expect(h.run()).rejects.toMatchObject({ reason: 'key-conflict' });
  expect(borrowed).toHaveLength(1); expect(borrowed[0]).toEqual(new Uint8Array(32));
});
it('wipes every actual derived tier-key copy and returned history root after full audit settlement', async () => {
  const h = await harness('completed'), derive = vaultModule.tierKey, close = historyModule.closeDeviceSetupHistory, borrowed: Uint8Array[] = [];
  vi.spyOn(vaultModule, 'tierKey').mockImplementation((...args) => { const key = derive(...args); borrowed.push(key); return key; });
  vi.spyOn(historyModule, 'closeDeviceSetupHistory').mockImplementation(async args => { const history = await close(args); borrowed.push(...history.roots.map(root => root.bytes)); return history; });
  await expect(h.run()).resolves.toBeUndefined(); expect(borrowed.length).toBeGreaterThan(3); for (const bytes of borrowed) expect(bytes).toEqual(new Uint8Array(32));
});
it('wipes every actual private copied root buffer after full audit settlement', async () => {
  const h = await harness('completed'), expected = fromHex(h.vaults[0]!.root, 32), set = Uint8Array.prototype.set, borrowed: Uint8Array[] = [];
  vi.spyOn(Uint8Array.prototype, 'set').mockImplementation(function (this: Uint8Array, source: ArrayLike<number>, offset?: number) {
    const result = set.call(this, source, offset); if (this.length === 32 && source.length === 32 && Array.from(source).every((byte, index) => byte === expected[index])) borrowed.push(this); return result;
  });
  await expect(h.run()).resolves.toBeUndefined(); expect(borrowed.length).toBeGreaterThan(1); for (const bytes of borrowed) expect(bytes).toEqual(new Uint8Array(32)); expected.fill(0);
});
it('holds an extra correctly signed and encrypted other-adult root', async () => {
  const h = await harness(), vault = h.s.fx.vaults.dad, root = fromHex(vault.root, 32);
  try { await h.append(buildDeviceSetupRoot({ device: h.s.fx.devices.mumPhone, recipient: h.target.device.pubkey, root, vault: vault.vaultId, recipientBinding: h.bound.fact,
    rng: h.ports.rng, clock: h.clock, scope: h.scope, check() {} }).event); } finally { root.fill(0); }
  await expect(h.run()).rejects.toMatchObject({ reason: 'foreign-scope' });
});
it('holds a correctly delivered own-vault root that no independently rooted family/configuration claim owns', async () => {
  const h = await harness(), vault = h.vaults[0]!, root = new Uint8Array(32).fill(99);
  try { await h.append(buildDeviceSetupRoot({ device: h.s.fx.devices.mumPhone, recipient: h.target.device.pubkey, root, vault: vault.vaultId, recipientBinding: h.bound.fact,
    rng: h.ports.rng, clock: h.clock, scope: h.scope, check() {} }).event); } finally { root.fill(0); }
  await expect(h.run()).rejects.toMatchObject({ reason: 'root-frontier' });
});
it('requires the actual record chain to match the original protected QR pin even after coherent metadata resealing', async () => {
  const h = await harness(); let bootstrap!: Record<string, unknown>, meta!: Uint8Array;
  await h.target.keys.withExistingDeviceSetupReadKey(async keys => { bootstrap = JSON.parse(new TextDecoder().decode((await keys.get(DEVICE_SETUP_TARGET_BOOTSTRAP_KEY))!)); meta = new Uint8Array((await keys.get('meta'))!); }, () => {});
  const qr = encodeDeviceSetupQr({ ...parseDeviceSetupQr(bootstrap.qr as string), chainDigest: '00'.repeat(32) }, () => {}), scope = new OpeningScope(), vault = createMetaVault(meta, h.ports.rng), reads = new DeviceSetupReads(h.target.store, scope, () => {});
  let loaded: Awaited<ReturnType<typeof loadDeviceSetupMetadata>> | null = null;
  try {
    const codec = createDeviceSetupMetadata({ device: h.target.device, person: h.target.row.person, vault, scope, check() {} }); loaded = await loadDeviceSetupMetadata(reads, codec);
    const original = loaded.journals[0]!.journal, journal = { ...original, state: { ...original.state, qr } };
    await h.target.store.commit({ meta: { [codec.journalName(original.ceremony, 'target')]: codec.sealJournal(original.ceremony, 'target', journal) } });
    await h.put(DEVICE_SETUP_TARGET_BOOTSTRAP_KEY, utf8(JSON.stringify({ ...bootstrap, qr })));
  } finally { scope.cancel(); await reads.drain(); vault.wipe(); meta.fill(0); if (loaded) for (const entry of loaded.journals) for (const bytes of entry.proofs.values()) bytes.fill(0); }
  await expect(h.run()).rejects.toMatchObject({ reason: 'pin-mismatch' });
});
it.each(['device', 'author', 'clock', 'tier'] as const)('requires the exact target-binding %s context independently of delivery encryption', async which => {
  const h = await harness(), extra = newDeviceKey(h.ports.rng); cleanups.push(() => { extra.secretKey.fill(0); });
  const source = h.s.fx.devices.mumPhone, actual = h.target.device.pubkey;
  if (which === 'author') await h.append(h.s.fx.sealWith(source, 'mum', 'family', { l: '1000000', type: 'device', item: deviceItemId(extra.pubkey), op: 'create', set: { device: extra.pubkey, label: 'Another device', platform: 'web' } }, 300));
  const device = which === 'device' ? extra.pubkey : actual, sender = which === 'author' ? extra : source;
  const binding = h.s.fx.sealWith(sender, 'mum', which === 'tier' ? 'private' : 'family', { l: which === 'clock' ? '0' : '1000001', type: 'device', item: deviceItemId(device), op: 'create', set: { device, label: 'Replacement context', platform: 'web' } }, which === 'author' ? 1 : 301);
  await h.append(binding); const old: string[] = [];
  for (const row of h.incoming.filter(row => row.kind === 1059)) { try { if (openDeviceSetupMessage(row.wire, h.target.device, h.scope, () => {}).kind === 'root') old.push(row.id); } catch { /* Signed record carriers have their own inner format. */ } }
  await h.target.store.commit({ events: { del: old } });
  for (const vault of h.vaults) { const root = fromHex(vault.root, 32); try { await h.append(buildDeviceSetupRoot({ device: source, recipient: actual, root, vault: vault.vaultId, recipientBinding: binding.id, rng: h.ports.rng, clock: h.clock, scope: h.scope, check() {} }).event); } finally { root.fill(0); } }
  await expect(h.run()).rejects.toMatchObject({ reason: 'unproved-binding' });
});
it('holds a protected index entry outside the independently authenticated frontier', async () => {
  const h = await harness('installing'), vault = h.vaults[0]!; await h.put(rootsIndexName(vault.vaultId), utf8(JSON.stringify(['11'.repeat(32)])));
  await expect(h.run()).rejects.toMatchObject({ reason: 'root-namespace' });
});
it('holds duplicate protected index entries without silently normalizing the native namespace', async () => {
  const h = await harness('installing'), vault = h.vaults[0]!, fp = rootFingerprint(vault.root); await h.put(rootsIndexName(vault.vaultId), utf8(JSON.stringify([fp, fp])));
  await expect(h.run()).rejects.toMatchObject({ reason: 'root-namespace' });
});
it('holds a protected root index appearing before the authenticated installing phase', async () => {
  const h = await harness(), vault = h.vaults[0]!; await h.put(rootsIndexName(vault.vaultId), utf8(JSON.stringify([rootFingerprint(vault.root)])));
  await expect(h.run()).rejects.toMatchObject({ reason: 'root-namespace' });
});
it.each(['raw', 'prefix'] as const)('holds a completed namespace with a missing authenticated %s root component', async which => {
  const h = await harness('completed'), vault = h.vaults[0]!; await h.target.keys.unlockGrace();
  try { await h.target.keys.delete(rootKeyName(vault.vaultId, rootFingerprint(vault.root))); if (which === 'prefix') await h.target.keys.delete(rootsIndexName(vault.vaultId)); } finally { h.target.keys.lock(); }
  await expect(h.run()).rejects.toMatchObject({ reason: 'root-namespace' });
});
it('holds an authenticated fact ciphertext whose supported content fields are invalid', async () => {
  const h = await harness(); await h.append(h.s.fx.sealWith(h.s.fx.devices.mumPhone, 'mum', 'family', { l: '1000000', type: 'entry', item: 'ab'.repeat(16), op: 'create', set: { date: 'invalid', mode: 'write', text: 'bad fields' } }, 300));
  await expect(h.run()).rejects.toMatchObject({ reason: 'invalid-fact' });
});
it('holds a typed barrier whose absent payload cannot prove its claimed signed header and tomb association', async () => {
  const h = await harness(), cause = h.incoming.find(row => row.kind === 4460)!.id;
  await h.target.store.commit({ deleted: { put: [{ type: 'event', id: '22'.repeat(32), author: h.s.fx.devices.mumPhone.pubkey, c: 1, l: '1', cause, at: h.clock.nowSeconds() }] } });
  await expect(h.run()).rejects.toMatchObject({ reason: 'unproved-barrier' });
});
it.each([false, 0, '', undefined])('preserves first falsy cancellation %s during rooted trials and cleanup', async failure => {
  const h = await harness(), actual = historyModule.closeDeviceSetupHistory; let cancelled = false;
  vi.spyOn(historyModule, 'closeDeviceSetupHistory').mockImplementation(async args => { cancelled = true; return actual(args); });
  await expect(h.run(() => { if (cancelled) throw failure; })).rejects.toBe(failure);
});

it('holds unreadable other-adult ciphertext from the original all-family staging fixture', async () => {
 const h = await harness('pending', true), before = await h.target.store.readAll();
 await expect(h.run()).rejects.toMatchObject({ reason: 'invalid-fact' }); expect(await h.target.store.readAll()).toEqual(before);
});
it.each(['source', 'target'] as const)('authenticates historical %s ownership after an identity cut that prevents ordinary readiness', async which => {
  const h = await harness('completed'), target = which === 'source' ? h.s.fx.devices.mumPhone.pubkey : h.target.device.pubkey;
  const event = h.s.fx.signAs('mum', { kind: 4469, created_at: h.clock.nowSeconds(), tags: [['p', target], ['cut', '0'], ['app', 'fathom']], content: '' });
  const removal = h.s.fx.sealWith(h.s.fx.devices.dadPhone, 'mum', 'family', { l: '1000000', type: 'device', item: deviceItemId(target), op: 'edit', set: { removal: { by: 'identity', cut: '0', event } } }, 200);
  await h.append(removal);
  const events = (await h.target.store.events()).filter(row => row.kind === 4460).map(row => verifySignedEvent(parseWire(row.wire))!);
  const ledger = buildLedger({ ...h.s.input(), events }); expect(liveEpochBinding(ledger, target, h.target.row.person)).toBeNull();
  expect(ledger.identityCuts(target, h.target.row.person)).toContain('0'); await expect(h.run()).resolves.toBeUndefined();
});
it('authenticates after the source session closes and the original QR lease expires', async () => {
  const h = await harness('completed'); await h.source.close(); await h.clock.advance(24 * 60 * 60 * 1000);
  await expect(h.run()).resolves.toBeUndefined();
});
async function carryBatch(h: Awaited<ReturnType<typeof harness>>, device: ReturnType<typeof newDeviceKey>, covered: VerifiedEvent, signer: 'mum' | 'dad' = 'mum', counter = 2) {
  const signed = h.s.fx.signAs(signer, buildBatchTemplate({ device: device.pubkey, n: 1, prev: null, range: [1, 1], factIds: [covered.id], saltHex: '77'.repeat(16), createdAt: h.clock.nowSeconds() }));
  await h.append(h.s.fx.sealWith(device, 'mum', 'family', { l: '1000010', type: 'batch', item: signed.id.slice(0, 32), op: 'create', set: { batch: signed } }, counter));
}
async function cutOriginalSource(h: Awaited<ReturnType<typeof harness>>) {
  const target = h.s.fx.devices.mumPhone.pubkey, event = h.s.fx.signAs('mum', { kind: 4469, created_at: h.clock.nowSeconds(), tags: [['p', target], ['cut', '0'], ['app', 'fathom']], content: '' });
  await h.append(h.s.fx.sealWith(h.s.fx.devices.dadPhone, 'mum', 'family', { l: '999999', type: 'device', item: deviceItemId(target), op: 'edit', set: { removal: { by: 'identity', cut: '0', event } } }, 200));
}
it('does not treat a person-signed data batch as a qualifying device create', async () => {
  const h = await harness(), device = newDeviceKey(h.ports.rng); cleanups.push(() => { device.secretKey.fill(0); });
  const fact = h.s.fx.sealWith(device, 'mum', 'family', { l: '1000000', type: 'entry', item: '88'.repeat(16), op: 'create', set: { date: '2026-10-22', mode: 'write', text: 'unbound data' } }, 1);
  await h.append(fact); await carryBatch(h, device, fact); await expect(h.run()).rejects.toMatchObject({ reason: 'unproved-device' });
});
it('retains one bounded history-work meter from root closure through historical ownership', async () => {
  const h = await harness(), charge = claimsModule.DeviceSetupHistoryWork.prototype.charge, close = historyModule.closeDeviceSetupHistory;
  const charged = new Map<InstanceType<typeof claimsModule.DeviceSetupHistoryWork>, number>();
  vi.spyOn(claimsModule.DeviceSetupHistoryWork.prototype, 'charge').mockImplementation(function (this: InstanceType<typeof claimsModule.DeviceSetupHistoryWork>, count: number) {
    charge.call(this, count); charged.set(this, (charged.get(this) ?? 0) + count);
  });
  vi.spyOn(historyModule, 'closeDeviceSetupHistory').mockImplementation(async args => {
    const result = await close(args), work = args.work!; expect(charged.has(work)).toBe(true); work.charge(claimsModule.DEVICE_SETUP_TARGET_HISTORY_WORK - charged.get(work)!); return result;
  });
  await expect(h.run()).rejects.toMatchObject({ reason: 'scope-too-large' });
});
it('requires the identity batch to cover the actual self-binding create rather than another data fact', async () => {
  const h = await harness(), device = newDeviceKey(h.ports.rng); cleanups.push(() => { device.secretKey.fill(0); });
  await cutOriginalSource(h);
  const fact = h.s.fx.sealWith(device, 'mum', 'family', { l: '1000000', type: 'entry', item: '99'.repeat(16), op: 'create', set: { date: '2026-10-22', mode: 'write', text: 'covered data' } }, 1); await h.append(fact);
  await h.append(h.s.fx.sealWith(device, 'mum', 'family', { l: '1000001', type: 'device', item: deviceItemId(device.pubkey), op: 'create', set: { device: device.pubkey, record_version: 2, label: 'Uncovered create', platform: 'web' } }, 2));
  await carryBatch(h, device, fact, 'mum', 3); await expect(h.run()).rejects.toMatchObject({ reason: 'unproved-device' });
});
it('requires a guardian self-binding to satisfy the original first-device or identity-removal recovery condition', async () => {
  const h = await harness(), device = newDeviceKey(h.ports.rng); cleanups.push(() => { device.secretKey.fill(0); });
  const original = h.s.fx.recordEvents.at(-1)!, content = JSON.parse(original.content);
  await h.append(h.s.fx.signAs('mum', { kind: 4464, created_at: h.clock.nowSeconds(), tags: [], content: JSON.stringify({ ...content, version: content.version + 1,
    devices: { ...content.devices, [h.target.row.person]: [h.s.fx.devices.mumPhone.pubkey] } }) }));
  const create = h.s.fx.sealWith(device, 'mum', 'family', { l: '1000000', type: 'device', item: deviceItemId(device.pubkey), op: 'create', set: { device: device.pubkey, record_version: content.version + 1, label: 'Invalid recovery', platform: 'web' } }, 1);
  await h.append(create); await carryBatch(h, device, create); await expect(h.run()).rejects.toMatchObject({ reason: 'unproved-device' });
});
it('does not accept a different person signing a self-binding batch for the own-person vault', async () => {
  const h = await harness(), device = newDeviceKey(h.ports.rng); cleanups.push(() => { device.secretKey.fill(0); });
  await cutOriginalSource(h);
  const create = h.s.fx.sealWith(device, 'mum', 'family', { l: '1000000', type: 'device', item: deviceItemId(device.pubkey), op: 'create', set: { device: device.pubkey, record_version: 2, label: 'Wrong identity signer', platform: 'web' } }, 1);
  await h.append(create); await carryBatch(h, device, create, 'dad'); await expect(h.run()).rejects.toMatchObject({ reason: 'unproved-device' });
});
it('requires a historical device-create edge to follow its author binding clock', async () => {
  const h = await harness(), device = newDeviceKey(h.ports.rng); cleanups.push(() => { device.secretKey.fill(0); });
  await h.append(h.s.fx.sealWith(h.s.fx.devices.mumPhone, 'mum', 'family', { l: '0', type: 'device', item: deviceItemId(device.pubkey), op: 'create', set: { device: device.pubkey, label: 'Backdated create', platform: 'web' } }, 300));
  await h.append(h.s.fx.sealWith(device, 'mum', 'family', { l: '1000000', type: 'entry', item: 'aa'.repeat(16), op: 'create', set: { date: '2026-10-22', mode: 'write', text: 'unproved child edge' } }, 1));
  await expect(h.run()).rejects.toMatchObject({ reason: 'unproved-device' });
});
it('authenticates an actual retained signed event/tomb barrier association and holds a forged header', async () => {
  const h = await harness('completed'), item = '33'.repeat(16), photo = '44'.repeat(32);
  expect((await h.source.save({ vaultOwner: h.target.row.person, tierName: 'private', content: { type: 'entry', item, op: 'create', set: { date: '2026-10-22', mode: 'write', text: 'retained barrier evidence',
    media: [{ media_id: '66'.repeat(16), type: 'photo', mime: 'image/jpeg', size: 16, sha256: photo, key: '55'.repeat(32) }] } } })).ok).toBe(true);
  expect((await h.source.save({ vaultOwner: h.target.row.person, tierName: 'private', content: { type: 'entry', item, op: 'tombstone' } })).ok).toBe(true);
  const tiers = new Set(h.vaults.flatMap(vault => Object.values(vault.tiers))), incoming = (await h.sourceStore.events()).filter(row => row.kind === 4460 && tiers.has(readFactTags(verifySignedEvent(parseWire(row.wire))!)!.tierId));
  await h.target.store.commit({ events: { put: incoming.map(row => ({ ...row, authored: false, imported: true })) } });
  const facts = incoming.flatMap(row => { const event = verifySignedEvent(parseWire(row.wire))!, opened = openFact(event, h.s.fx.keyFor); return opened.ok && opened.fact.content.item === item ? [opened.fact] : []; });
  const target = facts.find(fact => fact.content.op === 'create')!, cause = facts.find(fact => fact.content.op === 'tombstone')!; expect(target).toBeDefined(); expect(cause).toBeDefined();
  const barrier = { type: 'event' as const, id: target.id, author: target.author, c: target.counter, l: target.content.l, cause: cause.id, at: h.clock.nowSeconds() };
  const blob = { type: 'blob' as const, id: photo, author: null, c: null, cause: cause.id, at: h.clock.nowSeconds() };
  const trial = trialModule.buildEpochTrialLedger; let checked = false;
  vi.spyOn(trialModule, 'buildEpochTrialLedger').mockImplementation(args => { if (args.barriers.some(row => row.type === 'event' && row.id === target.id)) { expect(args.caches.open.has(target.id)).toBe(false); checked = true; } return trial(args); });
  await h.target.store.commit({ deleted: { put: [barrier, blob] } }); await expect(h.run()).resolves.toBeUndefined(); expect(checked).toBe(true);
  const unrelated = h.source.snapshot()!.ledger.devices.get(h.s.fx.devices.mumPhone.pubkey)!.bindingFactId;
  for (const forged of [{ ...barrier, author: h.target.device.pubkey }, { ...barrier, c: 501 }, { ...barrier, l: '0' }, { ...barrier, cause: unrelated }]) {
    await h.target.store.commit({ deleted: { put: [forged] } }); await expect(h.run()).rejects.toMatchObject({ reason: 'unproved-barrier' });
  }
  await h.target.store.commit({ deleted: { put: [barrier, { ...blob, cause: unrelated }] } }); await expect(h.run()).rejects.toMatchObject({ reason: 'unproved-barrier' });
});
