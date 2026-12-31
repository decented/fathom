<script lang="ts">
  import { tick, type Snippet } from 'svelte';
  import { settleFocus } from '../../plan/refocus';
  import { t } from '../../t';
  import type { ShareIntake } from './share-intake.svelte';

  // The capture screen while something another app shared is on its way, and after. The focus goes to the waiting heading, then on to the heading of what is there
  // (WCAG 2.4.3), however the wait ends; what happened is said once, in a line that is on the page all along, as a screen reader may miss one that arrives with its words.
  // `failed`: the screen shows an alert of its own, which says it.
  let { intake, failed, onstop, children }: { intake: ShareIntake; failed: boolean; onstop: () => void; children: Snippet } = $props();
  let heading = $state<HTMLElement>(), content = $state<HTMLElement>();
  let waited = false;
  const said = $derived(intake.pending || failed ? '' : intake.ended === 'arrived' ? t('capture.shareArrived') : intake.ended === 'stopped' ? t('capture.shareStopped') : '');
  // An alert, then or later, has the last word: once it goes, what is on the screen is no longer what was shared.
  $effect(() => {
    if (failed && intake.ended) intake.ended = null;
  });
  $effect(() => {
    if (intake.pending) {
      waited = true;
      heading?.focus();
    } else if (waited) {
      waited = false;
      // The button that was pressed is gone and leaves the focus on the page's body; someone who has gone elsewhere is left there.
      void tick().then(() => settleFocus(null, [content?.querySelector<HTMLElement>('h1')]));
    }
  });
</script>

<p role="status" data-testid="share-said">{said}</p>
{#if intake.pending}
  <h1 tabindex="-1" bind:this={heading}>{t('capture.shareOpening')}</h1>
  <p id="share-stop-help">{t('capture.shareStopHelp')}</p>
  <button type="button" aria-describedby="share-stop-help" onclick={onstop}>{t('capture.shareStop')}</button>
{/if}
<!-- Hidden, not removed, while a share is on its way, so what was here is as it was if the person stops waiting. -->
<div hidden={intake.pending} bind:this={content}>{@render children()}</div>

<style>
  [role='status']:empty { margin:0; }
</style>
