<script lang="ts">
  import { page } from '$app/state';
  import CalendarEditor from '$lib/ui/calendar/CalendarEditor.svelte';
  const scope = $derived(page.url.searchParams.get('scope'));
</script>
{#key page.url.href}<CalendarEditor owner={page.params.owner} eventId={page.params.event} scope={scope === 'occurrence' || scope === 'following' ? scope : 'series'} recurrenceId={page.url.searchParams.get('occurrence') ?? undefined} />{/key}
