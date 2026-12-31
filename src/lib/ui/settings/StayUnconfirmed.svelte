<script lang="ts">
  import type { Snapshot } from '../../core';
  import { DEVICE_REMOVAL_FLOW, type DeviceRemovalProgress } from '../../app/device-removal';
  import { notHeldYet } from '../../app/removal-signature';
  import { t } from '../t';
  import { deviceOf } from './device-words';
  import { familyHost } from './family-host.svelte';

  // Under a device being removed: the ones it had removed, which stay removed, and whose removal isn't confirmed yet (02 §4). Said once the first one's own is there and the removal stops at theirs.
  let { snapshot, removal, me, person }: { snapshot: Snapshot; removal: DeviceRemovalProgress; me: string; person: string } = $props();
  const signed = $derived(removal.confirmed && snapshot.ledger.identityCuts(removal.device, person).length > 0);
  const left = $derived(signed && familyHost.waitingFor(DEVICE_REMOVAL_FLOW) !== undefined ? notHeldYet(snapshot, removal.stay, me, person) : []);
</script>

{#if left.length > 0}
  <div class="row-note" role="status">
    {#each left as one (one.device)}<p class="problem">{t('devices.after.stay', { device: deviceOf(snapshot, one.device) })}</p>{/each}
    <div class="row-actions"><button type="button" class="primary" onclick={() => familyHost.confirmStaying(removal.device)}>{t('common.retry')}</button></div>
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
