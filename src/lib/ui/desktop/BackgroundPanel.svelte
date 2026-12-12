<script lang="ts">
  import { onMount } from 'svelte';
  import { t } from '../t';
  import { desktopBackground, type BackgroundStatus } from '../../platform/desktop/background';
  import { backgroundControl } from './background-state';

  // "Remind me when Fathom is closed" in Settings, Reminders (spec 14 §5, 15 Settings; desktop only, guardians and adults only: RemindersSection mounts this only then). Off by default, per device. The shell keeps
  // the choice, the start-at-login entry and the tray icon; this page asks, and passes the tray menu's words in its own language.
  let status = $state.raw<BackgroundStatus | null>(null);
  let busy = $state(false);
  let failed = $state(false);
  let unread = $state(false);
  const words = () => ({ open: t('reminders.background.tray.open'), quit: t('reminders.background.tray.quit') });
  const background = (() => { try { return desktopBackground(window); } catch { return null; } })();
  const control = $derived(backgroundControl({ status, busy, failed, unread }));

  async function refresh(): Promise<void> {
    if (!background) { unread = true; return; }
    try { status = await background.status(); unread = false; } catch (e) { console.error(e); unread = true; }
  }

  onMount(() => {
    // The words follow the page's language: with the choice on, the shell is told them again (it changes nothing if they are the same). Not when the start-at-login entry was taken out: telling the shell to turn it on writes the entry again, and the person's removal must stand until they turn the choice off and on.
    void refresh().then(async () => { if (background && status?.on && status.available && status.login) await background.set(true, words()).then((next) => { status = next; }).catch(() => undefined); });
  });

  async function toggle(event: Event & { currentTarget: HTMLInputElement }): Promise<void> {
    const box = event.currentTarget;
    if (!background || busy) { box.checked = status?.on === true; return; }
    busy = true;
    failed = false;
    try { status = await background.set(box.checked, words()); }
    catch (e) {
      console.error(e);
      failed = (e as Error).name !== 'unavailable';
      await refresh();
    } finally {
      busy = false;
      box.checked = status?.on === true;
    }
  }
</script>

{#if background}
  <section aria-labelledby="background-h">
    <h2 id="background-h">{t('reminders.background.title')}</h2>
    <p>{t('reminders.background.help')}</p>
    <label class="choice">
      <input type="checkbox" checked={control.checked} disabled={control.disabled} onchange={(e) => void toggle(e)} />
      <span><span class="choice-name">{t('reminders.background.toggle')}</span></span>
    </label>
    {#if control.noteId}<p role="status" class="help">{t(control.noteId)}</p>{/if}
    {#if control.problemId}<p role="alert" class="problem">{t(control.problemId)}</p>{/if}
  </section>
{/if}
