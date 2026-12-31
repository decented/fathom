<script lang="ts">
  import type { Snapshot } from '../../core';
  import { afterRemoval } from '../../app/after-removal';
  import { t } from '../t';
  import { deviceOf, deviceWords } from './device-words';
  import { personal } from './personal-words';

  // Under a removed device (04 §6): what is missing while the identity's own removal isn't signed, then which devices haven't shown that they know, and the devices the removed one had brought in.
  // `unsigned`: the identity's own removal isn't stored; `here`: this device is at it. `finish`: where it can still be signed, by a press on this row or only on the device that made it; null where nobody can. `mayRemove`: whether this person can remove a device from here; `busy`: another removal is under way.
  let { snapshot, device, me, unsigned, here, finish, signet, busy, mayRemove, remove }: { snapshot: Snapshot; device: string; me: string; unsigned: boolean; here: boolean; finish: 'here' | 'elsewhere' | null; signet: boolean; busy: boolean; mayRemove(device: string): boolean; remove(device: string): void } = $props();
  const after = $derived(afterRemoval(snapshot, device, me));
  const words = (one: string): { name: string; device: string } | null => deviceWords(snapshot, one);
  const behind = $derived(after.behind.flatMap((one) => words(one) ?? [])), quiet = $derived(after.quiet.flatMap((one) => words(one) ?? [])), unknown = $derived(after.unknown.flatMap((one) => words(one) ?? []));
</script>

<div class="row-note" role="status">
  {#if unsigned && here}
    {#if signet}<p>{t('devices.after.unsigned', { device: deviceOf(snapshot, device) })}</p>{/if}
  {:else}
    {#if unsigned}<p>{t(personal('devices.after.notSigned', 'solo.devices.after.notSigned'))}{#if finish !== null}{' '}{t(finish === 'here' ? 'devices.after.finishHere' : 'devices.after.finishElsewhere')}{/if}</p>{/if}
    {#each behind as one, n (n)}<p>{t('devices.after.behind', one)}</p>{/each}
    {#each quiet as one, n (n)}<p>{t('devices.after.quiet', one)}</p>{/each}
    {#each unknown as one, n (n)}<p>{t('devices.after.cantTell', one)}</p>{/each}
    {#if !unsigned && after.behind.length + after.quiet.length + after.unknown.length === 0 && after.others > 0}<p>{t(personal('devices.after.all', 'solo.devices.after.all'))}</p>{/if}
  {/if}
</div>
{#each after.added as one (one)}
  <div class="row-note added">
    {#if mayRemove(one)}
      <p>{t('devices.after.added', { device: deviceOf(snapshot, one) })}</p>
      <div class="row-actions"><button type="button" class="danger" disabled={busy} onclick={() => remove(one)}>{t('devices.after.remove')}</button></div>
    {:else}
      <p>{t('devices.after.addedOther', { device: deviceOf(snapshot, one), name: words(one)?.name ?? '' })}</p>
    {/if}
  </div>
{/each}

<style>
  .row-note {
    flex: 1 1 100%;
  }
  .row-note p {
    margin: 0;
  }
</style>
