<script lang="ts">
  import type { Snapshot } from '../../core';
  import { personNames } from '../person-names';
  import { t } from '../t';
  import { currentTier } from './requests';
  import { aiDisclosure, wasShared } from './writing-audience';

  let { snap, owner, child, privateEntry = false, savedId, kept = false }: {
    snap: Snapshot; owner: string; child: boolean; privateEntry?: boolean; savedId?: string; kept?: boolean;
  } = $props();

  const record = $derived(snap.ledger.record);
  const personal = $derived(savedId ? currentTier(snap, owner, savedId) === 'private' && !wasShared(snap, owner, savedId) : privateEntry);
  const ai = $derived(!child && personal ? aiDisclosure(snap, owner) : null);
  const guardians = $derived(personNames(record.guardians));
  const others = $derived(personNames(record.guardians.filter(g => g.pubkey !== owner)));
  const children = $derived(personNames(record.children));
</script>

{#if child && guardians}
  <p>{t('writing.childReaders', { guardians })}
    {#if kept}{t('writing.childWords')}{/if}
  </p>
{:else if !child && personal}
  <p>{t('writing.onlyYou')}
    {#if others && children}{t('writing.otherReaders', { others, children })}
    {:else if others}{t('writing.otherGuardians', { others })}
    {:else if children}{t('writing.outsideChildSpace', { children })}{/if}
    {#if record.storage.mode === 1}{t('writing.keptHere')}{/if}
    {#if ai}{t(ai)}{/if}
  </p>
{/if}
