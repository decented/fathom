<script lang="ts">
  import { entryDetail, localParts, type TimelineItem } from '$lib/views';
  import type { Snapshot } from '$lib/core';
  import { longDate } from '../log/format';
  import { t } from '../t';
  import { confirmationWords } from './confirmation';
  import EarlierVersion from './EarlierVersion.svelte';

  // An entry on the timeline (spec 10 §1): its current form, "edited" when there are earlier versions, and those versions on tap. The versions' text is
  // read from the snapshot only once the row is opened, never for every row.
  type EntryItem = Extract<TimelineItem, { kind: 'entry' }>;
  let {
    item,
    snap,
    viewer,
    tz,
    titles,
  }: { item: EntryItem; snap: Snapshot; viewer: string; tz: string; titles: ReadonlyMap<string, string> } = $props();

  let open = $state(false);
  // Newest of the earlier versions first; the last standing revision is the current form, which the row already shows.
  const earlier = $derived(open ? (entryDetail(snap, item.owner, item.id, viewer)?.revisions.slice(0, -1).reverse() ?? []) : []);
  const bodyId = $derived(`earlier-${item.id}`);
  // The timeline's own reading of each earlier version's state, which includes the batch's timestamp (the detail view's reading does not).
  const states = $derived(new Map(item.earlier.map((e) => [e.factId, e.confirmation])));
</script>

<div class="line">
  <a class="title" href={`/log/${item.id}`}>{item.title || t('entry.untitled')}</a>
  {#if item.edited}<span class="plan-chip">{t('entry.edited')}</span>{/if}
</div>
<p class="meta">
  {#each item.projectIds as pid (pid)}
    {#if titles.get(pid)}<span class="plan-chip">{titles.get(pid)}</span>{/if}
  {/each}
  <span>{confirmationWords(item.confirmation)}</span>
</p>
{#if item.edited}
  <button type="button" class="toggle" aria-expanded={open} aria-controls={bodyId} onclick={() => (open = !open)}>
    {open ? t('tl.hideEarlier') : t('tl.earlier')}
  </button>
  {#if open}
    <ol id={bodyId} class="versions">
      {#each earlier as v (v.factId)}
        {@const when = localParts(v.createdAt, tz)}
        <li>
          <p class="meta">
            <span>{t('tl.versionSaved', { date: longDate(when.date), time: when.time })}</span>
            <span>{confirmationWords(states.get(v.factId) ?? v.confirmation)}</span>
          </p>
          <EarlierVersion form={v.form} />
        </li>
      {/each}
    </ol>
  {/if}
{/if}

<style>
  .line {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    align-items: center;
  }
  .title {
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  .meta {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    align-items: center;
    margin: 0.125rem 0 0;
    font-size: 0.875rem;
    color: var(--text-muted);
  }
  .toggle {
    margin-top: 0.25rem;
    min-height: var(--target);
  }
  .versions {
    margin: 0.5rem 0 0;
    padding: 0;
    list-style: none;
    display: grid;
    gap: 0.5rem;
  }
  .versions li {
    padding: 0.5rem 0.75rem;
    border-left: 3px solid var(--border);
    background: var(--surface-2);
    border-radius: 0 var(--radius) var(--radius) 0;
  }
</style>
