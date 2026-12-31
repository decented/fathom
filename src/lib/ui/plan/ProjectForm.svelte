<script lang="ts">
  import { page } from '$app/state';
  import { goto } from '$app/navigation';
  import { projectDetail } from '$lib/views';
  import { tick as drawn, untrack } from 'svelte';
  import { carryItemQuery } from '../calendar/navigation';
  import { liveSnapshot } from '../log/live.svelte';
  import { FAMILY_VIEW } from '../shell/controller';
  import { personNames } from '../person-names';
  import { type Shown, shownItem, tierReaders } from '../share/widening';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import { createPlanActions, holdEditingWhile } from './actions.svelte';
  import DeadlineFields from './DeadlineFields.svelte';
  import { dateMissing, deadlineFrom, type DeadlineKind, fieldsOf } from './forms';
  import { projectOwner } from './locate';
  import './plan.css';
  import { settleFocus } from './refocus';
  import { NOTES_MAX, PROJECT_TITLE_MAX, type ProjectValues } from './requests';

  // Creating and editing a project (spec 08 §2). Sharing (`shared`, which moves the project, its to-dos and its entries to the family tier, 08 §4)
  // is offered only to an adult in a family of more than one; with a family of one it is hidden with a note, and for a child it is not there at all.
  let { mode, id = '' }: { mode: 'new' | 'edit'; id?: string } = $props();

  const live = liveSnapshot();
  const actions = createPlanActions();
  const viewer = $derived(shell.snap.profile?.person ?? '');
  const viewing = $derived(shell.snap.viewing === null || shell.snap.viewing === FAMILY_VIEW ? viewer : shell.snap.viewing);
  const readOnly = $derived(shell.editsHeld);

  let ready = $state(false);
  let missing = $state(false);
  let owner = $state('');
  let title = $state('');
  let description = $state('');
  let kind = $state<DeadlineKind>('none');
  let date = $state('');
  let time = $state('');
  let tz = $state<string | undefined>();
  let shared = $state(false);
  let wasShared = $state(false);
  // What the form opened with (not reactive): a save writes only what the person changed from it, so an edit made on another device meanwhile stays (R9-01).
  let opened: ProjectValues & { shared: boolean; shown: Shown } | undefined;
  // Who a new project was said to be read by: a child's by the child's guardians, an adult's once the box is ticked. The save asks when that has changed (08 §4).
  let told: readonly string[] = [];
  let saving = $state(false);
  let titleInput = $state<HTMLInputElement>();
  let saveButton = $state<HTMLButtonElement>();

  holdEditingWhile(() => ready);

  // Loaded once, as soon as the snapshot is there: after that the form owns what is typed (a sync must not overwrite it).
  $effect(() => {
    const snap = live.value;
    if (snap === null || ready || missing) return;
    untrack(() => {
      if (mode === 'new') {
        owner = viewing;
        told = tierReaders(snap, owner, 'own');
        ready = true;
        queueMicrotask(() => titleInput?.focus());
        return;
      }
      const found = projectOwner(snap, [viewing, viewer, ...shell.snap.people.map((m) => m.pubkey)], viewer, id);
      const p = found === null ? null : projectDetail(snap, found, id, viewer)?.project;
      // Spec 08 §2: the owner and a child's guardians edit.
      if (!p || !p.can.edit) {
        missing = true;
        return;
      }
      owner = p.owner;
      title = p.title;
      description = p.description ?? '';
      ({ kind, date, time, tz } = fieldsOf(p.deadline));
      shared = p.shared;
      wasShared = p.shared;
      opened = { title, description, deadline: deadlineFrom({ kind, date, time, tz }), shared: p.shared, shown: shownItem(snap, found!, id, 'project') };
      ready = true;
      queueMicrotask(() => titleInput?.focus());
    });
  });

  const member = $derived(shell.snap.people.find((m) => m.pubkey === owner));
  const childOwner = $derived(member?.role === 'child');
  const familySize = $derived(shell.snap.people.length);
  const canShare = $derived(!childOwner && (familySize > 1 || wasShared));
  const soloNote = $derived(!childOwner && !canShare);
  const missingDate = $derived(dateMissing({ kind, date, time }));
  const moving = $derived(mode === 'edit' && shared !== wasShared);
  const familyReaders = $derived(live.value && owner ? tierReaders(live.value, owner, 'family').filter((p) => p !== owner) : []);
  const readerNames = $derived(personNames(shell.snap.people.filter((m) => familyReaders.includes(m.pubkey)).sort((a, b) => Number(a.role === 'child') - Number(b.role === 'child'))));
  const back = $derived(mode === 'edit' ? `/plan/project/${id}${carryItemQuery(page.url.searchParams)}` : '/plan');

  async function save(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (saving || title.trim() === '' || missingDate) return;
    saving = true;
    const values = { title, description, deadline: deadlineFrom({ kind, date, time, tz }) };
    const share = canShare && shared;
    if (mode === 'new') {
      const made = await actions.createProject(owner, values, share, told);
      saving = false;
      if (made !== null) return finish(`/plan/project/${made}`);
    } else {
      const ok = await actions.editProject(owner, id, values, share, opened);
      saving = false;
      if (ok) return finish(back);
    }
    // Kept private, or refused: the form is as it was, and so is the keyboard's place.
    await drawn();
    settleFocus(null, [saveButton]);
  }

  // The hold is released first so the navigation is not kept waiting by this form (spec 14 §7).
  async function finish(href: string): Promise<void> {
    ready = false;
    await goto(href);
  }
</script>

<svelte:head><title>{mode === 'new' ? t('plan.newProject') : t('plan.editProject')}</title></svelte:head>

{#if readOnly}
  <p class="plan-note" role="status">{shell.finishingRestore ? t('restore.finishing.editor') : t('sync.readOnly')}</p>
  <a href={back}>{t('common.back')}</a>
{:else if missing}
  <p role="alert">{t('errors.notFound')}</p>
  <a href="/plan">{t('common.back')}</a>
{:else if ready}
  <form class="plan-form" onsubmit={save} aria-labelledby="pf-h">
    <h1 id="pf-h">{mode === 'new' ? t('plan.newProject') : t('plan.editProject')}</h1>

    <div class="plan-field">
      <label for="pf-title">{t('plan.projectTitle')}</label>
      <input id="pf-title" type="text" bind:this={titleInput} bind:value={title} maxlength={PROJECT_TITLE_MAX} required autocomplete="off" />
    </div>
    <div class="plan-field">
      <label for="pf-description">{t('plan.description')}</label>
      <textarea id="pf-description" bind:value={description} maxlength={NOTES_MAX}></textarea>
    </div>
    <div class="plan-inline">
      <DeadlineFields bind:kind bind:date bind:time prefix="pf" />
    </div>

    {#if canShare}
      <div class="share">
        <div class="check">
          <input id="pf-share" type="checkbox" bind:checked={shared} onchange={() => (told = [...familyReaders])} aria-describedby={mode === 'new' && shared && readerNames ? 'pf-share-help pf-share-readers' : 'pf-share-help'} />
          <label for="pf-share">{t(shell.snap.profile?.role === 'adult' ? 'solo.projectShare' : 'plan.share')}</label>
        </div>
        <p id="pf-share-help" class="help">{t(shell.snap.profile?.role === 'adult' ? 'solo.projectSharingHelp' : 'entry.shareHelp')}</p>
        {#if mode === 'new' && shared && readerNames}<p id="pf-share-readers" class="help" role="status">{t('share.readers', { names: readerNames })}</p>{/if}
        {#if moving}<p class="plan-note" role="status">{t('plan.moving')}</p>{/if}
      </div>
    {:else if soloNote && shell.snap.profile?.role !== 'adult'}
      <p class="plan-note">{t('plan.shareSolo')}</p>
    {/if}

    {#if missingDate}<p class="plan-error" role="alert">{t('plan.dateRequired')}</p>{/if}
    {#if actions.error}<p class="plan-error" role="alert">{actions.error}</p>{/if}

    <div class="plan-actions">
      <button type="submit" class="primary" bind:this={saveButton} disabled={saving || title.trim() === '' || missingDate}>
        {saving ? t('editor.saving') : mode === 'new' ? t('plan.createProject') : t('plan.saveProject')}
      </button>
      <a class="button plan-link-button" href={back}>{t('common.cancel')}</a>
    </div>
  </form>
{:else}
  <p role="status">{t('common.loading')}</p>
{/if}

<style>
  .check {
    display: flex;
    gap: 0.5rem;
    align-items: center;
    min-height: var(--target);
  }
  .check label {
    margin: 0;
  }
  .check input {
    width: 1.5rem;
    height: 1.5rem;
  }
  .help {
    margin: 0;
    color: var(--text-muted);
  }
</style>
