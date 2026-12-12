<script lang="ts">
  import { liveSnapshot } from '../log/live.svelte';
  import { t } from '../t';
  import { syncIndicator } from './indicator';
  import { SYNC_PANEL_HREF } from './nav';
  import { shell } from './shell.svelte';

  const live = liveSnapshot();
  const profile = $derived(shell.snap.profile);
  const record = $derived(live.value?.ledger.record);
  const localOnly = $derived(profile?.role === 'adult' && record?.storage.mode === 1
    && record.devices[profile.person]?.length === 1 && record.devices[profile.person]?.[0] === profile.device);

  const indicator = $derived(syncIndicator(record ? shell.snap.sessionState?.scheduler ?? null : null, shell.snap.sessionState?.signerNeedsTap === true, record?.storage.mode));
</script>

<a class="sync" data-kind={localOnly ? 'device' : indicator.kind} href={localOnly ? '/settings/this-device' : SYNC_PANEL_HREF}>
  <span class="glyph" aria-hidden="true"></span>
  <span class="label">
    {#if localOnly}
      {t('sync.thisDevice')}
    {:else if indicator.kind === 'unknown'}
      {t('today.syncDetails')}
    {:else if indicator.kind === 'unavailable'}
      {t('sync.unavailable')}
    {:else if indicator.kind === 'synced'}
      {t('sync.synced')}
    {:else if indicator.kind === 'syncing'}
      {t('sync.syncing')}
    {:else if indicator.kind === 'offline'}
      {t('sync.offlineWaiting', { count: indicator.count })}
    {:else}
      {t('sync.problem')}
    {/if}
  </span>
</a>

<style>
  .sync {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    min-height: var(--target);
    padding: 0 0.5rem;
    color: var(--text);
    text-decoration: none;
    font-size: 0.875rem;
  }
  .sync:hover .label {
    text-decoration: underline;
  }
  /* The state is also told by shape, never by colour alone (WCAG 1.4.1). */
  .glyph {
    display: inline-block;
    width: 1.1rem;
    height: 1.1rem;
    border-radius: 50%;
    border: 2px solid currentColor;
    text-align: center;
    font-size: 0.7rem;
    line-height: calc(1.1rem - 4px);
    font-weight: 700;
  }
  [data-kind='device'] .glyph { border-radius: 0.2rem; width: 0.85rem; }
  [data-kind='synced'] .glyph {
    color: var(--ok);
  }
  [data-kind='synced'] .glyph::before {
    content: '\2713';
  }
  [data-kind='syncing'] .glyph {
    color: var(--accent);
    border-style: dotted;
  }
  [data-kind='syncing'] .glyph::before {
    content: '\2026';
  }
  [data-kind='offline'] .glyph {
    color: var(--text-muted);
    border-style: dashed;
  }
  [data-kind='offline'] .glyph::before {
    content: '\2212';
  }
  :is([data-kind='problem'], [data-kind='unavailable']) .glyph {
    color: var(--danger);
    border-radius: 0.2rem;
  }
  :is([data-kind='problem'], [data-kind='unavailable']) .glyph::before {
    content: '!';
  }
</style>
