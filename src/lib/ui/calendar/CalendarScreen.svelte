<script lang="ts">
  import PartFailed from '../shell/PartFailed.svelte';
  import PersonCounter from '../PersonCounter.svelte';
  import type { DraftSummary } from '../../app/drafts';
  import { copyLinks } from './copy-links.svelte';
  import ConfirmDialog from '../log/ConfirmDialog.svelte';
  import { onMount, untrack } from 'svelte';
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import { getLocale } from '../../paraglide/runtime.js';
  import { calendarAccess } from '../../app/audience-access';
  import { canCreateCalendarEvents } from '../../app/calendar-audience';
  import { dateNumber, type CalendarExport } from '../../core/calendar';
  import { saveCalendarView } from './export';
  import { fileProblem } from '../file-problem';
  import { calendarView, namedCalendars, type CalendarDay, type CalendarRowType } from '../../views/calendar';
  import { exportOmissions, hiddenCalendars, setCalendarShown, withoutHidden } from '../../app/calendar-layers';
  import { dateIn } from '../../views';
  import { liveSnapshot } from '../log/live.svelte';
  import { liveClock } from '../plan/clock.svelte';
  import { focusOnMount } from '../setup/focus';
  import { personNames } from '../person-names';
  import { shownOnly, startingPeople } from './people-filter';
  import { capRows, weekTitle } from './period';
  import { familyHost } from '../settings/family-host.svelte';
  import { shell } from '../shell/shell.svelte';
  import { t, type MessageId } from '../t';
  import CalendarRowItem from './CalendarRowItem.svelte';
  import CommunityRowItem from './community/CommunityRowItem.svelte';
  import type { CommunityHost } from './community/host.svelte';
  import { sessionKeys } from './community/session-keys';
  import { lazyPort } from './community/share-port';
  import { CALENDAR_VIEWS, calendarDraftHref, calendarHref, calendarRoute, deadlineLink, shiftCalendarDate } from './navigation';

  const live = liveSnapshot();
  const ticking = liveClock();
  const clock = $derived(ticking.value);
  const viewer = $derived(shell.snap.profile?.person ?? '');
  const today = $derived(dateIn(clock.nowSec, clock.tz));
  let smallScreen = $state(false);
  onMount(() => { smallScreen = window.matchMedia('(max-width: 55.999rem)').matches; });
  const route = $derived(calendarRoute(page.url.searchParams, today, smallScreen));
  const from = $derived(encodeURIComponent(calendarHref(route.view, route.date)));
  const previous = $derived(shiftCalendarDate(route.date, route.view, -1));
  const next = $derived(shiftCalendarDate(route.date, route.view, 1));
  const people = $derived(shell.snap.people);
  const guardian = $derived(live.value?.ledger.record.guardians.some((p) => p.pubkey === viewer) === true);
  // spec 09 §3: a guardian who is not managing cannot create an event in this version, so no New event is offered to them; the sentence says why.
  const mayCreate = $derived(live.value !== null && live.value !== undefined && canCreateCalendarEvents(live.value, viewer));
  let selectedPeople = $state<string[] | null>(null);
  let selectedTypes = $state<CalendarRowType[]>(['event', 'deadline', 'log']);
  let exporting = $state(false);
  let exportFailed = $state<MessageId | null>(null);
  let exportLeftOut = $state.raw<CalendarExport['skipped']>([]);
  let drafts = $state<DraftSummary[]>([]), discarding = $state<DraftSummary|null>(null);
  let stopTier = $state<string | null>(null);
  let stopFailed = $state(false);
  async function stopSharingSetup(): Promise<void> {
    const tier = stopTier;
    stopTier = null;
    if (!tier) return;
    try { await familyHost.cancelAudience(tier); }
    catch { stopFailed = true; }
  }
  const draftTitle = (draft: DraftSummary) => {
    const form = draft.fields.form as { summary?: unknown } | undefined;
    return typeof form?.summary === 'string' ? form.summary.trim() : '';
  };
  let draftLoadFailed = $state(false);
  let discardFailed = $state(false);
  const rowTypes: readonly CalendarRowType[] = ['event','deadline','log'];
  // Every state and commit replaces `shell.snap`: effects follow these parts of it, so they run again only when a part itself changes.
  const openSession = $derived(shell.snap.session);
  const editsHeld = $derived(shell.editsHeld);
  const viewing = $derived(shell.snap.viewing);
  $effect(() => {
    const session = openSession;
    let active = true;
    drafts = [];
    draftLoadFailed = false;
    if (!session || editsHeld) return;
    void session.drafts.list().then(
      (rows) => { if (active && !session.closed) drafts = rows.filter((d) => d.kind === 'calendar-new' || d.kind === 'calendar-edit'); },
      () => { if (active && !session.closed) draftLoadFailed = true; },
    );
    return () => { active = false; };
  });
  async function discardDraft(): Promise<void> {
    const session = shell.snap.session;
    if (!discarding || !session) return;
    const id = discarding.id;
    discarding = null;
    discardFailed = false;
    try {
      await familyHost.discardCalendarDraft(session, id);
      drafts = drafts.filter((draft) => draft.id !== id);
    } catch { discardFailed = true; }
  }

  // Followed community calendars (spec 09 §13): a separate layer, never part of `calendarView`, so reminders, export and the duplicate check never see it. A child's profile has none
  // and never opens the connection. The host reads each layer that is on and due once, when the screen opens; leaving the screen ends every read.
  const profileId = $derived(shell.snap.profile?.id), profileRole = $derived(shell.snap.profile?.role);
  let community = $state.raw<CommunityHost | null>(null);
  // Read when the host asks, never while the effect that makes the host runs.
  const communityPort = (id: string) => lazyPort(id, () => ({ session: shell.snap.session, person: shell.snap.profile?.person ?? '', profileId: shell.snap.profile?.id ?? null }), () => shell.editsHeld);
  $effect(() => {
    const db = shell.db, id = profileId, role = profileRole;
    if (!db || !id || !role || role === 'child') return;
    let active = true, made: CommunityHost | undefined;
    void import('./community/host.svelte').then(({ CommunityHost }) => {
      if (!active) return;
      // The family calendar the host copies into for a calendar shared with children (C.3): the open profile's own session, and not while edits are held.
      made = new CommunityHost({ db, profileId: id, role, keys: sessionKeys(id), port: communityPort(id) });
      community = made;
      void made.open();
    });
    return () => { active = false; made?.close(); community = null; };
  });
  // Calendars shared with children: copies are made from what the last complete read kept, once the family calendar is open and edits are not held (C.3). Idempotent, so a changed snapshot or a released hold is
  // all it needs; the host decides what, if anything, is left to do.
  $effect(() => {
    const host = community, snap = live.value, held = editsHeld;
    if (host && snap) untrack(() => { void (held ? host.refreshPlans() : host.runShares()); });
  });
  $effect(() => { selectedPeople = startingPeople(viewing, viewer, profileRole === 'guardian'); });
  const access = $derived(live.value && shell.snap.session ? calendarAccess(live.value, shell.snap.session.fathom(), shell.snap.session.profile.id) : undefined);
  const view = $derived.by(() => {
    if (!live.value) return null;
    void copyLinks.version; // drawn again when the copy links arrive: a copy then spends its follow's allowance
    try { return calendarView(live.value, viewer, { ...route, tz: clock.tz, weekStartsOn: shell.weekStart, filters: { ...(selectedPeople ? { people: selectedPeople } : {}), types: selectedTypes } }, access); }
    catch { return null; }
  });
  const title = $derived(route.view === 'week' ? weekTitle(route.date, shell.weekStart) : new Intl.DateTimeFormat(getLocale(), route.view === 'month' ? { month: 'long', year: 'numeric', timeZone: 'UTC' } : { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(dateNumber(route.date)));
  const dayLabel = (date: string) => new Intl.DateTimeFormat(getLocale(), { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }).format(dateNumber(date));
  const dayNumber = (date: string) => String(Number(date.slice(8)));
  const weekdays = $derived(Array.from({ length:7 }, (_, i) => new Intl.DateTimeFormat(getLocale(), { weekday:'short', timeZone:'UTC' }).format(dateNumber('2026-10-18') + ((shell.weekStart + i) % 7) * 86400000)));
  // Named calendars (spec 09 §14): a layer each, shown by default. Hiding only drops their rows from what is drawn here; `view` itself, and with it the export and the reminders, still holds every event.
  const calendars = $derived(live.value && shell.snap.session ? namedCalendars(live.value, viewer, access) : []);
  let hidden = $state.raw<ReadonlySet<string>>(new Set());
  let layerFailed = $state(false);
  let layerLoad = $state<'loading' | 'ready' | 'failed'>('loading');
  let layerRetry = $state(0);
  const waitingForLayers = $derived(calendars.length > 0 && layerLoad !== 'ready');
  // A missing read must not show hidden events or allow an unexplained export.
  const displayHidden = $derived(waitingForLayers ? new Set(calendars.map((c) => c.id)) : hidden);
  const omissions = $derived(view && !waitingForLayers ? exportOmissions(view, exportLeftOut, hidden) : null);
  let layerRevision = 0;
  const exportingHidden = $derived(view?.events.some((row) => row.calendar && hidden.has(row.calendar.id)) ?? false);
  $effect(() => {
    const db = shell.db, id = profileId;
    void layerRetry;
    const revision = ++layerRevision;
    layerLoad = 'loading';
    hidden = new Set();
    layerFailed = false;
    if (!db || !id) return;
    void hiddenCalendars(db, id).then((set) => {
      if (revision !== layerRevision) return;
      hidden = set;
      layerLoad = 'ready';
    }, () => {
      if (revision === layerRevision) layerLoad = 'failed';
    });
    return () => { layerRevision++; };
  });
  async function toggleCalendar(calendar: string, shown: boolean): Promise<void> {
    const db = shell.db, id = profileId;
    if (!db || !id) return;
    const revision = ++layerRevision;
    const before = hidden;
    layerFailed = false;
    hidden = new Set(shown ? [...hidden].filter((c) => c !== calendar) : [...hidden, calendar]);
    try {
      const saved = await setCalendarShown(db, id, calendar, shown);
      if (revision === layerRevision) hidden = saved;
    } catch {
      if (id !== profileId || db !== shell.db) return;
      layerFailed = true;
      const saved = await hiddenCalendars(db, id).catch(() => before);
      if (revision === layerRevision) hidden = saved;
    }
  }
  const shownRows = (day: CalendarDay) => withoutHidden(day.rows, displayHidden);
  const layer = $derived(community && view ? community.layer(view.range, clock.tz) : { rows: [], tooLong: [] });
  const layerRows = $derived(layer.rows);
  const layerOn = (date: string) => layerRows.filter((row) => row.date <= date && row.endDate >= date);
  const days = $derived(view ? route.view === 'agenda' ? view.days.filter((day) => shownRows(day).length > 0 || layerOn(day.date).length > 0) : view.days : []);
  const only = $derived(shell.snap.profile?.role === 'adult' ? null : shownOnly(people, selectedPeople));
  const togglePerson = (id: string) => { const current = selectedPeople ?? people.map((p) => p.pubkey); selectedPeople = current.includes(id) ? current.filter((p) => p !== id) : [...current, id]; };
  const toggleType = (kind: CalendarRowType) => { selectedTypes = selectedTypes.includes(kind) ? selectedTypes.filter((v) => v !== kind) : [...selectedTypes, kind]; };

  async function download(): Promise<void> {
    if (!view || waitingForLayers || exporting) return;
    exporting = true;
    exportFailed = null;
    exportLeftOut = [];
    try {
      exportLeftOut = await saveCalendarView(window, view.exportView, route.date);
    } catch (e) { exportFailed = fileProblem(e, 'calendar.exportFailed'); }
    finally { exporting = false; }
  }
</script>

<svelte:head><title>{t('nav.calendar')}</title></svelte:head>

<div class="calendar-screen">
  <header class="calendar-header">
    <h1 tabindex="-1" use:focusOnMount>{t('nav.calendar')}</h1>
    <div class="actions">
      {#if guardian && !shell.editsHeld}{#if mayCreate}<a class="button primary" href={`/calendar/new?date=${route.date}&from=${from}`}>{t('calendar.newEvent')}</a><a class="button" href={`/calendar/new?capture=1&from=${from}`}>{t('capture.action')}</a>{:else}<p role="note">{t('calendar.audience.managerCreates')}</p>{/if}{/if}
      <button type="button" onclick={download} aria-describedby={exportingHidden ? 'export-hidden' : undefined} aria-busy={exporting} disabled={view === null || waitingForLayers || exporting}>{t('calendar.export')}</button>
    </div>
  </header>
  {#if exportFailed}<p role="alert">{t(exportFailed)}</p>{/if}
  {#if omissions}
    {#each omissions.titles as title, i (i)}<p class="export-report" role="status">{t('calendar.exportLeftOut', { title })}</p>{/each}
    {#if omissions.unnamed}<p class="export-report" role="status">{t('calendar.exportLeftOutUnnamed')}</p>{/if}
  {/if}
  {#if exportingHidden}<p id="export-hidden" role="note">{t('calendar.exportHidden')}</p>{/if}

  {#if !shell.editsHeld && familyHost.audiencePending?.owner === viewer}
    <aside class="draft">
      <p>{t('calendar.audience.unfinished')}</p>
      <button type="button" onclick={() => { stopFailed = false; stopTier = familyHost.audiencePending?.tierId ?? null; }}>{t('calendar.audience.stop')}</button>
      {#if stopFailed}<p role="alert">{t('calendar.audience.stopFailed')}</p>{/if}
    </aside>
  {/if}
  {#if draftLoadFailed}<p role="alert">{t('drafts.loadFailed')}</p>{/if}
  {#if discardFailed}<p role="alert">{t('drafts.discardFailed')}</p>{/if}
  {#each drafts as draft (draft.id)}
    <aside class="draft">
      <p>{t('calendar.draft.resume')}</p>
      {#if draftTitle(draft)}<p class="draft-title" id={`draft-${draft.id}`}>{draftTitle(draft)}</p>{/if}
      <div class="actions">
        <a href={calendarDraftHref(draft, calendarHref(route.view, route.date))} aria-describedby={draftTitle(draft) ? `draft-${draft.id}` : undefined}>{t('calendar.draft.continue')}</a>
        <button type="button" aria-describedby={draftTitle(draft) ? `draft-${draft.id}` : undefined} onclick={() => (discarding = draft)}>{t('calendar.draft.discard')}</button>
      </div>
    </aside>
  {/each}
  <nav class="views" aria-label={t('calendar.chooseView')}>
    {#each CALENDAR_VIEWS as mode}<a href={calendarHref(mode, route.date)} aria-current={route.view === mode ? 'page' : undefined}>{t(`calendar.view.${mode}` as MessageId)}</a>{/each}
  </nav>
  <div class="period">
    <div class="actions">
      {#if previous}<a class="button" aria-label={t('calendar.previous')} href={calendarHref(route.view, previous)}>←</a>{/if}
      <a class="button" href={calendarHref(route.view, today)}>{t('calendar.today')}</a>
      {#if next}<a class="button" aria-label={t('calendar.next')} href={calendarHref(route.view, next)}>→</a>{/if}
    </div>
    <h2 aria-live="polite">{title}</h2>
    <label for="calendar-date" class="visually-hidden">{t('calendar.goToDate')}</label>
    <input id="calendar-date" type="date" value={route.date} onchange={(e) => { if (e.currentTarget.value) void goto(calendarHref(route.view, e.currentTarget.value)); }} />
  </div>

  <details class="filters">
    <summary>{only === null ? t('calendar.filters') : only.length ? t('calendar.filtersOnly', { names: personNames(only) }) : t('calendar.filtersNobody')}</summary>
    {#if shell.snap.profile?.role !== 'adult'}<fieldset><legend>{t('calendar.people')}</legend>
      <button type="button" onclick={() => (selectedPeople = null)}>{t('calendar.allPeople')}</button>
      {#each people as person (person.pubkey)}<label data-colour={person.colour}><input type="checkbox" checked={selectedPeople === null || selectedPeople.includes(person.pubkey)} onchange={() => togglePerson(person.pubkey)} /><PersonCounter colour={person.colour} />{person.name}</label>{/each}
    </fieldset>
    {/if}
    <fieldset><legend>{t('calendar.items')}</legend>{#each rowTypes as kind}<label><input type="checkbox" checked={selectedTypes.includes(kind as CalendarRowType)} onchange={() => toggleType(kind as CalendarRowType)} />{kind === 'event' ? t('calendar.events') : kind === 'deadline' ? t('calendar.deadlines') : t('entry.calendarMarkers')}</label>{/each}</fieldset>
  </details>

  {#if layerFailed}<p role="alert">{t('errors.saveFailed')}</p>{/if}
  {#if waitingForLayers}
    {#if layerLoad === 'failed'}
      <p role="alert">{t('calendar.named.loadFailed')}</p>
      <button type="button" onclick={() => layerRetry++}>{t('common.retry')}</button>
    {:else}
      <p role="status">{t('common.loading')}</p>
    {/if}
  {:else if calendars.length > 0}
    {#await import('./CalendarLayers.svelte') then layers}
      <layers.default {calendars} {hidden} manage={guardian} ontoggle={(id, shown) => void toggleCalendar(id, shown)} />
    {:catch}
      <PartFailed />
    {/await}
  {/if}
  {#snippet communityControls()}
    {#if community}{@const host = community}{#await import('./community/CommunityLayerControls.svelte') then controls}<controls.default {host} />{:catch}<PartFailed />{/await}{/if}
  {/snippet}
  {#if community?.follows.length}{@render communityControls()}{/if}
  {#if view === null}
    <p role="status">{live.value ? t('calendar.unavailable') : t('common.loading')}</p>
  {:else}
    {#if view.issues.length > 0}<p role="status">{t('calendar.someUnavailable')}</p>{/if}
    {#each withoutHidden(view.cutShort, displayHidden) as series (`${series.owner}:${series.id}`)}<p role="note">{t('calendar.lastDatesHidden', { title: series.summary })}</p>{/each}
    {#each layer.tooLong as series (series.key)}<p role="note">{t(series.long ? 'calendar.longDatesHidden' : 'calendar.lastDatesHidden', { title: series.summary })}</p>{/each}
    {#if !waitingForLayers && withoutHidden(view.rows, hidden).length === 0 && layerRows.length === 0}<p class="empty" role="status">{t('calendar.empty')}</p>{/if}
    <div class:grid-scroll={route.view === 'month' || route.view === 'week'}>
    {#if route.view === 'month' || route.view === 'week'}<div class="weekdays" aria-hidden="true">{#each weekdays as day}<span>{day}</span>{/each}</div>{/if}
    <ol class="days" class:month={route.view === 'month'} class:week={route.view === 'week'} class:agenda={route.view === 'agenda'}>
      {#each days as day (day.date)}
        {@const capped = route.view === 'month' ? capRows(shownRows(day), layerOn(day.date)) : null}
        <li class="day" class:outside={!day.inPeriod} class:today={day.date === today}>
          <h3><a href={calendarHref('day', day.date)} aria-label={dayLabel(day.date)} aria-current={day.date === today ? 'date' : undefined}><time datetime={day.date}>{route.view === 'month' || route.view === 'week' ? dayNumber(day.date) : dayLabel(day.date)}</time></a></h3>
          <ul class="rows">{#each capped?.rows ?? shownRows(day) as row (row.key)}<CalendarRowItem {row} ownerName={people.find((p) => row.kind !== 'event' && p.pubkey === row.owner)?.name} back={calendarHref(route.view, route.date)} deadlineTo={row.kind === 'deadline' && live.value ? deadlineLink(live.value, viewer, row, clock, shell.weekStart, calendarHref(route.view, route.date)) : undefined} />{/each}{#each capped?.layer ?? layerOn(day.date) as row (row.key)}<CommunityRowItem {row} back={calendarHref(route.view, route.date)} />{/each}{#if capped?.more}<li><a class="more" href={calendarHref('day', day.date)} aria-label={t('calendar.moreOn', { count: String(capped.more), date: dayLabel(day.date) })}>{t('calendar.more', { count: String(capped.more) })}</a></li>{/if}</ul>
        </li>
      {/each}
    </ol>
    </div>
  {/if}
  {#if !community?.follows.length}{@render communityControls()}{/if}
</div>
{#if stopTier}<ConfirmDialog message={t('calendar.audience.confirmStop')} confirmLabel={t('calendar.audience.stop')} onconfirm={() => void stopSharingSetup()} oncancel={() => (stopTier = null)} />{/if}
{#if discarding}<ConfirmDialog message={t('calendar.draft.discard')} note={draftTitle(discarding)} confirmLabel={t('calendar.discard')} onconfirm={() => void discardDraft()} oncancel={() => (discarding = null)} />{/if}

<style>
  .export-report { overflow-wrap:anywhere; }
  .draft-title { overflow-wrap:anywhere; font-weight:600; }
  .draft { border:1px solid var(--border); padding:.75rem; border-radius:var(--radius); margin-block:1rem; }
  .calendar-screen { max-width:90rem; }
  .calendar-header, .actions, .period, .views { display:flex; align-items:center; flex-wrap:wrap; gap:.6rem; }
  .calendar-header { justify-content:space-between; }
  .calendar-header h1 { margin-block:.5rem 1rem; }
  .views { margin-block:1rem; }
  .views a { padding:.6rem .9rem; border:1px solid var(--border); border-radius:var(--radius); color:var(--text); text-decoration:none; }
  .views a[aria-current='page'] { background:var(--accent); color:var(--on-accent); }
  .period { justify-content:space-between; margin-block:1rem; }
  .period h2 { margin:.25rem; font-size:1.3rem; }
  .button { display:inline-flex; align-items:center; justify-content:center; min-height:var(--target); padding:.5rem .8rem; border:1px solid var(--border); border-radius:var(--radius); text-decoration:none; color:var(--text); }
  .button.primary { color:var(--on-accent); background:var(--accent); }
  .filters { border:1px solid var(--border); border-radius:var(--radius); padding:.75rem; margin-block:1rem; }
  .filters summary { cursor:pointer; font-weight:600; min-height:var(--target); align-content:center; }
  fieldset { display:flex; flex-wrap:wrap; gap:.5rem 1rem; margin-top:.75rem; border:1px solid var(--border); border-radius:var(--radius); }
  fieldset label { display:flex; align-items:center; gap:.4rem; min-height:var(--target); }
  .weekdays { display:grid; grid-template-columns:repeat(7,minmax(0,1fr)); gap:1px; text-align:center; font-size:.85rem; }
  .days, .rows { list-style:none; margin:0; padding:0; }
  .days.month, .days.week { display:grid; grid-template-columns:repeat(7,minmax(0,1fr)); gap:1px; border:1px solid var(--border); background:var(--border); }
  .day { min-width:0; padding:.4rem; background:var(--surface); }
  .day h3 { margin:0 0 .4rem; font-size:1rem; }
  .day h3 a { display:inline-flex; align-items:center; justify-content:center; min-width:var(--target); min-height:var(--target); color:var(--text); border-radius:999px; }
  .day.today h3 a { background:var(--accent); color:var(--on-accent); }
  .month .day { min-height:8rem; }
  .days:not(.month, .week) .day h3 a { padding-inline:.75rem; }
  .outside { background:var(--surface-2); }
  .month :global(.row-title) { display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2; line-clamp:2; overflow:hidden; }
  .more { display:flex; align-items:center; min-height:var(--target); padding-inline:.5rem; color:var(--text); }
  .rows { display:grid; gap:.35rem; }
  .agenda .day { margin-bottom:1rem; border:1px solid var(--border); border-radius:var(--radius); padding:.75rem; }
  .empty { padding:1rem; background:var(--surface-2); border-radius:var(--radius); }
  input[type='date'] { color:var(--text); background:var(--surface); border:1px solid var(--border); border-radius:var(--radius); padding:.5rem; }
  h1:focus { outline:none; }
  /* Positioned, so the hidden names in the marks scroll with the grid instead of widening the page. */
  .grid-scroll { position:relative; overflow-x:auto; }
  @media (max-width:40rem) {
    .calendar-header h1 { margin:0; }
    .calendar-header .actions > :is(a, button) { padding-inline:.45rem; line-height:1.2; }
    .calendar-header .actions, .period, .period .actions { gap:.375rem; }
    .views, .period, .filters { margin-block:.625rem; }
    .views { gap:.25rem; }
    .views a { flex:1 0 auto; padding:.5rem .375rem; min-height:var(--target); text-align:center; align-content:center; }
    .period h2 { flex-basis:100%; order:-1; font-size:1.125rem; }
    .period .button { padding-inline:.5rem; }
    .period input { min-width:0; max-width:100%; min-height:var(--target); }
    .filters { padding:0 .625rem; }
    .filters[open] { padding-bottom:.625rem; }
    .empty { margin-block:.625rem; padding:.75rem; }
    .days.month, .days.week, .weekdays { min-width:42rem; }
  }
</style>
