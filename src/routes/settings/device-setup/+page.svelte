<script lang="ts">
  import { focusOnMount } from '$lib/ui/setup/focus';
  import { liveSnapshot } from '$lib/ui/log/live.svelte';
  import { shell } from '$lib/ui/shell/shell.svelte';
  import { waitsHere } from '$lib/ui/shell/waits-here';
  import { t, type MessageId } from '$lib/ui/t';
  import type { NotReady } from '../../../lib/app/ready-for-new-device';
  import { onDestroy } from 'svelte';
  import { roomForDevice } from '$lib/views';

  // Adding another device of your own needs mode 2 (spec 01 §10): its data comes over the family's relays. Until the accepted record says so the page says what is
  // missing, instead of opening a set-up the core refuses. The layout owns the private frame once this page has started it.
  const live = liveSnapshot();
  const mode = $derived(live.value?.ledger.record?.storage.mode ?? null);
  // The record lists every device a person ever had: with no room left, nothing is begun (spec 01 §3).
  const full = $derived(!!live.value && !!shell.snap.session && !roomForDevice(live.value.ledger.record, shell.snap.session.profile.person));
  let begun = $state(false), refused = $state<NotReady | null>(null);
  const WHY: Record<Exclude<NotReady, 'not-listed'>, MessageId> = { 'still-reading': 'setup.device.source.stillReading', 'removal-unfinished': 'setup.device.source.removalUnfinished', 'unread-guardian': 'setup.device.source.unreadGuardian',
    'removal-pending': 'setup.device.source.removalPending', 'scope-too-large': 'setup.device.source.tooLarge', 'not-yet': 'setup.device.source.notYet' };
  // Leaving the page ends it; nothing is under way then that has to be taken back.
  const leaving = new AbortController(); onDestroy(() => leaving.abort());
  async function begin(): Promise<void> {
    begun = true; refused = null;
    const found = await shell.readyForDeviceSetupSource(leaving.signal); if (!found || leaving.signal.aborted) return;
    if (found.ready) await shell.startDeviceSetupSource(); else refused = found.reason;
  }
  /** Where the managing guardian's yes is what's missing it says whose that is. */
  const why = $derived.by((): string | null => {
    if (refused !== 'not-listed') return refused && t(WHY[refused]);
    const waits = waitsHere(live.value); return !waits ? t('setup.device.source.notYet') : waits.by === null ? t('setup.device.source.notListedYours') : t('setup.device.source.notListed', { guardian: waits.by });
  });
  $effect(() => { if (shell.ready && mode === 2 && !full && !begun) void begin(); });
</script>
<svelte:head><title>{t('setup.device.source.title')}</title></svelte:head>
{#if full && !begun}
  <a class="back" href="/settings">{t('settings.back')}</a>
  <h1 tabindex="-1" use:focusOnMount>{t('setup.device.source.title')}</h1>
  <p>{t('family.begin.tooManyDevices')}</p>
{:else if mode === 2}
  <a class="back" href="/settings">{t('settings.back')}</a>
  <h1 tabindex="-1" use:focusOnMount>{t('setup.device.source.title')}</h1>
  {#if refused}
    <p class="problem" role="alert">{why}</p>
    <button type="button" class="primary" onclick={() => void begin()}>{t('common.retry')}</button>
  {:else}
    <p role="status">{t('setup.device.source.reading')}</p>
  {/if}
{:else if mode === null}
  <p role="status">{t('common.loading')}</p>
{:else}
  <a class="back" href="/settings">{t('settings.back')}</a>
  <h1 tabindex="-1" use:focusOnMount>{t('setup.device.source.title')}</h1>
  <p>{t('setup.device.source.needsSync')}</p>
  <p><a class="button primary" href="/settings/storage">{t('settings.storage')}</a></p>
{/if}
