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
  @media (min-width: 56rem) {
    .split.has-child .list-pane,
    .split:not(.has-child) .detail-pane {
      display: block;
    }
  }
</style>
