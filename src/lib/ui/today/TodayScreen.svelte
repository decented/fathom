<script lang="ts">
  import PartFailed from '../shell/PartFailed.svelte';
  import { dateIn, habits, localParts, projects, syncPanel, today } from '$lib/views';
  import { liveSnapshot } from '../log/live.svelte';
  import { copyLinks } from '../calendar/copy-links.svelte';
  import { clockLabel, dayHeading, longDate } from '../log/format';
  import { createPlanActions } from '../plan/actions.svelte';
  import { liveClock } from '../plan/clock.svelte';
  import { deadlineText } from '../plan/format';
  import '../plan/plan.css';
  import HabitCard from '../plan/HabitCard.svelte';
  import TodoItem from '../plan/TodoItem.svelte';
  import GoneForms from '../plan/GoneForms.svelte';
  import UndoToast from '../plan/UndoToast.svelte';
  import { FAMILY_VIEW } from '../shell/controller';
  import { BACKUP_HREF, SYNC_PANEL_HREF } from '../shell/nav';
  import { part } from '../shell/lazy-part.svelte';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import { exportReminderDue } from './export-reminder';
  import { backupStatus } from './backup-status.svelte';
  import { everythingSaved } from './child-saved';
  import { calendarView } from '../../views/calendar';
  import { calendarAccess } from '../../app/audience-access';
  import { dayPlan } from '../../views/today';
  import DayRuler from './DayRuler.svelte';
  import { personNames } from '../person-names';
  import CalendarRowItem from '../calendar/CalendarRowItem.svelte';
  import { onlyMine } from '../calendar/marks';
  import { calendarHref } from '../calendar/navigation';
  import { hiddenParts, type TodayPart } from './parts';
  import { waitsHere } from '../shell/waits-here';

  // Today (spec 15 §1-§2): start a log entry; the to-dos due or overdue; the active projects; the sync state, which in storage mode 1 is "on this
  // device only" with the last export and what is not yet confirmed (05 §1); and the export reminder. Calm by design: no totals, no alarm
  // colours. The habits in use show today's tick and the run still going (08 §7), never a day missed. Derived when the snapshot or the minute changes, never per keystroke.
  const live = liveSnapshot();
  const waits = $derived(waitsHere(live.value));
  const actions = createPlanActions();
  const ticking = liveClock();
  const clock = $derived(ticking.value);
  const profile = $derived(shell.snap.profile);
  const viewer = $derived(profile?.person ?? '');
  // Spec 15 §1: Today has no Family view; the switcher offers the viewer and, for a guardian, each child.
  const viewing = $derived(shell.snap.viewing === null || shell.snap.viewing === FAMILY_VIEW ? viewer : shell.snap.viewing);
  const own = $derived(viewing === viewer);
  const who = $derived(shell.snap.people.find((m) => m.pubkey === viewing));
  const readOnly = $derived(shell.editsHeld);

  const view = $derived(live.value ? today(live.value, viewing, clock, viewer) : null);
  const allProjects = $derived(live.value ? projects(live.value, viewing, viewer, clock.tz) : []);
  const panel = $derived(live.value && profile ? syncPanel(live.value, profile.device, clock.nowSec, null) : null);
  const dueRows = $derived(view ? [...view.overdue, ...view.dueToday] : []);
  const habitRows = $derived(live.value ? habits(live.value, viewing, clock, viewer, shell.weekStart).active : []);
  // Always there for the person themselves, and for a guardian looking at a child (who can set one), so it can be found before the first habit exists (08 §7).
  // Only the person's own Today is theirs to arrange: a guardian looking at a child sees every part.
  const hidden = $derived(own && live.value ? hiddenParts(live.value, viewer) : new Set<string>());
  const shows = (part: TodayPart): boolean => !hidden.has(part);
  const showHabits = $derived(shows('habits') && (habitRows.length > 0 || own || (profile?.role === 'guardian' && who?.role === 'child')));
  const calendar = $derived.by(() => {
    const snap = live.value;
    const session = shell.snap.session;
    void copyLinks.version; // drawn again when the copy links arrive: a copy then spends its follow's allowance
    if (!snap || !session || session.closed) return null;
    try {
      return calendarView(snap, viewer, { view: 'day', date: dateIn(clock.nowSec, clock.tz), tz: clock.tz,
        filters: { types: ['event'] },
      }, calendarAccess(snap, session.fathom(), session.profile.id));
    } catch { return null; }
  });

  const plan = $derived(dayPlan(calendar?.events ?? [], viewing, clock.nowSec));
  const unmarked = $derived(onlyMine([...plan.stillToCome, ...plan.soFar], viewer));
  const guardians = $derived(personNames(live.value?.ledger.record.guardians ?? []));

  const child = $derived(profile?.role === 'child');
  const allSaved = $derived(child && panel !== null && everythingSaved(panel, shell.snap.sessionState));
  const backup = backupStatus();
  const saved = $derived(backup.saved);
  // Every state and commit replaces `shell.snap`: the effect follows the session and the profile's id, which change far less often.
  const openSession = $derived(shell.snap.session);
  const profileId = $derived(profile?.id);
  $effect(() => {
    const id = profileId;
    if (!id) return;
    // Rebuild the device-local links used for the calendar copy allowance when the session changes.
    void openSession;
    void import('../../app/communities').then(({ readCommunities }) => readCommunities(shell, id)).catch(() => undefined);
  });
  const reminder = $derived(
    own && saved !== null && panel !== null && view !== null && profile !== null
      ? exportReminderDue({ ...saved, nowSec: clock.nowSec, firstEntryAt: view.firstEntryAt, mode: panel.storageMode, role: profile.role })
      : false,
  );

  let heading = $state<HTMLHeadingElement>();
  let syncHeading = $state<HTMLHeadingElement>();

  async function answer(action: 'off' | { later: number }): Promise<void> {
    // Only move focus when the answer succeeded and the buttons have gone away.
    if (await backup.change(action)) queueMicrotask(() => (backup.loadFailed ? syncHeading : heading)?.focus());
  }
</script>

<svelte:head><title>{t('nav.today')}</title></svelte:head>

<div class="today columns">
  <header class="day-head">
    <h1 tabindex="-1" bind:this={heading}>{own || !who ? t('nav.today') : t('today.titleFor', { name: who.name })}</h1>
    {#if shell.snap.viewing === FAMILY_VIEW}<p>{t('family.ownOnly')}</p>{/if}
    {#if view}
      <h2 class="date">{dayHeading(view.date)}</h2>
      {#if calendar && !calendar.issues.length}
        <DayRuler events={plan.events} written={view.writtenToday} {clock} date={view.date} name={!own ? who?.name : undefined} />
      {/if}
    {/if}
  </header>

  <section class="slip paper" aria-labelledby="slip-h">
    <h2 id="slip-h">{t('log.name')}</h2>
    {#if own && !readOnly}
      <a class="write" href="/log/new">{t('log.write')}</a>
      <div class="secondary"><a href="/log/new?guided=1">{t('log.guided')}</a><a href="/log/new?voice=1">{t('log.voice')}</a></div>
    {/if}
    {#if own && !readOnly}{#await part(import('../log/UnfinishedLine.svelte')) then line}{#if line}<line.default />{/if}{/await}{/if}
    {#if view?.latestEntry}
      {@const entry = view.latestEntry}
      {@const instant = new Date(entry.createdAt * 1000)}
      {@const when = Number.isFinite(instant.getTime()) ? localParts(entry.createdAt, clock.tz) : null}
      <a class="latest" href={`/log/${entry.id}?owner=${viewing}`}>
        {#if when}<time datetime={instant.toISOString()}>{when.date === view.date ? '' : longDate(when.date)} {clockLabel(when.time)}</time>{/if}
        <span>{entry.line || t('entry.untitled')}</span>
      </a>
    {/if}
    {#if profile?.role === 'child' && guardians}
      <p>{t('writing.childReaders', { guardians })}</p>
    {:else if own && live.value && view?.latestEntry}
      {#await import('../log/WritingReaders.svelte') then readers}
        <readers.default snap={live.value} owner={viewer} child={false} savedId={view.latestEntry.id} />
      {:catch}
        <PartFailed />
      {/await}
    {/if}
    {#if !own && who?.role === 'child' && profile?.role === 'guardian' && view?.latestEntry}
      <p>{t('family.childWrote', { child: who.name })}</p>
    {/if}
    <a href="/log">{t('entry.all')}</a>
  </section>

  {#if !view || !panel}<p role="status">{t('common.loading')}</p>
  {:else}
    <div class="plans">
      {#if shows('plan') && live.value && (own || who?.role === 'child')}
        {#await import('./DayPlanSection.svelte') then day}
          {#key viewing}<day.default snap={live.value} owner={viewing} {viewer} {clock} {readOnly} events={plan.events} {actions} />{/key}
        {:catch}
          <PartFailed />
        {/await}
      {/if}
      {#if showHabits}
        <section class="habits" aria-labelledby="habits-h">
          <h2 id="habits-h">{t('habits.title')}</h2>
          {#if actions.error && actions.itemEdits === 0}<p class="plan-error" role="alert">{actions.error}</p>{/if}
          {#if habitRows.length > 0}
            <ul>
              {#each habitRows as row (row.id)}<HabitCard {row} {actions} {clock} {readOnly} compact />{/each}
            </ul>
            <a href="/plan/habits">{t('habits.all')}</a>
          {:else}
            <p class="empty">{own ? t('habits.todayEmpty') : waits ? t('waits.nothingHere') : t('habits.empty')}</p>
            <a href="/plan/habits">{readOnly ? t('habits.all') : t('habits.addFirst')}</a>
          {/if}
        </section>
      {/if}
      {#if shows('events')}
      <section aria-labelledby="events-h">
        <h2 id="events-h">{t('today.stillToCome')}</h2>
        {#if !calendar}<p role="status">{t('calendar.unavailable')}</p>
        {:else if calendar.issues.length > 0}<p role="status">{t('calendar.someUnavailable')}</p>{/if}
        {#each calendar?.cutShort ?? [] as series (`${series.owner}:${series.id}`)}<p role="note">{t('calendar.lastDatesHidden', { title: series.summary })}</p>{/each}
        {#if plan.stillToCome.length}
          <ul class="upcoming">{#each plan.stillToCome as row (row.key)}<CalendarRowItem {row} {unmarked} />{/each}</ul>
        {:else if calendar && !calendar.issues.length}
          <p>{!plan.events.length && own && profile?.role === 'guardian' ? t('today.emptyOwn') : t('today.emptyPlans')}</p>
        {/if}
      </section>
      {#if plan.soFar.length}
        <section class="so-far" aria-labelledby="so-far-h">
          <h2 id="so-far-h">{t('today.soFar')}</h2>
          <ul>{#each plan.soFar as row (row.key)}<CalendarRowItem {row} {unmarked} />{/each}</ul>
        </section>
      {/if}
      <a href={calendarHref('day', view.date)}>{t('nav.calendar')}</a>
      {/if}
    </div>
    <div class="tasks">
      <!-- Beside the to-dos as well, so a failed tick is seen on a phone; the alert under Habits is the one announced. -->
      {#if actions.error && actions.itemEdits === 0}<p class="plan-error" role={showHabits ? undefined : 'alert'}>{actions.error}</p>{/if}
      {#if shows('todos')}
      <section aria-labelledby="due-h">
        <h2 id="due-h">{t('plan.todos')}</h2>
        {#if dueRows.length === 0}
          <p class="empty">{t('today.nothingDue')}</p>
        {:else}
          <ul>
            {#each dueRows as row (row.id)}<TodoItem {row} {actions} {clock} projects={allProjects} {readOnly} />{/each}
          </ul>
        {/if}
        {#if live.value}<GoneForms snap={live.value} {actions} {clock} projects={allProjects} {readOnly} />{/if}
        <a href="/plan">{t('today.allTodos')}</a>
      </section>
      {/if}

      {#if shows('projects')}
      <section aria-labelledby="projects-h">
        <h2 id="projects-h">{t('plan.projects')}</h2>
        {#if view.activeProjects.length === 0}
          <p class="empty">{waits ? t('waits.nothingHere') : t('plan.emptyProjects')}</p>
        {:else}
          <ul>
            {#each view.activeProjects as p (p.id)}
              <li>
                <a class="card" href={`/plan/project/${p.id}`}>
                  <span class="title">{p.title}</span>
                  {#if p.deadline.kind !== 'none'}<span class="meta">{deadlineText(p.deadline, clock.tz)}</span>{/if}
                </a>
              </li>
            {/each}
          </ul>
        {/if}
        <a href="/plan">{t('today.allProjects')}</a>
      </section>
      {/if}
    </div>
    <footer>
      {#if reminder}
        <aside class="reminder" aria-labelledby="export-h">
          <h2 id="export-h">{t('today.exportTitle')}</h2>
          <p>{t(panel.storageMode !== 1 ? 'today.exportSynced' : profile?.role === 'adult' ? 'solo.exportBody' : 'today.exportBody')}</p>
          <div class="plan-actions">
            <a class="button primary plan-link-button" href={BACKUP_HREF}>{t('backup.exportNow')}</a>
            <button type="button" aria-disabled={backup.choice === 'saving'} onclick={() => void answer({ later: clock.nowSec })}>{t(panel.storageMode === 1 ? 'today.exportLater' : 'today.exportNextMonth')}</button>
            <button type="button" aria-disabled={backup.choice === 'saving'} onclick={() => void answer('off')}>{t('today.exportOff')}</button>
          </div>
          {#if backup.choice === 'failed'}<p role="alert">{t('backup.reminderFailed')}</p>{/if}
        </aside>
      {/if}

      {#if allSaved}
        <p class="sync">{t('today.allSaved')}</p>
      {:else}
      <section class="sync" aria-labelledby="sync-h">
        <h2 id="sync-h" tabindex="-1" bind:this={syncHeading}>{t('sync.title')}</h2>
        <ul>
          {#if panel.storageMode === 1}
            <li>{t('today.syncMode1')}</li>
          {:else if panel.storageMode === 3}
            <li>{t(profile?.role === 'adult' ? 'solo.storage.backendUnavailable' : 'storage.backendUnavailable')}</li>
          {/if}
          {#if !child && backup.loadFailed}
            <li>
              <span role="alert">{t('backup.historyFailed')}</span>
              <button type="button" onclick={() => { syncHeading?.focus(); void backup.refresh(); }}>{t('common.retry')}</button>
            </li>
          {:else if !child && saved}
            <li>{saved.lastExportAt !== null ? t('backup.lastExport', { date: longDate(dateIn(saved.lastExportAt, clock.tz)) }) : t('backup.never')}</li>
          {/if}
          <li>{panel.unconfirmed === 0 ? t('today.allConfirmed') : t('today.unconfirmed', { count: panel.unconfirmed })}</li>
          {#if panel.storageMode === 2}<li>{t('today.checkUploads')}</li>{/if}
        </ul>
        {#if !child}<a href={SYNC_PANEL_HREF}>{t('today.syncDetails')}</a>{/if}
      </section>
      {/if}
      {#if own}<a href="/settings/me#today-parts">{t('today.choose')}</a>{/if}
      {#if own && profile?.role === 'guardian' && live.value}
        {#await import('./FamilyPanel.svelte') then family}
          <family.default record={live.value.ledger.record} events={calendar?.events ?? []} {clock} />
        {:catch}
          <PartFailed />
        {/await}
      {/if}
    </footer>
  {/if}
  <UndoToast {actions} />
</div>

<style>
  .today {
    display: grid;
    gap: 1.2rem 2rem;
    max-width: 75rem;
    margin-inline: auto;
    color: var(--table-ink);
    overflow-wrap: anywhere;
  }
  .today > *, section { min-width: 0; }
  h1 { font-size: 1.1rem; margin: 0; }
  h2 { font-weight: 750; }
  .date { font: 800 clamp(2.1rem, 5vw, 3.5rem)/1.05 var(--display); margin: .1em 0 .3em; }
  /* Keep long weekday and month names together on a narrow screen with enlarged text. */
  @container today-page (max-width: 14rem) {
    .date { font-size: 1.4rem; }
  }
  .slip { align-self: start; padding: 1rem 1.25rem; box-shadow: 0 .25rem 0 rgb(0 0 0 / .25); }
  .slip h2 { font-size: 1.75rem; }
  a { display: inline-flex; align-items: center; min-height: var(--target); color: inherit; }
  .write { width: 100%; justify-content: center; background: var(--paper-ink); color: var(--paper); font-weight: 700; padding: .65rem; border-radius: var(--cut); }
  .secondary { display: flex; flex-wrap: wrap; gap: 0 1rem; }
  .latest { display: grid; border-top: 1px solid var(--paper-edge); padding-block: .5rem; }
  .latest time, .sync { font-size: .9rem; }
  .latest span { display: -webkit-box; line-clamp: 2; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  ul { list-style: none; margin: 0; padding: 0; }
  .plans section, .tasks section { border-top: 2px solid var(--table-edge); padding-top: .75rem; margin-bottom: 1rem; }
  .plans :global(.calendar-row > a), .card {
    color: inherit; background: transparent; border-bottom: 1px solid var(--table-edge);
    border-radius: 0; width: 100%; padding: .55rem 0; text-decoration: none;
  }
  .plans :global(.when), .plans :global(.until) { color: inherit; }
  .plans :global(.row-title) { font-weight: 700; }
  .upcoming :global(li:first-child .row-title) { font: 750 1.8rem/1.1 var(--display); }
  .card { display: grid; gap: .15em; }
  .card:hover .title { text-decoration: underline; }
  .title { font-weight: 700; }
  .meta { font-size: .9rem; }
  .so-far :global(.row-title) { font-weight: 500; }
  .tasks :global(.todo:not(:has(form))) {
    background: transparent; border: 0; border-bottom: 1px solid var(--table-edge);
    border-radius: 0; color: inherit; padding-inline: 0;
  }
  .tasks :global(.todo .meta), .tasks :global(.todo .notes) { color: inherit; }
  .tasks :global(.todo .overdue) { background: none; color: inherit; border-color: currentColor; }
  .tasks :global(.todo:has(form)) { color: var(--text); }
  .habits :global(.habit) {
    background: transparent; border: 0; border-bottom: 1px solid var(--table-edge);
    border-radius: 0; color: inherit; padding-inline: 0;
  }
  .habits :global(.habit .meta), .habits :global(.habit .run), .habits :global(.habit .tick) { color: inherit; }
  footer { border-top: 1px solid var(--table-edge); padding-top: .85rem; }
  .reminder { color: var(--text); background: var(--surface); border-radius: var(--cut); padding: 1rem; margin-bottom: 1rem; }
  @media (min-width: 56rem) {
    @container today-page (min-width: 32rem) {
      .today {
        grid-template-columns: minmax(0, 1.35fr) minmax(0, 1fr);
        grid-template-areas: 'head slip' 'plans tasks' 'footer footer';
        align-items: start;
      }
      .day-head { grid-area: head; }
      .slip { grid-area: slip; }
      .plans { grid-area: plans; }
      .tasks { grid-area: tasks; }
      footer { grid-area: footer; }
    }
  }
</style>
