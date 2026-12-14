<script lang="ts">
  import { projects, todos } from '$lib/views';
  import { deviceClock } from '../plan/browser';
  import JournalModel from './JournalModel.svelte';
  import GuidedSession from './GuidedSession.svelte';
  import DraftWarning from './DraftWarning.svelte';
  import EditorMedia from './EditorMedia.svelte';
  import { MAX_CONTENT_CHARS } from '../../core';
  import { todayLocal } from './browser';
  import WritingReaders from './WritingReaders.svelte';
  import { currentTier } from './requests';
  import { projectReaders, wasShared } from './writing-audience';
  import { personNames } from '../person-names';
  import ConfirmDialog from './ConfirmDialog.svelte';
  import { type EntryEditor, shownMedia } from './editor.svelte';
  import { longDate } from './format';
  import { liveSnapshot } from './live.svelte';
  import MediaGallery from './MediaGallery.svelte';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';

  // Writing and editing an entry (spec 07 §2-§3): the Write screen, then the done screen with its project chips and Save, Edit and Discard.
  // The state lives in `editor`; this renders it. A draft is kept while it is open (spec 07 §7).
  let { editor, onsaved, ondiscarded }: { editor: EntryEditor; onsaved: () => void; ondiscarded: () => void } = $props();

  const live = liveSnapshot();
  const today = todayLocal();
  const viewer = $derived(shell.snap.profile?.person ?? '');
  const allProjects = $derived(live.value ? projects(live.value, editor.owner, viewer) : []);
  const active = $derived(allProjects.filter(p => p.status === 'active'));
  const child = $derived(shell.snap.profile?.role === 'child');
  const storedTier = $derived(live.value ? currentTier(live.value, viewer, editor.id) : null);
  const sharedLinks = $derived(allProjects.filter(p => p.shared && editor.projectIds.includes(p.id)));
  const members = $derived(live.value ? projectReaders(live.value, editor.owner) : []);
  const audience = $derived(members.map(p => p.pubkey).sort().join(','));
  let acceptedAudience = $state<string | null>(null);
  let acceptedRecord = $state<string | null>(null);
  let asking = $state<{ id: string; title: string; onSave: boolean } | null>(null);

  function toggleProject(project: (typeof allProjects)[number]): void {
    if (!child && project.shared && !sharedLinks.length && storedTier !== 'family' && !editor.projectIds.includes(project.id)) {
      asking = { id: project.id, title: project.title, onSave: false };
    } else {
      editor.toggleProject(project.id);
      if (!sharedLinks.length) acceptedAudience = null;
    }
  }

  function keepPrivate(): void {
    if (asking?.onSave) for (const project of sharedLinks) editor.toggleProject(project.id);
    asking = null;
  }

  async function confirmLink(): Promise<void> {
    const project = asking;
    asking = null;
    if (!project) return;
    acceptedAudience = audience;
    acceptedRecord = live.value?.ledger.record.eventId ?? null;
    if (project.onSave) await save();
    else if (active.some(p => p.id === project.id) && !editor.projectIds.includes(project.id)) editor.toggleProject(project.id);
  }

  let confirmDiscard = $state(false);
  let addingProject = $state(false);
  let offeredNewProject = false;
  $effect(() => {
    if (!offeredNewProject && editor.step === 'done' && editor.suggestedProjects.includes('newProject')) { addingProject = true; offeredNewProject = true; }
  });
  let projectTitle = $state('');
  let heading = $state<HTMLElement>();


  // The draft is written three seconds after the last change (spec 07 §7).
  $effect(() => {
    void editor.date;
    void editor.title;
    void editor.summary;
    void editor.text;
    void editor.media;
    void editor.projectIds;
    void editor.newProjects;
    void editor.step;
    void editor.turns;
    void editor.guide;
    editor.changed();
  });

  // Moving between the two screens moves focus to the new heading, so a keyboard or screen-reader user lands at its top.
  $effect(() => {
    void editor.step;
    heading?.focus();
  });

  const available = $derived.by(() => {
    if (!live.value || (editor.mode !== 'write' && !editor.suggestedTicks.length)) return [];
    const list = todos(live.value, editor.owner, deviceClock(), viewer);
    return [...list.overdue, ...list.today, ...list.week, ...list.later, ...list.none].filter(row => row.can.tick && (editor.mode === 'write' || editor.suggestedTicks.includes(row.id)));
  });

  const ticked = $derived.by(() => {
    if (!live.value) return [];
    const list = todos(live.value, editor.owner, deviceClock(), viewer);
    return [...list.done, ...list.history].filter((t) => t.doneCites.includes(editor.id));
  });

  function discard(): void {
    if (editor.draftBody() === null && !editor.hasContent) void finishDiscard();
    else confirmDiscard = true;
  }

  async function finishDiscard(): Promise<void> {
    confirmDiscard = false;
    if (await editor.discard()) ondiscarded();
  }

  async function save(): Promise<void> {
    const shared = sharedLinks[0];
    if (!child && shared && storedTier !== 'family' && (acceptedAudience !== audience || acceptedRecord !== live.value?.ledger.record.eventId)) {
      asking = { id: shared.id, title: shared.title, onSave: true };
      return;
    }
    if (await editor.save({ record: acceptedRecord, projects: sharedLinks.map(p => p.id) })) onsaved();
  }

  function addProject(event: SubmitEvent): void {
    event.preventDefault();
    editor.addProject(projectTitle);
    projectTitle = '';
    addingProject = false;
  }

</script>

{#snippet readership()}
{#if live.value}
  <WritingReaders snap={live.value} owner={viewer} {child} privateEntry={!sharedLinks.length && (!storedTier || storedTier === 'private') && !wasShared(live.value, viewer, editor.id)} />
{/if}
{/snippet}
{#snippet draftWarning()}
  {#if editor.draftFailed}<DraftWarning disabled={editor.saving} retry={() => editor.retryDraft()} />{/if}
{/snippet}
{#if editor.step === 'write' && editor.guide && (editor.prompt || editor.guide.aiQuestion)}
  <GuidedSession {editor} {readership} oncancel={discard} />
  {@render draftWarning()}
{:else if editor.step === 'write'}
  <section aria-labelledby="editor-h">
    <h1 id="editor-h" tabindex="-1" bind:this={heading}>{editor.kind === 'new' ? t('session.begin') : t('entry.edit')}</h1>
    {@render readership()}
    {#if editor.kind === 'new' && editor.date === today}
      {#await import('./DayRecap.svelte') then recap}<recap.default {editor} />{/await}
    {/if}

    <form
      onsubmit={(e) => {
        e.preventDefault();
        editor.toDone();
      }}
    >
      <div class="field">
        <label for="entry-date">{t('editor.date')}</label>
        <input id="entry-date" type="date" bind:value={editor.date} max={today} required />
      </div>

      <div class="field">
        <label for="entry-title">{t('editor.title')}</label>
        <input id="entry-title" type="text" bind:value={editor.title} maxlength="80" autocomplete="off" />
      </div>

      {#if editor.turns.length > 0}
        <div class="transcript" role="group" aria-label={t('guidance.transcript')}>
          {#each editor.transcript as turn (turn.index)}
            {#if turn.from === 'person'}
              <label for={`turn-${turn.index}`}>{t('guidance.answer')}</label>
              <textarea id={`turn-${turn.index}`} value={turn.text} oninput={(e) => editor.editTurn(turn.index, e.currentTarget.value)} rows="3"></textarea>
            {:else}<p class="question">{turn.text}</p>{/if}
          {/each}
        </div>
      {/if}
      <div class="field">
        <label for="entry-text">{t('entry.bodyLabel')}</label>
        <textarea id="entry-text" bind:value={editor.text} rows="10" maxlength="100000" placeholder={t('prompt.placeholder')} aria-describedby={editor.nearCap ? 'size-warning' : undefined}></textarea>
        {#if editor.nearCap}<p id="size-warning" class="warn" role="status">{t('entry.sizeWarning', { cap: MAX_CONTENT_CHARS })}</p>{/if}
      </div>

      <EditorMedia {editor} />
      {@render draftWarning()}

      {#if editor.error}<p class="error" role="alert">{editor.error}</p>{/if}
      {#if !editor.hasContent}<p class="muted" id="need-content">{t('editor.needContent')}</p>{/if}

      <div class="actions">
        <button type="submit" class="primary" disabled={!editor.hasContent || editor.busy || editor.recording !== null} aria-describedby={editor.hasContent ? undefined : 'need-content'}>{t('common.done')}</button>
        <button type="button" onclick={discard}>{t('common.cancel')}</button>
      </div>
    </form>
  </section>
{:else}
  <section aria-labelledby="done-h">
    <h1 id="done-h" tabindex="-1" bind:this={heading}>{t('entry.doneTitle')}</h1>
    {#if child}{@render readership()}{/if}

    {#if editor.mode !== 'write'}
      <div class="field">
        <label for="guided-title">{t('editor.title')}</label>
        <input id="guided-title" type="text" bind:value={editor.title} disabled={editor.saving} maxlength="80" autocomplete="off" />
      </div>
    {/if}

    <div class="summary">
      <p class="date">{longDate(editor.date)}</p>
      {#if editor.title.trim() !== ''}<h2>{editor.title.trim()}</h2>{/if}
      {#if editor.text !== ''}<p class="text">{editor.text}</p>{/if}
      {#each editor.turns as turn}<p class:question={turn.from !== 'person'} class="text">{#if turn.from==='ai'}<strong>{t('models.aiLabel')} </strong>{/if}{turn.text}</p>{/each}
      <MediaGallery media={editor.media.map((m) => shownMedia(m.ref))} source={editor.source} />
    </div>

    {#if editor.kind==='new' && (editor.text || editor.turns.length)}
      <JournalModel {editor} feature="entry_wrap"/>
    {/if}
    {#if editor.summary}<div><strong>{t('models.summaryLabel')}</strong><p>{editor.summary}</p></div>{/if}
    <fieldset class="projects" disabled={editor.saving}>
      <legend>{t('editor.projects')}</legend>
      <ul class="chips">
        {#each active as p (p.id)}
          <li>
            <button type="button" class="chip" aria-pressed={editor.projectIds.includes(p.id)} onclick={() => toggleProject(p)}>{p.title}{#if editor.suggestedProjects.includes(p.id)} <span class="suggested">{t('guidance.suggested')}</span>{/if}</button>
          </li>
        {/each}
        {#each editor.newProjects as p (p.id)}
          <li class="newone">
            <span class="chip on">{p.title}</span>
            <button type="button" class="small" aria-label={`${t('editor.removeProject')}: ${p.title}`} onclick={() => editor.removeProject(p.id)}>×</button>
          </li>
        {/each}
      </ul>
      {#if active.length === 0 && editor.newProjects.length === 0}<p class="muted">{t('editor.noProjects')}</p>{/if}

      {#if addingProject}
        <form class="inline" onsubmit={addProject}>
          <label for="new-project">{t('editor.newProjectTitle')}</label>
          <div class="row">
            <input id="new-project" type="text" bind:value={projectTitle} maxlength="120" autocomplete="off" />
            <button type="submit" class="primary">{t('common.add')}</button>
            <button type="button" onclick={() => ((addingProject = false), (projectTitle = ''))}>{t('common.cancel')}</button>
          </div>
        </form>
      {:else}
        <button type="button" onclick={() => (addingProject = true)}>{t('plan.newProject')}</button>
      {/if}
    </fieldset>

    {#if editor.nearCap}<p class="warn" role="status">{t('entry.sizeWarning', { cap: MAX_CONTENT_CHARS })}</p>{/if}
    {#if available.length}
      <details class="tick-picker">
        <summary>{t('writing.tickFromHere')}</summary>
        <ul>{#each available as todo (todo.id)}
          <li><button type="button" disabled={editor.ticking || editor.saving} onclick={() => void editor.tickTodo(todo.id, true, todo.title)}>{todo.title}</button></li>
        {/each}</ul>
      </details>
    {/if}
    {#if ticked.length > 0}
      <section aria-label={t('guidance.ticked')}>
        <h2>{t('guidance.ticked')}</h2>
        <ul>{#each ticked as todo (todo.id)}<li>{todo.title} <button type="button" disabled={editor.ticking || editor.saving} onclick={() => void editor.tickTodo(todo.id, false)}>{t('guidance.untick')}</button></li>{/each}</ul>
      </section>
    {/if}
    {@render draftWarning()}
    {#if editor.error}<p class="error" role="alert">{editor.error}</p>{/if}

    <div class="actions">
      <button type="button" class="primary" onclick={() => void save()} disabled={editor.saving || editor.ticking || !editor.hasContent}>{editor.saving ? t('editor.saving') : t('entry.save')}</button>
      <button type="button" onclick={() => editor.toWrite()} disabled={editor.saving || editor.ticking}>{t('common.edit')}</button>
      <button type="button" onclick={discard} disabled={editor.saving || editor.ticking}>{t('session.discard')}</button>
    </div>
  </section>
{/if}

<div class="tick-toast" role="status">
  {#if editor.tickToast}
    <span>{t('plan.ticked', { title: editor.tickToast.title })}</span>
    <button type="button" disabled={editor.ticking || editor.saving} onclick={() => editor.tickToast && void editor.tickTodo(editor.tickToast.id, false)}>{t('plan.undo')}</button>
  {/if}
</div>

{#if asking}
  <ConfirmDialog title={t(shell.snap.profile?.role === 'adult' ? 'entry.confirmSoloProject' : 'entry.shareTitle')}
    message={shell.snap.profile?.role === 'adult' && !members.length ? t('solo.sharedProjectBody', { project: asking.title }) : t('writing.shareBody', { project: asking.title, readers: personNames(members) || t('writing.projectReaders') })}
    confirmLabel={t('writing.linkIt')} cancelLabel={t('writing.keepPrivate')} onconfirm={() => void confirmLink()} oncancel={keepPrivate} />
{/if}
{#if confirmDiscard}
  <ConfirmDialog message={ticked.length > 0 ? t('entry.discardTicks') : t('entry.discardConfirm')} confirmLabel={t('session.discard')} onconfirm={() => void finishDiscard()} oncancel={() => (confirmDiscard = false)} />
{/if}

<style>
  .tick-picker summary { min-height: var(--target); padding-block: .5rem; cursor: pointer; }
  .tick-picker ul { list-style: none; padding: 0; }
  section {
    max-width: 44rem;
  }
  h1:focus {
    outline: none;
  }
  @container sheet (max-width: 22rem) {
    h1 { margin-bottom: 0; }
    h1 + :global(p) { margin-block: .5rem; }
    .field input[type='date'] { padding-inline: min(.75rem, 3vw); }
  }
  .field {
    margin-bottom: var(--gap);
  }
  input[type='date'],
  textarea {
    width: 100%;
    max-width: 100%;
    padding: 0.5rem 0.75rem;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
    min-height: var(--target);
  }
  input[type='date'] {
    max-width: 14rem;
  }
  textarea {
    resize: vertical;
    line-height: 1.5;
  }
  fieldset {
    margin: 0 0 var(--gap);
    padding: 0.75rem;
    border: 1px solid var(--border);
    border-radius: var(--radius);
  }
  legend {
    font-weight: 600;
    padding: 0 0.25rem;
  }
  .actions,
  .row {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    align-items: center;
  }
  .actions {
    margin-top: var(--gap);
  }
  .chips {
    list-style: none;
    margin: 0 0 0.75rem;
    padding: 0;
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    align-items: center;
  }
  .chip {
    display: inline-flex;
    align-items: center;
    padding: 0.25rem 0.875rem;
    border: 1px solid var(--border);
    border-radius: 999px;
    background: var(--surface);
    min-height: var(--target);
  }
  .chip[aria-pressed='true'],
  .chip.on {
    background: var(--accent);
    border-color: var(--accent);
    color: var(--on-accent);
    font-weight: 600;
  }
  .newone {
    display: inline-flex;
    gap: 0.25rem;
    align-items: center;
  }
  .small {
    min-width: 24px;
    min-height: 24px;
    padding: 0 0.5rem;
    border-radius: 999px;
  }
  .inline {
    margin-top: 0.5rem;
  }
  .summary {
    margin-bottom: var(--gap);
    padding: 1rem;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
  }
  .date {
    margin: 0 0 0.25rem;
    color: var(--text-muted);
  }
  .text {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .question { font-weight: 600; }
  .transcript { display: grid; gap: .5rem; margin-bottom: var(--gap); }
  .suggested { font-size: .8rem; font-weight: normal; }
  /* Above the bottom bar as it is now: AppFrame measures it into --bar-bottom (it grows with enlarged text and a safe-area inset); the token is only the fallback. On a wide window the bar is the side bar. */
  .tick-toast { position: sticky; bottom: calc(var(--bar-bottom, var(--nav-height)) + .5rem); background: var(--surface); display: flex; gap: .5rem; align-items: center; }
  @media (min-width: 56rem) { .tick-toast { bottom: 1rem; } }
  .muted {
    color: var(--text-muted);
  }
  .error {
    color: var(--danger);
    font-weight: 600;
  }
  .warn {
    margin: 0.25rem 0 0;
    padding: 0.5rem 0.75rem;
    background: var(--warn-bg);
    color: var(--warn-text);
    border-radius: var(--radius);
  }
</style>
