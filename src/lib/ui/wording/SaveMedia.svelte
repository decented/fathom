<script lang="ts">
  import type { MediaRef } from '$lib/views';
  import { browserFilesDom, saveFile } from '../../platform/browser/files';
  import { openBlob, type BlobSource } from '../log/blob';
  import { t } from '../t';
  import { mediaFileName } from './wording';

  // Saving a photo or a recording of another wording. Only the web can: the Android and desktop apps' own save takes no file of these kinds, so there the buttons aren't drawn.
  let { media, source }: { media: readonly MediaRef[]; source: BlobSource } = $props();
  const web = import.meta.env.VITE_FATHOM_TARGET !== 'android' && import.meta.env.VITE_FATHOM_TARGET !== 'desktop';

  let missing = $state(false);
  async function save(m: MediaRef, n: number): Promise<void> {
    missing = false;
    const bytes = await openBlob(source, { sha256: m.sha256, key: m.key, mime: m.mime });
    if (bytes === null) missing = true;
    else saveFile(browserFilesDom(window), mediaFileName(m, n), m.mime, bytes);
  }
</script>

{#if web}
  <p class="save">
    {#each media as m, i (m.mediaId)}
      <button type="button" onclick={() => void save(m, i + 1)}>{t(m.type === 'photo' ? 'wording.savePhoto' : m.type === 'video' ? 'wording.saveVideo' : 'wording.saveRecording', { n: i + 1 })}</button>
    {/each}
  </p>
  {#if missing}<p role="status">{t('entry.mediaElsewhere')}</p>{/if}
{/if}

<style>
  .save {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    margin: 0 0 0.5rem;
  }
</style>
