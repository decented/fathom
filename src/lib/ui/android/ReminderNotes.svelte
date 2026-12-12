<script lang="ts">
  import { exactAlarmNotice } from './exact-alarm-notice';
  import { m } from '../../paraglide-android/messages.js';
  let { exactAlarms, exactAlarmsSettable, permission, enabled, open, askAgain }: { exactAlarms: boolean | null; exactAlarmsSettable: boolean | null; permission: 'unsupported' | 'default' | 'granted' | 'denied'; enabled: boolean; open: (page: 'notifications' | 'alarms') => void; askAgain: () => void } = $props();
  // The platform catalogue keeps this copy out of the web build, as TrialNotice does.
  const t = (id: 'reminders.android.privacy' | 'reminders.android.times' | 'reminders.android.late' | 'reminders.android.openAlarms' | 'reminders.android.openNotifications' | 'reminders.android.blocked' | 'reminders.android.revoked' | 'reminders.android.askAgain'): string => (m[id] as () => string)();
  const notice = $derived(exactAlarmNotice(exactAlarms, exactAlarmsSettable));
</script>

<p class="help">{t('reminders.android.privacy')} {t('reminders.android.times')}</p>
{#if permission === 'denied'}
  <p class="help" role="status">{t('reminders.android.blocked')}</p>
  <div class="actions"><button type="button" onclick={() => open('notifications')}>{t('reminders.android.openNotifications')}</button></div>
{:else if permission === 'default' && enabled}
  <!-- Reminders are on but the permission was taken back: the Disable button alone would be a dead end. -->
  <p class="help" role="status">{t('reminders.android.revoked')}</p>
  <div class="actions">
    <button type="button" onclick={askAgain}>{t('reminders.android.askAgain')}</button>
    <button type="button" onclick={() => open('notifications')}>{t('reminders.android.openNotifications')}</button>
  </div>
{/if}
{#if notice !== 'none'}
  <p class="help" role="status">{t('reminders.android.late')}</p>
  {#if notice === 'lateWithPage'}<div class="actions"><button type="button" onclick={() => open('alarms')}>{t('reminders.android.openAlarms')}</button></div>{/if}
{/if}
