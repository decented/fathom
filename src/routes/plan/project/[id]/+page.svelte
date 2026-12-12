<script lang="ts">
  import { page } from '$app/state';
  import ProjectView from '$lib/ui/plan/ProjectView.svelte';

  // Project detail (spec 15 §7).
  const id = $derived(page.params.id ?? '');
</script>

{#key id}<ProjectView {id} />{/key}
