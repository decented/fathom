<script lang="ts">
  import { page } from '$app/state';
  import CalendarDetail from '$lib/ui/calendar/CalendarDetail.svelte';
</script>
<CalendarDetail owner={page.params.owner ?? ''} eventId={page.params.event ?? ''} />
