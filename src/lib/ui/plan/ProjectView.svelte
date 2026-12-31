<script lang="ts">
  import { personNames } from '../person-names';
  import PersonCounter from '../PersonCounter.svelte';
  import { tick as drawn } from 'svelte';
  import { page } from '$app/state';
  import { goto } from '$app/navigation';
  import { projectDetail, projects } from '$lib/views';
  import { stillShared } from '../../core/model/still-shared';
  import ConfirmDialog from '../log/ConfirmDialog.svelte';
  import { longDate } from '../log/format';
  import { liveSnapshot } from '../log/live.svelte';
  import { deleteCopiesNote } from '../shell/delete-copies';
  import { FAMILY_VIEW } from '../shell/controller';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import { deletionNote } from '../wording/wording';
  import WordingLine from '../wording/WordingLine.svelte';
  import { createPlanActions, leaveNotice } from './actions.svelte';
  import { liveClock } from './clock.svelte';
  import { deadlineText } from './format';
  import { calendarBackTarget, carryItemQuery } from '../calendar/navigation';
  import { projectOwner } from './locate';
  import { settleFocus } from './refocus';
  import { tierOf } from './requests';
  import './plan.css';
  import TodoItem from './TodoItem.svelte';
  import GoneForms from './GoneForms.svelte';
  import UndoToast from './UndoToast.svelte';

  // One project (spec 08 §2): description and deadline at the top, then its open to-dos, then the log entries linked to it, newest first.
  // "A record of work, not a task board." Mark done, archive or reopen ask for nothing; Delete asks first and is guardian-only for a child's.
  let { id }: { id: string } = $props();

  const live = liveSnapshot();
  const actions = createPlanActions();
  const viewer = $derived(shell.snap.profile?.person ?? '');
  const viewing = $derived(shell.snap.viewing === null || shell.snap.viewing === FAMILY_VIEW ? viewer : shell.snap.viewing);
  const readOnly = $derived(shell.editsHeld);
  const ticking = liveClock();
  const clock = $derived(ticking.value);

  const owner = $derived(live.value ? projectOwner(live.value, [viewing, viewer, ...shell.snap.people.map((m) => m.pubkey)], viewer, id, page.url.searchParams.get('owner') ?? undefined) : null);
  const detail = $derived(live.value && owner !== null ? projectDetail(live.value, owner, id, viewer, clock.tz) : null);
  const ownerProjects = $derived(live.value && owner !== null ? projects(live.value, owner, viewer, clock.tz) : []);
  const who = $derived(shell.snap.people.find((m) => m.pubkey === owner));

  /** The person's own private thing in their shared project, which the badge above doesn't speak for (08 §4). */
  const keptHere = (item: string, type: 'entry' | 'todo'): boolean => !!live.value && owner === viewer && detail?.project.shared === true && tierOf(live.value, owner, item, type) === 'private' && stillShared(live.value, owner, item, type).length === 0;

  // Opened from a calendar deadline: Back returns to that calendar page (spec 09); otherwise to the plan list.
  const calendarBack = $derived(calendarBackTarget(page.url.searchParams));

  let confirming = $state(false);
  let busy = $state(false);

  const pageHeading = () => [document.querySelector<HTMLElement>('main h1'), document.getElementById('main')];

  async function status(next: 'active' | 'done' | 'archived', pressed: HTMLElement): Promise<void> {
    if (owner === null || busy) return;
    busy = true;
    const ok = await actions.setStatus(owner, id, next);
    busy = false;
    if (!ok) return;
    await drawn();
    settleFocus(pressed, pageHeading());
  }

  async function remove(): Promise<void> {
    if (owner === null || busy) return;
    busy = true;
    const gone = { owner, id, title: detail?.project.title ?? '' };
    const ok = await actions.deleteProject(owner, id);
    busy = false;
    confirming = false;
    if (ok) {
      leaveNotice({ kind: 'deleted', ...gone });
      await goto('/plan');
      settleFocus(null, pageHeading());
    }
  }
</script>

<svelte:head><title>{t('plan.project')}</title></svelte:head>

{#if live.value}<GoneForms snap={live.value} {actions} {clock} projects={ownerProjects} {readOnly} />{/if}

{#if detail}
  {@const p = detail.project}
  <article class="project" aria-labelledby="project-h">
    <a class="back" href={calendarBack ?? '/plan'}>{calendarBack ? t('calendar.back') : t('common.back')}</a>
    <header>
      {#if who && owner !== viewer}<p class="who"><span class="who-name" data-colour={who.colour}><PersonCounter colour={who.colour} />{who.name}</span></p>{/if}
      <h1 id="project-h">{p.title}</h1>
      <p class="meta">
        <span class="plan-chip">{p.status === 'active' ? t('plan.statusActive') : p.status === 'done' ? t('plan.statusDone') : t('plan.statusArchived')}</span>
        {#if p.shared}<span class="plan-chip">{t(shell.snap.profile?.role === 'adult' ? 'solo.sharedProject' : 'plan.sharedBadge')}</span>{/if}
        {#if p.deadline.kind !== 'none'}<span>{deadlineText(p.deadline, clock.tz)}</span>{/if}
        {#if p.confirmation === 'not-yet-confirmed'}<span class="unconfirmed-mark" role="img" aria-label={t('sync.notConfirmed')} title={t('sync.notConfirmed')}></span>{/if}
      </p>
    </header>

    {#if p.description}<p class="description">{p.description}</p>{/if}

    {#if actions.error && actions.itemEdits === 0}<p class="plan-error" role="alert">{actions.error}</p>{/if}

    {#if !readOnly && (p.can.edit || p.can.delete)}
      <div class="plan-actions" data-noprint>
        {#if p.can.edit}
          <a class="button primary plan-link-button" href={`/plan/project/${id}/edit${carryItemQuery(page.url.searchParams)}`}>{t('common.edit')}</a>
          {#if p.status === 'active'}
            <button type="button" aria-disabled={busy} onclick={(e) => void status('done', e.currentTarget)}>{t('plan.markDone')}</button>
            <button type="button" aria-disabled={busy} onclick={(e) => void status('archived', e.currentTarget)}>{t('plan.archive')}</button>
          {:else}
            <button type="button" aria-disabled={busy} onclick={(e) => void status('active', e.currentTarget)}>{t('plan.reopen')}</button>
            {#if p.status === 'done'}<button type="button" aria-disabled={busy} onclick={(e) => void status('archived', e.currentTarget)}>{t('plan.archive')}</button>{/if}
          {/if}
        {/if}
        {#if p.can.delete}<button type="button" onclick={() => (confirming = true)}>{t('plan.deleteProject')}</button>{/if}
      </div>
    {/if}

    {#if live.value && owner === viewer && shell.snap.profile?.role === 'child' && !p.can.delete}
      <p>{t('plan.askDelete', { guardians: personNames(live.value.ledger.record.guardians) })}</p>
    {/if}
    <section aria-labelledby="open-h">
      <h2 id="open-h">{t('plan.openTodosHeading')}</h2>
      {#if detail.openTodos.length === 0}
        <p class="empty">{t('plan.noOpenTodos')}</p>
      {:else}
        <ul>
          {#each detail.openTodos as row (row.id)}<TodoItem {row} {actions} {clock} projects={ownerProjects} {readOnly} onlyYou={keptHere(row.id, 'todo')} />{/each}
        </ul>
      {/if}
    </section>

    <section aria-labelledby="entries-h">
      <h2 id="entries-h">{t('entry.linkedHeading')}</h2>
      {#if detail.entries.length === 0}
        <p class="empty">{t('entry.linkedNone')}</p>
      {:else}
        <ul>
          {#each detail.entries as e (e.id)}
            <li>
              <a class="entry" href={`/log/${e.id}`}>
                <span class="date">{longDate(e.date)}</span>
                <span class="title">{e.title || t('entry.untitled')}</span>
                {#if keptHere(e.id, 'entry')}<span class="plan-chip">{t('plan.onlyYou')}</span>{/if}
              </a>
            </li>
          {/each}
        </ul>
      {/if}
    </section>
    <WordingLine owner={owner ?? ''} item={id} type="project" />
  </article>
  <UndoToast {actions} />

  {#if confirming}
    <ConfirmDialog message={t('entry.deleteProjectConfirm', { title: p.title })} note={deletionNote(deleteCopiesNote(shell.snap.session, shell.snap.profile?.role === 'adult'), live.value, owner ?? '', id, 'project', viewer)} confirmLabel={t('common.delete')} {busy} onconfirm={() => void remove()} oncancel={() => (confirming = false)} />
  {/if}
{:else if live.value}
  <p role="status">{t('errors.notFound')}</p>
  <a href="/plan">{t('common.back')}</a>
{:else}
  <p role="status">{t('common.loading')}</p>
{/if}

<style>
  .project {
    max-width: 44rem;
  }
  .back {
    display: inline-block;
    margin-bottom: 0.5rem;
  }
  .who {
    margin: 0;
  }
  .who-name {
    display: inline-flex;
    gap: 0.35rem;
    align-items: center;
    font-weight: 600;
  }
  .meta {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    align-items: center;
    color: var(--text-muted);
  }
  .description {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  section {
    margin-top: calc(var(--gap) * 1.5);
  }
  ul {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .empty {
    color: var(--text-muted);
  }
  .entry {
    display: flex;
    flex-wrap: wrap;
    gap: 0.25rem 0.75rem;
    align-items: baseline;
    padding: 0.5rem 0.75rem;
    min-height: var(--target);
    margin-bottom: 0.375rem;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
    color: var(--text);
    text-decoration: none;
  }
  .date {
    color: var(--text-muted);
    font-size: 0.875rem;
  }
  .title {
    font-weight: 600;
    overflow-wrap: anywhere;
  }
</style>
