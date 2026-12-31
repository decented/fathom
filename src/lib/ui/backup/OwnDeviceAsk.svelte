<script lang="ts">
  import { getLocale } from '../../paraglide/runtime.js';
  import { t } from '../t';

  // The question about another device of the person that the record lists, which a new sign-in would remove (spec 02 §2 "Another device"). `label`: what it is called, or ''. `children`: whose devices it set up, which
  // go with it. `hidden`: how many items on it can't be kept. `unread`: the relays that weren't read. One who still has it gives the attempt up (the screen's own button); saying that it is gone asks once more.
  let { label, children = [], hidden = 0, unread = [], busy = false, gone }: { label: string; children?: string[]; hidden?: number; unread?: string[]; busy?: boolean; gone: () => void } = $props();
  let confirming = $state(false);
  const unnamed = $derived(label === ''), list = (names: string[]): string => new Intl.ListFormat(getLocale(), { style: 'long', type: 'conjunction' }).format(names);
</script>

<p>{t(unnamed ? 'lock.rekey.ownDeviceUnnamed' : 'lock.rekey.ownDevice', { device: label })}</p>
{#if confirming}
  <p>{t(unnamed ? 'restore.finishing.removeWarningUnnamed' : 'restore.finishing.removeWarning', { device: label })}</p>
  {#if children.length > 0}<p>{t('restore.finishing.goneChildren', { names: list(children) })}</p>{/if}
  {#if hidden > 0}<p class="warn">{t('lock.rekey.ownHidden', { count: hidden })}</p>{/if}
  {#if unread.length > 0}<p class="warn">{t('lock.rekey.ownUnread', { relays: unread.join(', ') })}</p>{/if}
  <button type="button" aria-disabled={busy} onclick={() => { if (!busy) gone(); }}>{t('restore.finishing.goneConfirm')}</button>
  <button type="button" onclick={() => (confirming = false)}>{t('common.back')}</button>
{:else}
  <button type="button" onclick={() => (confirming = true)}>{t('restore.finishing.gone')}</button>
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
