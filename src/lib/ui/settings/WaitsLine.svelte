<script lang="ts">
  import { t } from '../t';

  // A device that waits for a yes says so (spec 15 §1, 04 §5), until the record lists it. Nothing to press here: the yes is given on the other device.
  let { by }: { by: string | null } = $props();
</script>

<div class="line" role="status">
  <p>{by === null ? t('waits.yours') : t('waits.guardian', { guardian: by })}</p>
</div>

<style>
  .line {
    margin: 0 0 1.5rem;
    padding: 0.75rem 1rem;
    border-radius: var(--radius);
    background: var(--warn-bg);
    color: var(--warn-text);
    border: 1px solid var(--border);
    overflow-wrap: anywhere;
  }
  .line :global(p) {
    margin: 0;
  }
</style>
