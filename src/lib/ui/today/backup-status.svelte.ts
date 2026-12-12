import type { ProfileSession } from '../../app/runtime';
import { shell } from '../shell/shell.svelte';
import { dismissReminder, type ExportState, readExportState, setReminderOff } from './export-reminder';

// The open profile's last verified export also informs the storage wording in This device. A failed read is distinct from
// never having exported. A refresh after a file is saved may finish before the initial read.
export function backupStatus(enabled: () => boolean = () => true) {
  const open = $derived(enabled() ? shell.snap.session : null);
  let owner = $state.raw<ProfileSession | null>(null);
  let saved = $state.raw<ExportState | null>(null);
  let loadFailed = $state(false);
  let choice = $state<'saving' | 'on' | 'off' | 'failed' | null>(null);
  let read = 0;

  async function refresh(): Promise<void> {
    const db = shell.db;
    const session = open;
    if (!db || !session) return;
    const request = ++read;
    loadFailed = false;
    try {
      const next = await readExportState(db, session.profile.id);
      if (request !== read) return;
      if ((choice === 'on' && next.off) || (choice === 'off' && !next.off)) choice = null;
      saved = next;
    } catch {
      if (request !== read) return;
      saved = null;
      if (choice !== 'saving') choice = null;
      loadFailed = true;
    }
  }

  $effect(() => {
    owner = open;
    saved = null;
    choice = null;
    loadFailed = false;
    if (!open) return;
    const reload = () => { void refresh(); };
    let active = true;
    let unsubscribe = () => {};
    window.addEventListener('focus', reload);
    if (import.meta.env.VITE_FATHOM_TARGET === 'desktop') {
      void import('../desktop/auto-backup-runner').then(({ onBackupRun }) => {
        if (active) { unsubscribe = onBackupRun(reload); reload(); }
      }, () => { if (active) reload(); });
    } else reload();
    return () => {
      active = false;
      owner = null;
      read++;
      unsubscribe();
      window.removeEventListener('focus', reload);
    };
  });

  async function change(action: 'on' | 'off' | { later: number }): Promise<boolean> {
    const db = shell.db;
    const session = open;
    if (!db || !session || owner !== session || !saved || choice === 'saving') return false;
    choice = 'saving';
    try {
      if (typeof action === 'string') await setReminderOff(db, session.profile.id, action === 'off');
      else await dismissReminder(db, session.profile.id, action.later);
    } catch {
      if (owner === session) choice = 'failed';
      return false;
    }
    if (owner !== session) return false;
    await refresh();
    if (owner !== session) return false;
    choice = saved && typeof action === 'string' ? (saved.off ? 'off' : 'on') : null;
    return true;
  }

  return {
    get saved() { return owner === open ? saved : null; },
    get loadFailed() { return owner === open && loadFailed; },
    get choice() { return owner === open ? choice : null; },
    refresh,
    change,
  };
}
