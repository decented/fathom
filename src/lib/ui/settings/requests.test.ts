import { describe, expect, it } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { itemId, snapshotOf } from '../../../../test/fixtures/views';
import type { SaveRequest } from '../../core';
import { devices } from '../../views';
import { renameDeviceRequest, settingsItem, styleRequest } from './requests';

// Spec 13 §3, 06 §4: the facts Settings saves, applied to the fixture family and read back.

function world() {
  const s = scenario();
  s.standardFamily();
  const apply = (req: SaveRequest | null, device: 'mumPhone' | 'samPhone', owner: 'mum' | 'sam') => {
    if (req) s.fact(device, owner, req.tierName, req.content);
    return snapshotOf(s);
  };
  return { s, mum: s.fx.people.mum.pubkey, sam: s.fx.people.sam.pubkey, apply };
}

describe('style (spec 13 §3)', () => {
  it('an adult with no settings fact gets a create in their private tier, then edits it', () => {
    const { s, mum, apply } = world();
    expect(settingsItem(snapshotOf(s), mum)).toBeNull();
    const first = styleRequest(snapshotOf(s), mum, 'worklog', () => itemId(7));
    expect(first).toEqual({ vaultOwner: mum, tierName: 'private', content: { type: 'settings', item: itemId(7), op: 'create', set: { style: 'worklog' } } });
    const snap = apply(first, 'mumPhone', 'mum');
    expect(settingsItem(snap, mum)).toBe(itemId(7));
    const next = styleRequest(snap, mum, 'journal', () => itemId(8));
    expect(next).toEqual({ vaultOwner: mum, tierName: 'private', content: { type: 'settings', item: itemId(7), op: 'edit', set: { style: 'journal' } } });
    expect(styleRequest(snap, mum, 'worklog', () => itemId(9))).toBeNull();
  });

  it("a child's settings sit in their own tier", () => {
    const { s, sam } = world();
    expect(styleRequest(snapshotOf(s), sam, 'captain', () => itemId(3))?.tierName).toBe('own');
  });
});

describe('renaming the device (plan Task 8 hand-off)', () => {
  it("edits the device fact's label in the family tier, and the device list shows it", () => {
    const { s, mum, apply } = world();
    const device = s.fx.devices.mumPhone.pubkey;
    const req = renameDeviceRequest(snapshotOf(s), mum, device, '  Kitchen phone ');
    expect(req).toEqual({ vaultOwner: mum, tierName: 'family', content: { type: 'device', item: expect.any(String), op: 'edit', set: { label: 'Kitchen phone' } } });
    const snap = apply(req, 'mumPhone', 'mum');
    expect(devices(snap, mum).find((d) => d.device === device)?.label).toBe('Kitchen phone');
    expect(renameDeviceRequest(snap, mum, device, 'Kitchen phone')).toBeNull();
  });

  it('refuses an empty or over-long label', () => {
    const { s, mum } = world();
    const device = s.fx.devices.mumPhone.pubkey;
    expect(renameDeviceRequest(snapshotOf(s), mum, device, '   ')).toBeNull();
    expect(renameDeviceRequest(snapshotOf(s), mum, device, 'x'.repeat(65))).toBeNull();
  });
});
