import { describe, expect, it } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { itemId, snapshotOf } from '../../../../test/fixtures/views';
import { journalPayload } from '../../ai/journal';
import { projectedInput } from './journal-input';

describe('journal request boundaries', () => {
  it('projects one child from a snapshot holding other family members’ writing', () => {
    const family = scenario();
    family.standardFamily();
    const { sam, ada, mum } = family.fx.people;
    for (const [i, member, device, tier, person] of [
      [5, 'sam', 'samPhone', 'own', sam],
      [6, 'ada', 'tabletAda', 'own', ada],
      [7, 'mum', 'mumPhone', 'private', mum],
    ] as const) {
      family.fact(device, member, tier, {
        type: 'project',
        item: itemId(i),
        op: 'create',
        set: { title: member + ' project', owner: person.pubkey, status: 'active', deadline: { kind: 'none' } },
      });
    }
    family.fact('tabletAda', 'ada', 'own', {
      type: 'entry',
      item: itemId(13),
      op: 'create',
      set: { date: '2026-11-30', text: 'Sibling writing', mode: 'write' },
    });
    const access = { person: sam.pubkey, keyAccessRevision: '1', canReadEpoch: () => false };
    const input = projectedInput(snapshotOf(family), sam.pubkey, access, 'p1', 'journal', 'My kite', []);
    expect(input.projects).toEqual([{ id: itemId(5), title: 'sam project' }]);
    const wire = JSON.stringify(journalPayload('log_turn', input, 'reader', false));
    expect(wire).toContain('My kite');
    for (const excluded of ['ada project', 'mum project', 'Sibling writing', sam.pubkey, ada.pubkey, 'first_name'])
      expect(wire).not.toContain(excluded);
  });
});
