<script lang="ts">
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import { untrack, tick } from 'svelte';
  import { cryptoRng, newId } from '$lib/core';
  import { choicesInDates, PORTFOLIO_ITEM_NOTE_MAX, PORTFOLIO_ITEMS_MAX, PORTFOLIO_OVERALL_MAX, PORTFOLIO_TITLE_MAX, portfolioChoices, portfolioDetail } from '$lib/views/portfolio';
  import { liveSnapshot } from '../log/live.svelte';
  import { longDate } from '../log/format';
  import { createPlanActions, holdEditingWhile } from '../plan/actions.svelte';
  import { deviceClock } from '../plan/browser';
  import { FAMILY_VIEW } from '../shell/controller';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import '../plan/plan.css';
  import { unavailableNotice } from './portfolio-notices';
  import { editPortfolioRequests, newPortfolioRequest, type PortfolioValues, valuesOf } from './portfolio-requests';

  // Making and editing a portfolio (spec 10 §3): a title and a date range, then items picked from the person's timeline and put in order, with an optional
  // comment on each and on the whole, and a switch per item for its photos (off unless chosen). "Select everything in these dates" picks all in the range, the
  // home-education case. A portfolio is a selection: nothing it points at is changed. Loaded only when this route is opened.
  let { mode, id = '' }: { mode: 'new' | 'edit'; id?: string } = $props();

  const live = liveSnapshot();
  const actions = createPlanActions();
  const tz = deviceClock().tz;
  const viewer = $derived(shell.snap.profile?.person ?? '');
  const viewing = $derived(shell.snap.viewing === null || shell.snap.viewing === FAMILY_VIEW ? viewer : shell.snap.viewing);
  const readOnly = $derived(shell.editsHeld);

  let ready = $state(false);
  let missing = $state(false);
  let owner = $state('');
  let title = $state('');
  let from = $state('');
  let to = $state('');
  let overall = $state('');
  let selected = $state<string[]>([]);
  let itemNotes = $state<Record<string, string>>({});
  let includePhotos = $state<Record<string, boolean>>({});
  let saving = $state(false);
  let announce = $state('');
  let titleInput = $state<HTMLInputElement>();
  // What the builder opened with (not reactive, its own copy): a save writes only what the person changed from it, so an edit made on another device meanwhile stays.
  let opened: PortfolioValues | undefined;

  holdEditingWhile(() => ready);

  const choices = $derived(live.value && owner !== '' ? portfolioChoices(live.value, owner, tz) : []);
  const byId = $derived(new Map(choices.map((c) => [c.id, c])));
  const inList = $derived(new Set(selected));
  const unavailable = $derived(selected.filter((i) => !byId.has(i)).length);
  const person = $derived(shell.snap.people.find((m) => m.pubkey === owner));

  // Loaded once, as soon as the snapshot is there: after that the form owns what is typed (a sync must not overwrite it).
  $effect(() => {
    const snap = live.value;
    if (snap === null || ready || missing) return;
    untrack(() => {
      const asked = page.url.searchParams.get('owner');
      const who = asked !== null && shell.snap.people.some((m) => m.pubkey === asked) ? asked : viewing;
      if (mode === 'new') {
        // The same rule as the Timeline's "make a portfolio" link: an adult for themselves, a child's by the child or a guardian.
        const member = shell.snap.people.find((m) => m.pubkey === who);
        if (!(who === viewer || (member?.role === 'child' && shell.snap.profile?.role === 'guardian'))) {
          missing = true;
          return;
        }
        owner = who;
        ready = true;
        queueMicrotask(() => titleInput?.focus());
        return;
      }
      const p = portfolioDetail(snap, who, id, viewer);
      if (!p || !p.can.edit) {
        missing = true;
        return;
      }
      const v = valuesOf(p);
      opened = valuesOf(p);
      owner = who;
      title = v.title;
      from = v.dateFrom;
      to = v.dateTo;
      overall = v.overall;
      // Every item already in the portfolio stays, even one this device cannot offer or show (a to-do not ticked, an item not synced here yet):
      // such rows are shown as unavailable and go only when the person takes them out.
      selected = v.items;
      itemNotes = v.itemNotes;
      includePhotos = v.includePhotos;
      ready = true;
      queueMicrotask(() => titleInput?.focus());
    });
  });

  const datesOk = $derived(from !== '' && to !== '' && from <= to);
  const valid = $derived(title.trim() !== '' && datesOk && selected.length > 0 && selected.length <= PORTFOLIO_ITEMS_MAX);
  const inRange = $derived(datesOk ? choicesInDates(choices, from, to) : []);
  const back = $derived(mode === 'edit' ? `/timeline?portfolio=${id}&owner=${owner}` : '/timeline');

  const name = (itemId: string): string => {
    const c = byId.get(itemId);
    return c === undefined ? t('portfolio.unavailableName') : c.title || (c.kind === 'entry' ? t('entry.untitled') : '');
  };

  function toggle(itemId: string, on: boolean): void {
    if (on) {
      if (selected.length >= PORTFOLIO_ITEMS_MAX) {
        announce = t('portfolio.tooMany', { max: PORTFOLIO_ITEMS_MAX });
        return;
      }
      if (!inList.has(itemId)) selected = [...selected, itemId];
      announce = t('portfolio.added', { title: name(itemId) });
    } else {
      selected = selected.filter((i) => i !== itemId);
      announce = t('portfolio.removed', { title: name(itemId) });
    }
  }

  function selectAll(): void {
    const fresh = inRange.filter((c) => !inList.has(c.id));
    const room = PORTFOLIO_ITEMS_MAX - selected.length;
    selected = [...selected, ...fresh.slice(0, room).map((c) => c.id)];
    const added = Math.min(fresh.length, room);
    announce = fresh.length > room ? t('portfolio.tooMany', { max: PORTFOLIO_ITEMS_MAX }) : added === 0 ? t('portfolio.nothingNew') : t('portfolio.addedMany', { count: added });
  }

  async function move(index: number, by: -1 | 1): Promise<void> {
    const target = index + by;
    if (target < 0 || target >= selected.length) return;
    const next = [...selected];
    const [item] = next.splice(index, 1);
    next.splice(target, 0, item!);
    selected = next;
    announce = t('portfolio.moved', { title: name(item!), n: target + 1, total: next.length });
    await tick();
    // The button that was pressed has moved with its row; focus follows it, or the other one at the end of the list.
    const edge = by === -1 ? target === 0 : target === next.length - 1;
    document.getElementById(`pf-${edge ? (by === -1 ? 'down' : 'up') : by === -1 ? 'up' : 'down'}-${item}`)?.focus();
  }

  function values(): PortfolioValues {
    return { title, dateFrom: from, dateTo: to, items: selected, overall, itemNotes, includePhotos };
  }

  async function save(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (saving || !valid) return;
    saving = true;
    let target = id;
    let ok: boolean;
    if (mode === 'new') {
      target = newId(cryptoRng);
      ok = await actions.run((snap) => [newPortfolioRequest(snap, owner, target, values())]);
    } else {
      ok = await actions.editing(owner, id, 'portfolio', (snap) => editPortfolioRequests(snap, owner, id, values(), viewer, opened));
    }
    saving = false;
    if (ok) {
      // The hold is released first so the navigation is not kept waiting by this form (spec 14 §7).
      ready = false;
      await goto(`/timeline?portfolio=${target}&owner=${owner}`);
    }
  }
</script>

{#if readOnly}
  <p class="plan-note" role="status">{shell.finishingRestore ? t('restore.finishing.editor') : t('sync.readOnly')}</p>
  <a href="/timeline">{t('common.back')}</a>
{:else if missing}
  <p role="alert">{t('errors.notFound')}</p>
  <a href="/timeline">{t('common.back')}</a>
{:else if ready}
  <form class="plan-form builder" onsubmit={save} aria-labelledby="pb-h">
    <h1 id="pb-h">{mode === 'new' ? t('portfolio.newTitle') : t('portfolio.editTitle')}{#if person && owner !== viewer} {t('portfolio.forPerson', { name: person.name })}{/if}</h1>

    <div class="plan-field">
      <label for="pb-title">{t('portfolio.title')}</label>
      <input id="pb-title" type="text" bind:this={titleInput} bind:value={title} maxlength={PORTFOLIO_TITLE_MAX} required autocomplete="off" />
    </div>
    <div class="plan-inline">
      <div class="plan-field">
        <label for="pb-from">{t('filter.from')}</label>
        <input id="pb-from" type="date" bind:value={from} max={to || undefined} required aria-describedby="pb-dates-help" />
      </div>
      <div class="plan-field">
        <label for="pb-to">{t('filter.to')}</label>
        <input id="pb-to" type="date" bind:value={to} min={from || undefined} required aria-describedby="pb-dates-help" />
      </div>
    </div>
    <p id="pb-dates-help" class="help">{t('portfolio.datesHelp')}</p>
    {#if from !== '' && to !== '' && to < from}<p class="plan-error" role="alert">{t('filter.rangeOrder')}</p>{/if}
    <p><button type="button" disabled={!datesOk} onclick={selectAll}>{t('portfolio.selectAll')}</button></p>
    {#if unavailable > 0}<p class="plan-note" role="status">{unavailableNotice(unavailable)}</p>{/if}

    <!-- One persistent live region for what picking, moving and removing did (never a node that appears with its text). -->
    <div class="visually-hidden" role="status">{announce}</div>

    <section aria-labelledby="pb-in-h" class="included">
      <h2 id="pb-in-h">{t('portfolio.includedTitle')}</h2>
      <p class="help">{t('portfolio.includedCount', { count: selected.length, max: PORTFOLIO_ITEMS_MAX })}</p>
      {#if selected.length === 0}
        <p class="help">{t('portfolio.includedNone')}</p>
      {:else}
        <ol class="chosen">
          {#each selected as itemId, i (itemId)}
            {@const c = byId.get(itemId)}
            <li class="card">
              <p class="head">
                <span class="when">{c ? longDate(c.date) : ''}</span>
                <strong id={`pb-name-${itemId}`}>{name(itemId)}</strong>
                {#if c?.kind === 'project'}<span class="plan-chip">{t('portfolio.kindProject')}</span>{:else if c?.kind === 'todo'}<span class="plan-chip">{t('portfolio.kindTodo')}</span>{/if}
              </p>
              {#if c}
                <div class="plan-field">
                  <label for={`pb-note-${itemId}`}>{t('portfolio.itemComment')}</label>
                  <textarea id={`pb-note-${itemId}`} aria-describedby={`pb-name-${itemId}`} maxlength={PORTFOLIO_ITEM_NOTE_MAX} bind:value={itemNotes[itemId]}></textarea>
                </div>
              {:else}
                <p class="help">{t('portfolio.unavailableRow')}</p>
              {/if}
              {#if c && c.photos > 0}
                <div class="check">
                  <input id={`pb-photos-${itemId}`} type="checkbox" aria-describedby={`pb-name-${itemId}`} bind:checked={includePhotos[itemId]} />
                  <label for={`pb-photos-${itemId}`}>{t('portfolio.includePhotos', { count: c.photos })}</label>
                </div>
              {/if}
              <p class="row">
                <button type="button" id={`pb-up-${itemId}`} aria-label={t('portfolio.moveUp', { title: name(itemId) })} disabled={i === 0} onclick={() => void move(i, -1)}>{t('portfolio.up')}</button>
                <button type="button" id={`pb-down-${itemId}`} aria-label={t('portfolio.moveDown', { title: name(itemId) })} disabled={i === selected.length - 1} onclick={() => void move(i, 1)}>{t('portfolio.down')}</button>
                <button type="button" aria-label={t('portfolio.removeItem', { title: name(itemId) })} onclick={() => toggle(itemId, false)}>{t('common.remove')}</button>
              </p>
            </li>
          {/each}
        </ol>
      {/if}
    </section>

    <div class="plan-field">
      <label for="pb-overall">{t('portfolio.overall')}</label>
      <textarea id="pb-overall" maxlength={PORTFOLIO_OVERALL_MAX} bind:value={overall}></textarea>
    </div>

    <fieldset class="pick">
      <legend>{t('portfolio.pickTitle')}</legend>
      <p class="help">{t('portfolio.pickHelp')}</p>
      {#if live.value !== null && choices.length === 0}<p class="help">{t('portfolio.pickNone')}</p>{/if}
      <ul>
        {#each choices as c (c.id)}
          <li class="check">
            <input id={`pb-pick-${c.id}`} type="checkbox" checked={inList.has(c.id)} onchange={(e) => toggle(c.id, e.currentTarget.checked)} />
            <label for={`pb-pick-${c.id}`}>
              <span class="when">{longDate(c.date)}</span>
              <span class="what">{c.title || (c.kind === 'entry' ? t('entry.untitled') : '')}</span>
              {#if c.kind === 'project'}<span class="plan-chip">{t('portfolio.kindProject')}</span>{:else if c.kind === 'todo'}<span class="plan-chip">{t('portfolio.kindTodo')}</span>{/if}
            </label>
          </li>
        {/each}
      </ul>
    </fieldset>

    {#if !valid && (title.trim() !== '' || selected.length > 0)}
      <p class="plan-note">
        {#if title.trim() === ''}{t('portfolio.needTitle')}{:else if !datesOk}{t('portfolio.needDates')}{:else}{t('portfolio.needItems')}{/if}
      </p>
    {/if}
    {#if actions.error}<p class="plan-error" role="alert">{actions.error}</p>{/if}

    <div class="plan-actions">
      <button type="submit" class="primary" disabled={saving || !valid}>{saving ? t('editor.saving') : mode === 'new' ? t('portfolio.make') : t('portfolio.save')}</button>
      <a class="button plan-link-button" href={back}>{t('common.cancel')}</a>
    </div>
  </form>
{:else}
  <p role="status">{t('common.loading')}</p>
{/if}

<style>
  .builder {
    max-width: 48rem;
  }
  .help {
    margin: 0;
    color: var(--text-muted);
  }
  h2 {
    font-size: 1.125rem;
    margin: 0 0 0.25rem;
  }
  .chosen,
  .pick ul {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 0.5rem;
  }
  .card {
    display: grid;
    gap: 0.5rem;
    padding: 0.5rem 0.75rem;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
    min-width: 0;
  }
  .head {
    display: flex;
    flex-wrap: wrap;
    gap: 0.25rem 0.75rem;
    align-items: baseline;
    margin: 0;
  }
  .head strong {
    overflow-wrap: anywhere;
  }
  .when {
    font-size: 0.875rem;
    color: var(--text-muted);
  }
  .row {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    margin: 0;
  }
  .row button {
    min-height: var(--target);
    min-width: var(--target);
  }
  .check {
    display: flex;
    gap: 0.5rem;
    align-items: flex-start;
    min-height: var(--target);
  }
  .check label {
    margin: 0;
    padding-block: 0.5rem;
    min-width: 0;
    flex: 1;
    display: flex;
    flex-wrap: wrap;
    gap: 0.25rem 0.75rem;
    align-items: baseline;
  }
  .check input {
    width: 1.5rem;
    height: 1.5rem;
    margin-top: 0.5rem;
    flex: none;
  }
  .what {
    overflow-wrap: anywhere;
  }
  fieldset.pick {
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 0.5rem 0.75rem;
    min-width: 0;
  }
  fieldset.pick legend {
    font-weight: 600;
    padding: 0 0.25rem;
  }
</style>
