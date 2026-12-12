<script lang="ts">
  import { page } from '$app/state';
  import { goto } from '$app/navigation';
  import { calendarAccess } from '../../../app/audience-access';
  import { communityAddress } from '../../../app/communities';
  import { instantToWall, isWallTime, type CalendarTime } from '../../../core/calendar';
  import type { CommunityEvent } from '../../../core/calendar/community';
  import { blockText, lineText } from '../../../core/calendar/community-text';
  import { calendarEventDetail } from '../../../views/calendar';
  import { liveSnapshot } from '../../log/live.svelte';
  import { clockLabel, longDate } from '../../log/format';
  import { focusOnMount } from '../../setup/focus';
  import { personal } from '../../settings/personal-words';
  import { shell } from '../../shell/shell.svelte';
  import { t } from '../../t';
  import { deviceClock } from '../../plan/browser';
  import { calendarBackTarget, calendarEventHref, withCalendarFrom } from '../navigation';
  import { CommunityHost } from './host.svelte';
  import { timeLabel } from './labels';
  import { eventKey, placement } from './rows';
  import { sessionKeys } from './session-keys';

  // A followed community's event (spec 09 §13): read-only, from what this device already holds (no network). "Copy to family calendar" opens the capture review with the event's
  // details; nothing is saved until the guardian saves it there. No event text is put in the address.
  let { follow: followId, event: key }: { follow: string; event: string } = $props();
  const live = liveSnapshot();
  const back = $derived(calendarBackTarget(page.url.searchParams));
  const viewer = $derived(shell.snap.profile?.person ?? '');
  const profileId = $derived(shell.snap.profile?.id), role = $derived(shell.snap.profile?.role);
  let host = $state.raw<CommunityHost | null>(null);
  $effect(() => {
    const db = shell.db, id = profileId, kind = role;
    if (!db || !id || !kind || kind === 'child') return;
    const next = new CommunityHost({ db, profileId: id, role: kind, keys: sessionKeys(id) });
    let active = true;
    void next.load().then(() => { if (active) host = next; });
    return () => { active = false; next.close(); host = null; };
  });

  const follow = $derived(host?.follows.find((f) => f.id === followId));
  const view = $derived(follow ? host?.views[follow.id] : undefined);
  const found = $derived<CommunityEvent | undefined>(view?.events.find((e) => eventKey(e) === key));
  // "Already copied" only while that family event can still be opened by this person; an older copy that was deleted does not hide a newer one.
  const copied = $derived.by(() => {
    if (!host || !follow || !found || !live.value || !shell.snap.session) return undefined;
    const snap = live.value, access = calendarAccess(snap, shell.snap.session.fathom(), null), address = communityAddress(found);
    return host.state.copies.find((c) => c.follow === follow.id && c.address === address && calendarEventDetail(snap, viewer, c.owner, c.event, access) !== null);
  });
  // Whether this person may create a family event is judged by the capture review the button opens (the rule New event uses, app/calendar-audience.ts). It is not read here: a page of its own
  // that named that module would split it from its neighbours in the first download (scripts/size.mjs), and the review says why in words when the answer is no.
  const mayCopy = $derived(!shell.editsHeld && !!live.value);
  const zone = deviceClock().tz;

  const place = $derived(found ? placement(found, zone) : undefined);
  const dayLabel = (date: string): string => longDate(date);
  function original(event: CommunityEvent): ReturnType<typeof instantToWall> | undefined {
    if (event.allDay || !event.startZone || event.startZone === zone) return undefined;
    try { return instantToWall(event.startSeconds * 1000, event.startZone); } catch { return undefined; }
  }
  const away = $derived(found ? original(found) : undefined);
  const endWall = $derived.by(() => {
    if (!found || found.allDay || found.endSeconds === undefined) return undefined;
    try { return instantToWall(found.endSeconds * 1000, zone); } catch { return undefined; }
  });
  const startWall = $derived.by(() => {
    if (!found || found.allDay) return undefined;
    try { return instantToWall(found.startSeconds * 1000, zone); } catch { return undefined; }
  });
  const stamp = (time: CalendarTime): string => isWallTime(time) ? `${dayLabel(time.date)} · ${clockLabel(time.time)}` : dayLabel(time.date);
  function copyToFamily(): void {
    if (!follow || !found) return;
    void goto(withCalendarFrom('/calendar/new?capture=1', back), { state: { communityCopy: { follow: follow.id, event: key } } });
  }
</script>

<svelte:head><title>{found ? lineText(found.title) || t('nav.calendar') : t('nav.calendar')}</title></svelte:head>
<section>
  <a href={back ?? '/calendar'}>{t('calendar.back')}</a>
  {#if found && follow && place}
    <h1 tabindex="-1" use:focusOnMount><bdi>{lineText(found.title)}</bdi></h1>
    <p><bdi>{t(follow.type === 'private' ? 'community.event.private' : 'community.event.public', { community: follow.title })}</bdi></p>
    {#if found.entry?.status === 'cancelled'}<p>{t('calendar.cancelled')}</p>{/if}
    {#if found.allDay}
      <p>{t('calendar.allDay')}</p>
      <p><time datetime={place.date}>{dayLabel(place.date)}</time>{#if place.endDate !== place.date}<br />{t('calendar.untilDate', { date: dayLabel(place.endDate) })}{/if}</p>
    {:else if startWall}
      <p><time datetime={startWall.date}>{stamp(startWall)}</time>{#if endWall}<br />{t('calendar.untilDate', { date: stamp(endWall) })}{/if}</p>
      {#if away}<p>{t('calendar.originalZone', { zone: away.tz })}: {stamp(away)}</p>{/if}
    {/if}
    {#if found.entry?.rrule}<p>{t('community.event.repeats')}</p>{/if}
    {#if lineText(found.location ?? '')}<dl><dt>{t('calendar.location')}</dt><dd class="text"><bdi>{lineText(found.location ?? '')}</bdi></dd></dl>{/if}
    {#if blockText(found.description)}<p class="text description">{blockText(found.description)}</p>{/if}
    <p class="meta">{follow.readAt === null ? t('community.neverUpdated') : t('community.updated', { time: timeLabel(follow.readAt) })}</p>
    <div class="actions">
      {#if copied}<a class="button" href={calendarEventHref(copied.owner, copied.event, undefined, back)}>{t('community.event.copied')}</a>
      {:else if mayCopy}<button type="button" class="primary" onclick={copyToFamily}>{t(personal('community.event.copy', 'solo.community.event.copy'))}</button>{/if}
    </div>
  {:else}<h1 tabindex="-1" use:focusOnMount>{t('nav.calendar')}</h1><p role="status">{host || role === 'child' ? t('calendar.notFound') : t('common.loading')}</p>{/if}
</section>

<style>
  section { max-width:46rem; } h1:focus { outline:none; } h1 { overflow-wrap:anywhere; } .text { overflow-wrap:anywhere; } .description { white-space:pre-wrap; }
  .actions { display:flex; flex-wrap:wrap; gap:.75rem; margin-block:1.5rem; }
  .button { display:inline-flex; align-items:center; min-height:var(--target); padding:.5rem .8rem; border:1px solid var(--border); border-radius:var(--radius); text-decoration:none; color:var(--text); }
  .meta { color:var(--text-muted); font-size:.9rem; } dt { font-weight:600; } dd { margin:.4rem 0 1rem; }
</style>
