<script lang="ts">
  import { page } from '$app/state';
  import CalendarEditor from '$lib/ui/calendar/CalendarEditor.svelte';
</script>
{#if page.url.searchParams.get('capture') === '1'}
  {#await import('$lib/ui/calendar/capture/Capture.svelte') then component}<component.default />{/await}
{:else}
  {#key page.url.searchParams.get('draft')}<CalendarEditor />{/key}
{/if}
