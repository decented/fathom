<script lang="ts">
  import { untrack } from 'svelte';
  import { openBlob, type BlobRef, type BlobSource } from './blob';
  import { arrivals } from './blob-arrivals';
  import { t } from '../t';

  // One image from an entry (a photo, or a video's poster frame), decrypted when it scrolls into view and shown from an object URL
  // that is revoked when it goes (spec 07 §5). A file that is not on this device says so, in words ("on another device"), and opens when it arrives (spec 05 §6).
  let { image, source, alt, lazy = false, fit = 'cover' }: { image: BlobRef; source: BlobSource; alt: string; lazy?: boolean; fit?: 'cover' | 'contain' } = $props();

  let host = $state<HTMLElement>();
  let seen = $state(false);
  let url = $state<string | null>(null);
  let missing = $state(false);
  // Only an image showing the note follows arrivals: one that is on screen is not touched when some other file arrives (no flicker, no second decryption).
  let reopen = $state(0);
  let openedAt = 0;
  const arrivedCount = (): number => arrivals.get(image.sha256) ?? 0;

  $effect(() => {
    if (!lazy) {
      seen = true;
      return;
    }
    if (seen || !host) return;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) seen = true;
    });
    io.observe(host);
    return () => io.disconnect();
  });

  // This file arrived (it is only counted when it was fetched) after the note was decided: open it again.
  $effect(() => { if (missing && arrivedCount() !== openedAt) reopen++; });

  $effect(() => {
    if (!seen) return;
    void reopen;
    openedAt = untrack(arrivedCount);
    const ref = image;
    let alive = true;
    let made: string | null = null;
    missing = false;
    openBlob(source, ref).then(
      (bytes) => {
        if (!alive) return;
        if (bytes === null) {
          missing = true;
          return;
        }
        made = URL.createObjectURL(new Blob([bytes as BlobPart], { type: ref.mime }));
        url = made;
      },
      () => {
        if (alive) missing = true;
      },
    );
    return () => {
      alive = false;
      if (made !== null) URL.revokeObjectURL(made);
      url = null;
    };
  });
</script>

<span class="frame" bind:this={host}>
  {#if url}
    <img src={url} {alt} class={fit} />
  {:else if missing}
    <span class="note">{t('entry.mediaElsewhere')}</span>
  {:else}
    <span class="note" role={alt ? 'img' : undefined} aria-label={alt || undefined} aria-hidden={alt ? undefined : 'true'}></span>
  {/if}
</span>

<style>
  .frame {
    display: block;
    width: 100%;
    height: 100%;
    min-height: 3rem;
    background: var(--surface-2);
    overflow: hidden;
  }
  img {
    display: block;
    width: 100%;
    height: 100%;
  }
  .cover {
    object-fit: cover;
  }
  .contain {
    object-fit: contain;
  }
  .note {
    display: block;
    padding: 0.5rem;
    font-size: 0.875rem;
    color: var(--text-muted);
  }
</style>
