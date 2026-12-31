<script lang="ts">
  import PartFailed from '$lib/ui/shell/PartFailed.svelte';
  import { page } from '$app/state';
  import { shell } from '$lib/ui/shell/shell.svelte';
  import { t } from '$lib/ui/t';
  import { focusOnMount } from '$lib/ui/setup/focus';
  import { members, roomForDevice } from '$lib/views';
  import { liveSnapshot } from '$lib/ui/log/live.svelte';
  // A guardian sets up a child's device (spec 01 §7, M4 task 10); the layout owns the private frame after this route hands it the request.
  const live = liveSnapshot();
  const child = $derived(page.url.searchParams.get('child') ?? '');
  const member = $derived(live.value ? members(live.value).find((m) => m.role === 'child' && m.pubkey === child) : undefined);
  // With no room left for another of the child's devices in the record, nothing is begun (spec 01 §3).
  const full = $derived(!!live.value && !!member && !roomForDevice(live.value.ledger.record, member.pubkey));
  let begun = $state(false);
  $effect(() => { if (import.meta.env.VITE_FATHOM_TARGET !== 'desktop' && shell.ready && member && !full && !begun) { begun = true; void shell.startChildDeviceSetup(member.pubkey, member.name); } });
</script>
<svelte:head><title>{t('setup.child.target.title')}</title></svelte:head>
{#if import.meta.env.VITE_FATHOM_TARGET === 'desktop'}{#await import('$lib/ui/desktop/DesktopNote.svelte') then { default: DesktopNote }}<DesktopNote which="childDeviceSetup" />{:catch}<PartFailed />{/await}<a class="button" href="/settings">{t('common.back')}</a>{:else if full && !begun}<a class="back" href="/settings">{t('settings.back')}</a><h1 tabindex="-1" use:focusOnMount>{t('setup.child.target.title')}</h1><p>{t('family.begin.tooManyDevices')}</p>{:else}<p role="status">{t('common.loading')}</p>{/if}
