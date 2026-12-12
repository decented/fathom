import { describe, expect, it } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { itemId, snapshotOf } from '../../../../test/fixtures/views';
import { childAssignment } from './child-models';
import { childRoute, modelSettings } from './model-access';
import { budgetAvailable } from './model-budget';
import type { Choice } from '../../ai/models';
import { childPolicy } from '../../ai/child-policy';

describe('guardian-managed model assignments', () => {
  it('shares one encrypted account across features and removes the copied credential after the last feature is off', () => {
    const s = scenario();
    s.standardFamily();
    const mum = s.fx.people.mum.pubkey,
      sam = s.fx.people.sam.pubkey;
    const service = {
      kind: 'lan',
      provider: 'custom',
      endpoint: 'https://' + [192, 168, 1, 44].join('.') + '/v1',
      token: 'local-account',
    } as const;
    s.fact('mumPhone', 'mum', 'private', {
      type: 'connection',
      op: 'create',
      item: itemId(25),
      set: { label: 'Home', service },
    });
    const snap = () => snapshotOf(s),
      account = modelSettings(snap(), mum).accounts[0]!;
    const primary: Choice = {
      kind: service.kind,
      provider: service.provider,
      endpoint: service.endpoint,
      model: 'questions',
      via: 'direct',
      connection: account.id,
    };
    function apply(requests: ReturnType<typeof childAssignment>) {
      for (const r of requests) s.fact('mumPhone', 'sam', 'own', r.content);
    }
    expect(modelSettings(snap(), sam, 'log_turn').selection).toBeNull();
    apply(childAssignment(snap(), mum, sam, 'log_turn', { primary }, account));
    const first = modelSettings(snap(), sam, 'log_turn').selection!.primary;
    expect(first.connection).not.toBe(account.id);
    apply(childAssignment(snap(), mum, sam, 'entry_wrap', { primary: { ...primary, model: 'summariser' } }, account));
    expect(modelSettings(snap(), sam, 'entry_wrap').selection!.primary.connection).toBe(first.connection);
    expect(modelSettings(snap(), sam, 'log_turn').accounts).toHaveLength(1);
    apply(childAssignment(snap(), mum, sam, 'log_turn', null));
    expect(modelSettings(snap(), sam, 'entry_wrap').accounts).toHaveLength(1);
    apply(childAssignment(snap(), mum, sam, 'entry_wrap', null));
    expect(childPolicy(snap(), sam)?.enabled).toBe(false);
    apply(childAssignment(snap(), mum, sam, 'log_turn', { primary }, account));
    expect(modelSettings(snap(), sam, 'log_turn').selection!.primary.connection).not.toBe(first.connection);
    expect(modelSettings(snap(), sam, 'event_read').selection).toBeNull();
    expect(() => childAssignment(snap(), sam, sam, 'log_turn', null)).toThrow();
  });
  it('applies both router and processor restrictions at the child’s age', () => {
    const choice: Choice = {
      kind: 'cloud',
      provider: 'huggingface',
      model: 'test',
      connection: itemId(7),
      endpoint: 'https://reader.example',
      via: 'deepinfra',
    };
    expect(childRoute(choice, '2014-10', '2027-09-30')).toBe(false);
    expect(childRoute(choice, '2014-10', '2027-10-01')).toBe(true);
    expect(childRoute({ ...choice, via: 'auto' }, '2014-10', '2027-10-01')).toBe(false);
    expect(childRoute({ ...choice, provider: 'custom', via: 'direct' }, '2014-10', '2027-10-01')).toBe(false);
  });
  it('combines usage from different child devices for the current local date', () => {
    const s = scenario();
    s.standardFamily();
    const sam = s.fx.people.sam.pubkey;
    s.fact('mumPhone', 'sam', 'own', {
      type: 'child.policy',
      op: 'create',
      item: itemId(45),
      set: { ai_enabled: true, budget_tokens: 8 },
    });
    s.fact('samPhone', 'sam', 'own', {
      type: 'settings',
      op: 'create',
      item: itemId(46),
      set: {
        style: 'captain',
        ['ai_usage_' + s.fx.devices.samPhone.pubkey]: { day: '2026-11-30', tokens: 3 },
        ['ai_usage_' + s.fx.devices.tabletSam.pubkey]: { day: '2026-11-30', tokens: 5 },
      },
    });
    expect(budgetAvailable(snapshotOf(s), sam, '2026-11-30')).toBe(false);
    expect(budgetAvailable(snapshotOf(s), sam, '2026-12-01')).toBe(true);
  });
});
