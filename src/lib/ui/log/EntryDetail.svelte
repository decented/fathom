<script lang="ts">
  import WritingReaders from './WritingReaders.svelte';
  import KeptPrivate from '../share/KeptPrivate.svelte';
  import { personNames } from '../person-names';
  import PersonCounter from '../PersonCounter.svelte';
  import { goto } from '$app/navigation';
  import { calendarBackTarget, withCalendarFrom } from '../calendar/navigation';
  import { page } from '$app/state';
  import { entryDetail, projects } from '$lib/views';
  import type { BlobSource } from './blob';
  import ConfirmDialog from './ConfirmDialog.svelte';
  import { deleteEntry } from './editor.svelte';
  import { deleteCopiesNote } from '../shell/delete-copies';
  import { longDate } from './format';
  import { liveSnapshot } from './live.svelte';
  import MediaGallery from './MediaGallery.svelte';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import { deletionNote } from '../wording/wording';
  import WordingLine from '../wording/WordingLine.svelte';

  // One entry (spec 07 §4-§6, §8): its words, media and project links, with Edit for the owner and Delete where the authority rules
  // allow it (an adult's own entries; a child's, a guardian's). Deleting asks first. Media are decrypted only when shown.
  let { owner, id }: { owner: string; id: string } = $props();

  const live = liveSnapshot();
  const session = $derived(shell.snap.session);
  const viewer = $derived(shell.snap.profile?.person ?? '');
  const readOnly = $derived(shell.editsHeld);
  const detail = $derived(live.value ? entryDetail(live.value, owner, id, viewer) : null);
  const titles = $derived(live.value ? new Map(projects(live.value, owner, viewer).map((p) => [p.id, p.title])) : new Map<string, string>());
  const who = $derived(shell.snap.people.find((m) => m.pubkey === owner));
  const calendarBack = $derived(calendarBackTarget(page.url.searchParams));
  const saved = $derived(page.url.searchParams.has('saved'));

  const source: BlobSource = async (sha256) => {
    try {
      return (await session?.fathom().blob(sha256)) ?? null;
    } catch {
      return null;
    }
  };

  let confirming = $state(false);
  let deleting = $state(false);
  let failure = $state<string | null>(null);

  async function remove(): Promise<void> {
    if (session === null || deleting) return;
    deleting = true;
    failure = await deleteEntry(session, owner, id);
    deleting = false;
    confirming = false;
    if (failure === null) void goto(withCalendarFrom('/log?deleted=1', calendarBack));
  }
</script>

<svelte:head><title>{t('entry.pageTitle')}</title></svelte:head>

{#if detail}
  <article class="entry" aria-labelledby="entry-h">
    {#if calendarBack}<a href={calendarBack}>{t('calendar.back')}</a>
    {:else}<a class="back" href="/log">{t('common.back')}</a>{/if}

    {#if saved}<p class="saved" role="status">{t('entry.saved')}</p>{/if}

    <header>
      <p class="date">
        {longDate(detail.date)}
        {#if who && owner !== viewer}<span class="who" data-colour={who.colour}><PersonCounter colour={who.colour} />{who.name}</span>{/if}
      </p>
      <h1 id="entry-h">{detail.title || t('entry.untitled')}</h1>
      <p class="meta">
        {#if detail.edited}<span>{t('entry.edited')}</span>{/if}
        {#if detail.confirmation === 'not-yet-confirmed'}<span>{t('sync.notConfirmed')}</span>{/if}
        {#if detail.concern}<span class="concern">{t('entry.concern')}</span>{/if}
      </p>
      {#if detail.concernNote}<p class="note">{detail.concernNote}</p>{/if}
    </header>

    {#if detail.form.text !== ''}<p class="text">{detail.form.text}</p>{/if}
    {#each detail.form.turns as turn}
      {#if turn.text !== ''}<p class="text turn {turn.from}">{#if turn.from==='ai'}<strong>{t('models.aiLabel')} </strong>{/if}{turn.text}</p>{/if}
    {/each}
    {#if detail.form.summary}<p class="text summary"><strong>{t('models.summaryLabel')} </strong>{detail.form.summary}</p>{/if}

    <MediaGallery media={detail.form.media} {source} />

    {#if detail.form.projectIds.length > 0}
      <ul class="chips" aria-label={t('editor.projects')}>
        {#each detail.form.projectIds as pid (pid)}
          <li class="chip">{titles.get(pid) ?? ''}</li>
        {/each}
      </ul>
    {/if}

    {#if owner !== viewer && who?.role === 'child' && shell.snap.profile?.role === 'guardian'}
      <p>{t('family.childWrote', { child: who.name })}</p>
    {/if}
    {#if live.value && owner === viewer}
      <WritingReaders snap={live.value} {owner} child={shell.snap.profile?.role === 'child'}
        savedId={id} kept />
      {#if shell.snap.profile?.role !== 'child'}<KeptPrivate item={id} type="entry" />{/if}
      {#if shell.snap.profile?.role === 'child' && !detail.can.delete}
        <p>{t('entry.askRemove', { guardians: personNames(live.value.ledger.record.guardians) })}</p>
      {/if}
    {/if}
    {#if failure}<p class="error" role="alert">{failure}</p>{/if}

    <div class="actions" data-noprint>
      {#if detail.can.edit && !readOnly}<a class="button primary" href={withCalendarFrom(`/log/${id}/edit?owner=${owner}`, calendarBack)}>{t('entry.edit')}</a>{/if}
      {#if detail.can.delete && !readOnly}<button type="button" onclick={() => (confirming = true)}>{t('entry.delete')}</button>{/if}
      <button type="button" onclick={() => window.print()}>{t('common.print')}</button>
    </div>
    <WordingLine {owner} item={id} type="entry" />
  </article>

  {#if confirming}
    <ConfirmDialog message={t('entry.deleteConfirm')} note={deletionNote(deleteCopiesNote(session, shell.snap.profile?.role === 'adult'), live.value, owner, id, 'entry', viewer)} confirmLabel={t('common.delete')} busy={deleting} onconfirm={() => void remove()} oncancel={() => (confirming = false)} />
  {/if}
{:else if live.value}
  <p role="status">{t('errors.notFound')}</p>
  <a href={calendarBack ?? '/log'}>{calendarBack ? t('calendar.back') : t('common.back')}</a>
{:else}
  <p role="status">{t('common.loading')}</p>
{/if}

<style>
  .entry {
    max-width: 44rem;
  }
  .back {
    display: inline-block;
    margin-bottom: 0.5rem;
  }
  @container sheet (min-width: 40rem) {
    .back {
      display: none;
    }
  }
  .date {
    margin: 0;
    color: var(--text-muted);
  }
  .who {
    margin-left: 0.5rem;
    display: inline-flex;
    gap: 0.35rem;
    align-items: center;
    color: var(--text);
    font-weight: 600;
  }
  .meta {
    display: flex;
    gap: 0.75rem;
    margin: 0 0 var(--gap);
    color: var(--text-muted);
    font-size: 0.875rem;
  }
  .concern {
    color: var(--warn-text);
    background: var(--warn-bg);
    padding: 0 0.5rem;
    border-radius: var(--radius);
  }
  .text {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .turn.fathom,
  .turn.ai,
  .summary {
    color: var(--text-muted);
  }
  .saved {
    padding: 0.5rem 0.75rem;
    background: var(--surface-2);
    border-radius: var(--radius);
    font-weight: 600;
  }
  .chips {
    list-style: none;
    margin: 0 0 var(--gap);
    padding: 0;
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
  }
  .chip {
    padding: 0.125rem 0.75rem;
    border: 1px solid var(--border);
    border-radius: 999px;
    background: var(--surface-2);
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    margin-top: var(--gap);
  }
  .button {
    display: inline-flex;
    align-items: center;
    text-decoration: none;
  }
  .error {
    color: var(--danger);
    font-weight: 600;
  }
</style>
