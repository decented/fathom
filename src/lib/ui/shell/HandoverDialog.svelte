<script lang="ts">
  import ConfirmDialog from '../log/ConfirmDialog.svelte';
  import { openableProfiles } from '../profile/openable-profiles';
  import { personNames } from '../person-names';
  import { shell } from './shell.svelte';
  import { t } from '../t';

  let { confirm, cancel }: { confirm: () => void; cancel: () => void } = $props();
  const profile = $derived(shell.snap.profile);
  const others = $derived(openableProfiles(shell.snap).filter(p => p.id !== profile?.id));
  const people = $derived(others.length > 0 && others.length <= 3 ? personNames(others) : t('profile.handNext'));
</script>

{#if profile}
  <ConfirmDialog title={t('profile.handTitle')}
    message={profile.lock === 'none' ? t('profile.handUnlocked') : others.length ? t('profile.handLocked', { people }) : t('profile.handNoOthers')}
    confirmLabel={t('profile.switch')} onconfirm={confirm} oncancel={cancel} />
{/if}
