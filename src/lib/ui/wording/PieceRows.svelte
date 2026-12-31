<script lang="ts">
  import type { BlobSource } from '../log/blob';
  import MediaGallery from '../log/MediaGallery.svelte';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import SaveMedia from './SaveMedia.svelte';
  import type { Row } from './wording';

  // What one piece says: its words, answers, photos and recordings, as the app shows them elsewhere.
  let { rows, savable = false }: { rows: readonly Row[]; savable?: boolean } = $props();

  const source: BlobSource = async (sha256) => {
    try {
      return (await shell.snap.session?.fathom().blob(sha256)) ?? null;
    } catch {
      return null;
    }
  };
</script>

{#each rows as row}
  {#if row.kind === 'text'}
    <dl><dt>{t(row.label)}</dt><dd>{row.text}</dd></dl>
  {:else if row.kind === 'turns'}
    <dl><dt>{t('wording.answers')}</dt>{#each row.turns as turn}<dd>{#if turn.from === 'ai'}<strong>{t('models.aiLabel')} </strong>{/if}{turn.text}</dd>{/each}</dl>
  {:else}
    <MediaGallery media={[...row.media]} {source} />
    {#if savable}<SaveMedia media={row.media} {source} />{/if}
  {/if}
{/each}

<style>
  dl {
    margin: 0.5rem 0;
  }
  dt {
    font-weight: 600;
  }
  dd {
    margin: 0.25rem 0 0;
    white-space: pre-wrap;
  }
</style>
