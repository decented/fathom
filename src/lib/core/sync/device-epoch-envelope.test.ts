import * as nip44 from 'nostr-tools/nip44';
import { describe, expect, it, vi } from 'vitest';
import * as byteFunctions from '../bytes';

vi.mock('nostr-tools/nip44', { spy: true });
import { signDeterministic } from '../../../../test/deterministic-sign';
import { makeFixtureFamily } from '../../../../test/fixtures/family';
import { toHex, utf8 } from '../bytes';
import type { DeviceKey } from '../events/fact-event';
import { newDeviceKey } from '../events/fact-event';
import { wireJson } from '../events/wire';
import { epochId, tierKey } from '../keys/vault';
import { OpeningScope } from '../opening';
import { insecureSeededRng, type SignedEvent } from '../ports';
import { DeviceEpochEnvelopeError, EPOCH_ENVELOPE_MAX_BYTES, EPOCH_PAYLOAD_MAX_BYTES, openDeviceEpochEnvelope } from './device-epoch-envelope';

const f = makeFixtureFamily(), recipient = f.devices.dadPhone, sender = f.devices.mumPhone, vault = f.vaults.mum, tier = vault.tiers.family!;
const epoch = epochId(1, vault.root), binding = 'ab'.repeat(32), other = newDeviceKey(insecureSeededRng('epoch-other-sender'));
function payload() { const key = tierKey(vault.root, epoch, tier); try { return { v: 1, type: 'epochs', vault: vault.vaultId, tiers: { [tier]: { [epoch]: toHex(key) } } }; } finally { key.fill(0); } }
interface Options {
  body?: unknown; text?: string; innerSigner?: DeviceKey; sealSigner?: DeviceKey;
  innerTags?: string[][]; sealTags?: string[][]; outerTags?: string[][];
  innerKind?: number; sealKind?: number; outerKind?: number; createdAt?: number;
  badSignature?: 'inner' | 'seal' | 'outer'; badCiphertext?: boolean;
}
function envelope(options: Options = {}): string {
  const rng = insecureSeededRng('epoch-envelope-fixture'), innerSigner = options.innerSigner ?? sender, sealSigner = options.sealSigner ?? sender, ephemeral = newDeviceKey(rng);
  const contentKey = nip44.getConversationKey(innerSigner.secretKey, recipient.pubkey), sealKey = nip44.getConversationKey(sealSigner.secretKey, recipient.pubkey), outerKey = nip44.getConversationKey(ephemeral.secretKey, recipient.pubkey);
  const signed = (event: SignedEvent, layer: Options['badSignature']) => options.badSignature === layer ? { ...event, sig: '00'.repeat(64) } : event;
  const created_at = options.createdAt ?? 1800000000;
  try {
    let content = nip44.encrypt(options.text ?? JSON.stringify(options.body ?? payload()), contentKey, rng.bytes(32));
    if (options.badCiphertext) content = content.slice(0, -5) + (content.at(-5) === 'A' ? 'B' : 'A') + content.slice(-4);
    const inner = signed(signDeterministic({ kind: options.innerKind ?? 4462, created_at, tags: options.innerTags ?? [['p', recipient.pubkey], ['e', binding]], content }, innerSigner.secretKey), 'inner');
    const seal = signed(signDeterministic({ kind: options.sealKind ?? 13, created_at, tags: options.sealTags ?? [], content: nip44.encrypt(wireJson(inner), sealKey, rng.bytes(32)) }, sealSigner.secretKey), 'seal');
    return wireJson(signed(signDeterministic({ kind: options.outerKind ?? 1059, created_at, tags: options.outerTags ?? [['p', recipient.pubkey]], content: nip44.encrypt(wireJson(seal), outerKey, rng.bytes(32)) }, ephemeral.secretKey), 'outer'));
  } finally { contentKey.fill(0); sealKey.fill(0); outerKey.fill(0); ephemeral.secretKey.fill(0); }
}
function refusal(wire: string, reason: DeviceEpochEnvelopeError['reason'], device = recipient) {
  const scope = new OpeningScope();
  try { expect(() => openDeviceEpochEnvelope(wire, device, scope)).toThrow(expect.objectContaining({ reason })); }
  finally { scope.cancel(); }
}

describe('private signed device epoch envelope decoding', () => {
  it('opens all three encryption layers with the actual device, preserving signed authors and owned candidate bytes', () => {
    const scope = new OpeningScope(), wire = envelope();
    const opened = openDeviceEpochEnvelope(wire, recipient, scope), key = opened.keys.get(epoch)!;
    try {
      expect(opened).toMatchObject({ wire, sender: sender.pubkey, recipientBinding: binding, vaultId: vault.vaultId, tierId: tier });
      expect(opened.outer.kind).toBe(1059); expect(opened.inner.kind).toBe(4462); expect(opened.inner.pubkey).toBe(sender.pubkey);
      expect(key).toEqual(tierKey(vault.root, epoch, tier)); expect(Object.isFrozen(opened.inner)).toBe(true);
    } finally { scope.cancel(); }
    expect(key.every(byte => byte === 0)).toBe(true);
  });
  it.each(['outer', 'seal', 'inner'] as const)('requires the actual %s signature', layer => { refusal(envelope({ badSignature: layer }), 'invalid-envelope'); });
  it.each([
    [{ outerKind: 4460 }, 'invalid-envelope'], [{ sealKind: 4462 }, 'invalid-envelope'], [{ innerKind: 4464 }, 'unsupported-inner'],
    [{ outerTags: [['p', f.devices.samPhone.pubkey]] }, 'not-addressed-to-device'],
    [{ outerTags: [['p', recipient.pubkey], ['p', recipient.pubkey]] }, 'not-addressed-to-device'],
    [{ sealTags: [['app', 'fathom']] }, 'invalid-envelope'],
    [{ innerTags: [['e', binding], ['p', recipient.pubkey]] }, 'invalid-envelope'],
    [{ innerTags: [['p', recipient.pubkey], ['e', binding], ['e', binding]] }, 'invalid-envelope'],
    [{ innerTags: [['p', recipient.pubkey], ['e', 'bad']] }, 'invalid-envelope'],
    [{ innerTags: [['p', f.devices.samPhone.pubkey], ['e', binding]] }, 'not-addressed-to-device'],
    [{ innerSigner: other }, 'invalid-envelope'], [{ badCiphertext: true }, 'invalid-envelope'],
  ] as const)('refuses wrong role/tags/author/crypto (%j)', (options, reason) => { refusal(envelope(options as Options), reason); });
  it('does not mistake another valid held public/secret key pair for this recipient', () => { refusal(envelope(), 'invalid-local-state', { pubkey: recipient.pubkey, secretKey: sender.secretKey }); });
  it.each(['root', 'extra', 'v2', 'tiers', 'empty', 'epoch', 'key', 'count'] as const)('rejects unsupported or malformed key scope (%s)', fault => {
    const body: Record<string, unknown> = payload(); let reason: DeviceEpochEnvelopeError['reason'] = 'invalid-envelope';
    if (fault === 'root') { body.type = 'root'; body.root = '00'.repeat(32); reason = 'unsupported-scope'; }
    if (fault === 'extra') { body.other = true; reason = 'unsupported-scope'; }
    if (fault === 'v2') { body.v = 2; reason = 'unsupported-scope'; }
    if (fault === 'tiers') { body.tiers = { ...payload().tiers, ['cd'.repeat(16)]: { [epoch]: '00'.repeat(32) } }; reason = 'unsupported-scope'; }
    if (fault === 'empty') body.tiers = { [tier]: {} };
    if (fault === 'epoch') body.tiers = { [tier]: { 'e0-12345678': '00'.repeat(32) } };
    if (fault === 'key') body.tiers = { [tier]: { [epoch]: 'AA'.repeat(32) } };
    if (fault === 'count') { body.tiers = { [tier]: Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`e${i + 1}-12345678`, '00'.repeat(32)])) }; reason = 'scope-too-large'; }
    refusal(envelope({ body }), reason);
  });
  it('accepts all 64 candidate epochs and a future epoch without requiring ciphertext proof in this decoding layer', () => {
    const body = { ...payload(), tiers: { [tier]: Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`e${i + 1}-12345678`, '12'.repeat(32)])) } };
    const scope = new OpeningScope(); try { expect(openDeviceEpochEnvelope(envelope({ body }), recipient, scope).keys.size).toBe(64); } finally { scope.cancel(); }
  });
  it('preserves the cited binding and unknown authenticated sender for the later proof owner, without granting authority', () => {
    const cited = '44'.repeat(32), scope = new OpeningScope();
    try { const opened = openDeviceEpochEnvelope(envelope({ innerSigner: other, sealSigner: other, innerTags: [['p', recipient.pubkey], ['e', cited]] }), recipient, scope); expect(opened.sender).toBe(other.pubkey); expect(opened.recipientBinding).toBe(cited); }
    finally { scope.cancel(); }
  });
  it('supports an exactly 65536-byte extended NIP44 payload and refuses the next byte', () => {
    const body = JSON.stringify(payload()), text = body + ' '.repeat(EPOCH_PAYLOAD_MAX_BYTES - utf8(body).length), scope = new OpeningScope();
    try { expect(openDeviceEpochEnvelope(envelope({ text }), recipient, scope).keys.has(epoch)).toBe(true); }
    finally { scope.cancel(); }
    refusal(envelope({ text: text + ' ' }), 'scope-too-large');
  });
  it('checks actual UTF8 payload and raw outer size even where JavaScript length stays below the bound', () => {
    const text = JSON.stringify({ ...payload(), ignored: '💧'.repeat(17000) }); expect(text.length).toBeLessThan(EPOCH_PAYLOAD_MAX_BYTES); expect(utf8(text).length).toBeGreaterThan(EPOCH_PAYLOAD_MAX_BYTES);
    refusal(envelope({ text }), 'scope-too-large');
    const raw = JSON.stringify({ ...JSON.parse(envelope()), ignored: '💧'.repeat(66000) }); expect(raw.length).toBeLessThan(EPOCH_ENVELOPE_MAX_BYTES); expect(utf8(raw).length).toBeGreaterThan(EPOCH_ENVELOPE_MAX_BYTES);
    refusal(raw, 'invalid-envelope');
  });
  it.each([
    [undefined, undefined, 3], ['seal', undefined, 1], ['inner', undefined, 2], [undefined, true, 3],
  ] as const)('clears every actual returned conversation buffer and preserves borrowed held keys (signature=%s,cipher=%s)', (badSignature, badCiphertext, count) => {
    const wire = envelope({ badSignature, badCiphertext }), secret = recipient.secretKey.slice(), sourceSecret = sender.secretKey.slice();
    const conversation = vi.mocked(nip44.getConversationKey); conversation.mockClear(); const scope = new OpeningScope();
    try {
      if (badSignature || badCiphertext) expect(() => openDeviceEpochEnvelope(wire, recipient, scope)).toThrow(DeviceEpochEnvelopeError);
      else openDeviceEpochEnvelope(wire, recipient, scope);
      const buffers = conversation.mock.results.filter(result => result.type === 'return').map(result => result.value);
      expect(buffers).toHaveLength(count); expect(buffers.every(buffer => buffer.every(byte => byte === 0))).toBe(true);
      expect(recipient.secretKey).toEqual(secret); expect(sender.secretKey).toEqual(sourceSecret);
    } finally { scope.cancel(); secret.fill(0); sourceSecret.fill(0); }
  });
  it('validates the last entry of a full bundle before allocating any candidate key bytes', () => {
    const values = Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`e${i + 1}-12345678`, i === 63 ? 'bad' : '12'.repeat(32)]));
    const wire = envelope({ body: { ...payload(), tiers: { [tier]: values } } }), allocating = vi.spyOn(byteFunctions, 'fromHex');
    try { refusal(wire, 'invalid-envelope'); expect(allocating).not.toHaveBeenCalled(); }
    finally { allocating.mockRestore(); }
  });
  it('never derives or opens after scope cancellation', () => {
    const scope = new OpeningScope(); scope.cancel(); expect(() => openDeviceEpochEnvelope(envelope(), recipient, scope)).toThrow(expect.objectContaining({ name: 'AbortError' }));
  });
});
