<script lang="ts">
  import { page } from '$app/state';
  import { shell } from '$lib/ui/shell/shell.svelte';
  import { t } from '$lib/ui/t';
  import { members } from '$lib/views';
  import { liveSnapshot } from '$lib/ui/log/live.svelte';
  // A guardian sets up a child's device (spec 01 §7, M4 task 10); the layout owns the private frame after this route hands it the request.
  const live = liveSnapshot();
  const child = $derived(page.url.searchParams.get('child') ?? '');
  const member = $derived(live.value ? members(live.value).find((m) => m.role === 'child' && m.pubkey === child) : undefined);
  let begun = $state(false);
  $effect(() => { if (import.meta.env.VITE_FATHOM_TARGET !== 'desktop' && shell.ready && member && !begun) { begun = true; void shell.startChildDeviceSetup(member.pubkey, member.name); } });
</script>
<svelte:head><title>{t('setup.child.target.title')}</title></svelte:head>
{#if import.meta.env.VITE_FATHOM_TARGET === 'desktop'}{#await import('$lib/ui/desktop/DesktopNote.svelte') then { default: DesktopNote }}<DesktopNote which="childDeviceSetup" />{/await}<a class="button" href="/settings">{t('common.back')}</a>{:else}<p role="status">{t('common.loading')}</p>{/if}
