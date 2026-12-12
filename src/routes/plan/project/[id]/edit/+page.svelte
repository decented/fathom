<script lang="ts">
  import { page } from '$app/state';
  import ProjectForm from '$lib/ui/plan/ProjectForm.svelte';

  // Edit a project (spec 08 §2).
  const id = $derived(page.params.id ?? '');
</script>

{#key id}<ProjectForm mode="edit" {id} />{/key}
