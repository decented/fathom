<script lang="ts">
  import type { Snapshot } from '../../core';
  import type { SyncTransportStatus } from '../../app/sync-status';
  import { t } from '../t';
  import { deviceOf } from './device-words';

  // What the family's devices still wait for (04 §5), whoever's they are: the rows below show only this person's own and the children's.
  let { snapshot, transport }: { snapshot: Snapshot; transport: SyncTransportStatus } = $props();
</script>

{#each transport.readingDevices ?? [] as device (device)}
  <p role="status">{t('devices.stillReading', { device: deviceOf(snapshot, device) })}</p>
{/each}
{#each transport.partDevices ?? [] as device (device)}
  <p role="status">{t('devices.partRead', { device: deviceOf(snapshot, device) })}</p>
{/each}
