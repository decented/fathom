import { describe, expect, it } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { itemId, snapshotOf } from '../../../../test/fixtures/views';
import type { Choice } from '../../ai/models';
import { aiConfigured } from './ai-configured';
import { childAssignment } from './child-models';
import { modelSettings } from './model-access';

// Spec 14 §10: the mode-1 sentence carries the AI exception exactly when this profile can use a connection, its own or, for a child, one a guardian assigned.
describe('whether a profile can use an AI connection', () => {
  // A home-network service: the child's age rules bar hosted services, and the connection is still one the child can use once assigned.
  const service = { kind: 'lan', provider: 'custom', endpoint: 'https://' + [192, 168, 1, 44].join('.') + '/v1', token: 'fixture-token' } as const;

  it('is false with no snapshot and with no connection', () => {
    expect(aiConfigured(null, 'anyone')).toBe(false);
    const s = scenario();
    s.standardFamily();
    for (const who of [s.fx.people.mum, s.fx.people.dad, s.fx.people.sam]) expect(aiConfigured(snapshotOf(s), who.pubkey)).toBe(false);
  });

  it('is true for the guardian who holds one, and for nobody else until a guardian assigns it to the child', () => {
    const s = scenario();
    s.standardFamily();
    const mum = s.fx.people.mum.pubkey, dad = s.fx.people.dad.pubkey, sam = s.fx.people.sam.pubkey;
    s.fact('mumPhone', 'mum', 'private', { type: 'connection', op: 'create', item: itemId(25), set: { label: 'Home', service } });
    expect(aiConfigured(snapshotOf(s), mum)).toBe(true);
    expect(aiConfigured(snapshotOf(s), dad)).toBe(false);
    expect(aiConfigured(snapshotOf(s), sam)).toBe(false);

    const account = modelSettings(snapshotOf(s), mum).accounts[0]!;
    const primary: Choice = { kind: service.kind, provider: service.provider, endpoint: service.endpoint, model: 'questions', via: 'direct', connection: account.id };
    for (const r of childAssignment(snapshotOf(s), mum, sam, 'log_turn', { primary }, account)) s.fact('mumPhone', 'sam', 'own', r.content);
    expect(aiConfigured(snapshotOf(s), sam)).toBe(true);
    for (const r of childAssignment(snapshotOf(s), mum, sam, 'log_turn', null)) s.fact('mumPhone', 'sam', 'own', r.content);
    expect(aiConfigured(snapshotOf(s), sam)).toBe(false);
  });
});
