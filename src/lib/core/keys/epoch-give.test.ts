import { describe, expect, it } from 'vitest';
import { fromHex, utf8 } from '../bytes';
import { memoryKeyStore } from '../ports';
import { epochBringersName, readBringers } from './epoch-bringers';
import { epochSetName } from './epoch-set';
import { giveSetUpKeys } from './epoch-give';
import { ownKeysName, readOwnKeys } from './epoch-own';
import { epochKeyName } from './keyring';

// Keys a guardian's device gives at a set-up, or to a child's profile on the same device (spec 04 §5).

const TIER = 'ab'.repeat(16), KEY = 'aa'.repeat(32), OTHER = 'bb'.repeat(32), HOST = 'c1'.repeat(32), REMOTE = 'c2'.repeat(32);
const keys = (...epochs: string[]): Map<string, Uint8Array> => new Map(epochs.map((epoch) => [epoch, fromHex(KEY, 32)]));
const setOf = (epochs: Record<string, string>): Uint8Array => utf8(JSON.stringify({ v: 1, epochs, receipts: {} }));

describe('keys given at a set-up', () => {
  it('are stored with who gave them, and giving them again writes nothing', async () => {
    const inner = memoryKeyStore(), names: string[] = [], store = { ...inner, get: (name: string) => inner.get(name), delete: (name: string) => inner.delete(name), put: (name: string, value: Uint8Array) => { names.push(name); return inner.put(name, value); } };
    await giveSetUpKeys(store as never, TIER, keys('e1-00000001'), HOST);
    // Who gave a key is known before the key is there.
    expect(names[0]).toBe(epochBringersName(TIER));
    expect(readBringers(await inner.get(epochBringersName(TIER))).from['e1-00000001']).toMatchObject({ devices: [HOST], setUp: true });
    names.length = 0; await giveSetUpKeys(store as never, TIER, keys('e1-00000001'), HOST); expect(names).not.toContain(epochBringersName(TIER));
  });
  it('take the place of a different one delivered for the same epoch, and leave the others', async () => {
    const store = memoryKeyStore();
    await store.put(epochSetName(TIER), setOf({ 'e1-00000001': OTHER, 'e2-00000001': OTHER, 'e3-00000001': KEY }));
    await giveSetUpKeys(store, TIER, keys('e1-00000001', 'e3-00000001'), HOST);
    expect((JSON.parse(new TextDecoder().decode((await store.get(epochSetName(TIER)))!)) as { epochs: object }).epochs).toEqual({ 'e2-00000001': OTHER, 'e3-00000001': KEY });
    expect(await store.get(epochKeyName(TIER, 'e1-00000001'))).toEqual(fromHex(KEY, 32));
    // The one that went stays for what this device wrote itself.
    expect(readOwnKeys(await store.get(ownKeysName(TIER)))).toEqual([['e1-00000001', OTHER]]);
    const only = memoryKeyStore(); await only.put(epochSetName(TIER), setOf({ 'e1-00000001': OTHER })); await giveSetUpKeys(only, TIER, keys('e1-00000001'), REMOTE);
    expect(await only.get(epochSetName(TIER))).toBeNull();
  });
});
