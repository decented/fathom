import { expect, it } from 'vitest';
import { scenario } from '../../../test/fixtures/scenario';
import { type KeptRemoval, signedRemoval } from '../core/bindings/kept-removals';
import { removalNamedDevices, removedHere, removedUnbound } from '../core/bindings/signer-only';
import { buildLedger } from '../core/model/ledger';
import { buildModel } from '../core/model/model';
import { OpeningScope } from '../core/opening';
import type { Snapshot } from '../core/pipeline/rebuild';
import { recordFanoutGuard } from '../core/sync/record-fanout';
import { hasRemovedDevice } from './keys-waiting';
import { pendingRotations } from './tier-rotation';
import { boundDevicesKey } from './wrap-router';

// A device whose binding can't be read here is removed all the same once a kept removal names it (spec 02 §4 "Removed here"), and whatever waits on who is removed hears of it.
const s = scenario(); s.standardFamily(); const { dadPhone, mumPhone } = s.fx.devices, { mum, dad } = s.fx.people;
const removal = signedRemoval(s.fx.signAs('dad', { kind: 4469, created_at: 1800000000, tags: [['p', dadPhone.pubkey], ['cut', '0'], ['app', 'fathom']], content: '' }), dadPhone.pubkey)!;
const view = (removals: readonly KeptRemoval[]): Snapshot => {
  const input = { ...s.input(s.events.filter((e) => e.pubkey !== dadPhone.pubkey)), removals }, records = input.records.map((record) => ({ ...record, storage: { mode: 2 as const, relays: ['wss://relay.example'], media: [] } })), ledger = buildLedger({ ...input, records });
  return { records, ledger, model: buildModel(ledger), highWater: '0' };
};
const before = view([]), after = view([removal]);

it('a removal of a device that nothing here binds is a change for what is held, for the keys line and for the keys still to change', () => {
  expect(after.ledger.record.devices[dad.pubkey]).toContain(dadPhone.pubkey); expect(after.ledger.devices.has(dadPhone.pubkey)).toBe(false);
  expect([before, after].map(({ ledger }) => removedHere(ledger, dadPhone.pubkey))).toEqual([false, true]); expect(removedUnbound(after.ledger)).toEqual([dadPhone.pubkey]);
  expect(boundDevicesKey(after)).not.toEqual(boundDevicesKey(before)); expect([before, after].map(hasRemovedDevice)).toEqual([false, true]);
  const owed = (snapshot: Snapshot) => pendingRotations(snapshot, mum.pubkey, () => true).length; expect(owed(before)).toBe(0); expect(owed(after)).toBeGreaterThan(0);
});

it('it is sent no keys, no roots and no version of the family record, and isn\'t waited for', () => {
  expect([before, after].map(({ ledger }) => removalNamedDevices(ledger).has(dadPhone.pubkey))).toEqual([false, true]);
  const owed = (snapshot: Snapshot) => { const { recipients, listed, waiting } = recordFanoutGuard({ snapshot: () => snapshot, person: mum.pubkey, device: mumPhone, open: () => true, writable: () => true, scope: new OpeningScope() }, snapshot.records.at(-1)!.eventId); return { sent: [...recipients, ...listed].some(({ key }) => key === dadPhone.pubkey), waiting }; };
  expect(owed(before)).toEqual({ sent: true, waiting: 1 }); expect(owed(after)).toEqual({ sent: false, waiting: 0 });
});
