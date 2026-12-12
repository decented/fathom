<script lang="ts">
  import type { MessageId } from '../t';
  import { t } from '../t';
  import type { BootProblem } from '../shell/boot';

  // What to try when Fathom's storage will not open (M2 final review F2): the steps that fit the cause, then the ones that fit any cause.
  let { problem }: { problem: BootProblem } = $props();

  const STEPS: Record<BootProblem, MessageId[]> = {
    blocked: ['boot.try.private', 'boot.try.blocked'],
    version: ['boot.try.version'],
    storage: ['boot.try.space'],
    waiting: ['boot.try.tabs'],
    unknown: ['boot.try.private', 'boot.try.blocked', 'boot.try.tabs'],
  };
  const steps = $derived(STEPS[problem]);
</script>

<h2>{t('boot.try')}</h2>
<ul class="try">
  {#each steps as step (step)}
    <li>{t(step)}</li>
  {/each}
</ul>
