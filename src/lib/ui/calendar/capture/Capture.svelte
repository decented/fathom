<script lang="ts">
  import { page } from '$app/state';
  import { onDestroy, onMount, tick } from 'svelte';
  import { canCreateCalendarEvents } from '../../../app/calendar-audience';
  import type { CalendarEventRow } from '../../../views/calendar';
  import { liveSnapshot } from '../../log/live.svelte';
  import { todayLocal } from '../../log/browser';
  import { deviceClock } from '../../plan/browser';
  import { shell } from '../../shell/shell.svelte';
  import { t, type MessageId } from '../../t';
  import { focusOnMount } from '../../setup/focus';
  import { calendarBackTarget } from '../navigation';
  import CalendarEditor from '../CalendarEditor.svelte';
  import type { CalendarForm } from '../form';
  import { findLink, MAX_POST, readPost, type CaptureFields } from './post';
  import { MAX_ICS, readIcs } from './import-ics';
  import { matchingEvents, privateOriginal, type CaptureReview } from './review';
  import { copyRecorder, type CopyOrigin } from './copy-origin';

  import PosterReader from './PosterReader.svelte';
  import { modelSettings } from '../../settings/model-access';
  const live = liveSnapshot();
  const viewer = $derived(shell.snap.profile?.person ?? '');
  const allowed = $derived(!!live.value && !shell.editsHeld && canCreateCalendarEvents(live.value, viewer));
  const modelState = $derived(modelSettings(live.value,viewer));
  let text = $state(''),
    photo = $state.raw<File | null>(null),
    image = $state('');
  let error = $state<MessageId | null>(null),
    busy = $state(false),
    keep = $state(false);
  let choices = $state.raw<CaptureFields[]>([]),
    review = $state.raw<CaptureReview | null>(null);
  let matches = $state.raw<CalendarEventRow[]>([]),
    target = $state.raw<CalendarEventRow | null>(null);
  let updated: CaptureFields = {},
    offered = '',
    accepted = '',
    generation = 0;
  let choiceHeading = $state<HTMLElement>();
  let consumed = '';
  let pageOriginal = $state<string | null>(null);
  // A community event being copied into the family calendar (spec 09 §13): it arrives by `page.state` (no event text in the address), is read from what this device holds, and
  // becomes the review's starting details. `origin.existing` is the family event a changed community event is reviewed against. Nothing is saved until the review is saved.
  // `origin` belongs to the review in front of the person: `begin` sets it (null unless the review starts from a community event), and any new input clears it, so a share,
  // a paste or a file can never be saved over a copied family event, and a copy link is only written for the source that was reviewed.
  let origin = $state.raw<CopyOrigin | null>(null);
  let copyToken = '';
  $effect(() => {
    const copy = page.state?.communityCopy;
    const db = shell.db, profile = shell.snap.profile;
    if (!copy || !allowed || !db || !profile || profile.role === 'child') return;
    const token = JSON.stringify(copy);
    if (copyToken === token) return;
    copyToken = token;
    const task = ++generation;
    origin = null;
    void (async () => {
      const [{ CommunityHost }, { eventKey }, { communityCaptureFields }, { communityAddress }, { sessionKeys }, { repeatFields }, share] = await Promise.all([
        import('../community/host.svelte'), import('../community/rows'), import('../../../core/calendar/community-capture'), import('../../../app/communities'),
        import('../community/session-keys'), import('./import-ics'), import('../community/share'),
      ]);
      const host = new CommunityHost({ db, profileId: profile.id, role: profile.role, keys: sessionKeys(profile.id) });
      await host.load();
      host.close();
      const found = host.views[copy.follow]?.events.find((e) => eventKey(e) === copy.event);
      // A private calendar's series comes with its repeat when the review can show it (spec 09 B.8); its overrides are not copied (C.4 copies them for shared children).
      const base = found && communityCaptureFields(found, deviceClock().tz);
      const fields = base && found?.entry?.rrule ? { ...base, ...repeatFields(found.entry.rrule, found.entry.start) } : base;
      if (generation !== task || !allowed) return;
      if (!found || !fields) { error = 'calendar.notFound'; return; }
      target = null;
      keep = false;
      const followed = host.follows.find((f) => f.id === copy.follow), address = communityAddress(found), hash = share.sourceContentHash(found), ends = share.sourceEndMs(found);
      begin({ hasEnd: false, ...fields }, {
        source: {
          follow: copy.follow, address, seenId: found.id, seenCreatedAt: found.createdAt, ...(Number.isFinite(ends) ? { endsAt: Math.floor(ends / 1000) } : {}),
          // A manual copy carries the same `source` key an automatic one does (spec 09 §13, C.2), so sharing the follow later finds it.
          ...(followed ? { key: share.sourceKey(share.followAddress(followed), share.sourceAddress(found)) } : {}), ...(hash ? { hash } : {}),
        },
        existing: copy.owner && copy.item ? { owner: copy.owner, id: copy.item } : null,
      });
    })().catch(() => {
      if (generation === task) error = 'capture.invalid';
    });
  });
  $effect(() => {
    const token = page.state?.calendarShare;
    const owner = shell.snap.session;
    if (import.meta.env.VITE_FATHOM_TARGET !== 'android' || !allowed || !owner || !token || consumed === token) return;
    consumed = token;
    const task = ++generation;
    void (async () => {
      const { calendarShare, shareSession } = await import('../../../platform/android/calendar-capture');
      const payload = await calendarShare.take({ session:shareSession(owner), id: token });
      if (generation !== task || !allowed) return;
      review = null;
      origin = null;
      target = null;
      matches = [];
      choices = [];
      keep = false;
      photo = null;
      text = '';
      pageOriginal = null;
      if (payload.text !== undefined) text = payload.text;
      else if (payload.bytes) {
        const data = Uint8Array.from(atob(payload.bytes), (c) => c.charCodeAt(0));
        await loadFile(
          new File([data], 'shared', { type: payload.mime === 'application/ics' ? 'text/calendar' : payload.mime }),
        );
      }
    })().catch(() => {
      if (generation === task) error = 'capture.invalid';
    });
  });
  const modelSource = $derived(photo ?? (text.trim() && !/^\s*BEGIN:VCALENDAR/im.test(text) ? text : null));
  let controller: AbortController | null = null;
  const link = $derived(pageOriginal === null ? findLink(text) : undefined);
  $effect(() => {
    if (!photo) {
      image = '';
      return;
    }
    const url = URL.createObjectURL(photo);
    image = url;
    return () => URL.revokeObjectURL(url);
  });
  onDestroy(() => {
    generation++;
    controller?.abort();
  });
  function failure(e: unknown) {
    error = e instanceof Error && e.message === 'Unsupported repeat' ? 'capture.repeatUnsupported' : 'capture.invalid';
  }
  function begin(fields: CaptureFields, from: CopyOrigin | null = null) {
    if (!allowed) return;
    origin = from;
    matches = [];
    accepted = '';
    error = null;
    const recorder = copyRecorder(from, async (link) => {
      const db = shell.db, profile = shell.snap.profile;
      if (!db || !profile) return;
      const { setCopyLink } = await import('../../../app/communities');
      await setCopyLink(db, profile.id, link);
    }, undefined, async (owner, event, key) => {
      const session = shell.snap.session;
      if (!session) return;
      const [{ sessionPort }, { tagSource }] = await Promise.all([import('../community/share-port'), import('../community/share-run')]);
      await tagSource(sessionPort(session, viewer, () => shell.editsHeld), owner, event, key);
    });
    review = {
      fields,
      check(form) {
        const session = shell.snap.session;
        if (!session || !allowed) return false;
        try {
          const found = matchingEvents(session, viewer, form);
          offered = JSON.stringify([form, found.map((row) => [row.key, row.source.lastFactId])]);
          if (!found.length || offered === accepted) return true;
          matches = found;
          updated = {
            summary: form.summary,
            startDate: form.startDate,
            startTime: form.startTime,
            zone: form.zone,
            allDay: form.allDay,
            ...(form.location ? { location: form.location } : {}),
            ...(form.description ? { description: form.description } : {}),
            ...(form.hasEnd ? { hasEnd: true, endDate: form.endDate, endTime: form.endTime, endZone: form.endZone } : {}),
          };
          void tick().then(() => choiceHeading?.focus());
        } catch {
          error = 'calendar.unavailable';
        }
        return false;
      },
      original: async (snap, person, id) =>
        keep ? privateOriginal(snap, person, id, photo ?? pageOriginal ?? text, t('capture.original')) : undefined,
      ...(from?.source.key ? { source: from.source.key } : {}),
      ...(recorder ? { saved: recorder } : {}),
    };
  }
  function reviewInput() {
    if (!allowed || busy) return;
    origin = null;
    try {
      choices = /^\s*BEGIN:VCALENDAR/im.test(text) ? readIcs(text, deviceClock().tz) : [readPost(text, todayLocal())];
      if (choices.length === 1) begin(choices[0]!);
    } catch (e) {
      failure(e);
    }
  }
  async function loadFile(file?: File) {
    if (!file || !allowed || busy) return;
    error = null;
    origin = null;
    choices = [];
    keep = false;
    pageOriginal = null;
    if (['image/jpeg', 'image/png', 'image/webp'].includes(file.type) && file.size <= 16 * 1024 * 1024) {
      photo = file;
      text = '';
      return;
    }
    if (
      file.size > MAX_ICS ||
      (!/\.(ics|txt)$/i.test(file.name) && !['text/calendar', 'text/plain'].includes(file.type))
    ) {
      error = 'capture.invalid';
      return;
    }
    const current = ++generation;
    try {
      busy = true;
      const value = await file.text();
      if (current !== generation || !allowed) return;
      photo = null;
      if (/\.ics$/i.test(file.name) || file.type === 'text/calendar' || /^\s*BEGIN:VCALENDAR/im.test(value)) {
        const events = readIcs(value, deviceClock().tz);
        text = value;
        choices = events;
        if (events.length === 1) begin(events[0]!);
      } else if (value.length <= MAX_POST) text = value;
      else error = 'capture.invalid';
    } catch (e) {
      failure(e);
    } finally {
      busy = false;
    }
  }
  function takeTransfer(transfer: DataTransfer | null) {
    if (!transfer || !allowed || busy || review) return;
    if (transfer.files.length) {
      if (transfer.files.length === 1) void loadFile(transfer.files[0]);
      else error = 'capture.oneFile';
      return;
    }
    const value = transfer.getData('text/plain') || transfer.getData('text/uri-list');
    if (value.length > MAX_POST) { error = 'capture.invalid'; return; }
    if (value) {
      origin = null;
      text = value;
      photo = null;
      choices = [];
      pageOriginal = null;
      error = null;
    }
  }
  function drop(e: DragEvent) {
    e.preventDefault();
    takeTransfer(e.dataTransfer);
  }
  async function readLink() {
    if (!allowed || !link || busy) return;
    const address = link,
      current = ++generation;
    busy = true;
    error = null;
    const task = new AbortController();
    controller = task;
    const timer = setTimeout(() => task.abort(), 15000);
    try {
      const { readPage } = await import('./read-page');
      const body = await readPage(address, task.signal);
      if (!body || body.length + address.length + 1 > MAX_POST) throw new Error('Page unavailable');
      if (current === generation && allowed) {
        pageOriginal = text;
        text = body + '\n' + address;
        choices = [];
      }
    } catch {
      if (current === generation) error = 'capture.pageFailed';
    } finally {
      clearTimeout(timer);
      task.abort();
      busy = false;
    }
  }
  function update(row: CalendarEventRow) {
    target = row;
    begin(updated, origin);
  }
  onMount(() => {
    const paste = (e: ClipboardEvent) => {
      if (review || !allowed || busy) return;
      if (!e.clipboardData?.files.length && e.target instanceof Element && e.target.closest('textarea,input,[contenteditable]')) return;
      e.preventDefault();
      takeTransfer(e.clipboardData);
    };
    window.addEventListener('paste', paste);
    return () => window.removeEventListener('paste', paste);
  });
</script>
<svelte:window ondragover={(e)=>e.preventDefault()} ondrop={drop}/>
<svelte:head><title>{t('capture.action')}</title></svelte:head>
{#if !allowed}
  <p role="status">{t(live.value ? (page.state?.communityCopy && !shell.editsHeld && live.value.ledger.record.guardians.some((g) => g.pubkey === viewer) ? 'calendar.audience.managerCreates' : 'calendar.noPermission') : 'common.loading')}</p>
{:else}
  {#if error}<p role="alert">{t(error)}</p>{/if}
  {#if !review && page.state?.communityCopy && !error}
    <a href={calendarBackTarget(page.url.searchParams) ?? '/calendar'}>{t('calendar.back')}</a>
    <p role="status">{t('common.loading')}</p>
  {:else if !review}
    <a href={calendarBackTarget(page.url.searchParams) ?? '/calendar'}>{t('calendar.back')}</a>
    <h1 tabindex="-1" use:focusOnMount>{t('capture.action')}</h1>
    <label for="capture-post">{t('capture.post')}</label>
    <textarea id="capture-post" rows="7" maxlength={MAX_POST} bind:value={text} disabled={busy} oninput={()=>{choices=[];photo=null;origin=null;}}></textarea>
    {#if link?.startsWith('https:')}
      <div class="read-page"><bdi>{link}</bdi><button type="button" disabled={busy} onclick={readLink}>{t('capture.readPage')}</button></div>
    {/if}
    <label>{t('capture.file')}<input type="file" accept=".ics,.txt,text/calendar,text/plain,image/jpeg,image/png,image/webp" disabled={busy} onchange={(e)=>void loadFile(e.currentTarget.files?.[0])}/></label>
    <label>{t('capture.camera')}<input type="file" accept="image/*" capture="environment" disabled={busy} onchange={(e)=>void loadFile(e.currentTarget.files?.[0])}/></label>
    {#if photo}
      <img src={image} alt={t('capture.poster')}/>
      {#if !modelState.selection}<p>{t('capture.photoHelp')} <a href="/settings/models">{t('models.title')}</a></p>{/if}
    {/if}
    {#if modelSource && modelState.selection && shell.snap.session}
      {#key shell.snap.session}<PosterReader source={modelSource} session={shell.snap.session} selection={modelState.selection} onread={(fields)=>{choices=fields;if(fields.length===1)begin(fields[0]!);}}/>{/key}
    {/if}
    {#if choices.length>1}
      <p>{t('capture.choose')}</p>
      {#each choices as item}<button type="button" onclick={()=>begin(item)}>{item.summary || t('calendar.newEvent')} {item.startDate}</button>{/each}
    {:else}<button class="primary" type="button" disabled={busy || (!text.trim() && !photo)} onclick={reviewInput}>{t('capture.review')}</button>{/if}
  {:else}
    {#if image}<img src={image} alt={t('capture.poster')}/>{/if}
    {#if !origin && (photo || text.length<=MAX_POST)}<label class="keep"><input type="checkbox" bind:checked={keep}/>{t('capture.keep')}</label>{/if}
    {#if matches.length}
      <section class="matches">
        <h2 tabindex="-1" bind:this={choiceHeading}>{t('capture.duplicate')}</h2>
        {#each matches as row (row.key)}
          <p>{row.summary} · {row.date}{'time' in row.start ? ' '+row.start.time : ''}</p>
          {#if row.canEdit}<button type="button" onclick={()=>update(row)}>{t('capture.update',{title:row.summary})}</button>{/if}
        {/each}
        <button type="button" onclick={()=>{accepted=offered;matches=[];}}>{t('capture.keepBoth')}</button>
      </section>
    {/if}
    {#key review}<CalendarEditor capture={review} owner={target?.owner ?? origin?.existing?.owner} eventId={target?.id ?? origin?.existing?.id}
      scope={target?.source.event.rrule ? 'occurrence' : 'series'} recurrenceId={target?.recurrenceId}/>{/key}
  {/if}
{/if}
<style>
  .read-page { display:flex; align-items:center; gap:.5rem; flex-wrap:wrap; overflow-wrap:anywhere; }
  textarea,label { display:block; margin-block:.75rem; }
  textarea { width:100%; max-width:46rem; font:inherit; }
  input[type=file] { display:block; max-width:100%; min-height:44px; }
  img { display:block; max-width:min(100%,32rem); max-height:50vh; object-fit:contain; }
  .matches,.keep { padding:1rem; background:var(--surface); color:var(--text); }
  .keep { display:flex; align-items:center; gap:.5rem; }
</style>
