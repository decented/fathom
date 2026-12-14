<script lang="ts">
  import { page } from '$app/state';
  import EditorHost from '$lib/ui/log/EditorHost.svelte';

  const draft = $derived(page.url.searchParams.get('draft'));
</script>

<!-- A new entry (spec 07 §2): `?voice=1` starts with the microphone recording, `?draft=<id>` resumes a draft the person chose,
     `?project=<id>` starts linked to that project.
     The editor is built once from what it is given, so a different draft (a reload on this page, then "carry on from your draft") remounts it. -->
{#key draft}
  <EditorHost mode="new" voice={page.url.searchParams.has('voice')} guided={page.url.searchParams.has('guided')} project={page.url.searchParams.get('project')} {draft} />
{/key}
