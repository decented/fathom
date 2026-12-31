<script lang="ts">
  import { notInFamily } from '../profile/openable-profiles';
  import PartFailed from '../shell/PartFailed.svelte';
  import { onDestroy, tick } from 'svelte';
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import { calendarAccess } from '../../app/audience-access';
  import { canCreateCalendarEvents, readyCalendarAudiences } from '../../app/calendar-audience';
  import { cryptoRng, HEX32, HEX64, itemKey, newId, type SaveRequest, type Snapshot } from '../../core';
  import type { SaveManyOptions } from '../../core/session';
  import { isCalendarDate, splitSeries, type CalendarEvent } from '../../core/calendar';
  import { calendarEventDetail, namedCalendars } from '../../views/calendar';
  import { dateIn } from '../../views';
  import type { ProfileSession } from '../../app/runtime';
  import { familyHost } from '../settings/family-host.svelte';
  import { shell } from '../shell/shell.svelte';
  import { liveSnapshot } from '../log/live.svelte';
  import { problemWords, saveProblem, type SaveProblem } from '../log/errors';
  import { deviceClock } from '../plan/browser';
  import ConfirmDialog from '../log/ConfirmDialog.svelte';
  import DraftWarning from '../log/DraftWarning.svelte';
  import { focusOnMount } from '../setup/focus';
  import { t, type MessageId } from '../t';
  import CalendarFormFields from './CalendarFormFields.svelte';
  import { blankCalendarForm, calendarForm, formValues, type CalendarForm, withCaptured } from './form';
  import { createCalendarRequest, editCalendarRequest, eventSet, moveCalendarRequests, overrideCalendarRequest, splitSource, validCalendarValues } from './requests';
  import { audienceEdit } from './audience';
  import { audienceChildren, AudiencePress, eventLook, shownAtOpening } from '../share/audience';
  import { settleFocus } from '../plan/refocus';
  import { calendarOptions, chooseCalendar as chooseNamedCalendar } from './named';
  import { calendarDraftId, readCalendarDraft } from './draft';
  import { editingLine } from './editing-line';
  import { formFault, repeatFault } from './form-check';
  import type { RepeatAnswer } from './capture/repeat-offer';
  import { withZones } from './zone';
  import { rememberSave } from './save-receipt';
  import { calendarBackTarget, calendarDraftHref, calendarEventHref } from './navigation';
  import { copyNotShared, shareCapRefusal } from './share-caps';
  import { shareNameWarning } from './share-names';
  import { personNames } from '../person-names';
  import { todayLocal } from '../log/browser';

  import type { CaptureReview } from './capture/review';

  let { owner: ownerProp, eventId, capture, scope = 'series', recurrenceId }: { capture?: CaptureReview; owner?:string; eventId?:string; scope?:'series'|'occurrence'|'following'; recurrenceId?:string } = $props();
  const back = $derived(calendarBackTarget(page.url.searchParams));
  const live = liveSnapshot();
  const viewer = $derived(shell.snap.profile?.person ?? '');
  const owner = $derived(ownerProp ?? viewer);
  let repeatAnswer = $state<RepeatAnswer>(null);
  let previousEdit = $state<string | null>(null);
  let form = $state<CalendarForm | null>(null);
  // The question is about the date the post gave: on one that what it would set does not fit, the note takes its place.
  const misfit = $derived(!!capture?.repeatOffer && !!form && form.frequency === 'none' && repeatAnswer !== 'once' && isCalendarDate(form.startDate) && repeatFault({ ...form, ...capture.repeatOffer }) !== null);
  let original = $state.raw<CalendarForm | null>(null);
  let established = new Set<string>();
  let resumed = $state(false);
  let draftFailed = $state(false);
  const changed = $derived(!!form && !!original && JSON.stringify(form) !== JSON.stringify(original));
  let error = $state<MessageId | SaveProblem | null>(null);
  // Once Save has been pressed, what is still wrong with the form is said beside it until it is put right.
  let tried = $state(false);
  const fault = $derived(tried && form ? formFault(form, scope === 'occurrence') : null);
  let busy = $state(false), waiting = $state(false), confirmDiscard = $state(false);
  // Spec 09 B.7: the children's names a save into a shared calendar names; the guardian chooses Save anyway or Edit.
  let nameWarning = $state<string[] | null>(null);
  let started = false, alive = true, stopTracking = () => {};
  let session: ProfileSession | null = null;
  let id = '', draftId = '', nextId = '', originalTier = '';
  let base: NonNullable<SaveManyOptions['expectedItems']> = [];
  let related: NonNullable<SaveManyOptions['expectedRelatedItems']> = [];
  let previous: CalendarEvent | null = null;
  let originalChildren = $state.raw<readonly string[] | null>(null);
  let completed = false;
  let saveButton = $state<HTMLButtonElement>();
  // Who the form showed when it was opened. A save for anybody else asks first (08 §4 "The question").
  let told: readonly string[] = [];
  const consent = new AudiencePress(() => session?.snapshot() ?? null, (snap) => (form ? eventLook(snap, { viewer, owner, item: id, editing, scope, children: form.children, told }) : null));
  /** The snapshot this press of Save may go on with; null when the person went back to the form, which gets the keyboard's place back once it can be used again. */
  async function allowed(): Promise<Snapshot | null> {
    const snap = await consent.allows();
    if (!snap) wentBack = true;
    return snap;
  }
  let wentBack = $state(false);
  $effect(() => {
    if (!wentBack || busy) return;
    wentBack = false;
    settleFocus(null, [saveButton]);
  });
  const editing = $derived(eventId !== undefined);
  const people = $derived(shell.snap.people);
  const children = $derived(live.value?.ledger.record.children ?? []);
  // Named calendars (spec 09 §14): the event owner's, so another guardian editing it chooses among the calendars the event can be in.
  const calendars = $derived(live.value && shell.snap.session ? calendarOptions(namedCalendars(live.value, viewer, calendarAccess(live.value, shell.snap.session.fathom(), null)), owner) : []);
  // A copy of a followed calendar's event may go in a calendar shared by link (it is the family's view), but it is never published there: the form says so. The new half of a
  // "this and following" split of a copy is never published either (it carries `source`, `splitSource`), so it says so too.
  const copyLine = $derived(!!form && !!live.value && copyNotShared(live.value, owner, eventId ?? null, calendars.find((c) => c.id === form?.calendar)?.shared === true));
  const audienceEditable = $derived(owner === viewer && scope === 'series' && (!editing || originalChildren !== null));
  // Another guardian's event (Ruling 6): its owner's audience config is unreadable here, so the form names the owner instead of offering the children.
  const audienceOwner = $derived(owner === viewer ? null : people.find((person) => person.pubkey === owner)?.name ?? t('calendar.unknownPerson'));
  // A guardian who is not managing has no audience to reuse once joined, so cannot create an event in this version (09 §11); say so before they fill it in.
  const createsOnlyManager = $derived(!editing && live.value !== null && live.value !== undefined && live.value.ledger.record.guardians.some((g) => g.pubkey === viewer) && !canCreateCalendarEvents(live.value, viewer));
  const selectedAudience = (snap: Snapshot, selected: readonly string[]) => readyCalendarAudiences(snap, owner).find((a) => a.children.length === selected.length && a.children.every((c) => selected.includes(c)));
  const captureBase = (snap:Snapshot) => [...snap.model.items.values()].filter((m) => m.vaultOwner === owner && ((m.type === 'cal.event' && m.item === id) || (m.type === 'cal.override' && m.result.state?.fields.event_id === id))).map((m) => ({ vaultOwner:owner, item:m.item, type:m.type, factIds:m.result.state?.factIds ?? null }));

  async function initialise(s:ProfileSession, snap:Snapshot): Promise<void> {
    session = s;
    if (shell.editsHeld || !snap.ledger.record.guardians.some((g) => g.pubkey === viewer) || !HEX64.test(owner)) { error = 'calendar.noPermission'; return; }
    // spec 09 §3: a guardian who is not managing makes no new event in this version: no form is made, and no draft kept for one.
    if (!eventId && !canCreateCalendarEvents(snap, viewer)) return;
    id = eventId ?? newId(cryptoRng); nextId = newId(cryptoRng);
    if (!HEX32.test(id)) { error = 'calendar.notFound'; return; }
    draftId = calendarDraftId(owner,id);
    const chosen = capture ? null : page.url.searchParams.get('draft');
    const clock = deviceClock();
    const date = page.url.searchParams.get('date');
    told = shownAtOpening(snap, owner, null);
    let initial = blankCalendarForm(date && isCalendarDate(date) ? date : dateIn(clock.nowSec,clock.tz), clock.tz);
    if (!eventId) initial.children = snap.ledger.record.children.map((child) => child.pubkey);
    if (eventId) {
      const detail = calendarEventDetail(snap,viewer,owner,id,calendarAccess(snap,s.fathom(), null));
      if (!detail?.canEdit) { error = 'calendar.notFound'; return; }
      originalTier = detail.tierId;
      originalChildren = audienceChildren(snap, owner, originalTier);
      told = shownAtOpening(snap, owner, originalTier);
      const members = originalChildren ?? [];
      let event = detail.event;
      if (scope === 'occurrence') {
        const row = detail.event.overrides?.find((o) => o.recurrenceId === recurrenceId);
        if (!recurrenceId || !isCalendarDate(recurrenceId)) { error = 'calendar.invalid'; return; }
        const { expandEvent, addDays } = await import('../../core/calendar');
        const projected = expandEvent(event, {from:row?.start?.date ?? recurrenceId,to:addDays(row?.start?.date ?? recurrenceId,1)}, {includeCancelled:true}).find((o) => o.recurrenceId === recurrenceId);
        if (!projected) { error = 'calendar.notFound'; return; }
        event = { ...projected, end:row?.end ?? (detail.event.end ? projected.end : undefined), eventId:event.eventId };
      } else if (scope === 'following') {
        try { const split = splitSeries(event,recurrenceId ?? '',nextId); previous = split.previous; event = split.following; }
        catch { error = 'calendar.repeat.existingOverrides'; return; }
      }
      initial = calendarForm(event,members,clock.tz);
      initial.calendar = detail.calendar?.id ?? '';
      base = captureBase(snap);
    } else base = [{vaultOwner:owner,item:id,type:'cal.event',factIds:null}];
    related = [{vaultOwner:owner,type:'cal.override',field:'event_id',value:id,items:[...snap.model.items.values()].filter((m) => m.vaultOwner === owner && m.type === 'cal.override' && m.result.state?.fields.event_id === id).map((m) => ({item:m.item,factIds:m.result.state!.factIds}))}];
    original = structuredClone(initial);
    established = new Set(readyCalendarAudiences(snap, owner).map(a => a.tierId));
    resumed = !!chosen;
    if (capture) {
      if (!eventId) Object.assign(initial, {startDate:'', startTime:'', endDate:'', endTime:'', children:[]});
      initial = withCaptured(initial, capture.fields);
      form = initial;
      return;
    }
    await s.drafts.open();
    if (!alive || s.closed) return;
    if (eventId && !chosen) {
      // An edit of any other occurrence (or the series) would overwrite this same draft on its next autosave.
      try {
        const [pending] = await s.drafts.list(draftId);
        if (!alive || s.closed) return;
        if (pending) {
          if (pending.kind === 'calendar-edit' && pending.owner === owner && pending.fields.item === eventId) previousEdit = calendarDraftHref(pending, back);
          else error = 'calendar.draft.failed';
          return;
        }
      } catch { error = 'drafts.loadFailed'; return; }
    }
    if (chosen) {
      const found = await s.drafts.read(chosen);
      const restored = found && readCalendarDraft(found.body,{owner,item:eventId,scope,recurrenceId,currentChildren:snap.ledger.record.children});
      if (!restored) { error = 'calendar.draft.failed'; return; }
      id = restored.item; draftId = chosen; initial = restored.form; base = restored.base; related = restored.related; nextId = restored.nextId; told = restored.readers;
    }
    if (!alive || s.closed) return;
    form = initial;
    const initialJson = JSON.stringify(initial);
    stopTracking = s.drafts.track(draftId, purpose => {
      if (completed || !form) return null;
      const checkTarget = eventId && purpose === 'erasure';
      if (!chosen && !checkTarget && JSON.stringify(form) === initialJson) return null;
      return {
        kind: eventId ? 'calendar-edit' : 'calendar-new', owner,
        fields: { item: id, form: $state.snapshot(form), base, related, scope, recurrenceId, nextId, readers: told }, media: [],
      };
    }, {
      resumed: chosen ? { hashes: [] } : undefined,
      onWriteFailure: (failed) => { draftFailed = failed; },
    });
  }
  $effect(() => { const s = shell.snap.session, snap = live.value; if (!started && s && snap) { started = true; void initialise(s,snap).catch(() => { if (alive) error = 'calendar.unavailable'; }); } });
  $effect(() => { if (form && !capture) { JSON.stringify(form); session?.drafts.touch(draftId); } });
  $effect(() => { if (waiting && !busy && !familyHost.audiencePending && live.value && form) { waiting = false; if (selectedAudience(live.value,form.children)) void commit(); else error = 'calendar.saveFailed'; } });
  onDestroy(() => { alive = false; stopTracking(); });

  /** Choosing a calendar sets the audience to its default (09 §14): for a new event, its children; for an event of yours already saved, only when that does not take a reader away. Another guardian's event keeps its audience. */
  function chooseCalendar(calendar: string): void {
    const snap = live.value;
    if (!form || !snap) return;
    form.calendar = calendar;
    const choice = chooseNamedCalendar(snap, { viewer, owner, calendar: calendars.find((c) => c.id === calendar), editing, audienceEditable, originalChildren, children: form.children });
    form.children = [...choice.children];
    error = choice.error;
  }

  /** The form as it stands and the answer about a repeat: a review that goes on to update a saved event takes both along. */
  export function current(): { form: CalendarForm; answer: RepeatAnswer } | null {
    return form && { form: $state.snapshot(form), answer: repeatAnswer };
  }

  /** Sets the repeat the post seemed to state, and goes to the fields that now show it. */
  async function setRepeat(): Promise<void> {
    if (!form || !capture?.repeatOffer) return;
    form = { ...form, ...structuredClone(capture.repeatOffer) };
    await tick();
    document.getElementById('event-repeat')?.focus();
  }

  async function save(): Promise<void> {
    if (!form || !session || busy || shell.editsHeld) return;
    error = null;
    tried = true;
    const found = formFault(form, scope === 'occurrence');
    if (found) { await tick(); document.getElementById(found.field)?.focus(); return; }
    // A city typed in place of a zone name becomes the zone before anything is saved.
    const zoned = withZones(form);
    if (zoned.zone !== form.zone || zoned.endZone !== form.endZone) form = zoned;
    if (capture && !eventId && !capture.check(form)) return;
    if (eventId && owner === viewer && scope === 'series' && audienceEdit(originalChildren,form.children) === 'refuse') { error = 'calendar.audience.removalUnavailable'; return; }
    consent.begin();
    if (owner === viewer && scope === 'series' && (!eventId || audienceEdit(originalChildren,form.children) === 'widen')) {
      busy = true;
      try {
        // Asked before the audience is set up, which may take a while; the save asks again only if something is different by then.
        if (!(await allowed()) || !alive || session.closed) return;
        if (!capture) await session.drafts.flush(draftId);
        const result = await familyHost.beginAudience(form.children, capture ? undefined : draftId);
        if (!alive || session.closed) return;
        if (!result.ok) { error = result.reason === 'not-managing-guardian' ? 'calendar.audience.askManager' : result.reason === 'running' ? 'calendar.audience.otherPending' : 'calendar.saveFailed'; return; }
        if (result.pending) { waiting = true; return; }
      } catch { error = 'calendar.saveFailed'; return; }
      finally { busy = false; }
    }
    await commit();
  }
  async function commit(acceptNames = false): Promise<void> {
    const s = session;
    if (!form || !s || s.closed || shell.editsHeld || busy) return;
    busy = true; error = null;
    try {
      const snap = await allowed();
      if (!snap || !alive || s.closed || shell.editsHeld) return;
      const current = eventId ? calendarEventDetail(snap,viewer,owner,id,calendarAccess(snap,s.fathom(), null)) : null;
      if (!snap.ledger.record.guardians.some((g) => g.pubkey === viewer) || (eventId && (!current?.canEdit || current.tierId !== originalTier)) || (scope === 'following' && owner !== viewer)) { error = 'calendar.noPermission'; return; }
      const sourceChildren = eventId ? readyCalendarAudiences(snap,owner).find((a) => a.tierId === originalTier)?.children ?? null : null;
      const change = audienceEdit(sourceChildren,form.children);
      if (eventId && owner === viewer && scope === 'series' && change === 'refuse') { error = 'calendar.audience.removalUnavailable'; return; }
      const tier = owner === viewer && scope === 'series' && (!eventId || change === 'widen') ? selectedAudience(snap,form.children)?.tierId : originalTier;
      if (!tier) { error = 'calendar.audience.waiting'; return; }
      // An edit that left the calendar as it was says nothing about it: a calendar this device cannot read is never cleared by a save.
      // `source` goes in the fact that creates (or edits) the event: a copy made by hand by Capture, and the new half of a split copy, are never published in a calendar shared by link.
      const source = scope === 'following' ? (previous ? splitSource(snap,owner,id,nextId) : undefined) : scope === 'series' ? capture?.source : undefined;
      const values = { ...formValues(form,tier,editing && form.calendar === original?.calendar), ...(source ? { source } : {}) };
      if (!validCalendarValues(values)) { error = 'calendar.invalid'; return; }
      if (current && scope === 'series' && current.overrideItems.length && (values.rrule !== (current.event.rrule ?? '') || values.start.date !== current.event.start.date || ('time' in values.start) !== ('time' in current.event.start))) { error = 'calendar.repeat.existingOverrides'; return; }
      const guards = scope === 'following' && previous ? [...base,{vaultOwner:owner,item:nextId,type:'cal.event' as const,factIds:null}] : base;
      const relationGuards = scope === 'following' && previous ? [...related,{vaultOwner:owner,type:'cal.override' as const,field:'event_id',value:nextId,items:[]}] : related;
      let requests: SaveRequest[] = [];
      if (!eventId) { const request = createCalendarRequest(snap,viewer,id,values); if (request) requests = [request]; }
      else if (scope === 'occurrence') {
        const { audience:_audience, rrule:_rule, calendar:_calendar, ...fields } = eventSet(values);
        const patch = { ...fields, description:values.description, location:values.location, participants:values.participants, reminders:values.reminders, end:values.end ?? null };
        // Explicit nulls clear inherited optional values for this occurrence.
        const request = overrideCalendarRequest(snap,viewer,owner,id,recurrenceId ?? '',patch,cryptoRng);
        if (request) requests = [request];
      } else if (scope === 'following' && previous) {
        const before = editCalendarRequest(snap,viewer,owner,id,{ ...formValues(calendarForm(previous,form.children,form.zone),tier,true), audience:originalTier });
        const after = createCalendarRequest(snap,viewer,nextId,{ ...values, calendar:form.calendar });
        if (before && after && owner === viewer) requests = [before,after];
      } else if (tier === originalTier) { const edit = editCalendarRequest(snap,viewer,owner,id,values); if (edit) requests = [edit]; }
      else requests = moveCalendarRequests(snap,viewer,owner,id,values,cryptoRng);
      if (capture && !requests.length && (!eventId || !current?.canEdit || scope !== 'series' || tier !== originalTier)) {
        error = 'calendar.invalid'; return;
      }
      const originalSource = capture && await capture.original(snap,viewer,id);
      if (!alive || s.closed || shell.editsHeld) return;
      const calendarRequests = requests.length;
      if (originalSource) requests.push(originalSource);
      let facts: string[] = [];
      // Spec 09 B.3 (M-5): a save into a shared calendar keeps within its caps, on every guardian's device.
      if (requests.length) {
        const occurrence = scope === 'occurrence' ? { recurrenceId: recurrenceId ?? '', summary: values.summary.trim(), start: values.start, status: values.status, ...(values.end ? { end: values.end } : {}), ...(values.location !== '' ? { location: values.location } : {}), ...(values.description !== '' ? { description: values.description } : {}) } : null;
        const cap = shareCapRefusal(snap, viewer, owner, scope === 'following' && previous ? nextId : id, occurrence ? { occurrence } : { values: scope === 'following' && previous ? { ...values, calendar: form.calendar } : values }, todayLocal(), calendarAccess(snap, s.fathom(), null));
        if (cap) { error = cap; return; }
        if (!acceptNames) {
          const names = shareNameWarning(snap, viewer, owner, scope === 'following' && previous ? nextId : id, occurrence ? { occurrence } : { values: scope === 'following' && previous ? { ...values, calendar: form.calendar } : values }, calendarAccess(snap, s.fathom(), null));
          if (names.length > 0) { nameWarning = names; return; }
        }
      }
      if (!requests.length) { if (eventId && (scope === 'series' || (scope === 'following' && previous === null)) && current?.canEdit && editCalendarRequest(snap,viewer,owner,id,values) === null && validCalendarValues(values) && tier === originalTier) { const check = await s.fathom().saveMany([],{expectedRecord:snap.ledger.record.eventId,expectedItems:guards,expectedRelatedItems:relationGuards}); if (!check.ok && !(check.reason === 'refused' && check.detail === 'empty')) { error = 'calendar.conflict'; return; } completed = true; } else { error = 'calendar.invalid'; return; } }
      else {
        const result = await s.fathom().saveMany(requests,{expectedRecord:snap.ledger.record.eventId,expectedItems:guards,expectedRelatedItems:relationGuards});
        if (!result.ok) { error = result.reason === 'refused' && result.detail === 'stale-item' ? 'calendar.conflict' : (result.reason === 'no-key' && result.waits) || (result.reason === 'refused' && result.detail === 'beyond-cut') ? saveProblem(result) : 'calendar.saveFailed'; return; }
        facts = result.events.slice(0,calendarRequests).map(event => event.id);
        completed = true;
      }
      if (!capture) await s.drafts.remove(draftId);
      if (capture?.saved) { try { await capture.saved(owner, scope === 'following' && previous ? nextId : id); } catch { /* a convenience: the event is saved */ } }
      if (alive && !s.closed) {
        const event = scope === 'following' && previous ? nextId : id;
        if (!facts.length) { await goto(calendarEventHref(owner, event), { state: { calendarFrom: back } }); return; }
        const token = newId(cryptoRng);
        const sameAudience = eventId ? tier === originalTier : !resumed;
        const children = owner === viewer && established.has(tier) && sameAudience
          ? readyCalendarAudiences(snap, owner).find(a => a.tierId === tier)?.children ?? [] : [];
        rememberSave(s, { token, owner, event, facts, children: [...children], recurrenceId: scope === 'occurrence' ? recurrenceId : undefined,
          guardians: snap.ledger.record.guardians.filter(g => g.pubkey !== viewer).map(g => g.pubkey) });
        await goto(calendarEventHref(owner, event), { state: { calendarSave: token, calendarFrom: back } });
      }
    } catch { if (alive) error = 'calendar.saveFailed'; }
    finally { busy = false; }
  }
  async function retryDraft(): Promise<void> {
    await session?.drafts.flush(draftId);
  }
  async function discard(): Promise<void> {
    if (busy || !session) return;
    confirmDiscard = false;
    busy = true;
    waiting = false;
    try {
      if (!capture) await familyHost.discardCalendarDraft(session, draftId);
      completed = true;
      stopTracking();
      if (alive) await goto(back ?? '/calendar');
    } catch { error = 'drafts.discardFailed'; }
    finally { busy = false; }
  }
</script>
<svelte:head><title>{editing ? t('calendar.editEvent') : t('calendar.newEvent')}</title></svelte:head>
<section class="calendar-editor">
  <a href={back ?? '/calendar'}>{t('calendar.back')}</a>
  <h1 tabindex="-1" use:focusOnMount>{editing ? t('calendar.editEvent') : t('calendar.newEvent')}</h1>
  {#if error && !(form && !createsOnlyManager && !previousEdit)}<p role="alert">{problemWords(error)}</p>{/if}
  {#if capture && !capture.fields.startDate && !form?.startDate}<p role="status">{t('capture.noDate')}</p>{/if}
  {#if createsOnlyManager}<p role="note">{t('calendar.audience.managerCreates')}</p>{/if}
  {#if previousEdit}
    <p id="pending-event" role="status">{t('drafts.editEvent')}</p>
    <a class="button primary resume" aria-describedby="pending-event" href={previousEdit}>{t('calendar.draft.continue')}</a>
  {:else if form && !createsOnlyManager}
    {@const line = editingLine(scope, editing ? original : null, recurrenceId ?? null)}
    {#if line}<p class="editing">{t(line.id as 'calendar.changingOne', line.params as { date: string })}</p>{/if}
    <form onsubmit={(e) => { e.preventDefault(); void save(); }}>
      <fieldset class="form-fields" disabled={busy || waiting || shell.editsHeld}>
        <CalendarFormFields solo={shell.snap.profile?.role === 'adult'} bind:form original={editing ? original : null} {people} {children} {audienceEditable} lockedChildren={editing ? originalChildren ?? [] : []} occurrence={scope === 'occurrence'} {audienceOwner} {calendars} {fault} copied={copyLine} repeatUnread={capture?.repeatUnread || misfit} post={capture?.post} onchoose={chooseCalendar} />
      </fieldset>
      {#if waiting}<p role="status">{t('calendar.audience.waiting')}</p><button type="button" onclick={() => session?.retry()}>{t('common.retry')}</button>{/if}
      {#if (changed || capture) && original && live.value}
        {#await import('./BeforeSave.svelte') then summary}
          <summary.default {form} {original} {editing} {scope} record={live.value.ledger.record} {viewer}
            solo={shell.snap.profile?.role === 'adult'} {audienceOwner} knownChildren={originalChildren} localPeople={shell.snap.profiles.filter(p => !Object.hasOwn(p, 'deviceSetup') && !notInFamily(p)).map(p => p.person)} />
        {:catch}
          <PartFailed />
        {/await}
      {/if}
      {#if capture?.repeatOffer && !misfit}
        {#await import('./capture/RepeatOffer.svelte') then ask}
          <ask.default offer={capture.repeatOffer} repeats={form.frequency !== 'none'} bind:answer={repeatAnswer} post={capture.post} disabled={busy || waiting || shell.editsHeld} onrepeat={() => void setRepeat()} />
        {:catch}
          <PartFailed />
        {/await}
      {/if}
      {#if draftFailed}
        <DraftWarning disabled={busy || waiting || shell.editsHeld} retry={retryDraft} />
      {/if}
      {#if fault}<p role="alert" id="event-fault">{t(fault.message)}</p>{:else if error}<p role="alert">{problemWords(error)}</p>{/if}
      <div class="actions"><button type="submit" class="primary" bind:this={saveButton} aria-describedby={capture?.repeatOffer && !misfit && (form.frequency === 'none' || repeatAnswer === 'repeat') ? 'repeat-offer' : undefined} disabled={busy || waiting || shell.editsHeld}>{busy ? t('calendar.saving') : t('calendar.save')}</button>{#if changed || resumed || capture}<button type="button" disabled={busy} onclick={() => (confirmDiscard = true)}>{t('calendar.discard')}</button>{/if}</div>
    </form>
    {#if eventId}
      {#await import('../wording/WordingLine.svelte') then wording}<wording.default {owner} item={eventId} type="cal.event" />{:catch}<PartFailed />{/await}
    {/if}
  {:else if !error && !createsOnlyManager}<p role="status">{t('common.loading')}</p>{/if}
</section>
{#if nameWarning}<ConfirmDialog message={t('calendar.share.names', { names: personNames(nameWarning.map((name) => ({ name }))) })} cancelLabel={t('calendar.share.edit')} confirmLabel={t('calendar.share.saveAnyway')} onconfirm={() => { nameWarning = null; void commit(true); }} oncancel={() => (nameWarning = null)} />{/if}
{#if confirmDiscard}<ConfirmDialog message={t('calendar.discardQuestion')} confirmLabel={t('calendar.discard')} onconfirm={() => void discard()} oncancel={() => (confirmDiscard = false)} />{/if}
<style>
  .resume {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    text-align: center;
    max-width: 100%;
    overflow-wrap: anywhere;
  }
section { max-width:46rem; } .editing { font-weight:600; overflow-wrap:anywhere; } h1:focus { outline:none; } .form-fields { border:0; margin:0; padding:0; min-width:0; } .actions { display:flex; flex-wrap:wrap; gap:.75rem; margin-block:1rem; } .primary { background:var(--accent); color:var(--on-accent); }
</style>
