<script lang="ts">
  import { onDestroy, tick } from 'svelte';
  import { parseCommunityLink } from '../../core/calendar/community-link';
  import { hasPcalCode, parsePcalLink } from '../../core/calendar/pcal-link';
  import { FOLLOWS_MAX, type Follow } from '../../app/communities';
  import { CommunityHost } from '../calendar/community/host.svelte';
  import { shortKey, timeLabel } from '../calendar/community/labels';
  import { lazyPort } from '../calendar/community/share-port';
  import ConfirmDialog from '../log/ConfirmDialog.svelte';
  import { focusOnMount } from '../setup/focus';
  import { shell } from '../shell/shell.svelte';
  import { t, type MessageId } from '../t';
  import StopShare from './StopShare.svelte';
  import ShareWithChildren from './ShareWithChildren.svelte';
  import { communityFollows } from './community-follows.svelte';
  import { personal } from './personal-words';
  import { serverText } from './sync-status';
  import { sessionKeys } from '../calendar/community/session-keys';

  // Settings, Community calendars (spec 09 §13, 14 §10): follow a public calendar by its link, switch its layer on or off, stop following. A pasted or scanned link is
  // shown for what it says, offline; only "Follow" contacts anything, and then only the relays that link names. Nothing about the family is sent.
  const profileId = $derived(shell.snap.profile?.id), role = $derived(shell.snap.profile?.role);
  let host = $state.raw<CommunityHost | null>(null);
  $effect(() => {
    const db = shell.db, id = profileId, kind = role;
    if (!db || !id || !kind || kind === 'child') return;
    // The effect depends on the profile only: the open session is read when the host needs it, so a new session snapshot never rebuilds the host (and closes the form being filled in).
    const next = new CommunityHost({ db, profileId: id, role: kind, keys: sessionKeys(id), port: lazyPort(id, () => ({ session: shell.snap.session, person: shell.snap.profile?.person ?? '', profileId: shell.snap.profile?.id ?? null }), () => shell.editsHeld) });
    host = next;
    void next.load().then(() => next.refreshPlans());
    return () => { next.close(); host = null; };
  });
  $effect(() => { if (host && profileId && host.ready) communityFollows.set(profileId, host.follows); });
  onDestroy(() => { scanning?.abort(); });

  let text = $state('');
  // A private calendar's code (spec 09 B.8) is read as one whenever the text holds `fathom-calendar:`; anything else is read as a public calendar's link.
  const isCode = $derived(hasPcalCode(text));
  const parsed = $derived(text.trim() && !isCode ? parseCommunityLink(text) : null);
  const coded = $derived(text.trim() && isCode ? parsePcalLink(text) : null);
  let problem = $state<MessageId | null>(null);
  let notice = $state<MessageId | null>(null);
  let busy = $state(false);
  let stopping = $state<Follow | null>(null);
  let stopFailed = $state(false);
  // A follow shared with children is stopped through its own choice (C.4): either "stop sharing" alone, or as the first step of "stop following".
  let stoppingShare = $state<{ follow: Follow; unfollow: boolean } | null>(null);
  const refusal: Record<'not-a-calendar' | 'no-relays' | 'invalid', MessageId> = { 'not-a-calendar': 'community.link.notCalendar', 'no-relays': 'community.link.noRelays', invalid: 'community.link.invalid' };

  async function follow(): Promise<void> {
    if (!host || !parsed?.ok || busy) return;
    busy = true; problem = null; notice = null;
    try {
      const result = await host.follow(parsed.link);
      if (!result) problem = 'community.saveFailed';
      else if (!result.ok) problem = 'community.limit';
      else { if (!result.added) notice = 'community.already'; text = ''; }
    } catch { problem = 'community.saveFailed'; }
    finally { busy = false; }
  }
  async function followCode(): Promise<void> {
    if (!host || !coded?.ok || busy) return;
    const link = coded.link;
    const before = host.follows.find((f) => f.type === 'private' && f.pub === link.pub);
    busy = true; problem = null; notice = null;
    try {
      const result = await host.followCode(link);
      if (!result) problem = 'community.saveFailed';
      else if (!result.ok) problem = result.reason === 'limit' ? 'community.limit' : 'community.saveFailed';
      else {
        if (!result.added) notice = result.updated && before?.type === 'private' && link.n > before.n ? 'community.code.updated' : link.n < result.follow.n ? 'community.code.older' : 'community.already';
        text = '';
      }
    } catch { problem = 'community.saveFailed'; }
    finally { busy = false; }
  }
  async function toggle(follow: Follow, on: boolean): Promise<void> {
    try { await host?.setOn(follow.id, on); problem = null; } catch { problem = 'community.saveFailed'; }
  }
  async function stop(): Promise<void> {
    const follow = stopping;
    stopping = null;
    if (!follow || !host) return;
    stopFailed = false;
    try { await host.stop(follow.id); } catch { stopFailed = true; }
  }
  const askStop = (follow: Follow): void => { stopFailed = false; if (follow.share) stoppingShare = { follow, unfollow: true }; else stopping = follow; };

  // The camera: the same scanner as device set-up, asked for a calendar link instead (platform/browser/device-setup-camera.ts).
  let scanning = $state.raw<AbortController | null>(null);
  let video = $state<HTMLVideoElement>();
  let scanProblem = $state<MessageId | null>(null);
  let unusable = $state(false);
  async function scan(): Promise<void> {
    if (scanning || busy) return;
    const abort = new AbortController();
    scanning = abort; scanProblem = null; unusable = false;
    await tick();
    try {
      const camera = await import('../../platform/browser/device-setup-camera');
      const link = await camera.captureCommunityCamera({ video: video!, signal: abort.signal, onUnusableCode: () => { unusable = true; } }, (code) => parseCommunityLink(code).ok || parsePcalLink(code).ok);
      text = link;
    } catch (error) {
      const reason = (error as { reason?: string } | null)?.reason;
      if (reason === 'camera-stopped') scanProblem = 'community.scan.stopped';
      else if (!abort.signal.aborted) scanProblem = 'community.scan.noCamera';
    } finally {
      if (scanning === abort) scanning = null;
    }
  }
  const lastUpdated = (follow: Follow): string => follow.readAt === null ? t('community.neverUpdated') : t('community.updated', { time: timeLabel(follow.readAt) });
</script>

<svelte:head><title>{t('settings.communities')}</title></svelte:head>
<h1 tabindex="-1" use:focusOnMount>{t('settings.communities')}</h1>
<p>{t(personal('community.intro', 'solo.community.intro'))}</p>
<p>{t(personal('community.privacy', 'solo.community.privacy'))}</p>
<p>{t(personal('community.code.privacy', 'solo.community.code.privacy'))}</p>
<p class="help">{t('community.deviceOnly')}</p>

<section aria-labelledby="community-add">
  <h2 id="community-add">{t('community.follow')}</h2>
  <div class="field">
    <label for="community-link">{t('community.link')}</label>
    <textarea id="community-link" rows="3" maxlength="8192" spellcheck="false" autocomplete="off" aria-describedby="community-link-help community-code-help" bind:value={text} disabled={busy}></textarea>
    <p class="help" id="community-link-help">{t('community.link.help')}</p>
    <p class="help" id="community-code-help">{t('community.code.help')}</p>
  </div>
  <div class="actions">
    <button type="button" onclick={() => void scan()} disabled={scanning !== null || busy || !host}>{t('community.scan')}</button>
  </div>
  {#if scanning}
    <p role="status">{t('community.scan.hold')}</p>
    <!-- svelte-ignore a11y_media_has_caption (a silent live camera preview has no audio) -->
    <video class="camera-preview" bind:this={video} muted playsinline aria-label={t('community.scan.hold')}></video>
    {#if unusable}<p role="status">{t('community.scan.unusable')}</p>{/if}
    <div class="actions"><button type="button" onclick={() => scanning?.abort()}>{t('common.cancel')}</button></div>
  {/if}
  {#if scanProblem}<p class="problem" role="alert">{t(scanProblem)}</p>{/if}
  <div aria-live="polite">
    {#if parsed && !parsed.ok}<p class="problem">{t(refusal[parsed.reason])}</p>{/if}
    {#if coded && !coded.ok}<p class="problem">{t('community.code.invalid')}</p>{/if}
  </div>
  {#if parsed?.ok}
    <div class="notice" role="group" aria-labelledby="community-preview">
      <h3 id="community-preview">{t('community.preview')}</h3>
      <p>{t('community.preview.calendar', { name: serverText(parsed.link.identifier) })}</p>
      <p>{t('community.preview.organiser', { key: shortKey(parsed.link.publisher) })}</p>
      <p>{t('community.preview.relays')}</p>
      <ul class="plain">{#each parsed.link.relays as relay (relay)}<li><code dir="ltr">{serverText(relay)}</code></li>{/each}</ul>
      <p class="help">{t('community.preview.next')}</p>
      <div class="actions"><button type="button" class="primary" onclick={() => void follow()} disabled={busy || !host}>{t('community.follow')}</button></div>
    </div>
  {/if}
  {#if coded?.ok}
    <div class="notice" role="group" aria-labelledby="community-code-preview">
      <h3 id="community-code-preview">{t('community.preview')}</h3>
      <p>{t('community.code.preview')}</p>
      <p>{t('community.preview.relays')}</p>
      <ul class="plain">{#each coded.link.relays as relay (relay)}<li><code dir="ltr">{serverText(relay)}</code></li>{/each}</ul>
      <p class="help">{t('community.code.next')}</p>
      <div class="actions"><button type="button" class="primary" onclick={() => void followCode()} disabled={busy || !host}>{t('community.follow')}</button></div>
    </div>
  {/if}
  {#if problem}<p class="problem" role="alert">{problem === 'community.limit' ? t(problem, { count: String(FOLLOWS_MAX) }) : t(problem)}</p>{/if}
  {#if notice}<p role="status">{t(notice)}</p>{/if}
</section>

<section aria-labelledby="community-list">
  <h2 id="community-list">{t('community.following')}</h2>
  {#if !host || !host.ready}<p role="status">{t('common.loading')}</p>
  {:else if host.follows.length === 0}<p>{t('community.none')}</p>
  {:else}
    <ul class="plain rows">
      {#each host.follows as follow (follow.id)}
        <li class="community">
          <div class="row-main"><span class="row-name"><bdi>{follow.title}</bdi></span></div>
          <label class="choice"><input type="checkbox" checked={follow.on} onchange={(e) => void toggle(follow, e.currentTarget.checked)} />{t('community.show', { title: follow.title })}</label>
          <!-- B1-M1: a private follow with no key for its code asks for the code again; "last updated" would describe an empty layer. -->
          {#if host.views[follow.id]?.private?.noKey}<p class="row-meta">{t('community.private.noKey')}</p>
          {:else}<p class="row-meta">{lastUpdated(follow)}{#if follow.failed && follow.on}{' · '}{t('community.readFailed', { title: follow.title })}{/if}</p>{/if}
          {#if host.reading.has(follow.id)}<p class="row-meta" role="status">{t('community.reading', { title: follow.title })}</p>{/if}
          {#if follow.type === 'private'}{@const state = host.views[follow.id]?.private}
            {#if follow.stopped || state?.stopped}<p class="row-meta">{t('community.private.stopped')}</p>
            {:else if follow.seenN || state?.newCode}<p class="row-meta">{t('community.private.newCode')}</p>{/if}
            {#if (state?.unreadable ?? 0) > 0}<p class="row-meta">{state?.unreadable === 1 ? t('community.private.unreadable.one') : t('community.private.unreadable.many', { count: String(state?.unreadable ?? 0) })}</p>{/if}
          {/if}
          {#if (host.views[follow.id]?.calendar?.leftOut ?? 0) > 0}<p class="row-meta">{(host.views[follow.id]?.calendar?.leftOut ?? 0) === 1 ? t('community.leftOut.one') : t('community.leftOut.many', { count: String(host.views[follow.id]?.calendar?.leftOut ?? 0) })}</p>{/if}
          <p class="row-meta">{t('community.relays')}</p>
          <ul class="plain">{#each follow.relays as relay (relay)}<li class="row-meta"><code dir="ltr">{serverText(relay)}</code></li>{/each}</ul>
          <div class="row-actions"><button type="button" class="danger" onclick={() => askStop(follow)}>{t('community.stop')}</button></div>
          {#if stoppingShare?.follow.id === follow.id}<StopShare {host} {follow} unfollow={stoppingShare.unfollow} ondone={() => (stoppingShare = null)} />
          {:else}<ShareWithChildren {host} {follow} onstop={(f) => (stoppingShare = { follow: f, unfollow: false })} />{/if}
        </li>
      {/each}
    </ul>
    {#if stopFailed}<p class="problem" role="alert">{t('community.saveFailed')}</p>{/if}
  {/if}
</section>
<p><a href="/calendar">{t('calendar.back')}</a></p>
{#if stopping}<ConfirmDialog message={t(personal('community.stop.confirm', 'solo.community.stop.confirm'), { title: stopping.title })} confirmLabel={t('community.stop')} onconfirm={() => void stop()} oncancel={() => (stopping = null)} />{/if}

<style>
  textarea { display: block; width: 100%; font: inherit; }
  .camera-preview { display: block; max-width: 100%; width: 20rem; aspect-ratio: 4 / 3; background: var(--surface-2); border-radius: var(--radius); }
  code { overflow-wrap: anywhere; }
  li.community { display: block; }
</style>
