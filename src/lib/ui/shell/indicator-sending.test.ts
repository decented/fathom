import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import type { OutboxConfiguration, PlanRow } from '../../core/sync/outbox';
import { SYNC_TRANSPORT_OFF, type SyncStatusState, type SyncTransportStatus } from '../../app/sync-status';
import { localQueueView } from '../../views/sync-queue';
import { sendingOf, syncIndicator } from './indicator';

// The header and what was sent (spec 15 §1, 05 §5): "Up to date" is only said once a relay was read and all there is to send is on enough relays and media servers.

const who = vi.hoisted(() => ({ role: 'guardian' as 'guardian' | 'child', mode: 2 as 1 | 2, status: { kind: 'loading' } as unknown }));
vi.mock('./shell.svelte', () => ({ shell: { snap: { get profile() { return { role: who.role, person: 'p', device: 'd' }; }, sessionState: { scheduler: { waiting: [], offline: false, busy: false }, signerNeedsTap: false } } } }));
vi.mock('../log/live.svelte', () => ({ liveSnapshot: () => ({ get value() { return { ledger: { record: { storage: { mode: who.mode }, devices: {} } } }; } }) }));
vi.mock('./waits-here', () => ({ waitsHere: () => null }));
vi.mock('../../app/unread-guardians', () => ({ unreadGuardians: () => [] }));
vi.mock('../settings/local-state.svelte', () => ({ localSettingsState: () => ({ get status() { return who.status; } }) }));
const { default: SyncIndicator } = await import('./SyncIndicator.svelte');

const idle = { busy: false, current: null, offline: false, waiting: [], rounds: 1, lastRoundAt: 1 };
const target = (id: string) => ({ id, url: id, aliases: [id] }), R = ['wss://one', 'wss://two'], M = ['https://one', 'https://two'];
const config = (patch: Partial<OutboxConfiguration> = {}): OutboxConfiguration => ({ revision: 'c', mode: 2, relays: R.map(target), media: M.map(target), invalid: [], ...patch });
const ok = { state: 'ok' as const, attempts: 0, nextAt: null }, no = (note = 'blocked') => ({ state: 'refused' as const, attempts: 1, nextAt: 100, note });
const ref = (n: number) => n.toString(16).padStart(64, '0');
const row = (n: number, relays: PlanRow['row']['relays'] = {}, patch: Partial<PlanRow> = {}): PlanRow => ({ row: { id: `event:${ref(n)}`, ref: ref(n), type: 'event', createdAt: n, relays }, source: { kind: 'fact', proof: 'folded' }, dependencies: new Map(), ...patch });
const photo = (n: number, relays: PlanRow['row']['relays'] = {}, media: PlanRow['media'] = { kind: 'uploadable', localBytes: true, accepted: [] }): PlanRow => ({ row: { id: `blob:${ref(n)}`, ref: ref(n), type: 'blob', createdAt: n, relays }, source: { kind: 'fact', proof: 'folded' }, dependencies: new Map(), media });
const checks = [{ endpoint: R[0]!, checkedAtSec: 50, paged: false }];
const ready = (rows: PlanRow[], transport: Partial<SyncTransportStatus> = {}, readOnly = false, configuration = config()): SyncStatusState => ({ kind: 'ready', recordId: 'r', mode: 2, lastBatchAtSec: null, readOnly,
  queue: localQueueView({ revision: 'q', configuration, rows }, 100), transport: { ...SYNC_TRANSPORT_OFF, network: 'running', publish: 'on', checks, ...transport } });
const header = (status: SyncStatusState, scheduler: Partial<typeof idle> = {}) => syncIndicator({ ...idle, ...scheduler }, false, 2, false, sendingOf(status)).kind;
const sent = { [R[0]!]: ok, [R[1]!]: ok };

describe('the header while sync is on', () => {
  it('says up to date once a relay was read and everything was sent', () => {
    expect(header(ready([row(1, sent), photo(2, { [M[0]!]: ok, [M[1]!]: ok })]))).toBe('synced');
    expect(header(ready([]))).toBe('synced');
  });
  it('doesn\'t before the first look at a relay, while the state isn\'t known, or in a tab that only reads', () => {
    expect(header(ready([], { checks: [] }))).toBe('unchecked');
    expect(header(ready([], { checks: [{ endpoint: R[0]!, checkedAtSec: null, paged: true }] }))).toBe('unchecked');
    for (const kind of ['loading', 'closed'] as const) expect(header({ kind })).toBe('unknown');
    expect(header({ kind: 'failed', reason: 'local-status-unavailable' })).toBe('unknown');
    expect(header(ready([], {}, true))).toBe('unknown');
  });
  it('doesn\'t while something isn\'t on enough relays', () => {
    expect(header(ready([row(1)]))).toBe('unsent');
    expect(header(ready([row(1, { [R[0]!]: ok })]))).toBe('unsent');
    expect(header(ready([row(1)], {}, false, config({ relays: [] })))).toBe('unsent');
    expect(header(ready([row(1, {}, { source: { kind: 'blocked', reason: 'awaiting-root-delivery' } })]))).toBe('unsent');
    expect(header(ready([row(1, {}, { source: { kind: 'blocked', reason: 'awaiting-kept-words' } })]))).toBe('unsent');
  });
  it('asks for attention when so many refuse something that it can\'t be sent', () => {
    expect(header(ready([row(1, { [R[0]!]: ok, [R[1]!]: no() })]))).toBe('problem');
    expect(header(ready([row(1, {}, { tooLarge: [R[0]!] })]))).toBe('problem');
    expect(header(ready([row(1, { [R[0]!]: no() })], {}, false, config({ relays: [...R, 'wss://three'].map(target) })))).toBe('unsent');
    // A relay that asks for a pause takes it later.
    expect(header(ready([row(1, { [R[0]!]: no('rate-limited: slow down') })]))).toBe('unsent');
  });
  it('asks for attention when one of two media servers refuses a photo, whose note then waits', () => {
    const at = { [M[0]!]: ok, [M[1]!]: no('HTTP 415') }, availability = { kind: 'uploadable' as const, localBytes: true, accepted: [M[0]!] };
    const status = ready([row(1, {}, { dependencies: new Map([[ref(2), availability]]) }), photo(2, at, availability)]);
    expect(header(status)).toBe('problem');
    expect(status.kind === 'ready' && [status.queue.unsent, status.queue.refused]).toEqual([1, 1]);
  });
  it('doesn\'t wait for what stays on this device, or never goes', () => {
    expect(header(ready([photo(1, {}, { kind: 'device-only', reason: 'child-media-declined', localBytes: true })]))).toBe('synced');
    expect(header(ready([row(1, {}, { source: { kind: 'blocked', reason: 'barred' } }), row(2, {}, { source: { kind: 'blocked', reason: 'not-ledger-accepted' } })]))).toBe('synced');
  });
  it('leaves keys and copies for other devices to who sends them, which knows those that never go', () => {
    const wrap = row(1, {}, { source: { kind: 'blocked', reason: 'unknown-wrap-provenance' } });
    expect(header(ready([wrap]))).toBe('synced');
    expect(header(ready([wrap], { wrapsUnsent: true }))).toBe('unsent');
    expect(header(ready([], { keysWaiting: 'catching-up' }))).toBe('unsent');
    for (const held of [{ keysWaiting: 'cannot-send' }, { keysWaiting: 'too-large' }, { wrapBlocker: 'record-too-large' }] as const) expect(header(ready([], held))).toBe('problem');
  });
  it('says first that it is offline or at work, and counts what wasn\'t sent', () => {
    expect(syncIndicator({ ...idle, offline: true }, false, 2, false, sendingOf(ready([row(1), row(2)])))).toEqual({ kind: 'offline', count: 2 });
    expect(header(ready([row(1)]), { busy: true })).toBe('syncing');
    expect(header(ready([row(1, { [R[0]!]: no(), [R[1]!]: no() })]), { busy: true })).toBe('problem');
  });
  it('is not asked with sync off', () => expect(syncIndicator(idle, false, 1)).toEqual({ kind: 'synced' }));
});

describe('the header\'s words', () => {
  const draw = () => render(SyncIndicator, { props: {} }).body;
  it('lead to Settings, Sync while something isn\'t sent', () => {
    who.status = ready([row(1)]); const out = draw();
    expect(out).toContain('Not everything is sent yet'); expect(out).toContain('href="/settings/sync"'); expect(out).not.toContain('Up to date');
    who.status = ready([], { checks: [] }); expect(draw()).toContain('Not checked yet');
  });
  it('are words alone on a child\'s phone, and nothing while nothing is known', () => {
    who.role = 'child'; who.status = ready([row(1)]);
    expect(draw()).toContain('Not everything is sent yet'); expect(draw()).not.toContain('href=');
    who.status = { kind: 'loading' }; expect(draw()).not.toContain('class="sync'); who.role = 'guardian';
  });
});
