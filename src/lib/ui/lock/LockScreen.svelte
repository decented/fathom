<script lang="ts">
  import PersonCounter from '../PersonCounter.svelte';
    import { t } from '../t';
  import { forgottenLockHref } from '../shell/nav';
  import { shell } from '../shell/shell.svelte';

  // The app lock (spec 15 §4): PIN or passphrase, biometrics when enabled, and the forgotten-lock route. A wrong PIN is not limited in a browser.
  const profile = $derived(shell.snap.profile);
  const lock = $derived(shell.snap.lock);
  const isPassphrase = $derived(profile?.lock === 'passphrase');
  // A row saying `none` on a screen that asks for a secret means a PIN or passphrase landed under it (the open puts the row right): the screen does not guess
  // which, so it names neither and takes any characters.
  const unknownKind = $derived(profile?.lock === 'none');

  // A PIN is never offered to the browser's password store, which could fill it in here for whoever opened this screen (spec 15 §4); a passphrase may be kept in one.
  let secret = $state('');
  let input = $state<HTMLInputElement>();

  // A lock that mounts mid-unlock (after lockNow) has its input disabled; focus it as soon as it is enabled, and again after each attempt.
  $effect(() => {
    if (input && !lock.busy) input.focus();
  });

  async function submit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    const attempt = secret;
    secret = '';
    await shell.unlock(attempt);
  }
</script>

<svelte:head><title>{t('lock.title')}</title></svelte:head>

<main class="lock">
  <h1>{t('lock.title')}</h1>
  {#if profile}
    <p class="who" data-colour={profile.colour}>
      <PersonCounter colour={profile.colour} />
      <span>{t('lock.forName', { name: profile.name })}</span>
    </p>
  {/if}

  {#if lock.lost}
    <p class="problem" role="alert">{t('lock.lost')}</p>
  {:else}
    <form onsubmit={submit}>
      <label for="lock-secret">{unknownKind ? t('lock.secret') : isPassphrase ? t('lock.passphrase') : t('lock.pin')}</label>
      <input
        id="lock-secret"
        bind:this={input}
        bind:value={secret}
        type="password"
        inputmode={profile?.lock === 'pin' ? 'numeric' : 'text'}
        autocomplete={isPassphrase ? 'current-password' : 'off'}
        aria-invalid={lock.error === 'wrong' ? 'true' : undefined}
        aria-describedby={lock.error ? 'lock-error' : undefined}
        disabled={lock.busy}
      />
      {#if lock.error}
        <p id="lock-error" class="problem" role="alert">
          {#if lock.error === 'wrong'}
            {unknownKind ? t('lock.wrongSecret') : isPassphrase ? t('lock.wrongPassphrase') : t('lock.wrongPin')}
          {:else if lock.error === 'biometric-changed'}
            {t('lock.biometricChanged', { kind: isPassphrase ? t('lock.kindPassphrase') : t('lock.kindPin') })}
          {:else if lock.error === 'biometric-required'}
            {t('lock.biometricRequired', { kind: isPassphrase ? t('lock.kindPassphrase') : t('lock.kindPin') })}
          {:else if lock.error === 'biometric-lockout'}
            {t('lock.biometricLockout', { kind: isPassphrase ? t('lock.kindPassphrase') : t('lock.kindPin') })}
          {:else}
            {t('lock.biometricFailed', { kind: isPassphrase ? t('lock.kindPassphrase') : t('lock.kindPin') })}
          {/if}
        </p>
      {/if}
      <div class="actions">
        <button type="submit" class="primary" disabled={lock.busy || secret.length === 0}>{t('lock.unlock')}</button>
        {#if lock.biometric}
          <button type="button" disabled={lock.busy} onclick={() => void shell.unlockBiometric()}>{t('lock.useBiometric')}</button>
        {/if}
      </div>
    </form>
  {/if}

  {#if profile}
    <p class="forgot">
      <a href={forgottenLockHref(profile.id)}>
        {#if profile.role === 'child'}
          {t('lock.forgotChild')}
        {:else if isPassphrase}
          {t('lock.forgotPassphrase')}
        {:else}
          {t('lock.forgot')}
        {/if}
      </a>
    </p>
  {/if}
  {#if shell.snap.profiles.length > 1}
    <p><button type="button" onclick={() => void shell.showPicker()}>{t('profile.chooseAfter')}</button></p>
  {/if}
</main>

<style>
  .lock {
    max-width: 26rem;
    margin: 0 auto;
    padding: 3rem 1rem;
  }
  .who {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    font-weight: 600;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.75rem;
    margin-top: 1rem;
  }
  .forgot a {
    display: inline-flex;
    align-items: center;
    min-height: var(--target);
  }
  .problem {
    color: var(--danger);
    font-weight: 600;
  }
</style>
