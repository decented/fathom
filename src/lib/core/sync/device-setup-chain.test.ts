import { createHash } from 'node:crypto';
import { schnorr } from '@noble/curves/secp256k1.js';
import { describe, expect, it } from 'vitest';
import { makeFixtureFamily } from '../../../../test/fixtures/family';
import { wireJson } from '../events/wire';
import { fromHex, toHex } from '../bytes';
import { verifySignedEvent } from '../events/event';
import { captureDeviceSetupChain, extendDeviceSetupChain, verifyDeviceSetupChain, verifyOwnedDeviceSetupChain } from './device-setup-chain';
import type { DeviceSetupQr } from './device-setup-qr';

const f = makeFixtureFamily(), anchor = f.people.mum.pubkey, familyId = f.familyId;
const wires = f.recordEvents.map(wireJson), check = () => {};
const record = (version: number, person: 'mum' | 'dad' = 'mum', change: Record<string, unknown> = {}, nonce = '') => f.signAs(person, {
  kind: 4464, created_at: 1800000000, tags: nonce ? [['test', nonce]] : [],
  content: JSON.stringify({ ...JSON.parse(f.recordEvent.content), version, managing: f.people[person].pubkey, ...change }),
});
const initial = () => captureDeviceSetupChain(wires, anchor, familyId, check);
const qr = (): DeviceSetupQr => ({ v: 1, type: 'fathom-adult-device-setup', ...initial().pin, person: anchor,
  device: f.devices.mumPhone.pubkey, code: '00'.repeat(16), issuedAt: 1800000000, expiresAt: 1800000600, relays: ['wss://relay.example'] });

describe('private camera signed-chain pins', () => {
  it('pins exact complete canonical signed wires using an independent SHA256 implementation', () => {
    const chain = initial(), digest = createHash('sha256').update('fathom:device-setup-chain:v1:').update(JSON.stringify(wires)).digest('hex');
    expect(chain.pin).toEqual({ familyId, manager: anchor, anchor, floorVersion: 1, head: f.record.eventId, headVersion: 2, chainDigest: digest });
    expect(chain.records.map(value => value.eventId)).toEqual(f.records.map(value => value.eventId)); expect(chain.wires).toEqual(wires);
    expect(Object.isFrozen(chain)).toBe(true); expect(Object.isFrozen(chain.records)).toBe(true); expect(Object.isFrozen(chain.records[0]!.vaults)).toBe(true);
    expect(verifyDeviceSetupChain(wires, qr(), check).pin).toEqual(chain.pin);
  });
  it('authenticates old-manager history from the scanned anchor rather than inferring backward trust from the new manager', () => {
    const handover = record(3, 'mum', { handover_to: f.people.dad.pubkey }), next = record(4, 'dad');
    const all = [...wires, wireJson(handover), wireJson(next)], chain = captureDeviceSetupChain(all, anchor, familyId, check);
    expect(chain.pin).toMatchObject({ anchor, floorVersion: 1, manager: f.people.dad.pubkey, head: next.id, headVersion: 4 });
    expect(verifyDeviceSetupChain(all, { ...qr(), ...chain.pin }, check).records).toHaveLength(4);
    expect(() => captureDeviceSetupChain(all, f.people.dad.pubkey, familyId, check)).toThrow(expect.objectContaining({ reason: 'invalid-chain' }));
  });
  it('allows a source seeded at a later floor without lowering that held floor', () => {
    const seeded = captureDeviceSetupChain([wires[1]!], anchor, familyId, check);
    expect(seeded.pin.floorVersion).toBe(2);
    const extended = extendDeviceSetupChain(seeded, [wires[0]!, wireJson(record(3))], check);
    expect(extended.pin.floorVersion).toBe(2); expect(extended.records.map(value => value.version)).toEqual([2, 3]);
  });
  it.each(['manager', 'anchor', 'head', 'chainDigest'] as const)('rejects a changed scanned %s even with valid signatures', field => {
    expect(() => verifyDeviceSetupChain(wires, { ...qr(), [field]: '99'.repeat(32) }, check)).toThrow();
  });
  it.each(['floorVersion', 'headVersion'] as const)('rejects a changed scanned %s', field => {
    expect(() => verifyDeviceSetupChain(wires, { ...qr(), [field]: field === 'floorVersion' ? 2 : 3 }, check)).toThrow();
  });
  it('rejects noncanonical or invalid signatures, wrong family, omitted history, gaps and reordered selected chains', () => {
    const invalidSig = wireJson({ ...f.recordEvents[0]!, sig: '00'.repeat(64) });
    for (const selected of [[invalidSig, wires[1]!], [' ' + wires[0]!, wires[1]!], [wires[1]!, wires[0]!], [wires[0]!, wireJson(record(3))]]) {
      expect(() => captureDeviceSetupChain(selected, anchor, familyId, check)).toThrow(expect.objectContaining({ reason: 'invalid-chain' }));
    }
    expect(() => verifyDeviceSetupChain([wires[1]!], qr(), check)).toThrow(expect.objectContaining({ reason: 'pin-mismatch' }));
    expect(() => captureDeviceSetupChain(wires, anchor, 'aa'.repeat(16), check)).toThrow(expect.objectContaining({ reason: 'pin-mismatch' }));
  });
  it('permits authenticated H+1 directory update and later handover while retaining every scanned prefix byte', () => {
    const base = initial(), directory = record(3, 'mum', { devices: { ...f.record.devices, [anchor]: [...f.record.devices[anchor]!, 'ab'.repeat(32)] }, handover_to: f.people.dad.pubkey });
    const next = record(4, 'dad'), extended = extendDeviceSetupChain(base, [wireJson(next), wireJson(directory)], check);
    expect(extended.pin).toMatchObject({ floorVersion: 1, head: next.id, headVersion: 4, manager: f.people.dad.pubkey });
    expect(extended.wires.slice(0, wires.length)).toEqual(wires); expect(extended.pin.chainDigest).not.toBe(base.pin.chainDigest);
    expect(base.pin.head).toBe(f.record.eventId); expect(base.wires).toEqual(wires);
  });
  it('holds a signed future gap and permits it only after the missing intermediate arrives', () => {
    const base = initial(), third = record(3), fourth = record(4);
    expect(() => extendDeviceSetupChain(base, [wireJson(fourth)], check)).toThrow(expect.objectContaining({ reason: 'state-not-ready' }));
    expect(extendDeviceSetupChain(base, [wireJson(fourth), wireJson(third)], check).pin.head).toBe(fourth.id);
  });
  it('never replaces the scanned prefix with a lower-ID same-version winner', () => {
    const a = record(2, 'mum', {}, 'a'), b = record(2, 'mum', {}, 'b');
    const [lower, higher] = a.id < b.id ? [a, b] : [b, a];
    const base = captureDeviceSetupChain([wires[0]!, wireJson(higher)], anchor, familyId, check);
    expect(() => extendDeviceSetupChain(base, [wireJson(lower), wireJson(record(3))], check)).toThrow(expect.objectContaining({ reason: 'pin-mismatch' }));
  });
  it('ignores an unauthorized immediate manager claim and preserves duplicate exact-record retry', () => {
    const base = initial(), third = record(3);
    expect(extendDeviceSetupChain(base, [wireJson(record(3, 'dad'))], check).pin).toEqual(base.pin);
    expect(extendDeviceSetupChain(base, [wires[0]!, wires[1]!, wireJson(third), wireJson(third)], check).records).toHaveLength(3);
    expect(extendDeviceSetupChain(base, [], check)).toBe(base);
    expect(() => extendDeviceSetupChain({ ...base }, [], check)).toThrow(expect.objectContaining({ reason: 'invalid-chain' }));
  });
  it('retains the exact scanned wire when the same event ID arrives with another genuine valid signature', () => {
    const base = initial(), original = f.recordEvents[1]!;
    const alternative = verifySignedEvent({ ...original, sig: toHex(schnorr.sign(fromHex(original.id, 32), f.people.mum.key.secretKey, new Uint8Array(32).fill(1))) })!;
    expect(alternative.id).toBe(original.id); expect(alternative.sig).not.toBe(original.sig);
    const extended = extendDeviceSetupChain(base, [wireJson(alternative)], check);
    expect(extended.wires).toEqual(base.wires); expect(extended.pin.chainDigest).toBe(base.pin.chainDigest);
    expect(extended.events[1]!.sig).toBe(original.sig);
  });
  it('bounds occurrences and bytes before verification or deduplication and fences input getters', () => {
    expect(() => captureDeviceSetupChain(Array(16385).fill(wires[0]), anchor, familyId, check)).toThrow(expect.objectContaining({ reason: 'scope-too-large' }));
    expect(() => captureDeviceSetupChain(['a'.repeat(1024 * 1024 + 1)], anchor, familyId, check)).toThrow(expect.objectContaining({ reason: 'scope-too-large' }));
    let retired = false, laterRead = false; const selected = new Proxy(wires, { get(target, name) { if (name === '0') retired = true; if (name === '1') laterRead = true; return Reflect.get(target, name); } });
    expect(() => captureDeviceSetupChain(selected, anchor, familyId, () => { if (retired) throw Error('retired'); })).toThrow('retired'); expect(laterRead).toBe(false);
  });
});

describe('private already-owned chain pin reuse', () => {
  it('returns the exact privately captured immutable chain as data', () => {
    const chain = initial(); expect(verifyOwnedDeviceSetupChain(chain, qr(), check)).toBe(chain); expect(Object.isFrozen(chain)).toBe(true);
  });
  it('rejects structural copies and proxies before reading QR properties', () => {
    const chain = initial(); let reads = 0; const code = new Proxy(qr(), { getOwnPropertyDescriptor(target, name) { reads++; return Reflect.getOwnPropertyDescriptor(target, name); } });
    for (const fake of [{ ...chain }, new Proxy(chain, {})]) expect(() => verifyOwnedDeviceSetupChain(fake, code, check)).toThrow(expect.objectContaining({ reason: 'invalid-chain' }));
    expect(reads).toBe(0);
  });
  it.each(['familyId','manager','anchor','floorVersion','head','headVersion','chainDigest'] as const)('rechecks owned-chain QR pin field %s', field => {
    const chain = initial(), code = qr(), changed = field === 'floorVersion' ? 2 : field === 'headVersion' ? 3 : '99'.repeat(field === 'familyId' ? 16 : 32);
    expect(() => verifyOwnedDeviceSetupChain(chain, { ...code, [field]: changed }, check)).toThrow(expect.objectContaining({ reason: 'pin-mismatch' }));
  });
  it('fences cancellation during QR descriptor capture before an owned result escapes', () => {
    const chain = initial(), sentinel = Error('retired owned chain'); let live = true;
    const code = new Proxy(qr(), { getOwnPropertyDescriptor(target, name) { live = false; return Reflect.getOwnPropertyDescriptor(target, name); } });
    expect(() => verifyOwnedDeviceSetupChain(chain, code, () => { if (!live) throw sentinel; })).toThrow(sentinel);
  });
});
