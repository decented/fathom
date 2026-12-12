import { expect, it, vi } from 'vitest';
import { makeFixtureFamily } from '../../../../test/fixtures/family';
import { wireJson } from '../events/wire';
import * as eventVerification from '../events/event';
import { captureDeviceSetupChain } from './device-setup-chain';
import { captureDeviceSetupTargetChain } from './device-setup-target-chain';

function harness() {
  const family = makeFixtureFamily(), original = family.recordEvents.map(wireJson);
  const scanned = captureDeviceSetupChain(original, family.people.mum.pubkey, family.familyId, () => {});
  const qr = { v: 1 as const, type: 'fathom-adult-device-setup' as const, ...scanned.pin, person: family.people.mum.pubkey,
    device: family.devices.mumPhone.pubkey, code: '11'.repeat(16), issuedAt: 1700000000, expiresAt: 1700000600, relays: [] };
  const make = (version: number, at = 1700000000, person: 'mum' | 'dad' = 'mum') => family.signAs(person, { kind: 4464, tags: [], created_at: at,
    content: JSON.stringify({ ...JSON.parse(family.recordEvent.content), version }) });
  const run = (durable?: readonly string[]) => captureDeviceSetupTargetChain({ original, durable, qr, check() {} });
  return { family, original, scanned, qr, make, run };
}
it('retains the exact scanned chain when no later durable prefix exists', () => {
  const h = harness(); expect(h.run()).toEqual(h.scanned); expect(h.run(h.original)).toEqual(h.scanned);
});
it('owns a complete signed extension as the next immutable selected base', () => {
  const h = harness(), extension = h.make(3), wires = [...h.original, wireJson(extension)], retained = h.run(wires);
  wires.pop(); expect(retained.wires).toEqual([...h.original, wireJson(extension)]); expect(Object.isFrozen(retained.wires)).toBe(true);
});
it('refuses a retained proof that shortens or replaces the scanned prefix', () => {
  const h = harness();
  for (const wires of [h.original.slice(0, 1), [h.original[0]!, wireJson(h.make(2, 1700000001))]]) expect(() => h.run(wires)).toThrow();
});
it('refuses gaps, wrong managers and non-selected candidate pools instead of calling them a durable chain', () => {
  const h = harness();
  for (const wires of [[...h.original, wireJson(h.make(4))], [...h.original, wireJson(h.make(3, 1700000000, 'dad'))],
    [...h.original, wireJson(h.make(3)), wireJson(h.make(3, 1700000001))]]) expect(() => h.run(wires)).toThrow();
});
it('does not invoke chain element accessors or accept holes and inherited elements', () => {
  const h = harness(), getter = vi.fn(() => h.original[0]!), accessor = [...h.original];
  Object.defineProperty(accessor, '0', { enumerable: true, get: getter }); expect(() => h.run(accessor)).toThrow(); expect(getter).not.toHaveBeenCalled();
  const sparse = [...h.original]; delete sparse[0]; expect(() => h.run(sparse)).toThrow();
  Object.setPrototypeOf(sparse, { 0: h.original[0] }); expect(() => h.run(sparse)).toThrow();
});
it('fences cancellation from descriptor access before cryptographic parsing', () => {
  const h = harness(), sentinel = Error('retired'), getter = vi.fn(); let live = true;
  const input = new Proxy(h.original, { getOwnPropertyDescriptor(target, name) { live = false; return Reflect.getOwnPropertyDescriptor(target, name); } });
  expect(() => captureDeviceSetupTargetChain({ original: h.original, durable: input, qr: { ...h.qr, get manager() { getter(); return h.qr.manager; } }, check() { if (!live) throw sentinel; } })).toThrow(sentinel);
  expect(getter).not.toHaveBeenCalled();
});
it('bounds actual occurrence count before looking up any candidate wire', () => {
  const h = harness(), getter = vi.fn(), wires = new Array<string>(16385); Object.defineProperty(wires, '0', { get: getter });
  expect(() => h.run(wires)).toThrow(expect.objectContaining({ reason: 'scope-too-large' })); expect(getter).not.toHaveBeenCalled();
});

it('validates an identical retained chain with one record-signature pass', () => {
  const h = harness(), verify = vi.spyOn(eventVerification, 'verifySignedEvent');
  try { expect(h.run(h.original).wires).toEqual(h.original); expect(verify.mock.calls.filter(([event]) => (event as { kind?: number })?.kind === 4464)).toHaveLength(h.original.length); }
  finally { verify.mockRestore(); }
});

it.each(['familyId','manager','anchor','floorVersion','head','headVersion','chainDigest'] as const)('identical retained bytes still bind QR pin %s', field => {
  const h = harness(), changed = field === 'floorVersion' ? 2 : field === 'headVersion' ? 3 : '99'.repeat(field === 'familyId' ? 16 : 32);
  expect(() => captureDeviceSetupTargetChain({ original: h.original, durable: h.original, qr: { ...h.qr, [field]: changed }, check() {} })).toThrow();
});
