<script lang="ts">
  import { t } from '../t';

  // The question about a device that the replaced one had set up for a child, who may still use it (spec 02 §2), in a restore's banner and in a new sign-in. `label`: what it is called, or ''. `here`: it was set
  // up on this device, by the profile whose lock is forgotten. `held`: saves are held until the answer. `hidden`: how many of its latest items can't be kept; `unread`: a relay wasn't read, so there may be more. Removing asks once more; keeping changes nothing, so it doesn't.
  let { label, name, here = false, held = false, hidden = 0, unread = false, busy = false, answer }: { label: string; name: string; here?: boolean; held?: boolean; hidden?: number; unread?: boolean; busy?: boolean; answer: (remove: boolean) => void } = $props();
  let confirming = $state(false);
  const unnamed = $derived(label === ''), of = $derived({ device: label, name });
</script>

<p>{t(here ? (unnamed ? 'lock.rekey.childPhoneUnnamed' : 'lock.rekey.childPhone') : unnamed ? 'restore.finishing.childPhoneUnnamed' : 'restore.finishing.childPhone', of)}</p>
{#if confirming}
  <p>{t(unnamed ? 'restore.finishing.childRemoveWarningUnnamed' : 'restore.finishing.childRemoveWarning', of)}</p>
  {#if hidden > 0}<p class="warn">{t('family.confirm.removeChildDeviceHidden', { name, count: String(hidden) })}</p>{/if}
  {#if unread}<p class="warn">{t('lock.rekey.childUnread', { name })}</p>{/if}
  <button type="button" aria-disabled={busy} onclick={() => { if (!busy) answer(true); }}>{t('restore.finishing.goneConfirm')}</button>
  <button type="button" onclick={() => (confirming = false)}>{t('common.back')}</button>
{:else}
  <p>{t(here ? 'lock.rekey.childPhoneWhy' : 'restore.finishing.childPhoneWhy', of)}{#if held} {t('restore.finishing.childHeld')}{/if}</p>
  <button type="button" aria-disabled={busy} onclick={() => { if (!busy) answer(false); }}>{t('restore.finishing.childStays', of)}</button>
  <button type="button" onclick={() => (confirming = true)}>{t('restore.finishing.childRemove')}</button>
{/if}

<style>
  /* Kept apart, also where they wrap: one of them can't be undone. */
  p {
    margin: 0 0 0.5rem;
  }
  button {
    margin: 0 0.5rem 0.5rem 0;
  }
</style>
