<script lang="ts">
  import endpoints from '../../app/proof-endpoints.json';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import { stampHost } from './host.svelte';

  // Settings › Me (M7 finish, D1): the adult's opt-in to timestamp confirmed batches with OpenTimestamps. Off by default, kept on this device only. The text
  // names every calendar host it can contact (proof-endpoints.json, never written out here) and what is sent.
  const hosts = [...new Set(endpoints.calendars.flatMap((c) => [c.submit, ...c.upgrade]).map((u) => new URL(u).host))].join(', ');
  const held = $derived(shell.editsHeld || stampHost.busy || !stampHost.ready);
  $effect(() => { if (stampHost.ready) void stampHost.refresh(); });
</script>

<section aria-labelledby="timestamps-h">
  <h2 id="timestamps-h">{t('settings.timestamps.title')}</h2>
  <p>{t('settings.timestamps.help')}</p>
  <p class="help">{t('settings.timestamps.hosts', { hosts })}</p>
  <!-- Only a guardian can sign a child's batches; a solo adult's screens keep their personal wording. -->
  {#if shell.snap.profile?.role === 'guardian'}<p class="help">{t('settings.timestamps.guardian')}</p>{/if}
  <p class="help">{t('settings.timestamps.local')}</p>
  {#if !stampHost.ready}<p role="status">{t('common.loading')}</p>
  {:else}
    <p role="status" data-testid="timestamps-state">{stampHost.on ? t('settings.timestamps.on', { count: String(stampHost.waiting) }) : t('settings.timestamps.off')}</p>
    <div class="actions">
      {#if stampHost.on}
        <button type="button" disabled={held} onclick={() => void stampHost.set(false)}>{t('settings.timestamps.turnOff')}</button>
      {:else}
        <button type="button" class="primary" disabled={held} onclick={() => void stampHost.set(true)}>{t('settings.timestamps.turnOn')}</button>
      {/if}
    </div>
  {/if}
  {#if stampHost.problem}<p class="problem" role="alert">{t(stampHost.problem)}</p>{/if}
</section>
