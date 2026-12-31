<script lang="ts">
  import { inactivityMinutes, setInactivityMinutes } from '../../app/profiles';
  import { DEFAULT_LOCK_TIMEOUT_MINUTES, lockTimeoutMs, setLockTimeoutMinutes } from '../shell/controller';
  import { focusOnMount } from '../setup/focus';
  import { shell } from '../shell/shell.svelte';
  import { aiDisclosure, onlyKnownDevice } from '../log/writing-audience';
  import { backupStatus } from '../today/backup-status.svelte';
  import { liveSnapshot } from '../log/live.svelte';
  import { t } from '../t';
  import AddChildToDevice from './AddChildToDevice.svelte';
  import AppLock from './AppLock.svelte';
  import DeviceName from './DeviceName.svelte';
  import { isManaging } from './managing';
  import ProfilesList from './ProfilesList.svelte';
  import SignerAgainLine from './SignerAgainLine.svelte';
  import SignerOnly from './SignerOnly.svelte';
  import TimeoutField from './TimeoutField.svelte';
  import WeekStart from './WeekStart.svelte';

  // This device (spec 15 §5): the app lock and what a PIN protects (§4), the lock timeout, the inactivity timeout and the week start (device settings, spec 05 §4), this device's
  // name, the profiles on it and adding a child to it (§3). A child's page is the app lock alone: a guardian sets it (§3).
  const live = liveSnapshot();
  const profile = $derived(shell.snap.profile);
  const child = $derived(profile?.role === 'child');
  const guardian = $derived(profile?.role === 'guardian');
  const managing = $derived(isManaging(shell.snap.people, profile?.person));
  const locked = $derived(profile !== null && profile.lock !== 'none');

  const ai = $derived(profile && live.value ? aiDisclosure(live.value, profile.person) : null);
  const backup = backupStatus(() => !child && shell.snap.sessionState?.readOnly === false);
  let lockMinutes = $state<number | null>(null);
  let idleMinutes = $state<number | null>(null);
  let timeoutsFailed = $state(false);
  let timeoutRead = $state(0);
  $effect(() => {
    const db = shell.db;
    void timeoutRead;
    if (!db) return;
    let alive = true;
    timeoutsFailed = false;
    void Promise.all([lockTimeoutMs(db), inactivityMinutes(db)]).then(([lock, idle]) => {
      if (!alive) return;
      lockMinutes = Math.round(lock / 60_000) || DEFAULT_LOCK_TIMEOUT_MINUTES;
      idleMinutes = idle;
    }, () => {
      if (alive) timeoutsFailed = true;
    });
    return () => {
      alive = false;
    };
  });

  async function saveLock(minutes: number): Promise<boolean> {
    const db = shell.db;
    if (!db) return false;
    try {
      await setLockTimeoutMinutes(db, minutes);
      await shell.refreshTimeouts();
      return true;
    } catch {
      return false;
    }
  }
  async function saveIdle(minutes: number): Promise<boolean> {
    const db = shell.db;
    if (!db) return false;
    try {
      await setInactivityMinutes(db, minutes);
      await shell.refreshTimeouts();
      return true;
    } catch {
      return false;
    }
  }
</script>

<svelte:head>
  <title>{child ? t('lock.settingsTitle') : t('settings.thisDevice')}</title>
</svelte:head>

<h1 tabindex="-1" use:focusOnMount>{child ? t('lock.settingsTitle') : t('settings.thisDevice')}</h1>

{#if !child && profile && live.value && live.value.ledger.record.storage.mode === 1}
  <p>{#if ai}
    {t('writing.keptHere')} {t(ai)}
  {:else if backup.saved?.lastExportAt === null && onlyKnownDevice(live.value, profile.device, profile.person)}{t('writing.thisDevice')}{:else}{t('writing.keptHere')}{/if}</p>
{/if}

<SignerAgainLine />

<AppLock />

{#if !child}
  {#if timeoutsFailed}<p role="alert">{t('settings.timeout.loadFailed')} <button type="button" onclick={() => timeoutRead++}>{t('common.retry')}</button></p>{/if}
  {#if locked && lockMinutes !== null}
    <section aria-labelledby="locktimeout-h">
      <h2 id="locktimeout-h">{t('settings.timeout.lockTitle')}</h2>
      <TimeoutField id="lock-timeout" label={t('settings.timeout.lockLabel')} help={t('settings.timeout.lockHelp')} minutes={lockMinutes} save={saveLock} />
    </section>
  {/if}
  {#if guardian && idleMinutes !== null}
    <section aria-labelledby="idle-h">
      <h2 id="idle-h">{t('settings.timeout.idleTitle')}</h2>
      <TimeoutField id="idle-timeout" label={t('settings.timeout.idleLabel')} help={t('settings.timeout.idleHelp')} minutes={idleMinutes} save={saveIdle} />
    </section>
  {/if}
  <DeviceName />
  <WeekStart />
  <ProfilesList />
  {#if guardian}<SignerOnly />{/if}
  {#if guardian && managing}<AddChildToDevice />{/if}
{/if}
