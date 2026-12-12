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
  return { base, chain, make, outgoing };
}

describe('bound source inventory metadata without root or delivery authority', () => {
  it('round trips initial all-null inventory and real signed original outgoing ciphertext as frozen metadata', () => {
    const h = harness(), initial = h.make().read(); expect(initial).toEqual(h.base); expect(Object.isFrozen(initial.roots[0])).toBe(true);
    const outgoing = h.outgoing(), value = { ...h.base, roots: [{ ...h.base.roots[0]!, outgoing }] };
    const captured = h.make(value).read(); expect(captured).toEqual(value); expect(Object.isFrozen(captured.roots[0]!.outgoing)).toBe(true);
    expect(JSON.stringify(captured)).not.toContain(f.vaults.mum.root);
  });

  it('uses source binding in the frontier domain and refuses changed delivery/context', () => {
    const h = harness(), a = h.make(), b = h.make({ ...h.base, sourceBinding: BINDING });
    expect(() => a.read(b.text)).toThrow();
    expect(() => captureDeviceSetupSourceInventory(a.text, { ...a.source, state: { ...a.source.state, delivery: { head: 'cc'.repeat(32), frontier: a.source.state.delivery!.frontier } } }, h.chain, () => {})).toThrow();
  });

  it.each([(text: string) => ' ' + text, (text: string) => text + '\n', (text: string) => '\uFEFF' + text, (text: string) => text.replace('"v":1', '"v":1,"extra":null')])('rejects alternate local JSON or unknown fields', change => {
    const h = harness(), a = h.make(); expect(() => a.read(change(a.text))).toThrow();
  });

  it('refuses another adult vault even when its tuple digest is otherwise internally consistent', () => {
    const h = harness(); expect(() => h.make({ ...h.base, roots: [{ ...h.base.roots[0]!, vault: f.vaults.dad.vaultId }] }).read()).toThrow();
  });

  it('accepts actual linked-child scope and refuses the same child after the signed link is absent', () => {
    for (const linked of [true, false]) {
      const h = harness(linked ? {} : { noLink: [['sam', 'mum']] });
      const root = h.chain.records.at(-1)!.vaults.find(entry => entry.pubkey === f.people.sam.pubkey)!;
      const inventory = { ...h.base, roots: [{ vault: root.vaultId, fp: root.rootFp, outgoing: null }] };
      if (linked) expect(h.make(inventory).read().roots[0]!.vault).toBe(root.vaultId);
      else expect(() => h.make(inventory).read()).toThrow();
    }
  });

  it('refuses duplicate inner and duplicate outer across distinct canonical tuples', () => {
    const h = harness(), outgoing = h.outgoing(), root = h.base.roots[0]!;
    const next = { ...root, fp: root.fp.slice(0, 8) === 'ffffffff' ? '00'.repeat(32) : 'ff'.repeat(32) };
    for (const duplicate of [{ ...outgoing }, { ...outgoing, inner: 'cc'.repeat(32) }]) {
      const roots = [{ ...root, outgoing }, { ...next, outgoing: duplicate }].sort((a, b) => a.fp < b.fp ? -1 : 1);
      expect(() => h.make({ ...h.base, roots }).read()).toThrow();
    }
  });

  it('refuses duplicate, unsorted and conflicting full-prefix tuples', () => {
    const h = harness(), root = h.base.roots[0]!, other = { ...root, fp: root.fp.slice(0, 8) + (root.fp.slice(8) === '0'.repeat(56) ? '1' : '0').repeat(56) };
    for (const roots of [[root, root], [root, other].sort((a, b) => a.fp < b.fp ? -1 : 1), [{ ...root, fp: 'ff'.repeat(32) }, { ...root, fp: '00'.repeat(32) }]])
      expect(() => h.make({ ...h.base, roots }).read()).toThrow();
  });

  it('refuses malformed or wrongly addressed outgoing wire without treating sealed metadata as authority', () => {
    const h = harness(), outgoing = h.outgoing();
    for (const value of [{ ...outgoing, inner: 'bad' }, { ...outgoing, wire: outgoing.wire + ' ' }, h.outgoing(f.devices.dadPhone.pubkey),
      { ...outgoing, wire: outgoing.wire.replace(/"sig":"./, '"sig":"x') }])
      expect(() => h.make({ ...h.base, roots: [{ ...h.base.roots[0]!, outgoing: value }] }).read()).toThrow();
  });

  it('refuses total tuple, per-vault and encoded-envelope bounds before favorable metadata use', () => {
    const h = harness(), root = h.base.roots[0]!;
    for (const count of [257, 513]) {
      const roots = Array.from({ length: count }, (_, i) => ({ ...root, fp: i.toString(16).padStart(8, '0') + '0'.repeat(56) }));
      expect(() => h.make({ ...h.base, roots }).read()).toThrow(expect.objectContaining({ reason: 'scope-too-large' }));
    }
    expect(() => h.make().read(' '.repeat(8 * 1024 * 1024 + 1))).toThrow(expect.objectContaining({ reason: 'scope-too-large' }));
  });
});
