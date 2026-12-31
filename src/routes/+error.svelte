<script lang="ts">
  import { page } from '$app/state';
  import ErrorPage from '$lib/ui/shell/ErrorPage.svelte';
</script>

<ErrorPage status={page.status} />
