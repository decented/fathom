import { setImmediate } from 'node:timers/promises';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { scenario } from '../../../test/fixtures/scenario';
import { fromHex, utf8 } from '../core/bytes';
import { epochIndexName, epochKeyName, rootKeyName, storeRoot } from '../core/keys/keyring';
import { epochId, rootFingerprint } from '../core/keys/vault';
import { rebuild, type Snapshot } from '../core/pipeline/rebuild';
import { memoryKeyStore } from '../core/ports';
import { giveEpochKeys, Stop } from './child-profile';

const s = scenario();
let snapshot: Snapshot;
beforeAll(async () => {
  s.standardFamily();
  snapshot = (await rebuild({ removals: [], events: s.events, seedRecords: s.fx.recordEvents, anchor: s.fx.people.mum.pubkey, familyId: s.fx.familyId,
    keys: async () => ({ keyFor: s.fx.keyFor, tierIndex: s.fx.tierIndex }), caches: { verify: new Set(), open: new Map() } }))!;
});
async function until(check: () => boolean) {
  for (let i = 0; i < 1000; i++) { if (check()) return; if (i % 10 === 0) await setImmediate(); else await Promise.resolve(); }
  throw new Error('delivery did not reach the deferred key read');
}
async function keys() {
  const guardian = memoryKeyStore(), child = memoryKeyStore();
  const record = snapshot.records.at(-1)!;
  const vault = record.vaults.find((entry) => entry.pubkey === s.fx.people.sam.pubkey)!;
  const first = s.fx.vaults.sam.root, second = '01'.repeat(32);
  await storeRoot(guardian, vault.vaultId, first);
  await storeRoot(guardian, vault.vaultId, second);
  return { guardian, child, record, vault, first, second };
}

describe('epoch delivery owns partial roots and asynchronous helper continuations', () => {
  it('wipes the first root synchronously while a second root remains blocked, then zeros the late returned root', async () => {
    const k = await keys(), abort = new AbortController();
    const get = k.guardian.get.bind(k.guardian);
    let first!: Uint8Array;
    let release!: (value: Uint8Array) => void;
    k.guardian.get = async (name) => {
      if (name === rootKeyName(k.vault.vaultId, rootFingerprint(k.second))) return new Promise((done) => { release = done; });
      const value = await get(name);
      if (name === rootKeyName(k.vault.vaultId, rootFingerprint(k.first))) first = value!;
      return value;
    };
    const put = vi.spyOn(k.child, 'put');
    const pending = giveEpochKeys(k.guardian, k.child, snapshot, k.record, s.fx.people.sam.pubkey, undefined, true, abort.signal);
    const cancelled = expect(pending).rejects.toBeInstanceOf(Stop);
    await until(() => !!release);
    expect(first).toEqual(fromHex(k.first, 32));
    abort.abort();
    expect(first).toEqual(new Uint8Array(32));
    await cancelled;
    expect(put).not.toHaveBeenCalled();
    const late = fromHex(k.second, 32);
    release(late);
    await until(() => late.every((byte) => byte === 0));
    expect(put).not.toHaveBeenCalled();
  });

  it('also wipes earlier roots when a later root read fails without cancellation', async () => {
    const k = await keys();
    const get = k.guardian.get.bind(k.guardian);
    let first!: Uint8Array;
    k.guardian.get = async (name) => {
      if (name === rootKeyName(k.vault.vaultId, rootFingerprint(k.second))) throw new Error('second root unavailable');
      const value = await get(name);
      if (name === rootKeyName(k.vault.vaultId, rootFingerprint(k.first))) first = value!;
      return value;
    };
    await expect(giveEpochKeys(k.guardian, k.child, snapshot, k.record, s.fx.people.sam.pubkey)).rejects.toThrow('second root unavailable');
    expect(first).toEqual(new Uint8Array(32));
  });

  it('cannot overwrite a newer index after a cancelled old index read rejects Locked', async () => {
    const k = await keys(), abort = new AbortController();
    const tier = k.vault.tiers.own!, index = epochIndexName(tier);
    const originalGet = k.child.get.bind(k.child), originalPut = k.child.put.bind(k.child);
    let reject!: (error: unknown) => void;
    let first = true;
    k.child.get = (name) => name === index && first
      ? (first = false, new Promise((_resolve, fail) => { reject = fail; })) : originalGet(name);
    const put = vi.spyOn(k.child, 'put');
    const pending = giveEpochKeys(k.guardian, k.child, snapshot, k.record, s.fx.people.sam.pubkey, undefined, true, abort.signal);
    const cancelled = expect(pending).rejects.toBeInstanceOf(Stop);
    await until(() => !!reject);
    // Model another owner re-opening the same cached child store after cancellation.
    abort.abort(); await cancelled;
    const writes = put.mock.calls.length;
    const replacement = utf8('["e99-12345678"]');
    await originalPut(index, replacement);
    reject(Object.assign(new Error('old lock epoch'), { name: 'Locked' }));
    for (let i = 0; i < 50; i++) await Promise.resolve();
    expect(put).toHaveBeenCalledTimes(writes);
    expect(await originalGet(index)).toEqual(replacement);
  });

  it('delivers valid epochs normally, preserves stored keys and wipes the helper put copies', async () => {
    const k = await keys();
    const put = vi.spyOn(k.child, 'put');
    expect(await giveEpochKeys(k.guardian, k.child, snapshot, k.record, s.fx.people.sam.pubkey)).toContain(k.vault.tiers.own!);
    const ep = epochId(1, k.first), key = await k.child.get(epochKeyName(k.vault.tiers.own!, ep));
    expect(key?.some((byte) => byte !== 0)).toBe(true);
    expect(put.mock.calls.every(([, bytes]) => bytes.every((byte) => byte === 0))).toBe(true);
  });

  it('keeps an actual provider input intact after logical cancel, then wipes it and prevents late indexing', async () => {
    const k = await keys(), abort = new AbortController(), tier = k.vault.tiers.own!, epoch = epochId(1, k.first);
    const actual = k.child.put.bind(k.child); let held: Uint8Array | undefined, release!: () => void;
    const blocked = new Promise<void>(done => { release = done; }), names: string[] = [];
    k.child.put = async (name, value) => { names.push(name); held = value; await blocked; await actual(name, value); };
    const pending = giveEpochKeys(k.guardian, k.child, snapshot, k.record, s.fx.people.sam.pubkey, undefined, true, abort.signal);
    const cancelled = expect(pending).rejects.toBeInstanceOf(Stop);
    await until(() => held !== undefined); const original = held!.slice();
    try { abort.abort(); await cancelled; expect(held).toEqual(original); expect(names).toEqual([epochKeyName(tier, epoch)]); }
    finally { release(); }
    await until(() => held!.every(byte => byte === 0));
    for (let i = 0; i < 50; i++) await Promise.resolve();
    expect(names).toEqual([epochKeyName(tier, epoch)]); expect(await k.child.get(epochKeyName(tier, epoch))).toEqual(original);
    expect(await k.child.get(epochIndexName(tier))).toBeNull(); original.fill(0);
  });

  it('does no key reads or writes for a pre-cancelled delivery', async () => {
    const k = await keys(), abort = new AbortController();
    const get = vi.spyOn(k.guardian, 'get'), put = vi.spyOn(k.child, 'put');
    abort.abort();
    await expect(giveEpochKeys(k.guardian, k.child, snapshot, k.record, s.fx.people.sam.pubkey, undefined, true, abort.signal)).rejects.toBeInstanceOf(Stop);
    expect(get).not.toHaveBeenCalled(); expect(put).not.toHaveBeenCalled();
  });
});
