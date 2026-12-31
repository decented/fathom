<script lang="ts">
  import PersonCounter from '../PersonCounter.svelte';
  import { untrack } from 'svelte';
  import { PALETTE } from '../../core';
  import type { AddChildInput } from '../../app/family';
  import { focusWhen } from '../setup/focus';
  import { shell } from '../shell/shell.svelte';
  import type { MessageId } from '../t';
  import { t } from '../t';
  import { COLOUR_NAMES, firstUnusedColour } from './colours';
  import { keepChildDraft, takeChildDraft } from './child-draft';
  import { beginProblem, dueHeld, HELD_ADD_CHILD, whileHeld } from './flow-errors';
  import { familyHost } from './family-host.svelte';
  import { NAME_MAX, signetIdOf } from './guardian-errors';
  import GuardianLockFirst from './GuardianLockFirst.svelte';

  // Add a child (spec 01 §5, 15 §2): a name, a birth month and a colour; whether the child also gets a profile on this device now; and, under Advanced, the
  // case where the guardian's keys are on a Heartwood without the phone-served route (spec 02 §3), where the guardian link is skipped and the child's Signet
  // ID is entered. Starting asks the person to confirm in a dialog (spec 01 §2); adding a profile asks for the guardian's own lock first (spec 15 §3).
  const BIRTH = /^\d{4}-(0[1-9]|1[0-2])$/;

  // Cancelling the question the flow asks brings the form back as it was, so a wrong month can be put right without typing it all again.
  const kept = untrack(() => (shell.snap.session === null ? null : takeChildDraft(shell.snap.session, shell.snap.people)));
  let name = $state(kept?.name ?? '');
  let birth = $state(kept?.birth ?? '');
  // Until the person chooses, a colour nobody has yet, so two people's things don't look alike.
  let chosen = $state<string | null>(kept?.colour ?? null);
  const colour = $derived(chosen ?? firstUnusedColour(shell.snap.people ?? []));
  let withProfile = $state(kept === null || kept.profile !== undefined);
  let skipLink = $state(kept?.links === 'skip');
  let persona = $state(kept?.persona ?? '');
  let errors = $state<{ name: boolean; birth: boolean; persona: boolean }>({ name: false, birth: false, persona: false });
  let problem = $state<MessageId | null>(null);
  let needLock = $state(false);
  let lockCancelled = $state(false);
  let busy = $state(false);
  // A press made while the restore is still finishing is kept, and goes ahead as a fresh press when the restore is done (as the alert says). Changing the form drops it.
  let held = $state<AddChildInput | null>(null);
  const finishing = $derived(shell.finishingRestore);
  const shown = $derived(whileHeld(problem, finishing));
  let summary = $state<HTMLElement>();

  const thisMonth = new Date().toISOString().slice(0, 7);

  function input(): AddChildInput | null {
    const hex = skipLink ? signetIdOf(persona) : null;
    errors = { name: name.trim().length < 1 || name.trim().length > NAME_MAX, birth: !BIRTH.test(birth) || birth > thisMonth, persona: skipLink && hex === null };
    if (errors.name || errors.birth || errors.persona) {
      queueMicrotask(() => summary?.focus());
      return null;
    }
    const device = shell.device;
    return {
      name: name.trim(),
      birth,
      colour,
      links: skipLink ? 'skip' : 'sign',
      ...(hex !== null ? { persona: hex } : {}),
      ...(withProfile && device ? { profile: { label: device.label, platform: device.platform } } : {}),
    };
  }

  async function go(v: AddChildInput): Promise<void> {
    busy = true;
    problem = null;
    held = null;
    try {
      const session = shell.snap.session;
      if (session !== null) keepChildDraft(session, v);
      const r = await familyHost.startAddChild(v);
      if (!r.ok && session !== null) takeChildDraft(session, []); // it did not start, so this form is still here with what was typed
      if (r.ok) {
        needLock = false;
        name = birth = persona = '';
        chosen = null;
        skipLink = false;
      } else if (r.reason === 'needs-guardian-lock') { lockCancelled = false; needLock = true; }
      else if (r.reason === 'finishing-restore') { problem = HELD_ADD_CHILD; held = v; }
      else problem = r.reason === 'unavailable' ? 'family.begin.generic' : beginProblem(r.reason);
    } catch { problem = 'family.begin.generic'; }
    finally { busy = false; }
  }

  $effect(() => {
    const due = dueHeld(held, finishing);
    if (due !== null) untrack(() => { void go(due); });
  });

  /** The person changed the form after the press that was held: that press is not theirs to carry out any more, and the alert that promised it goes. */
  function edited(): void {
    held = null;
    if (problem === HELD_ADD_CHILD) problem = null;
  }

  async function onsubmit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const v = input();
    if (v !== null) await go(v);
  }
</script>

{#if needLock}
  <GuardianLockFirst
    name={name.trim()}
    oncancel={() => { lockCancelled = true; needLock = false; }}
    onset={async () => {
      const v = untrack(input);
      needLock = false;
      if (v !== null) await go(v);
    }}
  />
{:else}
  <form {onsubmit} oninput={edited} novalidate>
    {#if errors.name || errors.birth || errors.persona}
      <div class="problem" role="alert" tabindex="-1" bind:this={summary}>
        {#if errors.name}<p>{t('family.add.errorName')}</p>{/if}
        {#if errors.birth}<p>{t('family.add.errorBirth')}</p>{/if}
        {#if errors.persona}<p>{t('family.add.errorPersona')}</p>{/if}
      </div>
    {/if}

    <div class="field">
      <label for="child-name">{t('family.add.name')}</label>
      <input id="child-name" type="text" bind:value={name} maxlength={NAME_MAX} autocomplete="off" aria-invalid={errors.name ? 'true' : undefined} />
    </div>

    <div class="field">
      <label for="child-birth">{t('family.add.birth')}</label>
      <input id="child-birth" type="month" bind:value={birth} max={thisMonth} aria-describedby="child-birth-help" aria-invalid={errors.birth ? 'true' : undefined} />
      <p id="child-birth-help" class="help">{t('family.add.birthHelp')}</p>
    </div>

    <fieldset>
      <legend>{t('family.add.colour')}</legend>
      <div class="swatches">
        {#each PALETTE as c (c)}
          <label class="choice swatch" data-colour={c}>
            <input type="radio" name="child-colour" value={c} checked={colour === c} onchange={() => (chosen = c)} />
            <PersonCounter colour={c} />
            <span>{t(COLOUR_NAMES[c]!)}</span>
          </label>
        {/each}
      </div>
    </fieldset>

    <label class="choice">
      <input type="checkbox" bind:checked={withProfile} />
      <span><span class="choice-name">{t('family.add.profile')}</span><span class="choice-sample">{t('family.add.profileHelp')}</span></span>
    </label>

    <details>
      <summary>{t('family.add.advanced')}</summary>
      <label class="choice">
        <input type="checkbox" bind:checked={skipLink} />
        <span><span class="choice-name">{t('family.add.skip')}</span><span class="choice-sample">{t('family.add.skipHelp')}</span></span>
      </label>
      {#if skipLink}
        <div class="field">
          <label for="child-persona">{t('family.add.persona')}</label>
          <input id="child-persona" type="text" bind:value={persona} autocomplete="off" autocapitalize="off" spellcheck="false" aria-invalid={errors.persona ? 'true' : undefined} />
        </div>
      {/if}
    </details>

    {#if shown}<p class="problem" role="alert">{t(shown)}</p>{/if}
    <div class="actions">
      <button type="submit" class="primary" use:focusWhen={lockCancelled} aria-disabled={busy}>{t('family.add.action')}</button>
    </div>
  </form>
{/if}

<style>
  .swatches {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(8rem, 1fr));
    gap: 0.5rem;
  }
  .swatch {
    align-items: center;
    margin: 0;
  }
  details {
    margin-top: 1rem;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 0.5rem 1rem;
  }
  summary {
    cursor: pointer;
    min-height: var(--target);
    display: flex;
    align-items: center;
    font-weight: 600;
  }
  .problem {
    padding: 0.5rem 1rem;
    border: 1px solid var(--danger);
    border-radius: var(--radius);
  }
  .problem p {
    margin: 0.25rem 0;
  }
</style>
