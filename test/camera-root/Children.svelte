<script lang="ts">
  import { page } from '$app/state';
  import { shell } from '../../src/lib/ui/shell/shell.svelte';
  import Welcome from '../../src/routes/setup/+page.svelte';
  import Camera from '../../src/routes/setup/device/+page.svelte';
  import Settings from '../../src/lib/ui/settings/SettingsIndex.svelte';
  import Source from '../../src/routes/settings/device-setup/+page.svelte';
</script>
{#if page.url.pathname === '/setup/device'}<Camera />
{:else if page.url.pathname === '/settings/device-setup'}<Source />
{:else if page.url.pathname === '/settings'}<Settings />
{:else if page.url.pathname === '/setup'}<Welcome />
{:else}<section id="ordinary-ready"><h1>{shell.snap.profile?.name}</h1></section>{/if}
