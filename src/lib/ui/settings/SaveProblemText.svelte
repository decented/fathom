<script lang="ts">
  import { problemWords, type SaveProblem } from '../log/errors';

  // The words for a refused save, chosen here in markup (no message text is held in script state).
  let { problem }: { problem: SaveProblem } = $props();
</script>

{problemWords(problem)}
