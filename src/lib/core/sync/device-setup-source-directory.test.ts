import { afterEach, describe, expect, it } from 'vitest';
import { makeFixtureFamily } from '../../../../test/fixtures/family';
import { fromHex, utf8 } from '../bytes';
import { newDeviceKey } from '../events/fact-event';
import { wireJson } from '../events/wire';
import { createMetaVault } from '../keys/meta-seal';
import { OpeningScope } from '../opening';
import { fixedClock, insecureSeededRng } from '../ports';
import { captureDeviceSetupChain } from './device-setup-chain';
import { createDeviceSetupMetadata } from './device-setup-metadata';
import { buildDeviceSetupHello, buildDeviceSetupRoot } from './device-setup-message';
import { encodeDeviceSetupQr } from './device-setup-qr';
import { captureDeviceSetupSourceInventory, type DeviceSetupSourceInventory } from './device-setup-source-inventory';
import { captureDeviceSetupSourceJournal, deviceSetupSourceDeliveryRevision } from './device-setup-source-journal';
import { wireDigest } from './record-wrap';

const f = makeFixtureFamily(), NOW = 1800000000, ID = '11'.repeat(16), SOURCE = 'aa'.repeat(32), BINDING = 'bb'.repeat(32);
const cleanups: (() => void)[] = [];
afterEach(() => { for (const close of cleanups.splice(0)) close(); });
function harness(options: Parameters<typeof makeFixtureFamily>[0] = {}) {
  const f = makeFixtureFamily(options);
  const rng = insecureSeededRng('bound-inventory'), scope = new OpeningScope(), device = f.devices.mumPhone, person = f.people.mum.pubkey;
  const target = newDeviceKey(rng), vault = createMetaVault(new Uint8Array(32).fill(7), rng);
  const codec = createDeviceSetupMetadata({ device, person, vault, scope, check: () => {} });
  cleanups.push(() => { scope.cancel(); vault.wipe(); target.secretKey.fill(0); });
  const chain = captureDeviceSetupChain(f.recordEvents.map(wireJson), person, f.familyId, () => {});
  const qr = { v: 1 as const, type: 'fathom-adult-device-setup' as const, ...chain.pin, person, device: device.pubkey,
    code: codec.code(1, new Uint8Array(16).fill(3)), issuedAt: NOW, expiresAt: NOW + 600, relays: [] };
  const hello = buildDeviceSetupHello({ device: target, recipient: device.pubkey, code: qr.code, rng, clock: fixedClock(NOW), scope, check: () => {} });
  const candidate = { device: target.pubkey, inner: hello.inner.id }, original = codec.sealProof(ID, 'source', 'chain', qr.head, utf8(JSON.stringify(chain.wires)));
  const helloProof = codec.sealProof(ID, 'source', 'hello', candidate.inner, utf8(hello.wire));
  const base: DeviceSetupSourceInventory = { v: 1, sourceBinding: SOURCE, roots: [{ vault: f.vaults.mum.vaultId, fp: chain.records.at(-1)!.vaults.find(v => v.pubkey === person)!.rootFp, outgoing: null }] };
  function make(inventory = base) {
    const text = JSON.stringify(inventory), frontier = wireDigest(JSON.stringify(['fathom-device-setup-root-frontier-v1', f.familyId, qr.head, person, device.pubkey,
      inventory.sourceBinding, inventory.roots.map(root => [root.vault, root.fp])])), binding = { fact: BINDING, head: qr.head, frontier }, delivery = { head: qr.head, frontier };
    const revision = deviceSetupSourceDeliveryRevision({ person, device: device.pubkey, ceremony: ID }, candidate, binding, delivery);
    const proof = codec.sealProof(ID, 'source', 'inventory', revision, utf8(text));
    const source = captureDeviceSetupSourceJournal(codec.captureJournal(ID, 'source', { v: 1, purpose: 'same-person-adult-device-setup', person, device: device.pubkey,
      ceremony: ID, role: 'source', proofs: [original.proof, helloProof.proof, proof.proof],
      state: { v: 1, phase: 'bound', sequence: 1, qr: encodeDeviceSetupQr(qr, () => {}), candidate, binding, delivery, abort: null } }), codec, () => {});
    return { text, source, read: (input = text) => captureDeviceSetupSourceInventory(input, source, chain, () => {}) };
  }
  function outgoing(recipient = target.pubkey) {
    const root = fromHex(f.vaults.mum.root, 32);
    try { const built = buildDeviceSetupRoot({ device, recipient, vault: base.roots[0]!.vault, root, recipientBinding: BINDING, rng, clock: fixedClock(NOW), scope, check: () => {} });
      return { inner: built.inner.id, wire: built.wire }; }
    finally { root.fill(0); }
  }
  return { base, chain, make, outgoing, target, device, person, scope, rng };
}


import { buildRecordWrap } from './record-wrap';
import { buildDeviceSetupDirectory, openDeviceSetupMessage } from './device-setup-message';
import { captureDeviceSetupSourceDirectory } from './device-setup-source-directory';

function directoryHarness() {
  const h = harness(), bound = h.make(), pending = { v: 1 as const, records: h.chain.records.map(record => ({ record: record.eventId, wire: null as string | null })), hello: null as null | { inner: string; wire: string } };
  const build = () => {
    const records = h.chain.events.map((record, index) => ({ record: h.chain.records[index]!.eventId,
      wire: buildRecordWrap({ record, device: h.device, recipient: h.target.pubkey, rng: h.rng, clock: fixedClock(NOW), scope: h.scope }).wire }));
    const hello = buildDeviceSetupDirectory({ device: h.device, recipient: h.chain.pin.manager, member: h.person, add: h.target.pubkey,
      rng: h.rng, clock: fixedClock(NOW), scope: h.scope, check: () => {} });
    return { v: 1 as const, records, hello: { inner: hello.inner.id, wire: hello.wire } };
  };
  const read = (value = pending, ids: ReadonlySet<string> = new Set()) => captureDeviceSetupSourceDirectory(JSON.stringify(value), bound.source, h.chain, () => {}, ids);
  return { ...h, bound, pending, build, read };
}

describe('bound local record and directory ciphertext provenance', () => {
  it('captures pending state and exact genuine signed record/device-directory wrappers without completion claims', () => {
    const h = directoryHarness(), pending = h.read(); expect(pending).toEqual(h.pending); expect(Object.isFrozen(pending.records)).toBe(true);
    const built = h.build(), result = h.read(built); expect(result).toEqual(built); expect(Object.isFrozen(result.hello)).toBe(true);
    expect(Object.hasOwn(result, 'completed')).toBe(false);
    const opened = openDeviceSetupMessage(built.hello.wire, f.people.mum.key, h.scope, () => {});
    expect(opened).toMatchObject({ kind: 'directory', member: h.person, add: h.target.pubkey, sender: h.device.pubkey });
    if (opened.kind === 'directory') expect(JSON.parse(opened.inner.content)).toEqual({ kind: 'devices', member: h.person, add: [h.target.pubkey] });
  });

  it('refuses reordered/missing/unknown record rows and non-prefix stage claims', () => {
    const h = directoryHarness(), built = h.build(); expect(built.records.length).toBeGreaterThan(1);
    for (const records of [[...built.records].reverse(), built.records.slice(1), [{ ...built.records[0]!, record: 'cc'.repeat(32) }, ...built.records.slice(1)],
      [{ ...built.records[0]!, wire: null }, ...built.records.slice(1)]]) expect(() => h.read({ ...built, records })).toThrow();
  });

  it('refuses a wrong target record outer, wrong directory recipient and corrupted canonical signed ciphertext', () => {
    const h = directoryHarness(), built = h.build();
    const wrong = buildRecordWrap({ record: h.chain.events[0]!, device: h.device, recipient: f.devices.dadPhone.pubkey, rng: h.rng, clock: fixedClock(NOW), scope: h.scope });
    expect(() => h.read({ ...built, records: [{ ...built.records[0]!, wire: wrong.wire }, ...built.records.slice(1)] })).toThrow();
    const root = h.outgoing(); expect(() => h.read({ ...built, hello: root })).toThrow();
    expect(() => h.read({ ...built, records: [{ ...built.records[0]!, wire: built.records[0]!.wire + ' ' }, ...built.records.slice(1)] })).toThrow();
  });

  it('refuses IDs duplicated across record, root and directory slots', () => {
    const h = directoryHarness(), built = h.build(), first = built.records[0]!.wire;
    expect(() => h.read({ ...built, records: [{ ...built.records[0]! }, ...built.records.slice(1).map(row => ({ ...row, wire: first }))] })).toThrow();
    const event = JSON.parse(first) as { id: string }; expect(() => h.read(built, new Set([event.id]))).toThrow();
  });

  it('keeps local canonical encoding and independent record-envelope limits', () => {
    const h = directoryHarness(), value = h.pending, text = JSON.stringify(value);
    expect(() => captureDeviceSetupSourceDirectory(' ' + text, h.bound.source, h.chain, () => {})).toThrow();
    expect(() => h.read({ ...value, records: [{ ...value.records[0]!, wire: 'x'.repeat(2 * 1024 * 1024 + 1) }, ...value.records.slice(1)] })).toThrow(expect.objectContaining({ reason: 'scope-too-large' }));
    expect(() => h.read({ ...value, hello: { inner: 'cc'.repeat(32), wire: 'x'.repeat(262145) } })).toThrow(expect.objectContaining({ reason: 'scope-too-large' }));
  });

  it('does not follow a live retained-ID Set growing from current-check callbacks', () => {
    const h = directoryHarness(), ids = new Set(['aa'.repeat(32)]); let calls = 0;
    const check = () => { if (++calls > 100) throw Error('unbounded live traversal'); ids.add(calls.toString(16).padStart(64, '0')); };
    expect(() => captureDeviceSetupSourceDirectory(JSON.stringify(h.pending), h.bound.source, h.chain, check, ids)).toThrow(expect.objectContaining({ reason: 'invalid-local-state' }));
    expect(calls).toBeLessThan(100);
  });
});
