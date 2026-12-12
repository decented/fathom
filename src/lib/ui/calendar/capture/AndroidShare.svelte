<script lang="ts">
  import { goto } from '$app/navigation';
  import { calendarShare, shareSession } from '../../../platform/android/calendar-capture';
  import { canCreateCalendarEvents } from '../../../app/calendar-audience';
  import { liveSnapshot } from '../../log/live.svelte';
  import { shell } from '../../shell/shell.svelte';
  import { t } from '../../t';

  const live = liveSnapshot();
  let id = $state<string | null>(null);

  const session = $derived(shell.snap.session);
  const ready = $derived(!!live.value);
  $effect(() => {
    if (!session) return;
    const token = shareSession(session);
    void calendarShare.open({session:token}).catch(() => {});
    return () => { void calendarShare.close({session:token}).catch(() => {}); };
  });
  const allowed = $derived(
    !!live.value && !shell.editsHeld && canCreateCalendarEvents(live.value, shell.snap.profile?.person ?? ''),
  );

  $effect(() => {
    const owner = session;
    if (!owner || !ready) return;
    const token = shareSession(owner);
    const permitted = allowed;
    let active = true;
    async function refresh() {
      const pending = await calendarShare.pending({session:token});
      if (!active || owner?.closed) return;
      if (pending.id && !permitted) await calendarShare.discard({ session:token, id: pending.id });
      if (active) id = permitted ? (pending.id ?? null) : null;
    }
    const listener = calendarShare.addListener('changed', () => void refresh().catch(() => {}));
    void listener.then(refresh).catch(() => {});
    return () => {
      active = false;
      void listener.then((handle) => handle.remove()).catch(() => {});
    };
  });
  async function open() {
    if (!allowed || !id) return;
    await goto('/calendar/new?capture=1', {state:{calendarShare:id}});
    id = null;
  }
</script>

{#if id && allowed}
  <button type="button" onclick={open}>{t('capture.openShare')}</button>
{/if}
