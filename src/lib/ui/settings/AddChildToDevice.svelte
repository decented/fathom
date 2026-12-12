<script lang="ts">
  import PersonCounter from '../PersonCounter.svelte';
  import { untrack } from 'svelte';
  import { members } from '../../views';
  import { shell } from '../shell/shell.svelte';
  import type { MessageId } from '../t';
  import { t } from '../t';
  import { beginProblem, whileHeld } from './flow-errors';
  import { familyHost, makeId } from './family-host.svelte';
  import FlowStatus from './FlowStatus.svelte';
  import GuardianLockFirst from './GuardianLockFirst.svelte';

  // Add a child to this device (spec 15 §2, 02 §3, plan Task 19): for a child who is already in the family and has no profile here. Fathom makes the child's
  // profile and device key, the child appears in the profile picker, and a guardian's own app lock is mandatory from then on (15 §3). The lock is asked for first.
  const people = $derived(shell.snap.people);
  const here = $derived(new Set(shell.snap.profiles.map((p) => p.person)));
  const candidates = $derived(people.filter((m) => m.role === 'child' && !here.has(m.pubkey)));
  const making = $derived(familyHost.making);

  let problem = $state<MessageId | null>(null);
  const shown = $derived(whileHeld(problem, shell.finishingRestore));
  let needLock = $state<{ child: string; name: string } | null>(null);
  let busy = $state(false);

  async function start(child: string, name: string): Promise<void> {
    if (busy) return;
    busy = true;
    problem = null;
    try {
      const device = shell.device;
      if (device === null) return;
      const r = await familyHost.startChildProfile({ child, label: device.label, platform: device.platform });
      if (r.ok) needLock = null;
      else if (r.reason === 'needs-guardian-lock') needLock = { child, name };
      else problem = r.reason === 'unavailable' ? 'family.begin.generic' : beginProblem(r.reason);
    } catch { problem = 'family.begin.generic'; }
    finally { busy = false; }
  }
</script>

<section aria-labelledby="adddev-h">
  <h2 id="adddev-h">{t('settings.addToDevice.title')}</h2>
  <p class="help">{t('settings.addToDevice.help')}</p>
  {#if making !== null}
    <p class="notice">{t('family.profileMaking')}</p>
    <FlowStatus id={makeId(making)} />
  {:else if needLock !== null}
    <GuardianLockFirst
      name={needLock.name}
      oncancel={() => (needLock = null)}
      onset={async () => {
        const n = needLock;
        needLock = null;
        if (n) await untrack(() => start(n.child, n.name));
      }}
    />
  {:else if candidates.length === 0}
    <p>{t('settings.addToDevice.none')}</p>
  {:else}
    <ul class="plain rows">
      {#each candidates as m (m.pubkey)}
        <li>
          <span class="row-main" data-colour={m.colour}>
            <PersonCounter colour={m.colour} />
            <span class="row-name">{m.name}</span>
          </span>
          <button type="button" aria-disabled={busy} onclick={() => void start(m.pubkey, m.name)}>{t('settings.addToDevice.action', { name: m.name })}</button>
        </li>
      {/each}
    </ul>
  {/if}
  {#if shown}<p class="problem" role="alert">{t(shown)}</p>{/if}
</section>
