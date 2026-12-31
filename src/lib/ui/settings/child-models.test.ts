import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { itemId, snapshotOf } from '../../../../test/fixtures/views';
import { type SaveManyResult, type SaveRequest } from '../../core';
import { currentRootOf } from '../../app/tier-rotation';
import { canWriteOwn } from './child-vault';
import { childAssignment, copyRemovals, copyUpdates, saveWithCopies } from './child-models';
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

describe('removing or changing a connection that children hold copies of', () => {
  const service = { kind: 'cloud', provider: 'anthropic', endpoint: 'https://api.anthropic.com/v1', token: 'first-key' } as const;
  /** Mum's connection, copied to Sam for two features; Sam's third feature uses another of hers. */
  function assigned() {
    const s = scenario();
    s.standardFamily();
    const mum = s.fx.people.mum.pubkey, sam = s.fx.people.sam.pubkey;
    const snap = () => snapshotOf(s);
    const add = (n: number, label: string, token: string) =>
      s.fact('mumPhone', 'mum', 'private', { type: 'connection', op: 'create', item: itemId(n), set: { label, service: { ...service, token } } });
    add(25, 'Main', service.token);
    add(26, 'Spare', 'other-key');
    const apply = (requests: readonly SaveRequest[]) => {
      for (const r of requests) s.fact('mumPhone', r.vaultOwner === mum ? 'mum' : 'sam', r.tierName, r.content);
    };
    const give = (n: number, feature: 'log_turn' | 'entry_wrap' | 'transcribe') => {
      const account = modelSettings(snap(), mum).accounts.find((a) => a.id === itemId(n))!;
      const primary: Choice = { kind: service.kind, provider: service.provider, endpoint: service.endpoint, model: 'm', via: 'direct', connection: account.id };
      apply(childAssignment(snap(), mum, sam, feature, { primary }, account));
    };
    give(25, 'log_turn');
    give(25, 'entry_wrap');
    const tokens = () => [...snap().model.items.values()].flatMap((i) => (i.type === 'connection' && i.vaultOwner === sam && i.result.state && !i.result.state.tombstoned ? [(i.result.state.fields.service as { token: string }).token] : []));
    return { s, snap, mum, sam, apply, give, tokens };
  }

  it('removes the copy and turns off the features that used it, in one policy edit', () => {
    const w = assigned();
    const [change, ...others] = copyRemovals(w.snap(), w.mum, itemId(25));
    expect(others).toEqual([]);
    expect(change).toMatchObject({ child: w.sam, name: 'Sam' });
    expect(change!.requests.map((r) => [r.content.type, r.content.op])).toEqual([['child.policy', 'edit'], ['connection', 'tombstone']]);
    w.apply(change!.requests);
    expect(w.tokens()).toEqual([]);
    const policy = childPolicy(w.snap(), w.sam)!;
    expect(policy.enabled).toBe(false);
    expect(policy.fields).toMatchObject({ model_sources: {} });
    // The fold drops a field set to null.
    expect([policy.fields.model_log_turn ?? null, policy.fields.model_entry_wrap ?? null]).toEqual([null, null]);
    expect(copyRemovals(w.snap(), w.mum, itemId(25))).toEqual([]);
  });

  it('leaves another connection and the feature that uses it on', () => {
    const w = assigned();
    w.give(26, 'transcribe');
    w.apply(copyRemovals(w.snap(), w.mum, itemId(25))[0]!.requests);
    expect(w.tokens()).toEqual(['other-key']);
    expect(modelSettings(w.snap(), w.sam, 'transcribe').selection).not.toBeNull();
    expect(modelSettings(w.snap(), w.sam, 'log_turn').selection).toBeNull();
  });

  it('finds a copy whose source two devices overwrote, by the account it carries', () => {
    const w = assigned();
    w.apply([{ vaultOwner: w.sam, tierName: 'own', content: { type: 'child.policy', op: 'edit', item: childPolicy(w.snap(), w.sam)!.id, set: { model_sources: {} } } }]);
    w.apply(copyRemovals(w.snap(), w.mum, itemId(25))[0]!.requests);
    expect(w.tokens()).toEqual([]);
    expect(childPolicy(w.snap(), w.sam)!.enabled).toBe(false);
  });

  it('gives the copy the new key and name', () => {
    const w = assigned();
    const set = { label: 'Renamed', service: { ...service, token: 'second-key' } };
    w.apply(copyUpdates(w.snap(), w.mum, itemId(25), set)[0]!.requests);
    expect(modelSettings(w.snap(), w.sam, 'log_turn').accounts).toMatchObject([set]);
    expect(modelSettings(w.snap(), w.sam, 'log_turn').selection).not.toBeNull();
    expect(copyUpdates(w.snap(), w.mum, itemId(25), set)).toEqual([]);
  });

  it('saves everything at once, and still saves the guardian\u2019s own change when a child\u2019s vault cannot be written, naming the child', async () => {
    const w = assigned();
    const own: SaveRequest = { vaultOwner: w.mum, tierName: 'private', content: { type: 'connection', op: 'tombstone', item: itemId(25) } };
    const changes = copyRemovals(w.snap(), w.mum, itemId(25));
    const calls: number[] = [];
    const save = (...results: object[]) => async (requests: readonly SaveRequest[]) => { calls.push(requests.length); return results.shift() as SaveManyResult; };
    const ok = { ok: true }, noKey = { ok: false, reason: 'no-key' }, stale = { ok: false, reason: 'refused', detail: 'stale-item' };
    expect(await saveWithCopies(own, changes, () => true, save(ok))).toEqual({ ok: true, missed: [] });
    expect(calls.splice(0)).toEqual([3]);
    expect(await saveWithCopies(own, changes, () => false, save(ok))).toEqual({ ok: true, missed: [{ child: w.sam, name: 'Sam' }] });
    expect(calls.splice(0)).toEqual([1]);
    expect(await saveWithCopies(own, changes, () => true, save(noKey, ok))).toEqual({ ok: true, missed: [{ child: w.sam, name: 'Sam' }] });
    expect(calls.splice(0)).toEqual([3, 1]);
    // Whatever the refusal, it may be a child's part.
    expect(await saveWithCopies(own, changes, () => true, save({ ok: false, reason: 'not-writer' }, ok))).toMatchObject({ ok: true, missed: [{ name: 'Sam' }] });
    expect(calls.splice(0)).toEqual([3, 1]);
    // Something changed meanwhile: nothing is saved, and the guardian looks again.
    expect(await saveWithCopies(own, changes, () => true, save(stale))).toEqual({ ok: false, missed: [] });
    expect(calls.splice(0)).toEqual([3]);
  });

  it('asks with every receiver of the copy named: it lies where the child\'s devices and every guardian read', () => {
    const w = assigned(), vault = w.snap().ledger.record.vaults.find((v) => v.pubkey === w.sam)!, copies = [...w.snap().ledger.facts.values()].filter((f) => f.vaultOwner === w.sam && f.content.type === 'connection');
    expect(new Set(copies.map((f) => f.tierId))).toEqual(new Set([vault.tiers.own]));
    expect((JSON.parse(readFileSync('messages/en-GB.json', 'utf8')) as Record<string, string>)['models.childConsent']).toBe('Enable this model for {name}. Their devices and your family\'s other guardians receive a copy of any account key. Set a spending limit with the provider before sharing a paid account.');
  });

  it('knows from the keys this device holds whether it can write a child\u2019s vault', () => {
    const w = assigned(), snap = w.snap();
    const vault = snap.ledger.record.vaults.find((v) => v.pubkey === w.sam)!;
    const epoch = `e1-${currentRootOf(snap, vault).slice(0, 8)}`;
    expect(canWriteOwn({ canReadEpoch: (tier, e) => tier === vault.tiers.own && e === epoch }, snap, w.sam)).toBe(true);
    expect(canWriteOwn({ canReadEpoch: (_, e) => e !== epoch }, snap, w.sam)).toBe(false);
  });
});
