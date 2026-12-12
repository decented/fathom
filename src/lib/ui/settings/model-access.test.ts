import { describe, expect, it } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { itemId, snapshotOf } from '../../../../test/fixtures/views';
import { modelSettings, selectionRequest } from './model-access';
import { type Choice } from '../../ai/models';

describe('model settings on the accepted profile history', () => {
  it('shares a connection between independent feature assignments without copying the key', () => {
    const s = scenario();
    s.standardFamily();
    const owner = s.fx.people.mum.pubkey;
    const service = {
      kind: 'cloud',
      provider: 'custom',
      endpoint: 'https://reader.example/v1',
      token: 'fixture',
    } as const;
    const connection = itemId(81);
    s.fact('mumPhone', 'mum', 'private', {
      type: 'connection',
      op: 'create',
      item: connection,
      set: { label: 'My account', service },
    });
    const primary: Choice = {
      connection,
      kind: service.kind,
      provider: service.provider,
      endpoint: service.endpoint,
      model: 'poster',
      via: 'direct',
    };
    s.fact('mumPhone', 'mum', 'private', {
      type: 'settings',
      op: 'create',
      item: itemId(82),
      set: { style: 'journal' },
    });
    const request = selectionRequest(snapshotOf(s), owner, { primary });
    s.fact('mumPhone', 'mum', 'private', request.content);
    const journal = selectionRequest(snapshotOf(s), owner, { primary: { ...primary, model: 'writer' } }, 'log_turn');
    s.fact('mumPhone', 'mum', 'private', journal.content);
    const snap = snapshotOf(s);
    expect(modelSettings(snap, owner).selection?.primary).toEqual(primary);
    expect(modelSettings(snap, owner, 'log_turn').selection?.primary.model).toBe('writer');
    expect(modelSettings(snap, owner, 'entry_wrap').selection).toBeNull();
    expect(modelSettings(snap, s.fx.people.dad.pubkey).accounts).toEqual([]);
    expect(JSON.stringify([request, journal])).not.toContain(service.token);
  });

  it('requires reconnection when a legacy route was edited separately from its credential', () => {
    const s = scenario();
    s.standardFamily();
    const owner = s.fx.people.mum.pubkey,
      item = itemId(83);
    s.fact('mumPhone', 'mum', 'private', {
      type: 'connection',
      item,
      op: 'create',
      set: {
        label: 'Old reader',
        preset: 'custom',
        base_url: 'https://first.example/v1',
        chat_model: 'one',
        api_key: 'fixture',
      },
    });
    expect(modelSettings(snapshotOf(s), owner).accounts[0]?.service.token).toBe('fixture');
    s.fact('mumPhone', 'mum', 'private', {
      type: 'connection',
      item,
      op: 'edit',
      set: { base_url: 'https://second.example/v1' },
    });
    const settings = modelSettings(snapshotOf(s), owner);
    expect(settings.accounts).toEqual([]);
    expect(settings.legacy).toEqual(['Old reader']);
  });
});
