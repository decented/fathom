<script lang="ts">
  import { tick } from 'svelte';
  import ConfirmDialog from './ConfirmDialog.svelte';
  import WritingReaders from './WritingReaders.svelte';
  import PersonCounter from '../PersonCounter.svelte';
  import { goto } from '$app/navigation';
  import { isCalendarDate } from '../../core/calendar';
  import { calendarBackTarget, withCalendarFrom } from '../calendar/navigation';
  import { page } from '$app/state';
  import type { DraftSummary } from '../../app/drafts';
  import { dateIn, type EntryMode, type EntryRow, logStream, projects } from '$lib/views';
  import { FAMILY_VIEW } from '../shell/controller';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import StillSharedLine from '../wording/StillSharedLine.svelte';
  import type { BlobSource } from './blob';
  import { draftPreview, draftTime, entryDrafts, resumeHref } from './draft-offer';
  import { dayBefore, longDate } from './format';
  import { liveClock } from '../plan/clock.svelte';
  import { liveSnapshot } from './live.svelte';
  import MediaImage from './MediaImage.svelte';
  import { waitsHere } from '../shell/waits-here';

  // The log screen (spec 07 §8): one stream, newest first, grouped by date, with search, filters, a Family view for guardians and a print
  // view; and the doors to writing (spec 07 §2) and to an unfinished draft (§7). The list is derived when the snapshot, the filters or
  // an applied search change - never per keystroke.
  const live = liveSnapshot();
  const waits = $derived(waitsHere(live.value));
  const session = $derived(shell.snap.session);
  const viewer = $derived(shell.snap.profile?.person ?? '');
  const viewing = $derived(shell.snap.viewing ?? viewer);
  const family = $derived(viewing === FAMILY_VIEW);
  const readOnly = $derived(shell.editsHeld);
  const own = $derived(viewing === viewer);
  const owner = $derived(shell.snap.people.find((m) => m.pubkey === viewing));
  const clock = liveClock();
  const today = $derived(dateIn(clock.value.nowSec, clock.value.tz));
  const yesterday = $derived(dayBefore(today));

  let queryInput = $state('');
  let query = $state('');
  let projectId = $state('');
  let mode = $state('');
  let hasMedia = $state(false);
  let answer = $state<HTMLElement>();

  const filters = $derived({
    ...(projectId !== '' && !family ? { projectId } : {}),
    ...(mode !== '' ? { mode: mode as EntryMode } : {}),
    ...(hasMedia ? { hasMedia: true } : {}),
  });
  const calendarBack = $derived(calendarBackTarget(page.url.searchParams));
  const dateFilter = $derived.by(() => { const value = page.url.searchParams.get('date'); return value && isCalendarDate(value) ? value : null; });
  const stream = $derived(live.value ? logStream(live.value, family ? 'family' : { person: viewing }, viewer, filters, query) : []);
  const groups = $derived(dateFilter ? stream.filter((g) => g.date === dateFilter) : stream);
  const count = $derived(groups.reduce((n, g) => n + g.entries.length, 0));
  const personProjects = $derived(live.value && !family ? projects(live.value, viewing, viewer) : []);
  // Project titles for the chips: one `projects()` call per owner shown, never one per entry.
  const titles = $derived.by(() => {
    const snap = live.value;
    const out = new Map<string, string>();
    if (!snap) return out;
    for (const owner of new Set(groups.flatMap((g) => g.entries.map((e) => e.owner)))) for (const p of projects(snap, owner, viewer)) out.set(`${owner}|${p.id}`, p.title);
    return out;
  });
  const filtered = $derived(query !== '' || projectId !== '' || mode !== '' || hasMedia || dateFilter !== null);
  const selected = $derived(page.params.entry ?? null);
  const justDeleted = $derived(page.url.searchParams.has('deleted'));

  const heading = $derived(family ? t('log.family') : own ? t('log.name') : t('log.person', { name: owner?.name ?? '' }));

  const source: BlobSource = async (sha256) => {
    try {
      return (await session?.fathom().blob(sha256)) ?? null;
    } catch {
      return null;
    }
  };

  const nameOf = (pubkey: string) => shell.snap.people.find((m) => m.pubkey === pubkey);
  const when = (date: string): string => (date === today ? t('date.today') : date === yesterday ? t('date.yesterday') : longDate(date));

  function search(event: SubmitEvent): void {
    event.preventDefault();
    query = queryInput.trim();
    // The answer stands under the filters, below the fold on a phone: the page and the focus go to it, so it is seen and a screen reader says it.
    void tick().then(() => {
      if (!answer) return;
      const low = answer.getBoundingClientRect().top > innerHeight / 2;
      answer.focus({ preventScroll: true });
      answer.scrollIntoView({ block: low ? 'start' : 'nearest' });
    });
  }
  function onSearchInput(): void {
    // Emptying the box shows everything again at once; typing does nothing until the person searches.
    if (queryInput === '') query = '';
  }
  function clear(): void {
    queryInput = '';
    query = '';
    projectId = '';
    mode = '';
    hasMedia = false;
    if (dateFilter) { const url = new URL(page.url); url.searchParams.delete('date'); void goto(url.pathname + url.search); }
  }

  // ---- unfinished drafts (spec 07 §7): offered, never resumed on their own --------------------------------------------------------
  let discarding = $state<DraftSummary | null>(null);
  let draftError = $state<'drafts.loadFailed' | 'drafts.discardFailed' | null>(null);
  let drafts = $state<DraftSummary[]>([]);
  $effect(() => {
    void page.url.pathname;
    const s = session;
    draftError = null;
    discarding = null;
    // A guardian looking at a child's journal must not see their own unfinished writing here.
    drafts = [];
    if (s === null || readOnly || !own) return;
    let alive = true;
    s.drafts.list().then(
      (list) => {
        if (alive) drafts = entryDrafts(list, viewer);
      },
      () => { if (alive) draftError = 'drafts.loadFailed'; },
    );
    return () => {
      alive = false;
    };
  });

  // Review L1: the draft that is open in the editor right now (beside this list on a wide screen) is not offered for Resume or Discard: Resume
  // would open a second editor on it and Discard would cut the open one loose. A resumed draft is named in the address, an edit's is the entry's id.
  const openDraftId = $derived(page.url.searchParams.get('draft') ?? (page.url.pathname.endsWith('/edit') ? (page.params.entry ?? null) : null));
  const offered = $derived(own ? drafts.filter((d) => d.owner === viewer && d.id !== openDraftId && session?.drafts.tracking(d.id) !== true) : []);

  const previewId = (draft: DraftSummary): string => `draft-preview-${draft.id}`;

  async function dropDraft(): Promise<void> {
    const s = session, draft = discarding;
    discarding = null;
    if (!s || readOnly || !draft || !offered.some((d) => d.id === draft.id)) return;
    draftError = null;
    try {
      await s.drafts.remove(draft.id, { explicit: true });
      if (session === s) drafts = drafts.filter((x) => x.id !== draft.id);
    } catch {
      if (session === s) draftError = 'drafts.discardFailed';
    }
  }

  const thumbs = (e: EntryRow) => e.media.slice(0, 3);
</script>

<section class="list" aria-labelledby="log-h">
  {#if calendarBack && page.route.id === '/log'}<a href={calendarBack}>{t('calendar.back')}</a>{/if}
  <h1 id="log-h">{heading}</h1>
  {#if !own && !family && shell.snap.profile?.role === 'guardian'}
    {@const child = shell.snap.people.find(person => person.pubkey === viewing && person.role === 'child')}
    {#if child}<p>{t('family.childWrote', { child: child.name })}</p>{/if}
  {/if}
  {#if own && live.value && shell.snap.profile?.role === 'child'}
    <WritingReaders snap={live.value} owner={viewer} child kept />
  {/if}

  {#if own}<StillSharedLine />{/if}
  {#if justDeleted}<p class="flash" role="status">{t('entry.deleted')}</p>{/if}

  <div class="doors" data-noprint>
    {#if own && !readOnly}
      <a class="button primary" href="/log/new">{t('log.write')}</a>
      <a class="button" href="/log/new?guided=1">{t('log.guided')}</a>
      <a class="button" href="/log/new?voice=1">{t('log.voice')}</a>
    {/if}
    <button type="button" onclick={() => window.print()}>{t('common.print')}</button>
  </div>

  {#if draftError}<p role="alert">{t(draftError)}</p>{/if}
  {#if discarding}
    <ConfirmDialog message={t('entry.discardConfirm')} note={draftPreview(discarding)} confirmLabel={t('session.discard')} onconfirm={() => void dropDraft()} oncancel={() => (discarding = null)} />
  {/if}
  {#each offered as d (d.id)}
    {@const preview = draftPreview(d)}
    {@const description = preview ? previewId(d) : undefined}
    <div class="draft" role="group" aria-label={t('log.draftFound')} data-noprint>
      <p>{t('log.draftFound')} <span class="written">{t('drafts.lastChanged', { time: draftTime(d, clock.value) })}</span></p>
      {#if preview}<p id={description} class="preview">{preview}</p>{/if}
      <div class="doors">
        <a class="button primary" href={resumeHref(d)} aria-describedby={description}>{t('session.resume')}</a>
        <button type="button" aria-describedby={description} onclick={() => (discarding = d)}>{t('session.discard')}</button>
      </div>
    </div>
  {/each}

  <form class="search" role="search" aria-label={t('filter.title')} onsubmit={search} data-noprint>
    <label for="log-search">{own ? t('log.searchLabel') : t('log.searchOther')}</label>
    <div class="row">
      <input id="log-search" type="search" bind:value={queryInput} oninput={onSearchInput} autocomplete="off" />
      <button type="submit">{t('common.search')}</button>
    </div>
    <div class="filters">
      {#if !family}
        <div>
          <label for="f-project">{t('filter.project')}</label>
          <select id="f-project" bind:value={projectId}>
            <option value="">{t('filter.any')}</option>
            {#each personProjects as p (p.id)}<option value={p.id}>{p.title}</option>{/each}
          </select>
        </div>
      {/if}
      <div>
        <label for="f-mode">{t('filter.mode')}</label>
        <select id="f-mode" bind:value={mode}>
          <option value="">{t('filter.any')}</option>
          <option value="write">{t('filter.modeWrite')}</option>
          <option value="guided_tree">{t('filter.modeTree')}</option>
          <option value="guided_ai">{t('filter.modeAi')}</option>
        </select>
      </div>
      <div class="check">
        <input id="f-media" type="checkbox" bind:checked={hasMedia} />
        <label for="f-media">{t('filter.hasMedia')}</label>
      </div>
      {#if filtered}<button type="button" onclick={clear}>{t('filter.clear')}</button>{/if}
    </div>
  </form>

  {#if live.value === null}
    <p role="status">{t('common.loading')}</p>
  {:else if count === 0}
    <p class="empty" role="status" tabindex="-1" bind:this={answer}>{filtered ? t('log.emptyFiltered') : waits ? t('waits.nothingHere') : t('log.empty')}</p>
  {:else}
    {#if filtered}<p class="answer" role="status" tabindex="-1" bind:this={answer} data-noprint>{t('filter.showing', { count })}</p>{/if}
    {#each groups as g (g.date)}
      <section class="day" aria-labelledby={`day-${g.date}`}>
        <h2 id={`day-${g.date}`}>{when(g.date)}</h2>
        <ul>
          {#each g.entries as e (`${e.owner}|${e.id}`)}
            {@const who = nameOf(e.owner)}
            <li>
              <a class="row-link" href={withCalendarFrom(`/log/${e.id}?owner=${e.owner}`, calendarBack)} aria-current={selected === e.id ? 'page' : undefined}>
                {#if e.media.length > 0}
                  <span class="thumbs" aria-hidden="true">
                    {#each thumbs(e) as m (m.mediaId)}
                      <span class="thumb">
                        {#if m.type === 'photo'}
                          <MediaImage image={m} {source} alt="" lazy />
                        {:else if m.type === 'video' && m.poster}
                          <MediaImage image={m.poster} {source} alt="" lazy />
                        {:else}
                          <span class="kind">{m.type === 'video' ? t('media.videoLabel') : t('media.audioLabel')}</span>
                        {/if}
                      </span>
                    {/each}
                  </span>
                {/if}
                <span class="body">
                  <span class="title">{e.title || t('entry.untitled')}</span>
                  <span class="meta">
                    {#if family && who}<span class="who" data-colour={who.colour}><PersonCounter colour={who.colour} />{who.name}</span>{/if}
                    {#each e.projectIds as pid (pid)}
                      {#if titles.get(`${e.owner}|${pid}`)}<span class="chip">{titles.get(`${e.owner}|${pid}`)}</span>{/if}
                    {/each}
                    {#if e.concern}<span class="concern">{t('entry.concern')}</span>{/if}
                  </span>
                </span>
              </a>
            </li>
          {/each}
        </ul>
      </section>
    {/each}
  {/if}
</section>

<style>
  .list {
    min-width: 0;
  }
  .doors,
  .row,
  .filters {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    align-items: end;
  }
  .doors {
    margin-bottom: var(--gap);
  }
  .button {
    display: inline-flex;
    align-items: center;
    text-decoration: none;
  }
  @container sheet (max-width: 22rem) {
    .doors { gap: min(.5rem, 3vw); }
    .doors > :is(a, button) {
      padding: .25rem min(.6rem, 3vw);
      line-height: 1.25;
      justify-content: center;
    }
  }
  .flash {
    padding: 0.5rem 0.75rem;
    background: var(--surface-2);
    border-radius: var(--radius);
    font-weight: 600;
  }
  .draft {
    margin-bottom: var(--gap);
    padding: 0.75rem 1rem;
    border: 1px solid var(--accent);
    border-radius: var(--radius);
    background: var(--surface);
  }
  .draft p {
    margin: 0 0 0.5rem;
  }
  .written {
    display: block;
    font-size: 0.875rem;
    color: var(--text-muted);
  }
  .preview {
    color: var(--text-muted);
    overflow-wrap: anywhere;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .search {
    margin-bottom: var(--gap);
  }
  .row input {
    flex: 1;
    min-width: min(10rem, 100%);
  }
  .filters > div {
    min-width: 0;
    max-width: 100%;
  }
  .filters {
    margin-top: 0.5rem;
  }
  select {
    min-height: var(--target);
    padding: 0.25rem 0.5rem;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
    max-width: 100%;
  }
  .check {
    display: flex;
    gap: 0.5rem;
    align-items: center;
    min-height: var(--target);
  }
  .check label {
    margin: 0;
    font-weight: 400;
  }
  .check input {
    width: 1.25rem;
    height: 1.25rem;
  }
  .answer {
    margin: 0;
    color: var(--text-muted);
  }
  .day h2 {
    font-size: 1rem;
    margin: var(--gap) 0 0.25rem;
    color: var(--text-muted);
  }
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .row-link {
    display: flex;
    gap: 0.75rem;
    align-items: center;
    padding: 0.5rem 0.75rem;
    min-height: var(--target);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
    color: var(--text);
    text-decoration: none;
    margin-bottom: 0.375rem;
  }
  .row-link[aria-current='page'] {
    border-color: var(--accent);
    box-shadow: inset 3px 0 0 var(--accent);
  }
  .thumbs {
    display: flex;
    gap: 0.25rem;
    flex: none;
  }
  .thumb {
    width: 3.5rem;
    height: 3.5rem;
    overflow: hidden;
    border-radius: 0.25rem;
    background: var(--surface-2);
  }
  .kind {
    display: block;
    padding: 0.25rem;
    font-size: 0.7rem;
    color: var(--text-muted);
  }
  .body {
    display: grid;
    gap: 0.25rem;
    min-width: 0;
  }
  .title {
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
  }
  .meta {
    display: flex;
    flex-wrap: wrap;
    gap: 0.375rem;
    align-items: center;
    font-size: 0.875rem;
    color: var(--text-muted);
  }
  .who {
    display: inline-flex;
    gap: 0.35rem;
    align-items: center;
    color: var(--text);
    font-weight: 600;
  }
  .chip {
    padding: 0 0.5rem;
    border: 1px solid var(--border);
    border-radius: 999px;
  }
  .concern {
    padding: 0 0.5rem;
    border-radius: var(--radius);
    background: var(--warn-bg);
    color: var(--warn-text);
  }
  .empty {
    color: var(--text-muted);
  }
</style>
