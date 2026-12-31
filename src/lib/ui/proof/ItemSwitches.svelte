<script lang="ts">
  import type { ProofEarlier } from '../../core/proof/versions';
  import { t } from '../t';
  import { earlierWords } from './form.svelte';

  // What goes in of one chosen item (spec 10 §4): its text, and an entry's photos and recordings. Where the file gives more than the item says now, that is said here, at the choice.
  type Change = (e: Event & { currentTarget: HTMLInputElement }) => void;
  let { id, entry, showText, includeMedia, earlier, ontext, onmedia }: { /** Of the line, for the switch it belongs to. */ id: string; entry: boolean; showText: boolean; includeMedia: boolean; earlier: ProofEarlier; ontext: Change; onmedia: Change } = $props();
  const said = $derived(earlierWords(earlier, showText, includeMedia));
</script>

<div class="switches">
  <label><input type="checkbox" checked={showText} onchange={ontext} aria-describedby={said.length > 0 && showText ? id : undefined} /> {t('proof.showText')}</label>
  {#if entry}<label><input type="checkbox" checked={includeMedia} onchange={onmedia} aria-describedby={said.length > 0 && !showText ? id : undefined} /> {t('proof.includeMedia')}</label>{/if}
  {#if said.length > 0}<p class="warn" {id}>{said.map((one) => t(one)).join(' ')}</p>{/if}
</div>

<style>
  .switches {
    padding-left: 1.75rem;
  }
  label {
    display: flex;
    gap: 0.5rem;
    align-items: center;
    min-height: var(--target);
    overflow-wrap: anywhere;
  }
  .warn {
    margin: 0.25rem 0;
    padding: 0.5rem 0.75rem;
    border-radius: var(--radius);
    background: var(--warn-bg);
    color: var(--warn-text);
  }
</style>
