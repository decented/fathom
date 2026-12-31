import { describe, expect, it } from 'vitest';
import { listDevices, scenario } from '../../../../test/fixtures/scenario';
import { deviceItemId } from '../facts/fields';
import { deviceRootRecipients } from '../keys/device-root';
import { buildLedger } from '../model/ledger';
import type { Snapshot } from '../pipeline/rebuild';
import { removalNamedDevices, signerOnlyDevices } from './signer-only';
import { type DeviceKey, newDeviceKey } from '../events/fact-event';
import { insecureSeededRng } from '../ports';
import { buildModel } from '../model/model';
import { itemKey } from '../model/context';
import { parseFamilyRecord } from '../family/record';

/** The family's writing with its record as it stands now, with every device listed since (04 §5: roots go only from and to devices the record lists). */
const input = (s: ReturnType<typeof scenario>) => ({ ...s.input(), records: s.fx.recordEvents.map((e) => parseFamilyRecord(e)!) });

// A guardian's signer-only profile (02 §3, M4 task 10): the `signer_only` marker on its `device` fact keeps root and epoch deliveries away from it.
describe('signer-only devices', () => {
  it('a device whose device fact carries signer_only: true in an accepted version is left out of device root deliveries', () => {
    const s = scenario(); s.standardFamily();
    // As another device of Dad's would compute it (`self` is not Dad's phone), one that the record lists, as only such a device sends roots (04 §5).
    const other = 'ee'.repeat(32); listDevices(s, 'dad', { pubkey: other } as DeviceKey);
    const before = buildLedger(input(s));
    expect(signerOnlyDevices(before).size).toBe(0);
    const snap = (ledger: typeof before) => ({ ledger }) as unknown as Snapshot;
    expect(deviceRootRecipients(snap(before), s.fx.people.dad.pubkey, other, []).map((r) => r.device)).toEqual([s.fx.devices.dadPhone.pubkey]);
    s.fact('dadPhone', 'dad', 'family', { type: 'device', item: deviceItemId(s.fx.devices.dadPhone.pubkey), op: 'edit', set: { signer_only: true } });
    const after = buildLedger(input(s));
    expect([...signerOnlyDevices(after)]).toEqual([s.fx.devices.dadPhone.pubkey]);
    expect(deviceRootRecipients(snap(after), s.fx.people.dad.pubkey, other, [])).toEqual([]);
  });

  it('only the marked device itself may set the marker: another device\'s marker, even a device of the same guardian\'s, is refused and counts for none', () => {
    const laptop = newDeviceKey(insecureSeededRng('signer-only-laptop'));
    const s = scenario({ laptop: { key: laptop, owner: 'mum' } }); s.standardFamily();
    s.bindChild('mumPhone', laptop); s.batch('mumPhone'); listDevices(s, 'mum', laptop);
    const phone = s.fx.devices.mumPhone.pubkey, item = deviceItemId(phone);
    // A compromised laptop marks Mum's phone signer-only, to cut it off from every root and epoch delivery.
    const forged = s.fact(laptop, 'mum', 'family', { type: 'device', item, op: 'edit', set: { signer_only: true } });
    const ledger = buildLedger(input(s)), model = buildModel(ledger);
    expect(signerOnlyDevices(ledger).size).toBe(0);
    const state = model.items.get(itemKey(s.fx.people.mum.pubkey, item, 'device'))!.result.state!;
    expect(state.factIds).not.toContain(forged.id);
    expect(state.fields['signer_only']).toBeUndefined();
    expect(deviceRootRecipients({ ledger } as unknown as Snapshot, s.fx.people.mum.pubkey, laptop.pubkey, []).map((r) => r.device)).toEqual([phone]);
    // The phone's own marker counts.
    s.fact('mumPhone', 'mum', 'family', { type: 'device', item, op: 'edit', set: { signer_only: true } });
    expect([...signerOnlyDevices(buildLedger(input(s)))]).toEqual([phone]);
  });

  it('refuses the marker on a device fact in a child\'s vault (a child\'s device is never signer-only)', () => {
    const s = scenario(); s.standardFamily();
    const marked = s.fact('mumPhone', 'sam', 'own', { type: 'device', item: deviceItemId(s.fx.devices.samPhone.pubkey), op: 'edit', set: { signer_only: true } });
    const ledger = buildLedger(input(s)), model = buildModel(ledger);
    // The fold refuses the version: the device's state never carries the marker, and no device counts as signer-only.
    const state = model.items.get(itemKey(s.fx.people.sam.pubkey, deviceItemId(s.fx.devices.samPhone.pubkey), 'device'))!.result.state!;
    expect(state.factIds).not.toContain(marked.id);
    expect(state.fields['signer_only']).toBeUndefined();
    expect(signerOnlyDevices(ledger).size).toBe(0);
    expect(ledger.devices.get(s.fx.devices.samPhone.pubkey)?.person).toBe(s.fx.people.sam.pubkey);
  });
});

// Withholding follows the removal's standing (04 §6, 02 §4): a pending or in-effect removal names its device; a void one names nothing.
describe('removal-named devices', () => {
  const thief = newDeviceKey(insecureSeededRng('signer-only-thief'));
  const snap = (ledger: ReturnType<typeof buildLedger>) => ({ ledger }) as unknown as Snapshot;
  const other = 'ee'.repeat(32);

  it('a thief device\'s removal of the owner\'s phone withholds while pending and in effect, and stops once the thief is identity-removed (rule 2)', () => {
    const s = scenario({ thief: { key: thief, owner: 'mum' } }); s.standardFamily(); listDevices(s, 'mum', { pubkey: other } as DeviceKey);
    const phone = s.fx.devices.mumPhone.pubkey, mum = s.fx.people.mum.pubkey;
    // The thief was bound by Mum's phone (within the cut it later sets), and its batches are signed by Mum's live signer.
    s.bindChild('mumPhone', thief);
    const { cut: phoneCut } = s.closeBy('mumPhone', 'mumPhone');
    s.removeByDevice(thief, 'mumPhone', phoneCut);
    // Pending: accepted, not yet batched.
    const pending = buildLedger(input(s));
    expect(pending.devices.get(phone)?.cut).toBeNull();
    expect(removalNamedDevices(pending).has(phone)).toBe(true);
    expect(deviceRootRecipients(snap(pending), mum, other, []).map((r) => r.device)).not.toContain(phone);
    // In effect: batched, so the phone is cut.
    const { cut: thiefCut } = s.closeBy(thief, thief);
    const effect = buildLedger(input(s));
    expect(effect.devices.get(phone)?.cut).toBe(phoneCut);
    expect(removalNamedDevices(effect).has(phone)).toBe(true);
    // Mum's identity removes the thief at its last batch: the thief's removal stays an accepted, batched fact, but rule 2 voids it.
    s.removeByIdentity('mumPhone', thief, 'mum', thiefCut);
    const after = buildLedger(input(s));
    expect(after.devices.get(phone)?.cut).toBeNull();
    expect(after.devices.get(thief.pubkey)?.cut).toBe(thiefCut);
    const thiefRemoval = [...after.facts.values()].find((f) => f.author === thief.pubkey && f.content.item === deviceItemId(phone))!;
    expect(after.status.get(thiefRemoval.id)?.kind).toBe('accepted');
    expect(thiefRemoval.batchN).not.toBeNull();
    expect(removalNamedDevices(after).has(phone)).toBe(false);
    expect(removalNamedDevices(after).has(thief.pubkey)).toBe(true);
    // Roots (and epochs, through the same set) reach the owner's phone again.
    expect(deviceRootRecipients(snap(after), mum, other, []).map((r) => r.device)).toEqual([phone]);
  });

  it('a device removal void under rule 5 (it would unbind its own author) names nothing once batched', () => {
    const s = scenario(); s.standardFamily();
    // Sam's phone was bound by Mum's phone: Mum's phone removing itself at cut 0 would drop that binding fact, but it is self-bound, so rule 5 voids it.
    const phone = s.fx.devices.mumPhone.pubkey;
    s.removeByDevice('mumPhone', 'mumPhone', '0');
    expect(removalNamedDevices(buildLedger(input(s))).has(phone)).toBe(true);
    s.batch('mumPhone');
    const after = buildLedger(input(s));
    expect(after.devices.get(phone)?.cut).toBeNull();
    expect(removalNamedDevices(after).has(phone)).toBe(false);
  });
});

