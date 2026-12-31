import * as nip44 from 'nostr-tools/nip44';
import * as pure from 'nostr-tools/pure';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeFixtureFamily } from '../../../../test/fixtures/family';
import { toHex } from '../bytes';
import { verifySignedEvent } from '../events/event';
import { wireJson } from '../events/wire';
import { epochId, rootFingerprint, tierKey } from '../keys/vault';
import { OpeningScope } from '../opening';
import { fixedClock, insecureSeededRng, type Rng } from '../ports';
import { EPOCH_ENVELOPE_MAX_BYTES, EPOCH_INNER_MAX_BYTES, EPOCH_PAYLOAD_MAX_BYTES, openDeviceEpochEnvelope } from './device-epoch-envelope';
import type { SourceEpochInventory } from './epoch-fanout-inventory';
import { buildEpochWrap } from './epoch-wrap';

vi.mock('nostr-tools/nip44', { spy: true });
vi.mock('nostr-tools/pure', { spy: true });
const actualPure = await vi.importActual<typeof pure>('nostr-tools/pure');
const actualNip44 = await vi.importActual<typeof nip44>('nostr-tools/nip44');
afterEach(() => { vi.resetAllMocks(); vi.restoreAllMocks(); });
const NOW = 1800000000;
function harness(count = 1, proofNumber = 1) {
  const f = makeFixtureFamily(), v = f.vaults.mum, source = f.devices.mumPhone, recipient = f.devices.dadPhone;
  const keys = new Map(Array.from({ length: count }, (_, index) => { const epoch = epochId(index + 1, v.root); return [epoch, tierKey(v.root, epoch, v.tiers.family!)] as const; }));
  const proofEpoch = epochId(proofNumber, v.root), rest = [...keys.keys()].filter(epoch => epoch !== proofEpoch), chunks: string[][] = [];
  for (let offset = 0; offset < rest.length || !chunks.length; offset += 63) chunks.push([proofEpoch, ...rest.slice(offset, offset + 63)]);
  const inventory: SourceEpochInventory = { plan: { familyId: f.familyId, head: f.record.eventId, person: v.owner, device: source.pubkey,
    vault: v.vaultId, tier: v.tiers.family!, binding: 'ab'.repeat(32), proofEpoch, tierClass: 'family', owner: v.owner, tierName: 'family', readers: null, bindingTier: v.tiers.family!, bindingEpoch: proofEpoch,
    metadata: { config: null, currentRoot: rootFingerprint(v.root), epochs: [...keys.keys()], roots: [rootFingerprint(v.root)], removed: [] }, roots: [rootFingerprint(v.root)] },
    currentEpoch: epochId(count, v.root), keys, chunks, digest: 'cd'.repeat(32), left: 0, lacking: 0 };
  const scope = new OpeningScope(), providerArrays: Uint8Array[] = [], stream = insecureSeededRng('epoch-wire');
  const rng: Rng = { bytes(n) { const bytes = stream.bytes(n); providerArrays.push(bytes); return bytes; } };
  const args = { inventory, chunkIndex: 0, device: source, recipient: recipient.pubkey, recipientBinding: 'ef'.repeat(32), rng, clock: fixedClock(NOW), scope, check: () => {} };
  return { f, v, source, recipient, inventory, keys, scope, providerArrays, args,
    close() { scope.cancel(); for (const key of keys.values()) key.fill(0); source.secretKey.fill(0); recipient.secretKey.fill(0); } };
}
function allZero(values: Uint8Array[]) { expect(values.length).toBeGreaterThan(0); expect(values.every(value => value.every(byte => byte === 0))).toBe(true); }

describe('private device-signed epoch wire construction', () => {
  it.each([[1, 1], [64, 64], [65, 65], [256, 65]])('opens the complete %s-key history with proof E%s in every selected chunk', (count, proof) => {
    const h = harness(count, proof), openedScope = new OpeningScope(), union = new Set<string>();
    try {
      for (let chunkIndex = 0; chunkIndex < h.inventory.chunks.length; chunkIndex++) {
        const built = buildEpochWrap({ ...h.args, chunkIndex }), opened = openDeviceEpochEnvelope(built.wire, h.recipient, openedScope);
        expect(opened.sender).toBe(h.source.pubkey); expect(opened.recipientBinding).toBe(h.args.recipientBinding);
        expect(opened.vaultId).toBe(h.v.vaultId); expect(opened.tierId).toBe(h.v.tiers.family);
        expect([...opened.keys.keys()]).toEqual(h.inventory.chunks[chunkIndex]);
        expect(opened.keys.has(h.inventory.plan.proofEpoch)).toBe(true);
        for (const [epoch, key] of opened.keys) { expect(key).toEqual(h.keys.get(epoch)); union.add(epoch); }
        expect(built.bytes).toBe(new TextEncoder().encode(built.wire).length); expect(built.bytes).toBeLessThanOrEqual(EPOCH_ENVELOPE_MAX_BYTES);
        expect(built.wire).toBe(wireJson(built.event)); expect(Object.isFrozen(built.event)).toBe(true);
      }
      expect(union).toEqual(new Set(h.keys.keys())); allZero(h.providerArrays);
      expect(h.source.secretKey.some(byte => byte !== 0)).toBe(true);
      expect([...h.keys.values()].every(key => key.some(byte => byte !== 0))).toBe(true);
    } finally { openedScope.cancel(); h.close(); }
  });

  it('signs each actual layer, preserves the exact tag order, encrypts only the fixed epoch payload and bounds jitter', () => {
    const h = harness(), openedScope = new OpeningScope();
    const conversation = nip44.getConversationKey(h.recipient.secretKey, h.source.pubkey);
    try {
      const built = buildEpochWrap(h.args), opened = openDeviceEpochEnvelope(built.wire, h.recipient, openedScope);
      const outerKey = nip44.getConversationKey(h.recipient.secretKey, built.event.pubkey);
      let sealWire: string;
      try { sealWire = nip44.decrypt(built.event.content, outerKey); } finally { outerKey.fill(0); }
      const seal = verifySignedEvent(JSON.parse(sealWire))!;
      expect(seal).not.toBeNull(); expect(seal.kind).toBe(13); expect(seal.pubkey).toBe(h.source.pubkey); expect(seal.tags).toEqual([]);
      expect(built.event.pubkey).not.toBe(h.source.pubkey); expect(built.event.tags).toEqual([['p', h.recipient.pubkey]]);
      expect(opened.inner.tags).toEqual([['p', h.recipient.pubkey], ['e', h.args.recipientBinding]]);
      expect(opened.inner.created_at).toBe(NOW);
      for (const time of [seal.created_at, built.event.created_at]) { expect(time).toBeGreaterThan(NOW - 172800); expect(time).toBeLessThanOrEqual(NOW); }
      const innerWire = nip44.decrypt(seal.content, conversation), payload = nip44.decrypt(opened.inner.content, conversation);
      expect(new TextEncoder().encode(innerWire).length).toBeLessThanOrEqual(EPOCH_INNER_MAX_BYTES);
      expect(new TextEncoder().encode(payload).length).toBeLessThanOrEqual(EPOCH_PAYLOAD_MAX_BYTES);
      expect(JSON.parse(payload)).toEqual({ v: 1, type: 'epochs', vault: h.v.vaultId,
        tiers: { [h.v.tiers.family!]: Object.fromEntries([...h.keys].map(([epoch, key]) => [epoch, toHex(key)])) } });
      expect(built.wire).not.toContain(h.v.root);
    } finally { conversation.fill(0); openedScope.cancel(); h.close(); }
  });

  it('owns signing/key/nonce/conversation/ephemeral copies through success and clears them before returning', () => {
    const h = harness(), seen: Uint8Array[] = [], originalSign = actualPure.finalizeEvent, originalConversation = actualNip44.getConversationKey, originalEncrypt = actualNip44.encrypt;
    vi.spyOn(pure, 'finalizeEvent').mockImplementation((template, secret) => { seen.push(secret); return originalSign(template, secret); });
    vi.spyOn(nip44, 'getConversationKey').mockImplementation((secret, peer) => { const result = originalConversation(secret, peer); seen.push(result); return result; });
    vi.spyOn(nip44, 'encrypt').mockImplementation((text, key, nonce) => { seen.push(key, nonce!); return originalEncrypt(text, key, nonce); });
    try { buildEpochWrap(h.args); allZero(seen); allZero(h.providerArrays); expect(seen).not.toContain(h.source.secretKey); }
    finally { h.close(); }
  });

  it('isolates captured source/chunk material and RNG output from later port callback mutations', () => {
    const h = harness(), targetScope = new OpeningScope(), expected = new Uint8Array(h.keys.values().next().value!), original = h.args.rng.bytes;
    const recipient = h.recipient.pubkey, binding = h.args.recipientBinding, source = h.source.pubkey;
    h.args.rng.bytes = n => { for (const bytes of h.providerArrays) bytes.fill(0); const value = original(n);
      h.source.secretKey.fill(0); h.source.pubkey = '00'.repeat(32); for (const key of h.keys.values()) key.fill(0);
      h.inventory.plan.vault = '00'.repeat(16); h.args.recipient = '00'.repeat(32); h.args.recipientBinding = '00'.repeat(32); return value; };
    try {
      const built = buildEpochWrap(h.args), opened = openDeviceEpochEnvelope(built.wire, h.recipient, targetScope);
      expect(opened.sender).toBe(source); expect(opened.recipientBinding).toBe(binding); expect(built.event.tags).toEqual([['p', recipient]]);
      expect(opened.vaultId).toBe(h.v.vaultId); expect([...opened.keys.values()]).toEqual([expected]); allZero(h.providerArrays);
    } finally { expected.fill(0); targetScope.cancel(); h.close(); }
  });

  it.each(['rng-getter', 'rng-call', 'clock-getter', 'clock-call'] as const)('stops on cancellation during %s before another port or crypto operation', fault => {
    const h = harness(), next = vi.fn(() => new Uint8Array(32)), encrypt = vi.spyOn(nip44, 'encrypt');
    if (fault === 'rng-getter') Object.defineProperty(h.args.rng, 'bytes', { get() { h.scope.cancel(); return next; } });
    if (fault === 'clock-getter') Object.defineProperty(h.args.clock, 'nowSeconds', { get() { h.scope.cancel(); return next; } });
    if (fault === 'rng-call') h.args.rng.bytes = n => { const bytes = new Uint8Array(n).fill(3); h.providerArrays.push(bytes); h.scope.cancel(); return bytes; };
    if (fault === 'clock-call') h.args.clock.nowSeconds = () => { h.scope.cancel(); return NOW; };
    try { expect(() => buildEpochWrap(h.args)).toThrow(expect.objectContaining({ name: 'AbortError' })); expect(next).not.toHaveBeenCalled(); expect(encrypt).not.toHaveBeenCalled();
      if (h.providerArrays.length) allZero(h.providerArrays); }
    finally { h.close(); }
  });

  it('rechecks owner revocation even when a port callback returns normally without cancelling the scope', () => {
    const h = harness(); let active = true;
    h.args.check = () => { if (!active) throw Error('retired owner'); };
    h.args.rng.bytes = n => { const bytes = new Uint8Array(n).fill(7); h.providerArrays.push(bytes); active = false; return bytes; };
    const encrypt = vi.spyOn(nip44, 'encrypt');
    try { expect(() => buildEpochWrap(h.args)).toThrow('retired owner'); expect(encrypt).not.toHaveBeenCalled(); allZero(h.providerArrays); }
    finally { h.close(); }
  });

  it.each([-1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1])('refuses invalid inner clock %s before encrypting', value => {
    const h = harness(), encrypt = vi.spyOn(nip44, 'encrypt'); h.args.clock.nowSeconds = () => value;
    try { expect(() => buildEpochWrap(h.args)).toThrow(expect.objectContaining({ reason: 'storage-error' })); expect(encrypt).not.toHaveBeenCalled(); expect(h.providerArrays).toEqual([]); }
    finally { h.close(); }
  });

  it.each([2, 3])('clears acquired temporary material when clock call %s fails', call => {
    const h = harness(), sign = vi.spyOn(pure, 'finalizeEvent'), seen: Uint8Array[] = [], original = actualPure.finalizeEvent; let calls = 0;
    sign.mockImplementation((template, secret) => { seen.push(secret); return original(template, secret); });
    vi.spyOn(nip44, 'getConversationKey').mockImplementation((secret, peer) => { const result = actualNip44.getConversationKey(secret, peer); seen.push(secret, result); return result; });
    h.args.clock.nowSeconds = () => ++calls === call ? NaN : NOW;
    try { expect(() => buildEpochWrap(h.args)).toThrow(expect.objectContaining({ reason: 'storage-error' })); allZero(seen); allZero(h.providerArrays); }
    finally { h.close(); }
  });

  it('clears owned material after a crypto exception following the first signed layer', () => {
    const h = harness(), seen: Uint8Array[] = []; let encryptions = 0;
    vi.spyOn(nip44, 'getConversationKey').mockImplementation((secret, peer) => { const result = actualNip44.getConversationKey(secret, peer); seen.push(secret, result); return result; });
    vi.spyOn(nip44, 'encrypt').mockImplementation((text, key, nonce) => { seen.push(key, nonce!); if (++encryptions === 2) throw Error('crypto failed'); return actualNip44.encrypt(text, key, nonce); });
    try { expect(() => buildEpochWrap(h.args)).toThrow('crypto failed'); allZero(seen); allZero(h.providerArrays); }
    finally { h.close(); }
  });

  it.each(['short', 'long', 'not-bytes', 'throws'] as const)('refuses %s entropy without returning an envelope', fault => {
    const h = harness();
    h.args.rng.bytes = n => { if (fault === 'throws') throw Error('provider detail'); if (fault === 'not-bytes') return [] as unknown as Uint8Array;
      const bytes = new Uint8Array(n + (fault === 'short' ? -1 : 1)).fill(1); h.providerArrays.push(bytes); return bytes; };
    try { expect(() => buildEpochWrap(h.args)).toThrow(expect.objectContaining({ reason: 'storage-error' })); if (h.providerArrays.length) allZero(h.providerArrays); }
    finally { h.close(); }
  });

  it('bounds invalid ephemeral scalar retries and clears every rejected candidate', () => {
    const h = harness(); let candidates = 0, draws32 = 0;
    h.args.rng.bytes = n => { const bytes = new Uint8Array(n).fill(n === 32 && ++draws32 > 2 ? 0 : 5); if (n === 32 && draws32 > 2) candidates++; h.providerArrays.push(bytes); return bytes; };
    try { expect(() => buildEpochWrap(h.args)).toThrow(expect.objectContaining({ reason: 'storage-error' })); expect(candidates).toBe(8); allZero(h.providerArrays); }
    finally { h.close(); }
  });

  it.each(['source-pair', 'source-role', 'recipient', 'binding', 'index', 'proof', 'duplicates', 'missing-key', 'bad-key', 'oversized-chunk'] as const)('rejects invalid private wire input (%s) before entropy', fault => {
    const h = harness(64), rng = vi.spyOn(h.args.rng, 'bytes');
    if (fault === 'source-pair') h.source.secretKey.set(h.recipient.secretKey);
    if (fault === 'source-role') h.inventory.plan.device = h.recipient.pubkey;
    if (fault === 'recipient') h.args.recipient = 'invalid';
    if (fault === 'binding') h.args.recipientBinding = 'invalid';
    if (fault === 'index') h.args.chunkIndex = 5;
    if (fault === 'proof') h.inventory.chunks = [[[...h.keys.keys()][1]!]];
    if (fault === 'duplicates') h.inventory.chunks = [[h.inventory.plan.proofEpoch, h.inventory.plan.proofEpoch]];
    if (fault === 'missing-key') h.keys.delete(h.inventory.plan.proofEpoch);
    if (fault === 'bad-key') h.keys.set(h.inventory.plan.proofEpoch, new Uint8Array(31));
    if (fault === 'oversized-chunk') h.inventory.chunks = [[...h.keys.keys(), epochId(65, h.v.root)]];
    try { expect(() => buildEpochWrap(h.args)).toThrow(expect.objectContaining({ reason: 'invalid-local-state' })); expect(rng).not.toHaveBeenCalled(); }
    finally { h.close(); }
  });
});
