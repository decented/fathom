<script lang="ts">
  import PartFailed from '../shell/PartFailed.svelte';
  import PostText from './capture/PostText.svelte';
  import { weekdayLabel } from '../log/format';
  import { t, type MessageId } from '../t';
  import { resolveZone, zoneNames } from './zone';
  import { moveCalendarStart, FREQUENCIES, reminderKey, WEEKDAYS, type CalendarForm } from './form';
  /** `audienceOwner`: the name of the guardian whose event this is, when the viewer is another guardian. Their device cannot read the owner's audience config, so
   * the field says who reads the event instead of showing the children as choices (Ruling 6). */
  let { form = $bindable(), original = null, people, children, solo = false, audienceEditable = true, lockedChildren = [], occurrence = false, audienceOwner = null, calendars = [], copied = false, repeatUnread = false, post = '', fault = null, onchoose = (calendar: string) => { form.calendar = calendar; } }: { form: CalendarForm; original?: CalendarForm | null; people: readonly { pubkey:string; name:string }[]; children: readonly { pubkey:string; name:string }[]; solo?:boolean; audienceEditable?:boolean; lockedChildren?:readonly string[]; occurrence?:boolean; audienceOwner?:string|null; calendars?:readonly { id:string; name:string; shared:boolean }[]; copied?:boolean; repeatUnread?:boolean; post?:string; fault?:{ field:string }|null; onchoose?:(calendar:string)=>void } = $props();
  const chosenCalendar = $derived(calendars.find((c) => c.id === form.calendar) ?? null);
  const ends = ['never','until','count'] as const;
  const reminderOptions = [0,15,60,1440];
  const frequencyKey = (frequency:typeof FREQUENCIES[number]):MessageId => `calendar.repeat.${frequency.toLowerCase()}` as MessageId;
  /** Ties the field at fault to the editor's message beside Save event. */
  const mark = (id: string) => id !== '' && fault?.field === id ? { 'aria-invalid': 'true' as const, 'aria-describedby': 'event-fault' } : {};
  const dayName = (index: number) => weekdayLabel(index, 'short');
</script>
<div class="field"><label for="event-summary">{t('calendar.title')}</label><input id="event-summary" {...mark('event-summary')} bind:value={form.summary} maxlength="200" required autocomplete="off" /></div>
<div class="field"><label for="event-description">{t('calendar.description')}</label><textarea id="event-description" bind:value={form.description} maxlength="10000" rows="4"></textarea></div>
<div class="field"><label for="event-location">{t('calendar.location')}</label><input id="event-location" bind:value={form.location} maxlength="1000" /></div>
{#if !occurrence && calendars.length > 0}
  <div class="field"><label for="event-calendar">{t('calendar.named.field')}</label>
    <select id="event-calendar" aria-describedby={chosenCalendar?.shared ? (copied ? 'event-calendar-shared event-calendar-copy' : 'event-calendar-shared') : undefined} value={form.calendar} onchange={(e) => onchoose(e.currentTarget.value)}><option value="">{t('calendar.named.family')}</option>{#each calendars as calendar (calendar.id)}<option value={calendar.id}>{calendar.name}</option>{/each}</select>
    {#if chosenCalendar?.shared}<p id="event-calendar-shared">{t('calendar.named.sharedNote')}</p>{/if}
    {#if chosenCalendar?.shared && copied}<p id="event-calendar-copy">{t('calendar.named.copyNotShared')}</p>{/if}
  </div>
{/if}
<label class="check"><input type="checkbox" bind:checked={form.allDay} />{t('calendar.allDayLabel')}</label>
<div class="columns">
  <div class="field"><label for="event-start-date">{t('calendar.startDate')}</label><input id="event-start-date" {...mark('event-start-date')} type="date" value={form.startDate} oninput={(e) => (form = moveCalendarStart(form,{date:e.currentTarget.value}))} required /></div>
  {#if !form.allDay}<div class="field"><label for="event-start-time">{t('calendar.startTime')}</label><input id="event-start-time" {...mark('event-start-time')} type="time" value={form.startTime} oninput={(e) => (form = moveCalendarStart(form,{time:e.currentTarget.value}))} required />
    {#await import('./TimeSteppers.svelte') then steps}
      <steps.default {occurrence} field="start" date={form.startDate} time={form.startTime} zone={form.zone} original={original?.startTime ?? ''} onchange={(date, time) => (form = moveCalendarStart(form, { date, time }))} />
    {:catch}
      <PartFailed />
    {/await}
  </div><div class="field"><label for="event-zone">{t('calendar.timeZone')}</label><input id="event-zone" {...mark('event-zone')} bind:value={form.zone} onchange={() => (form.zone = resolveZone(form.zone))} list="event-zones" required /></div>{/if}
</div>
{#if !form.allDay}<datalist id="event-zones">{#each zoneNames() as zone (zone)}<option value={zone}></option>{/each}</datalist>{/if}
<label class="check"><input type="checkbox" bind:checked={form.hasEnd} />{t('calendar.endDate')}</label>
{#if form.hasEnd}<div class="columns">
  <div class="field"><label for="event-end-date">{t('calendar.endDate')}</label><input id="event-end-date" type="date" bind:value={form.endDate} required aria-invalid={fault?.field === 'event-end-date' || undefined} aria-describedby={[form.allDay ? 'all-day-end-help' : '', fault?.field === 'event-end-date' ? 'event-fault' : ''].filter(Boolean).join(' ') || undefined} /></div>
  {#if !form.allDay}<div class="field"><label for="event-end-time">{t('calendar.endTime')}</label><input id="event-end-time" {...mark('event-end-time')} type="time" bind:value={form.endTime} required />
    {#await import('./TimeSteppers.svelte') then steps}
      <steps.default {occurrence} field="end" date={form.endDate} time={form.endTime} zone={form.endZone} original={original?.endTime ?? ''} onchange={(date, time) => (form = { ...form, endDate: date, endTime: time })} />
    {:catch}
      <PartFailed />
    {/await}
  </div><div class="field"><label for="event-end-zone">{t('calendar.endTimeZone')}</label><input id="event-end-zone" {...mark('event-end-zone')} bind:value={form.endZone} onchange={() => (form.endZone = resolveZone(form.endZone))} list="event-zones" required /></div>{/if}
</div>{#if form.allDay}<p id="all-day-end-help">{t('calendar.allDayEndHelp')}</p>{/if}{/if}
{#if !occurrence}
  <fieldset><legend>{t('calendar.repeat')}</legend><div class="columns"><div class="field"><label for="event-repeat">{t('calendar.repeat')}</label><select id="event-repeat" aria-describedby={repeatUnread ? 'event-repeat-unread' : undefined} bind:value={form.frequency}>{#each FREQUENCIES as frequency}<option value={frequency}>{t(frequencyKey(frequency))}</option>{/each}</select>{#if repeatUnread}<p id="event-repeat-unread">{t('capture.repeatUnread')}</p>{#if post}<PostText {post} />{/if}{/if}</div>
    {#if form.frequency !== 'none'}<div class="field"><label for="event-interval">{t('calendar.repeat.interval')}</label><input id="event-interval" {...mark('event-interval')} type="text" inputmode="numeric" pattern="[0-9]+" bind:value={form.interval} required /></div>{/if}</div>
    {#if form.frequency === 'WEEKLY'}<div class="checks">{#each WEEKDAYS as day,index}<label class="check"><input type="checkbox" id={index === 0 ? 'event-repeat-days' : undefined} {...mark(index === 0 ? 'event-repeat-days' : '')} value={day} bind:group={form.days} />{dayName(index)}</label>{/each}</div>{/if}
    {#if form.frequency !== 'none'}<div class="field"><label for="event-repeat-end">{t('calendar.repeat.end')}</label><select id="event-repeat-end" bind:value={form.repeatEnd}>{#each ends as end}<option value={end}>{t(`calendar.repeat.${end}` as MessageId)}</option>{/each}</select></div>
      {#if form.repeatEnd === 'until'}<div class="field"><label for="event-until">{t('calendar.repeat.untilDate')}</label><input id="event-until" {...mark('event-until')} type="date" bind:value={form.untilDate} required /></div>{:else if form.repeatEnd === 'count'}<div class="field"><label for="event-count">{t('calendar.repeat.countValue')}</label><input id="event-count" {...mark('event-count')} type="text" inputmode="numeric" pattern="[0-9]+" bind:value={form.count} required /></div>{/if}
    {/if}
  </fieldset>
{/if}
<fieldset><legend>{t('calendar.participants')}</legend><p>{t('calendar.participantsHelp')}</p><div class="checks">{#each people as person (person.pubkey)}<label class="check"><input type="checkbox" value={person.pubkey} bind:group={form.participants} />{person.name}</label>{/each}</div></fieldset>
{#if solo}<p>{t('calendar.onlyYou')}</p>{:else}<fieldset disabled={!audienceEditable || occurrence}><legend>{t('calendar.audience')}</legend>{#if audienceOwner !== null}<p>{t('calendar.audience.ownerChose',{name:audienceOwner})}</p>{:else}<p>{t('calendar.guardiansAlways')}</p>{#if audienceEditable && lockedChildren.length > 0}<p>{t('calendar.audience.removalUnavailable')}</p>{/if}<div class="checks">{#each children as child (child.pubkey)}<label class="check"><input type="checkbox" disabled={lockedChildren.includes(child.pubkey)} value={child.pubkey} bind:group={form.children} />{child.name}</label>{/each}</div>{/if}</fieldset>{/if}
<fieldset><legend>{t('calendar.reminders')}</legend><div class="checks">{#each reminderOptions as minutes}<label class="check"><input type="checkbox" value={minutes} bind:group={form.reminders} />{t(reminderKey(minutes)!)}</label>{/each}</div>{#if form.reminders.length === 0}<p>{t('calendar.reminder.none')}</p>{/if}</fieldset>
<style>
.field { display:grid; grid-template-columns:minmax(0, 1fr); gap:.35rem; margin-block:.75rem; }
.field input,.field select,.field textarea { width:100%; min-height:var(--target); padding:.6rem; color:var(--text); background:var(--surface); border:1px solid var(--border); border-radius:var(--radius); }
.columns,.checks { display:flex; flex-wrap:wrap; gap:.4rem 1rem; } .columns { align-items:flex-start; } .columns>.field { flex:1 1 10rem; min-width:0; }
.check { display:flex; align-items:center; gap:.45rem; min-height:var(--target); }
fieldset { min-width:0; border:1px solid var(--border); border-radius:var(--radius); margin-block:1rem; padding:.75rem; } fieldset p { color:var(--text-muted); } legend { font-weight:600; }
</style>
