<script lang="ts">
  import type { MessageId } from '../t';
  import { t } from '../t';
  import { focusWhen } from '../setup/focus';
  import { type LockKind, MIN_PASSPHRASE_CHARS, MIN_PIN_DIGITS, secretProblem } from './applock';

  // One form for the app lock's changes (spec 15 §4): `set` a PIN or passphrase, `change` it (the current one first), `turn off` (the current one first),
  // `confirm` it before turning biometrics on (the current one only), and `reset` a child's lock for a guardian (no current one: the guardian holds the
  // child's key, spec 15 §3). The form opens in place of the button that was pressed, so its first control takes the focus. `submit` does the change and returns a message id for what went wrong, or null.
  type Mode = 'set' | 'change' | 'off' | 'confirm' | 'reset';
  let {
    mode,
    kind: startKind = 'pin',
    held = 'pin',
    idPrefix,
    submit,
    oncancel,
    label,
  }: {
    mode: Mode;
    kind?: LockKind;
    /** The lock the profile has now, where the form asks for its secret. Fields for a PIN are never offered to the browser's password store (spec 15 §4). */
    held?: LockKind;
    /** Makes the field ids unique when two forms are on one page. */
    idPrefix: string;
    submit: (v: { current: string; next: string; kind: LockKind }) => Promise<MessageId | null>;
    oncancel?: () => void;
    /** The submit button's text. */
    label: string;
  } = $props();

  let kind = $state<LockKind>('pin');
  $effect(() => {
    kind = startKind;
  });
  let current = $state('');
  let next = $state('');
  let again = $state('');
  let problem = $state<MessageId | null>(null);
  let busy = $state(false);

  const needsCurrent = $derived(mode === 'change' || mode === 'off' || mode === 'confirm');
  const needsNew = $derived(mode !== 'off' && mode !== 'confirm');
  const localProblem = $derived(needsNew ? secretProblem(next, again, kind) : null);

  async function onsubmit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (busy) return;
    if (localProblem !== null) {
      problem = localProblem === 'weak' ? (kind === 'pin' ? 'lock.form.weakPin' : 'lock.form.weakPassphrase') : 'lock.form.mismatch';
      return;
    }
    busy = true;
    try { problem = await submit({ current, next, kind }); }
    catch { problem = 'lock.form.error'; }
    finally { busy = false; }
    if (problem === null) {
      current = next = again = '';
    }
  }
</script>

<form {onsubmit} novalidate>
  {#if mode === 'set' || mode === 'change' || mode === 'reset'}
    <fieldset>
      <legend>{t('lock.form.kind')}</legend>
      <label class="choice">
        <input type="radio" name="{idPrefix}-kind" value="pin" bind:group={kind} use:focusWhen={startKind === 'pin'} />
        <span><span class="choice-name">{t('lock.pin')}</span><span class="choice-sample">{t('lock.form.pinHelp', { min: MIN_PIN_DIGITS })}</span></span>
      </label>
      <label class="choice">
        <input type="radio" name="{idPrefix}-kind" value="passphrase" bind:group={kind} use:focusWhen={startKind === 'passphrase'} />
        <span><span class="choice-name">{t('lock.passphrase')}</span><span class="choice-sample">{t('lock.form.passphraseHelp', { min: MIN_PASSPHRASE_CHARS })}</span></span>
      </label>
    </fieldset>
  {/if}

  {#if needsCurrent}
    <div class="field">
      <label for="{idPrefix}-current">{t('lock.form.current')}</label>
      <input id="{idPrefix}-current" type="password" bind:value={current} autocomplete={held === 'pin' ? 'off' : 'current-password'} inputmode="text" use:focusWhen={!needsNew} />
    </div>
  {/if}

  {#if needsNew}
    <div class="field">
      <label for="{idPrefix}-new">{kind === 'pin' ? t('lock.form.newPin') : t('lock.form.newPassphrase')}</label>
      <input
        id="{idPrefix}-new"
        type="password"
        bind:value={next}
        autocomplete={kind === 'pin' ? 'off' : 'new-password'}
        inputmode={kind === 'pin' ? 'numeric' : 'text'}
        aria-describedby={problem ? `${idPrefix}-problem` : undefined}
        aria-invalid={problem === 'lock.form.weakPin' || problem === 'lock.form.weakPassphrase' ? 'true' : undefined}
      />
    </div>
    <div class="field">
      <label for="{idPrefix}-again">{t('lock.form.again')}</label>
      <input
        id="{idPrefix}-again"
        type="password"
        bind:value={again}
        autocomplete={kind === 'pin' ? 'off' : 'new-password'}
        inputmode={kind === 'pin' ? 'numeric' : 'text'}
        aria-invalid={problem === 'lock.form.mismatch' ? 'true' : undefined}
      />
    </div>
  {/if}

  {#if problem}
    <p id="{idPrefix}-problem" class="problem" role="alert">{t(problem)}</p>
  {/if}

  <div class="actions">
    <button type="submit" class="primary" aria-disabled={busy}>{label}</button>
    {#if oncancel}
      <button type="button" onclick={oncancel}>{t('common.cancel')}</button>
    {/if}
  </div>
</form>
