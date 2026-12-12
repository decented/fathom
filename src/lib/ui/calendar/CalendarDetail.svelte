<script lang="ts">
  import { page } from '$app/state';
  import { getLocale } from '../../paraglide/runtime.js';
  import { calendarAccess } from '../../app/audience-access';
  import { cryptoRng, itemKey, type SaveRequest, type Snapshot } from '../../core';
  import { addDays, expandEvent, instantToWall, isCalendarDate, isWallTime, parseRRule, type CalendarTime } from '../../core/calendar';
  import { calendarEventDetail } from '../../views/calendar';
  import { deviceClock } from '../plan/browser';
  import { liveSnapshot } from '../log/live.svelte';
  import { shell } from '../shell/shell.svelte';
  import { t, type MessageId } from '../t';
  import { focusOnMount } from '../setup/focus';
  import ConfirmDialog from '../log/ConfirmDialog.svelte';
  import { calendarValues, editCalendarRequest, overrideCalendarRequest } from './requests';
  import { reminderKey, WEEKDAYS } from './form';
  import { longDate } from '../log/format';
  import { calendarSave } from './save-receipt';
  import { occurrenceChange } from './occurrence-change';
  import SavedStatus from './SavedStatus.svelte';
  import { calendarBackTarget, calendarEventHref } from './navigation';
  let { owner, eventId }: { owner:string; eventId:string } = $props();
  const live = liveSnapshot();
  const viewer = $derived(shell.snap.profile?.person ?? '');
  const detail = $derived(live.value && shell.snap.session ? calendarEventDetail(live.value,viewer,owner,eventId,calendarAccess(live.value,shell.snap.session.fathom(), null)) : null);
  const receipt = $derived(shell.snap.session && calendarSave(shell.snap.session, owner, eventId, page.state?.calendarSave));
  const recurrenceId = $derived(page.url.searchParams.get('occurrence') ?? receipt?.recurrenceId ?? null);
  const occurrence = $derived.by(() => {
    if (!detail?.event.rrule || !recurrenceId || !isCalendarDate(recurrenceId)) return null;
    try { const date = detail.event.overrides?.find((o) => o.recurrenceId === recurrenceId)?.start?.date ?? recurrenceId; return expandEvent(detail.event,{from:date,to:addDays(date,1)},{includeCancelled:true}).find((o) => o.recurrenceId === recurrenceId) ?? null; } catch { return null; }
  });
  const firstOccurrence = $derived.by(() => { if (!detail) return null; try { return expandEvent(detail.event,{from:detail.event.start.date,to:addDays(detail.event.start.date,1)},{includeCancelled:true})[0] ?? null; } catch { return null; } });
  const shown = $derived(occurrence ?? firstOccurrence ?? detail?.event);
  const rule = $derived.by(() => { try { return detail?.event.rrule ? parseRRule(detail.event.rrule) : null; } catch { return null; } });
  const viewerZone = deviceClock().tz;
  const marker = $derived(detail && (occurrence ?? firstOccurrence) ? occurrenceChange(detail.event, (occurrence ?? firstOccurrence)!, viewerZone) : null);
  const viewerStart = $derived(shown && isWallTime(shown.start) && 'startInstant' in shown && typeof shown.startInstant === 'number' ? instantToWall(shown.startInstant,viewerZone) : shown?.start);
  const viewerEnd = $derived(shown?.end && isWallTime(shown.end) && 'endInstant' in shown && typeof shown.endInstant === 'number' ? instantToWall(shown.endInstant,viewerZone) : shown?.end);

  const back = $derived(calendarBackTarget(page.url.searchParams, page.state?.calendarFrom));
  function editHref(scope?: 'occurrence' | 'following'): string {
    const query = new URLSearchParams();
    if (back) query.set('from', back);
    if (scope && occurrence) {
      query.set('scope', scope);
      query.set('occurrence', occurrence.recurrenceId);
    }
    return `${calendarEventHref(owner,eventId)}/edit${query.size ? `?${query}` : ''}`;
  }
  const canEdit = $derived(detail?.canEdit && !shell.editsHeld);
  let error = $state<MessageId | null>(null), busy = $state(false);
  let confirming = $state<'series'|'occurrence'|null>(null);
  let approvedFact = '';
  let approvedRecurrence: string | null = null;
  let approvedGuards: import('../../core/session').SaveManyOptions | null = null;
  function statusGuards(snap:Snapshot):import('../../core/session').SaveManyOptions {
    return {expectedRecord:snap.ledger.record.eventId,expectedItems:[{vaultOwner:owner,item:eventId,type:'cal.event',factIds:snap.model.items.get(itemKey(owner,eventId,'cal.event'))?.result.state?.factIds ?? null}],expectedRelatedItems:[{vaultOwner:owner,type:'cal.override',field:'event_id',value:eventId,items:[...snap.model.items.values()].filter((m) => m.vaultOwner === owner && m.type === 'cal.override' && m.result.state?.fields.event_id === eventId).map((m) => ({item:m.item,factIds:m.result.state!.factIds}))}]};
  }
  const format = (time:CalendarTime):string => {
    const label = new Intl.DateTimeFormat(getLocale(),{weekday:'short',day:'numeric',month:'long',year:'numeric',timeZone:'UTC'}).format(new Date(`${time.date}T12:00:00Z`));
    return isWallTime(time) ? `${label} · ${time.time} · ${time.tz}` : label;
  };
  const name = (id:string) => shell.snap.people.find((p) => p.pubkey === id)?.name ?? t('calendar.unknownPerson');
  function ask(scope:'series'|'occurrence'):void { if (detail && live.value) { approvedFact = detail.lastFactId; approvedRecurrence = recurrenceId; approvedGuards = statusGuards(live.value); confirming = scope; } }
  async function changeStatus(scope:'series'|'occurrence',restore=false):Promise<void> {
    const session = shell.snap.session, snap = live.value, current = detail;
    if (!session || !snap || !current || !canEdit || busy) return;
    if (!restore && (approvedFact !== current.lastFactId || (scope === 'occurrence' && approvedRecurrence !== recurrenceId))) { error = 'calendar.conflict'; confirming = null; return; }
    busy = true; error = null;
    try {
      let request:SaveRequest|null = null;
      const status = restore ? 'confirmed' : 'cancelled';
      if (scope === 'occurrence' && recurrenceId) request = overrideCalendarRequest(snap,viewer,owner,eventId,recurrenceId,{status},cryptoRng);
      else request = editCalendarRequest(snap,viewer,owner,eventId,{...calendarValues(current.event,current.tierId),status});
      if (!request) { error = 'calendar.saveFailed'; return; }
      const guards = restore ? statusGuards(snap) : approvedGuards;
      if (!guards) { error = 'calendar.conflict'; return; }
      const result = await session.fathom().saveMany([request],guards);
      if (!result.ok) error = result.reason === 'refused' && result.detail === 'stale-item' ? 'calendar.conflict' : 'calendar.saveFailed';
      else confirming = null;
    } catch { error = 'calendar.saveFailed'; }
    finally { busy = false; }
  }
</script>
<svelte:head><title>{detail ? detail.event.summary : t('nav.calendar')}</title></svelte:head>
<section>
  <a href={back ?? '/calendar'}>{t('calendar.back')}</a>
  {#if detail && shown}
    <h1 tabindex="-1" use:focusOnMount>{shown.summary}</h1>
    {#if marker}<p class="change-sticker">{marker}</p>{/if}
    <SavedStatus {owner} event={eventId} />
    {#if shown.status === 'cancelled'}<p class="cancelled" role="status">{t('calendar.cancelled')}</p>{/if}
    {#if error}<p role="alert">{t(error)}</p>{/if}
    {#if !isWallTime(shown.start)}<p>{t('calendar.allDay')}</p>{/if}
    {#if viewerStart}<p><time datetime={viewerStart.date}>{format(viewerStart)}</time>{#if viewerEnd}<br />{t('calendar.untilDate',{date:format(viewerEnd)})}{/if}</p>{/if}
    {#if isWallTime(shown.start) && shown.start.tz !== viewerZone}<p>{t('calendar.originalZone',{zone:shown.start.tz})}: {format(shown.start)}{#if shown.end} — {format(shown.end)}{/if}</p>{/if}
    {#if rule}<dl><dt>{t('calendar.repeat')}</dt><dd>{t(`calendar.repeat.${rule.freq.toLowerCase()}` as MessageId)} · {t('calendar.repeatDetails',{interval:String(rule.interval)})}{#if rule.byday?.length}{' · '}{rule.byday.map((day) => new Intl.DateTimeFormat(getLocale(),{weekday:'short',timeZone:'UTC'}).format(Date.UTC(2026,9,19 + WEEKDAYS.indexOf(day)))).join(', ')}{/if}{#if rule.until}{' · '}{t('calendar.untilDate',{date:longDate(rule.until)})}{/if}{#if rule.count}{' · '}{t('calendar.repeatCount',{count:String(rule.count)})}{/if}</dd></dl>{/if}
    <dl><dt>{t('calendar.reminders')}</dt><dd>{shown.reminders?.length === 0 ? t('calendar.reminder.none') : shown.reminders ? shown.reminders.map((minutes) => { const key = reminderKey(minutes); return key ? t(key) : t('calendar.reminderOffset',{minutes:String(minutes)}); }).join(', ') : t('calendar.defaultReminder')}</dd></dl>
    {#if occurrence}<p>{t('calendar.originalDate',{date:longDate(occurrence.recurrenceId)})} · <a href={calendarEventHref(owner,eventId,undefined,back)}>{t('calendar.series')}</a></p>{/if}
    {#if shown.description}<p class="description">{shown.description}</p>{/if}
    {#if shell.snap.profile?.role !== 'child'}
      {#await import('./community/CommunityChange.svelte') then change}<change.default {owner} {eventId} reviewable={!!canEdit && !detail.event.rrule} />{/await}
    {/if}
    {#if live.value && shell.snap.profile?.role !== 'child'}
      {#await import('./capture/Originals.svelte') then originals}<originals.default snap={live.value} {viewer} {owner} {eventId} />{/await}
    {/if}
    {#if shown.location}<dl><dt>{t('calendar.location')}</dt><dd>{shown.location}</dd></dl>{/if}
    {#if shown.participants?.length}<dl><dt>{t('calendar.participants')}</dt><dd>{shown.participants.map(name).join(', ')}</dd></dl>{/if}
    {#if detail.calendar}<dl><dt>{t('calendar.named.inCalendar')}</dt><dd><bdi>{detail.calendar.name}</bdi></dd></dl>{/if}
    <dl><dt>{t('calendar.audience')}</dt><dd>{detail.audience ? detail.audience.map(name).join(', ') : owner !== viewer && detail.canEdit ? t('calendar.audience.ownerChoseShort',{name:name(owner)}) : t('calendar.selectedAudience')}</dd></dl>
    {#if detail.creator}<p>{shell.snap.profile?.role === 'child' ? t('calendar.setBy', { name: detail.creator.name }) : t('calendar.createdBy',{name:detail.creator.name})}</p>{/if}
    {#if detail.lastChangedBy}<p>{t('calendar.lastChangedBy',{name:detail.lastChangedBy.name})}</p>{/if}
    {#if canEdit}<div class="actions">
      <a class="button" href={editHref()}>{t('calendar.editEvent')}</a>
      {#if occurrence}<a class="button" href={editHref('occurrence')}>{t('calendar.occurrence')}</a>{#if owner === viewer}<a class="button" href={editHref('following')}>{t('calendar.following')}</a>{/if}{/if}
      {#if shown.status === 'cancelled'}<button type="button" disabled={busy} onclick={() => void changeStatus(detail.event.status === 'cancelled' ? 'series' : occurrence ? 'occurrence' : 'series',true)}>{t('calendar.restore')}</button>{:else}<button type="button" disabled={busy} onclick={() => ask(occurrence ? 'occurrence' : 'series')}>{occurrence ? t('calendar.cancelOccurrence') : t('calendar.cancelEvent')}</button>{/if}
    </div>{/if}
  {:else}<h1 tabindex="-1" use:focusOnMount>{t('nav.calendar')}</h1><p role="status">{live.value ? t('calendar.notFound') : t('common.loading')}</p>{/if}
</section>
{#if confirming}<ConfirmDialog message={confirming === 'occurrence' ? t('calendar.cancelOccurrenceConfirm') : t('calendar.cancelConfirm')} confirmLabel={confirming === 'occurrence' ? t('calendar.cancelOccurrence') : t('calendar.cancelEvent')} {busy} onconfirm={() => confirming && void changeStatus(confirming)} oncancel={() => (confirming = null)} />{/if}
<style>
section { max-width:46rem; } h1:focus { outline:none; } .description { white-space:pre-wrap; overflow-wrap:anywhere; } .actions { display:flex; flex-wrap:wrap; gap:.75rem; margin-block:1.5rem; } .button { display:inline-flex; align-items:center; min-height:var(--target); padding:.5rem .8rem; border:1px solid var(--border); border-radius:var(--radius); text-decoration:none; color:var(--text); } .cancelled { font-weight:600; } dt { font-weight:600; } dd { margin:.4rem 0 1rem; }
</style>
