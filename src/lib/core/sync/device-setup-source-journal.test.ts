import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeFixtureFamily } from '../../../../test/fixtures/family';
import { utf8 } from '../bytes';
import { newDeviceKey } from '../events/fact-event';
import { wireJson } from '../events/wire';
import { createMetaVault } from '../keys/meta-seal';
import { OpeningScope } from '../opening';
import { fixedClock, insecureSeededRng } from '../ports';
import { captureDeviceSetupChain } from './device-setup-chain';
import { createDeviceSetupMetadata, type DeviceSetupJournal, type DeviceSetupProofDescriptor } from './device-setup-metadata';
import { buildDeviceSetupHello } from './device-setup-message';
import { encodeDeviceSetupQr, type DeviceSetupQr } from './device-setup-qr';
import { captureDeviceSetupSourceJournal, checkDeviceSetupSourceIndex, deviceSetupSourceDeliveryRevision } from './device-setup-source-journal';

const f = makeFixtureFamily(), NOW = 1800000000, ID = '11'.repeat(16), NEXT = '22'.repeat(16), FACT = 'aa'.repeat(32), FRONTIER = 'bb'.repeat(32), NEW_HEAD = 'cc'.repeat(32);
const cleanups: (() => void)[] = [];
afterEach(() => { for (const close of cleanups.splice(0)) close(); });
function harness(other = false) {
  const device = other ? f.devices.dadPhone : f.devices.mumPhone, person = other ? f.people.dad.pubkey : f.people.mum.pubkey;
  const rng = insecureSeededRng('source-role-journal'), scope = new OpeningScope(), target = newDeviceKey(rng), vault = createMetaVault(new Uint8Array(32).fill(7), rng);
  const codec = createDeviceSetupMetadata({ device, person, vault, scope, check: () => {} });
  cleanups.push(() => { scope.cancel(); vault.wipe(); target.secretKey.fill(0); });
  const chain = captureDeviceSetupChain(f.recordEvents.map(wireJson), f.people.mum.pubkey, f.familyId, () => {});
  const qr = (sequence = 1): DeviceSetupQr => ({ v: 1, type: 'fathom-adult-device-setup', ...chain.pin, person, device: device.pubkey,
    code: codec.code(sequence, new Uint8Array(16).fill(3)), issuedAt: NOW, expiresAt: NOW + 600, relays: ['wss://relay.example'] });
  const raw = (phase: 'issued' | 'candidate' | 'bound' | 'aborted' = 'issued', sequence = 1, id = ID, extension = false) => {
    const hint = qr(sequence), original = codec.sealProof(id, 'source', 'chain', hint.head, utf8(JSON.stringify(chain.wires)));
    const hello = buildDeviceSetupHello({ device: target, recipient: device.pubkey, code: hint.code, rng, clock: fixedClock(NOW), scope, check: () => {} });
    const candidate = phase === 'candidate' || phase === 'bound' ? { device: target.pubkey, inner: hello.inner.id } : null;
    const binding = phase === 'bound' ? { fact: FACT, head: hint.head, frontier: FRONTIER } : null;
    const delivery = phase === 'bound' ? { head: extension ? NEW_HEAD : hint.head, frontier: FRONTIER } : null;
    const proofs: DeviceSetupProofDescriptor[] = [original.proof];
    if (candidate) proofs.push(codec.sealProof(id, 'source', 'hello', candidate.inner, utf8(hello.wire)).proof);
    if (binding && delivery && candidate) {
      const revision = deviceSetupSourceDeliveryRevision({ person, device: device.pubkey, ceremony: id }, candidate, binding, delivery);
      proofs.push(codec.sealProof(id, 'source', 'inventory', revision, utf8(JSON.stringify({ head: delivery.head, frontier: delivery.frontier }))).proof);
      if (extension) proofs.push(codec.sealProof(id, 'source', 'extensions', delivery.head, utf8('[]')).proof);
    }
    proofs.sort((a, b) => a.slot < b.slot ? -1 : a.slot > b.slot ? 1 : 0);
    return { v: 1 as const, purpose: 'same-person-adult-device-setup' as const, person, device: device.pubkey, ceremony: id, role: 'source' as const, proofs,
      state: { v: 1, phase, sequence, qr: encodeDeviceSetupQr(hint, () => {}), candidate, binding, delivery, abort: phase === 'aborted' ? 'expired' : null } };
  };
  const capture = (journal: DeviceSetupJournal) => captureDeviceSetupSourceJournal(journal, codec, () => {});
  const index = (ids = [ID], sequence = ids.length) => codec.captureIndex({ ...codec.emptyIndex(), sequence, highWater: NOW, entries: ids.map(id => ({ id, role: 'source' })) });
  return { device, person, target, scope, codec, raw, capture, index };
}

describe('exact source ceremony journal role, without transition authority', () => {
  it.each(['issued', 'candidate', 'bound', 'aborted'] as const)('round trips the %s role through actual sealed metadata and owns immutable state', phase => {
    const h = harness(), input = h.raw(phase), journal = h.capture(input), sealed = h.codec.sealJournal(ID, 'source', journal.journal);
    expect(h.capture(h.codec.openJournal(ID, 'source', sealed))).toEqual(journal);
    input.state.sequence = 8; expect(journal.state.sequence).toBe(1); expect(Object.isFrozen(journal.state)).toBe(true);
    if (journal.state.binding) expect(Object.isFrozen(journal.state.binding)).toBe(true);
    checkDeviceSetupSourceIndex(h.index(), [journal], h.codec, () => {});
  });

  it('preserves the original confirmation and QR chain when the delivery basis advances', () => {
    const h = harness(), journal = h.capture(h.raw('bound', 1, ID, true));
    expect(journal.state.binding?.head).toBe(journal.qr.head); expect(journal.state.delivery?.head).toBe(NEW_HEAD);
    expect(journal.journal.proofs.find(proof => proof.slot === 'chain')?.revision).toBe(journal.qr.head);
    expect(journal.journal.proofs.find(proof => proof.slot === 'extensions')?.revision).toBe(NEW_HEAD);
  });

  it.each([
    { phase: 'completed' }, { phase: 'unknown' }, { sequence: 0 }, { sequence: Number.MAX_SAFE_INTEGER + 1 }, { v: 2 }, { extra: true },
    { candidate: { device: '77'.repeat(32), inner: '88'.repeat(32) } }, { binding: { fact: FACT, head: NEW_HEAD, frontier: FRONTIER } },
    { delivery: { head: NEW_HEAD, frontier: FRONTIER } }, { abort: 'expired' },
  ])('refuses unsupported or inconsistent issued-state claims %j', patch => {
    const h = harness(), input = h.raw(); expect(() => h.capture({ ...input, state: { ...input.state, ...patch } })).toThrow();
  });

  it('refuses source/QR context mismatch, active abort labels, incomplete candidates and incomplete bound proof links', () => {
    const h = harness(), issued = h.raw(), candidate = h.raw('candidate'), bound = h.raw('bound'), aborted = h.raw('aborted');
    for (const input of [
      { ...issued, person: f.people.dad.pubkey }, { ...candidate, state: { ...candidate.state, candidate: null } },
      { ...candidate, proofs: candidate.proofs.filter(proof => proof.slot !== 'hello') },
      { ...bound, state: { ...bound.state, binding: null } }, { ...bound, state: { ...bound.state, delivery: null } },
      { ...bound, proofs: bound.proofs.filter(proof => proof.slot !== 'inventory') }, { ...aborted, state: { ...aborted.state, abort: 'delivered' } },
      { ...candidate, state: { ...candidate.state, candidate: { device: h.person, inner: candidate.state.candidate!.inner } } },
    ]) expect(() => h.capture(input)).toThrow();
  });

  it('refuses changed inventory basis, repinned original chain and unlinked extension/directory revisions', () => {
    const h = harness(), base = h.raw('bound'), extended = h.raw('bound', 1, ID, true);
    const directory = { ...base.proofs.find(proof => proof.slot === 'inventory')!, slot: 'directory' as const };
    h.capture({ ...base, proofs: [...base.proofs, directory].sort((a, b) => a.slot < b.slot ? -1 : 1) });
    for (const input of [
      { ...base, state: { ...base.state, delivery: { ...base.state.delivery!, frontier: 'dd'.repeat(32) } } },
      { ...base, proofs: base.proofs.map(proof => proof.slot === 'chain' ? { ...proof, revision: NEW_HEAD } : proof) },
      { ...extended, proofs: extended.proofs.filter(proof => proof.slot !== 'extensions') },
      { ...extended, proofs: extended.proofs.map(proof => proof.slot === 'extensions' ? { ...proof, revision: base.state.binding!.head } : proof) },
      { ...base, proofs: [...base.proofs, { ...directory, revision: NEW_HEAD }].sort((a, b) => a.slot < b.slot ? -1 : 1) },
      { ...base, proofs: [...base.proofs, { ...directory, slot: 'received' as const }].sort((a, b) => a.slot < b.slot ? -1 : 1) },
    ]) expect(() => h.capture(input)).toThrow();
  });

  it('checks an exact journal/index bijection even when duplicate IDs have distinct valid codes and sequences', () => {
    const h = harness(), a = h.capture(h.raw('aborted', 1)), duplicate = h.capture(h.raw('aborted', 2));
    expect(a.qr.code).not.toBe(duplicate.qr.code);
    expect(() => checkDeviceSetupSourceIndex(h.index([ID, NEXT], 2), [a, duplicate], h.codec, () => {})).toThrow();
    expect(() => checkDeviceSetupSourceIndex(h.index([ID, NEXT], 2), [a], h.codec, () => {})).toThrow();
    expect(() => checkDeviceSetupSourceIndex(h.index(), [{ ...a }], h.codec, () => {})).toThrow();
    const other = harness(true), foreign = other.capture(other.raw('aborted'));
    expect(() => checkDeviceSetupSourceIndex(h.index(), [foreign], h.codec, () => {})).toThrow();
  });

  it('refuses repeated retained codes/sequences, sequence rollback and clock high-water rollback', () => {
    const h = harness(), a = h.capture(h.raw('aborted', 1)), b = h.capture(h.raw('aborted', 1, NEXT));
    expect(() => checkDeviceSetupSourceIndex(h.index([ID, NEXT], 2), [a, b], h.codec, () => {})).toThrow();
    const c = h.capture(h.raw('aborted', 2, NEXT));
    expect(() => checkDeviceSetupSourceIndex(h.index([NEXT], 1), [c], h.codec, () => {})).toThrow();
    expect(() => checkDeviceSetupSourceIndex({ ...h.index(), highWater: NOW - 1 }, [a], h.codec, () => {})).toThrow();
  });

  it('counts every unconfirmed source before choosing a usable subset', () => {
    const h = harness(), ids = Array.from({ length: 5 }, (_, index) => (index + 1).toString(16).padStart(32, '0'));
    const journals = ids.map((id, index) => h.capture(h.raw('issued', index + 1, id)));
    checkDeviceSetupSourceIndex(h.index(ids.slice(0, 4), 4), journals.slice(0, 4), h.codec, () => {});
    expect(() => checkDeviceSetupSourceIndex(h.index(ids, 5), journals, h.codec, () => {})).toThrow(expect.objectContaining({ reason: 'scope-too-large' }));
  });

  it('does not invoke state getters and fences codec method getters before dispatch', () => {
    const h = harness(), input = h.raw(), getter = vi.fn(() => 'bound'); Object.defineProperty(input.state, 'phase', { enumerable: true, get: getter });
    expect(() => h.capture(input)).toThrow(); expect(getter).not.toHaveBeenCalled();
    let active = true; const dispatch = vi.fn(), guard = () => { if (!active) throw Error('retired'); };
    const codec = { get captureJournal() { active = false; return dispatch; } };
    expect(() => captureDeviceSetupSourceJournal(h.raw(), codec, guard)).toThrow('retired'); expect(dispatch).not.toHaveBeenCalled();
  });
});
