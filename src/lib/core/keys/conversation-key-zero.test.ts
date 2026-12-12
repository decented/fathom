import { describe, expect, it, vi } from 'vitest';
import { newDeviceKey } from '../events/fact-event';
import { fixedClock, insecureSeededRng, memoryKeyStore } from '../ports';
import { memoryStore } from '../store/memory';
import { buildMetaLock, openMetaVault } from './meta-seal';
import { buildDevicesHello, buildRootHello, buildRootLock } from './root-lock';
import { newId, newRoot } from './vault';

// Review G1-04, spec 15 §3-§4: every NIP-44 conversation key these builders derive (the static device-identity secret, and the wrap's one-time one) is zeroed
// once used. Each key `getConversationKey` hands out is kept, so the test can look at it afterwards.
const seen = vi.hoisted(() => ({ keys: [] as Uint8Array[] }));
vi.mock('nostr-tools/nip44', async (orig) => {
  const m = await orig<typeof import('nostr-tools/nip44')>();
  const getConversationKey = (a: Uint8Array, b: string): Uint8Array => { const k = m.getConversationKey(a, b); seen.keys.push(k); return k; };
  return { ...m, getConversationKey, v2: { ...m.v2, utils: { ...m.v2.utils, getConversationKey } } };
});

const rng = insecureSeededRng('conversation-key-zero'), clock = fixedClock(1_800_000_000);
const device = newDeviceKey(rng), person = newDeviceKey(rng).pubkey;
const isZero = (b: Uint8Array): boolean => b.every((x) => x === 0);
const check = (run: () => unknown, count: number): void => {
  seen.keys.length = 0;
  run();
  expect(seen.keys.length).toBe(count);
  for (const k of seen.keys) expect(isZero(k)).toBe(true);
};

describe('conversation keys are zeroed once used (review G1-04)', () => {
  it('a root lock, a root hello and a devices hello: the device-identity key and the wrap key', () => {
    check(() => buildRootLock({ device, recipient: person, vaultId: newId(rng), root: newRoot(rng), rng, clock }), 2);
    check(() => buildRootHello({ device, recipient: person, vaultId: newId(rng), rootFp: 'ab'.repeat(32), n: 2, rng, clock }), 2);
    check(() => buildDevicesHello({ device, recipient: person, member: person, add: newDeviceKey(rng).pubkey, rng, clock }), 2);
  });
  it('a meta lock, built and then checked when the vault opens', async () => {
    check(() => buildMetaLock({ device, person, key: rng.bytes(32), rng }), 1);
    const keyStore = memoryKeyStore(), store = memoryStore();
    await openMetaVault({ keyStore, store, rng, create: true, device, person });
    seen.keys.length = 0;
    // Opened again, the stored lock is checked (lockHolds), not rebuilt.
    await openMetaVault({ keyStore, store, rng, create: true, device, person });
    expect(seen.keys.length).toBe(1);
    for (const k of seen.keys) expect(isZero(k)).toBe(true);
  });
});
