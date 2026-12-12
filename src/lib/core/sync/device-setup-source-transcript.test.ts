import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeFixtureFamily } from '../../../../test/fixtures/family';
import { concat, utf8 } from '../bytes';
import { newDeviceKey } from '../events/fact-event';
import { wireJson } from '../events/wire';
import { createMetaVault, DEVICE_SETUP_INDEX_META_NAME } from '../keys/meta-seal';
import { OpeningScope } from '../opening';
import { fixedClock, insecureSeededRng } from '../ports';
import { memoryStore } from '../store/memory';
import { captureDeviceSetupChain } from './device-setup-chain';
import { createDeviceSetupMetadata, type DeviceSetupProofDescriptor } from './device-setup-metadata';
import { buildDeviceSetupHello, buildDeviceSetupRoot } from './device-setup-message';
import { encodeDeviceSetupQr } from './device-setup-qr';
import { deviceSetupSourceDeliveryRevision } from './device-setup-source-journal';
import { captureDeviceSetupSourceHelloWire, captureDeviceSetupSourceTranscript } from './device-setup-source-transcript';
import { DeviceSetupReads, loadDeviceSetupMetadata } from './device-setup-store';

const f = makeFixtureFamily(), ID = '11'.repeat(16), NOW = 1800000000, FRONTIER = '22'.repeat(32);
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanups.splice(0).reverse()) await close(); });
function harness() {
  const device = f.devices.mumPhone, person = f.people.mum.pubkey, rng = insecureSeededRng('source-transcript'), scope = new OpeningScope();
  const vault = createMetaVault(new Uint8Array(32).fill(7), rng), codec = createDeviceSetupMetadata({ device, person, vault, scope, check: () => {} });
  const store = memoryStore(), target = newDeviceKey(rng), chain = captureDeviceSetupChain(f.recordEvents.map(wireJson), person, f.familyId, () => {});
  const qr = { v: 1 as const, type: 'fathom-adult-device-setup' as const, ...chain.pin, person, device: device.pubkey,
    code: codec.code(1, new Uint8Array(16).fill(3)), issuedAt: NOW, expiresAt: NOW + 600, relays: ['wss://relay.example'] };
  const hello = buildDeviceSetupHello({ device: target, recipient: device.pubkey, code: qr.code, rng, clock: fixedClock(NOW), scope, check: () => {} });
  const nextBody = { ...JSON.parse(chain.events.at(-1)!.content), version: chain.pin.headVersion + 1 };
  const next = f.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify(nextBody) });
  cleanups.push(async () => { scope.cancel(); vault.wipe(); target.secretKey.fill(0); await store.close(); });
  async function save(options: { issued?: boolean; bound?: boolean; wire?: string; candidate?: { device: string; inner: string };
    chainBytes?: Uint8Array; extensions?: readonly string[]; head?: string } = {}) {
    const proofs: DeviceSetupProofDescriptor[] = [], meta: Record<string, string> = {};
    const add = (slot: DeviceSetupProofDescriptor['slot'], revision: string, bytes: Uint8Array) => {
      const sealed = codec.sealProof(ID, 'source', slot, revision, bytes); proofs.push(sealed.proof); Object.assign(meta, sealed.meta);
    };
    add('chain', qr.head, options.chainBytes ?? utf8(JSON.stringify(chain.wires)));
    const candidate = options.issued ? null : options.candidate ?? { device: target.pubkey, inner: hello.inner.id };
    const binding = options.bound ? { fact: '33'.repeat(32), head: qr.head, frontier: FRONTIER } : null;
    const delivery = binding ? { head: options.head ?? qr.head, frontier: FRONTIER } : null;
    if (candidate) add('hello', candidate.inner, utf8(options.wire ?? hello.wire));
    if (binding && delivery && candidate) {
      add('inventory', deviceSetupSourceDeliveryRevision({ person, device: device.pubkey, ceremony: ID }, candidate, binding, delivery), utf8('{"local":"opaque"}'));
      if (options.extensions) add('extensions', delivery.head, utf8(JSON.stringify(options.extensions)));
    }
    proofs.sort((a, b) => a.slot < b.slot ? -1 : 1);
    const journal = codec.captureJournal(ID, 'source', { v: 1, purpose: 'same-person-adult-device-setup', person, device: device.pubkey, ceremony: ID, role: 'source', proofs,
      state: { v: 1, phase: options.issued ? 'issued' : options.bound ? 'bound' : 'candidate', sequence: 1, qr: encodeDeviceSetupQr(qr, () => {}), candidate, binding, delivery, abort: null } });
    const index = codec.captureIndex({ ...codec.emptyIndex(), sequence: 1, highWater: NOW, entries: [{ id: ID, role: 'source' }] });
    meta[DEVICE_SETUP_INDEX_META_NAME] = codec.sealIndex(index); meta[codec.journalName(ID, 'source')] = codec.sealJournal(ID, 'source', journal);
    await store.commit({ meta });
    // Actual fresh codec, vault and complete loader, rather than a fabricated proof-map fixture.
    const coldScope = new OpeningScope(), coldVault = createMetaVault(new Uint8Array(32).fill(7), rng);
    const coldCodec = createDeviceSetupMetadata({ device, person, vault: coldVault, scope: coldScope, check: () => {} });
    const reads = new DeviceSetupReads(store, coldScope, () => {}), loaded = await loadDeviceSetupMetadata(reads, coldCodec);
    cleanups.push(async () => { coldScope.cancel(); await reads.drain(); coldVault.wipe(); });
    const args = { stored: loaded.journals[0]!, device, codec: coldCodec, scope: coldScope, check: () => {} };
    return { args, capture: () => captureDeviceSetupSourceTranscript(args) };
  }
  return { device, person, target, chain, qr, hello, next, scope, rng, save };
}

describe('stored source chain/hello transcript links, without lifecycle authority', () => {
  it('reconstructs exact pinned signed chain and first raw noncanonical hello from actual cold sealed storage', async () => {
    const h = harness(), raw = JSON.stringify(JSON.parse(h.hello.wire), null, 2), stored = await h.save({ wire: raw }), transcript = stored.capture();
    expect(transcript.chain.wires).toEqual(h.chain.wires); expect(transcript.deliveryChain).toBe(transcript.chain);
    expect(transcript.helloWire).toBe(raw); expect(transcript.hello?.wire).toBe(h.hello.wire); expect(transcript.hello?.inner.id).toBe(h.hello.inner.id);
    expect(transcript.hello?.device).toBe(h.target.pubkey); expect(Object.isFrozen(transcript)).toBe(true);
  });

  it('accepts an issued chain without inventing a hello or candidate', async () => {
    const h = harness(), stored = await h.save({ issued: true }), transcript = stored.capture();
    expect(transcript.hello).toBeNull(); expect(transcript.helloWire).toBeNull(); expect(transcript.source.state.candidate).toBeNull();
  });

  it.each(['code', 'device', 'inner', 'root'] as const)('refuses a cryptographically genuine %s mismatch hidden behind valid storage/role links', async mismatch => {
    const h = harness(); let wire = h.hello.wire, candidate = { device: h.target.pubkey, inner: h.hello.inner.id };
    if (mismatch === 'code') {
      const changed = buildDeviceSetupHello({ device: h.target, recipient: h.device.pubkey, code: 'ff'.repeat(16), rng: h.rng,
        clock: fixedClock(NOW), scope: h.scope, check: () => {} }); wire = changed.wire; candidate = { device: h.target.pubkey, inner: changed.inner.id };
    } else if (mismatch === 'device') candidate.device = f.devices.dadPhone.pubkey;
    else if (mismatch === 'inner') candidate.inner = '77'.repeat(32);
    else {
      const root = buildDeviceSetupRoot({ device: h.target, recipient: h.device.pubkey, vault: f.vaults.mum.vaultId, root: new Uint8Array(32).fill(8),
        recipientBinding: 'aa'.repeat(32), rng: h.rng, clock: fixedClock(NOW), scope: h.scope, check: () => {} });
      wire = root.wire; candidate = { device: h.target.pubkey, inner: root.inner.id };
    }
    const stored = await h.save({ wire, candidate }); expect(() => stored.capture()).toThrow();
  });

  it('requires the exact QR chain digest/head rather than another genuinely signed chain', async () => {
    const h = harness(), changed = f.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify({ ...JSON.parse(h.chain.events[0]!.content), legacy_keys: ['77'.repeat(32)] }) });
    const stored = await h.save({ chainBytes: utf8(JSON.stringify([wireJson(changed)])) }); expect(() => stored.capture()).toThrow();
  });

  it.each(['invalid-utf8', 'bom', 'noncanonical-container'] as const)('refuses %s chain proof bytes even with valid local descriptor/digest', async kind => {
    const h = harness(), canonical = utf8(JSON.stringify(h.chain.wires));
    const bytes = kind === 'invalid-utf8' ? Uint8Array.of(0xff) : kind === 'bom' ? concat(Uint8Array.of(0xef, 0xbb, 0xbf), canonical) : utf8(JSON.stringify(h.chain.wires, null, 2));
    const stored = await h.save({ chainBytes: bytes }); expect(() => stored.capture()).toThrow();
  });

  it('preserves the original chain while accepting only its exact anchored selected extension suffix', async () => {
    const h = harness(), stored = await h.save({ bound: true, head: h.next.id, extensions: [wireJson(h.next)] }), transcript = stored.capture();
    expect(transcript.chain.wires).toEqual(h.chain.wires); expect(transcript.deliveryChain.wires).toEqual([...h.chain.wires, wireJson(h.next)]);
    expect(transcript.source.state.binding?.head).toBe(h.qr.head); expect(transcript.deliveryChain.pin.head).toBe(h.next.id);
    // Opaque inventory contents are intentionally outside this transcript helper's authority.
  });

  it('rejects prefix duplicates in stored extensions even when ordinary resolution would keep the original prefix', async () => {
    const h = harness(), stored = await h.save({ bound: true, head: h.next.id, extensions: [...h.chain.wires, wireJson(h.next)] });
    expect(() => stored.capture()).toThrow();
  });

  it('rechecks exact descriptor bytes after cold loading and does not invoke shadowed array methods', async () => {
    const h = harness(), stored = await h.save(), bytes = stored.args.stored.proofs.get('chain')!, fill = vi.fn(), slice = vi.fn();
    Object.defineProperties(bytes, { length: { value: 1 }, fill: { value: fill }, slice: { value: slice } });
    expect(stored.capture().chain.wires).toEqual(h.chain.wires); expect(fill).not.toHaveBeenCalled(); expect(slice).not.toHaveBeenCalled();
    Uint8Array.prototype.fill.call(bytes, 0); expect(() => stored.capture()).toThrow();
  });

  it('requires the actual source device context and refuses a cancelling proof-map getter before further parsing', async () => {
    const h = harness(), stored = await h.save();
    expect(() => captureDeviceSetupSourceTranscript({ ...stored.args, device: f.devices.dadPhone })).toThrow();
    const wrapper = { journal: stored.args.stored.journal, get proofs() { stored.args.scope.cancel(); return stored.args.stored.proofs; } };
    expect(() => captureDeviceSetupSourceTranscript({ ...stored.args, stored: wrapper })).toThrow(expect.objectContaining({ name: 'AbortError' }));
  });
});

describe('lossless initial source hello capture', () => {
  it('preserves formatting and refuses unpaired surrogates before storage can replace them', () => {
    const text = ' {"signed":"format 🦉"} ';
    expect(captureDeviceSetupSourceHelloWire(text, () => {})).toBe(text);
    expect(() => captureDeviceSetupSourceHelloWire(' {"unpaired":"\ud800"} ', () => {})).toThrow();
  });
});
