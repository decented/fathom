import { createHash, createHmac, hkdfSync } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { makeFixtureFamily } from '../../../../test/fixtures/family';
import { fromUtf8, utf8 } from '../bytes';
import { createMetaVault, DEVICE_SETUP_INDEX_META_NAME, DEVICE_SETUP_JOURNAL_META_PREFIX } from '../keys/meta-seal';
import { OpeningScope } from '../opening';
import { insecureSeededRng } from '../ports';
import { createDeviceSetupMetadata, DEVICE_SETUP_ENTRY_MAX_BYTES, DEVICE_SETUP_ENTRY_MAX_SEALED_CHARS, DEVICE_SETUP_PROOF_CHUNK_BYTES } from './device-setup-metadata';

const f = makeFixtureFamily(), device = f.devices.mumPhone, person = f.people.mum.pubkey, ID = '11'.repeat(16), REVISION = '22'.repeat(32);
function harness(check = () => {}, actualDevice = device, actualPerson = person) {
  const scope = new OpeningScope(), vault = createMetaVault(new Uint8Array(32).fill(7), insecureSeededRng('setup-metadata-seal'));
  const codec = createDeviceSetupMetadata({ device: actualDevice, person: actualPerson, scope, vault, check });
  return { scope, vault, codec, close: () => { scope.cancel(); vault.wipe(); } };
}

describe('private device setup metadata codec', () => {
  it('matches independent Node HKDF/HMAC for opaque journal names and sequence-separated fresh codes', () => {
    const h = harness(), nonce = new Uint8Array(16).fill(9), original = nonce.slice();
    try {
      const key = Buffer.from(hkdfSync('sha256', device.secretKey, 'fathom-adult-device-setup-v1', 'opaque-local-metadata-names', 32));
      const codeKey = Buffer.from(hkdfSync('sha256', device.secretKey, 'fathom-adult-device-setup-v1', 'fresh-source-code', 32));
      try {
        const expected = createHmac('sha256', key).update(JSON.stringify(['journal', person, device.pubkey, 'source', ID])).digest('hex');
        expect(h.codec.journalName(ID, 'source')).toBe(DEVICE_SETUP_JOURNAL_META_PREFIX + expected);
        const expectedCode = createHmac('sha256', codeKey).update(JSON.stringify(['source-code', person, device.pubkey, 1, '09'.repeat(16)])).digest('hex').slice(0, 32);
        expect(h.codec.code(1, nonce)).toBe(expectedCode); expect(h.codec.code(2, nonce)).not.toBe(expectedCode);
        expect(h.codec.code(1, nonce)).toBe(expectedCode); expect(nonce).toEqual(original);
      } finally { key.fill(0); codeKey.fill(0); }
    } finally { h.close(); }
  });

  it('separates person, device, role, ceremony, slot, revision, digest and chunk index', () => {
    const h = harness(), otherDevice = harness(() => {}, f.devices.dadPhone), otherPerson = harness(() => {}, device, f.people.dad.pubkey);
    try {
      const proof = h.codec.prepareProof(ID, 'source', 'chain', REVISION, new Uint8Array(48001));
      const names = [h.codec.journalName(ID, 'source'), h.codec.journalName(ID, 'target'), h.codec.journalName('12'.repeat(16), 'source'),
        otherDevice.codec.journalName(ID, 'source'), otherPerson.codec.journalName(ID, 'source'),
        h.codec.proofName(ID, 'source', proof, 0), h.codec.proofName(ID, 'source', proof, 1),
        h.codec.proofName(ID, 'source', { ...proof, slot: 'hello' }, 0),
        h.codec.proofName(ID, 'source', { ...proof, revision: '23'.repeat(32) }, 0),
        h.codec.proofName(ID, 'source', { ...proof, digest: '24'.repeat(32) }, 0)];
      expect(new Set(names).size).toBe(names.length);
      expect(names.every(name => !name.includes(person) && !name.includes(device.pubkey) && !name.includes(ID))).toBe(true);
      expect(() => h.codec.journalName(ID + '\n', 'source')).toThrow();
    } finally { h.close(); otherDevice.close(); otherPerson.close(); }
  });

  it('round-trips an exact context-bound sealed index and keeps empty-index sequence/highwater', () => {
    const h = harness();
    try {
      const index = h.codec.captureIndex({ ...h.codec.emptyIndex(), sequence: 8, highWater: 1800000000,
        entries: [{ id: ID, role: 'source' }, { id: '22'.repeat(16), role: 'target' }] });
      const sealed = h.codec.sealIndex(index), opened = h.codec.openIndex(sealed);
      expect(opened).toEqual(index); expect(Object.isFrozen(opened.entries[0])).toBe(true);
      expect(sealed.startsWith('m1:')).toBe(true); expect(sealed).not.toContain(person);
      const empty = { ...index, entries: [] }; expect(h.codec.openIndex(h.codec.sealIndex(empty))).toEqual(empty);
      const wrong = harness(() => {}, f.devices.dadPhone);
      try { expect(() => wrong.codec.openIndex(sealed)).toThrow(); } finally { wrong.close(); }
    } finally { h.close(); }
  });

  it('rejects duplicate/unsorted index IDs, unsafe counters, unknown schemas and excess occurrences', () => {
    const h = harness();
    try {
      const empty = h.codec.emptyIndex();
      for (const patch of [{ v: 2 }, { sequence: -1 }, { highWater: NaN }, { extra: true },
        { entries: [{ id: ID, role: 'source' }, { id: ID, role: 'target' }] },
        { entries: [{ id: '22'.repeat(16), role: 'source' }, { id: ID, role: 'source' }] }]) {
        expect(() => h.codec.captureIndex({ ...empty, ...patch })).toThrow();
      }
      expect(() => h.codec.captureIndex({ ...empty, entries: Array(65).fill({ id: ID, role: 'source' }) })).toThrow(expect.objectContaining({ reason: 'scope-too-large' }));
      const canonical = JSON.stringify(empty);
      expect(() => h.codec.openIndex(h.vault.seal(DEVICE_SETUP_INDEX_META_NAME, ' ' + canonical))).toThrow();
      expect(() => h.codec.openIndex(h.vault.seal(DEVICE_SETUP_INDEX_META_NAME, canonical.replace('"v":1', '"v":1,"v":1')))).toThrow();
    } finally { h.close(); }
  });

  it('captures index data without invoking accessors and cannot revive a retired naming/code key', () => {
    let active = true; const h = harness(() => { if (!active) throw Error('retired revision'); });
    try {
      const getter = vi.fn(() => 0), input = { ...h.codec.emptyIndex() };
      Object.defineProperty(input, 'sequence', { enumerable: true, get: getter });
      expect(() => h.codec.captureIndex(input)).toThrow(); expect(getter).not.toHaveBeenCalled();
      active = false; expect(() => h.codec.journalName(ID, 'source')).toThrow('retired revision');
      active = true; expect(() => h.codec.code(1, new Uint8Array(16))).toThrow();
    } finally { h.close(); }
  });

  it('seals bounded byte chunks across UTF8 boundaries, verifies the full digest and clears only owned buffers', () => {
    const h = harness(), text = 'a' + '🦉'.repeat(30000), bytes = utf8(text), original = bytes.slice();
    try {
      const proof = h.codec.prepareProof(ID, 'source', 'chain', REVISION, bytes), chunks: Uint8Array[] = [];
      expect(proof.digest).toBe(createHash('sha256').update(bytes).digest('hex')); expect(proof.chunks).toBe(3);
      for (let index = 0; index < proof.chunks; index++) {
        const piece = bytes.subarray(index * DEVICE_SETUP_PROOF_CHUNK_BYTES, Math.min(bytes.length, (index + 1) * DEVICE_SETUP_PROOF_CHUNK_BYTES));
        const encoded = h.codec.sealChunk(ID, 'source', proof, index, piece);
        expect(encoded.sealed.length).toBeLessThanOrEqual(DEVICE_SETUP_ENTRY_MAX_SEALED_CHARS);
        expect(utf8(h.vault.open(encoded.name, encoded.sealed)).length).toBeLessThanOrEqual(DEVICE_SETUP_ENTRY_MAX_BYTES);
        chunks.push(h.codec.openChunk(ID, 'source', proof, index, encoded.sealed));
      }
      const joined = h.codec.joinProof(proof, chunks); expect(fromUtf8(joined)).toBe(text); expect(bytes).toEqual(original);
      h.scope.cancel(); expect(joined.every(byte => byte === 0)).toBe(true); expect(chunks.every(chunk => chunk.every(byte => byte === 0))).toBe(true);
      expect(bytes).toEqual(original);
    } finally { h.close(); }
  });

  it('refuses swapped chunks, malformed offsets/counts and noncanonical base64 padding bits', () => {
    const h = harness(), bytes = Uint8Array.of(97);
    try {
      const proof = h.codec.prepareProof(ID, 'target', 'hello', REVISION, bytes), built = h.codec.sealChunk(ID, 'target', proof, 0, bytes);
      const parsed = JSON.parse(h.vault.open(built.name, built.sealed));
      for (const patch of [{ offset: 1 }, { count: 2 }, { index: 1 }, { data: 'YR==' }, { role: 'source' }, { extra: true }]) {
        const sealed = h.vault.seal(built.name, JSON.stringify({ ...parsed, ...patch }));
        expect(() => h.codec.openChunk(ID, 'target', proof, 0, sealed)).toThrow();
      }
      expect(() => h.codec.openChunk(ID, 'source', proof, 0, built.sealed)).toThrow();
      expect(() => h.codec.openChunk('22'.repeat(16), 'target', proof, 0, built.sealed)).toThrow();
    } finally { h.close(); }
  });

  it('refuses a favorable subset, reordered equal-size chunks and a conflicting whole-proof digest', () => {
    const h = harness(), bytes = new Uint8Array(96000); bytes.fill(8, 48000);
    try {
      const proof = h.codec.prepareProof(ID, 'source', 'ordinary-proof', REVISION, bytes), parts = [bytes.slice(0, 48000), bytes.slice(48000)];
      expect(() => h.codec.joinProof(proof, parts.slice(0, 1))).toThrow();
      expect(() => h.codec.joinProof(proof, [...parts].reverse())).toThrow();
      expect(() => h.codec.joinProof({ ...proof, digest: 'ff'.repeat(32) }, parts)).toThrow();
      expect(parts[1]!.every(byte => byte === 8)).toBe(true);
    } finally { h.close(); }
  });

  it('captures exact journal storage context, unique sorted proof slots and owned JSON without calling state getters', () => {
    const h = harness();
    try {
      const chain = h.codec.prepareProof(ID, 'source', 'chain', REVISION, Uint8Array.of(1)), hello = { ...chain, slot: 'hello' as const };
      const input = { v: 1, purpose: 'same-person-adult-device-setup', person, device: device.pubkey, ceremony: ID, role: 'source',
        proofs: [chain, hello], state: { phase: 'issued', sequence: 1 } };
      const journal = h.codec.captureJournal(ID, 'source', input), sealed = h.codec.sealJournal(ID, 'source', journal);
      input.state.sequence = 2; expect(journal.state.sequence).toBe(1); expect(Object.isFrozen(journal.state)).toBe(true);
      expect(h.codec.openJournal(ID, 'source', sealed)).toEqual(journal);
      for (const patch of [{ extra: true }, { role: 'target' }, { device: f.devices.dadPhone.pubkey }, { proofs: [chain, chain] },
        { proofs: [hello, chain] }, { state: [] }, { proofs: Array(8).fill(chain) }]) {
        expect(() => h.codec.captureJournal(ID, 'source', { ...input, ...patch })).toThrow();
      }
      const getter = vi.fn(() => 'bound'); Object.defineProperty(input.state, 'phase', { enumerable: true, get: getter });
      expect(() => h.codec.captureJournal(ID, 'source', input)).toThrow(); expect(getter).not.toHaveBeenCalled();
      expect(() => h.codec.openJournal(ID, 'target', sealed)).toThrow();
      const name = h.codec.journalName(ID, 'source'), text = h.vault.open(name, sealed);
      expect(() => h.codec.openJournal(ID, 'source', h.vault.seal(name, ' ' + text))).toThrow();
    } finally { h.close(); }
  });

  it('seals one stable whole proof even when vault callbacks mutate the caller buffer between chunks', () => {
    const h = harness(), bytes = new Uint8Array(96001).fill(9), original = bytes.slice(), seal = h.vault.seal.bind(h.vault);
    try {
      vi.spyOn(h.vault, 'seal').mockImplementation((name, text) => { bytes.fill(1); return seal(name, text); });
      const built = h.codec.sealProof(ID, 'source', 'chain', REVISION, bytes), parts: Uint8Array[] = [];
      for (let index = 0; index < built.proof.chunks; index++) {
        const name = h.codec.proofName(ID, 'source', built.proof, index);
        parts.push(h.codec.openChunk(ID, 'source', built.proof, index, built.meta[name]!));
      }
      expect(h.codec.joinProof(built.proof, parts)).toEqual(original); expect(bytes.every(byte => byte === 1)).toBe(true);
      expect(Object.isFrozen(built.meta)).toBe(true);
    } finally { h.close(); }
  });

  it('bounds stored ciphertext before decryption and fences a vault method getter before dispatch', () => {
    const h = harness(), open = vi.spyOn(h.vault, 'open');
    try {
      expect(() => h.codec.openIndex('x'.repeat(DEVICE_SETUP_ENTRY_MAX_SEALED_CHARS + 1))).toThrow(expect.objectContaining({ reason: 'scope-too-large' }));
      expect(open).not.toHaveBeenCalled(); open.mockRestore();
      const dispatch = vi.fn();
      Object.defineProperty(h.vault, 'open', { get() { h.scope.cancel(); return dispatch; } });
      expect(() => h.codec.openIndex('m1:')).toThrow(); expect(dispatch).not.toHaveBeenCalled();
    } finally { h.close(); }
  });
});
