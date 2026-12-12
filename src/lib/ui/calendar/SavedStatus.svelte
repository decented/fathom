<script lang="ts">
  import { page } from '$app/state';
  import { savedFactsState } from '../../views/sync-queue';
  import { localSettingsState } from '../settings/local-state.svelte';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import { removalNamedDevices, signerOnlyDevices } from '../../core/bindings/signer-only';
  import { localAudienceReady } from './local-audience';
  import { calendarSave } from './save-receipt';

  let { owner, event }: { owner: string; event: string } = $props();
  const live = localSettingsState(true);
  const publishing = $derived(live.status.kind === 'ready' && live.status.transport.publish === 'on' && live.status.transport.network === 'running');
  const session = $derived(shell.snap.session);
  const receipt = $derived(session && calendarSave(session, owner, event, page.state?.calendarSave));
  const record = $derived(live.snapshot?.ledger.record);
  const offline = $derived(shell.snap.sessionState?.scheduler.offline);
  const eligible = $derived.by(() => {
    const snap = live.snapshot;
    if (!snap || !receipt) return new Map<string, string>();
    const excluded = new Set([...removalNamedDevices(snap.ledger), ...signerOnlyDevices(snap.ledger)]);
    return new Map([...snap.model.devices.values()].filter(binding => binding.cut === null && !excluded.has(binding.device))
      .map(binding => [binding.device, binding.person] as const));
  });
  const guardians = $derived(record?.guardians.filter(g => receipt?.guardians.includes(g.pubkey)
    && record.devices[g.pubkey]?.some(device => eligible.get(device) === g.pubkey)) ?? []);
  const localChildren = $derived.by(() => {
    const snap = live.snapshot, change = receipt;
    if (!snap || !change) return [];
    const family = snap.ledger.record;
    return family.children.filter(child => change.children.includes(child.pubkey) &&
      shell.snap.profiles.some(profile => profile.person === child.pubkey && eligible.get(profile.device) === child.pubkey && family.devices[child.pubkey]?.includes(profile.device)
        && localAudienceReady(snap, profile, change.facts)));
  });
  let publication = $state.raw<{ token: string; head: string; state: ReturnType<typeof savedFactsState> } | null>(null);
  const sendState = $derived(publication && publication.token === receipt?.token && publication.head === record?.eventId ? publication.state : 'unknown');

  $effect(() => {
    const change = receipt, current = session;
    const head = record?.eventId;
    publication = null;
    if (!current || current.closed || !change || !head || record?.storage.mode === 1 || !guardians.length) return;
    const outbox = current.fathom().outbox();
    let revision = 0;
    async function read() {
      const attempt = ++revision;
      try {
        const snapshot = await outbox.read();
        if (attempt === revision && !current?.closed) publication = { token: change!.token, head: head!, state: savedFactsState(snapshot, change!.facts) };
      } catch {
        if (attempt === revision) publication = null;
      }
    }
    const stop = outbox.subscribe(() => void read());
    void read();
    return () => { revision++; stop(); };
  });
</script>

{#if receipt}
  <div class="saved" role="status" aria-live="polite">
    <p>{t('calendar.savedLocal')}</p>
    {#each localChildren as child (child.pubkey)}
      <p>{t('calendar.savedChild', { name: child.name })}</p>
    {/each}
    {#if record && record.storage.mode !== 1 && guardians.length}
      {#if offline && sendState === 'pending'}<p>{t('calendar.notSentOffline')}</p>
      {:else if offline === false && (sendState === 'sent' || (sendState === 'pending' && publishing))}
        {#each guardians as guardian (guardian.pubkey)}
          <p>{sendState === 'sent' ? t('calendar.sentGuardian', { name: guardian.name }) : t('calendar.sendingGuardian', { name: guardian.name })}</p>
        {/each}
      {/if}
    {/if}
  </div>
{/if}

<style>
  .saved { border-inline-start: 3px solid var(--paper-edge); padding-inline-start: .75rem; }
  .saved p { margin: .25rem 0; }
</style>
