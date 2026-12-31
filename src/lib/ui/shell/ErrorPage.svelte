<script lang="ts">
  import { t } from '../t';

  // What an address that leads nowhere shows, inside whatever the layout is showing (the frame, or nothing on a bare route).
  let { status }: { status: number } = $props();
</script>

<h1>{t(status === 404 ? 'errors.notFound' : 'errors.generic')}</h1>
<p><a href="/">{t('errors.goToday')}</a></p>

<style>
  a {
    display: inline-flex;
    align-items: center;
    min-height: var(--target);
  }
</style>
