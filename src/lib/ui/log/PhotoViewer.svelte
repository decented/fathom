<script lang="ts">
  import type { MediaRef } from '$lib/views';
  import type { BlobSource } from './blob';
  import MediaImage from './MediaImage.svelte';
  import { t } from '../t';

  // The full-screen viewer for an entry's photos (spec 07 §5: "a full-screen viewer with swipe"). A modal dialog, so focus stays inside and
  // Escape closes it; the arrow keys and a swipe move between photos. Opening and closing are the person's own actions.
  let { photos, index = $bindable(0), source, onclose }: { photos: MediaRef[]; index: number; source: BlobSource; onclose: () => void } = $props();

  let dialog = $state<HTMLDialogElement>();
  let startX: number | null = null;

  $effect(() => {
    if (dialog && !dialog.open) dialog.showModal();
  });

  const go = (by: number): void => {
    const next = index + by;
    if (next >= 0 && next < photos.length) index = next;
  };

  function onKey(event: KeyboardEvent): void {
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      go(-1);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      go(1);
    }
  }

  function onPointerUp(event: PointerEvent): void {
    if (startX === null) return;
    const dx = event.clientX - startX;
    startX = null;
    if (Math.abs(dx) > 50) go(dx < 0 ? 1 : -1);
  }

  const photo = $derived(photos[index]);
</script>

<dialog bind:this={dialog} aria-label={t('viewer.label')} onclose={onclose} onkeydown={onKey}>
  <div class="bar">
    <span class="pos" role="status">{t('viewer.position', { n: index + 1, total: photos.length })}</span>
    <button type="button" onclick={() => dialog?.close()}>{t('common.close')}</button>
  </div>
  <div class="stage" onpointerdown={(e) => (startX = e.clientX)} onpointerup={onPointerUp} onpointercancel={() => (startX = null)} role="presentation">
    {#if photo}
      {#key photo.sha256}
        <MediaImage image={photo} {source} alt={t('media.photoAlt')} fit="contain" />
      {/key}
    {/if}
  </div>
  <div class="nav">
    <button type="button" onclick={() => go(-1)} disabled={index === 0}>{t('viewer.previous')}</button>
    <button type="button" onclick={() => go(1)} disabled={index >= photos.length - 1}>{t('viewer.next')}</button>
  </div>
</dialog>

<style>
  dialog {
    width: 100vw;
    max-width: 100vw;
    height: 100dvh;
    max-height: 100dvh;
    margin: 0;
    padding: 0;
    border: 0;
    background: #000;
    color: #fff;
  }
  dialog::backdrop {
    background: #000;
  }
  dialog[open] {
    display: grid;
    grid-template-rows: auto 1fr auto;
  }
  .bar,
  .nav {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 1rem;
    padding: 0.5rem 1rem;
  }
  .stage {
    min-height: 0;
    touch-action: pan-y;
  }
  .stage :global(.frame) {
    background: #000;
  }
  button {
    background: #fff;
    color: #000;
    border-color: #fff;
  }
  button:disabled {
    opacity: 0.4;
  }
</style>
