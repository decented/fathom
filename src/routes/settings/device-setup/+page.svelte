<script lang="ts">
  import { shell } from '$lib/ui/shell/shell.svelte';
  import { t } from '$lib/ui/t';
  let begun = $state(false);
  $effect(() => { if (shell.ready && !begun) { begun = true; void shell.startDeviceSetupSource(); } });
</script>
<svelte:head><title>{t('setup.device.source.title')}</title></svelte:head>
<p role="status">{t('common.loading')}</p>
