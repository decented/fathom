import * as hashes from '@noble/hashes/hmac.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeSigner } from '../../../../test/fake-signer';
import { makeFixtureFamily } from '../../../../test/fixtures/family';
import { toHex } from '../bytes';
import { contentsFromStore, openExport, writeExport } from '../export/export';
import { wireJson } from '../events/wire';
import { createMetaVault, metaKeyName, RECORD_FANOUT_INTENT_META_PREFIX } from '../keys/meta-seal';
import { epochId, rootFingerprint, tierKey } from '../keys/vault';
import { OpeningScope } from '../opening';
import { fixedClock, insecureSeededRng, memoryKeyStore } from '../ports';
import { memoryStore } from '../store/memory';
import { META, outboxKeyOf, type DeletedRow, type EventRow, type OutboxRow } from '../store/store';
import { captureEpochRetryTuple, createEpochRetryEvidence, EPOCH_RETRY_MAX_BYTES, type EpochRetryTuple } from './epoch-fanout-evidence';
import type { SourceEpochInventory } from './epoch-fanout-inventory';
import { buildEpochWrap } from './epoch-wrap';
import { wireDigest } from './record-wrap';

vi.mock('@noble/hashes/hmac.js', { spy: true });
const actualHashes = await vi.importActual<typeof hashes>('@noble/hashes/hmac.js');
const cleanups: (() => void)[] = [];
afterEach(() => { vi.resetAllMocks(); vi.restoreAllMocks(); for (const cleanup of cleanups.splice(0)) cleanup(); });

function harness(count = 65) {
  const f = makeFixtureFamily(), source = f.devices.mumPhone, recipient = f.devices.dadPhone, v = f.vaults.mum, proofEpoch = epochId(count, v.root);
  const keys = new Map(Array.from({ length: count }, (_, i) => { const epoch = epochId(i + 1, v.root); return [epoch, tierKey(v.root, epoch, v.tiers.family!)] as const; }));
  const rest = [...keys.keys()].filter(epoch => epoch !== proofEpoch), chunks: string[][] = [];
  for (let offset = 0; offset < rest.length || !chunks.length; offset += 63) chunks.push([proofEpoch, ...rest.slice(offset, offset + 63)]);
  const inventory: SourceEpochInventory = { plan: { familyId: f.familyId, head: f.record.eventId, person: v.owner, device: source.pubkey, vault: v.vaultId,
    tier: v.tiers.family!, binding: 'ab'.repeat(32), proofEpoch, tierClass: 'family', owner: v.owner, tierName: 'family', readers: null, bindingTier: v.tiers.family!, bindingEpoch: proofEpoch, metadata: { config: null, currentRoot: rootFingerprint(v.root), epochs: [...keys.keys()], roots: [rootFingerprint(v.root)], removed: [] }, roots: [rootFingerprint(v.root)] },
    currentEpoch: proofEpoch, keys, chunks, digest: 'cd'.repeat(32), left: 0, lacking: 0 };
  const target = { person: f.people.dad.pubkey, device: recipient.pubkey, binding: 'ef'.repeat(32) }, scope = new OpeningScope();
  const tuple = captureEpochRetryTuple(inventory, target, 0), nonceRng = insecureSeededRng('epoch-metadata-nonces'), key = insecureSeededRng('epoch-meta-key').bytes(32);
  const vault = createMetaVault(key, nonceRng), args = { device: source, vault, scope, check: () => {} }, evidence = createEpochRetryEvidence(args);
  const built = buildEpochWrap({ inventory, chunkIndex: 0, device: source, recipient: target.device, recipientBinding: target.binding,
    rng: insecureSeededRng('epoch-provenance-wire'), clock: fixedClock(1800000000), scope, check: () => {} });
  const sealed = evidence.sealCreated(tuple, built.wire);
  const row: EventRow = { id: built.event.id, wire: built.wire, kind: 1059, author: built.event.pubkey, authored: false, imported: false, v: null, c: null, storedAt: 1800000000 };
  const queue: OutboxRow = { id: outboxKeyOf({ type: 'event', ref: row.id }), type: 'event', ref: row.id, relays: {}, createdAt: 1800000000 };
  const input = { intent: sealed.meta[sealed.intentName]!, proof: sealed.meta[sealed.proofName]!, row: row as EventRow | undefined, queue: queue as OutboxRow | undefined, barriers: [] as DeletedRow[] };
  cleanups.push(() => { scope.cancel(); vault.wipe(); for (const bytes of keys.values()) bytes.fill(0); source.secretKey.fill(0); recipient.secretKey.fill(0); });
  return { f, source, recipient, inventory, target, scope, tuple, vault, key, nonceRng, args, evidence, built, sealed, row, queue, input,
    verify: (basis = tuple) => evidence.verifyExisting(basis, input) };
}
const refusal = (run: () => unknown) => expect(run).toThrow();

describe('private protected epoch retry provenance', () => {
  it('owns frozen exact chunk descriptions and seals only fixed-schema local intent/proof without raw keys', () => {
    const h = harness(), intent = h.evidence.openIntent(h.sealed.intentName, h.input.intent), proof = h.evidence.openProof(h.sealed.proofName, h.input.proof);
    expect(Object.isFrozen(h.tuple)).toBe(true); expect(Object.isFrozen(h.tuple.epochs)).toBe(true);
    expect(h.tuple.epochs).toEqual(h.inventory.chunks[0]); expect(h.tuple.epochs[0]).toBe(epochId(65, h.f.vaults.mum.root));
    expect(h.sealed.intentName).toMatch(/^epoch-fanout:i1:[0-9a-f]{64}$/); expect(h.sealed.proofName).toMatch(/^epoch-fanout:p1:[0-9a-f]{64}$/);
    expect(intent).toEqual({ v: 1, tuple: h.tuple, wrapId: h.row.id, proofName: h.sealed.proofName });
    expect(proof).toEqual({ v: 1, stage: 'staged-no-dispatch', tuple: h.tuple, wrapId: h.row.id, wireDigest: wireDigest(h.row.wire), intentName: h.sealed.intentName });
    for (const [name, value] of Object.entries(h.sealed.meta)) {
      expect(value.startsWith('m1:')).toBe(true); expect(value).not.toContain(h.tuple.familyId); expect(name).not.toContain(h.tuple.tierId);
      const plain = h.vault.open(name, value); expect(new TextEncoder().encode(plain).length).toBeLessThan(EPOCH_RETRY_MAX_BYTES);
      expect(plain).not.toContain(h.f.vaults.mum.root); for (const bytes of h.inventory.keys.values()) expect(plain).not.toContain(toHex(bytes));
    }
    (h.inventory.chunks[0] as string[])[0] = epochId(1, h.f.vaults.mum.root);
    expect(h.tuple.epochs[0]).toBe(epochId(65, h.f.vaults.mum.root));
  });

  it('resumes the identical canonical stored wire without randomness, sealing, writes or metadata changes', async () => {
    const h = harness(), store = memoryStore();
    await store.commit({ events: { put: [h.row] }, outbox: { put: [h.queue] }, meta: h.sealed.meta });
    const nonce = vi.spyOn(h.nonceRng, 'bytes'), seal = vi.spyOn(h.vault, 'seal'), commit = vi.spyOn(store, 'commit');
    const result = h.evidence.verifyExisting(h.tuple, { ...h.input, intent: (await store.meta(h.sealed.intentName))!, proof: (await store.meta(h.sealed.proofName))!,
      row: (await store.events())[0], queue: (await store.outbox())[0] });
    expect(result.wire).toBe(h.built.wire); expect(wireJson(result.event)).toBe(h.built.wire);
    expect(nonce).not.toHaveBeenCalled(); expect(seal).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled();
    expect(await store.meta(h.sealed.intentName)).toBe(h.input.intent); await store.close();
  });

  it('reproduces names after cold re-creation, ignores dictionary order and separates another device and record fanout purpose', () => {
    const h = harness(), other = createEpochRetryEvidence({ ...h.args, device: h.recipient }), reopened = createEpochRetryEvidence(h.args);
    const reversed = Object.fromEntries(Object.entries(h.tuple).reverse()) as unknown as EpochRetryTuple;
    expect(reopened.intentName(reversed)).toBe(h.sealed.intentName); expect(reopened.proofName(h.row.id)).toBe(h.sealed.proofName);
    expect(other.proofName(h.row.id)).not.toBe(h.sealed.proofName);
    refusal(() => other.openProof(h.sealed.proofName, h.input.proof));
    const recordName = RECORD_FANOUT_INTENT_META_PREFIX + h.sealed.intentName.slice(-64);
    refusal(() => h.evidence.openIntent(recordName, h.vault.seal(recordName, h.vault.open(h.sealed.intentName, h.input.intent))));
  });

  it.each(['familyId', 'head', 'sourcePerson', 'sourceBinding', 'recipientPerson', 'recipientDevice', 'recipientBinding', 'vaultId', 'tierId', 'inventoryDigest', 'chunkIndex', 'epochs'] as const)('binds the exact %s retry basis rather than reusing an earlier scope', field => {
    const h = harness(), changed = structuredClone(h.tuple);
    if (field === 'chunkIndex') changed.chunkIndex = 1;
    else if (field === 'epochs') changed.epochs = changed.epochs.slice(0, -1);
    else changed[field] = field === 'familyId' || field === 'vaultId' || field === 'tierId' ? '12'.repeat(16) : '12'.repeat(32);
    expect(h.evidence.intentName(changed)).not.toBe(h.sealed.intentName); refusal(() => h.verify(changed));
    expect(h.evidence.openIntent(h.sealed.intentName, h.input.intent).tuple).toEqual(h.tuple);
  });

  it.each(['plain-intent', 'plain-proof', 'swapped', 'missing-intent', 'missing-proof', 'extra-intent-field', 'bad-version', 'wrong-stage', 'wrong-proof-link', 'wrong-intent-link', 'wrong-wire-digest', 'wrong-wrap-id', 'wrong-purpose'] as const)('refuses corrupt or unsealed retry evidence (%s)', fault => {
    const h = harness(), intent = JSON.parse(h.vault.open(h.sealed.intentName, h.input.intent)), proof = JSON.parse(h.vault.open(h.sealed.proofName, h.input.proof));
    if (fault === 'extra-intent-field') intent.extra = true;
    if (fault === 'bad-version') intent.v = 2;
    if (fault === 'wrong-stage') proof.stage = 'published';
    if (fault === 'wrong-proof-link') intent.proofName = h.sealed.proofName.slice(0, -64) + '00'.repeat(32);
    if (fault === 'wrong-intent-link') proof.intentName = h.sealed.intentName.slice(0, -64) + '00'.repeat(32);
    if (fault === 'wrong-wire-digest') proof.wireDigest = '00'.repeat(32);
    if (fault === 'wrong-wrap-id') proof.wrapId = '00'.repeat(32);
    if (fault === 'wrong-purpose') proof.tuple.purpose = 'family-record';
    h.input.intent = h.vault.seal(h.sealed.intentName, JSON.stringify(intent)); h.input.proof = h.vault.seal(h.sealed.proofName, JSON.stringify(proof));
    if (fault === 'plain-intent') h.input.intent = JSON.stringify(intent);
    if (fault === 'plain-proof') h.input.proof = JSON.stringify(proof);
    if (fault === 'swapped') [h.input.intent, h.input.proof] = [h.input.proof, h.input.intent];
    if (fault === 'missing-intent') h.input.intent = null as unknown as string;
    if (fault === 'missing-proof') h.input.proof = null as unknown as string;
    refusal(() => h.verify());
  });

  it.each(['familyId', 'head', 'sourcePerson', 'sourceBinding', 'recipientPerson', 'recipientDevice', 'recipientBinding', 'vaultId', 'tierId', 'inventoryDigest', 'epochs', 'wrapId', 'wireDigest'] as const)('rejects a trailing newline in exact identifier %s even when a dollar-anchored regex would match', field => {
    const h = harness(), proof = JSON.parse(h.vault.open(h.sealed.proofName, h.input.proof));
    if (field === 'epochs') proof.tuple.epochs[0] += '\n';
    else if (field === 'wrapId' || field === 'wireDigest') proof[field] += '\n';
    else proof.tuple[field] += '\n';
    if (field === 'wrapId') refusal(() => h.evidence.proofName(proof.wrapId));
    else if (field !== 'wireDigest') refusal(() => h.evidence.intentName(proof.tuple));
    h.input.proof = h.vault.seal(h.sealed.proofName, JSON.stringify(proof));
    refusal(() => h.evidence.openProof(h.sealed.proofName, h.input.proof)); refusal(() => h.verify());
  });

  it.each(['same-person', 'same-device', 'identity-device', 'foreign-source', 'sparse', 'duplicate', 'unsorted', 'too-many', 'negative-chunk', 'sixth-chunk', 'unsafe-chunk'] as const)('refuses malformed private retry descriptions before MAC/sealing (%s)', fault => {
    const h = harness(), value = structuredClone(h.tuple);
    if (fault === 'same-person') value.recipientPerson = value.sourcePerson;
    if (fault === 'same-device') value.recipientDevice = value.sourceDevice;
    if (fault === 'identity-device') value.recipientDevice = value.sourcePerson;
    if (fault === 'foreign-source') value.sourceDevice = h.f.devices.samPhone.pubkey;
    if (fault === 'sparse') delete (value.epochs as string[])[1];
    if (fault === 'duplicate') value.epochs = [value.epochs[0]!, value.epochs[0]!];
    if (fault === 'unsorted') value.epochs = [value.epochs[0]!, value.epochs[2]!, value.epochs[1]!];
    if (fault === 'too-many') value.epochs = [...value.epochs, epochId(999, h.f.vaults.mum.root)];
    if (fault === 'negative-chunk') value.chunkIndex = -1;
    if (fault === 'sixth-chunk') value.chunkIndex = 5;
    if (fault === 'unsafe-chunk') value.chunkIndex = NaN;
    const hash = vi.spyOn(hashes, 'hmac').mockClear(), seal = vi.spyOn(h.vault, 'seal');
    refusal(() => h.evidence.intentName(value)); expect(hash).not.toHaveBeenCalled(); expect(seal).not.toHaveBeenCalled();
  });

  it.each(['imported', 'malformed-imported', 'authored', 'wrong-kind', 'wrong-author', 'wrong-tier', 'wrong-counter', 'missing-row', 'missing-queue', 'blob-queue', 'untyped-queue', 'wrong-ref', 'invalid-receipt'] as const)('refuses incompatible actual retained row/queue state (%s)', fault => {
    const h = harness();
    if (fault === 'imported') h.row.imported = true;
    if (fault === 'malformed-imported') h.row.imported = 'unexpected' as unknown as boolean;
    if (fault === 'authored') h.row.authored = true;
    if (fault === 'wrong-kind') h.row.kind = 4462;
    if (fault === 'wrong-author') h.row.author = h.source.pubkey;
    if (fault === 'wrong-tier') h.row.v = h.tuple.tierId;
    if (fault === 'wrong-counter') h.row.c = 1;
    if (fault === 'missing-row') h.input.row = undefined;
    if (fault === 'missing-queue') h.input.queue = undefined;
    if (fault === 'blob-queue') { h.queue.type = 'blob'; h.queue.id = outboxKeyOf(h.queue); }
    if (fault === 'untyped-queue') h.queue.id = h.row.id;
    if (fault === 'wrong-ref') h.queue.ref = '00'.repeat(32);
    if (fault === 'invalid-receipt') h.queue.relays['wss://relay.example'] = { state: 'ok', attempts: -1, nextAt: null };
    refusal(() => h.verify());
    // A retained row still addresses its proof even if its claimed kind is damaged; the owner must inspect it first.
    expect(h.evidence.openProof(h.evidence.proofName(h.row.id), h.input.proof).intentName).toBe(h.sealed.intentName);
  });

  it.each(['head', 'sourceBinding', 'recipientBinding', 'wrap'] as const)('honors actual EVENT barriers for %s while an equal BLOB ID remains independent', field => {
    const h = harness(), id = field === 'wrap' ? h.row.id : h.tuple[field];
    const barrier: DeletedRow = { id, type: 'blob', author: null, c: null, at: 1800000000 };
    h.input.barriers = [barrier]; expect(h.verify().wire).toBe(h.built.wire);
    barrier.type = 'event'; refusal(() => h.verify());
  });

  it.each(['pretty-wire', 'extra-field', 'bad-signature'] as const)('checks actual canonical wire and signature even with a matching sealed digest (%s)', fault => {
    const h = harness(), event = JSON.parse(h.row.wire);
    h.row.wire = fault === 'pretty-wire' ? JSON.stringify(event, null, 2) : fault === 'extra-field' ? JSON.stringify({ ...event, extra: true }) : JSON.stringify({ ...event, sig: '00'.repeat(64) });
    const proof = JSON.parse(h.vault.open(h.sealed.proofName, h.input.proof)); proof.wireDigest = wireDigest(h.row.wire);
    h.input.proof = h.vault.seal(h.sealed.proofName, JSON.stringify(proof)); refusal(() => h.verify());
  });

  it('owns a row wire before vault callbacks and never returns a later getter value', () => {
    const h = harness(), original = h.row.wire; let reads = 0;
    Object.defineProperty(h.row, 'wire', { get() { return reads++ === 0 ? original : 'changed after verification'; } });
    expect(h.verify().wire).toBe(original); expect(reads).toBe(1);
  });

  it('accepts an exact 8192-byte intent, refuses longer ciphertext before decryption, and bounds plaintext UTF8 before JSON.parse', () => {
    const h = harness(), plain = h.vault.open(h.sealed.intentName, h.input.intent);
    const exact = plain + ' '.repeat(EPOCH_RETRY_MAX_BYTES - new TextEncoder().encode(plain).length);
    h.input.intent = h.vault.seal(h.sealed.intentName, exact); expect(h.verify().wire).toBe(h.built.wire);
    h.input.intent = h.vault.seal(h.sealed.intentName, exact + ' ');
    const open = vi.spyOn(h.vault, 'open'); refusal(() => h.verify()); expect(open).not.toHaveBeenCalled();
    h.input.intent = 'm1:short'; open.mockImplementation(() => JSON.stringify({ value: 'é'.repeat(4096) }));
    const parse = vi.spyOn(JSON, 'parse'); refusal(() => h.verify()); expect(parse).not.toHaveBeenCalled();
  });

  it('owns the derived naming key until scope retirement and clears temporary HMAC material immediately', () => {
    const h = harness(), seen: { key: Uint8Array; message: Uint8Array; digest: Uint8Array }[] = [];
    vi.spyOn(hashes, 'hmac').mockImplementation((hash, key, message) => { const result = actualHashes.hmac(hash, key, message); seen.push({ key, message, digest: result }); return result; });
    h.evidence.intentName(h.tuple); h.evidence.proofName(h.row.id);
    expect(seen.length).toBe(2); expect(seen.every(value => value.key.some(byte => byte !== 0) && value.message.every(byte => byte === 0) && value.digest.every(byte => byte === 0))).toBe(true);
    h.scope.cancel(); expect(seen.every(value => value.key.every(byte => byte === 0))).toBe(true);
    expect(h.source.secretKey.some(byte => byte !== 0)).toBe(true); expect(() => h.verify()).toThrow(expect.objectContaining({ name: 'AbortError' }));
  });

  it.each(['open-getter', 'open-call', 'seal-getter', 'seal-call'] as const)('stops at cancellation during meta-vault %s', fault => {
    const h = harness(), method = fault.startsWith('open') ? 'open' : 'seal', original = h.vault[method].bind(h.vault), invoked = vi.fn(original);
    if (fault.endsWith('getter')) Object.defineProperty(h.vault, method, { get() { h.scope.cancel(); return invoked; } });
    else h.vault[method] = (name, text) => { const result = invoked(name, text); h.scope.cancel(); return result; };
    const run = () => method === 'open' ? h.verify() : h.evidence.sealCreated(h.tuple, h.built.wire);
    expect(run).toThrow(expect.objectContaining({ name: 'AbortError' })); expect(invoked).toHaveBeenCalledTimes(fault.endsWith('getter') ? 0 : 1);
  });

  it('latches owner retirement and cannot revive a zeroed naming key after the guard becomes favorable again', () => {
    const h = harness(); let live = false, held: Uint8Array | undefined;
    vi.spyOn(hashes, 'hmac').mockImplementation((hash, key, message) => { held = key; return actualHashes.hmac(hash, key, message); });
    h.evidence.intentName(h.tuple); expect(held?.some(byte => byte !== 0)).toBe(true);
    h.args.check = () => { if (!live) throw Error('owner changed'); };
    expect(() => h.evidence.intentName(h.tuple)).toThrow('owner changed'); expect(held?.every(byte => byte === 0)).toBe(true); live = true;
    refusal(() => h.evidence.intentName(h.tuple));
  });

  it('exports exact outer ciphertext while file/local contents exclude all epoch retry evidence and queues', async () => {
    const h = harness(), store = memoryStore(), keys = memoryKeyStore(); await keys.put(metaKeyName, h.key);
    await store.commit({ events: { put: [h.row] }, meta: { [META.familyId]: h.vault.seal(META.familyId, h.f.familyId), [META.records]: h.vault.seal(META.records, JSON.stringify(h.f.recordEvents.map(wireJson))) } });
    const exporter = { store, keyStore: keys, device: h.source, person: h.f.people.mum.pubkey, record: h.f.record, clock: fixedClock(1800000000), app: 'fathom-test' };
    const localArgs = { store, person: exporter.person, familyId: h.f.familyId, device: h.source.pubkey };
    const before = await writeExport({ ...exporter, rng: insecureSeededRng('epoch-export') }), localBefore = await contentsFromStore(localArgs);
    await store.commit({ outbox: { put: [h.queue] }, meta: { ...h.sealed.meta, 'epoch-fanout:unsupported-future': 'opaque local-only data' } });
    const get = store.meta.bind(store); store.meta = async name => { if (name.startsWith('epoch-fanout:')) throw Error('local provenance must not be read by export'); return get(name); };
    const after = await writeExport({ ...exporter, rng: insecureSeededRng('epoch-export') }), localAfter = await contentsFromStore(localArgs);
    expect(after).toEqual(before); expect(localAfter).toEqual(localBefore);
    const opened = await openExport(after, fakeSigner({ key: h.f.people.mum.key }));
    if (!opened || 'signerError' in opened) throw Error('actual export must open');
    expect(opened.events).toEqual([h.built.wire]); expect(localAfter.events).toEqual([h.built.wire]);
    expect(JSON.stringify(opened)).not.toContain('epoch-fanout:'); expect(JSON.stringify(localAfter)).not.toContain('epoch-fanout:');
    await store.close();
  });
});
