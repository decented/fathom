import { render } from 'svelte/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SYNC_TRANSPORT_OFF } from '../../app/sync-status';
import type { StorageView } from '../../views/storage';
import type { SyncPanel } from '../../views/sync';

// Repair on demand (spec 05 §6) in the Sync panel: an adult's button, on only while network sync runs on this device. The real SyncSection is rendered with
// only its data sources stood in for; what a press does is app/repair-now.test.ts.

const mocks = vi.hoisted(() => ({ role: 'guardian', mode: 2, network: 'running', readOnly: false }));

vi.mock('../shell/shell.svelte', () => ({
  shell: { editsHeld: false, db: null, storagePersisted: async () => true, get snap() { return { profile: { id: 'p', person: 'person', device: 'device', role: mocks.role },
    session: { closed: false, mediaConsentState: () => 'record' }, sessionState: null, profiles: [] }; } },
}));
vi.mock('./local-state.svelte', () => ({
  localSettingsState: () => ({ snapshot: { ledger: { ownApart: new Set(), devices: new Map(), record: { storage: { mode: 2 }, guardians: [], devices: {} } }, records: [] }, leftRelays: [], refresh: () => undefined,
    get status() { return { kind: 'ready', recordId: 'r', mode: 2, transport: { ...SYNC_TRANSPORT_OFF, network: mocks.network }, lastBatchAtSec: null, readOnly: mocks.readOnly,
      queue: { revision: 'q', configurationRevision: 'c', events: lane, blobs: lane, servers: [], mediaBelowQuorum: [], keyDeliveryRefusals: [] } }; } }),
}));
vi.mock('./family-host.svelte', () => ({ familyHost: { waitingFor: () => null } }));
vi.mock('../plan/clock.svelte', () => ({ liveClock: () => ({ value: { nowSec: 0, tz: 'UTC' } }) }));
vi.mock('../../views', async (original) => ({
  ...(await original<typeof import('../../views')>()),
  storageView: () => ({ recordId: 'r', mode: 2, managing: true, canManage: true, heldBy: null, changesAvailable: false, publicMediaConsent: 'unknown', relays: [], media: [] } satisfies StorageView),
  syncPanel: () => ({ storageMode: mocks.mode as 1 | 2, parked: [], refused: [], unconfirmed: 0, nextBatch: null, conflicts: [] } satisfies SyncPanel),
}));

import SyncSection from './SyncSection.svelte';

const lane = { total: 0, acceptedEnough: 0, acceptedEverywhere: 0, allTargetsRefused: 0, blocked: [], tooLarge: { count: 0, relays: [] } };
const button = (): string | null => /<button[^>]*>\s*Check and repair now\s*<\/button>/.exec(render(SyncSection, { props: {} }).body)?.[0] ?? null;
beforeEach(() => { Object.assign(mocks, { role: 'guardian', mode: 2, network: 'running', readOnly: false }); });

describe('Sync details: check and repair now', () => {
  it('is an adult\'s, in a family that syncs', () => {
    expect(button()).not.toBeNull(); expect(button()).not.toContain('disabled');
    mocks.role = 'child'; expect(button()).toBeNull();
    mocks.role = 'guardian'; mocks.mode = 1; expect(button()).toBeNull();
  });
  it('is off while network sync is not running here, or another tab has the profile', () => {
    mocks.network = 'waiting'; expect(button()).toContain('disabled');
    mocks.network = 'running'; mocks.readOnly = true; expect(button()).toContain('disabled');
  });
});
