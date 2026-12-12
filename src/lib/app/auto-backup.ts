import { contentsFingerprint, type Clock, type Rng } from '../core';
import { exportRefusal, type ExportDeps, makeExportTo, noteExported } from './backup';
import type { DeviceDb } from './device-db';
import type { SessionHost } from './runtime-ports';

// Automatic backup (spec 05 §9, 14 §5; plan M5 task 9), for the desktop app. The encrypted export, wrapped from the device key so no signer is asked, goes to a folder the person chose in the
// native dialog, which only the shell knows. It runs while the app is open and this profile is unlocked: when something has changed, at most once in 24 hours. It is offered to guardians and
// adults only (the header never goes to a child, 05 §9), and never touches the network. A plaintext calendar is never written this way. Failing is quiet: the shell keeps why, Settings
// says so, and the next check tries again.

export const BACKUP_INTERVAL_SEC = 24 * 60 * 60;

export interface BackupGrant {
  enabled: boolean;
  folder: string | null;
  lastOk: number | null;
  fingerprint: string | null;
  /** Whether a backup of this profile is in the folder now: "nothing changed" means nothing only if the file is still there. */
  hasFile: boolean;
}

export interface BackupShellFile {
  write(bytes: Uint8Array): Promise<void>;
  written(): { size: number; read(offset: number, length: number): Promise<Uint8Array> };
  /** `damaged`: blobs left out of the file (05 §9). While there are any, the shell prunes nothing. */
  commit(fingerprint: string, damaged: number): Promise<unknown>;
  abort(reason: 'failed' | 'unverified' | 'stopped'): Promise<void>;
}

/** The shell's side (`platform/desktop/files.ts`): the page can ask, but cannot name a folder or a file. */
export interface BackupShell {
  status(profile: string): Promise<BackupGrant>;
  begin(profile: string): Promise<BackupShellFile>;
  /** What stopped a run before it had a file, so Settings can say. */
  note(profile: string, reason: 'failed'): Promise<void>;
}

export type BackupRun =
  /** Written, verified and in place. */
  | 'done'
  /** Off, or no folder has been chosen. */
  | 'off'
  /** Less than 24 hours since the last good one. */
  | 'not-due'
  /** Nothing has changed since the last good one, and it is still in the folder. */
  | 'unchanged'
  /** This profile can't export now (a child, an unfinished add-a-child, no family yet): no attempt, and not a failure. */
  | 'refused'
  /** It didn't finish; the shell keeps why, for Settings. */
  | 'failed'
  /** The profile locked or closed while it ran, or the person changed the folder or turned it off. Nothing is kept, and it isn't a failure. */
  | 'stopped';

export interface BackupDeps extends ExportDeps {
  clock: Clock;
  rng: Rng;
  db: Pick<DeviceDb, 'putSetting'>;
  shell: BackupShell;
  /** Whether the profile is still open and unlocked. */
  open(): boolean;
  /** Back up now: the 24 hours and the "nothing changed" check don't apply. */
  force?: boolean;
}

/** Runs one check (and, if it is due, one backup) for the open profile. Whatever stops it, Settings hears: the shell for what stopped a run in the shell, `note` for anything before that. */
export async function runBackup(host: SessionHost, deps: BackupDeps): Promise<BackupRun> {
  try {
    return await check(host, deps);
  } catch {
    if (!deps.open()) return 'stopped';
    await deps.shell.note(host.profile.id, 'failed').catch(() => undefined);
    return 'failed';
  }
}

async function check(host: SessionHost, deps: BackupDeps): Promise<BackupRun> {
  const id = host.profile.id;
  if (!deps.open()) return 'stopped';
  if ((await exportRefusal(host)) !== null) return 'refused';
  if (!deps.open()) return 'stopped';
  const grant = await deps.shell.status(id);
  if (!deps.open()) return 'stopped';
  if (!grant.enabled || grant.folder === null) return 'off';
  const now = deps.clock.nowSeconds();
  // A clock set back never holds a backup up.
  if (!deps.force && grant.lastOk !== null && now >= grant.lastOk && now - grant.lastOk < BACKUP_INTERVAL_SEC) return 'not-due';
  const record = host.fathom().snapshot()?.records.at(-1);
  if (!record) return 'refused';
  const fingerprint = await contentsFingerprint({ store: host.store, keyStore: host.keyStore, person: host.profile.person, familyId: record.familyId });
  if (!deps.open()) return 'stopped';
  if (!deps.force && grant.lastOk !== null && grant.fingerprint === fingerprint && grant.hasFile) return 'unchanged';

  let file: BackupShellFile;
  try {
    file = await deps.shell.begin(id);
  } catch {
    if (!deps.open()) return 'stopped';
    return 'failed'; // the shell noted why (a missing folder, say); nothing was written
  }
  // The shell has ended the ticket under this run because the person changed the folder or turned it off.
  let ended = false;
  const watch = <T>(step: Promise<T>): Promise<T> => step.catch((e: unknown) => {
    if (e instanceof Error && e.name === 'no_ticket') ended = true;
    throw e;
  });
  const stopped = (): boolean => !deps.open() || ended;
  const abort = (reason: 'failed' | 'unverified' | 'stopped'): Promise<void> => file.abort(reason).catch(() => undefined); // a write that failed has already ended the ticket
  try {
    if (stopped()) {
      await abort('stopped');
      return 'stopped';
    }
    const made = await makeExportTo(host, deps, () =>
      Promise.resolve({
        sink: {
          write: (bytes: Uint8Array) => {
            if (!deps.open()) throw new Error('backup: the profile closed');
            return watch(file.write(bytes));
          },
        },
        written: () => {
          const { size, read } = file.written();
          return Promise.resolve({ size, read: (offset: number, length: number) => watch(read(offset, length)) });
        },
        inMemory: false,
      }),
    );
    if (stopped()) {
      await abort('stopped');
      return 'stopped';
    }
    if (!made.ok) {
      await abort(made.reason === 'unverified' ? 'unverified' : 'failed');
      return made.reason === 'child' || made.reason === 'add-child-unfinished' || made.reason === 'no-family' ? 'refused' : 'failed';
    }
    await watch(file.commit(fingerprint, made.written.damaged));
  } catch {
    await abort(stopped() ? 'stopped' : 'failed');
    return stopped() ? 'stopped' : 'failed';
  }
  // spec 05 §9: a good backup counts as an export for the reminder. A profile removed in that moment has no reminder to keep.
  if (deps.open()) await noteExported(deps.db, deps.clock, id);
  return 'done';
}
