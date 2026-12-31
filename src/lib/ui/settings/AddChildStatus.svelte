<script lang="ts">
  import type { AddChildState } from '../../app/family';
  import { liveSnapshot } from '../log/live.svelte';
  import type { MessageId } from '../t';
  import { t } from '../t';
  import { canCancelAdd } from './add-child-view';
  import { addChildId, familyHost } from './family-host.svelte';
  import FlowStatus from './FlowStatus.svelte';

  // Adding a child that is not finished (spec 01 §5; family.ts `addChildStatus`): where it is, what it waits for, and the ways out. Cancelling is possible
  // until the family record lists the child (`cancelAddChild`); the code of the child-persona pairing can be shown again if it was put away.
  const adding = $derived(familyHost.adding);
  const live = liveSnapshot();
  const record = $derived(live.value?.ledger.record ?? null);

  const STEP: Record<AddChildState, MessageId> = {
    started: 'family.step.confirm',
    confirmed: 'family.step.prepare',
    keyed: 'family.step.link',
    linked: 'family.step.make',
    vaulted: 'family.step.make',
    recorded: 'family.step.finish',
    saved: 'family.step.finish',
  };
  /** The add waits at the child's Signet, with a code to show. */
  const pairing = $derived(familyHost.childUri !== null && familyHost.codeFor === 'child');
  const cancellable = $derived(adding !== null && canCancelAdd(adding.state, record === null || record.vaults.some((v) => v.vaultId === adding.vault)));
  let problem = $state<MessageId | null>(null);

  async function cancel(): Promise<void> {
    const r = await familyHost.cancelAddChild();
    problem = r.ok ? null : r.reason === 'read-only' ? 'sync.readOnly' : 'family.cancel.tooLate';
  }
</script>

{#if adding}
  <section class="notice" aria-labelledby="adding-h">
    <h3 id="adding-h">{t('family.adding', { name: adding.name })}</h3>
    <p>{t(pairing ? 'family.step.link' : STEP[adding.state])}</p>
    {#if adding.linksSkipped}<p class="help">{t('family.adding.skipped', { name: adding.name })}</p>{/if}
    <FlowStatus id={addChildId} />
    <div class="actions">
      {#if pairing && familyHost.codeHidden}
        <button type="button" onclick={() => (familyHost.codeHidden = false)}>{t('family.pair.show')}</button>
      {/if}
      {#if cancellable}<button type="button" onclick={() => void cancel()}>{t('family.cancel.action')}</button>{/if}
    </div>
    {#if problem}<p class="problem" role="alert">{t(problem)}</p>{/if}
  </section>
{/if}
