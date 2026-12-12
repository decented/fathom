<script lang="ts">
  import { personal, statusWords } from './personal-words';
  import type { ProfileSession } from '../../app/runtime';
  import type { SyncStatusState } from '../../app/sync-status';
  import { t } from '../t';
  import { laneMessages, networkMessage } from './sync-status';

  // Spec 05 §6: sync runs on its own. This is read-only status per lane plus "Sync now" (nudges the lanes and clears a stop)
  // and "Stop sending" (holds only the publish lane; enabled whenever publishing is on, whatever ingress or media are doing).
  let { session, mode, status }: { session: Pick<ProfileSession, 'closed' | 'requestOutbox' | 'stopOutbox'> | null; mode: 1 | 2 | 3; status: SyncStatusState } = $props();
  const ready = $derived(status.kind === 'ready' ? status : null);
  const transport = $derived(ready?.transport ?? null);
  const canSync = $derived(!!session && !session.closed && mode === 2 && !!ready && !ready.readOnly && (ready.transport.network !== 'held' || ready.transport.poolFailed));
  let stopping = $state(false), stopFailed = $state(false);
  function syncNow(): void { stopFailed = false; if (session && !session.closed) session.requestOutbox(); }
  async function stop(): Promise<void> {
    if (!session || session.closed || stopping) return;
    stopping = true; stopFailed = false;
    try { await session.stopOutbox(); } catch { stopFailed = true; } finally { stopping = false; }
  }
</script>

<section aria-labelledby="sp-network" aria-busy={status.kind === 'loading'}>
  <h2 id="sp-network">{t('sync.panel.networkTitle')}</h2>
  {#if transport}
    <p role="status">{t(statusWords(networkMessage(transport, ready?.readOnly ?? false)))}</p>
    {#each laneMessages(transport) as message (message)}<p>{t(statusWords(message))}</p>{/each}
    {#if transport.inbox}<p>{t('sync.panel.openingIdentity', { opened: transport.inbox.opened, total: transport.inbox.total })}</p>{/if}
  {:else}
    <p role="status">{status.kind === 'failed' ? t('sync.panel.localStatusFailed') : status.kind === 'closed' ? t('sync.panel.localStatusClosed') : t('common.loading')}</p>
  {/if}
  <p class="help">{t(personal('sync.panel.networkHelp', 'solo.sync.panel.networkHelp'))}</p>
  <div class="actions">
    <button type="button" disabled={!canSync || stopping} onclick={syncNow}>{t('sync.now')}</button>
    <button type="button" disabled={!canSync || stopping || transport?.publish !== 'on'} onclick={() => void stop()}>{t(personal('sync.send.stop', 'solo.sync.send.stop'))}</button>
  </div>
  {#if stopFailed}<p role="status" class="problem">{t('sync.send.changed')}</p>{/if}
</section>

<style>
  .actions { display: flex; flex-wrap: wrap; gap: 0.75rem; }
</style>
