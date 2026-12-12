import type { DeviceDb } from '../../app/device-db';
import type { ProfileSession } from '../../app/runtime';
import { APP_VERSION } from '../settings/about';

// Runs automatic backup in the desktop app (spec 05 §9, 14 §5): at unlock, then on a timer, while a profile is open and unlocked. Only the desktop build loads this module (root.ts compares the
// build target inline). The export code is loaded when a check first runs, so it isn't part of the page's start. There is one window, so the writer rule isn't needed, and a backup does not
// touch the network; the shell refuses a second backup of a profile while one is being written.

type Win = Window & typeof globalThis;

/** How often an open, unlocked profile looks to see whether a backup is due. */
const CHECK_MS = 60 * 60 * 1000;

let running: ((force: boolean) => Promise<string>) | null = null;
const listeners = new Set<() => void>();

/** Settings' Back up now: runs one, whatever the time since the last. */
export const backUpNow = (): Promise<string> => (running ? running(true) : Promise.resolve('refused'));
/** Told when a run ends, so Settings can show the new state. */
export function onBackupRun(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function startAutoBackup(win: Win, deps: { db: Pick<DeviceDb, 'putSetting'>; subscribe(listener: (session: ProfileSession | null) => void): () => void }): () => void {
  let session: ProfileSession | null = null;
  let busy: Promise<string> | null = null;
  let busyForced = false;
  let busyFor: ProfileSession | null = null;
  const run = async (open: ProfileSession, force: boolean): Promise<string> => {
    if (open.profile.role === 'child' || open.state().finishingRestore) return 'refused';
    const [{ runBackup }, { desktopBackup, tauriInvoke }, { cryptoRng, systemClock }] = await Promise.all([import('../../app/auto-backup'), import('../../platform/desktop/files'), import('../../core')]);
    if (session !== open || open.closed) return 'stopped';
    return open.withHost((host) => runBackup(host, { clock: systemClock, rng: cryptoRng, app: `fathom ${APP_VERSION}`, db: deps.db, shell: desktopBackup(tauriInvoke(win)), open: () => !open.closed && session === open, force }));
  };
  const once = async (force: boolean): Promise<string> => {
    const requested = session;
    if (!requested || requested.closed) return 'refused';
    // A manual request can join another manual run for this session. It cannot join an
    // automatic check that may do nothing, or transfer its override to the next person.
    while (busy) {
      if (busyFor === requested && (!force || busyForced)) return busy;
      await busy;
      if (session !== requested || requested.closed) return 'stopped';
    }
    busyFor = requested;
    busyForced = force;
    busy = run(requested, force).catch(() => 'failed').finally(() => {
      busy = null;
      busyFor = null;
      for (const l of [...listeners]) l();
    });
    return busy;
  };
  running = once;
  const off = deps.subscribe((next) => {
    session = next;
    if (next) void once(false);
  });
  const timer = win.setInterval(() => void once(false), CHECK_MS);
  return () => {
    off();
    win.clearInterval(timer);
    session = null;
    running = null;
  };
}

/** Removing a profile forgets its grant (the files in the folder stay): every way a profile leaves the device goes through the registry's `removeProfile`. */
export function forgettingDb<D extends Pick<DeviceDb, 'removeProfile'>>(win: Win, db: D): D {
  const remove = db.removeProfile.bind(db);
  return Object.assign(db, {
    removeProfile: async (id: string) => {
      await remove(id);
      try {
        const { desktopBackup, tauriInvoke } = await import('../../platform/desktop/files');
        await desktopBackup(tauriInvoke(win)).forget(id);
      } catch {
        // Nothing runs under a grant whose profile has gone; a stale one holds only a folder path.
      }
    },
  });
}
