<script lang="ts">
  import { page } from '$app/state';
  import SignIn from '$lib/ui/setup/SignIn.svelte';
</script>

<SignIn restoring={page.url.searchParams.get('from') === 'restore'} />
