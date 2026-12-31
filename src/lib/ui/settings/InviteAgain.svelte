<script lang="ts">
  import type { MessageId } from '../t';
  import { t } from '../t';
  import { shell } from '../shell/shell.svelte';
  import { familyHost } from './family-host.svelte';
  import { whileHeld } from './flow-errors';
  import { guardianProblem } from './guardian-errors';

  // Beside a guardian the family record names who has not joined (spec 01 §6): that they haven't, and a new invitation, for when the one before ran out or was
  // made on a device that is gone. Nothing is confirmed or signed. The invitation shows under "Add a guardian" (AddGuardian.svelte); one still open there stays.
  let { member }: { member: { pubkey: string; name: string; colour: string } } = $props();

  let problem = $state<MessageId | null>(null);
  const shown = $derived(whileHeld(problem, shell.finishingRestore));
  let busy = $state(false);
  let invited = $state(false);

  async function invite(): Promise<void> {
    if (busy) return;
    busy = true;
    problem = null;
    invited = false;
    try {
      const r = await familyHost.startAddGuardian({ guardian: member.pubkey, name: member.name, colour: member.colour });
      if (r.ok) invited = true; else problem = guardianProblem(r.reason);
    } catch { problem = 'family.begin.generic'; }
    finally { busy = false; }
  }
</script>

<p class="help">{t('family.guardian.notJoined', { name: member.name })}</p>
<button type="button" aria-disabled={busy} onclick={() => void invite()}>{t('family.guardian.inviteAgain', { name: member.name })}</button>
{#if invited}<p role="status">{t('family.guardian.invited', { name: member.name })}</p>{/if}
{#if shown}<p class="problem" role="alert">{t(shown)}</p>{/if}

<style>
  .help {
    flex: 1 1 100%;
    margin: 0;
  }
</style>
