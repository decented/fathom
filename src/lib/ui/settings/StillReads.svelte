<script lang="ts">
  import type { Snapshot } from '../../core';
  import { waitsForListing } from '../../app/list-device';
  import { stillUnheard } from '../../app/unread-guardians';
  import { personNames } from '../person-names';
  import { t } from '../t';
  import { personal } from './personal-words';

  // Under a device of this person that is removed, while the vaults are still on the roots it has (04 §6): the new ones are made by themselves, once the family lists this device and it can read the other guardians.
  // That can take for ever, where the other guardian's phone stays off or a server takes nothing, so after some hours the row says that the person can have them made now, with the button for it right below (`removable`).
  // Not while this device waits for a yes: the others hold what it sends until then.
  const LONG_SEC = 6 * 3600;
  let { snapshot, person, me, device, since, now, removable }: { snapshot: Snapshot; person: string; me: string; /** What the removed device is called. */ device: string; /** When it was removed. */ since: number; now: number; removable: boolean } = $props();
  const waits = $derived(waitsForListing(snapshot, person, me)), unheard = $derived(waits === null ? stillUnheard(snapshot, person) : []);
</script>

<p class="help row-note" role="status">
  {#if unheard.length > 1}{t('devices.stillReads.unreadMany', { names: personNames(unheard), device })}
  {:else if unheard[0]}{t(unheard[0].several ? 'devices.stillReads.unreadPress' : 'devices.stillReads.unread', { name: unheard[0].name, device })}
  {:else if waits === null}{t(personal('devices.stillReads.soon', 'solo.devices.stillReads.soon'), { device })}
  {:else if waits.pubkey === person}{t('devices.stillReads.you', { device })}
  {:else}{t('devices.stillReads.asked', { name: waits.name, device })}{/if}
</p>
{#if waits === null && removable && now - since >= LONG_SEC}<p class="row-note">{t(unheard.length > 0 ? 'devices.stillReads.press' : personal('devices.stillReads.pressServers', 'solo.devices.stillReads.pressServers'))}</p>{/if}

<style>
  .row-note {
    flex: 1 1 100%;
    margin: 0;
  }
</style>
