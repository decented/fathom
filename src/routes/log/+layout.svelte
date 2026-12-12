<script lang="ts">
  import type { Snippet } from 'svelte';
  import { page } from '$app/state';
  import '$lib/ui/log/print.css';
  import LogList from '$lib/ui/log/LogList.svelte';

  // The log (spec 07 §8, 15 §1): the stream on the left and, on a wide screen, the open entry or editor beside it; on a phone, one at a time.
  let { children }: { children: Snippet } = $props();

  const hasChild = $derived(page.route.id !== '/log');
</script>

<div class="split log" class:has-child={hasChild}>
  <div class="list-pane"><LogList /></div>
  <div class="detail-pane">{@render children()}</div>
</div>

<style>
  .split.has-child .list-pane {
    display: none;
  }
  .split:not(.has-child) .detail-pane {
    display: none;
  }
  /* Keep this threshold in step with the Back link in EntryDetail. The sheet excludes the sidebar and page margins. */
  @container sheet (min-width: 40rem) {
    .split {
      display: grid;
      grid-template-columns: minmax(0, 2fr) minmax(0, 3fr);
      gap: var(--gap);
      align-items: start;
    }
    .split.has-child .list-pane,
    .split:not(.has-child) .detail-pane {
      display: block;
    }
  }
</style>
