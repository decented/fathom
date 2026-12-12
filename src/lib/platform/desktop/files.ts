import { fromBase64, toBase64 } from '../../core/bytes';
import { tauriInvoke } from './vault';

/** Files through the desktop shell (spec 14 §3 `Files`, §5; plan M5 task 9; src-tauri/src/files.rs). The shell opens each native dialog itself and keeps what it answers: this page never names a
 * path, and holds only a ticket for the one file the person chose. The one path it is told is the backup folder's, to show in Settings. Bytes cross as base64, a chunk at a time. Only the desktop build loads this module. */

type Invoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>;
export type FileKind = 'export' | 'ics' | 'proof';

/** The shell's refusal as an error named by its code (`missing`, `unwritable`, `full`, `busy`, `off`, `no_ticket`, `invalid`, `failed`). */
function named(reason: unknown): Error {
  return Object.assign(new Error('The desktop shell refused a file operation'), { name: typeof reason === 'string' ? reason : 'failed' });
}

export interface DesktopSaving {
  readonly name: string;
  write(bytes: Uint8Array): Promise<void>;
  /** How many bytes have been written so far, and a way to read them back. */
  written(): { size: number; read(offset: number, length: number): Promise<Uint8Array> };
  /** Gives the name it was saved under, which can differ from `name` if that name was taken meanwhile. */
  finish(): Promise<string>;
  close(): Promise<void>;
}

export interface DesktopOpened {
  readonly name: string;
  readonly size: number;
  read(offset: number, length: number): Promise<Uint8Array>;
  close(): Promise<void>;
}

export interface BackupStatus {
  readonly enabled: boolean;
  readonly folder: string | null;
  readonly lastOk: number | null;
  readonly failure: string | null;
  readonly fingerprint: string | null;
  /** How many blobs the last good backup left out as damaged: while this isn't 0 nothing is pruned (05 §9). */
  readonly damaged: number;
  /** Whether a backup of this profile is in the folder now. */
  readonly hasFile: boolean;
}

export interface DesktopBackup {
  status(profile: string): Promise<BackupStatus>;
  /** Opens the folder dialog; null when the person cancels. */
  chooseFolder(profile: string): Promise<BackupStatus | null>;
  setEnabled(profile: string, on: boolean): Promise<BackupStatus>;
  forget(profile: string): Promise<void>;
  /** Begins a backup of this profile: the shell picks the folder (the grant) and the name. */
  begin(profile: string): Promise<DesktopBackupFile>;
  /** What stopped a run before it had a file, for Settings. */
  note(profile: string, reason: 'failed'): Promise<void>;
}

export interface DesktopBackupFile {
  write(bytes: Uint8Array): Promise<void>;
  written(): { size: number; read(offset: number, length: number): Promise<Uint8Array> };
  commit(fingerprint: string, damaged: number): Promise<BackupStatus>;
  abort(reason: 'failed' | 'unverified' | 'stopped'): Promise<void>;
}

function call(invoke: Invoke) {
  return async <T>(command: string, args?: Record<string, unknown>): Promise<T> => {
    try { return await invoke(command, args) as T; }
    catch (reason) { throw named(reason); }
  };
}

function writer(run: ReturnType<typeof call>, ticket: string) {
  let size = 0;
  const read = async (offset: number, length: number): Promise<Uint8Array> => fromBase64(await run<string>('files_read', { ticket, offset, length }));
  return {
    async write(bytes: Uint8Array): Promise<void> {
      await run('files_write', { ticket, offset: size, data: toBase64(bytes) });
      size += bytes.length;
    },
    written: () => ({ size, read }),
  };
}

export function desktopFiles(invoke: Invoke) {
  const run = call(invoke);
  return {
    /** Opens the save dialog; null when the person cancels. */
    async beginSave(kind: FileKind, name: string): Promise<DesktopSaving | null> {
      const saving = await run<{ ticket: string; name: string } | null>('files_begin_save', { kind, name });
      if (saving === null) return null;
      const { ticket } = saving;
      return {
        name: saving.name,
        ...writer(run, ticket),
        finish: () => run<string>('files_finish', { ticket }),
        close: async () => { await run('files_close', { ticket }); },
      };
    },
    /** Opens the open dialog; null when the person cancels. */
    async beginOpen(kind: FileKind): Promise<DesktopOpened | null> {
      const opened = await run<{ ticket: string; name: string; size: number } | null>('files_begin_open', { kind });
      if (opened === null) return null;
      const { ticket } = opened;
      return {
        name: opened.name,
        size: opened.size,
        read: async (offset, length) => fromBase64(await run<string>('files_read', { ticket, offset, length })),
        close: async () => { await run('files_close', { ticket }); },
      };
    },
  };
}

export function desktopBackup(invoke: Invoke): DesktopBackup {
  const run = call(invoke);
  return {
    status: (profile) => run('backup_status', { profile }),
    chooseFolder: (profile) => run('backup_choose_folder', { profile }),
    setEnabled: (profile, on) => run('backup_set_enabled', { profile, on }),
    forget: async (profile) => { await run('backup_forget', { profile }); },
    note: async (profile, reason) => { await run('backup_note', { profile, reason }); },
    async begin(profile) {
      const ticket = await run<string>('backup_begin', { profile });
      return {
        ...writer(run, ticket),
        commit: (fingerprint, damaged) => run('backup_commit', { ticket, fingerprint, damaged }),
        abort: async (reason) => { await run('backup_abort', { ticket, reason }); },
      };
    },
  };
}

export { tauriInvoke };
