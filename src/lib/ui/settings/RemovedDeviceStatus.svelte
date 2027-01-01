<script lang="ts">
  import { statusWords } from './personal-words';
  import type { KeysWaiting } from '../../app/keys-waiting';
  import { t } from '../t';
  import { localSettingsState } from './local-state.svelte';
  import { keysWaitingMessage } from './sync-status';

  // A device removed in this session (04 §6): the removal says it isn't finished for as long as the Sync line says so. It raises that line itself, and the publish lane clears it.
  // `reads`: a vault of this person's is still on keys it has, so it isn't finished either.
  let { name, reads }: { name: string; reads: boolean } = $props();
  const live = localSettingsState(true);
  // The status reloads when the record changes: the last answer stands meanwhile, and nothing is claimed before the first one.
  let waiting = $state.raw<KeysWaiting | null | undefined>(undefined);
  $effect(() => {
    const status = live.status;
    if (status.kind === 'ready') waiting = status.transport.keysWaiting;
    else if (status.kind === 'failed' && waiting === undefined) waiting = null;
  });
</script>

{#if waiting}
  <p role="status">{t('devices.remove.doneKeysWaiting', { name })}</p>
  <p class="problem" role="alert">{t(statusWords(keysWaitingMessage(waiting)))}</p>
{:else if reads}
  <p role="status">{t('devices.remove.doneKeysWaiting', { name })}</p>
{:else if waiting === null}
  <p role="status" class="ok">{t('devices.remove.done', { name })}</p>
{/if}
