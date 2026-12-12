<script lang="ts">
  import { localParts } from '../../views';
  import { longDate } from '../log/format';
  import { liveClock } from '../plan/clock.svelte';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import type { BackupStatus } from '../../platform/desktop/files';
  import { desktopBackup, tauriInvoke } from '../../platform/desktop/files';
  import { backupProblem, backupStateId, damagedCount } from './auto-backup-state';
  import { backUpNow, onBackupRun } from './auto-backup-runner';

  // Automatic backup in Settings (spec 05 §9, 14 §5; desktop only, guardians and adults only: BackupSection shows this only then). The folder and the file names are the shell's; this page asks.
  const ticking = liveClock();
  const session = $derived(shell.snap.session);
  const backup = desktopBackup(tauriInvoke(window));

  let status = $state.raw<BackupStatus | null>(null);
  let busy = $state(false);
  let refused = $state(false);
  let unread = $state(false);
  let heading = $state<HTMLHeadingElement>();
  let active = false;
  let revision = 0;

  async function refresh(): Promise<void> {
    const open = session;
    if (!active || !open || open.closed) return;
    const request = ++revision;
    const result = await backup.status(open.profile.id).catch(() => null);
    if (request !== revision || open !== session || open.closed) return;
    unread = result === null;
    status = result;
  }
  $effect(() => {
    active = true;
    void refresh();
    const off = onBackupRun(() => void refresh());
    return () => { active = false; revision++; off(); };
  });

  async function act(step: (id: string) => Promise<BackupStatus | null>): Promise<BackupStatus | null> {
    const open = session;
    if (!active || !open || open.closed || busy) return null;
    busy = true;
    refused = false;
    try {
      const next = await step(open.profile.id);
      if (!active || open !== session || open.closed) return null;
      if (next) { revision++; unread = false; status = next; }
      return next;
    } catch (e) {
      console.error(e);
      await refresh();
      return null;
    } finally {
      busy = false;
    }
  }

  const choose = (): Promise<BackupStatus | null> => act((id) => backup.chooseFolder(id));

  async function toggle(event: Event & { currentTarget: HTMLInputElement }): Promise<void> {
    const box = event.currentTarget;
    const on = box.checked;
    const open = session;
    // Off until a folder is chosen in the dialog: turning it on with none asks for one, and cancelling leaves it off.
    if (on && !status?.folder && !(await choose())) { box.checked = false; return; }
    if (!active || !open || open.closed || open !== session) return;
    await act((id) => backup.setEnabled(id, on));
    box.checked = status?.enabled === true;
  }

  async function now(): Promise<void> {
    if (!active || !session || session.closed || busy || !status?.enabled) return;
    busy = true;
    refused = false;
    try {
      const out = await backUpNow();
      refused = out === 'refused';
    } finally {
      busy = false;
      await refresh();
    }
  }

  const lastOk = $derived(status?.lastOk != null ? localParts(status.lastOk, ticking.value.tz) : null);
  const stateId = $derived(backupStateId({ status, busy, refused, unread }));
  const problem = $derived(backupProblem({ status, busy, refused, unread }));
  const damaged = $derived(damagedCount(status));
</script>

<section aria-labelledby="auto-h">
  <h2 id="auto-h" tabindex="-1" bind:this={heading}>{t('backup.auto.title')}</h2>
  <p>{t('backup.auto.help')}</p>
  <label class="choice">
    <input type="checkbox" checked={status?.enabled === true} disabled={status === null || busy} onchange={(e) => void toggle(e)} />
    <span><span class="choice-name">{t('backup.auto.toggle')}</span></span>
  </label>
  {#if status}
    <dl>
      <dt>{t('backup.auto.folder')}</dt>
      <dd>{status.folder ?? t('backup.auto.noFolder')}</dd>
      <dt>{t('backup.auto.last')}</dt>
      <dd>{lastOk ? t('backup.auto.lastAt', { date: longDate(lastOk.date), time: lastOk.time }) : t('backup.auto.never')}</dd>
    </dl>
  {/if}
  {#if stateId}<p role="status" class={problem ? 'problem' : 'ok'}>{t(stateId)}</p>{/if}
  {#if unread}
    <button type="button" onclick={() => { heading?.focus(); void refresh(); }}>{t('common.retry')}</button>
  {/if}
  {#if damaged > 0}<p class="problem">{t('backup.auto.damaged', { count: damaged })}</p>{/if}
  <div class="actions">
    <button type="button" aria-disabled={busy} onclick={() => void choose()}>{t('backup.auto.choose')}</button>
    <button type="button" class="primary" aria-disabled={busy || !status?.enabled} disabled={!status?.enabled} onclick={() => void now()}>{t('backup.auto.now')}</button>
  </div>
  <p class="help">{t('backup.auto.removeNote')}</p>
</section>
