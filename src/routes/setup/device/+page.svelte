<script lang="ts">
  import PartFailed from '$lib/ui/shell/PartFailed.svelte';
  import { shell } from '$lib/ui/shell/shell.svelte';
  import { t } from '$lib/ui/t';
  import { canScanSetupCode } from '$lib/ui/setup/device-info';
  // Being the new device needs a camera to read the other device's code: the desktop app on Windows and macOS has none to give (the button on /setup is hidden there), and says so here.
  const canScan = canScanSetupCode(navigator.userAgent);
  let begun = $state(false);
  // The layout owns the private frame after this route hands it the request.
  $effect(() => { if (canScan && shell.ready && !begun) { begun = true; void shell.startDeviceSetupCamera(); } });
</script>
<svelte:head><title>{t('setup.device.target.title')}</title></svelte:head>
{#if import.meta.env.VITE_FATHOM_TARGET === 'desktop' && !canScan}{#await import('$lib/ui/desktop/DesktopNote.svelte') then { default: DesktopNote }}<DesktopNote which="noCamera" />{:catch}<PartFailed />{/await}<a class="button" href="/setup">{t('common.back')}</a>{:else}<p role="status">{t('common.loading')}</p>{/if}
