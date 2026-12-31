<script lang="ts">
  import { onDestroy } from 'svelte';
  import { repairNow, repairUnfinished, type RepairNowResult } from '../../app/repair-now';
  import type { ProfileSession } from '../../app/runtime';
  import type { SyncStatusState } from '../../app/sync-status';
  import { t } from '../t';
  import { countLabel } from './format';

  // Spec 05 §6: repair on demand, beside the weekly pass. Adults only (SyncSection), and only while the lanes it runs on are up.
  let { session, status }: { session: Pick<ProfileSession, 'closed' | 'fathom' | 'repairFacts' | 'repairMedia'> | null; status: SyncStatusState } = $props();
  const canRepair = $derived(!!session && !session.closed && status.kind === 'ready' && !status.readOnly && status.transport.network === 'running');
  let running = $state(false), failed = $state(false), result = $state<RepairNowResult | null>(null);
  const unfinished = $derived(!!result && repairUnfinished(result));
  const leaving = new AbortController();
  onDestroy(() => leaving.abort());
  async function repair(): Promise<void> {
    if (!session || session.closed || running) return;
    running = true; failed = false; result = null;
    try { result = await repairNow(session, leaving.signal); failed = result === null; } catch { failed = true; } finally { running = false; }
  }
</script>

<section aria-labelledby="sp-repair" aria-busy={running}>
  <h2 id="sp-repair">{t('sync.repair.title')}</h2>
  <p class="help">{t('sync.repair.help')}</p>
  <button type="button" disabled={!canRepair || running} onclick={() => void repair()}>{t('sync.repair.now')}</button>
  <div role="status">
    {#if running}<p>{t('sync.repair.running')}</p>
    {:else if failed}<p class="problem">{t('sync.repair.failed')}</p>
    {:else if result}
      <p>{t('sync.repair.result', { checked: countLabel(result.checked), total: countLabel(result.relays), facts: countLabel(result.facts), media: countLabel(result.mediaSent) })}</p>
      {#if result.mediaSending}<p>{t('sync.repair.sending')}</p>{/if}
      {#if result.mediaTooLarge > 0}<p>{t('sync.repair.tooLarge')}</p>{/if}
      {#if unfinished}<p>{t('sync.repair.unfinished')}</p>{/if}
    {/if}
  </div>
</section>
