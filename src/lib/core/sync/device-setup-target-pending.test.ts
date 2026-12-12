import { afterEach, describe, expect, it, vi } from 'vitest';
import { finalizeEvent } from 'nostr-tools/pure';
import { makeFixtureFamily } from '../../../../test/fixtures/family';
import { utf8 } from '../bytes';
import { newDeviceKey } from '../events/fact-event';
import { wireJson } from '../events/wire';
import { createMetaVault } from '../keys/meta-seal';
import { OpeningScope } from '../opening';
import { fixedClock, insecureSeededRng } from '../ports';
import { captureDeviceSetupChain } from './device-setup-chain';
import { createDeviceSetupMetadata } from './device-setup-metadata';
import { buildDeviceSetupHello, openDeviceSetupMessage } from './device-setup-message';
import { encodeDeviceSetupQr } from './device-setup-qr';
import type { DeviceSetupStoredJournal } from './device-setup-store';
import { captureDeviceSetupTargetPending, checkDeviceSetupTargetPendingIndex } from './device-setup-target-pending';

const NOW = 1_700_000_000, ID = '11'.repeat(16), PROFILE = '22'.repeat(16), RESERVATION = '33'.repeat(16);
const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0)) close(); vi.restoreAllMocks(); });
function harness() {
  const family = makeFixtureFamily(), rng = insecureSeededRng('555'), target = newDeviceKey(rng), source = family.devices.mumPhone, scope = new OpeningScope();
  const vault = createMetaVault(new Uint8Array(32).fill(7), rng), person = family.people.mum.pubkey;
  const codec = createDeviceSetupMetadata({ device: target, person, vault, scope, check: () => {} });
  cleanup.push(() => { scope.cancel(); vault.wipe(); target.secretKey.fill(0); });
  const chain = captureDeviceSetupChain(family.recordEvents.map(wireJson), person, family.familyId, () => {});
  const qr = { v: 1 as const, type: 'fathom-adult-device-setup' as const, ...chain.pin, person, device: source.pubkey, code: '44'.repeat(16), issuedAt: NOW, expiresAt: NOW + 600, relays: [] };
  const hello = buildDeviceSetupHello({ device: target, recipient: source.pubkey, code: qr.code, rng, clock: fixedClock(NOW), scope, check: () => {} });
  function stored(inner = wireJson(hello.inner), wire = hello.wire, text = JSON.stringify({ inner, wire })) {
    const bytes = utf8(text), sealed = codec.sealProof(ID, 'target', 'hello', JSON.parse(inner).id as string, bytes);
    cleanup.push(() => bytes.fill(0));
    const journal = { v: 1 as const, purpose: 'same-person-adult-device-setup' as const, person, device: target.pubkey, ceremony: ID, role: 'target' as const, proofs: [sealed.proof],
      state: { v: 1, phase: 'pending', sequence: 1, profile: PROFILE, reservation: RESERVATION, qr: encodeDeviceSetupQr(qr, () => {}), hello: { inner: JSON.parse(inner).id as string, outer: JSON.parse(wire).id as string } } };
    return { journal, proofs: new Map([['hello', bytes]]) };
  }
  const expected = { profile: PROFILE, reservation: RESERVATION };
  const capture = (input: DeviceSetupStoredJournal = stored()) => captureDeviceSetupTargetPending({ stored: input, expected, codec, check: () => {} });
  const index = () => codec.captureIndex({ ...codec.emptyIndex(), sequence: 1, highWater: NOW, entries: [{ id: ID, role: 'target' }] });
  return { target, source, codec, scope, qr, hello, stored, capture, expected, index };
}
describe('pending target transcript without installation or completion authority', () => {
  it('seals exact registry/QR/hello links and matches the source cryptographic decoder', () => {
    const h = harness(), input = h.stored(), captured = h.capture(input);
    const sealed = h.codec.sealJournal(ID, 'target', captured.journal);
    expect(h.capture({ ...input, journal: h.codec.openJournal(ID, 'target', sealed) })).toEqual(captured);
    const opened = openDeviceSetupMessage(captured.hello.wire, h.source, h.scope, () => {});
    expect(opened.kind).toBe('hello'); expect(opened.inner.id).toBe(captured.hello.inner.id);
    expect(captured.state.profile).toBe(PROFILE); expect(Object.isFrozen(captured.hello.inner.tags)).toBe(true);
    checkDeviceSetupTargetPendingIndex(h.index(), captured, h.codec, () => {});
    input.journal.state.reservation = '88'.repeat(16); expect(captured.state.reservation).toBe(RESERVATION);
  });
  it.each([{ phase: 'completed' }, { phase: 'installing' }, { sequence: 2 }, { v: 2 }, { profile: 'aa'.repeat(16) }, { reservation: 'bb'.repeat(16) }, { extra: true }])('refuses unsupported pending claims %j', patch => {
    const h = harness(), stored = h.stored(); expect(() => h.capture({ ...stored, journal: { ...stored.journal, state: { ...stored.journal.state, ...patch } } })).toThrow();
  });
  it('refuses foreign QR person/target identity, wrong descriptors and all extra proof slots', () => {
    const h = harness(), stored = h.stored();
    for (const journal of [
      { ...stored.journal, state: { ...stored.journal.state, qr: encodeDeviceSetupQr({ ...h.qr, person: '88'.repeat(32) }, () => {}) } },
      { ...stored.journal, state: { ...stored.journal.state, qr: encodeDeviceSetupQr({ ...h.qr, device: h.target.pubkey }, () => {}) } },
      { ...stored.journal, proofs: [] }, { ...stored.journal, proofs: stored.journal.proofs.map(proof => ({ ...proof, revision: 'ff'.repeat(32) })) },
      { ...stored.journal, proofs: [...stored.journal.proofs, { ...stored.journal.proofs[0]!, slot: 'chain' as const }] },
    ]) expect(() => h.capture({ ...stored, journal })).toThrow();
  });
  it('rehashes all proof bytes and refuses changed, extra, noncanonical or lossy containers', () => {
    const h = harness(), stored = h.stored(), bytes = stored.proofs.get('hello')!;
    const changed = new Uint8Array(bytes); changed[changed.length - 1] = changed[changed.length - 1]! ^ 1;
    expect(() => h.capture({ ...stored, proofs: new Map([['hello', changed]]) })).toThrow();
    expect(() => h.capture({ ...stored, proofs: new Map([...stored.proofs, ['chain', new Uint8Array([1])]]) })).toThrow();
    const inner = wireJson(h.hello.inner), wire = h.hello.wire;
    for (const text of [JSON.stringify({ wire, inner }), JSON.stringify({ inner, wire, extra: 1 }), ' ' + JSON.stringify({ inner, wire }), JSON.stringify({ inner, wire }) + '\n', '\uFEFF' + JSON.stringify({ inner, wire })]) {
      expect(() => h.capture(h.stored(inner, wire, text))).toThrow();
    }
    expect(stored.proofs.get('hello')).toEqual(bytes); // caller's scoped proof is borrowed, not wiped
  });
  it('refuses genuinely sealed invalid UTF8 even with a matching descriptor digest', () => {
    const h = harness(), stored = h.stored(), bytes = new Uint8Array([0xc3, 0x28]);
    const sealed = h.codec.sealProof(ID, 'target', 'hello', h.hello.inner.id, bytes);
    expect(() => h.capture({ journal: { ...stored.journal, proofs: [sealed.proof] }, proofs: new Map([['hello', bytes]]) })).toThrow();
  });
  it('uses intrinsic proof bytes and map lookups without caller overrides', () => {
    const h = harness(), stored = h.stored(), bytes = stored.proofs.get('hello')!, override = vi.fn(() => { throw Error('override'); });
    Object.defineProperties(bytes, { length: { get: override }, slice: { value: override }, [Symbol.iterator]: { value: override } });
    stored.proofs.get = override; stored.proofs[Symbol.iterator] = override;
    expect(h.capture(stored).hello.inner.id).toBe(h.hello.inner.id); expect(override).not.toHaveBeenCalled();
  });
  it('refuses genuinely signed wrong-code, recipient, signer and lease-time inners', () => {
    const h = harness(), signed = (patch: object) => wireJson(finalizeEvent({ kind: 4467, created_at: NOW, tags: [['p', h.source.pubkey]], content: h.hello.inner.content, ...patch }, h.target.secretKey));
    for (const inner of [
      signed({ content: JSON.stringify({ kind: 'device', code: '99'.repeat(16), device: h.target.pubkey }) }),
      signed({ tags: [['p', '99'.repeat(32)]] }), signed({ created_at: NOW - 1 }), signed({ created_at: NOW + 600 }),
      signed({ content: JSON.stringify({ device: h.target.pubkey, code: h.qr.code, kind: 'device' }) }),
      wireJson(finalizeEvent({ kind: 4467, created_at: NOW, tags: [['p', h.source.pubkey]], content: h.hello.inner.content }, h.source.secretKey)),
    ]) expect(() => h.capture(h.stored(inner))).toThrow();
  });
  it('audits a signed outgoing outer without treating it as proof of its encrypted inner', () => {
    const h = harness();
    const another = buildDeviceSetupHello({ device: h.target, recipient: h.source.pubkey, code: '99'.repeat(16), rng: insecureSeededRng('666'), clock: fixedClock(NOW), scope: h.scope, check: () => {} });
    // The local parser cannot open its outgoing outer. Independent target binding/root proof
    // remains required; this metadata result carries only separately checked signed wires.
    expect(h.capture(h.stored(wireJson(h.hello.inner), another.wire)).state.phase).toBe('pending');
    const wrongRecipient = wireJson(finalizeEvent({ kind: 1059, created_at: NOW, tags: [['p', '99'.repeat(32)]], content: h.hello.event.content }, h.target.secretKey));
    expect(() => h.capture(h.stored(wireJson(h.hello.inner), wrongRecipient))).toThrow();
  });
  it('requires exact captured single-target index and refuses rollback, source mixing and copied handles', () => {
    const h = harness(), pending = h.capture(), index = h.index();
    for (const input of [{ ...index, highWater: NOW - 1 }, { ...index, sequence: 2 }, { ...index, entries: [] }, { ...index, entries: [{ id: ID, role: 'source' as const }] }]) {
      expect(() => checkDeviceSetupTargetPendingIndex(input, pending, h.codec, () => {})).toThrow();
    }
    expect(() => checkDeviceSetupTargetPendingIndex(index, { ...pending }, h.codec, () => {})).toThrow();
  });
  it('does not invoke state accessors and fences codec lookup before protected dispatch', () => {
    const h = harness(), stored = h.stored(), getter = vi.fn(() => 'pending'); Object.defineProperty(stored.journal.state, 'phase', { enumerable: true, get: getter });
    expect(() => h.capture(stored)).toThrow(); expect(getter).not.toHaveBeenCalled();
    let current = true; const dispatch = vi.fn(), codec = { ...h.codec, get captureJournal() { current = false; return dispatch; } };
    expect(() => captureDeviceSetupTargetPending({ stored: h.stored(), expected: h.expected, codec, check() { if (!current) throw Error('retired'); } })).toThrow('retired');
    expect(dispatch).not.toHaveBeenCalled();
  });
});
