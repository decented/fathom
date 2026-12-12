<script lang="ts">
  import { page } from '$app/state';
  import CommunityEvent from '$lib/ui/calendar/community/CommunityEvent.svelte';
</script>
<CommunityEvent follow={page.params.follow ?? ''} event={page.params.event ?? ''} />
