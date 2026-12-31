<script lang="ts">
  import { type Clock, habitGrid, habitRecent, type HabitRow, localParts } from '$lib/views';
  import { tick as drawn, untrack } from 'svelte';
  import { cryptoRng, type Snapshot } from '../../core';
  import { getLocale } from '../../paraglide/runtime.js';
  import ConfirmDialog from '../log/ConfirmDialog.svelte';
  import { clockLabel, longDate } from '../log/format';
  import { deleteCopiesNote } from '../shell/delete-copies';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import { type HabitForm, type PlanActions, holdEditingWhile } from './actions.svelte';
  import { bestText, frequencyText, streakText, totalText } from './habit-format';
  import { deleteHabitRequest, editHabitRequest, HABIT_TITLE_MAX, habitCheckRequests, habitStatusRequest } from './habit-requests';
  import LengthAndStart from './LengthAndStart.svelte';
  import { lengthText } from './length-format';
  import { rowTargets, settleFocus } from './refocus';

  // One habit (spec 08 §7). Today's tick for its owner; on the Habits page also the last seven days, each a button (a day can be filled in
  // afterwards), the matrix of the last weeks, and Edit, Stop and Delete where the authority rules allow (06 §4). `compact` is the Today row:
  // the tick, the name and the run. A run is shown as something gained; nothing here says a day was missed.
  let { row, actions, clock, readOnly, compact = false }: { row: HabitRow; actions: PlanActions; clock: Clock; readOnly: boolean; compact?: boolean } = $props();

  const GRID_WEEKS = 16;
  /** The owner's default for a habit with no length of its own (spec 08 §7). */
  const USUAL_MINUTES = 15;

  // A form in progress is picked up again when the card is drawn anew: in the other list, or on its own once the habit is deleted elsewhere.
  const resumed = untrack(() => actions.habitForms.get(row.id));
  let editing = $state(resumed !== undefined);
  let confirming = $state(false);
  let saving = $state(false);
  let title = $state(resumed?.title ?? '');
  let perWeek = $state(resumed?.perWeek ?? 7);
  let minutes = $state(resumed?.minutes ?? USUAL_MINUTES);
  let start = $state(resumed?.start ?? '');
  let titleInput = $state<HTMLInputElement>();
  // What the form opened with (not reactive): a save writes only what the person changed from it, so an edit made on another device meanwhile stays.
  let opened: HabitForm['opened'] | undefined = resumed?.opened;
  let editButton = $state<HTMLButtonElement>();
  let deleteButton = $state<HTMLButtonElement>();
  let item = $state<HTMLLIElement>();

  holdEditingWhile(() => editing);
  // Not while a save is out, so that stopping the habit can take the form with it.
  $effect(() => {
    if (editing && !saving && opened !== undefined) actions.habitForms.set(row.id, { row, title, perWeek, minutes, start, opened });
  });
  $effect(() => (editing ? actions.beginItemEdit() : undefined));

  const childName = $derived(row.owner === shell.snap?.profile?.person ? null : (shell.snap?.people?.find((m) => m.pubkey === row.owner)?.name ?? null));
  const today = $derived(localParts(clock.nowSec, clock.tz).date);
  const canTick = $derived(row.can.tick && !readOnly);
  const recent = $derived(habitRecent(row.days, today));
  const grid = $derived(compact ? [] : habitGrid(row.days, today, GRID_WEEKS, shell.weekStart));
  const shown = $derived(grid.flat().filter((d) => d.done).length);
  const streak = $derived(streakText(row.streak));
  const best = $derived(bestText(row));
  const active = $derived(row.status === 'active');

  const letter = (date: string): string => new Date(`${date}T00:00:00Z`).toLocaleDateString(getLocale(), { weekday: 'narrow', timeZone: 'UTC' });
  const dayLabel = (date: string, done: boolean): string => (done ? t('habits.dayDone', { day: longDate(date) }) : t('habits.dayNotDone', { day: longDate(date) }));

  /**
   * Marks `date` done or takes it back. True when it was saved. Presses made while one is being saved wait their turn, so ticking several days quickly
   * loses none; the controls are not disabled meanwhile, which would drop the keyboard's place. Each builds from the newest snapshot when it runs.
   */
  let last: Promise<unknown> = Promise.resolve();
  function set(date: string, on: boolean): Promise<boolean> {
    const { owner, id } = row;
    const next = last.then(() => actions.run((snap) => habitCheckRequests(snap, owner, id, date, on, cryptoRng)));
    last = next;
    return next;
  }

  async function onTick(event: Event & { currentTarget: HTMLInputElement }): Promise<void> {
    const box = event.currentTarget;
    // A refused save leaves the box as the stored state says.
    if (!(await set(today, box.checked))) box.checked = row.doneToday;
  }

  function startEdit(): void {
    title = row.title;
    perWeek = row.perWeek;
    minutes = row.minutes ?? USUAL_MINUTES;
    start = row.start ?? '';
    opened = { title, perWeek, minutes, start };
    actions.error = null;
    editing = true;
    queueMicrotask(() => titleInput?.focus());
  }

  function stopEdit(): void {
    editing = false;
    actions.closeForm(row.id);
    queueMicrotask(() => editButton?.focus());
  }

  async function save(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (saving || title.trim() === '') return;
    saving = true;
    const ok = await actions.editing(row.owner, row.id, 'habit', (snap) => [editHabitRequest(snap, row.owner, row.id, { title, perWeek, minutes, start }, opened)]);
    saving = false;
    if (ok) stopEdit();
  }

  async function setStatus(status: 'active' | 'archived', pressed: HTMLElement): Promise<void> {
    if (saving) return;
    saving = true;
    const heading = [document.querySelector<HTMLElement>('main h1'), document.getElementById('main')];
    const { owner, id, title: name } = row;
    // The form leaves `habitForms` before the save (the card drawn anew in the other list opens as a card) and comes back if it fails.
    const form = actions.habitForms.get(row.id);
    actions.habitForms.delete(row.id);
    const build = (snap: Snapshot) => [habitStatusRequest(snap, row.owner, row.id, status)];
    const ok = status === 'archived' ? await actions.editing(row.owner, row.id, 'habit', build) : await actions.run(build);
    saving = false;
    if (ok) {
      editing = false;
      if (status === 'archived') actions.show({ kind: 'stopped', owner, id, title: name });
    } else if (form !== undefined) {
      actions.habitForms.set(row.id, form);
      actions.formsVersion += 1;
    }
    if (!ok) return;
    await drawn();
    settleFocus(pressed, heading);
  }

  async function remove(): Promise<void> {
    saving = true;
    const { owner, id, title: name } = row;
    const pressed = deleteButton;
    const after = rowTargets(item);
    if (await actions.run((snap) => [deleteHabitRequest(snap, owner, id)])) actions.show({ kind: 'deleted', owner, id, title: name });
    saving = false;
    confirming = false;
    await drawn();
    settleFocus(pressed, [pressed, ...after]);
  }
</script>

<li class="habit" class:compact class:stopped={!active} bind:this={item} data-row={row.id}>
  {#if editing}
    <form class="plan-form edit" onsubmit={save} aria-label={t('habits.editLabel', { title: row.title })}>
      <div class="plan-field">
        <label for={`h-${row.id}-title`}>{childName === null ? t('habits.name') : t('habits.nameFor', { name: childName })}</label>
        <input id={`h-${row.id}-title`} type="text" bind:this={titleInput} bind:value={title} maxlength={HABIT_TITLE_MAX} required />
      </div>
      <div class="plan-field">
        <label for={`h-${row.id}-often`}>{t('habits.howOften')}</label>
        <select id={`h-${row.id}-often`} bind:value={perWeek}>
          {#each [7, 6, 5, 4, 3, 2, 1] as n (n)}<option value={n}>{frequencyText(n)}</option>{/each}
        </select>
      </div>
      <LengthAndStart id={`h-${row.id}`} bind:minutes bind:start startLabel={t('day.usualStart')} />
      {#if actions.error}<p class="plan-error" role="alert">{actions.error}</p>{/if}
      <div class="plan-actions">
        <button type="submit" class="primary" disabled={saving || title.trim() === ''}>{saving ? t('editor.saving') : t('habits.saveHabit')}</button>
        <button type="button" onclick={stopEdit}>{t('common.cancel')}</button>
      </div>
      <div class="plan-actions">
        <button type="button" aria-disabled={saving} onclick={(e) => void setStatus('archived', e.currentTarget)}>{t('habits.stop')}</button>
        <span class="hint">{t('habits.stopHint')}</span>
      </div>
    </form>
  {:else}
    <div class="line">
      {#if canTick}
        <input id={`habit-${row.id}`} class="tick" type="checkbox" checked={row.doneToday} data-tick={row.id} onchange={onTick} />
        <label class="title" for={`habit-${row.id}`}>{row.title}</label>
      {:else}
        <span class="title">{row.title}</span>
      {/if}
      {#if !compact && !readOnly}
        <span class="buttons">
          {#if !active && row.can.edit}<button type="button" aria-disabled={saving} onclick={(e) => void setStatus('active', e.currentTarget)}>{t('habits.startAgain')}</button>{/if}
          {#if active && row.can.edit}<button type="button" bind:this={editButton} onclick={startEdit} aria-label={t('habits.editLabel', { title: row.title })}>{t('common.edit')}</button>{/if}
          {#if row.can.delete}<button type="button" bind:this={deleteButton} onclick={() => (confirming = true)} aria-label={t('habits.deleteLabel', { title: row.title })}>{t('common.delete')}</button>{/if}
        </span>
      {/if}
    </div>
    <p class="meta">
      <span>{frequencyText(row.perWeek)}</span>
      {#if !compact && row.minutes !== null}<span>{lengthText(row.minutes)}</span>{/if}
      {#if !compact && row.start !== null}<span>{clockLabel(row.start)}</span>{/if}
      {#if active && row.perWeek < 7}<span>{t('habits.thisWeek', { done: row.doneThisWeek, target: row.perWeek })}</span>{/if}
      {#if streak}<span class="run">{streak}</span>{/if}
      {#if !compact && best}<span>{best}</span>{/if}
      {#if !compact && row.days.length > 0}<span>{totalText(row.days.length)}</span>{/if}
      {#if row.addedBy}<span>{t('habits.setBy', { name: row.addedBy.name })}</span>{/if}
      {#if !compact && row.confirmation === 'not-yet-confirmed'}<span class="unconfirmed-mark" role="img" aria-label={t('sync.notConfirmed')} title={t('sync.notConfirmed')}></span>{/if}
    </p>
    {#if !compact}
      <div class="week" role="group" aria-label={t('habits.lastSevenDays', { title: row.title })}>
        {#each recent as day (day.date)}
          {#if canTick}
            <button type="button" class="day" class:on={day.done} class:today={day.date === today} aria-pressed={day.done} aria-label={dayLabel(day.date, day.done)} onclick={() => void set(day.date, !day.done)}>
              <span aria-hidden="true">{letter(day.date)}</span>
            </button>
          {:else}
            <span class="day" class:on={day.done} class:today={day.date === today} role="img" aria-label={dayLabel(day.date, day.done)}><span aria-hidden="true">{letter(day.date)}</span></span>
          {/if}
        {/each}
      </div>
      <div class="grid" role="img" aria-label={t('habits.gridLabel', { title: row.title, weeks: GRID_WEEKS, count: shown })}>
        {#each grid as week (week[0]?.date)}{#each week as day (day.date)}<span class="cell" class:on={day.done} class:ahead={day.ahead}></span>{/each}{/each}
      </div>
    {/if}
  {/if}
  {#if confirming}
    <ConfirmDialog message={t('habits.deleteConfirm', { title: row.title })} note={deleteCopiesNote(shell.snap.session, shell.snap.profile?.role === 'adult')} confirmLabel={t('common.delete')} busy={saving} onconfirm={() => void remove()} oncancel={() => (confirming = false)} />
  {/if}
</li>

<style>
  .habit {
    list-style: none;
    padding: 0.5rem 0.75rem;
    margin-bottom: 0.5rem;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
  }
  .line {
    display: flex;
    flex-wrap: wrap;
    gap: 0.75rem;
    align-items: center;
    min-height: var(--target);
  }
  /* A round tick, so a habit does not read as a to-do's box. Drawn in the current colour, with the mark cut out of the disc, so it holds on any
     background (Today draws it on the table). */
  .tick {
    appearance: none;
    flex: none;
    box-sizing: border-box;
    width: 1.75rem;
    height: 1.75rem;
    margin: 0;
    border: 2px solid currentColor;
    border-radius: 50%;
    background: transparent;
    color: var(--accent);
    cursor: pointer;
  }
  .tick:checked {
    border: 0;
  }
  /* The mask is on the disc, not the box: a mask on the box would cut off its focus ring. */
  .tick:checked::before {
    content: '';
    display: block;
    width: 100%;
    height: 100%;
    background: currentColor;
    mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath fill-rule='evenodd' d='M12 0a12 12 0 1 0 0 24a12 12 0 0 0 0-24zM10.2 17.3l-4.5-4.5 1.8-1.8 2.7 2.7 6.3-6.3 1.8 1.8z'/%3E%3C/svg%3E") center / contain no-repeat;
  }
  @media (forced-colors: active) {
    .tick,
    .tick:checked {
      appearance: auto;
    }
    .tick:checked::before {
      content: none;
    }
  }
  .title {
    flex: 1 1 min(10rem, calc(100% - 3rem));
    min-width: 0;
    margin: 0;
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  .stopped .title {
    color: var(--text-muted);
    font-weight: 400;
  }
  .buttons {
    display: flex;
    flex-wrap: wrap;
    gap: 0.25rem;
    min-width: 0;
  }
  .meta {
    display: flex;
    flex-wrap: wrap;
    gap: 0.25rem 0.75rem;
    align-items: center;
    margin: 0;
    font-size: 0.875rem;
    color: var(--text-muted);
  }
  .run {
    color: var(--text);
    font-weight: 600;
  }
  .hint {
    font-size: 0.875rem;
    color: var(--text-muted);
  }
  .week {
    display: grid;
    grid-template-columns: repeat(7, minmax(0, 1fr));
    gap: 0.25rem;
    max-width: 24rem;
    margin-top: 0.5rem;
  }
  .day {
    display: flex;
    align-items: center;
    justify-content: center;
    min-width: 0;
    min-height: var(--target);
    padding: 0;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface-2);
    color: var(--text);
    font: inherit;
    font-weight: 600;
  }
  .day.today {
    border-width: 2px;
    border-color: var(--text);
  }
  .day.on {
    background: var(--accent);
    border-color: var(--accent);
    color: var(--on-accent);
  }
  .grid {
    display: grid;
    grid-auto-flow: column;
    grid-template-rows: repeat(7, auto);
    grid-auto-columns: minmax(0, 1fr);
    gap: 2px;
    max-width: 24rem;
    margin-top: 0.5rem;
  }
  .cell {
    aspect-ratio: 1;
    border-radius: 2px;
    background: var(--surface-2);
    border: 1px solid var(--border);
  }
  .cell.on {
    background: var(--accent);
    border-color: var(--accent);
  }
  .cell.ahead {
    background: none;
    border-color: transparent;
  }
  .edit {
    max-width: none;
  }
</style>
