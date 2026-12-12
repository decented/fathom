<script lang="ts">
  import { page } from '$app/state';
  import TodoView from '$lib/ui/plan/TodoView.svelte';

  // One to-do (spec 08 §3, 15 §7): where a calendar deadline of a to-do opens.
  const id = $derived(page.params.id ?? '');
</script>

{#key id}<TodoView {id} />{/key}
