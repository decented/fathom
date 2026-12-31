<script lang="ts">
  import PersonCounter from '../PersonCounter.svelte';
  import { tick } from 'svelte';
  import { isChildsProfile, unlistedChildProfile } from '../../app/child-profile';
  import { notInFamily } from '../profile/openable-profiles';
  import { liveSnapshot } from '../log/live.svelte';
  import type { MessageId } from '../t';
  import { t } from '../t';
  import { shell } from '../shell/shell.svelte';
  import { allowChildLockChange, childMayChangeLock } from './child-lock';
  import { beginProblem, whileHeld } from './flow-errors';
  import { familyHost, removeId } from './family-host.svelte';
  import FlowStatus from './FlowStatus.svelte';
  import LockForm from './LockForm.svelte';
  import { focusOnMount, focusWhen } from '../setup/focus';

  // The profiles on this device (spec 15 §3): who has one and whether it has a lock. A guardian resets a child's forgotten PIN here, or puts the child's profile
  // back to no lock, with the key it keeps for each child (spec 15 §3-§4; child-profile.ts `resetChildPin`).
  const profiles = $derived(shell.snap.profiles.filter((p) => !shell.snap.unfinished.some((u) => u.profileId === p.id)));
  const me = $derived(shell.snap.profile);
  const guardian = $derived(me?.role === 'guardian');
  // The profiles the family doesn't have (01 §5). Only a guardian's copy of the family can tell that it has come to know the profile after all; for a child the mark alone counts.
  const live = liveSnapshot();
  const left = $derived(new Set(profiles.filter((p) => (guardian && live.value !== null ? p.familyId === me?.familyId && unlistedChildProfile(live.value, p) : notInFamily(p))).map((p) => p.id)));

  /** The child has another profile here that counts: that one stays, and setting this one up again makes none in its place. */
  const another = (p: (typeof profiles)[number]): boolean => live.value !== null && profiles.some((q) => q.id !== p.id && q.person === p.person && isChildsProfile(live.value!, q));

  // Which children a guardian has let change their own lock (spec 15 §3), read from the device settings; null until read, so the switch waits.
  let allowed = $state<Record<string, boolean> | null>(null);
  let allowNote = $state<{ kind: 'on' | 'off' | 'error'; name: string } | null>(null);
  const childIds = $derived(profiles.filter((p) => p.role === 'child').map((p) => p.id).join(','));
  $effect(() => {
    const ids = childIds === '' ? [] : childIds.split(',');
    const db = shell.db;
    if (!guardian || !db) return;
    let alive = true;
    Promise.all(ids.map(async (id) => [id, await childMayChangeLock(db, id)] as const)).then(
      (pairs) => {
        if (alive) allowed = Object.fromEntries(pairs);
      },
      () => undefined,
    );
    return () => {
      alive = false;
    };
  });

  async function allow(id: string, name: string, on: boolean): Promise<void> {
    const db = shell.db;
    allowNote = null;
    if (!db) return;
    try {
      await allowChildLockChange(db, id, on);
      allowed = { ...(allowed ?? {}), [id]: on };
      allowNote = { kind: on ? 'on' : 'off', name };
    } catch {
      allowNote = { kind: 'error', name };
    }
  }

  let resetting = $state<string | null>(null);
  // Whose form was cancelled: the button that opened it takes the focus back.
  let resetCancelled = $state<string | null>(null);
  let keepCancelled = $state<string | null>(null);
  let done = $state<MessageId | null>(null);
  let problem = $state<MessageId | null>(null);
  let status = $state<HTMLElement>();

  // A child profile whose key this guardian's profile does not hold, or that will not open with the key it holds (spec 15 §3): why, "Keep {name}'s key" where the child's PIN is known, and "Set up {name}'s profile again".
  let keeping = $state<string | null>(null);
  let keepPin = $state('');
  let keepNote = $state<{ id: string; message: MessageId } | null>(null);
  let confirmAgain = $state<string | null>(null);
  /** What the set-up-again of `confirmAgain` will lose, once counted (the first warning gives the true count, spec 15 §3). */
  let againLoss = $state<{ lost: number; linked: boolean; removed: boolean; drafts: number } | null>(null);
  let againProblem = $state<MessageId | null>(null);
  const againShown = $derived(whileHeld(againProblem, shell.finishingRestore));

  async function keep(id: string, noLock: boolean): Promise<void> {
    const pin = keepPin;
    keepPin = '';
    const r = await familyHost.keepChildKey(id, noLock ? null : pin);
    if (r === 'done') {
      keepCancelled = null;
      keeping = null;
      keepNote = { id, message: 'family.unkept.kept' };
    } else keepNote = { id, message: r === 'wrong-pin' ? 'family.unkept.wrong' : r === 'key-lost' ? 'family.unkept.lost' : 'family.unkept.generic' };
  }

  async function askAgain(id: string): Promise<void> {
    confirmAgain = id;
    againProblem = null;
    againLoss = null;
    const r = await familyHost.setUpAgainLoss(id);
    if (confirmAgain !== id) return; // cancelled meanwhile
    if (r.ok) againLoss = { lost: r.lost, linked: r.linked, removed: r.removed, drafts: r.drafts };
    else {
      confirmAgain = null;
      againProblem = 'family.begin.generic';
    }
  }

  async function again(id: string): Promise<void> {
    againProblem = null;
    const r = await familyHost.setUpAgain(id);
    confirmAgain = null;
    if (!r.ok) againProblem = r.reason === 'unavailable' ? 'family.begin.generic' : beginProblem(r.reason);
  }

  const LOCK_WORD = { none: 'lock.state.short.none', pin: 'lock.state.short.pin', passphrase: 'lock.state.short.passphrase' } as const satisfies Record<string, MessageId>;
  const REASONS: Record<string, MessageId> = {
    weak: 'lock.form.weakPin',
    busy: 'lock.form.busy',
    'wrong-key': 'family.reset.wrongKey',
    'key-lost': 'family.unkept.lost',
    'no-escrow': 'family.reset.noEscrow',
  };

  async function reset(id: string, next: { secret: string; kind: 'pin' | 'passphrase' } | null): Promise<MessageId | null> {
    let r: Awaited<ReturnType<typeof familyHost.resetPin>>;
    try {
      r = await familyHost.resetPin(id, next);
    } catch {
      return 'family.reset.generic';
    }
    if (!r.ok) return REASONS[r.reason] ?? 'family.reset.generic';
    resetCancelled = null;
    resetting = null;
    done = next === null ? 'family.reset.offDone' : 'family.reset.done';
    await tick();
    status?.focus();
    return null;
  }
</script>

<section aria-labelledby="profiles-h">
  <h2 id="profiles-h">{t('settings.profiles.title')}</h2>
  <p class="help">{t('settings.profiles.help')}</p>
  <p role="status" class="ok" tabindex="-1" bind:this={status}>{done ? t(done) : ''}</p>
  <p role="status" class="ok">
    {#if allowNote?.kind === 'on'}{t('settings.profiles.childLockSelfOn', { name: allowNote.name })}{:else if allowNote?.kind === 'off'}{t('settings.profiles.childLockSelfOff', { name: allowNote.name })}{:else if allowNote?.kind === 'error'}{t('settings.profiles.childLockSelfError')}{/if}
  </p>
  <ul class="plain rows">
    {#each profiles as p (p.id)}
      <li>
        <span class="row-main" data-colour={p.colour}>
          <PersonCounter colour={p.colour} />
          <span class="row-name">{p.name}{#if p.id === me?.id}<span class="row-meta you">{t('settings.profiles.you')}</span>{/if}</span>
        </span>
        <span class="row-meta">{t(LOCK_WORD[p.lock])}</span>
        {#if left.has(p.id)}<p class="help row-note">{t('profile.leftNote', { child: p.name })}</p>{/if}
        {#if guardian && p.role === 'child' && familyHost.childKey(p.id).status}
          <FlowStatus id={removeId(p.id)} />
        {/if}
        {#if guardian && p.role === 'child' && familyHost.childKey(p.id).options}
          <p class="help row-note">{t('family.unkept.why', { name: p.name })}</p>
          {#if another(p)}<p class="help row-note">{t('family.setUpAgain.otherStays', { name: p.name })}</p>{/if}
          {#if keepNote?.id === p.id}<p role="status" class={keepNote.message === 'family.unkept.kept' ? 'ok' : 'problem'}>{t(keepNote.message, { name: p.name })}</p>{/if}
          <div class="row-actions">
            {#if keeping === p.id}
              <form
                onsubmit={(e) => {
                  e.preventDefault();
                  void keep(p.id, p.lock === 'none');
                }}
              >
                {#if p.lock !== 'none'}
                  <div class="field">
                    <label for="keep-{p.id}">{p.lock === 'passphrase' ? t('lock.passphrase') : t('lock.pin')}</label>
                    <input id="keep-{p.id}" type="password" bind:value={keepPin} autocomplete="off" inputmode={p.lock === 'passphrase' ? 'text' : 'numeric'} use:focusOnMount />
                  </div>
                {/if}
                <div class="actions">
                  <button type="submit" class="primary" use:focusWhen={p.lock === 'none'}>{t('family.unkept.keep', { name: p.name })}</button>
                  <button type="button" onclick={() => ((keepCancelled = p.id), (keeping = null), (keepPin = ''))}>{t('common.cancel')}</button>
                </div>
              </form>
            {:else}
              <button type="button" use:focusWhen={keepCancelled === p.id} onclick={() => ((resetCancelled = null), (keepCancelled = null), (keeping = p.id), (keepNote = null))}>{t('family.unkept.keep', { name: p.name })}</button>
            {/if}
            {#if confirmAgain === p.id}
              {#if againLoss === null}
                <p class="status" role="status">{t('common.loading')}</p>
              {:else}
                <p class="warn">
                  {#if againLoss.lost === 0}{t(againLoss.drafts === 0 ? 'family.setUpAgain.warningNone' : 'family.setUpAgain.warningKept', { name: p.name })}{:else if againLoss.removed}{t('family.setUpAgain.warningRemoved', { name: p.name, count: String(againLoss.lost) })}{:else if againLoss.linked}{t('family.setUpAgain.warningLinked', { name: p.name, count: String(againLoss.lost) })}{:else}{t('family.setUpAgain.warningUnlinked', { name: p.name, count: String(againLoss.lost) })}{/if}
                </p>
                {#if againLoss.drafts > 0}<p class="warn">{t('family.confirm.removeDraftsSealed', { name: p.name, count: String(againLoss.drafts) })}</p>{/if}
                <button type="button" class="danger" onclick={() => void again(p.id)}>{t('family.setUpAgain.confirm')}</button>
              {/if}
              <button type="button" onclick={() => (confirmAgain = null)}>{t('common.cancel')}</button>
            {:else}
              <button type="button" class="danger" onclick={() => void askAgain(p.id)}>{t('family.setUpAgain.action', { name: p.name })}</button>
            {/if}
          </div>
          {#if againShown}<p class="problem" role="alert">{t(againShown)}</p>{/if}
        {/if}
        {#if guardian && p.role === 'child'}
          <div class="row-actions">
            {#if resetting === p.id}
              <div class="reset">
                <LockForm mode="reset" idPrefix="reset-{p.id}" submit={(v) => reset(p.id, { secret: v.next, kind: v.kind })} oncancel={() => ((resetCancelled = p.id), (resetting = null))} label={t('family.reset.action')} />
              </div>
            {:else}
              <button type="button" use:focusWhen={resetCancelled === p.id} onclick={() => ((resetCancelled = null), (keepCancelled = null), (resetting = p.id), (done = null), (problem = null))}>{t('family.reset.open', { name: p.name })}</button>
              {#if p.lock !== 'none'}
                <button
                  type="button"
                  onclick={async () => {
                    problem = await reset(p.id, null);
                  }}
                >
                  {t('family.reset.off', { name: p.name })}
                </button>
              {/if}
            {/if}
          </div>
          <label class="choice">
            <input type="checkbox" checked={allowed?.[p.id] === true} disabled={allowed === null} onchange={(e) => void allow(p.id, p.name, e.currentTarget.checked)} />
            <span><span class="choice-name">{t('settings.profiles.childLockSelf', { name: p.name })}</span><span class="choice-sample">{t('settings.profiles.childLockSelfHelp', { name: p.name })}</span></span>
          </label>
        {/if}
      </li>
    {/each}
  </ul>
  {#if problem}<p class="problem" role="alert">{t(problem)}</p>{/if}
</section>

<style>
  .you {
    margin-inline-start: 0.375rem;
  }
</style>
