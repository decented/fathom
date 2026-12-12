import { afterEach, expect, it, vi } from 'vitest';
import { makeFixtureFamily } from '../../../../test/fixtures/family';
import { utf8 } from '../bytes';
import { newDeviceKey } from '../events/fact-event';
import { wireJson } from '../events/wire';
import { createMetaVault, DEVICE_SETUP_INDEX_META_NAME } from '../keys/meta-seal';
import { rootFingerprint } from '../keys/vault';
import { OpeningScope } from '../opening';
import { fixedClock, insecureSeededRng } from '../ports';
import { memoryStore } from '../store/memory';
import { META } from '../store/store';
import { captureDeviceSetupChain } from './device-setup-chain';
import { createDeviceSetupMetadata } from './device-setup-metadata';
import { buildDeviceSetupHello } from './device-setup-message';
import { encodeDeviceSetupQr } from './device-setup-qr';
import { DeviceSetupReads, loadDeviceSetupMetadata, type DeviceSetupStoredMetadata } from './device-setup-store';
import { captureDeviceSetupTargetBootstrap } from './device-setup-target-bootstrap';
import { captureDeviceSetupTargetPending } from './device-setup-target-pending';
import { prepareDeviceSetupTargetCompleted } from './device-setup-target-completed';
import { captureDeviceSetupRemovalPhase } from './device-setup-removal-phase';
import { wireDigest } from './record-wrap';
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); });
async function harness(phase: 'pending' | 'installing' | 'completed' = 'pending') {
  const family = makeFixtureFamily(), rng = insecureSeededRng('removal-phase'), scope = new OpeningScope(), device = newDeviceKey(rng), metaKey = new Uint8Array(32).fill(7), vault = createMetaVault(new Uint8Array(metaKey), rng), person = family.people.mum.pubkey;
  const chain = captureDeviceSetupChain(family.recordEvents.map(wireJson), person, family.familyId, () => {}), profile = '11'.repeat(16), reservation = '22'.repeat(16), ceremony = '33'.repeat(16);
  const qr = { v: 1 as const, type: 'fathom-adult-device-setup' as const, ...chain.pin, person, device: family.devices.mumPhone.pubkey, code: '44'.repeat(16), issuedAt: 1700000000, expiresAt: 1700000600, relays: [] };
  const qrWire = encodeDeviceSetupQr(qr, () => {}), hello = buildDeviceSetupHello({ device, recipient: qr.device, code: qr.code, rng, clock: fixedClock(qr.issuedAt), scope, check() {} });
  const codec = createDeviceSetupMetadata({ device, person, vault, scope, check() {} }), bootstrapBytes = utf8(JSON.stringify({ v: 1, purpose: 'same-person-adult-device-setup-target-bootstrap', profile, reservation, person, device: device.pubkey, ceremony, qr: qrWire, inner: wireJson(hello.inner), wire: hello.wire }));
  const bootstrap = captureDeviceSetupTargetBootstrap({ raw: bootstrapBytes, expected: { profile, reservation, person, device: device.pubkey }, codec, check() {} });
  const store = memoryStore(), reads = new DeviceSetupReads(store, scope, () => {}), opened: DeviceSetupStoredMetadata[] = [], buffers: Uint8Array[] = [bootstrapBytes];
  cleanup.push(async () => { scope.cancel(); await reads.drain(); vault.wipe(); metaKey.fill(0); device.secretKey.fill(0); for (const bytes of buffers) bytes.fill(0); for (const item of opened) for (const entry of item.journals) for (const bytes of entry.proofs.values()) bytes.fill(0); store.close(); });
  const load = async () => { const loaded = await loadDeviceSetupMetadata(reads, codec); opened.push(loaded); return loaded; };
  const expected = { profile, reservation }, frontier = [family.vaults.mum, family.vaults.sam, family.vaults.ada].map(v => [v.vaultId, rootFingerprint(v.root)]).sort((a, b) => a[0]! < b[0]! ? -1 : 1);
  const basis = { head: chain.pin.head, chainDigest: chain.pin.chainDigest, sourceBinding: '55'.repeat(32), recipientBinding: '66'.repeat(32), frontierDigest: wireDigest(JSON.stringify(['fathom-device-setup-root-frontier-v1', family.familyId, chain.pin.head, person, qr.device, '55'.repeat(32), frontier])) };
  const contents = { chain: utf8(JSON.stringify(chain.wires)), hello: utf8(JSON.stringify({ inner: wireJson(hello.inner), wire: hello.wire })), inventory: utf8(JSON.stringify(frontier)) }; buffers.push(...Object.values(contents));
  const slots = phase === 'pending' ? ['hello'] as const : ['chain', 'hello', 'inventory'] as const;
  const sealed = slots.map(slot => codec.sealProof(ceremony, 'target', slot, slot === 'chain' ? basis.head : slot === 'hello' ? hello.inner.id : basis.frontierDigest, contents[slot]));
  const journal = codec.captureJournal(ceremony, 'target', { ...bootstrap.journal, proofs: sealed.map(proof => proof.proof), state: phase === 'pending' ? bootstrap.state : { ...bootstrap.state, phase: 'installing', basis } });
  const index = codec.captureIndex({ ...codec.emptyIndex(), sequence: 1, highWater: qr.issuedAt, entries: [{ id: ceremony, role: 'target' }] });
  await store.commit({ meta: { [DEVICE_SETUP_INDEX_META_NAME]: codec.sealIndex(index), ...Object.assign({}, ...sealed.map(proof => proof.meta)), [codec.journalName(ceremony, 'target')]: codec.sealJournal(ceremony, 'target', journal) } });
  let loaded = await load(), floors: Readonly<Record<string, string>> = Object.freeze({});
  if (phase === 'completed') {
    // These binding/config scalars remain deliberately unproved: this tests phase
    // integrity, without granting root/family/ordinary or removal authority.
    const prepared = prepareDeviceSetupTargetCompleted({ loaded, reads, expected, ordinary: { chain, recipientBinding: basis.recipientBinding, configsDigest: '77'.repeat(32), highWater: '9' }, device, metaKey, rng, codec, check() {} });
    await store.commit({ meta: prepared.writeMeta }); loaded = await load(); floors = prepared.floors;
  }
  const args = { bootstrap, stored: loaded, codec, floors, device, metaKey, check() {} };
  return { family, rng, scope, person, profile, reservation, ceremony, chain, qr, hello, bootstrap, codec, store, reads, loaded, floors, load, args, run: () => captureDeviceSetupRemovalPhase(args) };
}
for (const phase of ['pending', 'installing', 'completed'] as const) it('links actual opened ' + phase + ' metadata to the original protected bootstrap without a signer or current lease', async () => {
  const h = await harness(phase), before = await h.store.readAll(), commit = vi.spyOn(h.store, 'commit'), result = h.run();
  expect(result.phase).toBe(phase); expect(result.pending.hello.wire).toBe(h.hello.wire); expect(result.pending.hello.innerWire).toBe(wireJson(h.hello.inner)); expect(result.pending.state.profile).toBe(h.profile);
  expect(Object.isFrozen(result)).toBe(true); expect(commit).not.toHaveBeenCalled(); expect(await h.store.readAll()).toEqual(before);
  // No physical hello/outbox existence was supplied to this phase-only function.
  expect(before.events).toEqual([]); expect(before.outbox).toEqual([]);
});
for (const phase of ['pending', 'installing', 'completed'] as const) it('refuses a copied original bootstrap for ' + phase, async () => {
  const h = await harness(phase), capture = vi.fn(h.codec.captureJournal); h.args.codec = { ...h.codec, captureJournal: capture }; h.args.bootstrap = { ...h.bootstrap };
  expect(h.run).toThrow(); expect(capture).not.toHaveBeenCalled();
});
for (const phase of ['pending', 'installing'] as const) for (const name of [META.anchor, META.counter, META.familyId, META.highWater, META.records, META.mode, META.metaLock]) it('holds unexpected ' + phase + ' raw ordinary floor ' + name, async () => {
  const h = await harness(phase); h.args.floors = { [name]: 'unknown' }; expect(h.run).toThrow();
});
for (const name of [META.anchor, META.counter, META.familyId, META.highWater, META.records, META.mode, META.metaLock]) it('checks the exact completed raw floor ' + name, async () => {
  const h = await harness('completed'); h.args.floors = { ...h.floors, [name]: h.floors[name] + 'x' }; expect(h.run).toThrow();
});
it('holds unknown metadata phases rather than inventing favorable ownership', async () => {
  const h = await harness(), original = h.loaded.journals[0]!; h.args.stored = { ...h.loaded, journals: [{ ...original, journal: { ...original.journal, state: { ...original.journal.state, phase: 'future' } } }] };
  expect(h.run).toThrow();
});
it('refuses duplicate target journals rather than silently selecting a favorable first entry', async () => {
  const h = await harness(); h.args.stored = { ...h.loaded, journals: [h.loaded.journals[0]!, h.loaded.journals[0]!] }; expect(h.run).toThrow();
});
it('never invokes outer metadata or journal accessors', async () => {
  const h = await harness(), getter = vi.fn(() => h.loaded.journals), stored = { ...h.loaded }; Object.defineProperty(stored, 'journals', { enumerable: true, get: getter }); h.args.stored = stored;
  expect(h.run).toThrow(); expect(getter).not.toHaveBeenCalled();
  const entry = { ...h.loaded.journals[0]! }; Object.defineProperty(entry, 'journal', { enumerable: true, get: getter }); h.args.stored = { ...h.loaded, journals: [entry] };
  expect(h.run).toThrow(); expect(getter).not.toHaveBeenCalled();
});
for (const failure of [false, 0, '', undefined]) it('retains first falsy actual codec-getter cancellation ' + String(failure), async () => {
  const h = await harness(); let lost = false; const original = h.codec.captureJournal;
  const codec = { ...h.codec }; Object.defineProperty(codec, 'captureJournal', { configurable: true, get() { lost = true; return original; } }); h.args.codec = codec; h.args.check = () => { if (lost) throw failure; };
  let caught = false, error: unknown;
  try { h.run(); } catch (value) { caught = true; error = value; }
  expect(caught).toBe(true); expect(error).toBe(failure);
});
it('refuses a changed retained proof even when its public phase headers still match', async () => {
  const h = await harness('installing'), entry = h.loaded.journals[0]!, bytes = new Uint8Array(entry.proofs.get('inventory')!); bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
  try { h.args.stored = { ...h.loaded, journals: [{ ...entry, proofs: new Map([...entry.proofs, ['inventory', bytes]]) }] }; expect(h.run).toThrow(); } finally { bytes.fill(0); }
});
it('holds a completed meta-key disagreement rather than trusting matching plaintext digests', async () => {
  const h = await harness('completed'), wrong = new Uint8Array(32).fill(42); try { h.args.metaKey = wrong; expect(h.run).toThrow(); } finally { wrong.fill(0); }
});
it('rejects a separately valid replacement hello transcript after actual sealed metadata reopening', async () => {
  const h = await harness(), hello = buildDeviceSetupHello({ device: h.args.device, recipient: h.qr.device, code: h.qr.code, rng: h.rng, clock: fixedClock(h.qr.issuedAt), scope: h.scope, check() {} });
  const bytes = utf8(JSON.stringify({ inner: wireJson(hello.inner), wire: hello.wire }));
  try {
    const sealed = h.codec.sealProof(h.ceremony, 'target', 'hello', hello.inner.id, bytes), prior = h.loaded.journals[0]!.journal;
    const journal = h.codec.captureJournal(h.ceremony, 'target', { ...prior, proofs: [sealed.proof], state: { ...prior.state, hello: { inner: hello.inner.id, outer: hello.event.id } } });
    const meta: Record<string, string | null> = {};
    for (const proof of prior.proofs) for (let chunk = 0; chunk < proof.chunks; chunk++) meta[h.codec.proofName(h.ceremony, 'target', proof, chunk)] = null;
    Object.assign(meta, sealed.meta, { [h.codec.journalName(h.ceremony, 'target')]: h.codec.sealJournal(h.ceremony, 'target', journal) });
    await h.store.commit({ meta });
    const actual = await h.load(), pending = captureDeviceSetupTargetPending({ stored: actual.journals[0]!, expected: { profile: h.profile, reservation: h.reservation }, codec: h.codec, check() {} });
    expect(pending.hello.wire).not.toBe(h.bootstrap.hello.wire); h.args.stored = actual; expect(h.run).toThrow();
  } finally { bytes.fill(0); }
});
for (const failure of [false, 0, '', undefined]) it('preserves first falsy completed-floor cancellation through a later actual cleanup failure ' + String(failure), async () => {
  const h = await harness('completed'), actual = OpeningScope.prototype.cancel, key = h.args.metaKey; let lost = false;
  vi.spyOn(OpeningScope.prototype, 'cancel').mockImplementation(function (this: OpeningScope) { actual.call(this); throw new Error('late floor cleanup'); });
  Object.defineProperty(h.args, 'metaKey', { configurable: true, get() { lost = true; return key; } }); h.args.check = () => { if (lost) throw failure; };
  let caught = false, error: unknown; try { h.run(); } catch (value) { caught = true; error = value; }
  expect(caught).toBe(true); expect(error).toBe(failure);
});
