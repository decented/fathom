<script lang="ts">
  import PartFailed from './PartFailed.svelte';
  import { onMount } from 'svelte';
  import { shell, type DeviceSetupOwner } from './shell.svelte';
  import ReloadButton from './ReloadButton.svelte';
  import { failedMessage, ownerLatched, reloadTo } from './device-setup-frame';
  import { t } from '../t';
  let { owner }: { owner: DeviceSetupOwner } = $props();
  async function sourcePrepare(): Promise<void> { const current = owner; if (current.kind === 'source') await shell.stageDeviceSetupSource(current.entry); }
  async function sourceDelivery(): Promise<void> { const current = owner; if (current.kind === 'source') await shell.transferDeviceSetupSource(current.entry); }
  onMount(() => {
    const leave = (): void => { void owner.entry.close().catch(() => {}); };
    window.addEventListener('pagehide', leave);
    return () => { window.removeEventListener('pagehide', leave); void shell.finishDeviceSetup(owner.entry); };
  });
</script>

<main class="setup-owner">
  {#if owner.failed}
    <h1>{t(owner.kind === 'source' || owner.kind === 'source-transfer' || owner.kind === 'child-source' ? 'setup.device.source.title' : 'setup.device.target.title')}</h1>
    <p role="alert">{t(failedMessage(owner))}</p>
    <ReloadButton update={false} to={reloadTo(owner)} />
  {:else if !owner.value}
    <p role="status">{t('common.loading')}</p>
  {:else if owner.kind === 'camera'}
    {#await import('../setup/DeviceSetupTarget.svelte') then screen}
      <screen.default entry={{ kind: 'camera', controller: owner.value }} clock={owner.clock} timers={owner.timers} oncontinue={(saved) => shell.finishStoredDeviceSetup(owner.entry, saved.profile, saved.reservation)} oncancel={() => shell.finishDeviceSetup(owner.entry)} />
    {:catch}
      {#if !ownerLatched(owner)}<PartFailed to={reloadTo(owner)} />{:else}<p role="alert">{t('shell.partMissing')}</p>{/if}
    {/await}
  {:else if owner.kind === 'source'}
    {#await import('../setup/DeviceSetupSource.svelte') then screen}
      <screen.default controller={owner.value} clock={owner.clock} timers={owner.timers} onbound={sourcePrepare} onprepare={sourcePrepare} onsend={owner.deliveryAvailable ? sourceDelivery : undefined} />
    {:catch}
      {#if !ownerLatched(owner)}<PartFailed to={reloadTo(owner)} />{:else}<p role="alert">{t('shell.partMissing')}</p>{/if}
    {/await}
  {:else if owner.kind === 'child-source'}
    {#await import('../setup/ChildDeviceSetupSource.svelte') then screen}
      <screen.default controller={owner.value} name={owner.name} clock={owner.clock} timers={owner.timers} />
    {:catch}
      {#if !ownerLatched(owner)}<PartFailed to={reloadTo(owner)} />{:else}<p role="alert">{t('shell.partMissing')}</p>{/if}
    {/await}
  {:else if owner.kind === 'child-camera'}
    {#await import('../setup/ChildDeviceSetupTarget.svelte') then screen}
      <screen.default controller={owner.value} clock={owner.clock} timers={owner.timers} onfinished={() => shell.finishDeviceSetup(owner.entry)} oncancel={() => shell.finishDeviceSetup(owner.entry)} />
    {:catch}
      {#if !ownerLatched(owner)}<PartFailed to={reloadTo(owner)} />{:else}<p role="alert">{t('shell.partMissing')}</p>{/if}
    {/await}
  {:else if owner.kind === 'source-transfer'}
    {#await import('../setup/DeviceSetupSourceDelivery.svelte') then screen}
      <screen.default controller={owner.value} clock={owner.clock} timers={owner.timers} />
    {:catch}
      {#if !ownerLatched(owner)}<PartFailed to={reloadTo(owner)} />{:else}<p role="alert">{t('shell.partMissing')}</p>{/if}
    {/await}
  {:else}
    {#await import('../setup/DeviceSetupPending.svelte') then screen}
      <screen.default controller={owner.value} profile={owner.profile} reservation={owner.reservation} remove={owner.remove} removing={owner.removing === true} carryOn={owner.carryOn === true} onPhone={shell.snap.sessionState?.signerLink === 'nip55'} clock={owner.clock} timers={owner.timers} onfinished={() => shell.finishDeviceSetup(owner.entry)} />
    {:catch}
      {#if !ownerLatched(owner)}<PartFailed to={reloadTo(owner)} />{:else}<p role="alert">{t('shell.partMissing')}</p>{/if}
    {/await}
  {/if}
  <!-- A latched owner cannot be left by Back (its close can only return the same rejection): Reload is drawn in its place. The failed screen above has its own Reload; both take their path from `reloadTo`. -->
  {#if !ownerLatched(owner)}
    <div class="actions"><button type="button" onclick={() => void shell.finishDeviceSetup(owner.entry)}>{t('common.back')}</button></div>
  {:else if !owner.failed}
    <ReloadButton update={false} to={reloadTo(owner)} />
  {/if}
</main>

<style>
  .setup-owner { max-width: 42rem; margin: 0 auto; padding: 1.5rem 1rem; }
  .actions { margin-top: 0.75rem; }
</style>
