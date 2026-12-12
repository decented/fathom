import { describe, expect, it } from 'vitest';
import type { BackupStatus } from '../../platform/desktop/files';
import { backupProblem, backupStateId, damagedCount } from './auto-backup-state';

const status = (over: Partial<BackupStatus> = {}): BackupStatus => ({ enabled: true, folder: '/f', lastOk: 1, failure: null, fingerprint: null, damaged: 0, hasFile: true, ...over });
const view = (over: Partial<Parameters<typeof backupStateId>[0]> = {}) => ({ status: status(), busy: false, refused: false, unread: false, ...over });

describe('what Settings says about automatic backup (spec 05 §9)', () => {
  it('says something when the shell could not say, and nothing while it has not answered yet', () => {
    expect(backupStateId(view({ status: null }))).toBeNull();
    expect(backupProblem(view({ status: null }))).toBe(false);
    expect(backupStateId(view({ status: null, unread: true }))).toBe('backup.auto.state.failed');
    expect(backupProblem(view({ status: null, unread: true }))).toBe(true);
  });

  it('names each failure, and any other as one that did not finish', () => {
    expect(backupStateId(view({ status: status({ failure: 'missing' }) }))).toBe('backup.auto.state.missing');
    expect(backupStateId(view({ status: status({ failure: 'unwritable' }) }))).toBe('backup.auto.state.unwritable');
    expect(backupStateId(view({ status: status({ failure: 'full' }) }))).toBe('backup.auto.state.full');
    expect(backupStateId(view({ status: status({ failure: 'unverified' }) }))).toBe('backup.auto.state.failed');
    expect(backupProblem(view({ status: status({ failure: 'full' }) }))).toBe(true);
  });

  it('on, off, busy', () => {
    expect(backupStateId(view())).toBe('backup.auto.state.on');
    expect(backupStateId(view({ status: status({ enabled: false }) }))).toBe('backup.auto.state.off');
    expect(backupStateId(view({ busy: true }))).toBe('backup.auto.state.busy');
    expect(backupProblem(view())).toBe(false);
  });

  it('gives the damaged count for its own sentence, which stands beside the state', () => {
    expect(damagedCount(null)).toBe(0);
    expect(damagedCount(status())).toBe(0);
    expect(damagedCount(status({ damaged: 2 }))).toBe(2);
    expect(backupStateId(view({ status: status({ damaged: 2 }) }))).toBe('backup.auto.state.on');
  });
});
