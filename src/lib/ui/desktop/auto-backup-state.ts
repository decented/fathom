import type { MessageId } from '../t';
import type { BackupStatus } from '../../platform/desktop/files';

// What Settings says about automatic backup (spec 05 §9), from what the shell says. Only the desktop build loads this module.

export interface BackupView {
  status: BackupStatus | null;
  busy: boolean;
  refused: boolean;
  /** The shell couldn't say: not the same as not having answered yet. */
  unread: boolean;
}

const FAILURES: Readonly<Record<string, MessageId>> = {
  missing: 'backup.auto.state.missing',
  unwritable: 'backup.auto.state.unwritable',
  full: 'backup.auto.state.full',
};

export function backupStateId(v: BackupView): MessageId | null {
  if (v.status === null) return v.unread ? 'backup.auto.state.unread' : null;
  if (v.busy) return 'backup.auto.state.busy';
  if (v.refused) return 'backup.auto.state.refused';
  if (v.status.failure !== null) return FAILURES[v.status.failure] ?? 'backup.auto.state.failed';
  return v.status.enabled ? 'backup.auto.state.on' : 'backup.auto.state.off';
}

export const backupProblem = (v: BackupView): boolean => !v.busy && (v.unread || v.refused || v.status?.failure != null);

/** How many blobs the last good backup left out; while it isn't 0 the older backups are all kept. */
export const damagedCount = (status: BackupStatus | null): number => status?.damaged ?? 0;
