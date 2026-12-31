<script lang="ts">
  import { onDestroy } from 'svelte';
  import type { ProfileSession } from '../../../app/runtime';
  import { canCreateCalendarEvents } from '../../../app/calendar-audience';
  import { readsCalendarSource, type Choice, type Selection } from '../../../ai/models';
  import { SYSTEM_OCR } from '../../../core/facts/connection';
  import { posterSuggestions } from '../../../ai/poster';
  import { suggestion } from '../../../ai/suggestion';
  import { cleanPoster, modelJob } from '../../settings/model-client';
  import { checkedHere, describe, modelSettings, resolveCurrent } from '../../settings/model-access';
  import { shell } from '../../shell/shell.svelte';
  import { deviceClock } from '../../plan/browser';
  import { t, type MessageId } from '../../t';
  import { todayLocal } from '../../log/browser';
  import { readPost, type PostFields } from './post';
  let {
    source,
    session,
    selection,
    onread,
  }: { source: File | string; session: ProfileSession; selection: Selection; onread: (fields: PostFields[]) => void } = $props();
  const accounts = $derived(modelSettings(session.snapshot(), session.profile.person).accounts);
  let availability = $state.raw<Record<string, boolean>>({}),
    failed = $state(false),
    busy = $state(false),
    note = $state<MessageId | null>(null);
  const post = $derived(typeof source === 'string');
  let request: AbortController | undefined;
  // A tap authorises one particular input. Replacing it cancels the old request and its fallback offer.
  $effect(() => {
    source;
    failed = false;
    busy = false;
    note = null;
    return () => request?.abort();
  });
  onDestroy(() => request?.abort());
  $effect(() => {
    const current = session,
      textInput = post,
      selected = selection;
    let active = true;
    availability = {};
    failed = false;
    note = null;
    void (async () => {
      const ready: Record<string, boolean> = {};
      for (const slot of ['primary', 'fallback'] as const) {
        const ref = selected[slot];
        if (!ref) continue;
        const a = resolveCurrent(current, ref, slot);
        ready[slot] = !(textInput && ref.provider === SYSTEM_OCR) && !!a && (await checkedHere(current, ref, a).catch(() => false));
      }
      if (active) availability = ready;
    })();
    return () => {
      active = false;
    };
  });
  async function read(ref: Choice, slot: keyof Selection) {
    if (busy || !availability[slot] || (slot === 'fallback' && !failed && availability.primary !== false)) return;
    const account = resolveCurrent(session, ref, slot);
    if (!account) {
      failed = true;
      note = 'models.reconnect';
      return;
    }
    const input = source;
    const task = new AbortController();
    request = task;
    const stillAllowed = () =>
      request === task &&
      !task.signal.aborted &&
      source === input &&
      shell.snap.session === session &&
      !shell.editsHeld &&
      canCreateCalendarEvents(session.snapshot(), session.profile.person) &&
      resolveCurrent(session, ref, slot)?.revision === account.revision;
    busy = true;
    note = null;
    try {
      if (!stillAllowed() || !(await checkedHere(session, ref, account))) throw new Error('Unavailable');
      const list = await modelJob({ task: 'catalogue', service: account.service }, task.signal, stillAllowed);
      if (!stillAllowed()) return;
      const model = 'models' in list && list.models.find((m) => m.id === ref.model && m.via === ref.via);
      if (model && !readsCalendarSource(model, typeof input === 'string' ? 'text' : 'vision')) {
        failed = true;
        note = 'models.inputUnsupported';
        return;
      }
      if (!model) {
        availability = { ...availability, [slot]: false };
        failed = true;
        note = 'models.reconnect';
        return;
      }
      const zone = deviceClock().tz;
      const common = { service: account.service, model: ref.model, via: ref.via, locale: 'en-GB', zone };
      const reply = await modelJob(
        typeof input === 'string'
          ? { ...common, task: 'post', source: input }
          : { ...common, task: 'poster', jpeg: await cleanPoster(input) },
        task.signal,
        stillAllowed,
      );
      if (!stillAllowed() || 'models' in reply) throw new Error('Unavailable');
      const fields =
        'recognized' in reply
          ? reply.recognized
            ? [readPost(reply.recognized, todayLocal())]
            : []
          : suggestion(() => posterSuggestions(reply.text, zone));
      // Dropped without a word (spec 12 §4), but the other model is offered, as after a failure.
      if (!fields) { failed = true; return; }
      if (fields.length) onread(fields);
      else {
        note = post ? 'models.noPostEvents' : 'models.noEvents';
        failed = true;
      }
    } catch {
      if (stillAllowed()) {
        failed = true;
        note = post ? 'models.postFailed' : 'models.readFailed';
      }
    } finally {
      if (request === task) busy = false;
    }
  }
</script>
<section>
  <h2>{t(post ? 'models.readPostTitle' : 'models.readTitle')}</h2>
  <p>{t(post ? 'models.disclosePost' : selection.primary.provider === SYSTEM_OCR ? 'models.discloseSystem' : 'models.disclose')}</p>
  <bdi>{describe(selection.primary,accounts)}</bdi>
  {#if availability.primary}
    <button disabled={busy} onclick={()=>void read(selection.primary,'primary')}>{t('models.readPrimary',{model:selection.primary.model})}</button>
  {:else if availability.primary===false}<p>{t(post && selection.primary.provider === SYSTEM_OCR ? 'models.inputUnsupported' : 'models.reconnect')} <a href="/settings/models">{t('models.title')}</a></p>{/if}
  {#if selection.fallback && (failed || availability.primary===false)}
    <h3>{t('models.fallback')}</h3>
    <bdi>{describe(selection.fallback,accounts)}</bdi>
    <p>{t(post ? 'models.disclosePost' : selection.fallback.provider === SYSTEM_OCR ? 'models.discloseSystem' : 'models.disclose')}</p>
    {#if availability.fallback}<button disabled={busy} onclick={()=>void read(selection.fallback!,'fallback')}>{t(post ? 'models.postFallback' : 'models.readFallback',{model:selection.fallback.model})}</button>
    {:else}<p>{t(post && selection.fallback.provider === SYSTEM_OCR ? 'models.inputUnsupported' : 'models.reconnect')}</p>{/if}
  {/if}
  <p role="status" aria-live="polite">{busy ? t(post ? 'models.readingPost' : 'models.reading') : note ? t(note) : ''}</p>
</section>
<style>section { background:var(--surface); color:var(--text); padding:1rem; } bdi { display:block; overflow-wrap:anywhere; } button { min-height:44px; }</style>
