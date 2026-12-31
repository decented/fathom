import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import { SYNC_TRANSPORT_OFF } from '../../app/sync-status';
import type { StorageView } from '../../views/storage';
import type { SyncPanel } from '../../views/sync';

// Sync details names the relays that refused a private delivery to the family's devices (keys and shared copies sent as gift wraps), with the reason each
// gave, as plain text. Only data this device already holds is shown: the receipt note kept on the queue row. The real SyncSection is rendered with only its
// data sources stood in for.

const mocks = vi.hoisted(() => ({ status: null as unknown }));

vi.mock('../shell/shell.svelte', () => ({
  shell: { editsHeld: false, db: null, storagePersisted: async () => true, snap: { profile: { id: 'p', person: 'person', device: 'device', role: 'guardian' }, session: null, sessionState: null, profiles: [] } },
}));
vi.mock('./local-state.svelte', () => ({
  localSettingsState: () => ({ get snapshot() { return { ledger: { ownApart: new Set(), devices: new Map(), record: { storage: { mode: 2 }, guardians: [], devices: {} } }, records: [] }; }, get status() { return mocks.status; }, refresh: () => undefined }),
}));
vi.mock('./family-host.svelte', () => ({ familyHost: { waitingFor: () => null } }));
vi.mock('../plan/clock.svelte', () => ({ liveClock: () => ({ value: { nowSec: 0, tz: 'UTC' } }) }));
vi.mock('../../views', async (original) => ({
  ...(await original<typeof import('../../views')>()),
  storageView: () => ({ recordId: 'r', mode: 2, managing: true, canManage: true, heldBy: null, changesAvailable: false, publicMediaConsent: 'unknown', relays: [], media: [] } satisfies StorageView),
  syncPanel: () => ({ storageMode: 2, parked: [], refused: [], unconfirmed: 0, nextBatch: null, conflicts: [] } satisfies SyncPanel),
}));

import SyncSection from './SyncSection.svelte';

const lane = { total: 0, acceptedEnough: 0, acceptedEverywhere: 0, allTargetsRefused: 0, blocked: [], tooLarge: { count: 0, relays: [] } };
function ready(keyDeliveryRefusals: { endpoint: string; note: string | null }[]): void {
  mocks.status = { kind: 'ready', recordId: 'r', mode: 2, transport: SYNC_TRANSPORT_OFF, lastBatchAtSec: null, readOnly: false,
    queue: { revision: 'q', configurationRevision: 'c', events: lane, blobs: lane, servers: [], mediaBelowQuorum: [], keyDeliveryRefusals } };
}
const flat = (body: string): string => body.replace(/<[^>]*>/g, ' ').replace(/&#39;|&#x27;/g, "'").replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ');
const draw = (): { body: string; text: string } => { const { body } = render(SyncSection, { props: {} }); return { body, text: flat(body) }; };

describe('Sync details: relays that refused a key delivery', () => {
  it('names each refusing relay by host only, with the reason it gave, the prefix in plain English and the rest as received', () => {
    ready([
      { endpoint: 'wss://relay.example.org/vault/?token=secret', note: 'blocked: not on the allow list' },
      { endpoint: 'wss://other.example.net:8443', note: 'rate-limited: slow down' },
    ]);
    const { text } = draw();
    expect(text).toContain('relay.example.org: Blocked: not on the allow list');
    expect(text).toContain('other.example.net:8443: Too many requests: slow down');
    expect(text).not.toContain('token=secret');
    expect(text).not.toContain('/vault');
    expect(text).not.toMatch(/wss:\/\/(relay\.example\.org|other\.example\.net)/);
  });

  it('shows the reason as plain text, trimmed to 120 characters, and keeps an unmapped prefix as received', () => {
    ready([
      { endpoint: 'wss://one.example', note: 'blocked: <b>bold</b> <img src=x onerror=alert(1)> ' + 'x'.repeat(300) },
      { endpoint: 'wss://two.example', note: 'custom-thing: kept as received' },
    ]);
    const { body, text } = draw();
    expect(body).not.toContain('<b>bold</b>');
    expect(body).not.toContain('<img src=x');
    expect(text).toContain('<b>bold</b>');
    expect(text).toContain('custom-thing: kept as received');
    const line = /one\.example: Blocked: ([^\n]*?)(?= two\.example|$)/.exec(text)![1]!;
    expect(line.length).toBeLessThanOrEqual(120);
    expect(line.endsWith('…')).toBe(true);
  });

  it('says so when a relay gave no reason, and shows nothing when nothing was refused', () => {
    ready([{ endpoint: 'wss://quiet.example', note: null }]);
    expect(draw().text).toContain('quiet.example: no reason given');
    ready([]);
    expect(draw().text).not.toMatch(/refused a private delivery|no reason given/);
  });

  it('does not break when a relay answers with an Object property name as its prefix', () => {
    ready([{ endpoint: 'wss://one.example', note: 'constructor: x' }, { endpoint: 'wss://two.example', note: 'hasOwnProperty: y' }]);
    const { text } = draw();
    expect(text).toContain('one.example: constructor: x');
    expect(text).toContain('two.example: hasOwnProperty: y');
    expect(text).not.toContain('native code');
  });

  it('lists at most three relays, then says how many more', () => {
    ready(['a', 'b', 'c', 'd', 'e'].map((name) => ({ endpoint: `wss://${name}.example`, note: 'error: boom' })));
    const { text } = draw();
    for (const name of ['a', 'b', 'c']) expect(text).toContain(`${name}.example: Relay error: boom`);
    for (const name of ['d', 'e']) expect(text).not.toContain(`${name}.example`);
    expect(text).toContain('and 2 more');
  });

  it('shows a relay once, even when two of its addresses differ only by path', () => {
    ready([{ endpoint: 'wss://same.example/a', note: 'blocked: one' }, { endpoint: 'wss://same.example/b', note: 'blocked: two' }]);
    expect(draw().text.match(/same\.example:/g)).toHaveLength(1);
  });
});
