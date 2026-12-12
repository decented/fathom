<script lang="ts">
  import { page } from '$app/state';
  import ShareCalendar from '$lib/ui/settings/ShareCalendar.svelte';
</script>

<ShareCalendar calendar={page.params.calendar ?? ''} />
