import { afterEach, expect, it, vi } from 'vitest';
import { makeFixtureFamily } from '../../../../test/fixtures/family';
import { utf8 } from '../bytes';
import { newDeviceKey } from '../events/fact-event';
import { wireJson } from '../events/wire';
import { buildMetaLock, createMetaVault, DEVICE_SETUP_INDEX_META_NAME, DEVICE_SETUP_META_PREFIX, metaKeyName } from '../keys/meta-seal';
import { rootFingerprint } from '../keys/vault';
import { OpeningScope } from '../opening';
import { fixedClock, insecureSeededRng, memoryKeyStore } from '../ports';
import { memoryStore } from '../store/memory';
import { META } from '../store/store';
import { captureDeviceSetupChain } from './device-setup-chain';
import { createDeviceSetupMetadata } from './device-setup-metadata';
import { buildDeviceSetupHello } from './device-setup-message';
import { assertDeviceSetupOrdinaryOpening } from './device-setup-open-gate';
import { encodeDeviceSetupQr } from './device-setup-qr';
import { DeviceSetupReads, loadDeviceSetupMetadata } from './device-setup-store';
import { captureDeviceSetupTargetCompleted, checkDeviceSetupTargetCompletedFloors, checkDeviceSetupTargetCompletedIndex, prepareDeviceSetupTargetCompleted } from './device-setup-target-completed';
import { wireDigest } from './record-wrap';
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); });
async function harness() {
  const family = makeFixtureFamily(), rng = insecureSeededRng('target-completion-metadata'), scope = new OpeningScope(), metaKey = new Uint8Array(32).fill(7), vault = createMetaVault(new Uint8Array(metaKey), rng);
  const person = family.people.mum.pubkey, device = newDeviceKey(rng), chain = captureDeviceSetupChain(family.recordEvents.map(wireJson), person, family.familyId, () => {});
  const qr = { v: 1 as const, type: 'fathom-adult-device-setup' as const, ...chain.pin, person, device: family.devices.mumPhone.pubkey, code: '11'.repeat(16), issuedAt: 1700000000, expiresAt: 1700000600, relays: [] };
  const codec = createDeviceSetupMetadata({ device, person, vault, scope, check() {} }), expected = { profile: '22'.repeat(16), reservation: '33'.repeat(16) }, ceremony = '44'.repeat(16);
  const hello = buildDeviceSetupHello({ device, recipient: qr.device, code: qr.code, rng, clock: fixedClock(qr.issuedAt), scope, check() {} });
  const frontier = [family.vaults.mum, family.vaults.sam, family.vaults.ada].map(value => [value.vaultId, rootFingerprint(value.root)]).sort((a, b) => a[0]! < b[0]! ? -1 : 1);
  const basis = { head: chain.pin.head, chainDigest: chain.pin.chainDigest, sourceBinding: '55'.repeat(32), recipientBinding: '66'.repeat(32),
    frontierDigest: wireDigest(JSON.stringify(['fathom-device-setup-root-frontier-v1', family.familyId, chain.pin.head, person, qr.device, '55'.repeat(32), frontier])) };
  const contents = { chain: utf8(JSON.stringify(chain.wires)), hello: utf8(JSON.stringify({ inner: wireJson(hello.inner), wire: hello.wire })), inventory: utf8(JSON.stringify(frontier)) };
  const proofSlots = (['chain', 'hello', 'inventory'] as const).map(slot => codec.sealProof(ceremony, 'target', slot,
    slot === 'chain' ? basis.head : slot === 'hello' ? hello.inner.id : basis.frontierDigest, contents[slot]));
  const journal = codec.captureJournal(ceremony, 'target', { v: 1, purpose: 'same-person-adult-device-setup', person, device: device.pubkey, ceremony, role: 'target', proofs: proofSlots.map(slot => slot.proof),
    state: { v: 1, phase: 'installing', sequence: 1, ...expected, qr: encodeDeviceSetupQr(qr, () => {}), hello: { inner: hello.inner.id, outer: hello.event.id }, basis } });
  const index = codec.captureIndex({ ...codec.emptyIndex(), sequence: 1, highWater: qr.issuedAt, entries: [{ id: ceremony, role: 'target' }] });
  const store = memoryStore(); await store.commit({ meta: { [DEVICE_SETUP_INDEX_META_NAME]: codec.sealIndex(index), ...Object.assign({}, ...proofSlots.map(slot => slot.meta)), [codec.journalName(ceremony, 'target')]: codec.sealJournal(ceremony, 'target', journal) } });
  const reads = new DeviceSetupReads(store, scope, () => {}), loaded = await loadDeviceSetupMetadata(reads, codec);
  cleanup.push(async () => { scope.cancel(); await reads.drain(); vault.wipe(); metaKey.fill(0); device.secretKey.fill(0); for (const bytes of Object.values(contents)) bytes.fill(0); for (const entry of loaded.journals) for (const bytes of entry.proofs.values()) bytes.fill(0); store.close(); });
  // These binding/digest scalars deliberately remain unproved. This suite tests storage
  // proposals only; a separate actual owner must prove ordinary/root authority before commit.
  const ordinary = { chain, recipientBinding: basis.recipientBinding, configsDigest: '77'.repeat(32), highWater: '9' };
  const args = { loaded, reads, expected, ordinary, device, metaKey, rng, codec, check: () => scope.check() };
  return { family, person, device, metaKey, scope, rng, codec, store, reads, loaded, expected, ordinary, args, prepare: () => prepareDeviceSetupTargetCompleted(args) };
}
it('prepares exact sealed floors and completed ordinary-proof while preserving every old proof/index without any write', async () => {
  const h = await harness(), names = await h.store.metaNames(DEVICE_SETUP_META_PREFIX, 8192), before = new Map(await Promise.all(names.names.map(async name => [name, await h.store.meta(name)] as const))), commit = vi.spyOn(h.store, 'commit');
  const p = h.prepare(); expect(p.completed.journal.state.phase).toBe('completed'); expect(p.completed.journal.proofs.map(proof => proof.slot)).toEqual(['chain', 'hello', 'inventory', 'ordinary-proof']);
  checkDeviceSetupTargetCompletedIndex(h.loaded.index, p.completed, h.codec, () => {});
  checkDeviceSetupTargetCompletedFloors({ completed: p.completed, floors: p.floors, device: h.device, metaKey: h.metaKey, check() {} });
  const changed = h.codec.journalName(p.completed.journal.ceremony, 'target');
  for (const [name, value] of before) { expect(await h.store.meta(name)).toBe(value); if (name !== changed) expect(Object.hasOwn(p.prepared.meta, name)).toBe(false); }
  expect(commit).not.toHaveBeenCalled(); expect(await h.store.meta(META.familyId)).toBeNull(); expect(Object.keys(p.floors).sort()).toEqual(['anchor', 'counter', 'family', 'lamport', 'meta-lock', 'mode', 'records']);
});
it('retains the ordinary opening hold even if an unproved completed proposal and floors are written', async () => {
  const h = await harness(), p = h.prepare(); await h.store.commit({ meta: p.writeMeta }); const keys = memoryKeyStore(); await keys.put(metaKeyName, h.metaKey);
  await expect(assertDeviceSetupOrdinaryOpening({ rawStore: h.store, keyStore: keys, device: h.device, person: h.person, scope: h.scope, check() {} })).rejects.toMatchObject({ name: 'DeviceSetupOpeningHeld' });
});
it('refuses ordinary floor encryption under a different key from the actual loaded setup codec', async () => {
  const h = await harness(), wrong = new Uint8Array(32).fill(42); try { expect(() => prepareDeviceSetupTargetCompleted({ ...h.args, metaKey: wrong })).toThrow(); } finally { wrong.fill(0); }
  expect(await h.store.meta(META.familyId)).toBeNull();
});
it('checks every exact raw floor digest and all four completed proof links', async () => {
  const h = await harness(), p = h.prepare();
  for (const name of Object.keys(p.floors)) expect(() => checkDeviceSetupTargetCompletedFloors({ completed: p.completed, floors: { ...p.floors, [name]: p.floors[name] + 'x' }, device: h.device, metaKey: h.metaKey, check() {} })).toThrow();
  expect(() => checkDeviceSetupTargetCompletedFloors({ completed: p.completed, floors: { ...p.floors, extra: 'unknown' }, device: h.device, metaKey: h.metaKey, check() {} })).toThrow();
  const stored = { journal: p.completed.journal, proofs: new Map(h.loaded.journals[0]!.proofs) };
  expect(() => captureDeviceSetupTargetCompleted({ stored, expected: h.expected, codec: h.codec, check() {} })).toThrow();
});
it.each(['counter', 'mode', 'lamport', 'family', 'records', 'meta-lock'] as const)('refuses semantically wrong %s even with a freshly sealed matching completion proof', async name => {
  const h = await harness(), p = h.prepare(), vault = createMetaVault(new Uint8Array(h.metaKey), h.rng), floors = { ...p.floors };
  const wrong = new Uint8Array(32).fill(42); let content: Uint8Array | null = null;
  try {
    if (name === 'counter') floors[META.counter] = '1';
    if (name === 'mode') floors[META.mode] = '3';
    if (name === 'lamport') floors[META.highWater] = '10';
    if (name === 'family') floors[META.familyId] = vault.seal(META.familyId, '88'.repeat(16));
    if (name === 'records') floors[META.records] = vault.seal(META.records, JSON.stringify(p.completed.installing.chain.wires.slice(0, -1)));
    if (name === 'meta-lock') floors[META.metaLock] = buildMetaLock({ device: h.device, person: h.person, key: wrong, rng: h.rng });
    const floorDigests = p.completed.floors.map(row => [row.name, wireDigest(floors[row.name]!)]), completed = p.completed, installing = completed.installing;
    const floorsDigest = wireDigest(JSON.stringify(['fathom-device-setup-completed-floors-v1', h.expected.profile, h.expected.reservation, h.person, h.device.pubkey, completed.journal.ceremony, floorDigests]));
    content = utf8(JSON.stringify({ v: 1, purpose: 'same-person-adult-device-setup-completed-ordinary-proof', ...h.expected, person: h.person, device: h.device.pubkey,
      ceremony: completed.journal.ceremony, basis: installing.basis, configsDigest: completed.ordinary.configsDigest, highWater: completed.ordinary.highWater, floors: floorDigests }));
    const proof = h.codec.sealProof(completed.journal.ceremony, 'target', 'ordinary-proof', floorsDigest, content);
    const journal = h.codec.captureJournal(completed.journal.ceremony, 'target', { ...completed.journal, proofs: [...completed.journal.proofs.slice(0, 3), proof.proof],
      state: { ...completed.journal.state, ordinary: { ...completed.ordinary, floorsDigest } } });
    const recaptured = captureDeviceSetupTargetCompleted({ stored: { journal, proofs: new Map([...h.loaded.journals[0]!.proofs, ['ordinary-proof', content]]) }, expected: h.expected, codec: h.codec, check() {} });
    expect(() => checkDeviceSetupTargetCompletedFloors({ completed: recaptured, floors, device: h.device, metaKey: h.metaKey, check() {} })).toThrow();
  } finally { content?.fill(0); wrong.fill(0); vault.wipe(); }
});
it('requires the actual loaded layout identity and unchanged ordinary selected chain/binding', async () => {
  const h = await harness();
  for (const patch of [{ loaded: { ...h.loaded } }, { ordinary: { ...h.ordinary, recipientBinding: '88'.repeat(32) } }, { ordinary: { ...h.ordinary, highWater: '09' } }]) expect(() => prepareDeviceSetupTargetCompleted({ ...h.args, ...patch })).toThrow();
});
it('rejects ordinary metadata accessors before any sealing nonce provider', async () => {
  const h = await harness(), get = vi.fn(() => h.ordinary.configsDigest), draw = vi.fn(h.rng.bytes), ordinary = { ...h.ordinary }; Object.defineProperty(ordinary, 'configsDigest', { enumerable: true, get });
  expect(() => prepareDeviceSetupTargetCompleted({ ...h.args, ordinary, rng: { bytes: draw } })).toThrow(); expect(get).not.toHaveBeenCalled(); expect(draw).not.toHaveBeenCalled();
});
it('owns the original device/meta key before nonce callbacks mutate borrowed input bytes', async () => {
  const h = await harness(), originalDevice = { pubkey: h.device.pubkey, secretKey: new Uint8Array(h.device.secretKey) }, originalKey = new Uint8Array(h.metaKey); let changed = false;
  try {
    const p = prepareDeviceSetupTargetCompleted({ ...h.args, rng: { bytes(size) { h.device.secretKey.fill(42); h.metaKey.fill(42); changed = true; return h.rng.bytes(size); } } });
    checkDeviceSetupTargetCompletedFloors({ completed: p.completed, floors: p.floors, device: originalDevice, metaKey: originalKey, check() {} }); expect(changed).toBe(true);
  } finally { originalDevice.secretKey.fill(0); originalKey.fill(0); }
});
it('wipes a nonce returned during cancellation and dispatches no proposal commit', async () => {
  const h = await harness(), nonce = new Uint8Array(12).fill(9), commit = vi.spyOn(h.store, 'commit');
  expect(() => prepareDeviceSetupTargetCompleted({ ...h.args, rng: { bytes() { h.scope.cancel(); return nonce; } } })).toThrow(); expect(nonce.every(byte => byte === 0)).toBe(true); expect(commit).not.toHaveBeenCalled();
});
