<script lang="ts">
  import type { Snippet } from 'svelte';
  import '$lib/ui/setup/setup.css';
  import { afterNavigate } from '$app/navigation';
  import { page } from '$app/state';
  import { shell } from '$lib/ui/shell/shell.svelte';
  import { setupFlow } from '$lib/ui/setup/flow.svelte';
  import { guardTarget } from '$lib/ui/setup/steps';

  // First-run flows (spec 15 §2, §7 `/setup/...`; plan Task 14). Each step is a route, but the saved progress decides which step is right
  // (spec 01 §4 "Resuming, in detail"): a tab reopened at any address lands on the screen for the setup it is about, and a step screen with no
  // setup behind it goes back to the picker or the welcome. Nothing here is replaced under an editor: first run has none (spec 14 §7).
  let { children }: { children: Snippet } = $props();

  // On a direct visit SvelteKit can reset focus to the body after the heading's
  // mount action. Leave fragments, focused controls and later navigations alone.
  afterNavigate(({ type, to }) => {
    if (type !== 'enter' || to === null || to.url.hash || document.activeElement !== document.body) return;
    document.querySelector<HTMLElement>('main.setup-page > h1[tabindex="-1"]')?.focus({ preventScroll: true });
  });

  const focus = $derived(setupFlow.focused(shell.snap));
  const target = $derived(guardTarget(page.url.pathname, focus, shell.snap.profiles.length > 0));

  $effect(() => {
    // Until the shell has read the device there is nothing to judge the address against.
    if (shell.snap.screen !== 'booting' && target !== null) shell.navigate(target, { replaceState: true });
  });
</script>

{@render children()}
