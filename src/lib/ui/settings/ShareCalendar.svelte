<script lang="ts">
  import { calendarAccess } from '../../app/audience-access';
  import { hitNames, shareNameHits, type NameHit } from '../../app/calendar-name-check';
  import { copiesLeftOut, createShare, familyRelays, newLink, reshareCompromised, shareStatus, stopSharing, takeOverPublishing, type ShareContext, type ShareResult, type ShareStatus } from '../../app/calendar-shares';
  import { cryptoRng } from '../../core';
  import { devices } from '../../views';
  import { namedCalendars } from '../../views/calendar';
  import { getLocale } from '../../paraglide/runtime.js';
  import ConfirmDialog from '../log/ConfirmDialog.svelte';
  import { liveSnapshot } from '../log/live.svelte';
  import { todayLocal } from '../log/browser';
  import { personNames } from '../person-names';
  import QrCode from '../setup/QrCode.svelte';
  import { qrPath } from '../setup/qr';
  import { focusOnMount } from '../setup/focus';
  import { shell } from '../shell/shell.svelte';
  import { t, type MessageId } from '../t';
  import { countLabel } from './format';
  import { canTakeOver, defaultRelays, isSuggestedRelay, nameHitLines, refusalMessage, relayHost, screenKind, statusLines, toggleRelay, type ShareLabels } from './share-screen';
  import { SUGGESTED_RELAYS } from './storage-form';

  // Settings, Calendars, a calendar, Share (spec 09 B.2, B.4 to B.7). The organiser chooses relays (of the family's, three ticked to begin with, one at least) and shares: a code and a QR
  // with the words of B.5. It then shows the status (last sent or the last failure in words, paused, every relay refusing, behind, who sends), and offers a new code and Stop sharing,
  // each after its confirmation. A share marked compromised (a device that could read it was removed) asks for new codes. The writing is `app/calendar-shares.ts`; the decisions are
  // `share-screen.ts`. The screen is not held secure: a screenshot of the code is a legitimate way to share it (m-11).
  let { calendar: calendarId }: { calendar: string } = $props();
  const live = liveSnapshot();
  const viewer = $derived(shell.snap.profile?.person ?? '');
  const snap = $derived(live.value);
  const calendar = $derived.by(() => {
    const session = shell.snap.session;
    return snap && session ? namedCalendars(snap, viewer, calendarAccess(snap, session.fathom(), null)).find((c) => c.owner === viewer && c.id === calendarId) ?? null : null;
  });
  const family = $derived(snap ? [...familyRelays(snap)] : []);
  const syncOn = $derived(snap?.ledger.record.storage.mode === 2);

  // `undefined` while the first read is under way.
  let status = $state.raw<ShareStatus | null | undefined>(undefined);
  let chosen = $state<string[] | null>(null);
  const relays = $derived(chosen ?? defaultRelays(family));
  let busy = $state(false);
  let problem = $state<MessageId | null>(null);
  let notice = $state<MessageId | null>(null);
  let copied = $state<boolean | null>(null);
  let warning = $state<NameHit[] | null>(null);
  let asking = $state<'new-code' | 'stop' | 'compromised' | null>(null);

  const context = (): ShareContext | null => {
    const session = shell.snap.session, profile = shell.snap.profile;
    // `today`: Share checks the caps in full (m3), aged-out events left out.
    return session && profile ? { f: session.fathom(), device: profile.device, rng: cryptoRng, today: todayLocal } : null;
  };
  async function refresh(): Promise<void> {
    const ctx = context();
    if (!ctx || !snap) return;
    try { const next = await shareStatus(ctx, calendarId); status = next; } catch { /* the next poll tries again */ }
  }
  // The status is not part of the snapshot (last sent, behind, what waits come from this device's record), so it is read again on every change and on a short timer.
  $effect(() => {
    void live.value;
    void refresh();
    const timer = setInterval(() => void refresh(), 2000);
    return () => clearInterval(timer);
  });

  const kind = $derived(snap && status !== undefined ? screenKind(syncOn, status) : null);
  const labels: ShareLabels = {
    device: (pubkey) => (shell.snap.profile && snap ? devices(snap, shell.snap.profile.person, shell.snap.profile.device).find((d) => d.device === pubkey)?.label : undefined) ?? t('devices.unnamed'),
    time: (seconds) => new Date(seconds * 1000).toLocaleString(getLocale(), { dateStyle: 'medium', timeStyle: 'short' }),
    count: countLabel,
  };
  const lines = $derived(status && (kind === 'on' || kind === 'paused') ? statusLines(status, labels) : []);
  // Copies of followed calendars' events are never published in a link-shared calendar.
  const copiesLine = (n: number): string => n === 1 ? t('calendar.share.copies.one') : t('calendar.share.copies.many', { count: countLabel(n) });
  const copies = $derived.by(() => { const session = shell.snap.session; return snap && session && calendar ? copiesLeftOut(session.fathom(), snap, calendar.id, todayLocal()) : 0; });
  const qr = $derived.by(() => { try { return status ? (qrPath(status.code), true) : false; } catch { return false; } });
  const joinNames = (names: readonly string[]): string => personNames(names.map((name) => ({ name })));

  async function run(work: () => Promise<ShareResult>, done: MessageId | null): Promise<boolean> {
    if (busy || shell.editsHeld) return false;
    busy = true; problem = null; notice = null; copied = null;
    try {
      const result = await work();
      if (!result.ok) { problem = refusalMessage(result.reason); return false; }
      notice = done;
      await refresh();
      return true;
    } catch { problem = 'calendar.share.refused.saveFailed'; return false; } finally { busy = false; }
  }
  /** B.7: the check at Share, then the share. A match warns; Share anyway goes on. */
  async function begin(accepted = false): Promise<void> {
    const ctx = context(), s = ctx?.f.snapshot();
    if (!ctx || !s || !calendar) return;
    if (!accepted) {
      const hits = shareNameHits(s, viewer, calendar.id, todayLocal(), calendarAccess(s, ctx.f, null));
      if (hits.length > 0) { warning = hits; return; }
    }
    warning = null;
    await run(() => createShare(ctx, calendar.id, relays), null);
  }
  const takeOver = () => { const ctx = context(); return status && ctx ? run(() => takeOverPublishing(ctx, status!.item), 'calendar.share.takeOverDone') : Promise.resolve(false); };
  async function confirm(): Promise<void> {
    const ctx = context(), what = asking, current = status;
    asking = null;
    if (!ctx || !current || !what) return;
    if (what === 'new-code') await run(() => newLink(ctx, current.item), 'calendar.share.newCodeDone');
    else if (what === 'stop') await run(() => stopSharing(ctx, current.item), 'calendar.share.stopped');
    else await run(() => reshareCompromised(ctx, current.item), 'calendar.share.compromisedDone');
  }
  async function copy(code: string): Promise<void> {
    try { await navigator.clipboard.writeText(code); copied = true; } catch { copied = false; }
  }
  const tickable = (relay: string): boolean => relays.includes(relay) ? relays.length > 1 : relays.length < 3;
</script>

<svelte:head><title>{calendar ? t('calendar.share.title', { name: calendar.name }) : t('settings.calendars')}</title></svelte:head>
<h1 tabindex="-1" use:focusOnMount>{calendar ? t('calendar.share.title', { name: calendar.name }) : t('settings.calendars')}</h1>
{#if shell.snap.profile?.role === 'child'}
  <p role="alert">{t('calendar.noPermission')}</p>
{:else if snap && !calendar}
  <p role="alert">{t('calendars.unavailable')}</p>
{:else if !snap || !calendar || kind === null}
  <p role="status">{t('common.loading')}</p>
{:else}
  <div aria-live="polite">
    {#if problem}<p class="problem" role="alert">{t(problem)}</p>{/if}
    {#if notice}<p role="status">{t(notice)}</p>{/if}
  </div>

  {#if kind === 'sync-off'}
    <p id="share-sync-off">{t('calendar.share.syncOff')}</p>
  {:else if kind === 'pick' || kind === 'stopped'}
    {#if kind === 'stopped'}<p role="status">{t('calendar.share.stopped')}</p>{/if}
    <p>{t('calendar.share.pickIntro')}</p>
    {#if copies > 0}<p id="share-copies">{copiesLine(copies)}</p>{/if}
    <form onsubmit={(e) => { e.preventDefault(); void begin(); }}>
      <fieldset disabled={busy || shell.editsHeld}>
        <legend>{t('calendar.share.relaysLegend')}</legend>
        <p class="help">{t('calendar.share.relaysHelp')}</p>
        {#each family as relay (relay)}
          <label class="choice"><input type="checkbox" checked={relays.includes(relay)} disabled={!tickable(relay)} onchange={() => { chosen = toggleRelay(family, relays, relay); }} /><span dir="ltr">{relayHost(relay)}</span></label>
          {#if relays.includes(relay) && !isSuggestedRelay(relay, SUGGESTED_RELAYS)}<p class="help relay-host">{t('calendar.share.relayHost', { host: relayHost(relay) })}</p>{/if}
        {/each}
      </fieldset>
      {#if warning}
        <section class="warn" role="alert" aria-labelledby="share-names">
          <p id="share-names">{t('calendar.share.names', { names: joinNames(hitNames(snap, warning)) })}</p>
          <ul>{#each nameHitLines(warning, joinNames) as line (line.id + JSON.stringify(line.values))}<li>{t(line.id, line.values)}</li>{/each}</ul>
          <div class="row-actions">
            <button type="button" disabled={busy} onclick={() => void begin(true)}>{t('calendar.share.shareAnyway')}</button>
            <button type="button" class="primary" disabled={busy} onclick={() => (warning = null)}>{t('calendar.share.edit')}</button>
          </div>
        </section>
      {:else}
        <div class="actions"><button type="submit" class="primary" disabled={busy || shell.editsHeld}>{t('calendar.share.start')}</button></div>
      {/if}
    </form>
  {:else if status}
    {#if kind === 'compromised'}
      <section class="warn" role="alert" aria-labelledby="share-compromised">
        <h2 id="share-compromised">{t('calendar.share.compromisedTitle')}</h2>
        <p>{t('calendar.share.compromisedBody')}</p>
        <div class="actions"><button type="button" class="primary" disabled={busy || shell.editsHeld} onclick={() => (asking = 'compromised')}>{t('calendar.share.compromisedAction')}</button></div>
      </section>
    {:else if kind === 'on'}
      <p>{t('calendar.share.explain', { name: calendar.name })}</p>
      <div class="field">
        <label for="share-code">{t('calendar.share.codeLabel')}</label>
        <textarea id="share-code" class="code" readonly rows="5" dir="ltr" spellcheck="false" value={status.code}></textarea>
      </div>
      <div class="actions">
        <button type="button" onclick={() => void copy(status!.code)}>{t('calendar.share.copy')}</button>
        {#if copied === true}<span role="status">{t('calendar.share.copied')}</span>{:else if copied === false}<span role="alert">{t('calendar.share.copyFailed')}</span>{/if}
      </div>
      {#if qr}<QrCode value={status.code} label={t('calendar.share.qrLabel')} />{/if}
    {/if}

    <section aria-labelledby="share-status">
      <h2 id="share-status">{t('calendar.share.status')}</h2>
      <ul class="plain" data-share-state={status.state}>{#each lines as line (line.id + JSON.stringify(line.values))}<li>{t(line.id, line.values)}</li>{/each}</ul>
      {#if copies > 0 && kind !== 'compromised'}<p id="share-copies">{copiesLine(copies)}</p>{/if}
      <div class="row-actions">
        {#if canTakeOver(status)}<button type="button" disabled={busy || shell.editsHeld} onclick={() => void takeOver()}>{t('calendar.share.takeOver')}</button>{/if}
        {#if status.isPublisher && (kind === 'on' || kind === 'paused')}
          <button type="button" disabled={busy || shell.editsHeld} onclick={() => (asking = 'new-code')}>{t('calendar.share.newCode')}</button>
        {/if}
        {#if status.isPublisher}
          <button type="button" class="danger" disabled={busy || shell.editsHeld} onclick={() => (asking = 'stop')}>{t('calendar.share.stop')}</button>
        {/if}
      </div>
    </section>
  {/if}
{/if}
<p><a href="/settings/calendars">{t('calendar.share.back')}</a></p>
{#if asking === 'new-code'}<ConfirmDialog message={t('calendar.share.newCodeConfirm')} confirmLabel={t('calendar.share.newCodeAction')} onconfirm={() => void confirm()} oncancel={() => (asking = null)} />{/if}
{#if asking === 'stop' && calendar}<ConfirmDialog message={t('calendar.share.stopConfirm', { name: calendar.name })} confirmLabel={t('calendar.share.stop')} onconfirm={() => void confirm()} oncancel={() => (asking = null)} />{/if}
{#if asking === 'compromised'}<ConfirmDialog title={t('calendar.share.compromisedTitle')} message={t('calendar.share.compromisedBody')} confirmLabel={t('calendar.share.compromisedAction')} onconfirm={() => void confirm()} oncancel={() => (asking = null)} />{/if}

<style>
  .code { display: block; width: 100%; max-width: 34rem; font-family: ui-monospace, monospace; padding: .6rem; color: var(--text); background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); }
  .warn { padding: .75rem 1rem; background: var(--warn-bg); color: var(--warn-text); border: 1px solid var(--border); border-radius: var(--radius); margin-block: 1rem; }
  .relay-host { margin-block-start: 0; }
  fieldset { border: 0; margin: 0; padding: 0; min-width: 0; }
</style>
