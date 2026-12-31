<script lang="ts">
  import { readsIdentity, relaysToLookAt } from '../../views/storage';
  import { settleFocus } from '../plan/refocus';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import { localSettingsState } from './local-state.svelte';
  import { syncLook } from './look-for-sync.svelte';
  import { personal } from './personal-words';
  import { serverText } from './sync-status';

  // Spec 05 §1: with sync off, a phone asks no relay whether it is on again unless somebody presses here. The relays are named before the press, with what they see (14 §10).
  const live = localSettingsState();
  const me = $derived(shell.snap.profile);
  const relays = $derived(live.snapshot && me ? relaysToLookAt(live.snapshot, me.person, me.device) : []);
  const identity = $derived(!!live.snapshot && !!me && readsIdentity(live.snapshot, me.person, me.device));
  $effect.pre(() => { syncLook.watch(shell.snap.session); });
  const found = $derived(syncLook.holds(shell.snap.session, live.snapshot?.ledger.record ?? null));
  const off = $derived(found?.kind === 'looked' && found.sync === 'off' ? found : null);
  let heading = $state<HTMLElement>(), button = $state<HTMLButtonElement>();
  // The button goes once sync is on: the focus then stays with the section.
  $effect(() => { if (relays.length === 0 && found) settleFocus(button, [heading]); });
</script>

<!-- A look takes the version that turned sync on before it ends: the section stays until it has said so. -->
{#if relays.length > 0 || syncLook.looking || found?.kind === 'looked' && found.sync === 'on'}
  <section aria-labelledby="look-h" aria-busy={syncLook.looking}>
    <h2 id="look-h" tabindex="-1" bind:this={heading}>{t('sync.look.title')}</h2>
    {#if relays.length > 0}
      <p>{t(personal('sync.look.help', 'solo.sync.look.help'))}</p>
      <p>{t('sync.look.relays')}</p>
      <ul class="plain">{#each relays as relay (relay)}<li><code dir="ltr">{serverText(relay)}</code></li>{/each}</ul>
      {#if identity}<p>{t(personal('sync.look.identity', 'solo.sync.look.identity'))}</p>{/if}
      <div class="actions">
        <button type="button" bind:this={button} disabled={shell.editsHeld} aria-disabled={syncLook.looking} onclick={() => syncLook.press(shell.snap.session)}>{t('sync.look.action')}</button>
        {#if syncLook.looking}<button type="button" onclick={() => syncLook.stop()}>{t('sync.look.stop')}</button>{/if}
      </div>
    {/if}
    <div role="status">
      {#if syncLook.looking}<p>{t('sync.look.looking')}</p>
      {:else if found?.kind === 'looked' && found.sync === 'on'}<p>{t('sync.look.on')}</p>
      {:else if found?.kind === 'stopped'}<p>{t('sync.look.stopped')}</p>
      {:else if found?.kind === 'refused'}<p>{t(found.reason === 'offline' ? 'sync.look.offline' : 'sync.look.notNow')}</p>
      {:else if off}
        {#if off.gap}<p>{t(personal('sync.look.gap', 'solo.sync.look.gap'))}</p>{/if}
        {#if off.signer}<p>{t('sync.look.signer')}</p>{:else if off.more}<p>{t('sync.look.more')}</p>{/if}
        {#if off.unread.length > 0}
          <p>{t('sync.look.unread')}</p>
          <ul class="plain">{#each off.unread as relay (relay)}<li><code dir="ltr">{serverText(relay)}</code></li>{/each}</ul>
        {:else if !off.gap && !off.signer && !off.more}<p>{t(personal('sync.look.off', 'solo.sync.look.off'))}</p>{/if}
      {/if}
    </div>
  </section>
{/if}
