<script lang="ts">
  import JournalModel from './JournalModel.svelte';
  import type { EntryEditor } from './editor.svelte';
  import { shownMedia } from './editor.svelte';
  import MediaImage from './MediaImage.svelte';
  import { t } from '../t';
  let { editor }: { editor: EntryEditor } = $props();
  let doneButton = $state<HTMLButtonElement>();
  let wasRecording = false;
  $effect(() => {
    const now = editor.recording !== null;
    if (now && !wasRecording) doneButton?.focus();
    wasRecording = now;
  });
  const clock = (s: number): string => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
</script>

      <fieldset class="media">
        <legend>{t('editor.media')}</legend>
        <p class="visually-hidden" role="status">{editor.recording ? t('media.recordingStarted') : ''}</p>
        {#if editor.recording}
          <div class="recording" role="group" aria-label={editor.recording.kind === 'video' ? t('media.videoLabel') : t('media.audioLabel')}>
            <span role="timer">{t('media.recording', { time: clock(editor.recording.elapsed) })}</span>
            <button type="button" class="primary" bind:this={doneButton} onclick={() => void editor.stopRecording()}>{t('media.done')}</button>
            <button type="button" onclick={() => editor.cancelRecording()}>{t('common.cancel')}</button>
          </div>
        {:else}
          <div class="tools">
            <button type="button" onclick={() => void editor.pick('photos')} disabled={editor.busy}>{t('media.addPhoto')}</button>
            <button type="button" onclick={() => void editor.pick('camera')} disabled={editor.busy}>{t('media.takePhoto')}</button>
            <button type="button" onclick={() => void editor.record('audio')} disabled={editor.busy || editor.starting}>{t('media.record')}</button>
            <button type="button" onclick={() => void editor.record('video')} disabled={editor.busy || editor.starting}>{t('media.recordVideo')}</button>
            <button type="button" onclick={() => void editor.pick('files')} disabled={editor.busy}>{t('media.addFile')}</button>
          </div>
        {/if}
        {#if editor.starting}<p role="status" class="muted" id="recording-starting">{t('media.starting')}</p>{/if}
        {#if editor.busy}<p role="status" class="muted">{t('media.processing')}</p>{/if}
        {#if editor.media.length > 0}
          <ul class="attached">
            {#each editor.media as m (m.ref.media_id)}
              {@const shown = shownMedia(m.ref)}
              <li class:voice={m.ref.type === 'audio'}>
                <div class="thumb">
                  {#if shown.type === 'photo'}
                    <MediaImage image={shown} source={editor.source} alt={t('media.photoAlt')} />
                  {:else if shown.poster}
                    <MediaImage image={shown.poster} source={editor.source} alt={t('media.videoLabel')} />
                  {:else}
                    <span class="kind">{t('media.audioLabel')}</span>
                  {/if}
                </div>
                <button type="button" onclick={() => editor.removeMedia(m.ref.media_id)}>{t('media.remove')}</button>
              {#if m.ref.type === 'audio'}
                {#if m.ref.transcript}<details><summary>{t('media.transcript')}</summary><p>{m.ref.transcript}</p></details>{/if}
                <JournalModel {editor} feature="transcribe" clip={m}/>
              {/if}
            </li>
            {/each}
          </ul>
        {/if}
      </fieldset>
<style>
  fieldset { margin: 0 0 var(--gap); padding: .75rem; border: 1px solid var(--border); border-radius: var(--radius); }
  legend { font-weight: 600; padding: 0 .25rem; }
  .tools, .recording { display:flex; flex-wrap:wrap; gap:.5rem; align-items:center; }
  .attached { list-style:none; margin:.75rem 0 0; padding:0; display:flex; flex-wrap:wrap; gap:.75rem; }
  .attached li { display:grid; gap:.25rem; width:8rem; }
  .attached li.voice { width: min(100%, 30rem); min-width: 0; }
  .thumb { height:6rem; border:1px solid var(--border); border-radius:var(--radius); overflow:hidden; }
  .kind { display:block; padding:.5rem; font-size:.875rem; }
  .muted { color:var(--text-muted); }
</style>
