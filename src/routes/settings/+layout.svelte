<script lang="ts">
  import type { Snippet } from 'svelte';
  import { page } from '$app/state';
  import '$lib/ui/settings/settings.css';
  import { isManaging } from '$lib/ui/settings/managing';
  import { sectionOf, sectionsFor } from '$lib/ui/settings/sections';
  import { shell } from '$lib/ui/shell/shell.svelte';
  import { t } from '$lib/ui/t';

  // Settings (spec 15 §5, §7 `/settings/...`): one page per section, with a way back to the index. A section a person does not have (a child's short list,
  // the managing guardian's Storage) sends them to the index instead of showing it.
  let { children }: { children: Snippet } = $props();

  const profile = $derived(shell.snap.profile);
  const section = $derived(sectionOf(page.url.pathname));
  const allowed = $derived(profile === null || section === null || sectionsFor(profile.role, isManaging(shell.snap.people, profile.person)).some((s) => s.id === section));
  // The people come from the record, which the session reads a moment after it opens: judge only once they are known, and show nothing until then (no flash of a section the person does not have).
  const known = $derived(shell.snap.people.length > 0 || profile?.role === 'child');

  $effect(() => {
    if (profile !== null && known && !allowed) shell.navigate('/settings', { replaceState: true });
  });
</script>

<div class="settings">
  {#if section !== null}
    <a class="back" href="/settings">{t('settings.back')}</a>
  {/if}
  {#if known && allowed}
    {@render children()}
  {/if}
</div>
