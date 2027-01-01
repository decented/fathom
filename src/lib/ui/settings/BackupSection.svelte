<script lang="ts">
  import PartFailed from '../shell/PartFailed.svelte';
  import { dateIn } from '../../views';
  import { longDate } from '../log/format';
  import { liveClock } from '../plan/clock.svelte';
  import { focusOnMount } from '../setup/focus';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import ExportPanel from '../backup/ExportPanel.svelte';
  import { liveSnapshot } from '../log/live.svelte';
  import { backupStatus } from '../today/backup-status.svelte';

  const ticking = liveClock();
  const live = liveSnapshot();
  const monthly = $derived(live.value && live.value.ledger.record.storage.mode !== 1);
  const child = $derived(shell.snap.profile?.role === 'child');
  const backup = backupStatus();
  const saved = $derived(backup.saved);
  let lastHeading = $state<HTMLHeadingElement>();

  function toggle(input: HTMLInputElement): void {
    const action = input.checked ? 'on' : 'off';
    // Keep showing the persisted choice until the device accepts the change.
    input.checked = saved !== null && !saved.off;
    void backup.change(action);
  }
</script>

<svelte:head>
  <title>{t('settings.backup')}</title>
</svelte:head>

<h1 tabindex="-1" use:focusOnMount>{t('settings.backup')}</h1>

<section aria-labelledby="last-h">
  <h2 id="last-h" tabindex="-1" bind:this={lastHeading}>{t('backup.lastTitle')}</h2>
  {#if backup.loadFailed}
    <p role="alert">{t('backup.historyFailed')}</p>
    <button type="button" onclick={() => { lastHeading?.focus(); void backup.refresh(); }}>{t('common.retry')}</button>
  {:else}
    <p>{saved === null ? t('common.loading') : saved.lastExportAt !== null ? t('backup.lastExport', { date: longDate(dateIn(saved.lastExportAt, ticking.value.tz)) }) : t('backup.never')}</p>
  {/if}
</section>

{#if !child}
  <section aria-labelledby="remind-h">
    <h2 id="remind-h">{t('backup.reminderTitle')}</h2>
    <label class="choice">
      <input type="checkbox" checked={saved !== null && !saved.off} disabled={saved === null} aria-disabled={backup.choice === 'saving' || saved === null} onchange={(e) => toggle(e.currentTarget)} />
      <span><span class="choice-name">{t('backup.reminder')}</span><span class="choice-sample">{t(monthly ? 'backup.reminderHelpMonthly' : 'backup.reminderHelp')}</span></span>
    </label>
    <p role="status" class="ok">{backup.choice === 'on' ? t('backup.reminderOn') : backup.choice === 'off' ? t('backup.reminderOffDone') : ''}</p>
    {#if backup.choice === 'failed'}<p role="alert">{t('backup.reminderFailed')}</p>{/if}
  </section>
{/if}

<!-- The build target is compared alone, so other builds drop the branch and its import (desktop/AutoBackupPanel.svelte). -->
{#if import.meta.env.VITE_FATHOM_TARGET === 'desktop'}
  {#if !child}
    {#await import('../desktop/AutoBackupPanel.svelte') then { default: AutoBackupPanel }}{#key shell.snap.session}<AutoBackupPanel />{/key}{:catch}<PartFailed />{/await}
  {/if}
{/if}

<section aria-labelledby="actions-h" id="backup-actions">
  <h2 id="actions-h">{t('backup.actionsTitle')}</h2>
  {#if child}
    <p class="notice">{t('backup.childNote')}</p>
  {:else}
    <h3>{t('backup.exportTitle')}</h3>
    <p>{t('backup.noFile')}</p>
    <ExportPanel onsaved={() => void backup.refresh()} />
    <h3>{t('backup.restoreTitle')}</h3>
    <p>{t('backup.restoreHelp')}</p>
    <div class="actions">
      <a class="button" href="/setup/restore">{t('backup.restore')}</a>
    </div>
  {/if}
</section>
