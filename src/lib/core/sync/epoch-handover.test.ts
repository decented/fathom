import { describe, expect, it } from 'vitest';
import { newDeviceKey } from '../events/fact-event';
import { createMetaVault } from '../keys/meta-seal';
import { OpeningScope } from '../opening';
import { insecureSeededRng } from '../ports';
import { memoryStore } from '../store/memory';
import { readDeliveredEpochs } from './epoch-delivered';
import { epochHandoverRecords } from './epoch-handover';

// Ruling F7 (read25 changes 2 and 4): a hand-over record's name is an HMAC of its content under this device's naming key; it holds up to 256 epoch ids, and its
// value bound admits that. This module is new with the change, so on the source before it these tests fail at import, not for their own reasons.

const TIER = 'aa'.repeat(16);
function setup(seed: string) {
  const rng = insecureSeededRng(seed), device = newDeviceKey(rng), recipient = newDeviceKey(rng).pubkey, vault = createMetaVault(rng.bytes(32), rng), store = memoryStore();
  return { rng, device, recipient, vault, store };
}
/** `n` epoch ids of the longest form (`e` and nine digits), in epoch order. */
const longest = (n: number) => Array.from({ length: n }, (_, i) => `e${999_999_000 + i}-ab12cd34`);

describe('hand-over records (ruling F7)', () => {
  it('a record of 256 epoch ids of the longest form seals within its bound and is read back by the delivered-epochs read', async () => {
    const { device, recipient, vault, store } = setup('f7-handover-256');
    const records = epochHandoverRecords({ device, vault });
    try {
      await store.commit({ meta: records.seal(recipient, [{ tierId: TIER, epochs: longest(256) }]) });
    } finally { records.wipe(); }
    const scope = new OpeningScope();
    try {
      const read = await readDeliveredEpochs({ store, vault, device, scope, check: () => {} });
      expect([...(read.get(TIER)?.get(recipient) ?? [])].sort()).toEqual(longest(256).sort());
    } finally { scope.cancel(); }
  });

  it('more than 256 epoch ids in one record are refused when sealing', () => {
    const { device, recipient, vault } = setup('f7-handover-257');
    const records = epochHandoverRecords({ device, vault });
    try { expect(() => records.seal(recipient, [{ tierId: TIER, epochs: longest(257) }])).toThrow(); } finally { records.wipe(); }
  });

  it('the name is an HMAC of the content: the same content names the same record, other epochs or another device\'s key another name, and a value moved to another name does not open', () => {
    const { rng, device, recipient, vault } = setup('f7-handover-name');
    const records = epochHandoverRecords({ device, vault });
    try {
      const one = records.seal(recipient, [{ tierId: TIER, epochs: ['e1-ab12cd34', 'e2-ab12cd34'] }]);
      const again = records.seal(recipient, [{ tierId: TIER, epochs: ['e2-ab12cd34', 'e1-ab12cd34'] }]);
      expect(Object.keys(again)).toEqual(Object.keys(one));
      const more = records.seal(recipient, [{ tierId: TIER, epochs: ['e1-ab12cd34', 'e2-ab12cd34', 'e3-ab12cd34'] }]);
      expect(Object.keys(more)).not.toEqual(Object.keys(one));
      const [name, value] = Object.entries(one)[0]!;
      expect(name).toMatch(/^epoch-handover:p1:[0-9a-f]{64}$/);
      expect(records.open(name, value)).toEqual({ sourceDevice: device.pubkey, tierId: TIER, recipientDevice: recipient, epochs: ['e1-ab12cd34', 'e2-ab12cd34'] });
      expect(() => records.open(Object.keys(more)[0]!, value)).toThrow();
      const other = epochHandoverRecords({ device: newDeviceKey(rng), vault });
      try { expect(Object.keys(other.seal(recipient, [{ tierId: TIER, epochs: ['e1-ab12cd34', 'e2-ab12cd34'] }]))).not.toEqual(Object.keys(one)); } finally { other.wipe(); }
    } finally { records.wipe(); }
  });
});
