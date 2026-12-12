<script lang="ts">
  import { personNames } from '../person-names';
  import PersonCounter from '../PersonCounter.svelte';
  import { page } from '$app/state';
  import { goto } from '$app/navigation';
  import { projectDetail, projects } from '$lib/views';
  import ConfirmDialog from '../log/ConfirmDialog.svelte';
  import { longDate } from '../log/format';
  import { liveSnapshot } from '../log/live.svelte';
  import { deleteCopiesNote } from '../shell/delete-copies';
  import { FAMILY_VIEW } from '../shell/controller';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import { createPlanActions } from './actions.svelte';
  import { liveClock } from './clock.svelte';
  import { deadlineText } from './format';
  import { calendarBackTarget, carryItemQuery } from '../calendar/navigation';
  import { projectOwner } from './locate';
  import './plan.css';
  import TodoItem from './TodoItem.svelte';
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

  // Opened from a calendar deadline: Back returns to that calendar page (spec 09); otherwise to the plan list.
  const calendarBack = $derived(calendarBackTarget(page.url.searchParams));

  let confirming = $state(false);
  let busy = $state(false);

  async function status(next: 'active' | 'done' | 'archived'): Promise<void> {
    if (owner === null || busy) return;
    busy = true;
    await actions.setStatus(owner, id, next);
    busy = false;
  }

  async function remove(): Promise<void> {
    if (owner === null || busy) return;
    busy = true;
    const ok = await actions.deleteProject(owner, id);
    busy = false;
    confirming = false;
    if (ok) void goto('/plan');
  }
</script>

<svelte:head><title>{t('plan.project')}</title></svelte:head>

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
        {#if p.confirmation === 'not-yet-confirmed'}<span>{t('sync.notConfirmed')}</span>{/if}
      </p>
    </header>

    {#if p.description}<p class="description">{p.description}</p>{/if}

    {#if actions.error && actions.itemEdits === 0}<p class="plan-error" role="alert">{actions.error}</p>{/if}

    {#if !readOnly && (p.can.edit || p.can.delete)}
      <div class="plan-actions" data-noprint>
        {#if p.can.edit}
          <a class="button primary plan-link-button" href={`/plan/project/${id}/edit${carryItemQuery(page.url.searchParams)}`}>{t('common.edit')}</a>
          {#if p.status === 'active'}
            <button type="button" disabled={busy} onclick={() => void status('done')}>{t('plan.markDone')}</button>
            <button type="button" disabled={busy} onclick={() => void status('archived')}>{t('plan.archive')}</button>
          {:else}
            <button type="button" disabled={busy} onclick={() => void status('active')}>{t('plan.reopen')}</button>
            {#if p.status === 'done'}<button type="button" disabled={busy} onclick={() => void status('archived')}>{t('plan.archive')}</button>{/if}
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
          {#each detail.openTodos as row (row.id)}<TodoItem {row} {actions} {clock} projects={ownerProjects} {readOnly} />{/each}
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
              </a>
            </li>
          {/each}
        </ul>
      {/if}
    </section>
  </article>
  <UndoToast {actions} />

  {#if confirming}
    <ConfirmDialog message={t('entry.deleteProjectConfirm')} note={deleteCopiesNote(shell.snap.session, shell.snap.profile?.role === 'adult')} confirmLabel={t('common.delete')} {busy} onconfirm={() => void remove()} oncancel={() => (confirming = false)} />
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
