<script lang="ts">
  import type { RemovedAs } from '../shell/removed-line';
  import type { MessageId } from '../t';
  import { t } from '../t';

  // This device was removed and says so (spec 15 §1, 02 §4), for as long as that counts. It blocks nothing.
  // A child's phone can be set up again as it is (01 §7), and no other screen leads there once a phone has a profile, so the child's words have the way to it. It deletes nothing: the scan needs a parent's code,
  // and the question comes after it. The desktop app has no set-up for a child yet (02 §3).
  // `quiet` is for the copy beside the Sync panel's words: the frame's line has said it already.
  let { as, quiet = false }: { as: RemovedAs; quiet?: boolean } = $props();
  const WORDS = { parent: 'removed.parent', alone: 'removed.alone', child: 'removed.child' } satisfies Record<RemovedAs, MessageId>;
</script>

<div class="line" role={quiet ? undefined : 'status'}>
  <p>{t(WORDS[as])}</p>
  <!-- The way to use a parent's or a lone adult's device again is folded away: the whole of it would push the page off a small phone. -->
  {#if as !== 'child'}
    <details>
      <summary>{t('removed.againTitle')}</summary>
      <p>{t('removed.again')}</p>
      {#if as === 'parent'}<p>{t('removed.againChild')}</p>{/if}
    </details>
  {/if}
</div>
{#if as === 'child' && !quiet && import.meta.env.VITE_FATHOM_TARGET !== 'desktop'}<p class="way"><a class="button" href="/setup/child-device">{t('setup.choice.child')}</a></p>{/if}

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
  .way { margin: -0.75rem 0 1.5rem; }
  .line :global(p) {
    margin: 0;
  }
  .line :global(details p) {
    margin-top: 0.5rem;
  }
</style>
