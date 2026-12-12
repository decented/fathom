import { describe, expect, it } from 'vitest';
import { scenario } from '../../../test/fixtures/scenario';
import { deviceItemId } from '../core';
import { snapshotOf } from '../../../test/fixtures/views';
import { sessionFactToWrite } from './session-fact';

const KEY = 'bb'.repeat(32), OTHER = 'dd'.repeat(32);

describe('reconciling device.session (spec 02 §1, one rule)', () => {
  it('writes when bound and live and the fold differs; nothing when it agrees', () => {
    const s = scenario(); s.standardFamily(); s.batch('mumPhone');
    const person = s.fx.people.mum.pubkey, device = s.fx.devices.mumPhone.pubkey, item = deviceItemId(device);
    expect(sessionFactToWrite(snapshotOf(s), person, device, KEY)).toEqual({ vaultOwner: person, tierName: 'private', content: { type: 'device.session', item, op: 'create', set: { session: KEY } } });
    s.fact('mumPhone', 'mum', 'private', { type: 'device.session', item, op: 'create', set: { session: KEY } });
    expect(sessionFactToWrite(snapshotOf(s), person, device, KEY)).toBeNull();
    expect(sessionFactToWrite(snapshotOf(s), person, device, OTHER)).toEqual({ vaultOwner: person, tierName: 'private', content: { type: 'device.session', item, op: 'edit', set: { session: OTHER } } });
  });

  it('nothing for a device not bound to this person', () => {
    const s = scenario(); s.standardFamily(); s.batch('mumPhone');
    expect(sessionFactToWrite(snapshotOf(s), s.fx.people.dad.pubkey, s.fx.devices.mumPhone.pubkey, KEY)).toBeNull();
    expect(sessionFactToWrite(snapshotOf(s), s.fx.people.mum.pubkey, 'ee'.repeat(32), KEY)).toBeNull();
  });
});
