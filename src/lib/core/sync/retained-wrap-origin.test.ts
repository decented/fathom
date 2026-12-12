import { afterEach, describe, expect, it, vi } from 'vitest';
import * as hashes from '@noble/hashes/hkdf.js';
import { prepareWrapOriginFixture } from '../../../../test/fixtures/wrap-origin';
import { createMetaVault, metaKeyName } from '../keys/meta-seal';
import { insecureSeededRng } from '../ports';
import { parseWire } from '../events/wire';
import { recordFanoutProofName } from './record-fanout-evidence';
import { retainedRecordNamingKey } from './retained-origin-scope';
import { OpeningScope } from '../opening';
import { createEpochRetryEvidence } from './epoch-fanout-evidence';
import { readRetainedEpochOrigin } from './retained-epoch-origin';
import { readRetainedWrapOrigin } from './retained-wrap-origin';
vi.mock('@noble/hashes/hkdf.js', { spy: true });
const actualHashes = await vi.importActual<typeof hashes>('@noble/hashes/hkdf.js');
const cleanups: (() => Promise<void>)[] = [];
function gate() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; }
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanups.splice(0)) await close(); });
async function harness(count = 1, proof = 1) { const h = await prepareWrapOriginFixture({ count, proof }); cleanups.push(() => h.close()); return h; }

describe('retained epoch and combined local origin without publication', () => {
  it('authenticates actual Core-created epoch wire and original proof-containing history chunk', async () => {
    const h = await harness(65, 65), vault = await h.vault();
    try {
      const result = await readRetainedEpochOrigin({ store: h.store, vault, device: h.device, check() {} }, await h.held());
      expect(result).toMatchObject({ kind: 'local-epoch-origin', wrapId: h.epochRow.id, wire: h.epochRow.wire });
      expect(result?.tuple.epochs).toHaveLength(64); expect(result?.tuple.epochs[0]).toMatch(/^e65-/);
    } finally { vault.wipe(); }
  });
  it.each(['record', 'epoch'] as const)('classifies actual %s creation under its original purpose', async purpose => {
    const h = await harness(), vault = await h.vault(), row = purpose === 'record' ? h.recordRows[0]! : h.epochRow;
    try {
      expect(await readRetainedWrapOrigin({ store: h.store, vault, device: h.device, check() {} }, await h.held(row))).toMatchObject({
        kind: 'local-wrap-origin', purpose: purpose === 'record' ? 'family-record' : 'owner-family-epochs', origin: { wrapId: row.id, wire: row.wire },
      });
    } finally { vault.wipe(); }
  });
  it.each([['record', ''], ['record', 'planted bytes'], ['epoch', ''], ['epoch', 'planted bytes']] as const)('refuses %s with a second present purpose, including %s', async (purpose, value) => {
    const h = await harness(), vault = await h.vault(), scope = new OpeningScope(), row = purpose === 'record' ? h.recordRows[0]! : h.epochRow;
    try {
      const name = purpose === 'record' ? createEpochRetryEvidence({ device: h.device, vault, scope, check() {} }).proofName(row.id)
        : recordFanoutProofName(retainedRecordNamingKey(h.device, scope, () => {}), row.id);
      await h.store.commit({ meta: { [name]: value } }); const open = vi.spyOn(vault, 'open');
      await expect(readRetainedWrapOrigin({ store: h.store, vault, device: h.device, check() {} }, await h.held(row))).rejects.toThrow();
      expect(open).not.toHaveBeenCalled();
    } finally { scope.cancel(); vault.wipe(); }
  });

  it('refuses two otherwise valid local proofs rather than selecting one purpose', async () => {
    const h = await harness(), scope = new OpeningScope(), vault = await h.vault();
    const sealer = createMetaVault(await h.keys.get(metaKeyName), insecureSeededRng('explicit contradictory fixture metadata'));
    try {
      const proof = (await h.opened('epoch-fanout:p1:'))[0]!, tuple = proof.value.tuple;
      const row = h.recordRows.find(row => (parseWire(row.wire) as { tags: string[][] }).tags[0]![1] === h.s.fx.devices.dadPhone.pubkey)!;
      const evidence = createEpochRetryEvidence({ device: h.device, vault: sealer, scope, check() {} });
      // Deliberate privileged sealer misuse, not a claim that Core created epoch payload in this record wire.
      const sealed = evidence.sealCreated(tuple as Parameters<typeof evidence.sealCreated>[0], row.wire);
      await h.store.commit({ meta: sealed.meta }); const open = vi.spyOn(vault, 'open');
      await expect(readRetainedWrapOrigin({ store: h.store, vault, device: h.device, check() {} }, await h.held(row))).rejects.toThrow();
      expect(open).not.toHaveBeenCalled();
    } finally { scope.cancel(); vault.wipe(); sealer.wipe(); }
  });
  it.each(['record', 'epoch'] as const)('owns %s ciphertext cache without entropy, writes or publication eligibility', async purpose => {
    const h = await harness(), vault = await h.vault(), row = purpose === 'record' ? h.recordRows[0]! : h.epochRow;
    const before = await h.store.readAll(), entropy = vi.spyOn(h.rng, 'bytes'), commit = vi.spyOn(h.store, 'commit'), put = vi.spyOn(h.keys, 'put'), seal = vi.spyOn(vault, 'seal'), names: string[] = [];
    const store = { meta: async (name: string) => { names.push(name); return h.store.meta(name); } };
    try {
      const result = await readRetainedWrapOrigin({ store, vault, device: h.device, check() {} }, await h.held(row));
      expect(result).toMatchObject({ kind: 'local-wrap-origin', origin: { wrapId: row.id, wire: row.wire } });
      expect(Object.isFrozen(result)).toBe(true); expect(Object.isFrozen(result?.origin)).toBe(true);
      expect(names).toHaveLength(3); expect(new Set(names).size).toBe(3);
      expect(entropy).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled(); expect(put).not.toHaveBeenCalled(); expect(seal).not.toHaveBeenCalled();
      expect(await h.store.readAll()).toEqual(before);
      expect((await h.core.outbox().read()).rows.filter(item => item.row.type === 'event' && before.events.some(row => row.id === item.row.ref && row.kind === 1059)).every(item => item.source.kind === 'blocked')).toBe(true);
    } finally { vault.wipe(); }
  });
  it('returns unknown for absent proofs without decrypting or guessing purpose from wire', async () => {
    const h = await harness(), vault = await h.vault(), meta = vi.fn(async (_name: string) => null), open = vi.spyOn(vault, 'open');
    try { expect(await readRetainedWrapOrigin({ store: { meta }, vault, device: h.device, check() {} }, await h.held())).toBeNull(); expect(meta).toHaveBeenCalledTimes(2); expect(open).not.toHaveBeenCalled(); }
    finally { vault.wipe(); }
  });
  it('refuses an actual epoch proof with planted plaintext intent and proof', async () => {
    const h = await harness(), vault = await h.vault(), all = await h.opened('epoch-fanout:');
    await h.store.commit({ meta: Object.fromEntries(all.map(item => [item.name, JSON.stringify(item.value)])) });
    try { await expect(readRetainedEpochOrigin({ store: h.store, vault, device: h.device, check() {} }, await h.held())).rejects.toThrow(); }
    finally { vault.wipe(); }
  });
  it('refuses a missing epoch intent behind an actual sealed proof', async () => {
    const h = await harness(), vault = await h.vault(), intent = (await h.opened('epoch-fanout:i1:'))[0]!;
    await h.store.commit({ meta: { [intent.name]: null } });
    try { await expect(readRetainedWrapOrigin({ store: h.store, vault, device: h.device, check() {} }, await h.held())).rejects.toThrow(); }
    finally { vault.wipe(); }
  });
  it.each(['outer', 'head', 'source', 'recipient'] as const)('checks %s EVENT barriers while keeping equal-hex BLOB separate', async field => {
    const h = await harness(), vault = await h.vault(), proof = (await h.opened('epoch-fanout:p1:'))[0]!;
    const tuple = proof.value.tuple as { head: string; sourceBinding: string; recipientBinding: string };
    const id = field === 'outer' ? h.epochRow.id : field === 'head' ? tuple.head : field === 'source' ? tuple.sourceBinding : tuple.recipientBinding;
    const held = await h.held(), blob = { type: 'blob' as const, id, author: null, c: null, at: 1800000000 };
    try {
      expect(await readRetainedWrapOrigin({ store: h.store, vault, device: h.device, check() {} }, { ...held, barriers: [blob] })).toMatchObject({ kind: 'local-wrap-origin', purpose: 'owner-family-epochs' });
      await expect(readRetainedWrapOrigin({ store: h.store, vault, device: h.device, check() {} }, { ...held, barriers: [{ ...blob, type: 'event' }] })).rejects.toThrow();
    } finally { vault.wipe(); }
  });
  it('captures one row and source device before metadata callbacks can retarget them', async () => {
    const h = await harness(), vault = await h.vault(), row = { ...h.epochRow }, source = h.device.pubkey, device = { pubkey: source, secretKey: h.device.secretKey.slice() }, original = device.secretKey;
    const store = { meta: async (name: string) => { row.id = h.recordRows[0]!.id; row.wire = h.recordRows[0]!.wire; device.pubkey = h.s.fx.devices.dadPhone.pubkey; device.secretKey = h.s.fx.devices.dadPhone.secretKey.slice(); return h.store.meta(name); } };
    try {
      const result = await readRetainedWrapOrigin({ store, vault, device, check() {} }, await h.held(row)).then(value => ({ kind: 'fulfilled', value }), error => ({ kind: 'rejected', error: error as unknown }));
      expect(result).toMatchObject({ kind: 'fulfilled', value: { purpose: 'owner-family-epochs', origin: { wrapId: h.epochRow.id, wire: h.epochRow.wire, tuple: { sourceDevice: source } } } });
    }
    finally { original.fill(0); device.secretKey.fill(0); vault.wipe(); }
  });
  it.each([1, 2, 3])('wipes admitted keys immediately and owns actual provider retirement at metadata stage%s', async stage => {
    const h = await harness(), vault = await h.vault(), abort = new AbortController(), entered = gate(), release = gate(), providerDone = gate(), derived: Uint8Array[] = [];
    vi.spyOn(hashes, 'hkdf').mockImplementation((...args) => { const value = actualHashes.hkdf(...args); derived.push(value); return value; });
    let count = 0, settled = false;
    const store = { meta: async (name: string) => { count++; if (count === stage) { entered.resolve(); await release.promise; const value = await h.store.meta(name); providerDone.resolve(); return value; } return h.store.meta(name); } };
    const outcome = readRetainedWrapOrigin({ store, vault, device: h.device, signal: abort.signal, check() {} }, await h.held()).then(value => { settled = true; return { value, error: null }; }, error => { settled = true; return { value: null, error }; });
    try {
      await entered.promise; expect(derived.length).toBeGreaterThan(0); expect(derived.every(key => key.some(byte => byte !== 0))).toBe(true);
      abort.abort(); expect(derived.every(key => key.every(byte => byte === 0))).toBe(true); expect(h.device.secretKey.some(byte => byte !== 0)).toBe(true);
      await new Promise<void>(resolve => setImmediate(resolve)); expect(settled).toBe(false); expect(count).toBe(stage);
    } finally { release.resolve(); await providerDone.promise; await outcome; vault.wipe(); }
    expect((await outcome).error).toHaveProperty('name', 'AbortError'); expect(count).toBe(stage);
  });

  it('refuses already cancelled combined work before metadata lookup or vault opening', async () => {
    const h = await harness(), vault = await h.vault(), abort = new AbortController(); abort.abort();
    const meta = vi.spyOn(h.store, 'meta'), open = vi.spyOn(vault, 'open');
    try { await expect(readRetainedWrapOrigin({ store: h.store, vault, device: h.device, signal: abort.signal, check() {} }, await h.held())).rejects.toHaveProperty('name', 'AbortError'); expect(meta).not.toHaveBeenCalled(); expect(open).not.toHaveBeenCalled(); }
    finally { vault.wipe(); }
  });
  it('fences a metadata method getter that cancels before the provider body', async () => {
    const h = await harness(), vault = await h.vault(), abort = new AbortController(), body = vi.fn(async (_name: string) => null);
    const store = { get meta() { abort.abort(); return body; } };
    try { await expect(readRetainedWrapOrigin({ store, vault, device: h.device, signal: abort.signal, check() {} }, await h.held())).rejects.toHaveProperty('name', 'AbortError'); expect(body).not.toHaveBeenCalled(); }
    finally { vault.wipe(); }
  });
  it.each([0, undefined])('preserves an actual falsy metadata rejection %# as rejection', async reason => {
    const h = await harness(), vault = await h.vault(), store = { meta: async (_name: string): Promise<string | null> => { throw reason; } };
    try {
      const result = await readRetainedWrapOrigin({ store, vault, device: h.device, check() {} }, await h.held()).then(value => ({ kind: 'fulfilled', value }), error => ({ kind: 'rejected', reason: error as unknown }));
      expect(result).toEqual({ kind: 'rejected', reason });
    } finally { vault.wipe(); }
  });
});
