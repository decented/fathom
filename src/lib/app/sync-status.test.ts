import { describe, expect, it, vi } from 'vitest';
import type { TrustedOutboxSnapshot } from '../core/sync/outbox';
import { createSyncStatus, SYNC_TRANSPORT_OFF, type SyncStatusSource, type SyncTransportStatus } from './sync-status';

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const queue = (revision = 'queue'): TrustedOutboxSnapshot => ({ revision,
  configuration: { mode: 1, revision: 'config', relays: [], media: [], invalid: [] }, rows: [] });
function source(record = 'record', readOnly = false) {
  const listeners = new Set<() => void>();
  const value: SyncStatusSource = {
    recordId: () => record, readOnly: () => readOnly,
    read: vi.fn(async () => queue()), lastBatchAt: vi.fn(async () => '123'),
    subscribe: vi.fn((listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; }),
  };
  return { value, change: () => { for (const listener of [...listeners]) listener(); }, listeners };
}
const S: Record<'requested' | 'waiting' | 'retiring' | 'held' | 'not-attached', SyncTransportStatus> = {
  requested: { ...SYNC_TRANSPORT_OFF, network: 'running', publish: 'on' }, waiting: { ...SYNC_TRANSPORT_OFF, network: 'waiting', publish: 'on' },
  retiring: { ...SYNC_TRANSPORT_OFF, network: 'stopping' }, held: { ...SYNC_TRANSPORT_OFF, network: 'held' }, 'not-attached': SYNC_TRANSPORT_OFF,
};
async function turns() { for (let i = 0; i < 15; i++) await Promise.resolve(); }

describe('passive Runtime transport status', () => {
  it.each(['clock', 'readOnly'] as const)('uses publication-time status after reentrant %s metadata', async where => {
    const a = source();
    const reader = createSyncStatus(() => { if (where === 'clock') reader.transport(S['waiting']); return 100; });
    a.value.readOnly = () => { if (where === 'readOnly') reader.transport(S['retiring']); return false; };
    reader.attach(a.value); reader.subscribe(() => {}); await turns();
    expect(reader.state()).toMatchObject({ kind: 'ready', transport: where === 'clock' ? S.waiting : S.retiring });
    expect(a.value.read).toHaveBeenCalledTimes(1);
  });
  it.each(['clock', 'readOnly'] as const)('rechecks lifecycle after reentrant %s metadata closes the reader', async where => {
    const a = source(), seen: string[] = [];
    const reader = createSyncStatus(() => { if (where === 'clock') reader.close(); return 100; });
    a.value.readOnly = () => { if (where === 'readOnly') reader.close(); return false; };
    reader.attach(a.value); reader.subscribe(value => seen.push(value.kind)); await turns();
    expect(reader.state()).toEqual({ kind: 'closed' }); expect(seen.at(-1)).toBe('closed'); expect(seen).not.toContain('ready');
  });
  it('updates cached ready metadata without a Core read, refresh or delivery claim', async () => {
    const reader = createSyncStatus(() => 100), a = source(), seen = vi.fn(); reader.attach(a.value); reader.subscribe(seen); await turns();
    const ready = reader.state(); expect(ready.kind).toBe('ready');
    for (const value of (['requested', 'waiting', 'retiring', 'held', 'not-attached'] as const).map(name => S[name])) {
      const count = seen.mock.calls.length; reader.transport(value); reader.transport(value); await turns();
      expect(reader.state()).toEqual({ ...ready, transport: value }); expect(seen).toHaveBeenCalledTimes(count + 1);
    }
    expect(a.value.read).toHaveBeenCalledTimes(1); expect(a.value.lastBatchAt).toHaveBeenCalledTimes(1);
    expect(reader.state()).not.toHaveProperty('lastRelaySync');
  });
  it('publishes the latest intent after a pending local read without restarting it', async () => {
    const reader = createSyncStatus(() => 100), a = source(), blocked = deferred<TrustedOutboxSnapshot>();
    vi.mocked(a.value.read).mockImplementationOnce(() => blocked.promise);
    reader.attach(a.value); reader.subscribe(() => {}); await turns(); reader.transport(S['requested']); reader.transport(S['retiring']);
    expect(reader.state()).toEqual({ kind: 'loading' }); blocked.resolve(queue()); await turns();
    expect(reader.state()).toMatchObject({ kind: 'ready', transport: S['retiring'] }); expect(a.value.read).toHaveBeenCalledTimes(1);
  });
  it('keeps hidden status passive, uses current intent on resume and cannot revive a closed reader', async () => {
    const reader = createSyncStatus(() => 100), a = source(); reader.attach(a.value); reader.visible(false); reader.subscribe(() => {});
    reader.transport(S['requested']); await turns(); expect(a.value.read).not.toHaveBeenCalled(); expect(reader.state()).toEqual({ kind: 'closed' });
    reader.visible(true); await turns(); expect(reader.state()).toMatchObject({ kind: 'ready', transport: S['requested'] });
    reader.close(); reader.transport(S['waiting']); reader.refresh(); await turns(); expect(reader.state()).toEqual({ kind: 'closed' }); expect(a.value.read).toHaveBeenCalledTimes(1);
  });
  it('does not deliver obsolete ready status after an earlier observer closes the reader', async () => {
    const reader = createSyncStatus(() => 100), a = source(), seen: string[] = [];
    reader.attach(a.value); reader.subscribe(value => { if (value.kind === 'ready' && value.transport === S.retiring) reader.close(); });
    reader.subscribe(value => seen.push(value.kind === 'ready' ? value.transport.network : value.kind)); await turns(); reader.transport(S['retiring']);
    expect(reader.state()).toEqual({ kind: 'closed' }); expect(seen.at(-1)).toBe('closed'); expect(seen).not.toContain('stopping');
  });
});

describe('lazy local sync status lifecycle', () => {
  it('does no reads on attachment or clock changes, activates on observation, then unsubscribes completely', async () => {
    const reader = createSyncStatus(() => 100), a = source();
    reader.attach(a.value); await turns();
    expect(a.value.read).not.toHaveBeenCalled(); expect(a.value.subscribe).not.toHaveBeenCalled();
    const off = reader.subscribe(() => {}); await turns();
    expect(reader.state()).toMatchObject({ kind: 'ready', lastBatchAtSec: 123, transport: { network: 'off', publish: 'off', lastSyncAtSec: null } });
    off(); expect(reader.state()).toEqual({ kind: 'closed' }); expect(a.listeners.size).toBe(0);
    a.change(); await turns(); expect(a.value.read).toHaveBeenCalledTimes(1);
  });
  it('supports a one-shot explicit local refresh without a subscription', async () => {
    const reader = createSyncStatus(() => 100), a = source(); reader.attach(a.value);
    reader.refresh(); await turns();
    expect(reader.state().kind).toBe('ready'); expect(a.value.read).toHaveBeenCalledTimes(1);
    expect(a.value.subscribe).not.toHaveBeenCalled();
  });
  it('coalesces changes into one pending read and one trailing read without publishing the stale pending result', async () => {
    const reader = createSyncStatus(() => 100), a = source(), first = deferred<TrustedOutboxSnapshot>();
    vi.mocked(a.value.read).mockImplementationOnce(() => first.promise);
    reader.attach(a.value); reader.subscribe(() => {}); await turns();
    for (let i = 0; i < 30; i++) a.change();
    expect(a.value.read).toHaveBeenCalledTimes(1);
    first.resolve(queue('stale')); await turns();
    expect(a.value.read).toHaveBeenCalledTimes(2);
    expect(reader.state()).toMatchObject({ kind: 'ready', queue: { revision: 'queue' } });
  });
  it('waits for both local reads even when one fails before allowing a trailing refresh', async () => {
    const reader = createSyncStatus(() => 100), a = source(), blocked = deferred<string | null>();
    vi.mocked(a.value.read).mockRejectedValueOnce(new Error('failed'));
    vi.mocked(a.value.lastBatchAt).mockImplementationOnce(() => blocked.promise);
    reader.attach(a.value); reader.subscribe(() => {}); a.change(); await turns();
    expect(a.value.read).toHaveBeenCalledTimes(1);
    blocked.resolve(null); await turns(); expect(a.value.read).toHaveBeenCalledTimes(2);
    expect(reader.state().kind).toBe('ready');
  });
  it.each(['hide', 'detach', 'close', 'unsubscribe'] as const)('drops a late old read after %s and clears metadata immediately', async (action) => {
    const reader = createSyncStatus(() => 100), a = source(), blocked = deferred<TrustedOutboxSnapshot>();
    vi.mocked(a.value.read).mockImplementationOnce(() => blocked.promise);
    reader.attach(a.value); const off = reader.subscribe(() => {});
    if (action === 'hide') reader.visible(false);
    else if (action === 'detach') reader.detach();
    else if (action === 'close') reader.close();
    else off();
    expect(reader.state()).toEqual({ kind: 'closed' }); expect(a.listeners.size).toBe(0);
    blocked.resolve(queue('late')); await turns(); expect(reader.state()).toEqual({ kind: 'closed' });
  });
  it('replaces a blocked facade and can read the new readonly/promotion state without waiting for it', async () => {
    const reader = createSyncStatus(() => 100), a = source('old', true), b = source('new'), blocked = deferred<TrustedOutboxSnapshot>();
    vi.mocked(a.value.read).mockImplementationOnce(() => blocked.promise);
    reader.attach(a.value); reader.subscribe(() => {}); reader.attach(b.value); await turns();
    expect(reader.state()).toMatchObject({ kind: 'ready', recordId: 'new', readOnly: false });
    blocked.resolve(queue('old')); await turns();
    expect(reader.state()).toMatchObject({ kind: 'ready', recordId: 'new', queue: { revision: 'queue' } });
    expect(a.listeners.size).toBe(0);
  });
  it('resumes observed local reads on visibility without retaining hidden metadata', async () => {
    const reader = createSyncStatus(() => 100), a = source(); reader.attach(a.value); reader.subscribe(() => {}); await turns();
    reader.visible(false); reader.refresh(); a.change(); await turns(); expect(a.value.read).toHaveBeenCalledTimes(1);
    reader.visible(true); await turns(); expect(a.value.read).toHaveBeenCalledTimes(2); expect(reader.state().kind).toBe('ready');
  });
  it('reports local failure and preserves the existing scalar parsing rule', async () => {
    const reader = createSyncStatus(() => 100), a = source(); vi.mocked(a.value.read).mockRejectedValueOnce(new Error('private error text'));
    reader.attach(a.value); reader.refresh(); await turns();
    expect(reader.state()).toEqual({ kind: 'failed', reason: 'local-status-unavailable' });
    vi.mocked(a.value.lastBatchAt).mockResolvedValue('1.5'); reader.refresh(); await turns();
    expect(reader.state()).toMatchObject({ kind: 'ready', lastBatchAtSec: null });
  });
  it('rechecks accepted record identity before exposing a completed pair of reads', async () => {
    const reader = createSyncStatus(() => 100), a = source(), blocked = deferred<TrustedOutboxSnapshot>();
    let record = 'old'; a.value.recordId = () => record;
    vi.mocked(a.value.read).mockImplementationOnce(() => blocked.promise);
    reader.attach(a.value); reader.refresh(); await turns(); record = 'new'; blocked.resolve(queue('old')); await turns();
    expect(a.value.read).toHaveBeenCalledTimes(2); expect(reader.state()).toMatchObject({ kind: 'ready', recordId: 'new', queue: { revision: 'queue' } });
  });
});

describe('local status fault isolation', () => {
  it('observes both deferred starts when metadata throws synchronously, without overlapping a blocked queue read', async () => {
    const reader = createSyncStatus(() => 100), a = source(), blocked = deferred<TrustedOutboxSnapshot>();
    vi.mocked(a.value.read).mockImplementationOnce(() => blocked.promise);
    vi.mocked(a.value.lastBatchAt).mockImplementationOnce(() => { throw new Error('sync metadata failure'); });
    reader.attach(a.value); reader.subscribe(() => {}); await turns();
    a.change(); await turns(); expect(a.value.read).toHaveBeenCalledTimes(1);
    blocked.reject(new Error('late queue failure')); await turns();
    expect(a.value.read).toHaveBeenCalledTimes(2); expect(reader.state().kind).toBe('ready');
  });
  it('can close and clear state even when the source unsubscribe throws', async () => {
    const reader = createSyncStatus(() => 100), a = source();
    a.value.subscribe = () => () => { throw new Error('cleanup failed'); };
    reader.attach(a.value); reader.subscribe(() => {}); await turns();
    expect(() => reader.close()).not.toThrow(); expect(reader.state()).toEqual({ kind: 'closed' });
    reader.refresh(); await turns(); expect(a.value.read).toHaveBeenCalledTimes(1);
  });
  it('isolates every immediate listener, including later observers and a closed reader', async () => {
    const reader = createSyncStatus(() => 100), a = source(); reader.attach(a.value);
    const offFirst = reader.subscribe(() => {});
    let offBroken!: () => void;
    expect(() => { offBroken = reader.subscribe(() => { throw new Error('bad view'); }); }).not.toThrow();
    await turns(); offFirst(); offBroken(); expect(a.listeners.size).toBe(0);
    reader.close(); expect(() => reader.subscribe(() => { throw new Error('closed view'); })).not.toThrow();
  });
  it('does not dispatch deferred source reads after an immediate hide', async () => {
    const reader = createSyncStatus(() => 100), a = source(); reader.attach(a.value); reader.subscribe(() => {});
    reader.visible(false); await turns(); expect(a.value.read).not.toHaveBeenCalled(); expect(a.value.lastBatchAt).not.toHaveBeenCalled();
  });
});

describe('status observer reentrancy', () => {
  it.each(['hide', 'close', 'detach'] as const)('does not deliver ready after a preceding observer synchronously causes %s', async (action) => {
    const reader = createSyncStatus(() => 100), a = source(), seen: string[] = [];
    reader.attach(a.value);
    reader.subscribe((status) => {
      if (status.kind !== 'ready') return;
      if (action === 'hide') reader.visible(false);
      else if (action === 'close') reader.close();
      else reader.detach();
    });
    reader.subscribe((status) => { seen.push(status.kind); });
    await turns();
    expect(reader.state()).toEqual({ kind: 'closed' }); expect(seen.at(-1)).toBe('closed'); expect(seen).not.toContain('ready');
  });
  it('skips an observer removed synchronously by an earlier observer', async () => {
    const reader = createSyncStatus(() => 100), a = source(), seen: string[] = [];
    let off = () => {};
    reader.attach(a.value); reader.subscribe((status) => { if (status.kind === 'ready') off(); });
    off = reader.subscribe((status) => { seen.push(status.kind); });
    await turns(); expect(seen).not.toContain('ready');
  });
});

describe('same-facade read quarantine', () => {
  it.each(['visibility', 'subscription', 'reattach'] as const)('keeps one blocked pair across repeated %s cycles, then performs one trailing refresh', async (cycle) => {
    const reader = createSyncStatus(() => 100), a = source(), blocked = deferred<TrustedOutboxSnapshot>();
    vi.mocked(a.value.read).mockImplementationOnce(() => blocked.promise);
    reader.attach(a.value); let off = reader.subscribe(() => {}); await turns();
    for (let i = 0; i < 10; i++) {
      if (cycle === 'visibility') { reader.visible(false); reader.visible(true); }
      else if (cycle === 'subscription') { off(); off = reader.subscribe(() => {}); }
      else { reader.detach(); reader.attach(a.value); }
      reader.refresh(); await turns();
    }
    expect(a.value.read).toHaveBeenCalledTimes(1); expect(a.value.lastBatchAt).toHaveBeenCalledTimes(1);
    blocked.resolve(queue('obsolete')); await turns();
    expect(a.value.read).toHaveBeenCalledTimes(2); expect(a.value.lastBatchAt).toHaveBeenCalledTimes(2);
    expect(reader.state()).toMatchObject({ kind: 'ready', queue: { revision: 'queue' } }); off();
  });
});
