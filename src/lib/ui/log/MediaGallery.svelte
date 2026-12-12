<script lang="ts">
  import type { MediaRef } from '$lib/views';
  import type { BlobSource } from './blob';
  import MediaImage from './MediaImage.svelte';
  import MediaPlayer from './MediaPlayer.svelte';
  import PhotoViewer from './PhotoViewer.svelte';
  import { t } from '../t';

  // An entry's media (spec 07 §5): photos laid out by count, one full width, two side by side, three as one large and two small,
  // four or more as a 2x2 grid with "+N" on the last cell; a tap opens the full-screen viewer. Audio and video play inline below.
  let { media, source }: { media: MediaRef[]; source: BlobSource } = $props();

  const photos = $derived(media.filter((m) => m.type === 'photo'));
  const clips = $derived(media.filter((m) => m.type !== 'photo'));
  const shown = $derived(photos.slice(0, 4));
  const extra = $derived(photos.length - 4);

  let viewing = $state<number | null>(null);
  let opener: HTMLElement | null = null;

  function open(i: number, event: MouseEvent): void {
    opener = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
    viewing = i;
  }
  function closed(): void {
    viewing = null;
    opener?.focus();
  }
</script>

{#if photos.length > 0}
  <div class="photos n{Math.min(photos.length, 4)}">
    {#each shown as p, i (p.mediaId)}
      <button type="button" class="cell" aria-label={t('media.photoOpen', { n: i + 1, total: photos.length })} onclick={(e) => open(i, e)}>
        <MediaImage image={p} {source} alt={t('media.photoAlt')} lazy />
        {#if i === 3 && extra > 0}<span class="more" aria-hidden="true">{t('media.more', { count: extra })}</span>{/if}
      </button>
    {/each}
  </div>
{/if}

{#each clips as c (c.mediaId)}
  <MediaPlayer media={c} {source} />
{/each}

{#if viewing !== null}
  <PhotoViewer {photos} bind:index={viewing} {source} onclose={closed} />
{/if}

<style>
  .photos {
    display: grid;
    gap: 0.25rem;
    margin-bottom: var(--gap);
    max-width: 40rem;
  }
  .cell {
    position: relative;
    padding: 0;
    border: 0;
    border-radius: 0;
    background: none;
    min-height: 0;
    overflow: hidden;
    aspect-ratio: 4 / 3;
  }
  .n1 {
    grid-template-columns: 1fr;
  }
  .n2 {
    grid-template-columns: 1fr 1fr;
  }
  .n3 {
    grid-template-columns: 1fr 1fr;
    grid-template-rows: 1fr 1fr;
  }
  .n3 .cell:first-child {
    grid-row: 1 / 3;
    aspect-ratio: auto;
  }
  .n4 {
    grid-template-columns: 1fr 1fr;
  }
  .more {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    background: rgb(0 0 0 / 0.55);
    color: #fff;
    font-size: 1.75rem;
    font-weight: 700;
  }
</style>
