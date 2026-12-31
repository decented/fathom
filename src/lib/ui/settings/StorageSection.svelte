<script lang="ts">
  import { personal } from './personal-words';
  import { STORAGE_SEED_FLOW } from '../../app/storage-mode';
  import { exchangeStats, type ExchangeStats } from '../../app/exchange';
  import { storageView } from '../../views';
  import { browserEndpointCodec } from '../../platform/browser/sync-endpoint';
  import { localSettingsState } from './local-state.svelte';
  import { flowView } from './flow-errors';
  import { familyHost } from './family-host.svelte';
  import FlowStatus from './FlowStatus.svelte';
  import LookForSync from './LookForSync.svelte';
  import StorageForm from './StorageForm.svelte';
  import StorageTargets from './StorageTargets.svelte';
  import WhereDataGoes from './WhereDataGoes.svelte';
  import { focusOnMount } from '../setup/focus';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import { countLabel, sizeLabel } from './format';

  const live = localSettingsState();
  const profile = $derived(shell.snap.profile);
  const storage = $derived(live.snapshot && profile ? storageView(live.snapshot, profile.person, browserEndpointCodec) : null);

  let persisted = $state<boolean | null | undefined>(undefined);
  let stats = $state<ExchangeStats | null>(null);

  $effect(() => {
    let alive = true;
    void shell.storagePersisted().then((p) => {
      if (alive) persisted = p;
    });
    return () => {
      alive = false;
    };
  });
  const profiles = $derived(shell.snap.profiles);
  $effect(() => {
    // Read again when the profiles change (a profile made or removed moves the cursors) and when the session's commits do.
    void profiles;
    void live.snapshot;
    const db = shell.db;
    if (!db) return;
    let alive = true;
    exchangeStats(db).then(
      (s) => {
        if (alive) stats = s;
      },
      () => undefined,
    );
    return () => {
      alive = false;
    };
  });

  // Preparing this device's data for sync (after mode 2 was accepted) is a step of its own: only a problem with it is shown, with Try again.
  const seedProblem = $derived(storage?.mode === 2 && flowView(familyHost.waitingFor(STORAGE_SEED_FLOW))?.kind === 'problem');

  const holder = $derived(stats?.holder ? shell.snap.profiles.find((p) => p.id === stats?.holder?.profile) : undefined);
</script>

<svelte:head>
  <title>{t('settings.storage')}</title>
</svelte:head>

<h1 tabindex="-1" use:focusOnMount>{t('settings.storage')}</h1>

<section aria-labelledby="mode-h">
  <h2 id="mode-h">{t('storage.mode')}</h2>
  {#if storage === null}
    <p role="status">{t('common.loading')}</p>
  {:else if storage.mode === 1}
    <p><strong>{t('storage.mode1')}</strong></p>
    <details class="leaves">
      <summary>{t('where.leaves')}</summary>
      <WhereDataGoes {storage} leftRelays={live.leftRelays} />
    </details>
    <p class="notice">{t('storage.syncStart')}</p>
  {:else}
    <p><strong>{storage.mode === 2 ? t('storage.mode2') : t('storage.mode3')}</strong></p>
    <p>{storage.mode === 2 ? t(personal('storage.syncsOnItsOwn', 'solo.storage.syncsOnItsOwn')) : t(personal('storage.backendUnavailable', 'solo.storage.backendUnavailable'))}</p>
    <details class="leaves">
      <summary>{t('where.leaves')}</summary>
      <WhereDataGoes {storage} listed />
    </details>
    <StorageTargets {storage} prefix="storage-target" />
    <!-- Spec 05 §1: the signed family record that names media servers is the family's confirmation, on every device; with none named nothing is uploaded. -->
    {#if storage.mode === 2 && storage.media.length > 0}<p class="help">{t(personal('storage.mediaFromRecord', 'solo.storage.mediaFromRecord'))}</p>{/if}
    {#if seedProblem}<FlowStatus id={STORAGE_SEED_FLOW} />{/if}
  {/if}
  {#if storage?.heldBy === 'handover'}<p class="help">{t('storage.handoverPending')}</p>
  {:else if storage && !storage.canManage}<p class="help">{t('storage.managingOnly')}</p>{/if}
</section>

{#if storage?.changesAvailable}<StorageForm {storage} />{/if}
<LookForSync />

<section aria-labelledby="keep-h">
  <h2 id="keep-h">{t('storage.keepTitle')}</h2>
  <p role="status">
    {#if persisted === undefined}
      {t('common.loading')}
    {:else if persisted === true}
      {t('storage.persistent')}
    {:else if persisted === false}
      {t('storage.notPersistent')}
    {:else}
      {t('storage.persistUnknown')}
    {/if}
  </p>
  {#if persisted === false}<p class="help">{t('storage.notPersistentHelp')}</p>{/if}
</section>

<section aria-labelledby="xchg-h">
  <h2 id="xchg-h">{t('storage.exchangeTitle')}</h2>
  <p class="help">{t(personal('storage.exchangeHelp', 'solo.storage.exchangeHelp'))}</p>
  {#if stats === null}
    <p role="status">{t('common.loading')}</p>
  {:else}
    <dl class="facts">
      <dt>{t('storage.exchangeRows')}</dt>
      <dd>{countLabel(stats.rows)}</dd>
      <dt>{t('storage.exchangeSize')}</dt>
      <dd>{sizeLabel(stats.bytes)}</dd>
    </dl>
    {#if stats.rows === 0}
      <p>{t('storage.exchangeEmpty')}</p>
    {:else if stats.holder === null}
      <p>{t('storage.exchangeNoHolder')}</p>
    {:else}
      <p>
        {#if stats.holder.why === 'held'}
          {t('storage.holderHeld', { name: holder?.name ?? t('storage.holderUnknown') })}
        {:else}
          {t('storage.holderCursor', { name: holder?.name ?? t('storage.holderUnknown') })}
        {/if}
      </p>
    {/if}
  {/if}
</section>
