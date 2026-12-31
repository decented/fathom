<script lang="ts">
  import { t } from '../t';

  // The line for a part of a screen whose code did not load. A browser may keep a failed `import()` and answer it again from memory, so the way to
  // try again is a reload, as for the frame's own parts (lazy-part.svelte.ts). `to`: load that path as a new document in place of this page.
  let { to }: { to?: string } = $props();
</script>

<p role="alert">{t('shell.partMissing')} <button type="button" onclick={() => (to === undefined ? location.reload() : location.replace(to))}>{t('common.retry')}</button></p>
