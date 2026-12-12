<script lang="ts">
  import { t } from '../t';

  // The desktop app's own sentences about reminders (spec 14 §4, §5, 15 Settings). Only the desktop build loads this component (RemindersSection imports it dynamically inside a branch that compares the build target
  // inline), so the message registry puts these messages in no other target's bundle.
  const { kind }: { kind: 'notice' | 'unavailable' } = $props();
</script>

{#if kind === 'notice'}<p class="help">{t('reminders.desktop.notice')}</p>
<p class="help">{t('reminders.desktop.privacy')}</p>
{:else}<p>{t('reminders.desktop.unavailable')}</p>{/if}
