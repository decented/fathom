<script lang="ts">
  import type { AddChildState } from '../../app/family';
  import type { MessageId } from '../t';
  import { t } from '../t';
  import { addChildId, familyHost } from './family-host.svelte';
  import FlowStatus from './FlowStatus.svelte';

  // Adding a child that is not finished (spec 01 §5; family.ts `addChildStatus`): where it is, what it waits for, and the ways out. Cancelling is possible only
  // until the child's vault exists (`cancelAddChild`); the code of the child-persona pairing can be shown again if it was put away.
  const adding = $derived(familyHost.adding);

  const STEP: Record<AddChildState, MessageId> = {
    started: 'family.step.confirm',
    confirmed: 'family.step.prepare',
    keyed: 'family.step.link',
    linked: 'family.step.make',
    vaulted: 'family.step.make',
    recorded: 'family.step.finish',
    saved: 'family.step.finish',
  };
  const cancellable = $derived(adding !== null && (['started', 'confirmed', 'keyed', 'linked'] as AddChildState[]).includes(adding.state));
  let problem = $state<MessageId | null>(null);

  async function cancel(): Promise<void> {
    const r = await familyHost.cancelAddChild();
    problem = r.ok ? null : 'family.cancel.tooLate';
  }
</script>

{#if adding}
  <section class="notice" aria-labelledby="adding-h">
    <h3 id="adding-h">{t('family.adding', { name: adding.name })}</h3>
    <p>{t(STEP[adding.state])}</p>
    {#if adding.linksSkipped}<p class="help">{t('family.adding.skipped', { name: adding.name })}</p>{/if}
    <FlowStatus id={addChildId} />
    <div class="actions">
      {#if adding.state === 'keyed' && familyHost.codeHidden && familyHost.childUri !== null}
        <button type="button" onclick={() => (familyHost.codeHidden = false)}>{t('family.pair.show')}</button>
      {/if}
      {#if cancellable}<button type="button" onclick={() => void cancel()}>{t('family.cancel.action')}</button>{/if}
    </div>
    {#if problem}<p class="problem" role="alert">{t(problem)}</p>{/if}
  </section>
{/if}
