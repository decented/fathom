<script lang="ts">
  import { onMount } from 'svelte';
  import { t } from '../../t';
  import PostText from './PostText.svelte';
  import { repeatOfferWords, type RepeatAnswer, type RepeatOffer } from './repeat-offer';

  // The repeat a post seems to state (spec 09 §12). Nothing is set until the person says so; unanswered, the event is a single one, and the offer says that too.
  // `repeats`: the form repeats already, set here or by hand, so there is nothing left to offer. Set by hand, the question goes and only the post stays.
  let { offer, repeats, answer = $bindable(null), post = '', disabled = false, onrepeat }: { offer: RepeatOffer; repeats: boolean; answer?: RepeatAnswer; post?: string; disabled?: boolean; onrepeat: () => void } = $props();
  let line = $state<HTMLElement>();
  // A screen reader may miss a line that arrives with its words, so they follow a moment after it.
  let ready = $state(false);
  onMount(() => {
    const timer = setTimeout(() => (ready = true), 100);
    return () => clearTimeout(timer);
  });
  const gone = $derived(repeats && answer !== 'repeat');
  const open = $derived(!repeats && answer !== 'once');
  const outcome = $derived(repeats ? (answer === 'repeat' ? t('capture.repeatSet') : '') : t('capture.repeatOnce'));
  function once() {
    answer = 'once';
    line?.focus();
  }
  function repeat() {
    answer = 'repeat';
    onrepeat();
  }
</script>

<div class:offer={!gone} role={gone ? undefined : 'group'} aria-labelledby={gone ? undefined : 'repeat-offer'}>
  <p id="repeat-offer" role="status" tabindex="-1" hidden={gone} bind:this={line}>{!ready ? '' : open ? `${t('capture.repeatOffer', { repeat: repeatOfferWords(offer) })} ${t('capture.repeatUnanswered')}` : outcome}</p>
  {#if open}<div class="answers">
    <button type="button" {disabled} onclick={repeat}>{t('capture.repeatYes')}</button>
    <button type="button" {disabled} onclick={once}>{t('capture.repeatNo')}</button>
  </div>{/if}
  {#if post}<PostText {post} />{/if}
</div>

<style>
  .offer { padding:1rem; margin-block:1rem; background:var(--surface); color:var(--text); border:1px solid var(--border); border-radius:var(--radius); overflow-wrap:anywhere; }
  p { margin:0; } p:empty { min-height:1.5em; } p:focus:not(:focus-visible) { outline:none; }
  .answers { display:flex; flex-wrap:wrap; gap:.75rem; margin-top:.75rem; }
</style>
