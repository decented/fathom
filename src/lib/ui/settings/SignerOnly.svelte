<script lang="ts">
  import { isSignerOnly, signerOnlyOffer } from '../../app/signer-only';
  import { liveSnapshot } from '../log/live.svelte';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import { familyHost, SIGNER_ONLY_FLOW } from './family-host.svelte';
  import FlowStatus from './FlowStatus.svelte';

  // A guardian's profile on a shared tablet (02 §3, 01 §4; M4 task 10): once another of the guardian's devices holds the roots, Fathom offers to make this
  // profile signer-only. Confirmed first; it then marks this device, drops every root and tier key this profile holds and keeps only the signer connection
  // the children's profiles on this tablet use for their batches.
  const live = liveSnapshot();
  const profile = $derived(shell.snap.profile);
  const children = $derived(shell.snap.profiles.filter((p) => p.role === 'child').length);
  const marked = $derived(profile !== null && isSignerOnly(live.value, profile.device));
  const offered = $derived(profile !== null && profile.role === 'guardian' && signerOnlyOffer(live.value, profile.person, profile.device, children));
  let started = $state(false);
  async function convert(): Promise<void> {
    started = (await familyHost.makeSignerOnly(children)).ok;
  }
</script>

{#if marked || offered || started}
  <section aria-labelledby="signer-only-h">
    <h2 id="signer-only-h">{t('settings.signerOnly.title')}</h2>
    {#if marked}
      <p role="status">{t('settings.signerOnly.done')}</p>
    {:else}
      <p class="help">{t('settings.signerOnly.help')}</p>
    {/if}
    {#if started}<FlowStatus id={SIGNER_ONLY_FLOW} />{/if}
    {#if offered && !started}
      <div class="row-actions"><button type="button" onclick={() => void convert()}>{t('settings.signerOnly.action')}</button></div>
    {/if}
  </section>
{/if}
