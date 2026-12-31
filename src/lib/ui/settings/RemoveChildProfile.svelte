<script lang="ts">
  import type { ProfileRow } from '../../app/profiles';
  import type { MessageId } from '../t';
  import { t } from '../t';
  import { shell } from '../shell/shell.svelte';
  import { beginProblem, whileHeld } from './flow-errors';
  import { familyHost, removeId } from './family-host.svelte';
  import FlowStatus from './FlowStatus.svelte';

  // Remove a child's profile from this device (spec 02 §4, 15 §3): the guardian confirms, the child's closing batch is asked for first, the device removal is
  // written at that batch and the profile is destroyed. If the closing batch cannot be had, "Remove anyway" drops what the child wrote after their last
  // batch, and is offered only then.
  // `device`: the profile's device by name, for a child with more than one profile here.
  let { profile, device = null }: { profile: ProfileRow; device?: string | null } = $props();

  const under = $derived(familyHost.removing.includes(profile.id));
  let problem = $state<MessageId | null>(null);
  const shown = $derived(whileHeld(problem, shell.finishingRestore));
  let busy = $state(false);

  async function start(drop: boolean): Promise<void> {
    if (busy) return;
    busy = true;
    problem = null;
    try {
      const r = await familyHost.startRemove(profile.id, drop);
      if (!r.ok) problem = r.reason === 'unavailable' ? 'family.begin.generic' : beginProblem(r.reason);
    } catch { problem = 'family.begin.generic'; }
    finally { busy = false; }
  }
</script>

{#if under}
  <FlowStatus id={removeId(profile.id)} ondrop={() => void start(true)} />
{:else}
  <button type="button" class="danger" aria-disabled={busy} onclick={() => void start(false)}>{device === null ? t('family.removeProfile', { name: profile.name }) : t('family.removeProfileOn', { name: profile.name, device })}</button>
{/if}
{#if shown}<p class="problem" role="alert">{t(shown)}</p>{/if}
