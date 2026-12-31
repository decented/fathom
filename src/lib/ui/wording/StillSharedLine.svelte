<script lang="ts">
  import { tick } from 'svelte';
  import { liveSnapshot } from '../log/live.svelte';
  import { settleFocus } from '../plan/refocus';
  import PartFailed from '../shell/PartFailed.svelte';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import { stillSharedThings } from './wording';

  // The one line above the lists in Log and Plan while something the person took back is still shared (06 §3 "Still shared"), and the view it opens, whose code is loaded then.
  const live = liveSnapshot();
  const count = $derived(live.value ? stillSharedThings(live.value, shell.snap.profile?.person ?? '').length : 0);

  let open = $state(false);
  let line = $state<HTMLButtonElement>();

  async function closed(): Promise<void> {
    open = false;
    await tick();
    settleFocus(null, [line, document.querySelector<HTMLElement>('main h1'), document.getElementById('main')]);
  }
</script>

{#if count > 0}<p data-noprint><button type="button" bind:this={line} onclick={() => (open = true)}>{count === 1 ? t('wording.oneStill') : t('wording.manyStill', { count })}</button></p>{/if}
{#if open}
  {#await import('./StillSharedList.svelte') then list}<list.default onclose={() => void closed()} />{:catch}<PartFailed />{/await}
{/if}

<style>
  button {
    max-width: 100%;
    text-align: left;
    overflow-wrap: anywhere;
  }
</style>
