<script lang="ts">
  import { onDestroy } from 'svelte';
  import { journalPayload, journalReply, type JournalTask, type JournalReply } from '../../ai/journal';
  import { suggestion } from '../../ai/suggestion';
  import type { Choice, Selection } from '../../ai/models';
  import type { EntryEditor, EditorMedia } from './editor.svelte';
  import { journalInput } from './journal-input';
  import { openBlob } from './blob';
  import { liveSnapshot } from './live.svelte';
  import { shell } from '../shell/shell.svelte';
  import { t, type MessageId } from '../t';
  import { todayLocal } from './browser';
  import { checkedHere, describe, modelSettings, resolveCurrent } from '../settings/model-access';
  import { checkTextModel, modelJob } from '../settings/model-client';
  import { budgetAvailable, countedRequest } from '../settings/model-budget';

  let { editor, feature, clip }: { editor: EntryEditor; feature: JournalTask | 'transcribe'; clip?: EditorMedia } =
    $props();
  const live = liveSnapshot();
  const session = $derived(shell.snap.session);
  const settings = $derived(modelSettings(live.value, editor.owner, feature));
  const input = $derived.by(() => {
    if (!session || !settings.selection || feature === 'transcribe' || editor.kind !== 'new') return null;
    live.value;
    return journalInput(session, editor, shell.painted);
  });
  const route = $derived(JSON.stringify([settings.selection?.primary, settings.selection?.fallback]));
  const source = $derived(feature === 'transcribe' ? JSON.stringify([clip?.ref.media_id, clip?.ref.sha256, clip?.ref.mime]) : JSON.stringify(input));
  const primary = $derived(settings.selection?.primary),
    backup = $derived(settings.selection?.fallback);
  const allowed = $derived(
    !!live.value &&
      !!session &&
      editor.owner === session.profile.person &&
      !shell.editsHeld &&
      !editor.saving &&
      !editor.busy &&
      !editor.recording &&
      budgetAvailable(live.value, editor.owner),
  );
  let ready = $state.raw<Record<string, boolean>>({}),
    failed = $state(false),
    busy = $state(false);
  let message = $state<MessageId | null>(null),
    proposed = $state.raw<JournalReply | null>(null),
    transcript = $state('');
  let active: AbortController | undefined;
  let revision = $state(0);
  const features = { log_turn: 'models.questions', entry_wrap: 'models.wrap', transcribe: 'models.transcribe' } as const;
  $effect(() => {
    source;
    route;
    session;
    active?.abort();
    failed = false;
    message = null;
    proposed = null;
    transcript = '';
    busy = false;
  });
  onDestroy(() => active?.abort());
  $effect(() => {
    const s = session,
      selected = settings.selection;
    revision;
    let current = true;
    ready = {};
    if (s && selected)
      void (async () => {
        const result: Record<string, boolean> = {};
        for (const slot of ['primary', 'fallback'] as const) {
          const ref = selected[slot];
          if (!ref) continue;
          const a = resolveCurrent(s, ref, slot, feature);
          result[slot] =
            !!a && (await checkedHere(s, ref, a, false, feature === 'transcribe' ? 'audio' : 'text').catch(() => false));
        }
        if (current) ready = result;
      })();
    return () => {
      current = false;
    };
  });
  function payload(ref: Choice) {
    if (!input || feature === 'transcribe') return null;
    const model = ref.provider === 'huggingface' && ref.via !== 'auto' ? ref.model + ':' + ref.via : ref.model;
    return journalPayload(feature, input, model, ref.provider === 'anthropic');
  }
  async function read(ref: Choice, slot: keyof Selection, reconnect = false) {
    const s = session,
      start = source,
      data = input,
      selectedClip = clip,
      task = feature,
      day = todayLocal();
    if (!s || !allowed || busy || (slot === 'fallback' && !failed && ready.primary !== false)) return;
    const a = resolveCurrent(s, ref, slot, task);
    if (!a) {
      failed = true;
      message = 'models.reconnect';
      return;
    }
    const controller = new AbortController();
    active = controller;
    busy = true;
    message = null;
    const authorised = () =>
      !controller.signal.aborted &&
      active === controller &&
      shell.snap.session === s &&
      !s.closed &&
      !shell.editsHeld &&
      !editor.saving &&
      editor.owner === s.profile.person &&
      source === start &&
      resolveCurrent(s, ref, slot, task)?.revision === a.revision;
    const dispatch = () => authorised() && !!s.snapshot() && budgetAvailable(s.snapshot()!, editor.owner);
    try {
      if (!dispatch() || (!reconnect && !(await checkedHere(s, ref, a, false, task === 'transcribe' ? 'audio' : 'text'))))
        throw Error();
      const list = await modelJob({ task: 'catalogue', service: a.service }, controller.signal, dispatch);
      const capability = task === 'transcribe' ? 'audio' : 'text';
      const model = 'models' in list && list.models.find((m) => m.id === ref.model && m.via === ref.via);
      const probe = !!model && !model.capabilities.includes(capability) && capability === 'text' && model.probe === true;
      if (!model || (!model.capabilities.includes(capability) && !probe)) {
        if (authorised()) {
          ready = { ...ready, [slot]: false };
          failed = true;
          message = 'models.reconnect';
        }
        return;
      }
      if (!dispatch()) return;
      if (reconnect) {
        if (probe && !(await checkTextModel(a.service, ref.model, ref.via, controller.signal, dispatch))) throw Error();
        if (!dispatch()) return;
        await checkedHere(s, ref, a, true, capability);
        revision++;
        message = 'models.modelReady';
        return;
      }
      const common = { service: a.service, model: ref.model, via: ref.via };
      if (task === 'transcribe') {
        if (!selectedClip || !editor.media.includes(selectedClip)) return;
        if (!selectedClip.ref.size || selectedClip.ref.size > 25_000_000) throw Error();
        const bytes = await openBlob(editor.source, selectedClip.ref);
        if (!bytes || !dispatch()) throw Error();
        const audio = new Blob([bytes as BlobPart], { type: selectedClip.ref.mime });
        bytes.fill(0);
        const response = await countedRequest(s, day, 0, (sent) =>
          modelJob({ ...common, task, clip: audio }, controller.signal, dispatch, sent),
        );
        if (authorised() && 'text' in response) transcript = response.text;
      } else {
        if (!data) return;
        // Measured before it goes: the writing may have changed by the time the reply is dropped.
        const characters = JSON.stringify(payload(ref)).length;
        const response = await countedRequest(s, day, characters, (sent) =>
          modelJob({ ...common, task: 'journal', feature: task, input: data }, controller.signal, dispatch, sent),
        );
        if (!authorised() || !('text' in response)) return;
        const result = suggestion(() => journalReply(task, response.text, data));
        // Dropped without a word (spec 12 §4), but the other model is offered, as after a failure.
        if (!result) { failed = true; return; }
        const sealed = result.concern
          ? await s.fathom().prepareJournalConcern({ entry: editor.id, note: result.concern }, task)
          : undefined;
        if (!authorised() || (result.concern && !sealed)) throw Error();
        result.concern = null;
        editor.rememberJournalUse(sealed ?? undefined);
        if (task === 'log_turn') await editor.applyJournal(result, authorised);
        else proposed = result;
      }
    } catch {
      if (authorised()) {
        failed = true;
        message = 'models.journalFailed';
      }
    } finally {
      if (active === controller) busy = false;
    }
  }
  function keepTranscript() {
    if (!clip || !transcript || editor.saving || !session || session.profile.person !== editor.owner) return;
    const current = clip;
    editor.media = editor.media.map((m) => (m === current ? { ...m, ref: { ...m.ref, transcript } } : m));
    transcript = '';
    editor.changed();
  }
</script>

{#snippet reader(ref:Choice,slot:keyof Selection)}
  <bdi>{describe(ref,settings.accounts)}</bdi>
  {#if feature!=='transcribe' && input}
    <details><summary>{t('models.preview')}</summary><pre>{JSON.stringify(payload(ref),null,2)}</pre></details>
  {/if}
  {#if ready[slot]===false}
    <p>{t('models.reconnectJournal')}</p>
    <button type="button" disabled={busy || !allowed} onclick={()=>void read(ref,slot,true)}>{t('models.checkHere',{model:ref.model})}</button>
  {:else if ready[slot]}
    <button type="button" disabled={busy || !allowed} onclick={()=>void read(ref,slot)}>{t(slot==='fallback' ? 'models.useNamedFallback' : 'models.useNamed',{model:ref.model})}</button>
  {/if}
{/snippet}
{#if primary && session?.profile.person===editor.owner}
  <section class="model" aria-label={t(features[feature])}>
    <h2>{t(features[feature])}</h2>
    {#if settings.child && feature !== 'transcribe'}<p>{t('models.childDisclosure')}</p>{/if}
    <p>{t(feature==='transcribe' ? 'models.audioDisclosure' : 'models.journalDisclosure')}</p>
    {@render reader(primary,'primary')}
    {#if backup && (failed || ready.primary===false)}
      <h3>{t('models.fallback')}</h3>{@render reader(backup,'fallback')}
    {/if}
    {#if live.value && !budgetAvailable(live.value,editor.owner)}<p>{t('models.resting')}</p>{/if}
    {#if proposed}
      <p><strong>{proposed.title}</strong></p><p>{proposed.summary}</p>
      <button type="button" disabled={busy || editor.saving} onclick={async()=>{if(proposed)await editor.applyJournal(proposed);proposed=null;}}>{t('models.keepSummary')}</button>
    {/if}
    {#if transcript}<p>{transcript}</p><button type="button" onclick={keepTranscript}>{t('models.keepTranscript')}</button>{/if}
    <p role="status">{busy ? t('models.working') : message ? t(message) : ''}</p>
  </section>
{/if}
<style>
  .model { margin-block:1rem; padding:1rem; border:1px solid var(--border); }
  bdi,pre { display:block; overflow-wrap:anywhere; white-space:pre-wrap; }
  button,summary { min-height:44px; }
</style>
