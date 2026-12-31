<script lang="ts">
  import PartFailed from '../shell/PartFailed.svelte';
  import { page } from '$app/state';
  import { calendarAccess } from '../../app/audience-access';
  import { cryptoRng, itemKey, type SaveRequest, type Snapshot } from '../../core';
  import { addDays, expandEvent, instantToWall, isCalendarDate, isWallTime, parseRRule } from '../../core/calendar';
  import { calendarEventDetail } from '../../views/calendar';
  import { deviceClock } from '../plan/browser';
  import { liveSnapshot } from '../log/live.svelte';
  import { problemWords, saveProblem, type SaveProblem } from '../log/errors';
  import { shell } from '../shell/shell.svelte';
  import { t, type MessageId } from '../t';
  import { tick } from 'svelte';
  import { settleFocus } from '../plan/refocus';
  import { focusOnMount } from '../setup/focus';
  import ConfirmDialog from '../log/ConfirmDialog.svelte';
  import { calendarValues, editCalendarRequest, overrideCalendarRequest } from './requests';
  import { reminderKey } from './form';
  import { calendarSave } from './save-receipt';
  import { dayWords, ruleWords, whenWords } from './day-words';
  import { occurrenceChange } from './occurrence-change';
  import { lapsedNote } from './lapsed-note';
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
  let error = $state<MessageId | SaveProblem | null>(null), busy = $state(false);
  let confirming = $state<'series'|'occurrence'|null>(null);
  let approvedFact = '';
  let approvedRecurrence: string | null = null;
  let approvedGuards: import('../../core/session').SaveManyOptions | null = null;
  function statusGuards(snap:Snapshot):import('../../core/session').SaveManyOptions {
    return {expectedRecord:snap.ledger.record.eventId,expectedItems:[{vaultOwner:owner,item:eventId,type:'cal.event',factIds:snap.model.items.get(itemKey(owner,eventId,'cal.event'))?.result.state?.factIds ?? null}],expectedRelatedItems:[{vaultOwner:owner,type:'cal.override',field:'event_id',value:eventId,items:[...snap.model.items.values()].filter((m) => m.vaultOwner === owner && m.type === 'cal.override' && m.result.state?.fields.event_id === eventId).map((m) => ({item:m.item,factIds:m.result.state!.factIds}))}]};
  }
  const name = (id:string) => shell.snap.people.find((p) => p.pubkey === id)?.name ?? t('calendar.unknownPerson');
  function ask(scope:'series'|'occurrence'):void { if (detail && live.value) { approvedFact = detail.lastFactId; approvedRecurrence = recurrenceId; approvedGuards = statusGuards(live.value); confirming = scope; } }
  let heading = $state<HTMLHeadingElement>();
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
      if (!result.ok) error = result.reason === 'refused' && result.detail === 'stale-item' ? 'calendar.conflict' : (result.reason === 'no-key' && result.waits) || (result.reason === 'refused' && result.detail === 'beyond-cut') ? saveProblem(result) : 'calendar.saveFailed';
      else confirming = null;
    } catch { error = 'calendar.saveFailed'; }
    finally { busy = false; }
    if (error) return;
    // The button that was pressed has gone.
    await tick();
    settleFocus(null, [heading]);
  }
</script>
<svelte:head><title>{t('calendar.eventPage')}</title></svelte:head>
<section>
  <a href={back ?? '/calendar'}>{t('calendar.back')}</a>
  {#if detail && shown}
    <h1 tabindex="-1" bind:this={heading} use:focusOnMount>{shown.summary}</h1>
    {#if marker}<p class="change-sticker">{marker}</p>{/if}
    <SavedStatus {owner} event={eventId} />
    {#if shown.status === 'cancelled'}<p class="cancelled" role="status">{t('calendar.cancelled')}</p>{/if}
    {#if error}<p role="alert">{problemWords(error)}</p>{/if}
    {#if lapsedNote(detail)}<p>{lapsedNote(detail)}</p>{/if}
    {#if !isWallTime(shown.start)}<p>{t('calendar.allDay')}</p>{/if}
    {#if viewerStart}<p><time datetime={viewerStart.date}>{whenWords(viewerStart, viewerEnd)}</time></p>{/if}
    {#if isWallTime(shown.start)}
      {@const end = shown.end && isWallTime(shown.end) ? shown.end : undefined}
      {#if end && end.tz !== shown.start.tz}<p>{t('calendar.originalZones')}: {t('calendar.fromTo',{from:`${whenWords(shown.start)} (${shown.start.tz})`,to:`${whenWords(end)} (${end.tz})`})}</p>
      {:else if shown.start.tz !== viewerZone}<p>{t('calendar.originalZone',{zone:shown.start.tz})}: {whenWords(shown.start, shown.end)}</p>{/if}
    {/if}
    {#if rule}<dl><dt>{t('calendar.repeat')}</dt><dd>{ruleWords(rule)}</dd></dl>{/if}
    <dl><dt>{t('calendar.reminders')}</dt><dd>{shown.reminders?.length === 0 ? t('calendar.reminder.none') : shown.reminders ? shown.reminders.map((minutes) => { const key = reminderKey(minutes); return key ? t(key) : t('calendar.reminderOffset',{minutes:String(minutes)}); }).join(', ') : t('calendar.defaultReminder')}</dd></dl>
    {#if occurrence}<p>{#if occurrence.start.date !== occurrence.recurrenceId}{t('calendar.originalDate',{date:dayWords(occurrence.recurrenceId)})} · {/if}<a href={calendarEventHref(owner,eventId,undefined,back)}>{t('calendar.series')}</a></p>{/if}
    {#if shown.description}<p class="description">{shown.description}</p>{/if}
    {#if shell.snap.profile?.role !== 'child'}
      {#await import('./community/CommunityChange.svelte') then change}<change.default {owner} {eventId} reviewable={!!canEdit && !detail.event.rrule} />{:catch}<PartFailed />{/await}
    {/if}
    {#if live.value && shell.snap.profile?.role !== 'child'}
      {#await import('./capture/Originals.svelte') then originals}<originals.default snap={live.value} {viewer} {owner} {eventId} />{:catch}<PartFailed />{/await}
    {/if}
    {#if shown.location}<dl><dt>{t('calendar.location')}</dt><dd>{shown.location}</dd></dl>{/if}
    {#if shown.participants?.length}<dl><dt>{t('calendar.participants')}</dt><dd>{shown.participants.map(name).join(', ')}</dd></dl>{/if}
    {#if detail.calendar}<dl><dt>{t('calendar.named.inCalendar')}</dt><dd><bdi>{detail.calendar.name}</bdi></dd></dl>{/if}
    {#if shell.snap.profile?.role !== 'child'}<dl><dt>{t('calendar.audience')}</dt><dd>{detail.audience ? detail.audience.map(name).join(', ') : owner !== viewer && detail.canEdit ? t('calendar.audience.ownerChoseShort',{name:name(owner)}) : t('calendar.selectedAudience')}</dd></dl>{/if}
    {#if detail.creator}<p>{shell.snap.profile?.role === 'child' ? t('calendar.setBy', { name: detail.creator.name }) : t('calendar.createdBy',{name:detail.creator.name})}</p>{/if}
    {#if detail.lastChangedBy}<p>{t('calendar.lastChangedBy',{name:detail.lastChangedBy.name})}</p>{/if}
    {#if canEdit}<div class="actions">
      {#if occurrence}<a class="button" href={editHref('occurrence')}>{t('calendar.occurrence')}</a>{#if owner === viewer}<a class="button" href={editHref('following')}>{t('calendar.following')}</a>{/if}{/if}
      <a class="button" href={editHref()}>{occurrence ? t('calendar.changeAll') : t('calendar.editEvent')}</a>
      {#if shown.status === 'cancelled'}<button type="button" disabled={busy} onclick={() => void changeStatus(detail.event.status === 'cancelled' ? 'series' : occurrence ? 'occurrence' : 'series',true)}>{t('calendar.restore')}</button>{:else}<button type="button" disabled={busy} onclick={() => ask(occurrence ? 'occurrence' : 'series')}>{occurrence ? t('calendar.cancelOccurrence') : t('calendar.cancelEvent')}</button>{/if}
    </div>{/if}
    {#await import('../wording/WordingLine.svelte') then wording}<wording.default {owner} item={eventId} type="cal.event" />{:catch}<PartFailed />{/await}
  {:else}<h1 tabindex="-1" use:focusOnMount>{t('nav.calendar')}</h1><p role="status">{live.value ? t('calendar.notFound') : t('common.loading')}</p>{/if}
</section>
{#if confirming}<ConfirmDialog message={confirming === 'occurrence' ? t('calendar.cancelOccurrenceConfirm', { date: dayWords(viewerStart?.date ?? recurrenceId ?? '') }) : t('calendar.cancelConfirm')} cancelLabel={confirming === 'occurrence' ? t('calendar.keepIt') : undefined} confirmLabel={confirming === 'occurrence' ? t('calendar.cancelOccurrence') : t('calendar.cancelEvent')} {busy} onconfirm={() => confirming && void changeStatus(confirming)} oncancel={() => (confirming = null)} />{/if}
<style>
section { max-width:46rem; } h1:focus { outline:none; } .description { white-space:pre-wrap; overflow-wrap:anywhere; } .actions { display:flex; flex-wrap:wrap; gap:.75rem; margin-block:1.5rem; } .button { display:inline-flex; align-items:center; min-height:var(--target); padding:.5rem .8rem; border:1px solid var(--border); border-radius:var(--radius); text-decoration:none; color:var(--text); } .cancelled { font-weight:600; } dt { font-weight:600; } dd { margin:.4rem 0 1rem; }
</style>
