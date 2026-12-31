import { describe, expect, it } from 'vitest';
import type { OutboxConfiguration, PlanRow, TrustedOutboxSnapshot } from '../core/sync/outbox';
import { localQueueView, savedFactsState } from './sync-queue';

const target = (id: string) => ({ id, url: id, aliases: [id] });
const configuration = (patch: Partial<OutboxConfiguration> = {}): OutboxConfiguration => ({ revision: 'config1', mode: 2,
  relays: ['wss://one', 'wss://two', 'wss://three'].map(target), media: ['https://one', 'https://two'].map(target), invalid: [], ...patch });
function row(n: number, type: 'event' | 'blob' = 'event', patch: Partial<PlanRow> = {}): PlanRow {
  const ref = n.toString(16).padStart(64, '0');
  return { row: { id: `${type}:${ref}`, ref, type, createdAt: n, relays: {} }, source: { kind: 'fact', proof: 'folded' }, dependencies: new Map(),
    ...(type === 'blob' ? { media: { kind: 'uploadable', localBytes: true, accepted: [] } as const } : {}), ...patch };
}
const queue = (rows: PlanRow[], config = configuration()): TrustedOutboxSnapshot => ({ revision: 'read1', configuration: config, rows });
const ok = { state: 'ok' as const, attempts: 0, nextAt: null };
const refused = (note = 'blocked') => ({ state: 'refused' as const, attempts: 1, nextAt: 100, note });

describe('local queue status without transport attachment', () => {
  it('separates quorum from all endpoints and does not promote one refusal to overall failure', () => {
    const first = row(1), second = row(2);
    first.row = { ...first.row, relays: { 'wss://one': ok, 'wss://two': ok, 'wss://three': refused() } };
    second.row = { ...second.row, relays: { 'wss://one': refused(), 'wss://two': refused(), 'wss://three': refused() } };
    const p = localQueueView(queue([first, second]), 100);
    expect(p.events).toMatchObject({ total: 2, acceptedEnough: 1, acceptedEverywhere: 0, allTargetsRefused: 1 });
    expect(p.servers[0]).toMatchObject({ accepted: 1, refused: 1 });
  });
  it('counts a staged gift wrap (sent by the publish lane\'s wrap half) without naming it a wait', () => {
    const wrap = row(1, 'event', { source: { kind: 'blocked', reason: 'unknown-wrap-provenance' } });
    wrap.row = { ...wrap.row, relays: { 'wss://one': ok, 'wss://two': ok } };
    expect(localQueueView(queue([wrap, row(2)]), 100).events).toMatchObject({ total: 2, acceptedEnough: 1, blocked: [] });
  });
  it('counts a purge that waits for what its take-back kept as one more to be sent, and names no other wait (spec 05 §5)', () => {
    const kept = row(1), purge = row(2, 'event', { source: { kind: 'blocked', reason: 'awaiting-kept-words' } }), ids = [kept.row.ref, purge.row.ref];
    expect(localQueueView(queue([kept, purge]), 100).events).toMatchObject({ total: 2, acceptedEnough: 0, blocked: [] }); expect(savedFactsState(queue([kept, purge]), ids)).toBe('pending');
  });
  it('shows a row too few relays take at its size as too large for the relays, naming the ones that refused (spec 05 §5)', () => {
    const big = row(1, 'event', { tooLarge: ['wss://one', 'wss://two'] }), fine = row(2, 'event', { tooLarge: ['wss://one'] }), wrap = row(3, 'event', { source: { kind: 'blocked', reason: 'unknown-wrap-provenance' }, tooLarge: ['wss://three', 'wss://two'] });
    big.row = { ...big.row, relays: { 'wss://three': ok } };
    const view = localQueueView(queue([big, fine, wrap]), 100);
    expect(view.events.tooLarge).toEqual({ count: 2, relays: ['wss://one', 'wss://three', 'wss://two'] });
    expect(view.events.blocked).toEqual([]);
    expect(view.blobs.tooLarge).toEqual({ count: 0, relays: [] });
    expect(view.servers.filter((server) => server.role === 'relay').map((server) => [server.endpoint, server.tooLarge])).toEqual([['wss://one', 2], ['wss://two', 2], ['wss://three', 1]]);
  });
  it('names, per configured relay, the latest reason it gave for refusing a staged gift wrap, and ignores facts, media and relays no longer configured', () => {
    const wrapSource = { kind: 'blocked', reason: 'unknown-wrap-provenance' } as const;
    const older = row(1, 'event', { source: wrapSource }), newer = row(2, 'event', { source: wrapSource }), other = row(3, 'event', { source: wrapSource }), left = row(4, 'event', { source: wrapSource });
    const fact = row(5), accepted = row(6, 'event', { source: wrapSource }), silent = row(7, 'event', { source: wrapSource });
    older.row = { ...older.row, relays: { 'wss://one': refused('blocked: old reason'), 'wss://two': refused('rate-limited: slow') } };
    newer.row = { ...newer.row, relays: { 'wss://one': refused('invalid: newest reason') } };
    other.row = { ...other.row, relays: { 'wss://one': ok } };
    left.row = { ...left.row, relays: { 'wss://left-behind': refused('blocked: gone') } };
    fact.row = { ...fact.row, relays: { 'wss://three': refused('blocked: a fact, not a wrap') } };
    accepted.row = { ...accepted.row, relays: { 'wss://two': ok } };
    silent.row = { ...silent.row, createdAt: 0, relays: { 'wss://three': { state: 'refused', attempts: 1, nextAt: 100 } } };
    const view = localQueueView(queue([older, newer, other, left, fact, accepted, silent]), 100);
    expect(view.keyDeliveryRefusals).toEqual([
      { endpoint: 'wss://one', note: 'invalid: newest reason' },
      { endpoint: 'wss://three', note: null },
      { endpoint: 'wss://two', note: 'rate-limited: slow' },
    ]);
    expect(localQueueView(queue([row(1)]), 100).keyDeliveryRefusals).toEqual([]);
    // A later attempt that failed another way leaves its code on the refused row: that is no reason the relay gave.
    accepted.row = { ...accepted.row, relays: { 'wss://two': refused('connection') } }; fact.row = { ...fact.row, relays: { 'wss://three': refused('timeout') } };
    const later = localQueueView(queue([accepted, fact]), 100);
    expect(later.keyDeliveryRefusals).toEqual([{ endpoint: 'wss://two', note: null }]);
    expect(later.servers.flatMap(server => server.notes)).toEqual([]);
  });
  it('never reports zero-target success and counts canonical aliases once', () => {
    const zero = localQueueView(queue([row(1)], configuration({ relays: [] })), 100);
    expect(zero.events).toMatchObject({ acceptedEnough: 0, acceptedEverywhere: 0, blocked: [{ reason: 'configuration', count: 1 }] });
    const one = row(1); one.row = { ...one.row, relays: { 'wss://one': ok } };
    expect(localQueueView(queue([one], configuration({ relays: [target('wss://one'), target('wss://one')] })), 100).servers).toHaveLength(3); // one relay plus two media servers
    expect(localQueueView(queue([one], configuration({ relays: [target('wss://one')] })), 100).events.acceptedEnough).toBe(1);
  });
  it('names unknown consent and local missing-media waits without inferring permission from servers', () => {
    const consent = row(1, 'blob', { media: { kind: 'blocked', reason: 'consent-unknown' } });
    const missing = row(2, 'blob', { media: { kind: 'blocked', reason: 'missing-bytes' } });
    expect(localQueueView(queue([consent, missing]), 100).blobs.blocked).toEqual([{ reason: 'missing-media', count: 1 }, { reason: 'public-media-consent', count: 1 }]);
  });
  it('explains event dependencies from the actual unready references, excluding a remote-quorum dependency', () => {
    const event = row(1, 'event', { dependencies: new Map([
      ['aa'.repeat(32), { kind: 'uploadable', localBytes: false, accepted: ['https://one', 'https://two'] }],
      ['bb'.repeat(32), { kind: 'uploadable', localBytes: true, accepted: [] }],
    ]) });
    expect(localQueueView(queue([event]), 100).events.blocked).toEqual([{ reason: 'media-delivery', count: 1 }]);
  });
  it('shows no wait for a note whose photo is only on another device while there is nowhere to upload it', () => {
    const dependencies = (reason: 'no-media-servers' | 'child-media-declined') => new Map([['aa'.repeat(32), { kind: 'device-only' as const, reason, localBytes: false }]]);
    expect(localQueueView(queue([row(1, 'event', { dependencies: dependencies('no-media-servers') })], configuration({ media: [] })), 100).events.blocked).toEqual([]);
    expect(localQueueView(queue([row(1, 'event', { dependencies: dependencies('child-media-declined') })]), 100).events.blocked).toEqual([]);
  });
  it('leaves an unfamiliar media wait generic instead of claiming bytes are missing', () => {
    const blob = row(1, 'blob', { media: { kind: 'blocked', reason: 'future-policy' } });
    const event = row(2, 'event', { dependencies: new Map([['aa'.repeat(32), { kind: 'blocked', reason: 'future-policy' }]]) });
    const p = localQueueView(queue([blob, event]), 100);
    expect(p.blobs.blocked).toEqual([{ reason: 'other', count: 1 }]);
    expect(p.events.blocked).toEqual([{ reason: 'other', count: 1 }]);
  });
  it('shows the old two-photo note waiting when its second photo falls short of media quorum', () => {
    const done = { kind: 'uploadable' as const, localBytes: true, accepted: ['https://one', 'https://two'] };
    const waiting = { kind: 'uploadable' as const, localBytes: true, accepted: ['https://one'] };
    const first = row(1, 'blob', { media: done });
    const second = row(2, 'blob', { media: waiting });
    const fresh = row(3, 'blob', { media: done });
    first.row = { ...first.row, relays: { 'https://one': ok, 'https://two': ok } };
    fresh.row = { ...fresh.row, relays: { ...first.row.relays } };
    second.row = { ...second.row, relays: { 'https://one': ok, 'https://two': refused() } };
    const oldNote = row(4, 'event', { dependencies: new Map([[first.row.ref, done], [second.row.ref, waiting]]) });
    const newNote = row(5, 'event', { dependencies: new Map([[fresh.row.ref, done]]) });
    const view = localQueueView(queue([first, second, fresh, oldNote, newNote],
      configuration({ media: ['https://one', 'https://two', 'https://three'].map(target) })), 100);
    expect(view.events.blocked).toEqual([{ reason: 'media-delivery', count: 1 }]);
    expect(view.blobs).toMatchObject({ acceptedEnough: 2, acceptedEverywhere: 0, blocked: [{ reason: 'media-delivery', count: 1 }] });
    expect(view.servers.find(server => server.endpoint === 'https://two')).toMatchObject({ accepted: 2, refused: 1 });
  });
  it('projects only below-quorum media with distinct local outcomes and no row references or raw text', () => {
    const complete = row(1, 'blob', { media: { kind: 'uploadable', localBytes: true, accepted: ['https://one', 'https://two'] } });
    const pending = row(2, 'blob', { media: { kind: 'blocked', reason: 'missing-bytes' } });
    pending.row = { ...pending.row, relays: {
      'https://one': ok, 'https://two': refused('Upload refused (HTTP 403)'),
      'https://three': { state: 'pending', attempts: 1, nextAt: 105, note: 'timeout' },
      'https://four': { state: 'pending', attempts: 0, nextAt: 100 },
    } };
    const view = localQueueView(queue([complete, pending], configuration({
      media: ['https://one', 'https://two', 'https://three', 'https://four', 'https://five'].map(target),
    })), 100, [{ ref: pending.row.ref, endpoint: 'https://five', reason: 'authorization' }]);
    expect(view.mediaBelowQuorum).toEqual([{ index: 2, blocker: 'missing-media', servers: [
      { endpoint: 'https://one', outcome: 'accepted', retryAt: null, httpStatus: null },
      { endpoint: 'https://two', outcome: 'refused', retryAt: null, httpStatus: 403 },
      { endpoint: 'https://three', outcome: 'retry', retryAt: 105, httpStatus: null, retryReason: 'timeout' },
      { endpoint: 'https://four', outcome: 'no-result', retryAt: null, httpStatus: null },
      { endpoint: 'https://five', outcome: 'no-result', retryAt: null, httpStatus: null, hold: 'authorization' },
    ] }]);
    expect(JSON.stringify(view.mediaBelowQuorum)).not.toContain(pending.row.ref);
    expect(JSON.stringify(view.mediaBelowQuorum)).not.toContain('Upload refused');
  });
  it('distinguishes a busy upload lane and an invalid response from a legacy protocol retry', () => {
    const blob = row(1, 'blob');
    blob.row = { ...blob.row, relays: {
      'https://one': { state: 'pending', attempts: 1, nextAt: 105, note: 'upload-slot-busy' },
      'https://two': { state: 'pending', attempts: 1, nextAt: 105, note: 'protocol' },
      'https://three': { state: 'pending', attempts: 1, nextAt: 105, note: 'upload-response-invalid' },
    } };
    const config = configuration({ media: ['https://one', 'https://two', 'https://three'].map(target) });
    expect(localQueueView(queue([blob], config), 100).mediaBelowQuorum[0]?.servers.map(server => server.retryReason))
      .toEqual(['upload-slot-busy', 'protocol', 'upload-response-invalid']);
  });
  it('keeps device-only media distinct and preserves mode-1 paused queue status', () => {
    const blob = row(1, 'blob', { media: { kind: 'device-only', reason: 'child-media-declined', localBytes: true } });
    expect(localQueueView(queue([blob]), 100).blobs.blocked).toEqual([{ reason: 'local-only-media', count: 1 }]);
    expect(localQueueView(queue([row(2)], configuration({ mode: 1, relays: [], media: [] })), 100).events.blocked).toEqual([{ reason: 'device-only-mode', count: 1 }]);
  });
  it('does not promote stored receipts into publication permission for a barred source', () => {
    const blocked = row(1, 'event', { source: { kind: 'blocked', reason: 'barred' } });
    blocked.row = { ...blocked.row, relays: { 'wss://one': ok, 'wss://two': ok } };
    expect(localQueueView(queue([blocked]), 100).events.blocked).toEqual([{ reason: 'not-authorized', count: 1 }]);
  });
  it('bounds refusal summaries and does not expose payloads or mutate trusted input', () => {
    const rows = Array.from({ length: 12 }, (_, i) => { const value = row(i + 1); value.row = { ...value.row, relays: { 'wss://one': refused(`<b>${i}</b>\n` + 'x'.repeat(300)) } }; return value; });
    const input = queue(rows), before = JSON.stringify(input);
    const p = localQueueView(input, 100);
    expect(p.servers[0]!.notes).toHaveLength(8);
    expect(p.servers[0]!.notes.every((note) => note.length <= 240 && !note.includes('\n'))).toBe(true);
    expect(JSON.stringify(input)).toBe(before);
    expect(JSON.stringify(p)).not.toContain('ciphertext');
    expect('dispatch' in p).toBe(false); expect('token' in p).toBe(false);
  });
});

describe('publication of the facts written by one save', () => {
  it('requires receipts for each named fact on enough current relays', () => {
    const first = row(31), second = row(32);
    const ids = [first.row.ref, second.row.ref];
    first.row = { ...first.row, relays: { 'wss://one': ok, 'wss://two': ok } };
    second.row = { ...second.row, relays: { 'wss://one': ok, 'wss://former': ok } };
    expect(savedFactsState(queue([first, second]), ids)).toBe('pending');
    second.row = { ...second.row, relays: { 'wss://two': ok, 'wss://three': ok } };
    expect(savedFactsState(queue([first, second]), ids)).toBe('sent');
  });

  it('does not infer publication from a different fact, a blob or an empty target set', () => {
    const event = row(4);
    expect(savedFactsState(queue([event]), [])).toBe('unknown');
    expect(savedFactsState(queue([row(5), row(4, 'blob')]), [event.row.ref])).toBe('unknown');
    expect(savedFactsState(queue([event], configuration({ relays: [] })), [event.row.ref])).toBe('unknown');
    event.row = { ...event.row, relays: { 'wss://one': ok, 'wss://two': ok } };
    expect(savedFactsState(queue([event], configuration({ mode: 3 })), [event.row.ref])).toBe('unknown');
    const excluded = { ...event, source: { kind: 'blocked' as const, reason: 'not-authorized' } };
    expect(savedFactsState(queue([excluded]), [event.row.ref])).toBe('unknown');
  });
});
