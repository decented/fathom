<script lang="ts">
  import { personal } from './personal-words';
  import type { StorageView } from '../../views/storage';
  import type { ServerReceiptView } from '../../views/sync-queue';
  import { t } from '../t';
  import { countLabel } from './format';
  import { relayStateMessage, serverText } from './sync-status';
  import type { LiveRelayState, RelayCheck } from '../../app/sync-status';
  /** `active`: the sync panel's view of whether network sync runs now (no per-socket claim); omitted where only the configuration is shown. */
  /** `relayStates`: the live lane's per-relay state (spec 05 §6), shown instead of the in-use line where known. */
  /** `checks` (spec 05 §6, task 12a): per relay, when catch-up last finished reading it and whether it is read page by page; `when` formats a time. */
  let { storage, receipts = [], prefix, active, relayStates = [], checks = [], when }: { storage: StorageView; receipts?: readonly ServerReceiptView[]; prefix: string; active?: boolean;
    relayStates?: readonly { endpoint: string; state: LiveRelayState }[]; checks?: readonly RelayCheck[]; when?: (sec: number) => string } = $props();
  const groups = $derived([
    { role: 'relay' as const, targets: storage.relays, heading: 'storage.relaysTitle' as const, empty: 'storage.noRelays' as const },
    { role: 'media' as const, targets: storage.media, heading: 'storage.mediaTitle' as const, empty: 'storage.noMedia' as const },
  ]);
</script>

{#each groups as group (group.role)}
  <section aria-labelledby={`${prefix}-${group.role}`}>
    <h3 id={`${prefix}-${group.role}`}>{t(group.heading)}</h3>
    {#if group.targets.length === 0}<p>{t(group.empty)}</p>
    {:else}
      <ul class="plain targets">
        {#each group.targets as target, index (index)}
          {@const receipt = target.id === null ? undefined : receipts.find((value) => value.role === group.role && value.endpoint === target.id)}
          {@const aliases = target.aliases.filter((value) => value !== target.address)}
          {@const relayState = group.role === 'relay' && target.id !== null ? relayStates.find((value) => value.endpoint === target.id) : undefined}
          {@const check = group.role === 'relay' && target.id !== null ? checks.find((value) => value.endpoint === target.id) : undefined}
          <li>
            <code class="server-address" dir="ltr">{serverText(target.address)}</code>
            {#if target.connection === 'unsupported'}<p class="help">{t('sync.panel.serverUnsupported')}</p>
            {:else if relayState && active}<p class="help">{t(relayStateMessage(relayState.state))}</p>
            {:else if active !== undefined}<p class="help">{active ? t('sync.panel.serverInUse') : t('sync.panel.serverIdle')}</p>{/if}
            {#if check && when}
              {#if check.checkedAtSec !== null}<p class="help">{t('sync.panel.relayChecked', { time: when(check.checkedAtSec) })}</p>{/if}
              {#if check.paged}<p class="help">{t('sync.panel.relayPaged')}</p>{/if}
              {#if check.noNotices}<p class="help">{t('sync.panel.relayNoNotices')}</p>{/if}
            {/if}
            {#if target.problem === 'invalid-address'}<p class="problem">{t(personal('storage.invalidAddress', 'solo.storage.invalidAddress'))}</p>{/if}
            {#if aliases.length > 0}
              <details><summary>{t('storage.aliases')}</summary><ul class="plain">{#each aliases as alias}<li><code class="server-address" dir="ltr">{serverText(alias)}</code></li>{/each}</ul></details>
            {/if}
            {#if receipt}
              <ul class="plain receipt-counts">
                <li>{t('sync.panel.receiptAccepted', { count: countLabel(receipt.accepted) })}</li>
                <li>{t('sync.panel.receiptPending', { count: countLabel(receipt.pending) })}</li>
                <li>{t('sync.panel.receiptRefused', { count: countLabel(receipt.refused) })}</li>
                {#if receipt.tooLarge > 0}<li>{t('sync.panel.receiptTooLarge', { count: countLabel(receipt.tooLarge) })}</li>{/if}
              </ul>
              {#if receipt.notes.length > 0}
                <details><summary>{t('sync.panel.reasons')}</summary><ul class="plain">{#each receipt.notes as note}<li class="server-note">{serverText(note)}</li>{/each}</ul></details>
              {/if}
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
  </section>
{/each}

<style>
  .targets > li { margin-block: 1rem; min-width: 0; }
  .server-address, .server-note { overflow-wrap: anywhere; white-space: pre-wrap; unicode-bidi: plaintext; }
  .server-address { display: block; max-width: 100%; }
  .targets p { margin-block: .35rem; }
  .receipt-counts { margin-block: .5rem; }
</style>
