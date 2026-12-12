<script lang="ts">
  import { getLocale } from '../../paraglide/runtime.js';
  import { DEFAULT_SHARE_MODE, type Follow, type ShareRule } from '../../app/communities';
  import type { CommunityHost } from '../calendar/community/host.svelte';
  import type { ShareFailure, StopChoice } from '../calendar/community/share-run';
  import { copyCalendars, type SharePause } from '../calendar/community/share';
  import { calendarAccess } from '../../app/audience-access';
  import CommunityWaiting from '../calendar/community/CommunityWaiting.svelte';
  import { audienceEdit } from '../calendar/audience';
  import { calendarEventHref } from '../calendar/navigation';
  import { liveSnapshot } from '../log/live.svelte';
  import { shell } from '../shell/shell.svelte';
  import { t, type MessageId } from '../t';
  import { familyHost } from './family-host.svelte';

  // Sharing a followed calendar with chosen children (spec 09 §13, C.1 to C.4; docs/cal-share-with-children.md). The guardian picks the children (the audience comes from
  // `beginCalendarAudience`, under the rules and words the calendar editor uses), says whether each event waits for them or is added automatically, and sees what is waiting. The rule is kept
  // on this device with the follow. Removing a child who can already see events is not offered: adding is.
  let { host, follow, onstop }: { host: CommunityHost; follow: Follow; onstop: (follow: Follow) => void } = $props();
  const live = liveSnapshot();
  const viewer = $derived(shell.snap.profile?.person ?? '');
  const record = $derived(live.value?.ledger.record);
  const isGuardian = $derived(!!record?.guardians.some((g) => g.pubkey === viewer));
  const children = $derived(record?.children ?? []);
  const rule = $derived(follow.share);

  let open = $state(false);
  let picked = $state<string[]>([]);
  let mode = $state<ShareRule['mode']>(DEFAULT_SHARE_MODE);
  // Spec C.1 "Optional": the copies may go in one of the guardian's own named calendars (part A); Family ('') is the default. A calendar shared by link outside the family is not offered.
  let calendar = $state('');
  const calendars = $derived(live.value && shell.snap.session ? copyCalendars(live.value, viewer, calendarAccess(live.value, shell.snap.session.fathom(), null)) : []);
  const ruleCalendar = $derived(rule?.calendar ? calendars.find((c) => c.id === rule.calendar)?.name : undefined);
  let problem = $state<MessageId | null>(null);
  let busy = $state(false);
  let waiting = $state(false);

  const list = new Intl.ListFormat(getLocale(), { style: 'long', type: 'conjunction' });
  const nameOf = (pubkey: string): string => children.find((c) => c.pubkey === pubkey)?.name ?? '';
  const namesOf = (pubkeys: readonly string[]): string => list.format(pubkeys.map(nameOf).filter((n) => n !== ''));
  // Removing a reader is blocked (09 §11, the calendar editor's rule): `audienceEdit` refuses it, and adding children is a new audience for future copies only.
  const removed = $derived(rule ? audienceEdit(rule.children, picked) === 'refuse' : false);

  function begin(): void {
    picked = rule ? [...rule.children] : [];
    mode = rule?.mode ?? DEFAULT_SHARE_MODE;
    calendar = rule?.calendar && calendars.some((c) => c.id === rule.calendar) ? rule.calendar : '';
    problem = null;
    open = true;
  }
  const toggle = (pubkey: string, on: boolean): void => { picked = on ? [...picked, pubkey] : picked.filter((p) => p !== pubkey); };

  async function save(): Promise<void> {
    if (busy || waiting) return;
    problem = null;
    if (picked.length === 0) { problem = 'community.share.pick'; return; }
    if (removed) { problem = 'community.share.removeBlocked'; return; }
    busy = true;
    try {
      const result = await familyHost.beginAudience(picked);
      if (!result.ok) {
        problem = result.reason === 'not-managing-guardian' ? 'calendar.audience.askManager' : result.reason === 'running' ? 'calendar.audience.otherPending' : 'community.share.failed';
        return;
      }
      if (result.pending) { waiting = true; return; }
      await finish();
    } catch { problem = 'community.share.failed'; }
    finally { busy = false; }
  }
  // A new audience is registered by the flow the calendar editor also waits for; the rule is kept once it is ready.
  $effect(() => {
    if (waiting && !busy && !familyHost.audiencePending && live.value) { waiting = false; void finish().catch(() => { problem = 'community.share.failed'; }); }
  });
  async function finish(): Promise<void> {
    const snap = live.value;
    const { shareAudience } = await import('../calendar/community/share-run');
    if (!snap || shareAudience(snap, viewer, { children: [...picked].sort() }) === null) { problem = 'community.share.failed'; return; }
    const ok = await host.setShare(follow.id, { children: [...picked].sort(), mode, skips: rule?.skips ?? [], ...(calendar ? { calendar } : {}) });
    if (ok) open = false; else problem = 'community.share.failed';
  }

  const plan = $derived(host.plans[follow.id]);
  const issue = $derived<ShareFailure | undefined>(host.shareProblems[follow.id]);
  // X-9: a private follow that is stopped, on an old code, or without its key copies nothing and withdraws nothing, and says so.
  const pausedText: Record<SharePause, MessageId> = { stopped: 'community.share.paused.stopped', newCode: 'community.share.paused.newCode', noKey: 'community.share.paused.noKey' };
  const issueText = (reason: ShareFailure): MessageId => reason === 'held' ? 'community.share.problem.held' : reason === 'no-audience' ? 'community.share.problem.audience' : reason === 'no-room' ? 'community.share.capped' : 'community.share.problem.refused';
</script>

{#if isGuardian && children.length > 0}
  <div class="share">
    {#if rule && !open}
      <p>{t('community.share.summary', { children: namesOf(rule.children), mode: t(rule.mode === 'auto' ? 'community.share.mode.auto' : 'community.share.mode.check') })}</p>
      {#if ruleCalendar}<p class="row-meta">{t('community.share.calendar.summary', { calendar: ruleCalendar })}</p>{/if}
      <p class="row-meta">{t('community.share.device')} {t('community.share.delay')}</p>
      <p class="row-meta">{t('community.share.contacts')}</p>
      {#if plan?.paused}<p class="problem" role="status">{t(pausedText[plan.paused])}</p>{/if}
      {#if plan?.capped || issue === 'no-room'}<p class="problem" role="status">{t('community.share.capped')}</p>{/if}
      {#if issue && issue !== 'no-room'}<p class="problem" role="status">{t(issueText(issue))}</p>{/if}
      {#each plan?.already ?? [] as item (item.address)}
        <p class="row-meta"><bdi>{item.title}</bdi>: {item.children ? t('community.share.already', { children: namesOf(item.children), guardian: record?.guardians.find((g) => g.pubkey === item.owner)?.name ?? '' }) : t('community.share.already.unknown', { guardian: record?.guardians.find((g) => g.pubkey === item.owner)?.name ?? '' })}</p>
      {/each}
      <CommunityWaiting {host} {follow} href={calendarEventHref} />
      <div class="row-actions">
        <button type="button" onclick={begin}>{t('community.share.change')}</button>
        <button type="button" class="danger" onclick={() => onstop(follow)}>{t('community.share.stop')}</button>
      </div>
    {:else if !open}
      <div class="row-actions"><button type="button" onclick={begin}>{t('community.share.open')}</button></div>
    {:else}
      <form onsubmit={(e) => { e.preventDefault(); void save(); }}>
        <h3>{t('community.share.title', { title: follow.title })}</h3>
        <fieldset disabled={busy || waiting}>
          <legend>{t('community.share.children')}</legend>
          {#each children as child (child.pubkey)}
            <label class="choice"><input type="checkbox" checked={picked.includes(child.pubkey)} onchange={(e) => toggle(child.pubkey, e.currentTarget.checked)} /><bdi>{child.name}</bdi></label>
          {/each}
        </fieldset>
        <fieldset disabled={busy || waiting}>
          <legend>{t('community.share.mode')}</legend>
          <label class="choice"><input type="radio" name={`share-mode-${follow.id}`} value="check" checked={mode === 'check'} onchange={() => (mode = 'check')} />{t('community.share.mode.check')}</label>
          <label class="choice"><input type="radio" name={`share-mode-${follow.id}`} value="auto" checked={mode === 'auto'} onchange={() => (mode = 'auto')} />{t('community.share.mode.auto')}</label>
        </fieldset>
        {#if calendars.length > 0}
          <div class="field">
            <label for={`share-calendar-${follow.id}`}>{t('community.share.calendar')}</label>
            <select id={`share-calendar-${follow.id}`} bind:value={calendar} disabled={busy || waiting}>
              <option value="">{t('calendar.named.family')}</option>
              {#each calendars as option (option.id)}<option value={option.id}>{option.name}</option>{/each}
            </select>
          </div>
        {/if}
        {#if mode === 'auto' && follow.type !== 'private'}<p role="note">{t('community.share.auto.warning', { children: namesOf(picked) || t('community.share.children') })}</p>{/if}
        <p class="row-meta">{t('community.share.device')} {t('community.share.delay')}</p>
        <p class="row-meta">{t('community.share.contacts')}</p>
        <div aria-live="polite">
          {#if removed}<p class="problem">{t('community.share.removeBlocked')}</p>{/if}
          {#if problem && !(removed && problem === 'community.share.removeBlocked')}<p class="problem" role="alert">{t(problem)}</p>{/if}
          {#if waiting}<p role="status">{t('community.share.waiting')}</p>{/if}
        </div>
        <div class="row-actions">
          <button type="submit" class="primary" disabled={busy || waiting || removed}>{t('community.share.save')}</button>
          <button type="button" disabled={busy} onclick={() => { open = false; waiting = false; }}>{t('common.cancel')}</button>
        </div>
      </form>
    {/if}
  </div>
{/if}

<style>
  .share { margin-block: .5rem; }
  fieldset { border: 0; padding: 0; margin: 0 0 .75rem; min-width: 0; }
  legend { font-weight: 600; padding: 0; }
  .choice { display: flex; align-items: center; gap: .4rem; min-height: var(--target); overflow-wrap: anywhere; }
</style>
