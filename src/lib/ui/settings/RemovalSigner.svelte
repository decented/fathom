<script lang="ts">
  import type { Snapshot } from '../../core';
  import { DEVICE_REMOVAL_FLOW, type DeviceRemovalProgress } from '../../app/device-removal';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import { deviceOf } from './device-words';
  import { familyHost } from './family-host.svelte';
  import { personal } from './personal-words';

  // Under a device being removed, while the removal waits for the signer (04 §6): what holds without it and what doesn't, and the way to connect My Signet again. The removal is kept, so it goes on
  // from where it is, with nothing to enter again.
  let { snapshot, removal }: { snapshot: Snapshot; removal: DeviceRemovalProgress } = $props();
  const signer = $derived(shell.snap.sessionState), away = $derived(signer !== null && signer.signer !== 'connected');
  // It is connected but doesn't answer. Over My Signet on this phone (NIP-55) that can't be a connection to the other device.
  const silent = $derived(!away && familyHost.waitingFor(DEVICE_REMOVAL_FLOW)?.reason === 'signer-asleep'), elsewhere = $derived(signer?.signerLink !== 'nip55');
  const bound = $derived(snapshot.ledger.devices.get(removal.device));
  const cut = $derived((bound?.cut ?? null) !== null), unsigned = $derived(bound === undefined || snapshot.ledger.identityCuts(removal.device, bound.person).length === 0);
  const device = $derived(deviceOf(snapshot, removal.device));
  const without = $derived(!removal.confirmed ? 'devices.signer.nothing' : !cut ? personal('devices.signer.before', 'solo.devices.signer.before')
    : removal.vaults.every((vault) => vault.configured) ? personal('devices.signer.after', 'solo.devices.signer.after') : personal('devices.signer.between', 'solo.devices.signer.between'));
</script>

{#if unsigned && (away || silent)}
  <div class="row-note">
    {#if away}<p>{t(without, { device })}</p>{:else if elsewhere}<p>{t('devices.signer.moved')}</p>{/if}
    <div class="row-actions">
      {#if silent}<button type="button" class="primary" onclick={() => shell.retryWork()}>{t('devices.signer.sign')}</button>{/if}
      {#if away || elsewhere}<a class="button" href="/settings/this-device/connect">{t('devices.signer.connect')}</a>{/if}
    </div>
  </div>
{/if}

<style>
  .row-note {
    flex: 1 1 100%;
  }
  .row-note p {
    margin: 0 0 0.5rem;
  }
</style>
