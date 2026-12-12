import { describe, expect, it } from 'vitest';
import { newDeviceKey } from '../events/fact-event';
import { insecureSeededRng, memoryKeyStore } from '../ports';
import { memoryStore } from '../store/memory';
import { isSealedMetaName, MetaSealError, metaKeyName, openMetaVault } from './meta-seal';

// Ruling F7 (read25 change 6, test 9): the hand-over records' namespace is registered with the reserved-name classifier and the lost-key guard, as the
// `epoch-fanout:` namespaces are (spec 05 line 105). The namespace is written as its literal here, so these tests run against the source before the change.

const NAME = 'epoch-handover:p1:' + 'ab'.repeat(32);

describe('the hand-over records\' namespace in the meta classifier and the lost-key guard (ruling F7)', () => {
  it('9: with only hand-over records present (no fan-out evidence), a lost meta key is not replaced', async () => {
    const rng = insecureSeededRng('f7-meta-9'), keyStore = memoryKeyStore(), store = memoryStore();
    await store.commit({ meta: { [NAME]: 'm1:' + 'A'.repeat(40) } });
    await expect(openMetaVault({ keyStore, store, rng, create: true, device: newDeviceKey(rng), person: 'not-a-pubkey' })).rejects.toThrow(MetaSealError);
    expect(await keyStore.get(metaKeyName)).toBeNull();
  });

  it('the namespace is reserved: a record name `p1:<64 lowercase hex>` is a sealed name, and every other name under the prefix is refused', () => {
    expect(isSealedMetaName(NAME)).toBe(true);
    for (const bad of ['epoch-handover:i1:' + 'ab'.repeat(32), 'epoch-handover:p1:' + 'AB'.repeat(32), 'epoch-handover:p1:' + 'ab'.repeat(31), 'epoch-handover:', 'epoch-handover:p2:' + 'ab'.repeat(32)]) {
      expect(() => isSealedMetaName(bad), bad).toThrow(MetaSealError);
    }
  });
});
