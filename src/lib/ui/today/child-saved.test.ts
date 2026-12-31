import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import type { SyncPanel } from '../../views/sync';
import { everythingSaved } from './child-saved';

// A child has no sync page and no export, so Today and the header offer neither. Today says everything is saved only while nothing is refused,
// held back or failing.
const who = vi.hoisted(() => ({ role: 'child' as 'child' | 'guardian' }));
vi.mock('../shell/shell.svelte', () => ({ shell: { snap: { get profile() { return { role: who.role, person: 'p', device: 'd' }; }, sessionState: { scheduler: { waiting: [], offline: false, busy: false }, signerNeedsTap: false } } } }));
vi.mock('../log/live.svelte', () => ({ liveSnapshot: () => ({ value: { ledger: { record: { storage: { mode: 1 }, devices: {} } } } }) }));
const { default: SyncIndicator } = await import('../shell/SyncIndicator.svelte');

const panel = (parked: SyncPanel['parked'] = [], storageMode: 1 | 2 | 3 = 1) => ({ parked, storageMode });
const session = (reason?: 'signer-refused' | 'key-lost') => ({ signerNeedsTap: false, keyLost: false, scheduler: { offline: false, busy: false, waiting: reason ? [{ what: 'x', reason }] : [] } }) as unknown as Parameters<typeof everythingSaved>[1];

describe('whether a child’s Today can say everything is saved', () => {
  it('can, with nothing held back, including changes still to be confirmed', () => expect(everythingSaved(panel(), session())).toBe(true));
  it('cannot when a change was refused', () => expect(everythingSaved(panel([{ group: 'refused', count: 1, final: false }]), session())).toBe(false));
  it('cannot when something needs a grown-up', () => {
    expect(everythingSaved(panel(), session('signer-refused'))).toBe(false);
    expect(everythingSaved(panel(), session('key-lost'))).toBe(false);
    expect(everythingSaved(panel([], 3), session())).toBe(false);
  });
});

describe('the header mark', () => {
  const draw = () => render(SyncIndicator, { props: {} }).body;
  it('is words only in a child’s profile', () => {
    who.role = 'child';
    expect(draw()).toContain('Up to date on this device');
    expect(draw()).not.toContain('href=');
  });
  it('is a link for a guardian', () => {
    who.role = 'guardian';
    expect(draw()).toContain('href="/settings/sync"');
  });
});

describe('Today', () => {
  const today = readFileSync(new URL('./TodayScreen.svelte', import.meta.url), 'utf8');
  it('gives a child the one line, and neither the export line nor the sync link', () => {
    expect(today).toContain("<p class=\"sync\">{t('today.allSaved')}</p>");
    expect(today).toContain("{#if !child}<a href={SYNC_PANEL_HREF}>{t('today.syncDetails')}</a>{/if}");
    expect(today).toContain('{#if !child && backup.loadFailed}');
  });
});
