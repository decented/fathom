<script lang="ts">
  import { untrack } from 'svelte';
  import { page } from '$app/state';
  import { calendarBackTarget, withCalendarFrom } from '../calendar/navigation';
  import { beforeNavigate, goto } from '$app/navigation';
  import { HEX32 } from '../../core';
  import ConfirmDialog from './ConfirmDialog.svelte';
  import EntryEditor from './EntryEditor.svelte';
  import UnfinishedLine from './UnfinishedLine.svelte';
  import { holdsFiles } from './drop';
  import { guardLeave, type LeaveTo } from './leave';
  import { type EntryEditor as Editor, type EditorInit, initFromDraft, newEntryId, startEditor, storedEditInit } from './editor.svelte';
  import { liveSnapshot } from './live.svelte';
  import { shell } from '../shell/shell.svelte';
  import { watchUnderWay } from '../shell/under-way';
  import { focusOnMount } from '../setup/focus';
  import { t } from '../t';
  import { guidanceContext } from '../../views/guidance';
  import { projects } from '../../views/projects';
  import { deviceClock } from '../plan/browser';
  import { calendarAccess } from '../../app/audience-access';

  // Opens the editor for a new entry or an edit (spec 07 §2, §6, §7): loads what it starts from (a blank entry, the entry, or a draft the
  // person chose to resume), marks an editor open so nothing replaces the page under it (spec 14 §7, 05 §4), and goes where the person's
  // choice leads when it is over.
  let { mode, owner = '', id = '', voice = false, guided = false, draft = null, project = null }: { mode: 'new' | 'edit'; owner?: string; id?: string; voice?: boolean; guided?: boolean; draft?: string | null; project?: string | null } = $props();

  const live = liveSnapshot();
  const session = $derived(shell.snap.session);
  const readOnly = $derived(shell.editsHeld);
  const viewer = $derived(shell.snap.profile?.person ?? '');

  let editor = $state<Editor | null>(null);
  let refused = $state(false);
  let previousEdit = $state<'found' | 'unavailable' | null>(null);
  let lost = $state(0);
  let starting = false;
  let end: (() => void) | null = null;
  let destroyed = false;

  // Built once, as soon as the session and its snapshot are there. Reads after that are not tracked: the editor owns its state.
  $effect(() => {
    const s = session;
    const snap = live.value;
    if (s === null || snap === null || readOnly || starting || editor !== null) return;
    starting = true;
    untrack(() => void begin(s, snap));
  });

  $effect(() => () => {
    // Review L2: a load still under way sees this and gives back what it took (`startEditor`).
    destroyed = true;
    editor?.dispose();
    end?.();
    end = null;
  });

  // Leaving while something is recorded or made ready asks first (spec 07 §7, `leave.ts`). Every way out comes through here: a link, browser Back, Back on Android
  // (shell/back-android.ts) and, with the browser's own question, closing the tab.
  let asking = $state.raw<{ to: LeaveTo; recording: boolean; had: ReadonlySet<string> } | null>(null);
  let keeping = $state(false);
  beforeNavigate((navigation) => {
    if (asking !== null) return navigation.cancel();
    const next = guardLeave(editor, navigation);
    if (next.act === 'go') return;
    navigation.cancel();
    if (next.act === 'ask' && editor !== null) asking = { to: next.to, recording: editor.recording !== null, had: new Set(editor.media.map((m) => m.ref.media_id)) };
  });

  function go(to: LeaveTo): void {
    if (to.how === 'step') history.go(to.delta);
    else if (to.how === 'load') location.assign(to.href);
    else void goto(to.href, { replaceState: to.replace });
  }

  async function keepAndGo(): Promise<void> {
    const mine = asking;
    if (mine === null || editor === null || keeping) return;
    keeping = true;
    try {
      const kept = await editor.keepUnfinished();
      // The person chose to stay meanwhile, or the app locked.
      if (asking !== mine || destroyed) return;
      asking = null;
      if (kept) go(mine.to);
    } finally {
      keeping = false;
    }
  }

  function goWithout(): void {
    const mine = asking;
    if (mine === null) return;
    asking = null;
    editor?.dropUnfinished(mine.had);
    go(mine.to);
  }

  // Photos are dropped anywhere on the page (spec 07 §5). A file dropped when none can be taken is refused here too, or the browser would open it in place of the editor.
  let ownDrag = false; // a picture dragged from this page is already here
  const takesDrop = (): boolean => editor !== null && !readOnly && asking === null && !ownDrag && editor.canDrop;
  function dragOver(event: DragEvent): void {
    if (event.dataTransfer === null || !holdsFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = takesDrop() ? 'copy' : 'none';
  }
  function dropped(event: DragEvent): void {
    if (event.dataTransfer === null || !holdsFiles(event.dataTransfer)) return;
    event.preventDefault();
    if (takesDrop()) void editor?.drop(Array.from(event.dataTransfer.files));
    ownDrag = false;
  }

  // The lock waits for nothing, so a recording is finished into the draft shortly before it.
  $effect(() => {
    const open = editor;
    if (open !== null) return shell.onLockSoon(() => void open.keepBeforeLock());
  });

  // Handing the device over is a press, so it can wait for a recording to be finished into the draft first (shell/HandoverDialog.svelte).
  $effect(() => {
    const open = editor;
    if (open !== null) return watchUnderWay(() => open.underWay);
  });

  async function begin(s: NonNullable<typeof session>, snap: NonNullable<typeof live.value>): Promise<void> {
    let init: EditorInit | null = null;
    let missing = 0;
    // A draft the person chose to resume (spec 07 §7); for a new entry its id is the entry's id, for an edit it is the entry's own.
    const draftId = draft !== null && HEX32.test(draft) ? draft : null;
    if (draftId !== null) {
      const read = await s.drafts.read(draftId).catch(() => null);
      const candidate = read === null ? null : initFromDraft(draftId, read.body);
      if (!candidate || candidate.kind !== mode || (mode === 'edit' && candidate.id !== id)) { refused = true; return; }
      init = candidate;
      missing = read?.lost ?? 0;
    }
    if (mode === 'edit') {
      // Spec 07 §6: only the owner edits an entry; a guardian reads a child's entries and never edits them.
      const stored = storedEditInit(snap, owner, id, viewer);
      if (stored === null) {
        refused = true;
        return;
      }
      // A fresh editor uses the same draft id as an earlier edit. Its first autosave would replace the unfinished work.
      if (init === null) {
        try {
          const [pending] = await s.drafts.list(id);
          if (destroyed || s.closed || shell.snap.session !== s) return;
          if (pending) {
            previousEdit = pending.kind === 'edit' && pending.owner === viewer ? 'found' : 'unavailable';
            return;
          }
        } catch { previousEdit = 'unavailable'; return; }
      }
      // Spec 07 §7: a resumed draft is judged against the stored entry, never against itself, so undoing the changes made since resuming
      // does not make the draft look like "nothing changed" while it still differs from the entry.
      init = init === null ? stored : { ...init, base: stored };
    }
    if (init === null && guided && mode === 'new') {
      const context = guidanceContext(snap, viewer, deviceClock(), undefined, calendarAccess(snap, s.fathom(), s.profile.id));
      if (context.band === 'b7' && shell.snap.profiles.some((p) => p.role !== 'child' && (p.setup === null || p.setup['state'] === 'done'))) context.writingFor = snap.ledger.record.children.find((c) => c.pubkey === viewer)?.name;
      init = { kind: 'new', id: newEntryId(), owner: viewer, mode: 'guided_tree', guide: { context, answers: [], input: '', question: '', selected: [], suggested: [] } };
    }
    // Straight from time set aside for a project (spec 08 §8): the new one starts linked to it, if it is still one of the person's active projects.
    const linked = project !== null && projects(snap, viewer, viewer).some((p) => p.id === project && p.status === 'active') ? [project] : [];
    init ??= { kind: 'new', id: newEntryId(), owner: viewer, projectIds: linked, linkedFrom: linked };
    // Spec 06 §4: an entry's author is its owner; there is no writing into someone else's log.
    if (init.owner !== viewer) {
      refused = true;
      return;
    }
    if (destroyed || shell.snap.session !== s) return;
    try {
      const started = await startEditor(s, init, viewer, { isDestroyed: () => destroyed || shell.snap.session !== s, beginEditing: () => shell.beginEditing() });
      if (started === null) return;
      end = started.end;
      lost = missing;
      editor = started.editor;
      if (voice && draftId === null && mode === 'new') void started.editor.record('audio');
    } catch {
      refused = true;
    }
  }

  const calendarBack = $derived(mode === 'edit' ? calendarBackTarget(page.url.searchParams) : null);
  const back = (): string => mode === 'edit' ? withCalendarFrom(`/log/${id}`, calendarBack) : '/log';

  function saved(): void {
    const entry = editor;
    if (entry === null) return;
    // The editor is closed first, so the navigation is not held back by it (spec 14 §7), then the person is taken to the entry.
    editor?.dispose();
    end?.();
    end = null;
    // In the editor's place in the history: Back then goes to where the person was before writing, not to an empty new entry.
    void goto(withCalendarFrom(`/log/${entry.id}?saved=1`, calendarBack), { replaceState: true });
  }

  // The draft is stored. The editor is still open, so a recording under way is asked about as on any other way out.
  function later(): void {
    void goto(withCalendarFrom('/log', calendarBack), { replaceState: true });
  }

  function discarded(): void {
    editor?.dispose();
    end?.();
    end = null;
    void goto(back(), { replaceState: true });
  }
</script>

<svelte:window ondragstart={() => (ownDrag = true)} ondragend={() => (ownDrag = false)} ondragover={dragOver} ondrop={dropped} />
<svelte:head><title>{mode === 'new' ? t('session.begin') : t('entry.edit')}</title></svelte:head>

{#if readOnly}
  <p class="notice" role="status">{shell.finishingRestore ? t('restore.finishing.editor') : t('sync.readOnly')}</p>
{:else if previousEdit}
  <h1 tabindex="-1" use:focusOnMount>{t('entry.edit')}</h1>
  {#if previousEdit === 'found'}
    <p id="pending-entry">{t('drafts.editEntry', { section: t('log.name') })}</p>
    <p><a class="button primary resume" aria-describedby="pending-entry" href={withCalendarFrom(`/log/${id}/edit?owner=${owner}&draft=${id}`, calendarBack)}>{t('session.resume')}</a></p>
  {:else}
    <p class="notice" role="alert">{t('drafts.loadFailed')}</p>
  {/if}
  <a href={withCalendarFrom(`/log/${id}?owner=${owner}`, calendarBack)}>{t('common.back')}</a>
{:else if refused}
  <p class="notice" role="alert">{t('errors.notFound')}</p>
  <a href="/log">{t('common.back')}</a>
{:else if editor}
  {#if lost > 0}<p class="notice" role="status">{t('log.draftMediaLost')}</p>{/if}
  {#if mode === 'new' && draft === null && editor.step === 'write'}<UnfinishedLine besideLog />{/if}
  <EntryEditor {editor} onsaved={saved} onlater={later} ondiscarded={discarded} />
{:else}
  <p role="status">{t('common.loading')}</p>
{/if}

{#if asking}
  <ConfirmDialog title={t(asking.recording ? 'editor.leaveRecordingTitle' : 'editor.leaveBusyTitle')} message={t(asking.recording ? 'editor.leaveRecordingBody' : 'editor.leaveBusyBody')}
    cancelLabel={t('editor.leaveStay')} other={{ label: t('editor.leaveDiscard'), onpress: goWithout }} confirmLabel={keeping ? t('media.processing') : t('editor.leaveKeep')} busy={keeping}
    onconfirm={() => void keepAndGo()} oncancel={() => (asking = null)} />
{/if}

<style>
  .resume {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    text-align: center;
    max-width: 100%;
    overflow-wrap: anywhere;
  }
  .notice {
    padding: 0.75rem 1rem;
    background: var(--warn-bg);
    color: var(--warn-text);
    border-radius: var(--radius);
    max-width: 44rem;
  }
</style>
