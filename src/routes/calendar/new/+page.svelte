<script lang="ts">
  import PartFailed from '$lib/ui/shell/PartFailed.svelte';
  import { page } from '$app/state';
  import CalendarEditor from '$lib/ui/calendar/CalendarEditor.svelte';
</script>
{#if page.url.searchParams.get('capture') === '1'}
  {#await import('$lib/ui/calendar/capture/Capture.svelte') then component}<component.default />{:catch}<PartFailed />{/await}
{:else}
  {#key page.url.searchParams.get('draft')}<CalendarEditor />{/key}
{/if}
