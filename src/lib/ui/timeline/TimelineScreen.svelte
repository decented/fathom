<script lang="ts">
  import PartFailed from '../shell/PartFailed.svelte';
    import { logStream, projects, timeline, type TimelineKind } from '$lib/views';
  import { type Anchors, loadAnchors, withAnchors } from '$lib/views/anchors';
  import { liveSnapshot } from '../log/live.svelte';
  import { longDate } from '../log/format';
  import { deviceClock } from '../plan/browser';
  import { FAMILY_VIEW } from '../shell/controller';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import { confirmationWords } from './confirmation';
  import { dayLabel, monthLabel } from './format';
  import TimelineEntry from './TimelineEntry.svelte';
  import '../plan/plan.css';
  import { waitsHere } from '../shell/waits-here';

  // The timeline (spec 10 §1, 15 §1): the viewed person's record, newest month first, with filters by project, type and date range. Items carry
  // their confirmation state in words. No scores, no streaks, no counts presented as achievement - the timeline is evidence, not a leaderboard.
  // Derived when the snapshot or a filter changes; the date fields apply on change, not on every keystroke.
  const live = liveSnapshot();
  const waits = $derived(waitsHere(live.value));
  const tz = deviceClock().tz;
  const viewer = $derived(shell.snap.profile?.person ?? '');
  // Spec 15 §1: the Timeline has no Family view; the switcher offers the viewer and, for a guardian, each child.
  const viewing = $derived(shell.snap.viewing === null || shell.snap.viewing === FAMILY_VIEW ? viewer : shell.snap.viewing);
  const own = $derived(viewing === viewer);
  const who = $derived(shell.snap.people.find((m) => m.pubkey === viewing));
  // Spec 10 §3: an adult makes portfolios for their own timeline; a child's is made by the child or a guardian.
  const canMake = $derived(own || (who?.role === 'child' && shell.snap.profile?.role === 'guardian'));

  type KindChoice = TimelineKind | '';
  let projectId = $state('');
  let kind = $state<KindChoice>('');
  let from = $state('');
  let to = $state('');

  const filters = $derived({
    ...(projectId !== '' ? { projectId } : {}),
    ...(kind !== '' ? { kinds: [kind] } : {}),
    ...(from !== '' ? { from } : {}),
    ...(to !== '' ? { to } : {}),
  });
  const filtered = $derived(projectId !== '' || kind !== '' || from !== '' || to !== '');
  const backwards = $derived(from !== '' && to !== '' && to < from);

  // Spec 10 §1: which batches have a timestamp proof. They load after the snapshot (the proof reader is fetched on demand, and only when a timestamp fact
  // exists), so a row first shows "Confirmed" and settles into its anchor state. Only the batches of the months this screen renders (the filtered timeline) are
  // read, newest first, and a load replays at most a fixed number of proofs that were not read before (views/anchors.ts), so a long history never costs a long
  // wait: widening the date range or clearing a filter brings older months into view, and the load that follows reads their proofs too. The last answer stays laid
  // over the timeline until the next arrives (a batch's anchor does not change with the snapshot or a filter), so a new snapshot never makes an anchored row flash
  // back to "Confirmed"; an answer for a snapshot or a filter that has since changed is discarded.
  const plain = $derived(live.value ? timeline(live.value, viewing, filters, tz) : []);
  let anchors = $state.raw<Anchors | null>(null);
  $effect(() => {
    const snap = live.value;
    if (!snap) return;
    let current = true;
    void loadAnchors(snap, plain).then((value) => {
      if (current) anchors = value;
    });
    return () => {
      current = false;
    };
  });
  const months = $derived(live.value && anchors ? withAnchors(live.value, plain, anchors) : plain);
  const shown = $derived(months.reduce((n, m) => n + m.items.length, 0));
  const rows = $derived(live.value ? projects(live.value, viewing, viewer) : []);
  const projectTitles = $derived(new Map(rows.map((p) => [p.id, p.title])));
  // The title of an entry a to-do was ticked in (spec 10 §1): from the whole log, not the filtered timeline, so a filter never hides it.
  const entryTitles = $derived.by(() => {
    const out = new Map<string, string>();
    if (!live.value) return out;
    for (const g of logStream(live.value, { person: viewing }, viewer)) for (const e of g.entries) out.set(e.id, e.title);
    return out;
  });

  function clear(): void {
    projectId = '';
    kind = '';
    from = '';
    to = '';
  }
  const setFrom = (e: Event & { currentTarget: HTMLInputElement }): void => void (from = e.currentTarget.value);
  const setTo = (e: Event & { currentTarget: HTMLInputElement }): void => void (to = e.currentTarget.value);
</script>

<section class="timeline" aria-labelledby="tl-h">
  <h1 id="tl-h">{#if own || !who}{t('timeline.title')}{:else}{t('timeline.person', { name: who.name })}{/if}</h1>
  {#if shell.snap.viewing === FAMILY_VIEW}<p>{t('family.ownOnly')}</p>{/if}
  <!-- Spec 10 §4: an evidence file of chosen items, for someone outside the family to check. -->
  <p><a href="/timeline?proof">{t('proof.open')}</a></p>

  <form class="filters" aria-label={t('filter.title')} onsubmit={(e) => e.preventDefault()}>
    <div>
      <label for="tl-project">{t('filter.project')}</label>
      <select id="tl-project" bind:value={projectId}>
        <option value="">{t('filter.any')}</option>
        {#each rows as p (p.id)}<option value={p.id}>{p.title}</option>{/each}
      </select>
    </div>
    <div>
      <label for="tl-kind">{t('filter.mode')}</label>
      <select id="tl-kind" bind:value={kind}>
        <option value="">{t('filter.any')}</option>
        <option value="entry">{t('timeline.typeEntries')}</option>
        <option value="project">{t('plan.projects')}</option>
        <option value="todo">{t('plan.todos')}</option>
        <option value="removed">{t('filter.typeRemoved')}</option>
      </select>
    </div>
    <div>
      <label for="tl-from">{t('filter.from')}</label>
      <input id="tl-from" type="date" value={from} max={to || undefined} onchange={setFrom} />
    </div>
    <div>
      <label for="tl-to">{t('filter.to')}</label>
      <input id="tl-to" type="date" value={to} min={from || undefined} onchange={setTo} />
    </div>
    {#if filtered}<button type="button" onclick={clear}>{t('filter.clear')}</button>{/if}
  </form>
  {#if backwards}<p class="plan-note">{t('filter.rangeOrder')}</p>{/if}

  <!-- One persistent live region for what the filters did, so a screen reader hears each change (never a node that appears with its text). -->
  <div class="visually-hidden" role="status">
    {#if live.value === null}{t('common.loading')}
    {:else if backwards}{t('filter.rangeOrder')}
    {:else if shown === 0}{filtered ? t('timeline.emptyFiltered') : waits ? t('waits.nothingHere') : t('timeline.empty')}
    {:else if filtered}{t('filter.showing', { count: shown })}{/if}
  </div>

  {#if live.value === null}
    <p>{t('common.loading')}</p>
  {:else if shown === 0}
    <p class="empty">{filtered ? t('timeline.emptyFiltered') : waits ? t('waits.nothingHere') : t('timeline.empty')}</p>
  {:else}
    {#each months as m (m.month)}
      <section class="month" aria-labelledby={`m-${m.month}`}>
        <h2 id={`m-${m.month}`}>{monthLabel(m.month)}</h2>
        <ul>
          {#each m.items as item (item.key)}
            <li class="item" data-kind={item.kind}>
              <span class="when">{dayLabel(item.date)}</span>
              <div class="what">
                {#if item.kind === 'entry'}
                  <TimelineEntry {item} snap={live.value} {viewer} {tz} titles={projectTitles} />
                {:else if item.kind === 'project'}
                  <a class="title" href={`/plan/project/${item.id}`}>
                    {#if item.event === 'started'}{t('timeline.projectStarted', { title: item.title })}
                    {:else if item.event === 'done'}{t('timeline.projectDone', { title: item.title })}
                    {:else}{t('timeline.projectArchived', { title: item.title })}{/if}
                  </a>
                  <p class="meta"><span>{confirmationWords(item.confirmation)}</span></p>
                {:else if item.kind === 'todo'}
                  <span class="title">{t('timeline.todoTicked', { title: item.title })}</span>
                  <p class="meta">
                    {#if item.projectId && projectTitles.get(item.projectId)}<span class="plan-chip">{projectTitles.get(item.projectId)}</span>{/if}
                    {#if item.citedEntryId && entryTitles.has(item.citedEntryId)}
                      <a href={`/log/${item.citedEntryId}`}>{t('tl.citedIn', { title: entryTitles.get(item.citedEntryId) || t('entry.untitled') })}</a>
                    {/if}
                    <span>{confirmationWords(item.confirmation)}</span>
                  </p>
                {:else}
                  <span class="title removed">
                    {#if item.itemType === 'entry'}{t('timeline.removedEntry', { date: longDate(item.date) })}
                    {:else if item.itemType === 'project'}{t('timeline.removedProject', { date: longDate(item.date) })}
                    {:else}{t('timeline.removedTodo', { date: longDate(item.date) })}{/if}
                  </span>
                  <p class="meta"><span>{confirmationWords(item.confirmation)}</span></p>
                {/if}
              </div>
            </li>
          {/each}
        </ul>
      </section>
    {/each}
  {/if}

  <!-- The portfolio list and builder link load after the timeline, so they never weigh on the first screen. -->
  {#await import('./PortfolioPanel.svelte') then panel}<panel.default owner={viewing} {viewer} {canMake} />{:catch}<PartFailed />{/await}
</section>

<style>
  .timeline {
    max-width: 50rem;
    min-width: 0;
  }
  .filters {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem 0.75rem;
    align-items: end;
    margin-bottom: var(--gap);
  }
  .filters > div { min-width: 0; max-width: 100%; }
  select,
  input[type='date'] {
    min-width: 0;
    min-height: var(--target);
    padding: 0.25rem 0.5rem;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
    max-width: 100%;
  }
  .empty {
    color: var(--text-muted);
  }
  .month h2 {
    font-size: 1.125rem;
    margin: calc(var(--gap) * 1.5) 0 0.5rem;
    color: var(--text-muted);
  }
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .item {
    display: grid;
    grid-template-columns: 6.5rem minmax(0, 1fr);
    gap: 0.75rem;
    padding: 0.5rem 0.75rem;
    margin-bottom: 0.375rem;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
  }
  .when {
    font-size: 0.875rem;
    color: var(--text-muted);
  }
  .what {
    min-width: 0;
  }
  .title {
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  .removed {
    font-weight: 400;
    color: var(--text-muted);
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
  @container sheet (max-width: 30rem) {
    .item {
      grid-template-columns: minmax(0, 1fr);
      gap: 0.25rem;
    }
  }
</style>
