import { schnorr } from '@noble/curves/secp256k1.js';
import { expect, it, vi } from 'vitest';
import { makeFixtureFamily } from '../../../../test/fixtures/family';
import { fromHex, toHex } from '../bytes';
import { verifySignedEvent } from '../events/event';
import { wireJson } from '../events/wire';
import { captureDeviceSetupChain } from './device-setup-chain';
import type { DeviceSetupQr } from './device-setup-qr';
import { discoverDeviceSetupTargetScannedChain } from './device-setup-target-chain-discovery';

function fixture() {
  const family = makeFixtureFamily(), original = family.recordEvents.map(wireJson);
  const pin = (wires: readonly string[]): DeviceSetupQr => {
    const chain = captureDeviceSetupChain(wires, family.people.mum.pubkey, family.familyId, () => {});
    return Object.freeze({ v: 1, type: 'fathom-adult-device-setup', ...chain.pin, person: family.people.mum.pubkey,
      device: family.devices.mumPhone.pubkey, code: '11'.repeat(16), issuedAt: 1700000000, expiresAt: 1700000600, relays: Object.freeze([]) });
  };
  const qr = pin(original);
  const make = (version: number, who: 'mum' | 'dad' = 'mum', extra: Record<string, unknown> = {}, time = 1700000000) => family.signAs(who, {
    kind: 4464, created_at: time, tags: [], content: JSON.stringify({ ...JSON.parse(family.recordEvent.content), managing: family.people[who].pubkey, version, ...extra }),
  });
  const run = (candidates: readonly string[], scanned = qr, check = (): void => {}) => discoverDeviceSetupTargetScannedChain({ qr: scanned, candidates, check });
  return { family, original, qr, pin, make, run };
}

it('reconstructs the exact immutable scanned chain from shuffled complete signed records', () => {
  const h = fixture(), candidates = [...h.original].reverse(), found = h.run(candidates);
  expect(found.wires).toEqual(h.original);
  // The pin intentionally contains only chain fields; QR ceremony fields remain separate.
  expect(found.pin.head).toBe(h.qr.head); expect(found.pin.chainDigest).toBe(h.qr.chainDigest);
  expect(Object.isFrozen(found)).toBe(true); expect(Object.isFrozen(found.wires)).toBe(true); expect(Object.isFrozen(found.records)).toBe(true);
  candidates.splice(0); expect(found.wires).toEqual(h.original);
});

it('accepts exact duplicate wires only after accounting and complete signature validation', () => {
  const h = fixture(); expect(h.run([h.original[1]!, ...h.original, h.original[0]!]).wires).toEqual(h.original);
});

it('retains the scanned floor despite earlier and later signed records in the captured pool', () => {
  const h = fixture(), original = [h.original[1]!], qr = h.pin(original), future = wireJson(h.make(3));
  expect(h.run([future, ...h.original], qr).wires).toEqual(original);
});

it('follows a signed forward manager handover within the exact scanned chain', () => {
  const h = fixture(), original = [wireJson(h.make(3,'mum',{ handover_to: h.family.people.dad.pubkey })),wireJson(h.make(4,'dad'))];
  expect(h.run([...original].reverse(),h.pin(original)).wires).toEqual(original);
});

it('ignores a wrong next signer when resolving once under ordinary consensus', () => {
  const h = fixture(); expect(h.run([...h.original,wireJson(h.make(2,'dad'))]).wires).toEqual(h.original);
});

it('keeps a different family outside this chain while counting and validating its wire', () => {
  const h = fixture(), foreign = wireJson(h.make(2,'mum',{ family_id: 'ff'.repeat(16) }));
  expect(h.run([foreign,...h.original]).wires).toEqual(h.original);
});

it('holds incomplete input rather than returning an apparently useful prefix', () => {
  const h = fixture();
  expect(() => h.run([h.original[0]!])).toThrow(expect.objectContaining({ reason: 'incomplete' }));
  expect(() => h.run([h.original[1]!])).toThrow(expect.objectContaining({ reason: 'incomplete' }));
});

it('does not search a favorable alternative when a lower-ID same-version record changes consensus', () => {
  const h = fixture(), a = h.make(3), b = h.make(3,'mum',{},1700000001), ordered = [a,b].sort((x,y) => x.id < y.id ? -1 : 1);
  const original = [...h.original,wireJson(ordered[1]!)], pool = [...original,wireJson(ordered[0]!)];
  expect(() => h.run(pool,h.pin(original))).toThrow(expect.objectContaining({ reason: 'pin-mismatch' }));
});

it('refuses same-ID alternative valid signature wires rather than retaining first arrival', () => {
  const h = fixture(), event = h.family.recordEvents[0]!, alternative = verifySignedEvent({ ...event,
    sig: toHex(schnorr.sign(fromHex(event.id,32),h.family.people.mum.key.secretKey,new Uint8Array(32).fill(1))),
  });
  expect(alternative).not.toBeNull(); expect(alternative!.id).toBe(event.id); expect(alternative!.sig).not.toBe(event.sig);
  for (const candidates of [[...h.original,wireJson(alternative!)],[wireJson(alternative!),...h.original]]) {
    expect(() => h.run(candidates)).toThrow(expect.objectContaining({ reason: 'ambiguous-wire' }));
  }
});

it('requires the original whole-wire digest even for independently valid complete signed records', () => {
  const h = fixture(); expect(() => h.run(h.original,{ ...h.qr,chainDigest:'00'.repeat(32) })).toThrow(expect.objectContaining({ reason: 'pin-mismatch' }));
});

it.each(['unsupported','not-record','noncanonical','invalid-signature'] as const)('holds %s input instead of choosing other favorable candidates', mode => {
  const h = fixture(); let wire: string;
  if (mode === 'unsupported') wire = wireJson(h.make(3,'mum',{ v:2 }));
  else if (mode === 'not-record') wire = wireJson(h.family.signAs('mum',{ kind:4469,created_at:1700000000,tags:[],content:'' }));
  else if (mode === 'noncanonical') wire = ' '+h.original[0]!;
  else wire = JSON.stringify({ ...h.family.recordEvents[0],sig:'00'.repeat(64) });
  expect(() => h.run([...h.original,wire])).toThrow(expect.objectContaining({ reason:'invalid-input' }));
});

it('refuses an oversized occurrence count before looking up any candidate', () => {
  const h = fixture(), access = vi.fn(), candidates = new Proxy(new Array<string>(16385), {
    getOwnPropertyDescriptor(target,name) { if (name !== 'length') access(); return Reflect.getOwnPropertyDescriptor(target,name); },
  });
  expect(() => h.run(candidates)).toThrow(expect.objectContaining({ reason:'scope-too-large' })); expect(access).not.toHaveBeenCalled();
});

it('bounds the scanned version interval before looking up any candidate', () => {
  const h = fixture(), getter = vi.fn(() => h.original[0]!), candidates = [...h.original];
  Object.defineProperty(candidates,'0',{ get:getter });
  expect(() => h.run(candidates,{ ...h.qr,headVersion:16385 })).toThrow(expect.objectContaining({ reason:'scope-too-large' })); expect(getter).not.toHaveBeenCalled();
});

it('bounds complete occurrence bytes before cryptographic parsing or duplicate selection', () => {
  const h = fixture(), candidates = Array<string>(33).fill('x'.repeat(1024*1024));
  expect(() => h.run(candidates)).toThrow(expect.objectContaining({ reason:'scope-too-large' }));
});

it('uses actual UTF8 bytes for the per-record bound', () => {
  const h = fixture(); expect(() => h.run(['\u20ac'.repeat(349526)])).toThrow(expect.objectContaining({ reason:'scope-too-large' }));
});

it('refuses element accessors and inherited or sparse entries without invoking their getters', () => {
  const h = fixture(), getter = vi.fn(() => h.original[0]!), candidates = [...h.original];
  Object.defineProperty(candidates,'0',{ get:getter }); expect(() => h.run(candidates)).toThrow(); expect(getter).not.toHaveBeenCalled();
  const sparse = [...h.original]; delete sparse[0]; Object.setPrototypeOf(sparse,{ 0:h.original[0] });
  expect(() => h.run(sparse)).toThrow(expect.objectContaining({ reason:'invalid-input' }));
});

it('owns early candidate wires before later input descriptor callbacks change the caller array', () => {
  const h = fixture(), backing = [...h.original], candidates = new Proxy(backing, {
    getOwnPropertyDescriptor(target,name) {
      const property = Reflect.getOwnPropertyDescriptor(target,name);
      if (name === '1') target[0] = 'changed after its capture';
      return property;
    },
  });
  expect(h.run(candidates).wires).toEqual(h.original); expect(backing[0]).toBe('changed after its capture');
});

it('checks logical retirement immediately after caller descriptor traps', () => {
  const h = fixture(), failure = Error('retired'); let live = true, laterReads = 0;
  const candidates = new Proxy([...h.original],{ getOwnPropertyDescriptor(target,name) {
    if (name === '0') live = false;
    if (name === '1') laterReads++;
    return Reflect.getOwnPropertyDescriptor(target,name);
  } });
  expect(() => h.run(candidates,h.qr,() => { if (!live) throw failure; })).toThrow(failure); expect(laterReads).toBe(0);
});

it.each([false,null,0])('preserves the first falsy retirement cause %s before reading candidates', failure => {
  const h = fixture(), access = vi.fn(() => h.original); let live = true;
  let caught = false, cause: unknown;
  try { discoverDeviceSetupTargetScannedChain({ get qr() { live = false; return h.qr; },get candidates() { return access(); },check() { if (!live) throw failure; } }); }
  catch (error) { caught = true; cause = error; }
  expect(caught).toBe(true); expect(cause).toBe(failure);
  expect(access).not.toHaveBeenCalled();
});
