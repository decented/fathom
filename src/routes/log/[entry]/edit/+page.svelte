<script lang="ts">
  import { page } from '$app/state';
  import EntryRoute from '$lib/ui/log/EntryRoute.svelte';

  const draft = $derived(page.url.searchParams.get('draft'));
  // The editor is built once from what it is given, so a change of entry or of draft (a reload on this page, then "carry on from your draft") remounts it.
  const editorKey = $derived(`${page.params.entry ?? ''}|${draft ?? ''}|${page.url.searchParams.get('owner') ?? ''}`);
</script>

<!-- Editing an entry (spec 07 §6): the owner only. `?draft=<id>` resumes an edit draft. -->
{#key editorKey}
  <EntryRoute id={page.params.entry ?? ''} edit {draft} />
{/key}
