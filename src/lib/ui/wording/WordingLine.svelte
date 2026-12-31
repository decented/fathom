<script lang="ts">
  import { tick } from 'svelte';
  import type { FactType } from '../../core';
  import { liveSnapshot } from '../log/live.svelte';
  import { settleFocus } from '../plan/refocus';
  import PartFailed from '../shell/PartFailed.svelte';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import { isStillShared, listed } from './wording';

  // The line at the foot of an item's page or form when it holds words that it doesn't show (spec 06 §3), and the view it opens, whose code is loaded then.
  let { owner, item, type }: { owner: string; item: string; type: FactType } = $props();

  const live = liveSnapshot();
  // Who is reading is asked only once there is something to read.
  const any = $derived.by(() => {
    const snap = live.value;
    if (!snap) return false;
    const viewer = shell.snap.profile?.person ?? '';
    return listed(snap, owner, item, type, viewer).length > 0 || isStillShared(snap, owner, item, type, viewer);
  });

  let open = $state(false);
  let line = $state<HTMLButtonElement>();

  async function closed(): Promise<void> {
    open = false;
    await tick();
    // The line may have gone while the view was open.
    settleFocus(null, [line, document.querySelector<HTMLElement>('main h1'), document.getElementById('main')]);
  }
</script>

{#if any}<p class="wording-line" data-noprint><button type="button" bind:this={line} onclick={() => (open = true)}>{t('wording.line')}</button></p>{/if}
{#if open}
  {#await import('./OtherWording.svelte') then view}<view.default {owner} {item} {type} onclose={() => void closed()} />{:catch}<PartFailed />{/await}
{/if}

<style>
  .wording-line {
    margin: var(--gap) 0 0;
  }
  button {
    max-width: 100%;
    text-align: left;
    overflow-wrap: anywhere;
  }
</style>
