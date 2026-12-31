import { render } from 'svelte/server';
import { expect, it, vi } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { snapshotOf } from '../../../../test/fixtures/views';
import { SYNC_TRANSPORT_OFF, type SyncTransportStatus } from '../../app/sync-status';
import type { StorageView } from '../../views/storage';
import type { SyncPanel } from '../../views/sync';

// Sync details while some of the family's keys are still to come or to go (04 §5): it says whose, or what is read first, and doesn't say the device is caught up. The real SyncSection is rendered
// with only its data sources stood in for.
const mocks = vi.hoisted(() => ({ status: null as unknown, snapshot: null as unknown }));
const shown = vi.hoisted(() => ({ device: 'device' }));
vi.mock('../shell/shell.svelte', () => ({
  shell: { editsHeld: false, db: null, storagePersisted: async () => true, snap: { get profile() { return { id: 'p', person: 'person', device: shown.device, role: 'guardian' }; }, session: null, sessionState: null, profiles: [] } },
}));
vi.mock('./local-state.svelte', () => ({ localSettingsState: () => ({ get snapshot() { return mocks.snapshot; }, leftRelays: [], get status() { return mocks.status; }, refresh: () => undefined }) }));
vi.mock('./family-host.svelte', () => ({ familyHost: { waitingFor: () => null } }));
vi.mock('../plan/clock.svelte', () => ({ liveClock: () => ({ value: { nowSec: 0, tz: 'UTC' } }) }));
vi.mock('../../views', async (original) => ({
  ...(await original<typeof import('../../views')>()),
  storageView: () => ({ recordId: 'r', mode: 2, managing: true, canManage: true, heldBy: null, changesAvailable: false, publicMediaConsent: 'unknown', relays: [], media: [] } satisfies StorageView),
  syncPanel: () => ({ storageMode: 2, parked: [], refused: [], unconfirmed: 0, nextBatch: null, conflicts: [] } satisfies SyncPanel),
}));
import SyncSection from './SyncSection.svelte';

const s = scenario(); s.standardFamily(); s.fact('mumPhone', 'mum', 'family', { type: 'entry', item: '9a'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', title: 'Left apart', text: 'x' } }); mocks.snapshot = snapshotOf(s);
const lane = { total: 0, acceptedEnough: 0, acceptedEverywhere: 0, allTargetsRefused: 0, blocked: [], tooLarge: { count: 0, relays: [] } };
const text = (transport: Partial<SyncTransportStatus>): string => {
  mocks.status = { kind: 'ready', recordId: 'r', mode: 2, transport: { ...SYNC_TRANSPORT_OFF, network: 'running', publish: 'on', live: 'on', lastCatchUpAtSec: 1_700_000_000, ...transport }, lastBatchAtSec: null, readOnly: false,
    queue: { revision: 'q', configurationRevision: 'c', events: lane, blobs: lane, servers: [], mediaBelowQuorum: [], keyDeliveryRefusals: [] } };
  return render(SyncSection, { props: {} }).body.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
};

it('says what the keys wait for in place of being caught up, and that it is caught up once nothing waits', () => {
  expect(text({})).toMatch(/Last caught up with every server/);
  const held = text({ keysHeld: [s.fx.devices.dadPhone.pubkey] });
  expect(held).toMatch(/Waiting for the family’s new keys from Dad’s [^.]+\./); expect(held).not.toMatch(/caught up|up to date/i);
  const own = text({ ownKeysWait: true });
  expect(own).toContain('Reading what the family has sent, then sending this device’s keys.'); expect(own).not.toMatch(/caught up|up to date/i);
  expect(text({ keysRefused: 'too-large' })).not.toMatch(/caught up|up to date/i);
});

it('says what this device wrote that the family can’t read, with a way to each, and nothing where there is none', () => {
  expect(text({})).not.toContain('What the family can’t read');
  const full = snapshotOf(s), mine = [...full.ledger.facts.values()].find((fact) => fact.author === s.fx.devices.mumPhone.pubkey && fact.content.type === 'entry')!;
  mocks.snapshot = { ...full, ledger: { ...full.ledger, ownApart: new Set([mine.id, 'a'.repeat(64)]) } };
  const said = text({}); mocks.snapshot = full;
  expect(said).toMatch(/What the family can’t read One item written on this device .* Left apart .* One more item saved that way can’t be read on this device any more either\./);
});

it('on a removed device says so beside what the relays have accepted, and not otherwise', () => {
  expect(text({})).not.toContain('This device has been removed');
  const t = scenario(); t.standardFamily(); t.removeByIdentity('mumPhone', 'dadPhone', 'dad', '0'); t.batch('mumPhone');
  const full = mocks.snapshot;
  mocks.snapshot = snapshotOf(t); shown.device = t.fx.devices.dadPhone.pubkey;
  const said = text({}); mocks.snapshot = full; shown.device = 'device';
  for (const beside of ['Saved sync queue', 'Confirmed work', 'Last sync']) expect(said).toMatch(new RegExp(`${beside} This device has been removed from your family\\. Nothing new can be saved on it`));
});
