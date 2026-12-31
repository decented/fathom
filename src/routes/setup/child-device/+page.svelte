<script lang="ts">
  import PartFailed from '$lib/ui/shell/PartFailed.svelte';
  import { shell } from '$lib/ui/shell/shell.svelte';
  import { t } from '$lib/ui/t';
  let begun = $state(false);
  // A child's new device scans the guardian's code (spec 01 §7, M4 task 10); the layout owns the private frame after this route hands it the request.
  $effect(() => { if (import.meta.env.VITE_FATHOM_TARGET !== 'desktop' && shell.ready && !begun) { begun = true; void shell.startChildDeviceCamera(); } });
</script>
<svelte:head><title>{t('setup.child.target.title')}</title></svelte:head>
{#if import.meta.env.VITE_FATHOM_TARGET === 'desktop'}{#await import('$lib/ui/desktop/DesktopNote.svelte') then { default: DesktopNote }}<DesktopNote which="childDeviceSetup" />{:catch}<PartFailed />{/await}<a class="button" href="/setup">{t('common.back')}</a>{:else}<p role="status">{t('common.loading')}</p>{/if}
