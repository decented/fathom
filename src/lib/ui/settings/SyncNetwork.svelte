<script lang="ts">
  import { personal, statusWords } from './personal-words';
  import { settleFocus } from '../plan/refocus';
  import type { ProfileSession, SignerState } from '../../app/runtime';
  import MessagesWaiting from './MessagesWaiting.svelte';
  import type { Snapshot } from '../../core';
  import type { SyncStatusState } from '../../app/sync-status';
  import { unreadGuardians } from '../../app/unread-guardians';
  import { shell } from '../shell/shell.svelte';
  import { deviceOf } from './device-words';
  import { t } from '../t';
  import { laneMessages, networkMessage } from './sync-status';

  // Spec 05 §6: sync runs on its own. This is read-only status per lane plus "Sync now" (nudges the lanes and clears a stop)
  // and "Stop sending" (holds only the publish lane; enabled whenever publishing is on, whatever ingress or media are doing).
  let { session, signer, snapshot, mode, status }: { session: Pick<ProfileSession, 'closed' | 'requestOutbox' | 'stopOutbox' | 'openMessages'> | null; signer?: SignerState | undefined; snapshot?: Snapshot | null; mode: 1 | 2 | 3; status: SyncStatusState } = $props();
  const ready = $derived(status.kind === 'ready' ? status : null);
  const transport = $derived(ready?.transport ?? null);
  const unread = $derived(snapshot && shell.snap.profile?.role === 'guardian' ? unreadGuardians(snapshot, shell.snap.profile.person, shell.snap.profile.device) : []);
  const canSync = $derived(!!session && !session.closed && mode === 2 && !!ready && !ready.readOnly && (ready.transport.network !== 'held' || ready.transport.poolFailed));
  let stopping = $state(false), stopFailed = $state(false);
  // A stop that worked makes its own button unavailable, which would drop the focus: it goes to the section's heading, unless the person has moved on.
  let stopped = $state(false);
  let heading = $state<HTMLElement>(), stopButton = $state<HTMLButtonElement>();
  $effect(() => {
    if (!stopped || (canSync && transport?.publish === 'on')) return;
    stopped = false;
    settleFocus(stopButton, [heading]);
  });
  function syncNow(): void {
    if (stopping) return;
    stopped = false; stopFailed = false; if (session && !session.closed) session.requestOutbox();
  }
  async function stop(): Promise<void> {
    if (!session || session.closed || stopping) return;
    stopping = true; stopFailed = false;
    try { await session.stopOutbox(); stopped = true; } catch { stopFailed = true; } finally { stopping = false; }
  }
</script>

<section aria-labelledby="sp-network" aria-busy={status.kind === 'loading'}>
  <h2 id="sp-network" tabindex="-1" bind:this={heading}>{t('sync.panel.networkTitle')}</h2>
  {#if transport}
    <p role="status">{t(statusWords(networkMessage(transport, ready?.readOnly ?? false)))}</p>
    {#each laneMessages(transport) as message (message)}<p>{t(statusWords(message))}</p>{/each}
    {#if snapshot}{#each transport.keysHeld ?? [] as device (device)}<p>{t(personal('sync.panel.keysHeld', 'solo.sync.panel.keysHeld'), { device: deviceOf(snapshot, device) })}</p>{/each}{/if}
    {#each unread as one, i (i)}<p>{t(one.several ? 'sync.panel.unreadGuardianPress' : 'sync.panel.unreadGuardian', { name: one.name })}</p>{/each}
    {#if transport.inbox}<p>{t('sync.panel.openingIdentity', { opened: transport.inbox.opened, total: transport.inbox.total })}</p>{/if}
    <MessagesWaiting {session} {signer} {transport} {heading} />
  {:else}
    <p role="status">{status.kind === 'failed' ? t('sync.panel.localStatusFailed') : status.kind === 'closed' ? t('sync.panel.localStatusClosed') : t('common.loading')}</p>
  {/if}
  <p class="help">{t(personal('sync.panel.networkHelp', 'solo.sync.panel.networkHelp'))}</p>
  <div class="actions">
    <button type="button" disabled={!canSync} aria-disabled={stopping} onclick={syncNow}>{t('sync.now')}</button>
    <button type="button" bind:this={stopButton} disabled={!canSync || transport?.publish !== 'on'} aria-disabled={stopping} onclick={() => void stop()}>{t(personal('sync.send.stop', 'solo.sync.send.stop'))}</button>
  </div>
  {#if stopFailed}<p role="status" class="problem">{t('sync.send.changed')}</p>{/if}
</section>

<style>
  .actions { display: flex; flex-wrap: wrap; gap: 0.75rem; }
</style>
