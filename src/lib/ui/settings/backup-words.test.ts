import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';

// What the app says about getting back to what was written: a backup file, or another device of one's own. Fathom can't set up a new device from the relays alone (spec 01 §4).
const who = vi.hoisted(() => ({ role: 'guardian' as 'guardian' | 'adult' | 'child', mode: 2 as 1 | 2 }));
vi.mock('../shell/shell.svelte', () => ({ shell: { db: null, setup: null, snap: { get profile() { return { id: 'p', role: who.role, person: 'p', device: 'd' }; }, session: null, sessionState: null, profiles: [] } } }));
vi.mock('../log/live.svelte', () => ({ liveSnapshot: () => ({ get value() { return { ledger: { record: { storage: { mode: who.mode } } } }; } }) }));
vi.mock('../today/backup-status.svelte', () => ({ backupStatus: () => ({ saved: { off: false, lastExportAt: null }, choice: null, loadFailed: false, refresh: async () => {}, change: async () => {} }) }));
vi.mock('../plan/clock.svelte', () => ({ liveClock: () => ({ value: { nowSec: 0, tz: 'UTC' } }) }));
vi.mock('../setup/flow.svelte', () => ({ setupFlow: { focused: () => null, restoreId: null } }));

import UsedBefore from '../setup/UsedBefore.svelte';
import BackupSection from './BackupSection.svelte';

const NO_FILE = 'If you lose your only device and have no backup file, you can’t open what you wrote again, even with the same Signet. Sync alone doesn’t bring it back.';
const flat = (body: string): string => body.replace(/<!--[\s\S]*?-->|<[^>]*>/g, ' ').replace(/&#39;|&#x27;/g, "'").replace(/\s+/g, ' ');

describe('a way back is only promised where there is one', () => {
  it('whoever used Fathom before is asked for the file, and not sent to the relays', () => {
    const out = flat(render(UsedBefore, { props: {} }).body);
    expect(out).toContain('restore from your export file first');
    expect(out).not.toMatch(/relays/);
  });
  it.each([['guardian', 1], ['guardian', 2], ['adult', 1], ['adult', 2]] as const)('Settings, Backup says what a lost only device means without a file (%s, mode %i)', (role, mode) => {
    who.role = role; who.mode = mode;
    expect(flat(render(BackupSection, { props: {} }).body)).toContain(NO_FILE);
  });
  it('a child makes no backup and isn\'t told of one', () => {
    who.role = 'child';
    expect(flat(render(BackupSection, { props: {} }).body)).not.toContain(NO_FILE);
  });
  it('the reminder on Today says it too', () => {
    expect((JSON.parse(readFileSync('messages/en-GB.json', 'utf8')) as Record<string, string>)['today.exportSynced']).toMatch(/if you lose your only device without one, you can’t open what you wrote again/);
  });
  it('Settings, Storage asks for an export also once sync is on', () => {
    const words = JSON.parse(readFileSync('messages/en-GB.json', 'utf8')) as Record<string, string>;
    expect(words['storage.syncStart']).not.toMatch(/until then/i);
    expect(words['storage.syncStart']).toMatch(/sync alone doesn’t bring back/);
  });
});
