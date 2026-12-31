<script lang="ts">
  import type { ProfileSession, SignerState } from '../../app/runtime';
  import type { SyncTransportStatus } from '../../app/sync-status';
  import { settleFocus } from '../plan/refocus';
  import { t } from '../t';

  // Spec 05 §5: another guardian's restored phone reaches a guardian with several devices only through their identity. Nothing missing here asks for those messages, so they wait for the person's press.
  let { session, signer, transport, heading }: { session: Pick<ProfileSession, 'closed' | 'openMessages'> | null; signer: SignerState | undefined; transport: SyncTransportStatus; heading?: HTMLElement | undefined } = $props();
  const waiting = $derived((transport.messagesWaiting ?? 0) > 0);
  const connected = $derived(signer === 'connected');
  const opening = $derived(transport.inbox !== null);
  let pressed = $state(false), button = $state<HTMLButtonElement>();
  // The last one opened takes the button away: the focus goes to the section's heading, unless the person has moved on.
  $effect(() => { if (!pressed || waiting) return; pressed = false; settleFocus(button, [heading]); });
  function open(): void {
    if (opening || !session || session.closed) return;
    pressed = true; session.openMessages();
  }
</script>

{#if waiting}
  <p role="status">{t('sync.messages.waiting')}</p>
  {#if connected}
    <div class="row-actions"><button type="button" bind:this={button} aria-disabled={opening} onclick={open}>{t('sync.messages.open')}</button></div>
  {:else}
    <p><a href="/settings/this-device/connect">{t('sync.messages.connect')}</a></p>
  {/if}
{/if}
