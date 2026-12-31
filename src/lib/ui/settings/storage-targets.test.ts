import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import StorageTargets from './StorageTargets.svelte';
import { t } from '../t';

vi.mock('$app/navigation', () => ({ goto: () => undefined }));

const RELAY = 'wss://relay.example';
const storage = { relays: [{ id: RELAY, address: RELAY, aliases: [], connection: 'supported', problem: null }], media: [] };
const shown = (check: object): string => render(StorageTargets, { props: { storage, prefix: 'x', active: true, checks: [{ endpoint: RELAY, checkedAtSec: 1, paged: false, ...check }], when: () => 'today' } as never }).body;

describe('a relay in Settings, Sync', () => {
  it('says that it doesn\'t pass on removals only where that is so (spec 04 §5)', () => {
    expect(shown({ noNotices: true })).toContain(t('sync.panel.relayNoNotices')); expect(shown({})).not.toContain(t('sync.panel.relayNoNotices')); expect(shown({})).toContain('today');
  });
});
