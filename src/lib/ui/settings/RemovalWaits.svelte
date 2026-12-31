<script lang="ts">
  import type { Snapshot } from '../../core';
  import { getLocale } from '../../paraglide/runtime.js';
  import { t } from '../t';
  import { deviceOf } from './device-words';
  import { familyHost } from './family-host.svelte';
  import { personal } from './personal-words';

  // Under a device being removed: what the removal waits for by itself (02 §4). It goes on alone once that is there.
  // `messages`: messages sealed for this person wait for a press on Sync, and the missing keys may be among them (05 §5).
  let { snapshot, device, messages }: { snapshot: Snapshot; device: string; messages: boolean } = $props();
  const wait = $derived(familyHost.removalWaits[device]);
  const name = $derived(deviceOf(snapshot, device));
  const names = $derived(wait?.kind === 'keys' || wait?.kind === 'number' ? new Intl.ListFormat(getLocale(), { style: 'long', type: 'conjunction' }).format(wait.names.filter((one) => one !== '')) : '');
</script>

<div class="row-note">
  {#if wait?.kind === 'unread'}
    <p role="status">{t('devices.wait.unread', { device: name })}</p>
    <div class="row-actions"><button type="button" class="danger" onclick={() => void familyHost.removeUnread(device)}>{t('devices.confirm.nowAction')}</button></div>
  {:else if wait?.kind === 'family'}
    <p role="status">{t(personal('devices.wait.family', 'solo.devices.wait.family'))}</p>
  {:else if wait?.kind === 'keys'}
    <p role="status">
      {#if wait.names.includes('')}{t('devices.wait.ownKeys', { device: name })}{/if}
      {#if names !== ''}{t('devices.wait.childKeys', { names, device: name })}{/if}
      {messages ? t('devices.wait.press') : t('devices.wait.open')}
    </p>
    {#if messages}<p><a href="/settings/sync">{t('devices.wait.pressLink')}</a></p>{/if}
  {:else if wait?.kind === 'number'}
    <p role="status">
      {#if wait.names.includes('')}{t('devices.wait.ownNumber', { device: name })}{/if}
      {#if names !== ''}{t('devices.wait.childNumber', { names, device: name })}{/if}
    </p>
  {/if}
</div>

<style>
  .row-note {
    flex: 1 1 100%;
  }
  .row-note p {
    margin: 0 0 0.5rem;
  }
</style>
