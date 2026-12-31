<script lang="ts">
  import { personal, statusWords } from './personal-words';
  import { getLocale } from '../../paraglide/runtime.js';
  import { PARKED_GROUPS, type ParkedGroup, storageView, syncPanel } from '../../views';
  import { browserEndpointCodec } from '../../platform/browser/sync-endpoint';
  import { localSettingsState } from './local-state.svelte';
  import QueueSummary from './QueueSummary.svelte';
  import RemovedHereLine from './RemovedHereLine.svelte';
  import { removedAs } from '../shell/removed-line';
  import StorageTargets from './StorageTargets.svelte';
  import WhereDataGoes from './WhereDataGoes.svelte';
  import { liveClock } from '../plan/clock.svelte';
  import { focusOnMount } from '../setup/focus';
  import { shell } from '../shell/shell.svelte';
  import type { MessageId } from '../t';
  import MediaConsentControls from './MediaConsentControls.svelte';
  import LookForSync from './LookForSync.svelte';
  import SyncNetwork from './SyncNetwork.svelte';
  import SyncRepair from './SyncRepair.svelte';
  import UnreadEntries from './UnreadEntries.svelte';
  import { t } from '../t';
  import { waitingReason } from './errors';
  import { waitingItem } from './flow-errors';
  import { countLabel } from './format';
  import { keysAreOpen } from '../../app/sync-status';
  import { keyRefusalReason, queueBlockerMessage, relayHost, serverText } from './sync-status';

  const live = localSettingsState(true);
  const ticking = liveClock();
  const profile = $derived(shell.snap.profile);
  const removed = $derived(removedAs(live.snapshot, profile));
  const status = $derived(live.status);
  const ready = $derived(status.kind === 'ready' ? status : null);
  const panel = $derived(live.snapshot && profile ? syncPanel(live.snapshot, profile.device, ticking.value.nowSec, ready?.lastBatchAtSec ?? null) : null);
  const storage = $derived(live.snapshot && profile ? storageView(live.snapshot, profile.person, browserEndpointCodec) : null);

  const waiting = $derived(shell.snap.sessionState?.scheduler.waiting ?? []);

  const GROUP: Record<ParkedGroup, MessageId> = {
    binding: 'sync.panel.binding',
    keys: 'sync.panel.keys',
    'newer-version': 'sync.panel.newerVersion',
    'unknown-tier': personal('sync.panel.unknownTier', 'solo.sync.panel.unknownTier'),
    'waiting-item': 'sync.panel.waitingItem',
    'beyond-cut': 'sync.panel.beyondCut',
    refused: 'sync.panel.refused',
  };
  const order = (g: ParkedGroup): number => PARKED_GROUPS.indexOf(g);

  /** Relays that refused a private delivery to the family's devices (spec 05 §6): the host only, once each, at most this many shown. */
  const KEY_REFUSALS_SHOWN = 3;
  const keyRefusals = $derived.by(() => {
    const seen = new Set<string | null>();
    const out: { host: string | null; reason: ReturnType<typeof keyRefusalReason> }[] = [];
    for (const refusal of ready?.queue.keyDeliveryRefusals ?? []) {
      const host = relayHost(refusal.endpoint);
      if (seen.has(host)) continue;
      seen.add(host);
      out.push({ host, reason: keyRefusalReason(refusal.note) });
    }
    return out;
  });
  const keyRefusalReasonText = ({ phrase, text }: ReturnType<typeof keyRefusalReason>): string =>
    phrase ? (text === '' ? t(phrase) : t('sync.panel.keyRefusalWithText', { phrase: t(phrase), text })) : text === '' ? t('sync.panel.keyRefusalNoReason') : text;

  const transport = $derived(ready?.transport ?? null);
  let mediaPage = $state(0);
  const mediaPageSize = 16;
  const mediaItems = $derived(ready?.queue.mediaBelowQuorum ?? []);
  const lastMediaPage = $derived(Math.max(0, Math.ceil(mediaItems.length / mediaPageSize) - 1));
  const shownMediaPage = $derived(Math.min(mediaPage, lastMediaPage));
  const mediaOutcomes = {
    accepted: 'sync.panel.mediaResultAccepted',
    refused: 'sync.panel.mediaResultRefused',
    retry: 'sync.panel.mediaResultRetry',
    'no-result': 'sync.panel.mediaResultUnknown'
  } satisfies Record<string, MessageId>;
  const mediaRetryReasons = {
    connection: 'sync.panel.mediaRetryConnection',
    protocol: 'sync.panel.mediaRetryProtocol',
    timeout: 'sync.panel.mediaRetryTimeout',
    'upload-slot-busy': 'sync.panel.mediaRetryUploadBusy',
    'upload-response-invalid': 'sync.panel.mediaRetryUploadResponse'
  } satisfies Record<string, MessageId>;
  const mediaHoldReasons = {
    authorization: 'sync.panel.mediaHoldAuthorization',
    preparation: 'sync.panel.mediaHoldPreparation',
    'invalid-blob': 'sync.panel.mediaHoldInvalidBlob',
    'invalid-blob-size': 'sync.panel.mediaHoldInvalidBlobSize'
  } satisfies Record<string, MessageId>;

  const childName = (id: string | undefined): string => shell.snap.profiles.find((p) => p.id === id)?.name ?? '';
  const when = (sec: number): string => new Date(sec * 1000).toLocaleString(getLocale(), { dateStyle: 'medium', timeStyle: 'short' });
</script>

<svelte:head>
  <title>{t('sync.title')}</title>
</svelte:head>

<h1 tabindex="-1" use:focusOnMount>{t('sync.title')}</h1>

{#if panel === null}
  <p role="status">{t('common.loading')}</p>
{:else}
  <section aria-labelledby="sp-mode">
    <h2 id="sp-mode">{t('storage.mode')}</h2>
    {#if panel.storageMode === 1}
      <p>{t('storage.mode1')}</p>
    {:else}
      <p>{panel.storageMode === 2 ? t('storage.mode2') : t('storage.mode3')}</p>
      {#if panel.storageMode === 3}<p>{t(personal('storage.backendUnavailable', 'solo.storage.backendUnavailable'))}</p>{/if}
    {/if}
    <details class="leaves">
      <summary>{t('where.leaves')}</summary>
      <WhereDataGoes {storage} listed leftRelays={live.leftRelays} />
    </details>
  </section>

  <LookForSync />
  {#if panel.storageMode !== 1}{#key shell.snap.session}<SyncNetwork session={shell.snap.session} signer={shell.snap.sessionState?.signer} snapshot={live.snapshot} mode={panel.storageMode} {status} />{/key}{/if}
  {#if panel.storageMode === 2 && profile && profile.role !== 'child'}{#key shell.snap.session}<SyncRepair session={shell.snap.session} {status} />{/key}{/if}

  {#if live.snapshot}<UnreadEntries snapshot={live.snapshot} />{/if}

  <MediaConsentControls session={shell.snap.session} snapshot={live.snapshot} />

  <section aria-labelledby="sp-servers">
    <h2 id="sp-servers">{t('sync.panel.servers')}</h2>
    {#if panel.storageMode === 1}<p>{t(personal('sync.panel.serversNone', 'solo.sync.panel.serversNone'))}</p>
    {:else if storage}<StorageTargets {storage} receipts={ready?.queue.servers ?? []} active={transport?.network === 'running'} relayStates={transport?.relays ?? []} checks={transport?.checks ?? []} {when} prefix="sync-target" />{/if}
  </section>

  <section aria-labelledby="sp-queue" aria-busy={status.kind === 'loading'}>
    <h2 id="sp-queue">{t('sync.panel.localStatusTitle')}</h2>
    <!-- A removed device's panel doesn't say accepted, confirmed or caught up without the line beside it (spec 15 §1). -->
    {#if removed}<RemovedHereLine as={removed} quiet />{/if}
    <p class="help">{t('sync.panel.localStatusHelp')}</p>
    <button type="button" onclick={() => live.refresh()} disabled={status.kind === 'closed'}>{t('sync.panel.localStatusRefresh')}</button>
    {#if status.kind === 'loading'}<p role="status">{t('common.loading')}</p>
    {:else if status.kind === 'failed'}<p role="status" class="problem">{t('sync.panel.localStatusFailed')}</p>
    {:else if status.kind === 'closed'}<p role="status">{t('sync.panel.localStatusClosed')}</p>
    {:else}
      <QueueSummary lane={status.queue.events} kind="events" />
      <QueueSummary lane={status.queue.blobs} kind="blobs" />
      {#if profile && profile.role !== 'child' && mediaItems.length > 0}
        <details>
          <summary>{t('sync.panel.mediaDetails')}</summary>
          <p class="help">{t('sync.panel.mediaDetailsHelp')}</p>
          {#each mediaItems.slice(shownMediaPage * mediaPageSize, (shownMediaPage + 1) * mediaPageSize) as item (item.index)}
            <details>
              <summary>{t('sync.panel.mediaItem', { number: countLabel(item.index) })}</summary>
              {#if item.blocker}<p>{t(statusWords(queueBlockerMessage(item.blocker)), { count: countLabel(1) })}</p>{/if}
              <ul class="plain">
                {#each item.servers as server (server.endpoint)}
                  <li>
                    <code class="media-server" dir="ltr">{serverText(server.endpoint)}</code>
                    <div>{server.httpStatus !== null ? t('sync.panel.mediaResultHttp', { code: String(server.httpStatus) })
                      : server.retryReason ? t(mediaRetryReasons[server.retryReason]) : t(mediaOutcomes[server.outcome])}</div>
                    {#if server.retryAt !== null && server.retryAt > ticking.value.nowSec}
                      <div>{t('sync.panel.mediaRetryAfter', { time: when(server.retryAt) })}</div>
                    {/if}
                    {#if server.hold}
                      <div>{t(mediaHoldReasons[server.hold])}</div>
                    {/if}
                  </li>
                {/each}
              </ul>
            </details>
          {/each}
          {#if lastMediaPage > 0}
            <button type="button" disabled={shownMediaPage === 0} onclick={() => mediaPage = shownMediaPage - 1}>{t('sync.panel.mediaPrevious')}</button>
            <button type="button" disabled={shownMediaPage === lastMediaPage} onclick={() => mediaPage = shownMediaPage + 1}>{t('sync.panel.mediaNext')}</button>
          {/if}
        </details>
      {/if}
      {#if status.readOnly}<p class="help">{t('sync.panel.queueReadOnly')}</p>{/if}
    {/if}
  </section>

  {#if keyRefusals.length > 0}
    <section aria-labelledby="sp-keyrefusals">
      <h2 id="sp-keyrefusals">{profile?.role === 'child' ? t('sync.panel.childKeyRefusalTitle') : t('sync.panel.keyRefusalTitle')}</h2>
      <p class="help">{profile?.role === 'child' ? t('sync.panel.childKeyRefusalHelp') : t(personal('sync.panel.keyRefusalHelp', 'solo.sync.panel.keyRefusalHelp'))}</p>
      <ul class="plain">
        {#each keyRefusals.slice(0, KEY_REFUSALS_SHOWN) as refusal (refusal.host ?? '')}
          <li class="key-refusal">{t('sync.panel.keyRefusalLine', { relay: refusal.host ?? t('sync.panel.keyRefusalUnnamed'), reason: keyRefusalReasonText(refusal.reason) })}</li>
        {/each}
      </ul>
      {#if keyRefusals.length > KEY_REFUSALS_SHOWN}<p>{t('sync.panel.keyRefusalMore', { count: countLabel(keyRefusals.length - KEY_REFUSALS_SHOWN) })}</p>{/if}
    </section>
  {/if}

  <section aria-labelledby="sp-parked">
    <h2 id="sp-parked">{t('sync.panel.parkedTitle')}</h2>
    {#if panel.parked.length === 0}
      <p>{t('sync.panel.parkedNone')}</p>
    {:else}
      <ul class="plain">
        {#each [...panel.parked].sort((a, b) => order(a.group) - order(b.group)) as g (g.group)}
          <li>{t(GROUP[g.group], { count: countLabel(g.count) })}</li>
        {/each}
      </ul>
      {#if panel.refused.length > 0}
        <details>
          <summary>{t('sync.panel.reasons')}</summary>
          <ul class="plain">
            {#each panel.refused as r (r.reason)}<li><code>{r.reason}</code> {countLabel(r.count)}</li>{/each}
          </ul>
        </details>
      {/if}
    {/if}
  </section>

  <section aria-labelledby="sp-confirm">
    <h2 id="sp-confirm">{t('sync.panel.confirmTitle')}</h2>
    {#if removed}<RemovedHereLine as={removed} quiet />{/if}
    <p>{panel.unconfirmed === 0 ? t('today.allConfirmed') : t('today.unconfirmed', { count: panel.unconfirmed })}</p>
    {#if panel.nextBatch === null}
      <p>{t('sync.panel.batchUnbound')}</p>
    {:else if panel.nextBatch.dueAtSec === null}
      <p>{t('sync.panel.batchNone')}</p>
    {:else if !ready}<p role="status">{status.kind === 'failed' ? t('sync.panel.localStatusFailed') : t('common.loading')}</p>
    {:else if panel.nextBatch.due}
      <p>{t('sync.panel.batchDue')}</p>
    {:else}
      <p>{t('sync.panel.batchAt', { time: when(panel.nextBatch.dueAtSec) })}</p>
    {/if}
  </section>

  <section aria-labelledby="sp-last">
    <h2 id="sp-last">{t('sync.panel.lastTitle')}</h2>
    {#if removed}<RemovedHereLine as={removed} quiet />{/if}
    <p>{transport?.lastSyncAtSec != null ? t('sync.panel.lastAt', { time: when(transport.lastSyncAtSec) }) : t('sync.panel.lastNone')}</p>
    {#if panel.storageMode === 2}
      <!-- Spec 05 §6 (task 12a): while any relay is read by paging, no overall "caught up" claim; each relay shows when it was last checked. -->
      <p>{transport?.checks.some((check) => check.paged) ? t(personal('sync.panel.catchUpPartial', 'solo.sync.panel.catchUpPartial')) : transport?.lastCatchUpAtSec == null ? t('sync.panel.catchUpNone') : keysAreOpen(transport) ? t(personal('sync.panel.keysOpen', 'solo.sync.panel.keysOpen')) : t('sync.panel.lastCatchUp', { time: when(transport.lastCatchUpAtSec) })}</p>
    {/if}
  </section>

  <section aria-labelledby="sp-wait">
    <h2 id="sp-wait">{t('sync.panel.waitingTitle')}</h2>
    {#if waiting.length === 0}
      <p>{t('sync.panel.waitingNone')}</p>
    {:else}
      <ul class="plain">
        {#each waiting as w (w.what + (w.profile ?? ''))}
          <li>{#if w.what === 'child-batch'}{t('sync.item.childBatch', { name: childName(w.profile) })}{:else}{t(waitingItem(w.what))}{/if}: {t(waitingReason(w.reason))}</li>
        {/each}
      </ul>
    {/if}
  </section>

  {#if panel.conflicts.length > 0}
    <section aria-labelledby="sp-conflict">
      <h2 id="sp-conflict">{t('sync.panel.conflictTitle')}</h2>
      <ul class="plain">
        {#each panel.conflicts as c (c.device)}<li><code>{c.npub}</code></li>{/each}
      </ul>
    </section>
  {/if}
{/if}

<style>
  .media-server { overflow-wrap: anywhere; unicode-bidi: plaintext; }
  .key-refusal { overflow-wrap: anywhere; unicode-bidi: plaintext; }
</style>
