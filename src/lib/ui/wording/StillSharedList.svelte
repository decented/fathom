<script lang="ts">
  import type { FactType } from '../../core';
  import { liveSnapshot } from '../log/live.svelte';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import EndSharing from './EndSharing.svelte';
  import { stillSharedThings } from './wording';
  import './wording.css';

  // What the person took back and is still shared (06 §3 "Still shared"), by title, each a way to the item, with one press to end them.
  let { onclose }: { onclose: () => void } = $props();

  const live = liveSnapshot();
  const found = $derived(live.value ? stillSharedThings(live.value, shell.snap.profile?.person ?? '') : []);
  const href = (type: FactType, item: string): string => (type === 'entry' ? `/log/${item}` : type === 'todo' ? `/plan/todo/${item}` : `/plan/project/${item}`);

  let dialog = $state<HTMLDialogElement>();
  let heading = $state<HTMLHeadingElement>();
  $effect(() => {
    if (dialog && !dialog.open) {
      dialog.showModal();
      heading?.focus();
    }
  });
</script>

<dialog class="wording-dialog" bind:this={dialog} aria-labelledby="still-h" {onclose} data-noprint>
  <h2 id="still-h" tabindex="-1" bind:this={heading}>{t('wording.stillHeading')}</h2>
  <ul>
    {#each found as thing (`${thing.type}|${thing.item}`)}
      <li><a href={href(thing.type, thing.item)} onclick={() => dialog?.close()}>{thing.title || t('entry.untitled')}</a></li>
    {/each}
  </ul>
  <EndSharing items={found} all={found.length > 1} />
  <div class="close"><button type="button" onclick={() => dialog?.close()}>{t('common.close')}</button></div>
</dialog>

<style>
  a {
    display: inline-flex;
    align-items: center;
    min-height: var(--target);
  }
</style>
