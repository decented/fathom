<script lang="ts">
  import { unreadGuardians } from '../../app/unread-guardians';
  import { liveSnapshot } from '../log/live.svelte';
  import { localSettingsState } from '../settings/local-state.svelte';
  import { t } from '../t';
  import { sendingOf, syncIndicator } from './indicator';
  import { SYNC_PANEL_HREF } from './nav';
  import { waitsHere } from './waits-here';
  import { shell } from './shell.svelte';

  const live = liveSnapshot();
  const profile = $derived(shell.snap.profile);
  const record = $derived(live.value?.ledger.record);
  const localOnly = $derived(profile?.role === 'adult' && record?.storage.mode === 1
    && record.devices[profile.person]?.length === 1 && record.devices[profile.person]?.[0] === profile.device);

  // What was sent is read only where something is (05 §1).
  const relays = $derived(record?.storage.mode === 2);
  const sync = localSettingsState(() => relays);

  // A child has no sync page to open (spec 15 §5): the mark is words there, and says nothing until there is something to say.
  const child = $derived(profile?.role === 'child');
  // A restored device that can't read another guardian yet isn't up to date (05 §5): the sync panel says whom to ask.
  const unread = $derived(live.value !== null && profile?.role === 'guardian' && unreadGuardians(live.value, profile.person, profile.device).length > 0);
  const found = $derived(syncIndicator(record ? shell.snap.sessionState?.scheduler ?? null : null, shell.snap.sessionState?.signerNeedsTap === true, record?.storage.mode, shell.snap.sessionState?.keysPending === true || unread, sendingOf(sync.status)));
  // Nor is one that waits for a yes: the frame's line says what it waits for.
  const indicator = $derived(found.kind === 'synced' && waitsHere(live.value) ? { kind: 'unknown' as const } : found);
</script>

{#if !(child && indicator.kind === 'unknown')}
<svelte:element this={child ? 'span' : 'a'} class="sync" data-kind={localOnly ? 'device' : indicator.kind} href={child ? undefined : localOnly ? '/settings/this-device' : SYNC_PANEL_HREF}>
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
    {:else if indicator.kind === 'unchecked'}
      {t('sync.unchecked')}
    {:else if indicator.kind === 'unsent'}
      {t('sync.unsent')}
    {:else}
      {t('sync.problem')}
    {/if}
  </span>
</svelte:element>
{/if}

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
  a.sync:hover .label {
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
  :is([data-kind='syncing'], [data-kind='unchecked'], [data-kind='unsent']) .glyph {
    color: var(--accent);
    border-style: dotted;
  }
  :is([data-kind='syncing'], [data-kind='unchecked'], [data-kind='unsent']) .glyph::before {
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
