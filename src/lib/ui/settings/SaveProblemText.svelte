<script lang="ts">
  import type { SaveProblem } from '../log/errors';
  import { t } from '../t';

  // The words for a refused save, chosen here in markup (no message text is held in script state).
  let { problem }: { problem: SaveProblem } = $props();
</script>

{#if problem.id === 'errors.tooLarge'}{t(problem.id, { size: problem.size, cap: problem.cap })}{:else}{t(problem.id)}{/if}
