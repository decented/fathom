import * as nip44 from 'nostr-tools/nip44';
import { finalizeEvent } from 'nostr-tools/pure';
import { describe, expect, it, vi } from 'vitest';
import { makeFixtureFamily } from '../../../../test/fixtures/family';
import { fromHex } from '../bytes';
import { verifySignedEvent, type VerifiedEvent } from '../events/event';
import type { DeviceKey } from '../events/fact-event';
import { wireJson } from '../events/wire';
import { OpeningScope } from '../opening';
import { fixedClock, insecureSeededRng } from '../ports';
import { deviceCheckWords } from './device-check-words';
import { buildDeviceSetupHello, buildDeviceSetupRoot, DEVICE_SETUP_ENVELOPE_MAX_BYTES, openDeviceSetupMessage } from './device-setup-message';

const f = makeFixtureFamily(), source = f.devices.mumPhone, target = f.devices.dadPhone, attacker = f.devices.samPhone;
const NOW = 1800000000, CODE = '01'.repeat(16), BINDING = 'ab'.repeat(32), ROOT = '42'.repeat(32), check = () => {};
const ports = (device = target, recipient = source.pubkey, seed = 'hello') => ({ device, recipient,
  rng: insecureSeededRng('setup-message-' + seed), clock: fixedClock(NOW), scope: new OpeningScope(), check });
const hello = () => buildDeviceSetupHello({ ...ports(), code: CODE });

/** Independent fixture construction: no setup builder/opener used for seal/outer mutations or same-inner rewrap. */
function wrap(inner: unknown, sealSigner: DeviceKey = target, recipient: DeviceKey = source, options: { sealTags?: string[][]; outerTags?: string[][]; seed?: string } = {}) {
  const rng = insecureSeededRng(options.seed ?? 'independent-setup-layers'), ephemeral = attacker;
  const conversation = nip44.getConversationKey(sealSigner.secretKey, recipient.pubkey);
  const outerConversation = nip44.getConversationKey(ephemeral.secretKey, recipient.pubkey);
  try {
    const seal = finalizeEvent({ kind: 13, tags: options.sealTags ?? [], created_at: NOW,
      content: nip44.encrypt(JSON.stringify(inner), conversation, rng.bytes(32)) }, sealSigner.secretKey);
    const outer = finalizeEvent({ kind: 1059, tags: options.outerTags ?? [['p', recipient.pubkey]], created_at: NOW,
      content: nip44.encrypt(JSON.stringify(seal), outerConversation, rng.bytes(32)) }, ephemeral.secretKey);
    return wireJson(outer);
  } finally { conversation.fill(0); outerConversation.fill(0); }
}
function signedHello(content: unknown = { kind: 'device', code: CODE, device: target.pubkey }, tags = [['p', source.pubkey]], created_at = NOW): VerifiedEvent {
  return verifySignedEvent(finalizeEvent({ kind: 4467, tags, created_at, content: JSON.stringify(content) }, target.secretKey))!;
}
function signedRoot(payload: unknown, tags = [['p', target.pubkey], ['e', BINDING]]): VerifiedEvent {
  const key = nip44.getConversationKey(source.secretKey, target.pubkey);
  try { return verifySignedEvent(finalizeEvent({ kind: 4462, tags, created_at: NOW,
    content: nip44.encrypt(JSON.stringify(payload), key, new Uint8Array(32).fill(1)) }, source.secretKey))!; }
  finally { key.fill(0); }
}
const open = (wire: string, device = source, scope = new OpeningScope()) => openDeviceSetupMessage(wire, device, scope, check);

describe('private same-person camera hello/root crypto', () => {
  it('independently opens and verifies all hello signatures, exact tags and plaintext signed inner', () => {
    const built = hello(), outer = verifySignedEvent(JSON.parse(built.wire))!;
    expect(outer.kind).toBe(1059); expect(outer.tags).toEqual([['p', source.pubkey]]); expect(outer.pubkey).not.toBe(target.pubkey);
    const outerKey = nip44.getConversationKey(source.secretKey, outer.pubkey), innerKey = nip44.getConversationKey(source.secretKey, target.pubkey);
    try {
      const seal = verifySignedEvent(JSON.parse(nip44.decrypt(outer.content, outerKey)))!;
      expect(seal.kind).toBe(13); expect(seal.tags).toEqual([]); expect(seal.pubkey).toBe(target.pubkey);
      const inner = verifySignedEvent(JSON.parse(nip44.decrypt(seal.content, innerKey)))!;
      expect(inner.kind).toBe(4467); expect(inner.tags).toEqual([['p', source.pubkey]]); expect(inner.pubkey).toBe(seal.pubkey);
      expect(JSON.parse(inner.content)).toEqual({ kind: 'device', code: CODE, device: target.pubkey });
      expect(inner.created_at).toBe(NOW); expect([seal.created_at, outer.created_at].every(time => time <= NOW && time > NOW - 172800)).toBe(true);
      expect(built.inner.id).toBe(inner.id); expect(built.bytes).toBe(new TextEncoder().encode(built.wire).length);
      expect(Object.isFrozen(built)).toBe(true); expect(Object.isFrozen(built.inner.tags)).toBe(true);
    } finally { outerKey.fill(0); innerKey.fill(0); }
  });

  it('fully verifies exact outer replay and independent same-inner rewrap, while a changed signed inner has another ID', () => {
    const first = hello(), rewrapped = wrap(first.inner), changed = signedHello(undefined, undefined, NOW + 1);
    const a = open(first.wire), b = open(rewrapped), c = open(wrap(changed));
    expect(a.kind).toBe('hello'); expect(b.kind).toBe('hello'); expect(a.inner.id).toBe(b.inner.id); expect(a.outer.id).not.toBe(b.outer.id);
    expect(open(first.wire).inner.id).toBe(a.inner.id); expect(c.inner.id).not.toBe(a.inner.id);
    if (a.kind === 'hello' && b.kind === 'hello' && c.kind === 'hello') {
      expect(a.code).toBe(CODE); expect(a.device).toBe(target.pubkey); expect(b.code).toBe(CODE);
      expect(deviceCheckWords(fromHex(a.code, 16), a.device)).toEqual(deviceCheckWords(fromHex(c.code, 16), c.device));
    }
  });

  it('requires genuine signatures on every rewrap before returning its claimed signed inner ID', () => {
    const original = hello().inner;
    expect(() => open(wrap({ ...original, sig: '00'.repeat(64) }))).toThrow(expect.objectContaining({ reason: 'invalid-message' }));
    const outer = JSON.parse(hello().wire); outer.sig = '00'.repeat(64);
    expect(() => open(JSON.stringify(outer))).toThrow(expect.objectContaining({ reason: 'invalid-message' }));
  });

  it.each([
    { kind: 'device', code: CODE, device: source.pubkey },
    { kind: 'device', code: CODE + '\n', device: target.pubkey },
    { kind: 'device', code: CODE, device: target.pubkey, extra: true },
    { kind: 'guardian', code: CODE, device: target.pubkey },
  ])('refuses invalid signed hello body %j', body => {
    expect(() => open(wrap(signedHello(body)))).toThrow(expect.objectContaining({ reason: 'invalid-message' }));
  });

  it('requires exact p tags, empty seal tags and matching device authors', () => {
    const inner = signedHello();
    for (const wire of [wrap(inner, attacker), wrap(inner, target, source, { sealTags: [['p', source.pubkey]] }),
      wrap(inner, target, source, { outerTags: [['p', source.pubkey], ['p', source.pubkey]] }),
      wrap(signedHello(undefined, [['p', target.pubkey]])), wrap(signedHello(undefined, [['p', source.pubkey], ['e', BINDING]]))]) {
      expect(() => open(wire)).toThrow(expect.objectContaining({ reason: 'invalid-message' }));
    }
    expect(() => open(hello().wire, attacker)).toThrow(expect.objectContaining({ reason: 'invalid-message' }));
  });

  it('independently decrypts the root payload and returns only scope-owned candidate bytes', () => {
    const root = fromHex(ROOT, 32), held = root.slice(), builder = ports(source, target.pubkey, 'root');
    const built = buildDeviceSetupRoot({ ...builder, vault: f.vaults.mum.vaultId, recipientBinding: BINDING, root });
    expect(root).toEqual(held); expect(built.inner.kind).toBe(4462); expect(built.inner.tags).toEqual([['p', target.pubkey], ['e', BINDING]]);
    const key = nip44.getConversationKey(target.secretKey, source.pubkey);
    try { expect(JSON.parse(nip44.decrypt(built.inner.content, key))).toEqual({ v: 1, vault: f.vaults.mum.vaultId, type: 'root', root: ROOT }); }
    finally { key.fill(0); }
    const scope = new OpeningScope(), opened = open(built.wire, target, scope);
    expect(opened.kind).toBe('root'); if (opened.kind !== 'root') return;
    expect(opened.root).toEqual(held); expect(opened.root).not.toBe(root); expect(opened.recipientBinding).toBe(BINDING);
    expect(opened.vault).toBe(f.vaults.mum.vaultId); expect(opened.sender).toBe(source.pubkey);
    scope.cancel(); expect(opened.root).toEqual(new Uint8Array(32)); expect(root).toEqual(held);
  });

  it.each([
    { v: 1, vault: f.vaults.mum.vaultId, type: 'epochs', root: ROOT },
    { v: 1, vault: f.vaults.mum.vaultId, type: 'root', root: ROOT + '\n' },
    { v: 1, vault: f.vaults.mum.vaultId, type: 'root', root: ROOT, authority: true },
  ])('refuses another key purpose or malformed signed root %j', body => {
    expect(() => open(wrap(signedRoot(body), source, target), target)).toThrow(expect.objectContaining({ reason: 'invalid-message' }));
  });

  it('refuses identity-only root tags and noncanonical binding tags', () => {
    const body = { v: 1, vault: f.vaults.mum.vaultId, type: 'root', root: ROOT };
    for (const tags of [[['p', target.pubkey]], [['e', BINDING], ['p', target.pubkey]], [['p', target.pubkey], ['e', BINDING + '\n']]]) {
      expect(() => open(wrap(signedRoot(body, tags), source, target), target)).toThrow(expect.objectContaining({ reason: 'invalid-message' }));
    }
  });

  it('rejects a mismatched held signing pair before RNG/time and preserves caller bytes', () => {
    const args = ports({ ...target, secretKey: source.secretKey }), original = source.secretKey.slice();
    const draw = vi.spyOn(args.rng, 'bytes'), time = vi.spyOn(args.clock, 'nowSeconds');
    expect(() => buildDeviceSetupHello({ ...args, code: CODE })).toThrow(expect.objectContaining({ reason: 'invalid-local-state' }));
    expect(draw).not.toHaveBeenCalled(); expect(time).not.toHaveBeenCalled(); expect(source.secretKey).toEqual(original);
  });

  it.each(['rng', 'clock'] as const)('fences a reentrant %s method getter before dispatch', port => {
    const args = ports(), dispatch = vi.fn();
    Object.defineProperty(port === 'rng' ? args.rng : args.clock, port === 'rng' ? 'bytes' : 'nowSeconds', { get() { args.scope.cancel(); return dispatch; } });
    expect(() => buildDeviceSetupHello({ ...args, code: CODE })).toThrow(); expect(dispatch).not.toHaveBeenCalled();
  });

  it('wipes an RNG buffer returned after synchronous cancellation before further crypto', () => {
    const args = ports(), returned = new Uint8Array(32).fill(9);
    args.rng.bytes = () => { args.scope.cancel(); return returned; };
    expect(() => buildDeviceSetupHello({ ...args, code: CODE })).toThrow(); expect(returned).toEqual(new Uint8Array(32));
  });

  it('bounds the raw outer before parsing and obeys scope retirement on open', () => {
    expect(() => open('a'.repeat(DEVICE_SETUP_ENVELOPE_MAX_BYTES + 1))).toThrow(expect.objectContaining({ reason: 'scope-too-large' }));
    const scope = new OpeningScope(); scope.cancel(); expect(() => open(hello().wire, source, scope)).toThrow();
    const live = new OpeningScope();
    expect(() => openDeviceSetupMessage(hello().wire, source, live, () => live.cancel())).toThrow();
  });
});
