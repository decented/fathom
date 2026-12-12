import { afterEach, expect, it, vi } from 'vitest';
import { makeFixtureFamily } from '../../../../test/fixtures/family';
import { utf8 } from '../bytes';
import * as eventVerification from '../events/event';
import { newDeviceKey } from '../events/fact-event';
import { wireJson } from '../events/wire';
import { createMetaVault } from '../keys/meta-seal';
import { rootFingerprint } from '../keys/vault';
import { OpeningScope } from '../opening';
import { fixedClock, insecureSeededRng } from '../ports';
import { captureDeviceSetupChain } from './device-setup-chain';
import { createDeviceSetupMetadata } from './device-setup-metadata';
import { buildDeviceSetupHello } from './device-setup-message';
import { encodeDeviceSetupQr } from './device-setup-qr';
import { captureDeviceSetupTargetInstalling, checkDeviceSetupTargetInstallingIndex, prepareDeviceSetupTargetInstalling } from './device-setup-target-installing';
import { DeviceSetupReads, loadDeviceSetupMetadata, type DeviceSetupStoredJournal } from './device-setup-store';
import { memoryStore } from '../store/memory';
import { DEVICE_SETUP_INDEX_META_NAME } from '../keys/meta-seal';
import { wireDigest } from './record-wrap';

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); });
function harness(count = 3) {
  const family = makeFixtureFamily(), rng = insecureSeededRng('target-installing-metadata'), device = newDeviceKey(rng), scope = new OpeningScope();
  const vault = createMetaVault(new Uint8Array(32).fill(7), rng), person = family.people.mum.pubkey, ceremony = '11'.repeat(16);
  const codec = createDeviceSetupMetadata({ device, person, vault, scope, check() {} });
  cleanup.push(() => { scope.cancel(); vault.wipe(); device.secretKey.fill(0); });
  const scanned = captureDeviceSetupChain(family.recordEvents.map(wireJson), person, family.familyId, () => {});
  const extensions = [];
  for (let version = 3; version <= count; version++) extensions.push(family.signAs('mum', { kind: 4464, tags: [], created_at: 1700000000, content: JSON.stringify({ ...JSON.parse(family.recordEvent.content), version }) }));
  const chain = captureDeviceSetupChain([...scanned.wires, ...extensions.map(wireJson)], person, family.familyId, () => {});
  const qr = { v: 1 as const, type: 'fathom-adult-device-setup' as const, ...scanned.pin, person, device: family.devices.mumPhone.pubkey,
    code: '22'.repeat(16), issuedAt: 1700000000, expiresAt: 1700000600, relays: [] };
  const hello = buildDeviceSetupHello({ device, recipient: qr.device, code: qr.code, rng, clock: fixedClock(qr.issuedAt), scope, check() {} });
  const frontier = [family.vaults.mum, family.vaults.sam, family.vaults.ada].map(value => [value.vaultId, rootFingerprint(value.root)]).sort((a, b) => a[0]! < b[0]! ? -1 : 1);
  const basis = { head: chain.pin.head, chainDigest: chain.pin.chainDigest, sourceBinding: '33'.repeat(32), recipientBinding: '44'.repeat(32),
    frontierDigest: wireDigest(JSON.stringify(['fathom-device-setup-root-frontier-v1', family.familyId, chain.pin.head, person, qr.device, '33'.repeat(32), frontier])) };
  const expected = { profile: '55'.repeat(16), reservation: '66'.repeat(16) };
  const state = { v: 1, phase: 'installing', sequence: 1, ...expected, qr: encodeDeviceSetupQr(qr, () => {}), hello: { inner: hello.inner.id, outer: hello.event.id }, basis };
  function stored(chainText = JSON.stringify(chain.wires), inventoryText = JSON.stringify(frontier)): DeviceSetupStoredJournal {
    const contents = { chain: utf8(chainText), hello: utf8(JSON.stringify({ inner: wireJson(hello.inner), wire: hello.wire })), inventory: utf8(inventoryText) };
    cleanup.push(() => { for (const bytes of Object.values(contents)) bytes.fill(0); });
    const descriptors = (['chain', 'hello', 'inventory'] as const).map(slot => codec.sealProof(ceremony, 'target', slot,
      slot === 'chain' ? basis.head : slot === 'hello' ? hello.inner.id : basis.frontierDigest, contents[slot]).proof);
    const journal = codec.captureJournal(ceremony, 'target', { v: 1, purpose: 'same-person-adult-device-setup', person, device: device.pubkey, ceremony, role: 'target', proofs: descriptors, state });
    return { journal, proofs: new Map(Object.entries(contents)) };
  }
  const index = codec.captureIndex({ ...codec.emptyIndex(), sequence: 1, highWater: qr.issuedAt, entries: [{ id: ceremony, role: 'target' }] });
  const run = (input = stored()) => captureDeviceSetupTargetInstalling({ stored: input, expected, codec, check() {} });
  return { family, device, scope, vault, codec, expected, chain, frontier, basis, state, stored, run, index };
}
it('reopens a genuine sealed selected-chain/frontier intent without installation or completion authority', () => {
  const h = harness(), stored = h.stored(), sealed = h.codec.sealJournal(stored.journal.ceremony, 'target', stored.journal);
  const result = h.run({ ...stored, journal: h.codec.openJournal(stored.journal.ceremony, 'target', sealed) });
  expect(result.chain.wires).toEqual(h.chain.wires); expect(result.frontier.map(root => [root.vault, root.fp])).toEqual(h.frontier);
  expect(result.pending.state.phase).toBe('pending'); expect(result.journal.state.phase).toBe('installing'); expect(Object.isFrozen(result.basis)).toBe(true);
  checkDeviceSetupTargetInstallingIndex(h.index, result, h.codec, () => {});
  // These deliberately unproven binding IDs remain intent scalars, not accepted ordinary facts.
  expect(result.basis.recipientBinding).toBe('44'.repeat(32));
});
it.each([{ phase: 'completed' }, { phase: 'pending' }, { sequence: 2 }, { extra: true }, { reservation: '77'.repeat(16) }])('refuses unsupported phase/context %j', patch => {
  const h = harness(), stored = h.stored(); expect(() => h.run({ ...stored, journal: { ...stored.journal, state: { ...stored.journal.state, ...patch } } })).toThrow();
});
it('checks the full chain pin and QR prefix, not just matching head metadata', () => {
  const h = harness(), stored = h.stored();
  for (const basis of [{ ...h.basis, chainDigest: '88'.repeat(32) }, { ...h.basis, head: '88'.repeat(32) }]) {
    expect(() => h.run({ ...stored, journal: { ...stored.journal, state: { ...h.state, basis } } })).toThrow();
  }
  expect(() => h.run(h.stored(JSON.stringify(h.chain.wires.slice(1))))).toThrow();
});
it('rehashes every actual retained chain/inventory proof before parsing', () => {
  const h = harness(); for (const slot of ['chain', 'inventory']) {
    const stored = h.stored(), bytes = new Uint8Array(stored.proofs.get(slot)!); bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
    expect(() => h.run({ ...stored, proofs: new Map([...stored.proofs, [slot, bytes]]) })).toThrow();
  }
});
it('rejects noncanonical chain/frontier containers and duplicate, unordered or mismatched frontiers', () => {
  const h = harness(); expect(() => h.run(h.stored(' ' + JSON.stringify(h.chain.wires)))).toThrow();
  for (const inventory of [[...h.frontier, h.frontier[0]], [...h.frontier].reverse(), h.frontier.slice(1), [['11'.repeat(16), '22'.repeat(32), 'extra']]]) {
    expect(() => h.run(h.stored(undefined, JSON.stringify(inventory)))).toThrow();
  }
});
it('refuses extra proof slots and checks descriptor revisions against the retained basis', () => {
  const h = harness(), stored = h.stored();
  expect(() => h.run({ ...stored, proofs: new Map([...stored.proofs, ['received', new Uint8Array([1])]]) })).toThrow();
  for (const slot of ['chain', 'inventory']) expect(() => h.run({ ...stored, journal: { ...stored.journal,
    proofs: stored.journal.proofs.map(proof => proof.slot === slot ? { ...proof, revision: 'aa'.repeat(32) } : proof) } })).toThrow();
});
async function initial(h: ReturnType<typeof harness>) {
  const stored = h.stored(), { basis: _basis, ...state } = h.state;
  const hello = h.codec.sealProof(stored.journal.ceremony, 'target', 'hello', stored.journal.proofs[1]!.revision, stored.proofs.get('hello')!);
  const journal = h.codec.captureJournal(stored.journal.ceremony, 'target', { ...stored.journal, proofs: [hello.proof], state: { ...state, phase: 'pending' } });
  const original = { ...hello.meta, [DEVICE_SETUP_INDEX_META_NAME]: h.codec.sealIndex(h.index),
    [h.codec.journalName(journal.ceremony, 'target')]: h.codec.sealJournal(journal.ceremony, 'target', journal) };
  const store = memoryStore(); await store.commit({ meta: original });
  const reads = new DeviceSetupReads(store, h.scope, () => {}), loaded = await loadDeviceSetupMetadata(reads, h.codec);
  cleanup.push(async () => { await reads.drain(); for (const entry of loaded.journals) for (const bytes of entry.proofs.values()) bytes.fill(0); store.close(); });
  const input = { loaded, reads, expected: h.expected, codec: h.codec, check() {}, basis: { chain: h.chain,
    sourceBinding: h.basis.sourceBinding, recipientBinding: h.basis.recipientBinding,
    frontier: h.frontier.map(tuple => ({ vault: tuple[0]!, fp: tuple[1]! })), digest: h.basis.frontierDigest } };
  return { store, input, original };
}
it('admits the entire pending-to-installing namespace while preserving the exact retained hello chunks and index', async () => {
  const h = harness(), p = await initial(h), originalHello = new Uint8Array(p.input.loaded.journals[0]!.proofs.get('hello')!);
  const image = prepareDeviceSetupTargetInstalling(p.input);
  expect(image.installing.chain.wires).toEqual(h.chain.wires); expect(image.installing.basis).toEqual(h.basis); expect(image.index).toEqual(h.index);
  expect(p.input.loaded.journals[0]!.proofs.get('hello')).toEqual(originalHello); expect(p.input.loaded.journals[0]!.journal.state.phase).toBe('pending');
  expect(Object.isFrozen(image.meta)).toBe(true); expect(image.openedBytes).toBeGreaterThan(0);
  const journalName = h.codec.journalName(image.installing.journal.ceremony, 'target');
  expect(Object.keys(image.meta).filter(name => Object.hasOwn(p.original, name))).toEqual([journalName]);
  for (const [name, value] of Object.entries(p.original)) expect(await p.store.meta(name)).toBe(value);
  await p.store.commit({ meta: image.meta });
  const after = await loadDeviceSetupMetadata(p.input.reads, h.codec); cleanup.push(() => { for (const entry of after.journals) for (const bytes of entry.proofs.values()) bytes.fill(0); });
  expect(h.run(after.journals[0]!).journal).toEqual(image.installing.journal);
  for (const [name, value] of Object.entries(p.original)) if (name !== journalName) expect(await p.store.meta(name)).toBe(value);
});
it('refuses copied/unverified chains, changed reservations and a detached loaded-layout copy', async () => {
  const h = harness(), p = await initial(h), input = p.input;
  expect(() => prepareDeviceSetupTargetInstalling({ ...input, basis: { ...input.basis, chain: { ...h.chain } } })).toThrow();
  expect(() => prepareDeviceSetupTargetInstalling({ ...input, expected: { ...h.expected, reservation: 'ab'.repeat(16) } })).toThrow();
  expect(() => prepareDeviceSetupTargetInstalling({ ...input, loaded: { ...input.loaded } })).toThrow();
});
it('owns the verified original hello before actual vault sealing can mutate the loaded proof bytes', async () => {
  const h = harness(), p = await initial(h), original = p.input.loaded.journals[0]!.proofs.get('hello')!;
  const text = new TextDecoder().decode(original), seal = h.vault.seal.bind(h.vault); let mutated = false;
  vi.spyOn(h.vault, 'seal').mockImplementation((name, value) => { if (!mutated) { mutated = true; original.fill(0); } return seal(name, value); });
  const image = prepareDeviceSetupTargetInstalling(p.input);
  expect(mutated).toBe(true); expect(original.every(byte => byte === 0)).toBe(true);
  expect(JSON.stringify({ inner: image.installing.pending.hello.innerWire, wire: image.installing.pending.hello.wire })).toBe(text);
});
it('bounds escaped genuine signed-chain bytes before an aggregate UTF8 allocation', async () => {
  const h = harness(), p = await initial(h), original = h.family.recordEvents.map(wireJson), padding = '"'.repeat(240000);
  const extensions = Array.from({ length: 5 }, (_, offset) => h.family.signAs('mum', { kind: 4464, tags: [], created_at: 1700000000,
    content: JSON.stringify({ ...JSON.parse(h.family.recordEvent.content), version: offset + 3, padding }) }));
  const chain = captureDeviceSetupChain([...original, ...extensions.map(wireJson)], h.family.people.mum.pubkey, h.family.familyId, () => {});
  expect(chain.records).toHaveLength(7);
  expect(chain.wires.reduce((sum, wire) => sum + utf8(wire).length, 0)).toBeLessThan(8 * 1024 * 1024);
  expect(2 + chain.wires.length - 1 + chain.wires.reduce((sum, wire) => sum + utf8(JSON.stringify(wire)).length, 0)).toBeGreaterThan(8 * 1024 * 1024);
  const encode = TextEncoder.prototype.encode; let longest = 0;
  vi.spyOn(TextEncoder.prototype, 'encode').mockImplementation(function(this: TextEncoder, input?: string) { longest = Math.max(longest, input?.length ?? 0); return encode.call(this, input); });
  expect(() => prepareDeviceSetupTargetInstalling({ ...p.input, basis: { ...p.input.basis, chain } })).toThrow(expect.objectContaining({ reason: 'scope-too-large' }));
  expect(longest).toBeLessThan(8 * 1024 * 1024);
});

it('checks a34-record complete pinned intent with one record-signature pass', () => {
  const h = harness(34); h.state.qr = encodeDeviceSetupQr({ ...JSON.parse(h.state.qr), ...h.chain.pin }, () => {}); const stored = h.stored();
  const verify = vi.spyOn(eventVerification, 'verifySignedEvent'); const result = h.run(stored);
  expect(result.chain.wires).toEqual(h.chain.wires);
  expect(verify.mock.calls.filter(([event]) => (event as { kind?: number })?.kind === 4464)).toHaveLength(34);
});

it.each(['manager','floorVersion','headVersion','chainDigest'] as const)('still rejects a changed %s at the full scanned installing head', field => {
  const h = harness(), code = { ...JSON.parse(h.state.qr), ...h.chain.pin }, changed = field === 'floorVersion' ? 2 : field === 'headVersion' ? code.headVersion + 1 : '99'.repeat(32);
  h.state.qr = encodeDeviceSetupQr({ ...code, [field]: changed }, () => {});
  expect(() => h.run()).toThrow();
});

it.each(['chain','inventory'] as const)('rejects a mismatched descriptor digest for an unchanged valid %s proof', slot => {
  const h = harness(), stored = h.stored();
  const journal = { ...stored.journal, proofs: stored.journal.proofs.map(proof => proof.slot === slot ? { ...proof, digest: '99'.repeat(32) } : proof) };
  expect(() => h.run({ ...stored, journal })).toThrow();
});
