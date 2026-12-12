<script lang="ts">
  import { dateIn } from '../../views';
  import { longDate } from '../log/format';
  import { liveClock } from '../plan/clock.svelte';
  import { focusOnMount } from '../setup/focus';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import ExportPanel from '../backup/ExportPanel.svelte';
  import { type ExportState, readExportState, setReminderOff } from '../today/export-reminder';

  // Backup (spec 15 §5, 05 §9; plan Tasks 19 and 20): export now (a guardian or an adult), the last export, the reminder to export (weekly in storage mode 1), which the person can
  // switch off from Today and back on here, and the way into restoring from a file.
  const ticking = liveClock();
  const profile = $derived(shell.snap.profile);
  const child = $derived(profile?.role === 'child');

  let saved = $state<ExportState | null>(null);
  let status = $state<'on' | 'off' | null>(null);

  $effect(() => {
    const id = profile?.id;
    if (!id) return;
    saved = null;
    let alive = true;
    readExportState(shell, id).then(
      (s) => {
        if (alive) saved = s;
      },
      () => undefined,
    );
    return () => {
      alive = false;
    };
  });

  async function refresh(): Promise<void> {
    if (profile) saved = await readExportState(shell, profile.id);
  }

  async function toggle(event: Event & { currentTarget: HTMLInputElement }): Promise<void> {
    if (!profile) return;
    const on = event.currentTarget.checked;
    await setReminderOff(shell, profile.id, !on);
    saved = await readExportState(shell, profile.id);
    status = on ? 'on' : 'off';
  }
</script>

<svelte:head>
  <title>{t('settings.backup')}</title>
</svelte:head>

<h1 tabindex="-1" use:focusOnMount>{t('settings.backup')}</h1>

<section aria-labelledby="last-h">
  <h2 id="last-h">{t('backup.lastTitle')}</h2>
  <p>{saved === null ? t('common.loading') : saved.lastExportAt !== null ? t('backup.lastExport', { date: longDate(dateIn(saved.lastExportAt, ticking.value.tz)) }) : t('backup.never')}</p>
</section>

{#if !child}
  <section aria-labelledby="remind-h">
    <h2 id="remind-h">{t('backup.reminderTitle')}</h2>
    <label class="choice">
      <input type="checkbox" checked={saved !== null && !saved.off} disabled={saved === null} onchange={(e) => void toggle(e)} />
      <span><span class="choice-name">{t('backup.reminder')}</span><span class="choice-sample">{t('backup.reminderHelp')}</span></span>
    </label>
    <p role="status" class="ok">{status === 'on' ? t('backup.reminderOn') : status === 'off' ? t('backup.reminderOffDone') : ''}</p>
  </section>
{/if}

<!-- The build target is compared alone, so other builds drop the branch and its import (desktop/AutoBackupPanel.svelte). -->
{#if import.meta.env.VITE_FATHOM_TARGET === 'desktop'}
  {#if !child}
    {#await import('../desktop/AutoBackupPanel.svelte') then { default: AutoBackupPanel }}<AutoBackupPanel onbackedup={() => void refresh()} />{/await}
  {/if}
{/if}

<section aria-labelledby="actions-h" id="backup-actions">
  <h2 id="actions-h">{t('backup.actionsTitle')}</h2>
  {#if child}
    <p class="notice">{t('backup.childNote')}</p>
  {:else}
    <h3>{t('backup.exportTitle')}</h3>
    <ExportPanel onsaved={() => void refresh()} />
    <h3>{t('backup.restoreTitle')}</h3>
    <p>{t('backup.restoreHelp')}</p>
    <div class="actions">
      <a class="button" href="/setup/restore">{t('backup.restore')}</a>
    </div>
  {/if}
</section>
