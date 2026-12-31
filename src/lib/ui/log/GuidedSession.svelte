<script lang="ts">
  import type { Snippet } from 'svelte';
  import { MAX_CONTENT_CHARS } from '../../core';
  import type { EntryEditor } from './editor.svelte';
  import JournalModel from './JournalModel.svelte';
  import EditorMedia from './EditorMedia.svelte';
  import { logStream } from '../../views';
  import { liveSnapshot } from './live.svelte';
  import { shell } from '../shell/shell.svelte';
  import { t, type MessageId } from '../t';

  let { editor, oncancel, readership }: { readership?: Snippet; editor: EntryEditor; oncancel: () => void } = $props();
  const live = liveSnapshot();
  const todayEntries = $derived(live.value && editor.guide ? logStream(live.value, { person: editor.owner }, editor.owner).find((g) => g.date === editor.guide!.context.date)?.entries ?? [] : []);
  const prompt = $derived(editor.prompt);
  const guide = $derived(editor.guide);
  const person = $derived(shell.snap.people.find((p) => p.pubkey === editor.owner));
  let input = $state<HTMLTextAreaElement>();
  const canSpeak = typeof window !== 'undefined' && 'speechSynthesis' in window;
  const picture: Record<string, string> = { making: '🧱', playing: '🧩', outside: '🌳', friends: '👥', happy: '🙂', sad: '🙁', cross: '😠' };
  const choiceLabel = (id: string): string => t(`guidance.choice.${id}` as MessageId);

  $effect(() => {
    void prompt?.node;
    input?.focus();
    if (canSpeak) window.speechSynthesis.cancel();
  });
  $effect(() => () => { if (canSpeak) window.speechSynthesis.cancel(); });

  function speak(): void {
    if (!canSpeak || !guide) return;
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(new SpeechSynthesisUtterance(guide.aiQuestion ?? guide.question));
  }

  async function submit(text = guide?.input ?? '', choice?: string): Promise<void> {
    if(guide?.aiQuestion) {editor.keepAiAnswer();input?.focus();return;}
    const typed = guide?.input ?? '';
    const value = choice && choice !== 'skip' && typed !== '' ? `${typed}\n${text}` : choice === 'skip' ? typed : text;
    await editor.answerGuide(value, choice);
    input?.focus();
  }
</script>

{#if guide && (prompt || guide.aiQuestion)}
  <section aria-labelledby="guided-h">
    <h1 id="guided-h">{t('log.guided')}</h1>
    {@render readership?.()}
    {#if guide.context.band === 'b7' && person?.role === 'child'}
      <label class="writing-for"><input type="checkbox" disabled={editor.answering} checked={guide.context.writingFor !== undefined} onchange={(e) => editor.setWritingFor(e.currentTarget.checked ? person?.name ?? null : null)} />{t('guidance.writingFor', { name: person.name })}</label>
    {/if}
    {#if guide.context.hasEntriesToday}
      <details><summary>{t('entry.todaySoFar')}</summary><ul>{#each todayEntries as entry (entry.id)}<li><a href={`/log/${entry.id}`}>{entry.title || t('entry.untitled')}</a></li>{/each}</ul></details>
    {/if}

    <div class="history" role="group" aria-label={t('guidance.transcript')}>
      {#each editor.transcript as turn}
        {#if turn.from==='person'}<p class="answer">{turn.text || t('guidance.skipped')}</p>
        {:else}<p class="question">{#if turn.from==='ai'}<strong>{t('models.aiLabel')} </strong>{/if}{turn.text}</p>{/if}
      {/each}
    </div>

    <form onsubmit={(e) => { e.preventDefault(); void submit(); }}>
      <h2 id="guide-question" aria-live="polite" aria-atomic="true">{#if guide.aiQuestion}<strong>{t('models.aiLabel')} </strong>{/if}{guide.aiQuestion ?? guide.question}</h2>
      {#if guide.context.band === 'b7' && canSpeak}
        <button type="button" onclick={speak}>{t('guidance.readAloud')}</button>
      {/if}
      {#if !guide.aiQuestion && prompt?.kind === 'projects'}
        <div class="choices">
          {#each guide.context.projects as project (project.id)}
            <button type="button" disabled={editor.answering} aria-pressed={guide.selected.includes(project.id)} onclick={() => editor.selectSuggestion(project.id)}>{project.title}</button>
          {/each}
          <button type="button" disabled={editor.answering} aria-pressed={guide.selected.includes('newProject')} onclick={() => editor.selectSuggestion('newProject')}>{t('guidance.choice.newProject')}</button>
        </div>
      {:else if !guide.aiQuestion && prompt && prompt.choices.length > 0}
        <div class="choices">
          {#each prompt.choices as choice (choice)}
            <button type="button" disabled={editor.answering || editor.busy || editor.starting || editor.recording !== null} onclick={() => void submit(choiceLabel(choice), choice)}>
              {#if picture[choice]}<span aria-hidden="true">{picture[choice]}</span>{/if}{choiceLabel(choice)}
            </button>
          {/each}
        </div>
      {/if}
      <label for="guide-answer">{t('guidance.answer')}</label>
      <textarea id="guide-answer" bind:this={input} disabled={editor.answering} value={guide.input} oninput={(e) => editor.setGuideInput(e.currentTarget.value)} rows="4" aria-describedby="guide-question"></textarea>
      <EditorMedia {editor} />
      {#if editor.nearCap}<p role="status">{t('entry.sizeWarning', { cap: MAX_CONTENT_CHARS })}</p>{/if}
      {#if editor.error}<p class="error" role="alert">{editor.error}</p>{/if}
      <div class="actions">
        <button type="submit" class="primary" disabled={editor.answering || editor.busy || editor.starting || editor.recording !== null}>{t(guide.aiQuestion ? 'models.continueTree' : 'common.next')}</button>
        <button type="button" onclick={() => void submit('', 'skip')} disabled={editor.answering || editor.busy || editor.starting || editor.recording !== null}>{t('session.skip')}</button>
        <button type="button" onclick={() => void editor.finishGuide()} disabled={editor.answering || editor.busy || editor.starting || editor.recording !== null}>{t('session.finish')}</button>
        <button type="button" disabled={editor.answering} onclick={oncancel}>{t('common.cancel')}</button>
      </div>
    </form>
    <JournalModel {editor} feature="log_turn"/>
  </section>
{/if}

<style>
  section { max-width:44rem; }
  .history { margin-block:1rem; }
  .question { font-weight:600; margin-bottom:.25rem; }
  .answer { white-space:pre-wrap; overflow-wrap:anywhere; margin-top:0; }
  .writing-for { display:flex; align-items:center; gap:.5rem; }
  textarea { display:block; width:100%; resize:vertical; padding:.75rem; margin:.5rem 0 1rem; border:1px solid var(--border); border-radius:var(--radius); background:var(--surface); color:var(--text); }
  .choices, .actions { display:flex; flex-wrap:wrap; align-items:center; gap:.5rem; margin-block:1rem; }
  .choices button { display:flex; align-items:center; gap:.5rem; }
  .choices button[aria-pressed='true'] { background:var(--accent); color:var(--on-accent); }
  .error { color:var(--danger); font-weight:600; }
</style>
