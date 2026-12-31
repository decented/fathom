<script lang="ts">
  import PartFailed from '../shell/PartFailed.svelte';
  import { tick } from 'svelte';
  import type { MessageId } from '../t';
  import { lockWords } from './lock-words';
  import { doneClass } from './lock-done';
  import { t } from '../t';
  import { shell } from '../shell/shell.svelte';
  import { focusWhen } from '../setup/focus';
  import { biometricControls, changeLock, lookAtBiometrics, setLock, stopBiometric, turnLockOff, useBiometric } from './applock';
  import { childMayChangeLock, guardianOnThisDevice } from './child-lock';
  import TrialNotice from '../android/TrialNotice.svelte';
  import LockForm from './LockForm.svelte';

  // The app lock (spec 15 §4, §3): set, change or turn off a PIN or passphrase for the open profile, biometric where the browser can, and the plain-words
  // statement of what a PIN does and does not protect. A child's lock is a guardian's to set (spec 15 §3): a child can change theirs only when a guardian
  // has allowed it for them (Profiles, `child-lock-self:<profile id>`; off until it is read as on), and a guardian resets it from Profiles; a guardian with a
  // child profile on this device cannot turn theirs off (it is mandatory), and has no biometrics while it is: any enrolled finger could answer, and that lock holds a child's keys.
  const profile = $derived(shell.snap.profile);
  const child = $derived(profile?.role === 'child');
  const locked = $derived(profile !== null && profile.lock !== 'none');
  const held = $derived(profile?.lock === 'passphrase' ? 'passphrase' : 'pin');
  const ks = $derived(profile ? shell.keyStore(profile.id) : null);
  const required = $derived(profile?.lockRequired === true);

  // Whether a guardian has let this child change their own lock; false until the device setting is read, so nothing is offered early.
  let childMayChange = $state(false);
  $effect(() => {
    const id = profile?.id;
    const db = shell.db;
    childMayChange = false;
    if (!id || !db || profile?.role !== 'child') return;
    let alive = true;
    childMayChangeLock(db, id).then(
      (on) => {
        if (alive) childMayChange = on;
      },
      () => undefined,
    );
    return () => {
      alive = false;
    };
  });

  let panel = $state<'none' | 'set' | 'change' | 'off' | 'biometric'>('none');
  let done = $state<MessageId | null>(null);
  // The form that was cancelled: its button takes the focus back.
  let cancelled = $state<typeof panel | null>(null);
  let heading = $state<HTMLElement>();
  let bioAvailable = $state(false);
  let bioOn = $state(false);

  // A child who may not change the lock is told what it is and who sets it, and nothing meant for whoever does (spec 15 §5).
  const guardianSets = $derived(child && !childMayChange);
  // Where no guardian has a profile on this device, there is nobody to ask for a lock here.
  const askForLock = (id: 'lock.childAsk' | 'lock.childNone'): MessageId => (profile !== null && guardianOnThisDevice(profile, shell.snap.profiles, shell.snap.unfinished) ? id : 'lock.childAskNoGuardian');

  const controls = $derived(biometricControls({ locked, child, childMayChange, required, available: bioAvailable, on: bioOn }));

  $effect(() => {
    const store = ks,
      mandatory = required;
    // Whether it is on is the store's word, so the look runs again when the row's lock changes: a lock turned off takes the copy, and set again doesn't bring it back.
    void profile?.lock;
    bioAvailable = false;
    bioOn = store?.biometricEnabled() ?? false;
    if (!store) return;
    let alive = true;
    lookAtBiometrics(store, mandatory).then(
      (look) => {
        if (!alive) return;
        bioAvailable = look.available;
        // Looking can find the copy dead (the phone's biometrics changed) or drop it (the lock became mandatory): say so here if the lock screen hasn't.
        bioOn = look.on;
        if (look.told !== null) done = look.told === 'required' ? 'lock.biometric.dropped' : 'lock.biometric.changed';
      },
      () => undefined,
    );
    return () => {
      alive = false;
    };
  });

  const WORDS: Record<'weak' | 'wrong' | 'required' | 'busy' | 'error', MessageId> = {
    weak: 'lock.form.weakPin',
    wrong: 'lock.form.wrong',
    required: 'lock.form.required',
    busy: 'lock.form.busy',
    error: 'lock.form.error',
  };

  function cancel(): void {
    cancelled = panel;
    panel = 'none';
  }

  async function close(message: MessageId | null): Promise<void> {
    cancelled = null;
    panel = 'none';
    done = message;
    bioOn = ks?.biometricEnabled() ?? false;
    await shell.refreshProfile();
    await tick();
    heading?.focus();
  }

  async function onset(v: { current: string; next: string; kind: 'pin' | 'passphrase' }): Promise<MessageId | null> {
    return shell.ordinary(async () => {
      const db = shell.db, across = shell.lockChange;
      if (!profile || !ks || !db || !across) return 'lock.form.error';
      const r = await setLock(ks, db, profile.id, v.next, v.kind, across);
      if (!r.ok) return r.reason === 'weak' ? (v.kind === 'pin' ? 'lock.form.weakPin' : 'lock.form.weakPassphrase') : WORDS[r.reason];
      await close('lock.done.set');
      return null;
    });
  }

  async function onchange(v: { current: string; next: string; kind: 'pin' | 'passphrase' }): Promise<MessageId | null> {
    return shell.ordinary(async () => {
      const db = shell.db, across = shell.lockChange;
      if (!profile || !ks || !db || !across) return 'lock.form.error';
      const r = await changeLock(ks, db, profile.id, v.current, v.next, v.kind, across);
      if (!r.ok) return r.reason === 'weak' ? (v.kind === 'pin' ? 'lock.form.weakPin' : 'lock.form.weakPassphrase') : WORDS[r.reason];
      await close('lock.done.changed');
      return null;
    });
  }

  async function onoff(v: { current: string }): Promise<MessageId | null> {
    return shell.ordinary(async () => {
      const db = shell.db, across = shell.lockChange;
      if (!profile || !ks || !db || !across) return 'lock.form.error';
      const r = await turnLockOff(ks, db, profile, v.current, across);
      if (!r.ok) {
        if (r.reason === 'required') await shell.refreshProfile(); // made mandatory in another tab: this screen shows it too
        return WORDS[r.reason];
      }
      await close('lock.done.off');
      return null;
    });
  }

  async function biometric(v: { current: string }): Promise<MessageId | null> {
    return shell.ordinary(async () => {
      const db = shell.db;
      if (!profile || !ks || !db) return 'lock.form.error';
      const r = await useBiometric(ks, db, profile.id, v.current);
      if (!r.ok && r.reason === 'wrong') return 'lock.form.wrong';
      if (r.ok) {
        await close('lock.done.biometric');
      } else {
        await close(r.reason === 'required' ? 'lock.biometric.requiredNote' : r.reason === 'unavailable' ? lockWords('lock.biometric.unavailable') : r.reason === 'cancelled' ? 'lock.biometric.cancelled' : r.reason === 'none-enrolled' ? 'lock.biometric.noneEnrolled' : r.reason === 'lockout' ? 'lock.biometric.lockout' : 'lock.biometric.error');
      }
      return null;
    });
  }

  async function biometricOff(): Promise<void> {
    return shell.ordinary(async () => {
      if (!ks) return;
      if (await stopBiometric(ks)) {
        bioOn = false;
        done = 'lock.done.biometricOff';
      } else {
        done = 'lock.biometric.offError';
      }
    });
  }
</script>

{#if profile}
  <section aria-labelledby="applock-h">
    <h2 id="applock-h" tabindex="-1" bind:this={heading}>{t('lock.settingsTitle')}</h2>
    <p>
      {#if !locked}
        {t('lock.state.none')}
      {:else if profile.lock === 'pin'}
        {t('lock.state.pin')}
      {:else}
        {t('lock.state.passphrase')}
      {/if}
    </p>
    {#if !guardianSets}{#if import.meta.env.VITE_FATHOM_TARGET === 'android'}<div class="notice"><TrialNotice kind="lock" /></div>{:else}<p class="notice">{t(lockWords('lock.pinProtects'))}</p>{/if}{/if}
    {#if import.meta.env.VITE_FATHOM_TARGET === 'desktop'}{#if profile && shell.keyWrapping(profile.id) === 'browser'}{#await import('../desktop/DesktopNote.svelte') then { default: DesktopNote }}<DesktopNote which="noKeychain" />{:catch}<PartFailed />{/await}{/if}{/if}
    {#if guardianSets}
      <p class="help">{locked ? t('lock.childGuardianOnly') : t(askForLock('lock.childAsk'))}</p>
    {:else}
      {#if !locked}<p class="help">{t(lockWords('lock.noneNote'))}</p>{/if}
      {#if required}<p class="help">{t('lock.required')}</p>{/if}
      <p role="status" class={doneClass(done)}>{done ? t(done) : ''}</p>

      {#if panel === 'set'}
        <LockForm mode="set" idPrefix="lock-set" submit={onset} oncancel={cancel} label={t('lock.set')} />
      {:else if panel === 'change'}
        <LockForm mode="change" kind={held} {held} idPrefix="lock-change" submit={onchange} oncancel={cancel} label={t('lock.change')} />
      {:else if panel === 'off'}
        <LockForm mode="off" {held} idPrefix="lock-off" submit={onoff} oncancel={cancel} label={t('lock.turnOff')} />
      {:else if panel === 'biometric'}
        <LockForm mode="confirm" {held} idPrefix="lock-biometric" submit={biometric} oncancel={cancel} label={t('lock.biometric.use')} />
      {:else}
        <div class="actions">
          {#if !locked && !child}
            <button type="button" class="primary" use:focusWhen={cancelled === 'set'} onclick={() => (panel = 'set')}>{t('lock.set')}</button>
          {/if}
          {#if locked}
            {#if !child || childMayChange}
              <button type="button" use:focusWhen={cancelled === 'change'} onclick={() => (panel = 'change')}>{t('lock.change')}</button>
            {/if}
            {#if !child && !required}
              <button type="button" use:focusWhen={cancelled === 'off'} onclick={() => (panel = 'off')}>{t('lock.turnOff')}</button>
            {/if}
            {#if controls.turnOn}
              <button type="button" use:focusWhen={cancelled === 'biometric'} onclick={() => (panel = 'biometric')}>{t('lock.biometric.use')}</button>
            {/if}
            {#if controls.turnOff}
              <button type="button" onclick={() => void biometricOff()}>{t('lock.biometric.off')}</button>
            {/if}
          {/if}
        </div>
        {#if controls.sayOn}<p class="help">{t('lock.biometric.on')}</p>{/if}
        {#if controls.sayAnyone}<p class="help">{import.meta.env.VITE_FATHOM_TARGET === 'android' ? t('lock.biometric.anyone') : t('lock.biometric.anyoneDevice')}</p>{/if}
        {#if controls.sayRefused}<p class="help">{t('lock.biometric.requiredNote')}</p>{/if}
        {#if child && !locked}<p class="help">{t(askForLock('lock.childNone'))}</p>{/if}
        {#if child && locked}<p class="help">{t('lock.childReset')}</p>{/if}
      {/if}
    {/if}
  </section>
{/if}
