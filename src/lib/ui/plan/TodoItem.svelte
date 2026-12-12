<script lang="ts">
  import { untrack } from 'svelte';
  import type { ProjectRow, TodoRow } from '$lib/views';
  import { todoGroup, type Clock } from '$lib/views';
  import ConfirmDialog from '../log/ConfirmDialog.svelte';
  import { deleteCopiesNote } from '../shell/delete-copies';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import { type PlanActions, holdEditingWhile } from './actions.svelte';
  import DeadlineFields from './DeadlineFields.svelte';
  import { dateMissing, deadlineFrom, type DeadlineKind, fieldsOf } from './forms';
  import { deadlineText } from './format';
  import { NOTES_MAX, TODO_TITLE_MAX, type TodoValues } from './requests';

  // One to-do (spec 08 §3): tick and untick for the owner, Edit and Delete where the authority rules allow (06 §4), "Added by {guardian}" when
  // a guardian wrote it for someone else's list. Overdue is a quiet label, not an alarm (08 §1).
  let {
    row,
    actions,
    clock,
    projects,
    readOnly,
  }: { row: TodoRow; actions: PlanActions; clock: Clock; projects: readonly ProjectRow[]; readOnly: boolean } = $props();

  // A form in progress is picked up again when the row is drawn anew in another group (R9-05).
  const resumed = untrack(() => actions.itemForms.get(row.id));
  let editing = $state(resumed !== undefined);
  let confirming = $state(false);
  let saving = $state(false);
  let ticking = $state(false);
  let title = $state(resumed?.title ?? '');
  let notes = $state(resumed?.notes ?? '');
  let projectId = $state(resumed?.projectId ?? '');
  let kind = $state<DeadlineKind>(resumed?.kind ?? 'none');
  let date = $state(resumed?.date ?? '');
  let time = $state(resumed?.time ?? '');
  let tz = $state<string | undefined>(resumed?.tz);
  let titleInput = $state<HTMLInputElement>();
  let editButton = $state<HTMLButtonElement>();
  // What the form opened with (not reactive): a save writes only what the person changed from it, so an edit made on another device meanwhile stays (R9-01).
  let opened: TodoValues | undefined = resumed?.opened;

  holdEditingWhile(() => editing);
  // Not while a save is out: the save takes the form out (`saveTodoForm`), and a row update it brings must not put it back.
  $effect(() => {
    if (editing && !saving && opened !== undefined) actions.itemForms.set(row.id, { title, notes, projectId, kind, date, time, tz, opened });
  });
  // While the edit form is open it shows the save error itself; the list's own alert stands down (one alert).
  $effect(() => (editing ? actions.beginItemEdit() : undefined));

  const overdue = $derived(!row.done && todoGroup(row.deadline, clock) === 'overdue');
  const projectTitle = $derived(row.projectId === null ? null : (projects.find((p) => p.id === row.projectId)?.title ?? null));
  const choices = $derived(projects.filter((p) => p.status === 'active' || p.id === row.projectId));
  const missingDate = $derived(dateMissing({ kind, date, time }));

  function startEdit(): void {
    title = row.title;
    notes = row.notes ?? '';
    projectId = row.projectId ?? '';
    ({ kind, date, time, tz } = fieldsOf(row.deadline));
    opened = { title, notes, projectId, deadline: deadlineFrom({ kind, date, time, tz }) };
    actions.error = null;
    editing = true;
    queueMicrotask(() => titleInput?.focus());
  }

  function stopEdit(): void {
    editing = false;
    actions.itemForms.delete(row.id);
    queueMicrotask(() => editButton?.focus());
  }

  async function save(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (saving || title.trim() === '' || missingDate) return;
    saving = true;
    // The form leaves `itemForms` before the save (a row drawn anew in another group while it is out opens as a row) and comes back if it fails.
    const ok = await actions.saveTodoForm(row.owner, row.id, { title, notes, projectId, deadline: deadlineFrom({ kind, date, time, tz }) }, opened);
    saving = false;
    if (ok) editing = false;
  }

  async function remove(): Promise<void> {
    saving = true;
    await actions.deleteTodo(row.owner, row.id);
    saving = false;
    confirming = false;
  }

  async function onTick(event: Event & { currentTarget: HTMLInputElement }): Promise<void> {
    const box = event.currentTarget;
    if (ticking) return;
    ticking = true;
    const ok = await actions.tick({ owner: row.owner, id: row.id, title: row.title }, box.checked);
    ticking = false;
    // A refused save leaves the box as the stored state says (the row is unchanged).
    if (!ok) box.checked = row.done;
  }
</script>

<li class="todo" class:done={row.done}>
  {#if editing}
    <form class="plan-form edit" onsubmit={save} aria-label={t('plan.editTodoLabel', { title: row.title })}>
      <div class="plan-field">
        <label for={`t-${row.id}-title`}>{t('plan.todoTitle')}</label>
        <input id={`t-${row.id}-title`} type="text" bind:this={titleInput} bind:value={title} maxlength={TODO_TITLE_MAX} required />
      </div>
      <div class="plan-field">
        <label for={`t-${row.id}-notes`}>{t('plan.notes')}</label>
        <textarea id={`t-${row.id}-notes`} bind:value={notes} maxlength={NOTES_MAX}></textarea>
      </div>
      <div class="plan-inline">
        <DeadlineFields bind:kind bind:date bind:time prefix={`t-${row.id}`} />
      </div>
      {#if choices.length > 0}
        <div class="plan-field">
          <label for={`t-${row.id}-project`}>{t('plan.project')}</label>
          <select id={`t-${row.id}-project`} bind:value={projectId}>
            <option value="">{t('plan.noProject')}</option>
            {#each choices as p (p.id)}<option value={p.id}>{p.title}</option>{/each}
          </select>
        </div>
      {/if}
      {#if missingDate}<p class="plan-error" role="alert">{t('plan.dateRequired')}</p>{/if}
      {#if actions.error}<p class="plan-error" role="alert">{actions.error}</p>{/if}
      <div class="plan-actions">
        <button type="submit" class="primary" disabled={saving || title.trim() === '' || missingDate}>{saving ? t('editor.saving') : t('plan.saveTodo')}</button>
        <button type="button" onclick={stopEdit}>{t('common.cancel')}</button>
      </div>
    </form>
  {:else}
    <div class="line">
      {#if row.can.tick && !readOnly}
        <input id={`tick-${row.id}`} class="tick" type="checkbox" checked={row.done} disabled={ticking} onchange={onTick} />
        <label class="title" for={`tick-${row.id}`}>{row.title}</label>
      {:else}
        <span class="title">{row.title}</span>
      {/if}
      {#if !readOnly && (row.can.edit || row.can.delete)}
        <span class="buttons">
          {#if row.can.edit}<button type="button" bind:this={editButton} onclick={startEdit} aria-label={t('plan.editTodoLabel', { title: row.title })}>{t('common.edit')}</button>{/if}
          {#if row.can.delete}<button type="button" onclick={() => (confirming = true)} aria-label={t('plan.deleteTodoLabel', { title: row.title })}>{t('common.delete')}</button>{/if}
        </span>
      {/if}
    </div>
    <p class="meta">
      {#if overdue}<span class="overdue">{t('plan.overdue')}</span>{/if}
      {#if row.deadline.kind !== 'none'}<span>{deadlineText(row.deadline, clock.tz)}</span>{/if}
      {#if projectTitle}<span class="plan-chip">{projectTitle}</span>{/if}
      {#if row.addedBy}<span>{row.can.tick && !readOnly && !row.done
        ? t('plan.addedCanTick', { name: row.addedBy.name })
        : t('plan.addedBy', { name: row.addedBy.name })}</span>{/if}
      {#if row.confirmation === 'not-yet-confirmed'}<span>{t('sync.notConfirmed')}</span>{/if}
    </p>
    {#if row.notes}<p class="notes">{row.notes}</p>{/if}
  {/if}
  {#if confirming}
    <ConfirmDialog message={t('plan.deleteTodoConfirm')} note={deleteCopiesNote(shell.snap.session, shell.snap.profile?.role === 'adult')} confirmLabel={t('common.delete')} busy={saving} onconfirm={() => void remove()} oncancel={() => (confirming = false)} />
  {/if}
</li>

<style>
  .todo {
    list-style: none;
    padding: 0.5rem 0.75rem;
    margin-bottom: 0.375rem;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
  }
  .line {
    display: flex;
    gap: 0.75rem;
    align-items: center;
    min-height: var(--target);
  }
  .tick {
    flex: none;
    width: 1.5rem;
    height: 1.5rem;
    margin: 0;
  }
  .title {
    flex: 1;
    min-width: 0;
    margin: 0;
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  .done .title {
    text-decoration: line-through;
    color: var(--text-muted);
    font-weight: 400;
  }
  .buttons {
    display: flex;
    gap: 0.25rem;
    flex: none;
  }
  .meta {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    align-items: center;
    margin: 0 0 0 2.25rem;
    font-size: 0.875rem;
    color: var(--text-muted);
  }
  .meta:empty {
    display: none;
  }
  /* Calm, not an alarm: a quiet outlined label on the neutral surface (spec 08 §1). */
  .overdue {
    padding: 0 0.5rem;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface-2);
    color: var(--text);
  }
  .notes {
    margin: 0.25rem 0 0 2.25rem;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    color: var(--text-muted);
  }
  .edit {
    max-width: none;
  }
</style>
