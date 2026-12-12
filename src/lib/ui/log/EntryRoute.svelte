<script lang="ts">
  import { page } from '$app/state';
  import { FAMILY_VIEW } from '../shell/controller';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import EditorHost from './EditorHost.svelte';
  import EntryDetail from './EntryDetail.svelte';
  import { liveSnapshot } from './live.svelte';
  import { entryOwner } from './locate';

  // `/log/[entry]` and `/log/[entry]/edit` (spec 15 §7): finds the entry's owner from its id, then shows the entry or its editor.
  let { id, edit = false, draft = null }: { id: string; edit?: boolean; draft?: string | null } = $props();

  const live = liveSnapshot();
  const viewer = $derived(shell.snap.profile?.person ?? '');
  const viewing = $derived(shell.snap.viewing === null || shell.snap.viewing === FAMILY_VIEW ? viewer : shell.snap.viewing);
  const owner = $derived(live.value ? entryOwner(live.value, [viewing, viewer, ...shell.snap.people.map((m) => m.pubkey)], viewer, id, page.url.searchParams.get('owner') ?? undefined) : null);
</script>

{#if owner !== null}
  {#if edit}
    <EditorHost mode="edit" {owner} {id} {draft} />
  {:else}
    <EntryDetail {owner} {id} />
  {/if}
{:else if live.value}
  <p role="status">{t('errors.notFound')}</p>
  <a href="/log">{t('common.back')}</a>
{:else}
  <p role="status">{t('common.loading')}</p>
{/if}
