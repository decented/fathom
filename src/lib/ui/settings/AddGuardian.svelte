<script lang="ts">
  import PersonCounter from '../PersonCounter.svelte';
  import { PALETTE } from '../../core';
  import { guardianInvitePresentation } from './guardian-invite-presentation';
  import { buildTarget } from '../../platform/target';
  import { liveSnapshot } from '../log/live.svelte';
  import QrCode from '../setup/QrCode.svelte';
  import type { MessageId } from '../t';
  import { t } from '../t';
  import { COLOUR_NAMES } from './colours';
  import { shell } from '../shell/shell.svelte';
  import { beginProblem, whileHeld } from './flow-errors';
  import { ADD_GUARDIAN_FLOW, familyHost } from './family-host.svelte';
  import FlowStatus from './FlowStatus.svelte';

  // Adding another guardian (spec 01 §6; M4 task 11c): the other adult's Signet ID, the name the family uses and a colour. The managing guardian confirms the
  // record version in a dialog (01 §2), then the invitation is shown here as a QR and copyable text (a raw code in the apps, a link on the web) (it works once, for 7 days). Their reply is checked and offered
  // for confirmation on its own (the family host's `guardian-vault` flow). With children, each child's Signet accepts them first (the family dialogs show its
  // code). Not while the family does not sync (see app/add-guardian.ts).
  let { blocked }: { blocked: 'needs-sync' | 'full' | 'no-first-version' | 'chain-too-long' | null } = $props();
  const NAME_MAX = 40;

  let guardian = $state('');
  let name = $state('');
  let colour = $state<string>(PALETTE[1]!);
  let problem = $state<MessageId | null>(null);
  const shown = $derived(whileHeld(problem, shell.finishingRestore));
  let busy = $state(false);
  let invites = $state.raw<Awaited<ReturnType<typeof familyHost.guardianInvites>>>([]);
  let copied = $state<string | null>(null);
  const live = liveSnapshot();

  // The invitations are read again whenever the family record changes (the guardian was added, or joined).
  $effect(() => {
    void live.value?.ledger.record.eventId;
    void familyHost.guardianAdding;
    let stale = false;
    void familyHost.guardianInvites().then((found) => { if (!stale) invites = found; }, () => undefined);
    return () => { stale = true; };
  });

  function problemOf(reason: string): MessageId {
    switch (reason) {
      case 'invalid': return 'family.guardian.invalid';
      case 'already-member': return 'family.guardian.member';
      case 'needs-sync': return 'family.guardian.needsSync';
      case 'child-root-missing': return 'family.guardian.childRootMissing';
      case 'no-first-version': return 'family.guardian.noFirstVersion';
      case 'chain-too-long': return 'family.guardian.chainTooLong';
      default: return beginProblem(reason);
    }
  }

  async function onsubmit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (busy) return;
    busy = true;
    problem = null;
    try {
      const r = await familyHost.startAddGuardian({ guardian, name, colour });
      if (r.ok) guardian = name = '';
      else problem = problemOf(r.reason);
    } catch { problem = 'family.begin.generic'; }
    finally { busy = false; }
  }

  async function copy(link: string): Promise<void> {
    try { await navigator.clipboard.writeText(link); copied = link; } catch { copied = null; }
  }
</script>

{#if familyHost.guardianAdding}
  <p role="status">{t(familyHost.guardianAdding.linking ? 'family.guardian.pairing' : 'family.guardian.running', { name: familyHost.guardianAdding.name })}</p>
  <!-- What the flow waits for, or its refusal with Try again: a refusal that keeps its progress waits for the person's press (03 §3). -->
  {#if familyHost.waitingFor(ADD_GUARDIAN_FLOW)}<FlowStatus id={ADD_GUARDIAN_FLOW} />{/if}
  <div class="actions">
    <button type="button" onclick={() => void familyHost.cancelAddGuardian().catch(() => undefined)}>{t('common.cancel')}</button>
  </div>
{:else if blocked}
  <p>{t(problemOf(blocked))}</p>
{:else}
  <p class="help">{t('family.guardian.help')}</p>
  <form {onsubmit} novalidate>
    <div class="field">
      <label for="guardian-key">{t('family.guardian.key')}</label>
      <input id="guardian-key" type="text" bind:value={guardian} autocomplete="off" autocapitalize="off" spellcheck="false" aria-describedby="guardian-key-help" />
      <p id="guardian-key-help" class="help">{t('family.guardian.keyHelp')}</p>
    </div>
    <div class="field">
      <label for="guardian-name">{t('family.add.name')}</label>
      <input id="guardian-name" type="text" bind:value={name} maxlength={NAME_MAX} autocomplete="off" />
    </div>
    <fieldset>
      <legend>{t('family.add.colour')}</legend>
      <div class="swatches">
        {#each PALETTE as c (c)}
          <label class="choice swatch" data-colour={c}>
            <input type="radio" name="guardian-colour" value={c} bind:group={colour} />
            <PersonCounter colour={c} />
            <span>{t(COLOUR_NAMES[c]!)}</span>
          </label>
        {/each}
      </div>
    </fieldset>
    {#if shown}<p class="problem" role="alert">{t(shown)}</p>{/if}
    <div class="actions">
      <button type="submit" class="primary" aria-disabled={busy}>{t('family.guardian.add')}</button>
    </div>
  </form>
{/if}

{#each invites as invite (invite.code)}
  {@const presentation = guardianInvitePresentation(invite, buildTarget, location.origin)}
  {@const link = presentation.value}
  <section class="invite" aria-labelledby="invite-{invite.code}">
    <h3 id="invite-{invite.code}">{t('family.guardian.inviteTitle', { name: invite.name })}</h3>
    <p id="invite-help-{invite.code}">{t(presentation.kind === 'code' ? 'family.guardian.inviteCodeHelp' : 'family.guardian.inviteHelp', { name: invite.name, date: new Date(invite.expires * 1000).toLocaleDateString() })}</p>
    <QrCode value={link} describedby="invite-help-{invite.code}" />
    <div class="field">
      <label for="invite-link-{invite.code}">{t(presentation.kind === 'code' ? 'family.guardian.inviteCode' : 'family.guardian.inviteLink')}</label>
      <input id="invite-link-{invite.code}" class="invite-link" type="text" readonly value={link} />
    </div>
    <div class="actions">
      <button type="button" onclick={() => void copy(link)}>{t(presentation.kind === 'code' ? 'family.guardian.copyCode' : 'family.guardian.copy')}</button>
      {#if copied === link}<span role="status">{t('family.guardian.copied')}</span>{/if}
    </div>
  </section>
{/each}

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
  .invite-link {
    width: 100%;
    font-family: var(--font-mono, monospace);
  }
  .problem {
    padding: 0.5rem 1rem;
    border: 1px solid var(--danger);
    border-radius: var(--radius);
  }
</style>
