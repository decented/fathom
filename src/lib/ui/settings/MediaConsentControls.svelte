<script lang="ts">
  import { personal } from './personal-words';
  import type { Snapshot } from '../../core';
  import type { ProfileSession } from '../../app/runtime';
  import { mediaConsentVersion } from '../../app/media-consent-record';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';

  // Spec 05 §1: the family record that names media servers is the confirmed media warning, on every device. Nothing here asks or stops: a family declines by
  // naming no media servers, in Settings, Storage. While a restore is being finished nothing is uploaded whatever the record says, so nothing is said until it is done.
  let { session, snapshot }: { session: ProfileSession | null; snapshot: Snapshot | null } = $props();
  const mode = $derived(snapshot?.ledger.record.storage.mode ?? null);
  // With no open session (a read-only view of the stored record) the record alone answers.
  const fromRecord = $derived.by(() => {
    if (session) { void snapshot; return session.mediaConsentState() === 'record'; }
    return snapshot !== null && mediaConsentVersion(snapshot.records) !== null;
  });
</script>

{#if mode === 2 && !shell.finishingRestore}
  <section aria-labelledby="media-consent-controls-title">
    <h2 id="media-consent-controls-title">{t('sync.media.title')}</h2>
    {#if fromRecord}
      <p role="status">{t(personal('sync.media.fromRecord', 'solo.sync.media.fromRecord'))}</p>
      <p class="help">{t(personal('sync.media.fromRecordHelp', 'solo.sync.media.fromRecordHelp'))}</p>
    {:else}
      <p role="status">{t(personal('sync.media.unknown', 'solo.sync.media.unknown'))}</p>
    {/if}
  </section>
{/if}
