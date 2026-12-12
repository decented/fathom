<script lang="ts">
  import { openableProfiles } from '../profile/openable-profiles';
  import type { Snippet } from 'svelte';
  import { MediaQuery } from 'svelte/reactivity';
  import { innerHeight as viewportHeight, innerWidth as viewportWidth } from 'svelte/reactivity/window';
  import { page } from '$app/state';
  import { RESTORE_RECOVER_ID } from '../../app/device-db';
  import { finishingView } from '../backup/finishing';
  import { type MessageId, t } from '../t';
  import type { familyHost } from '../settings/family-host.svelte';
  import { watchArrivals } from '../log/blob-arrivals';
  import { isActive, PRIMARY_NAV, SETTINGS_NAV } from './nav';
  import { lazyParts, part } from './lazy-part.svelte';
  import { shell } from './shell.svelte';
  import RemovedNotice from '../setup/RemovedNotice.svelte';
  import SignerAgainLine from '../settings/SignerAgainLine.svelte';
  import SignerAskLine from '../settings/SignerAskLine.svelte';
  import NavIcon from './NavIcon.svelte';
  import PersonChip from './PersonChip.svelte';
  import SyncIndicator from './SyncIndicator.svelte';

  // The signed-in frame (spec 15 §1): header with the person chip, the sync indicator and the read-only banner; a bottom bar on a phone and
  // a side bar on a desktop. The pages put their list and detail side by side with the `.split` container (theme.css).
  let { children, onhandover }: { children: Snippet; onhandover: () => void } = $props();

  // Spec 05 §6: blobs fetched from the media servers reach the views that show them.
  const openSession = $derived(shell.snap.session);
  $effect(() => watchArrivals(openSession));
  const readOnly = $derived(shell.snap.sessionState?.readOnly === true);
  // Spec 01 §4 "Resuming, in detail": until a restored profile's recovery has finished the app says so and holds new saves; what it waits for is named.
  const finishing = $derived(shell.finishingRestore ? finishingView(shell.snap.sessionState?.scheduler.waiting.find((w) => w.what === RESTORE_RECOVER_ID)) : null);
  // The unreadable recovery note's way out (spec 01 §4 "Resuming, in detail"): Stop finishing warns first, then clears the note.
  let confirmingStop = $state(false);
  let stopFailed = $state(false);
  async function stopFinishing(): Promise<void> {
    try {
      const { familyHost } = await import('../settings/family-host.svelte');
      stopFailed = !(await familyHost.stopFinishingRestore());
    } catch (e) {
      console.error(e); // the code could not load
      stopFailed = true;
    }
    confirmingStop = false;
  }
  // The refused-for-good restore's way out (spec 01 §4 "A refusal there offers giving up"): Give this restore up asks first, then `abandonRestore`.
  let confirmingGiveUp = $state(false);
  let giveUpFailed = $state<MessageId | null>(null);
  async function giveUp(): Promise<void> {
    let r: Awaited<ReturnType<typeof familyHost.giveUpFinishingRestore>> | null = null;
    try { const { familyHost } = await import('../settings/family-host.svelte'); r = await familyHost.giveUpFinishingRestore(); } catch { /* shown as the failure below */ }
    confirmingGiveUp = false;
    giveUpFailed = r === null ? 'restore.finishing.giveUpFailed' : r === 'gone' ? null : r === 'too-late' ? 'setup.restore.giveUpRefused' : r === 'open-elsewhere' ? 'setup.restore.problem.openElsewhere' : 'restore.finishing.giveUpFailed';
  }
  const childView = $derived(shell.snap.profile?.role === 'guardian'
    ? shell.snap.people.find(person => person.pubkey === shell.snap.viewing && person.role === 'child')
    : undefined);
  const childHere = $derived(childView && openableProfiles(shell.snap).some(profile => profile.person === childView?.pubkey && profile.role === 'child'));
  let handingOver = $state(false);
  // Reserve scroll margins for the parts of the frame that actually stay pinned (WCAG 2.4.11).
  // At large text sizes, or with the keyboard open, the bars can fill the entire window. Let the top
  // controls scroll first, keeping the guardian warning in view. Let the dock scroll too if necessary.
  const phone = new MediaQuery('(max-width: 55.999rem)');
  let mastheadHeight = $state(0);
  let topHeight = $state(0);
  let dockHeight = $state(0);
  const height = $derived(viewportHeight.current ?? 0);
  // The Android keyboard shrinks the WebView. Its own caret scroll can then finish after
  // ours, with the text behind the dock. Let navigation scroll with the page until the
  // window grows back, even when focus moves straight from one field to another.
  let fullHeight = 0;
  let fullWidth = 0;
  let reducedForField = $state(false);
  $effect(() => {
    const active = document.activeElement;
    const width = viewportWidth.current ?? 0;
    const field = active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement;
    reducedForField = phone.current && field && width === fullWidth && height < fullHeight;
    if (!reducedForField) {
      fullHeight = height;
      fullWidth = width;
    }
  });
  const scrollTopBar = $derived(height > 0 && mastheadHeight + (phone.current ? dockHeight : 0) > height / 2);
  const pinnedTop = $derived(scrollTopBar ? Math.max(0, mastheadHeight - topHeight) : mastheadHeight);
  const scrollDock = $derived(phone.current && height > 0 && (reducedForField || pinnedTop + dockHeight > height * .55 || dockHeight > height * .4));
  $effect(() => {
    const root = document.documentElement.style;
    root.setProperty('--bar-top', `${pinnedTop}px`);
    root.setProperty('--bar-bottom', `${scrollDock || !phone.current ? 0 : dockHeight}px`);
    // The system keyboard, enlarged text or a rotation can cover an already focused field without a new focus event.
    const active = document.activeElement;
    if (height && active instanceof HTMLInputElement && active.matches('main input:focus-visible')) {
      scrollFieldClear(active);
    }
    return () => {
      root.removeProperty('--bar-top');
      root.removeProperty('--bar-bottom');
    };
  });
  // A text box or a date field that takes the keyboard focus is scrolled by the browser to show the caret or the part of the field, not the whole control with its ring, so a tall
  // textarea can be left with its bottom (and the ring) under the bottom bar, or the whole of it behind the bar. When the keyboard (not a tap or click, which the phone's own keyboard
  // handling moves) brings the focus into the page, the control is scrolled the way a Tab to a button is, honouring the margin theme.css gives it for the bars and the ring: to the
  // nearest edge when it fits the room between the bars with the full margin, centred between the bars when it fits only with the ring's own width (5px on paper, the room is 8), and,
  // when it is taller than that, to its start edge only if that edge is outside the clear part of the window.
  const RING_ROOM = 8; // theme.css --ring-room
  const RING_LEAST = 5; // the outline on paper: 3px and its 2px offset
  let byKeyboard = false;
  function handleMainFocus(event: FocusEvent): void {
    const el = event.target;
    // WebView can finish sizing the first page without a resize event. Measure before the
    // keyboard opens so that its first resize isn't mistaken for a rotation. Moving between
    // fields with the keyboard already open must keep the original, unobscured height.
    if (!reducedForField && (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) {
      fullWidth = window.innerWidth;
      fullHeight = window.innerHeight;
    }
    // A date or time field is the focus's host while a part inside it has the ring, and does not always match :focus-visible itself (it does not when Shift+Tab enters it).
    if (!byKeyboard || !(el instanceof HTMLElement) || !(el.matches(':focus-visible') || (el instanceof HTMLInputElement && /^(date|time|datetime-local|month|week)$/.test(el.type)))) return;
    scrollFieldClear(el);
  }
  function scrollFieldClear(el: HTMLElement): void {
    // After the browser's own scroll for the focus (which it makes in the next rendering update, after this event has been handled), so that this one has the last word.
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (document.activeElement !== el) return;
      const style = getComputedStyle(el);
      const top = parseFloat(style.scrollMarginTop) || 0;
      const bottom = parseFloat(style.scrollMarginBottom) || 0;
      const box = el.getBoundingClientRect();
      const room = innerHeight - Math.max(0, top - RING_ROOM) - Math.max(0, bottom - RING_ROOM) - box.height;
      const block = room >= 2 * RING_ROOM ? 'nearest' : room >= 2 * RING_LEAST ? 'center' : box.top < top || box.top >= innerHeight - bottom ? 'start' : null;
      if (block) el.scrollIntoView({ block, inline: 'nearest' });
    }));
  }
  const canSwitch = $derived(shell.snap.profiles.length > 1);
  $effect(() => {
    const session = openSession;
    if (!session || session.closed || session.profile.role !== 'child') return;
    let active = true, stop = () => {};
    void import('../calendar/local-audience').then(module => {
      if (active && !session.closed) stop = module.watchLocalAudience(session);
    });
    return () => { active = false; stop(); };
  });
</script>

<svelte:window onkeydown={() => (byKeyboard = true)} onpointerdown={() => (byKeyboard = false)} />

<div class="frame" data-colour={shell.snap.profile?.colour}>
  <a class="skip" href="#main">{t('nav.skip')}</a>

  <div class="masthead" class:scrolling={scrollTopBar} bind:offsetHeight={mastheadHeight} style:--header-height={`${topHeight}px`}>
  <header class="top" bind:offsetHeight={topHeight}>
    <PersonChip />
    {#if shell.snap.profile}<span class="brand">{t('profile.fathom', { name: shell.snap.profile.name })}</span>{/if}
    {#if canSwitch}
      <button type="button" class="switch" onclick={() => (handingOver = true)}>
        {phone.current && childHere && childView ? t('family.handTo', { child: childView.name }) : t('profile.switch')}
      </button>
    {/if}
    <SyncIndicator />
  </header>

  {#if shell.snap.profile && childView}
    <aside class="view-ribbon">
      <span>{t('family.viewingRibbon', { guardian: shell.snap.profile.name, child: childView.name })}</span>
      {#if childHere && !phone.current}<button type="button" onclick={() => (handingOver = true)}>{t('family.handTo', { child: childView.name })}</button>{/if}
    </aside>
  {/if}
  </div>
  {#if readOnly}
    <div class="banner" role="status">{t('sync.readOnly')}</div>
  {/if}
  {#if lazyParts.failed}
    <div class="banner" role="status">{t('shell.partFailed')} <button type="button" onclick={() => location.reload()}>{t('boot.reload')}</button></div>
  {/if}
  <!-- spec 02 §2: a recovery left an old device of a child that it could not close (no guardian link); the guardian confirms what removing it cuts in Settings, Devices. -->
  {#await part(import('../settings/CutsBanner.svelte')) then banner}{#if banner}<banner.default />{/if}{/await}
  <!-- spec 09 B.6: a removed device could read a shared calendar, so its code needs replacing (Settings, Calendars asks). -->
  {#if shell.snap.profile && shell.snap.profile.role !== 'child'}{#await part(import('../settings/CompromisedBanner.svelte')) then banner}{#if banner}<banner.default />{/if}{/await}{/if}
  {#if finishing}
    <div class="banner" role="status">
      {#if finishing.id === 'restore.finishing.waiting' || finishing.id === 'restore.finishing.final'}{t(finishing.id, { reason: t(finishing.reason) })}{:else}{t(finishing.id)}{/if}
      {#if finishing.retry}<button type="button" onclick={() => shell.retryWork()}>{t('restore.finishing.retry')}</button>{/if}
      {#if 'giveUp' in finishing}
        {#if confirmingGiveUp}
          <p>{t('setup.restore.giveUpBody')}</p>
          <button type="button" onclick={() => void giveUp()}>{t('setup.restore.giveUpConfirm')}</button>
          <button type="button" onclick={() => (confirmingGiveUp = false)}>{t('setup.remove.keep')}</button>
        {:else}
          <button type="button" onclick={() => (confirmingGiveUp = true)}>{t('setup.restore.giveUp')}</button>
        {/if}
        {#if giveUpFailed}<p role="alert">{t(giveUpFailed)}</p>{/if}
      {/if}
      {#if 'stop' in finishing}
        {#if confirmingStop}
          <p>{t('restore.finishing.stopWarning')}</p>
          <button type="button" onclick={() => void stopFinishing()}>{t('restore.finishing.stopConfirm')}</button>
          <button type="button" onclick={() => (confirmingStop = false)}>{t('restore.finishing.stopKeep')}</button>
        {:else}
          <button type="button" onclick={() => (confirmingStop = true)}>{t('restore.finishing.stop')}</button>
        {/if}
        {#if stopFailed}<p role="alert">{t('restore.finishing.stopFailed')}</p>{/if}
      {/if}
    </div>
  {/if}

  <nav class="nav" class:scrolling={scrollDock} aria-label={t('nav.primary')} bind:offsetHeight={dockHeight}>
    <ul>
      {#each PRIMARY_NAV as item (item.href)}
        <li>
          <a href={item.href} aria-current={isActive(item.href, page.url.pathname) ? 'page' : undefined}>
            <NavIcon href={item.href} /><span>{t(item.label)}</span>
          </a>
        </li>
      {/each}
      <li class="wide-only">
        <a href={SETTINGS_NAV.href} aria-current={isActive(SETTINGS_NAV.href, page.url.pathname) ? 'page' : undefined}>
          <NavIcon href={SETTINGS_NAV.href} /><span>{t(SETTINGS_NAV.label)}</span>
        </a>
      </li>
    </ul>
  </nav>

  <main id="main" tabindex="-1" onfocusin={handleMainFocus}>
    <RemovedNotice />
    {#if import.meta.env.VITE_FATHOM_TARGET === 'android'}
      {#await part(import('../calendar/capture/AndroidShare.svelte')) then share}{#if share}<share.default />{/if}{/await}
    {/if}
    {#if !page.url.pathname.startsWith('/settings/this-device')}<SignerAgainLine />{/if}
    <div class:today-page={page.url.pathname === '/'} class:paper={page.url.pathname !== '/'} class:page-sheet={page.url.pathname !== '/'}>{@render children()}</div>
    <SignerAskLine />
  </main>

  <!-- The family flows' confirmation and child-pairing dialogs (spec 01 §2, 15 §3; plan Task 19). They sit behind the app lock with the rest of the frame. -->
  {#await part(import('../settings/FamilyDialogs.svelte')) then dialogs}{#if dialogs}<dialogs.default />{/if}{/await}
  {#if handingOver && canSwitch}
    {#await part(import('./HandoverDialog.svelte')) then hand}
      {#if hand}<hand.default confirm={onhandover} cancel={() => (handingOver = false)} />{/if}
    {/await}
  {/if}
  <!-- The reminder scheduler (calendar recurrence and the notification plumbing) loads after the frame is up; it is not part of the first screen. -->
  {#await part(import('../reminders/ReminderHost.svelte')) then host}
    {#if host}<host.default />{/if}
  {/await}
  {#await part(import('../stamp/StampHost.svelte')) then host}{#if host}<host.default />{/if}{/await}
</div>

<style>
  .today-page { container: today-page / inline-size; }
  .page-sheet.paper { container: sheet / inline-size; }
  .frame {
    min-height: 100dvh;
    background: var(--table, var(--bg));
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: auto auto 1fr auto;
    grid-template-areas: 'top' 'banner' 'main' 'nav';
  }
  .masthead { grid-area: top; position: sticky; top: 0; z-index: 5; }
  .masthead.scrolling { position: relative; }
  .masthead.scrolling:has(.view-ribbon) { position: sticky; top: calc(-1 * var(--header-height)); }
  .view-ribbon {
    max-height: 40dvh;
    overflow-y: auto;
    overflow-wrap: anywhere;
    display: flex; align-items: center; justify-content: space-between;
    flex-wrap: wrap; gap: .5rem; padding: .6rem 1rem;
    background: var(--paper); color: var(--paper-ink); border-bottom: 2px solid var(--paper-edge);
  }
  .skip {
    position: absolute;
    left: 0.5rem;
    top: -4rem;
    z-index: 10;
    padding: 0.5rem 1rem;
    background: var(--surface);
    border: 2px solid var(--focus);
    border-radius: var(--radius);
  }
  .skip:focus {
    top: 0.5rem;
  }
  .top {
    --person-menu-max-width: calc(100vw - 2rem);
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
    padding: 0.25rem 1rem;
    background: var(--table-deep);
    color: var(--table-ink);
    border-bottom: 1px solid var(--table-edge);
    position: relative;
    z-index: 1;
  }
  .top :global(button), .top :global(.menu) { color: var(--text); }
  .top :global(.sync), .top :global(.sync .glyph) { color: var(--table-ink); }
  .top :global(.sync) { --ok: currentColor; --accent: currentColor; --text-muted: currentColor; --danger: currentColor; }
  .frame :global(:focus-visible) {
    outline: 3px solid var(--table-ink);
    box-shadow: 0 0 0 7px var(--table);
  }
  .frame :global(.paper :focus-visible), .top :global(.menu :focus-visible) {
    outline-color: var(--paper-ink);
    box-shadow: none;
  }
  .page-sheet { padding: clamp(0.75rem, 2vw, 2rem); min-width: 0; }
  .brand {
    min-width: 0;
    flex: 1 1 7rem;
    font: 750 1.3rem/1.15 var(--display);
    overflow-wrap: anywhere;
  }
  .switch {
    border-radius: 999px;
    font-size: 0.875rem;
  }
  .banner {
    grid-area: banner;
    padding: 0.75rem 1rem;
    background: var(--warn-bg);
    color: var(--warn-text);
    border-bottom: 1px solid var(--border);
  }
  main {
    grid-area: main;
    padding: 1rem;
    min-width: 0;
  }
  main:focus {
    outline: none;
  }
  .nav {
    grid-area: nav;
    z-index: 4;
    position: sticky;
    bottom: 0;
    background: var(--table-deep);
    border-top: 1px solid var(--table-edge);
    padding-bottom: env(safe-area-inset-bottom);
  }
  .nav ul {
    display: grid;
    grid-template-columns: repeat(5, minmax(0, 1fr));
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .nav li {
    flex: 1 1 auto;
    min-width: 0;
  }
  .nav a {
    display: flex;
    align-items: center;
    justify-content: center;
    min-height: var(--nav-height);
    padding: 0;
    text-align: center;
    color: var(--table-ink);
    text-decoration: none;
    font-weight: 500;
    border-top: 3px solid transparent;
    flex-direction: column;
    gap: 0.1rem;
    font-size: 0.875rem;
    line-height: 1.15;
  }
  /* The last resort when a word still does not fit (wide letters, text spacing of 0.12em): the word is cut with an ellipsis at the link's edge, whole and never broken across
     lines; the link's text, and so its accessible name, stays the full label. */
  .nav a span {
    display: block;
    max-width: 100%;
    padding-block: 0.05em;
    overflow: hidden;
    overflow-wrap: normal;
    word-break: normal;
    hyphens: manual;
    text-overflow: ellipsis;
  }
  .nav a[aria-current='page'] {
    border-top-color: currentColor;
    text-decoration: underline;
    text-underline-offset: 0.2em;
    font-weight: 700;
  }
  .wide-only {
    display: none;
  }

  /* On a phone the links share the bar's rows. Each is at least as wide as its longest word, so a label wraps between words and is never broken inside one, however the text was
     enlarged (the browser's zoom or the phone's font size, which do not change `rem` in a container query alike): when the five do not fit one row, the bar takes a second. */
  @media (max-width: 55.999rem) {
    /* Let the enlarged header scroll past the editor on phones. The child-view ribbon stays in view. */
    .frame:has(:global(.calendar-editor)) .masthead:not(:has(.view-ribbon)) { position: relative; }
    .frame:has(:global(.calendar-editor)) .masthead:not(:has(.view-ribbon)) ~ main { --bar-top: 0px; }
    .nav.scrolling { position: relative; }
    /* Let the text grow without losing most of a short line to the two layers of padding. */
    main { padding: min(1rem, 5vw); }
    .page-sheet { padding: min(.75rem, 3.75vw); }
    .top { padding-inline: min(1rem, 4vw); gap: min(.5rem, 2.5vw); }
    .brand { flex-basis: min(7rem, 50vw); font-size: clamp(1rem, 6vw, 1.3rem); }
    .top :global(.chip) { padding-inline: min(.75rem, 3vw); }
    .top :global(.sync) { padding-inline: 0; line-height: 1.2; }
    .top :global(.sync .glyph) { flex: none; }
    .nav :global(svg) { width: min(1.4rem, 26px); height: min(1.4rem, 26px); }
    .view-ribbon { padding: .3rem .5rem; font-size: .875rem; line-height: 1.25; }
    .nav ul { display: flex; flex-wrap: wrap; }
    .nav li { flex: 1 1 0; min-width: min-content; }
    .nav a { min-height: min(var(--nav-height), 56px); padding: 0 0.15rem; }
  }

  /* Desktop: a side bar, with the page beside it (spec 15 §1). */
  @media (min-width: 56rem) {
    .top {
      --person-menu-max-width: calc(100vw - var(--side-width) - 2rem);
    }
    .frame {
      grid-template-columns: var(--side-width) minmax(0, 1fr);
      grid-template-rows: auto auto 1fr;
      grid-template-areas: 'nav top' 'nav banner' 'nav main';
    }
    .nav {
      position: sticky;
      top: 0;
      bottom: auto;
      height: 100dvh;
      overflow-y: auto;
      border-top: none;
      border-right: 1px solid var(--table-edge);
      padding: 1rem 0.5rem;
    }
    .nav ul {
      display: flex;
      flex-direction: column;
      gap: 0.25rem;
    }
    .nav a {
      justify-content: center;
      align-items: flex-start;
      gap: 0.15rem;
      font-size: 1rem;
      padding: 0 1rem;
      border-top: none;
      border-left: 3px solid transparent;
      border-radius: var(--radius);
    }
    .nav a[aria-current='page'] {
      border-left-color: currentColor;
      color: var(--paper-ink);
      background: var(--paper);
    }
    .wide-only {
      display: block;
    }
    main {
      padding: 1.5rem min(2rem, 3.6vw);
    }
  }
</style>
