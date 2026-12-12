import { describe, expect, it } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { newDeviceKey } from '../events/fact-event';
import { buildLedger } from '../model/ledger';
import { buildModel } from '../model/model';
import { itemKey } from '../model/context';
import { insecureSeededRng } from '../ports';
import { deviceItemId, EXACT_SHAPE_TYPES, type FieldVault, validateFactFields } from './fields';
import type { FactContent } from './content';

// `device.session` (02 §1, 06 §4): the public half of a device's signing session key, in the adult's `private` tier, written only by that device.

const DEV = 'aa'.repeat(32), KEY = 'bb'.repeat(32), ADULT: FieldVault = { owner: 'cc'.repeat(32), child: false };
const content = (set: Record<string, unknown>, op: 'create' | 'edit' = 'create', item = deviceItemId(DEV)): FactContent => ({ v: 1, l: '1', type: 'device.session', item, op, set } as FactContent);

describe('the shape of device.session', () => {
  it('is exact: 64 lowercase hex, nothing else, on the item of a device', () => {
    expect(EXACT_SHAPE_TYPES.has('device.session')).toBe(true);
    expect(validateFactFields(content({ session: KEY }), ADULT, 1_700_000_000)).toBe(true);
    expect(validateFactFields(content({ session: KEY }, 'edit'), ADULT, 1_700_000_000)).toBe(true);
    for (const set of [{}, { session: 'BB'.repeat(32) }, { session: 'bb' }, { session: 7 }, { session: null }, { session: KEY, later: 1 }]) expect(validateFactFields(content(set), ADULT, 1_700_000_000), JSON.stringify(set)).toBe(false);
  });
});

describe('who may say what a device\'s session key is', () => {
  const laptop = newDeviceKey(insecureSeededRng('device-session-laptop'));
  const world = () => { const s = scenario({ laptop: { key: laptop, owner: 'mum' } }); s.standardFamily(); s.bindChild('mumPhone', laptop); s.batch('mumPhone'); return s; };

  it('the device itself, in its owner\'s private tier', () => {
    const s = world(), phone = s.fx.devices.mumPhone.pubkey, item = deviceItemId(phone);
    const made = s.fact('mumPhone', 'mum', 'private', { type: 'device.session', item, op: 'create', set: { session: KEY } });
    const state = buildModel(buildLedger(s.input())).items.get(itemKey(s.fx.people.mum.pubkey, item, 'device.session'))!.result.state!;
    expect(state.factIds).toContain(made.id);
    expect(state.fields['session']).toBe(KEY);
  });

  it('not another device of the same adult, received or written: that would misdirect a removal (02 §1, §4)', () => {
    const s = world(), phone = s.fx.devices.mumPhone.pubkey, item = deviceItemId(phone);
    s.fact('mumPhone', 'mum', 'private', { type: 'device.session', item, op: 'create', set: { session: KEY } });
    const forged = s.fact(laptop, 'mum', 'private', { type: 'device.session', item, op: 'edit', set: { session: 'dd'.repeat(32) } });
    const state = buildModel(buildLedger(s.input())).items.get(itemKey(s.fx.people.mum.pubkey, item, 'device.session'))!.result.state!;
    expect(state.factIds).not.toContain(forged.id);
    expect(state.fields['session']).toBe(KEY);
  });

  it('not in the family tier, which children\'s devices read', () => {
    const s = world(), phone = s.fx.devices.mumPhone.pubkey, item = deviceItemId(phone);
    const made = s.fact('mumPhone', 'mum', 'family', { type: 'device.session', item, op: 'create', set: { session: KEY } });
    const state = buildModel(buildLedger(s.input())).items.get(itemKey(s.fx.people.mum.pubkey, item, 'device.session'))?.result.state;
    expect(state?.factIds ?? []).not.toContain(made.id);
  });

  it('not on a child\'s vault at all: a child has no private tier', () => {
    const s = world(), item = deviceItemId(s.fx.devices.tabletSam.pubkey);
    const made = s.fact('tabletSam', 'sam', 'own', { type: 'device.session', item, op: 'create', set: { session: KEY } });
    const state = buildModel(buildLedger(s.input())).items.get(itemKey(s.fx.people.sam.pubkey, item, 'device.session'))?.result.state;
    expect(state?.factIds ?? []).not.toContain(made.id);
  });
});
