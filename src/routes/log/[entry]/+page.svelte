<script lang="ts">
  import { page } from '$app/state';
  import EntryRoute from '$lib/ui/log/EntryRoute.svelte';
</script>

{#key page.params.entry}
  <EntryRoute id={page.params.entry ?? ''} />
{/key}
