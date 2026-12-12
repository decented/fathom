<script lang="ts">
  import type { MediaRef } from '$lib/views';
  import { openBlob, type BlobSource } from './blob';
  import { arrivals } from './blob-arrivals';
  import MediaImage from './MediaImage.svelte';
  import { t } from '../t';

  // Audio or video played inline from the decrypted local copy (spec 07 §5). The file is decrypted when the person asks to play it, never
  // earlier (a video can be 200 MB), and the object URL is revoked when the player goes.
  let { media, source }: { media: MediaRef; source: BlobSource } = $props();

  let url = $state<string | null>(null);
  let busy = $state(false);
  let missing = $state(false);
  let made: string | null = null;
  let alive = true;
  // How many times this file had arrived when play was last pressed; only an arrival after that clears the note.
  let triedAt = 0;

  const label = $derived(media.type === 'video' ? t('media.videoLabel') : t('media.audioLabel'));

  async function load(): Promise<void> {
    if (busy || url !== null) return;
    busy = true;
    missing = false;
    triedAt = arrivals.get(media.sha256) ?? 0;
    try {
      const bytes = await openBlob(source, { sha256: media.sha256, key: media.key, mime: media.mime });
      // Review L6: the player may have gone while the file was being decrypted; then no URL is made (it would never be revoked).
      if (!alive) return;
      if (bytes === null) {
        missing = true;
        return;
      }
      made = URL.createObjectURL(new Blob([bytes as BlobPart], { type: media.mime }));
      url = made;
    } catch {
      if (alive) missing = true;
    } finally {
      if (alive) busy = false;
    }
  }

  // A file that was not here when the person pressed play is on its way (spec 05 §6): once it arrives the note goes and play works.
  $effect(() => {
    if (missing && (arrivals.get(media.sha256) ?? 0) !== triedAt) missing = false;
  });

  $effect(() => () => {
    alive = false;
    if (made !== null) URL.revokeObjectURL(made);
    made = null;
  });
</script>

<figure class="player">
  <figcaption>{label}</figcaption>
  {#if url === null}
    {#if media.type === 'video' && media.poster}
      <div class="poster"><MediaImage image={media.poster} {source} alt={label} lazy /></div>
    {/if}
    <button type="button" onclick={load} disabled={busy}>{busy ? t('common.loading') : t('media.play')}</button>
    {#if missing}<p class="note" role="status">{t('entry.mediaElsewhere')}</p>{/if}
  {:else if media.type === 'video'}
    <!-- svelte-ignore a11y_media_has_caption -->
    <video src={url} controls autoplay playsinline aria-label={label}></video>
  {:else}
    <audio src={url} controls autoplay aria-label={label}></audio>
  {/if}
  {#if media.transcript}
    <details>
      <summary>{t('media.transcript')}</summary>
      <p class="transcript">{media.transcript}</p>
    </details>
  {/if}
</figure>

<style>
  .player {
    margin: 0 0 var(--gap);
    padding: 0.75rem;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
  }
  figcaption {
    font-weight: 600;
    margin-bottom: 0.5rem;
  }
  .poster {
    max-width: 24rem;
    aspect-ratio: 16 / 9;
    margin-bottom: 0.5rem;
  }
  video,
  audio {
    display: block;
    width: 100%;
    max-width: 40rem;
  }
  .note,
  .transcript {
    margin: 0.5rem 0 0;
    white-space: pre-wrap;
  }
</style>
