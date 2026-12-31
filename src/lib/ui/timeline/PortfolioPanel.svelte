<script lang="ts">
  import { portfolios } from '$lib/views/portfolio';
  import { liveSnapshot } from '../log/live.svelte';
  import { deleteCopiesNote } from '../shell/delete-copies';
  import { longDate } from '../log/format';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import ConfirmDialog from '../log/ConfirmDialog.svelte';
  import { createPlanActions } from '../plan/actions.svelte';
  import { deletePortfolioRequest } from './portfolio-requests';
  import '../plan/plan.css';
  import { waitsHere } from '../shell/waits-here';

  // The portfolios of the person being viewed (spec 10 §3), under the timeline's filters: each opens its readable document; whoever may change it can edit
  // or delete it. A portfolio is a selection only, so deleting one never removes what it points at. Loaded only when the Timeline screen is.
  let { owner, viewer, canMake }: { owner: string; viewer: string; canMake: boolean } = $props();

  const live = liveSnapshot();
  const waits = $derived(waitsHere(live.value));
  const actions = createPlanActions();
  const rows = $derived(live.value ? portfolios(live.value, owner, viewer) : []);
  const readOnly = $derived(shell.editsHeld);
  let removing = $state<string | null>(null);
  let busy = $state(false);
  let done = $state(false);
  let heading = $state<HTMLElement>();

  async function remove(id: string): Promise<void> {
    if (busy) return;
    busy = true;
    const ok = await actions.run((snap) => [deletePortfolioRequest(snap, owner, id)]);
    busy = false;
    if (ok) {
      removing = null;
      done = true;
      // The row that had focus is gone: focus goes to the list's heading.
      queueMicrotask(() => heading?.focus());
    }
  }
  const q = $derived(`&owner=${owner}`);
</script>

<section class="portfolios" aria-labelledby="pf-list-h">
  <h2 id="pf-list-h" tabindex="-1" bind:this={heading}>{t('timeline.portfolio')}</h2>
  {#if live.value !== null && rows.length === 0}<p class="empty">{waits ? t('waits.nothingHere') : t('timeline.portfolioNone')}</p>{/if}
  <ul>
    {#each rows as p (p.id)}
      <li class="card">
        <a class="title" href={`/timeline?portfolio=${p.id}${q}`}>{p.title}</a>
        <p class="meta">{t('portfolio.docDates', { from: longDate(p.dateFrom), to: longDate(p.dateTo) })}</p>
        <p class="meta">{t('portfolio.itemCount', { count: p.items.length })}</p>
        {#if (p.can.edit || p.can.delete) && !readOnly}
          <p class="row">
            {#if p.can.edit}<a class="button plan-link-button" href={`/timeline?portfolio=${p.id}${q}&edit`}>{t('common.edit')}</a>{/if}
            {#if p.can.delete}<button type="button" onclick={() => (removing = p.id)}>{t('common.delete')}</button>{/if}
          </p>
        {/if}
      </li>
    {/each}
  </ul>
  <div class="visually-hidden" role="status">{#if done}{t('portfolio.deleted')}{/if}</div>
  {#if actions.error}<p class="plan-error" role="alert">{actions.error}</p>{/if}
  {#if canMake && !readOnly}<p><a class="button primary plan-link-button" href={`/timeline?portfolio=new${q}`}>{t('timeline.portfolioMake')}</a></p>{/if}
</section>

{#if removing !== null}
  {@const id = removing}
  <ConfirmDialog message={t('portfolio.deleteConfirm')} note={deleteCopiesNote(shell.snap.session, shell.snap.profile?.role === 'adult')} confirmLabel={t('common.delete')} {busy} onconfirm={() => void remove(id)} oncancel={() => (removing = null)} />
{/if}

<style>
  .portfolios {
    margin-top: calc(var(--gap) * 2);
  }
  h2 {
    font-size: 1.125rem;
    margin: 0 0 0.5rem;
    color: var(--text-muted);
  }
  ul {
    list-style: none;
    margin: 0 0 var(--gap);
    padding: 0;
    display: grid;
    gap: 0.375rem;
  }
  .card {
    padding: 0.5rem 0.75rem;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
  }
  .title {
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  .meta {
    margin: 0.125rem 0 0;
    font-size: 0.875rem;
    color: var(--text-muted);
  }
  .row {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    margin: 0.5rem 0 0;
  }
  .empty {
    color: var(--text-muted);
  }
</style>
