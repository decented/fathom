<script lang="ts">
  import { portfolioDetail, portfolioDocument } from '$lib/views/portfolio';
  import type { BlobSource } from '../log/blob';
  import { longDate } from '../log/format';
  import { liveSnapshot } from '../log/live.svelte';
  import MediaImage from '../log/MediaImage.svelte';
  import { deviceClock } from '../plan/browser';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import { leftOutNotice } from './portfolio-notices';
  import './portfolio-print.css';

  // The readable document of a portfolio (spec 10 §3, output 1): title, the person's name, the dates, then each chosen item in the chosen order with its date,
  // title, words or answers, chosen photos (decrypted here, as everywhere), project names and comment. Printed, or saved as a PDF, through the platform's
  // print dialog. It reads only this device, carries no proof, and says so once. Items that can't be shown on this device are left out, and counted.
  let { owner, id }: { owner: string; id: string } = $props();

  const live = liveSnapshot();
  const tz = deviceClock().tz;
  const session = $derived(shell.snap.session);
  const viewer = $derived(shell.snap.profile?.person ?? '');
  const doc = $derived(live.value ? portfolioDocument(live.value, owner, id, viewer, tz) : null);
  const who = $derived(shell.snap.people.find((m) => m.pubkey === owner));
  const canEdit = $derived(live.value !== null && !shell.editsHeld && portfolioDetail(live.value, owner, id, viewer)?.can.edit === true);

  const source: BlobSource = async (sha256) => {
    try {
      return (await session?.fathom().blob(sha256)) ?? null;
    } catch {
      return null;
    }
  };
</script>

{#if doc}
  <article class="portfolio-doc" aria-labelledby="pd-h">
    <p class="back" data-noprint><a href="/timeline">{t('common.back')}</a></p>

    <header>
      <h1 id="pd-h">{doc.title}</h1>
      {#if who}<p class="person">{who.name}</p>{/if}
      <p class="dates">{t('portfolio.docDates', { from: longDate(doc.dateFrom), to: longDate(doc.dateTo) })}</p>
    </header>

    {#if doc.overall !== ''}<p class="comment overall">{doc.overall}</p>{/if}

    {#if doc.items.length === 0}
      <p class="empty">{t('portfolio.docEmpty')}</p>
    {:else}
      <ol class="items">
        {#each doc.items as item (item.id)}
          <li class="doc-item">
            <p class="when">
              {longDate(item.date)}
              {#if item.kind === 'project'}<span class="kind">{t('portfolio.kindProject')}</span>{:else if item.kind === 'todo'}<span class="kind">{t('portfolio.kindTodo')}</span>{/if}
            </p>
            {#if item.title !== ''}<h2>{item.title}</h2>{:else if item.kind === 'entry'}<h2>{t('entry.untitled')}</h2>{/if}
            {#if item.text !== ''}<p class="text">{item.text}</p>{/if}
            {#each item.turns as turn, i (i)}
              {#if turn.text !== ''}<p class="text turn {turn.from}">{#if turn.from === 'ai'}<strong>{t('models.aiLabel')} </strong>{/if}{turn.text}</p>{/if}
            {/each}
            {#if item.summary !== ''}<p class="text summary"><strong>{t('models.summaryLabel')} </strong>{item.summary}</p>{/if}
            {#if item.photos.length > 0}
              <ul class="photos">
                {#each item.photos as p (p.mediaId)}
                  <li style:aspect-ratio={p.width && p.height ? `${p.width} / ${p.height}` : '4 / 3'}>
                    <MediaImage image={p} {source} alt={t('media.photoAlt')} fit="contain" />
                  </li>
                {/each}
              </ul>
            {/if}
            {#if item.projectNames.length > 0}
              <ul class="chips" aria-label={t('editor.projects')}>
                {#each item.projectNames as n, i (i)}<li class="chip">{n}</li>{/each}
              </ul>
            {/if}
            {#if item.note !== ''}<p class="comment"><strong>{t('portfolio.commentLabel')} </strong>{item.note}</p>{/if}
          </li>
        {/each}
      </ol>
    {/if}

    {#if doc.leftOut > 0}<p class="left-out" role="status">{leftOutNotice(doc.leftOut)}</p>{/if}
    <p class="no-proof">{t('portfolio.noProof')}</p>

    <div class="actions" data-noprint>
      <button type="button" class="primary" onclick={() => window.print()}>{t('common.print')}</button>
      {#if canEdit}<a class="button" href={`/timeline?portfolio=${id}&owner=${owner}&edit`}>{t('common.edit')}</a>{/if}
      <a class="button" href={`/timeline?proof=${id}&owner=${owner}`}>{t('portfolio.makeEvidence')}</a>
    </div>
  </article>
{:else if live.value}
  <p role="status">{t('errors.notFound')}</p>
  <a href="/timeline">{t('common.back')}</a>
{:else}
  <p role="status">{t('common.loading')}</p>
{/if}

<style>
  .portfolio-doc {
    max-width: 44rem;
    min-width: 0;
  }
  h1 {
    margin-bottom: 0.25rem;
    overflow-wrap: anywhere;
  }
  .person {
    margin: 0;
    font-weight: 600;
  }
  .dates,
  .when {
    margin: 0;
    color: var(--text-muted);
  }
  .items {
    list-style: none;
    margin: var(--gap) 0 0;
    padding: 0;
    display: grid;
    gap: var(--gap);
  }
  .doc-item {
    padding: 0.75rem;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
    min-width: 0;
  }
  h2 {
    font-size: 1.125rem;
    margin: 0.25rem 0;
    overflow-wrap: anywhere;
  }
  .kind {
    margin-left: 0.5rem;
    padding: 0 0.5rem;
    border: 1px solid var(--border);
    border-radius: 999px;
    font-size: 0.875rem;
  }
  .text,
  .comment {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .turn.fathom,
  .turn.ai,
  .summary {
    color: var(--text-muted);
  }
  .comment {
    padding-left: 0.75rem;
    border-left: 3px solid var(--border);
  }
  .photos,
  .chips {
    list-style: none;
    margin: 0.5rem 0;
    padding: 0;
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
  }
  .photos li {
    width: min(100%, 20rem);
    overflow: hidden;
  }
  .chip {
    padding: 0.125rem 0.75rem;
    border: 1px solid var(--border);
    border-radius: 999px;
    background: var(--surface-2);
  }
  .left-out,
  .no-proof,
  .empty {
    color: var(--text-muted);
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
</style>
