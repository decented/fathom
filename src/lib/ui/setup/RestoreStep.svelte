<script lang="ts">
  import type { AnchorChoice, Apart, BackupShown, RestoreOutcome, RestoreProgressInfo } from '../../app/backup';
  import { dateIn } from '../../views';
  import { longDate } from '../log/format';
  import { deviceClock } from '../plan/browser';
  import { pickedSource, type PickedFile } from '../../platform/browser/files';
  import { pickDeviceExport } from '../device-files';
  import { restoreProblem, type RestoreFailure, sizeParts, stopsForGood } from '../backup/outcomes';
  import { forgottenLockHref } from '../shell/nav';
  import { t } from '../t';
  import type { MessageId } from '../t';
  import { shell } from '../shell/shell.svelte';
  import { signerWords } from '../signer-words';
  import { focusOnMount } from './focus';
  import { setupFlow } from './flow.svelte';
  import RemoveSetup from './RemoveSetup.svelte';
  import { stepHref } from './steps';

  // "Restore from a file" (spec 15 §2, 05 §9; plan Task 20), and the way on for a person who said they have used Fathom before: pick the file, then Fathom opens it once with the
  // person's Signet, shows the managing guardian it names unless that is the person, restores while showing progress, and recovers (closing batch, removal of the old key,
  // self-binding) in the background once the profile opens. After a reload an unfinished import needs the same file. A committed import only needs to finish setup.
  // The restore code is loaded when the button is pressed, never with the page. Connecting to the family's relays needs sync (M4).
  const focus = $derived(setupFlow.focused(shell.snap));
  const focusId = $derived(focus?.profileId ?? null);
  // A profile whose re-key is under way is continued on the re-key screen; a file is never restored into it (plan Task 20).
  const rekey = $derived(focusId === null ? undefined : shell.snap.rekeys.find((r) => r.profileId === focusId));
  const otherStep = $derived(focus !== null && rekey === undefined && focus.next !== 'restore');

  let removing = $state(false);
  // Remove is offered exactly when `removeSetup` would go ahead (spec 01 §4 "Resuming, in detail": until a restore has brought family data in).
  let removable = $state(false);
  $effect(() => {
    const id = focusId;
    removable = false;
    if (id === null) return;
    let live = true;
    // A lookup that fails offers Remove: `removeSetup` still decides (review R8-11).
    void shell.canRemoveSetup(id).then(
      (ok) => {
        if (live) removable = ok;
      },
      () => {
        if (live) removable = true;
      },
    );
    return () => {
      live = false;
    };
  });

  type SavedRestorePhase = 'none' | 'importing' | 'imported';
  let savedPhase = $state<SavedRestorePhase>('none');

  async function readSavedPhase(id: string): Promise<SavedRestorePhase> {
    const row = await shell.db?.profile(id);
    const restore = row?.setup?.['restore'];
    if (restore === undefined) return 'none';
    return restore !== null && typeof restore === 'object' && 'phase' in restore && restore.phase === 'imported'
      ? 'imported' : 'importing';
  }

  $effect(() => {
    const id = focusId;
    savedPhase = 'none';
    if (id === null) return;
    let live = true;
    void readSavedPhase(id).then(
      phase => { if (live) savedPhase = phase; },
      () => { if (live) problem = 'setup.restore.problem.generic'; },
    );
    return () => {
      live = false;
    };
  });

  let picked = $state.raw<PickedFile | null>(null);
  let busy = $state(false);
  let picking = $state(false);
  let done = $state(false);
  let leftOut = $state<number | null>(null);
  let problem = $state<MessageId | null>(null);
  let failure = $state.raw<RestoreFailure | null>(null);
  let progress = $state.raw<RestoreProgressInfo | null>(null);
  let shownBackup = $state.raw<{ shown: BackupShown; answer(yes: boolean): void } | null>(null);
  let anchor = $state.raw<{ choice: AnchorChoice; answer(yes: boolean): void } | null>(null);
  let apart = $state.raw<{ of: Apart; answer(yes: boolean): void } | null>(null);
  let giveUp = $state<'asking' | null>(null);
  // A restore that stopped for good (spec 01 §4 "Resuming, in detail": another live device, a file that cannot be opened, a family that does not match; also a record that does not name the
  // person, no trusted record, and root locks that will not open) can be given up while the person has authored nothing. Offered when Remove is not (family data is in already).
  const stoppedForGood = $derived(failure !== null && stopsForGood(failure));
  const controller = new AbortController();
  $effect(() => () => {
    controller.abort();
    picked?.close?.();
  });

  const size = (bytes: number): string => {
    const p = sizeParts(bytes);
    return t(p.id, { n: p.n });
  };

  async function pick(): Promise<void> {
    if (busy || picking) return;
    picking = true;
    const id = focusId;
    try {
      // Open straight from the press; a browser requires this. The screen's
      // signal also retires a native file that arrives after teardown.
      const file = await pickDeviceExport(window, controller.signal);
      if (file !== null) {
        if (controller.signal.aborted || focusId !== id) { file.close?.(); return; }
        picked?.close?.();
        picked = file;
        problem = null;
        failure = null;
      }
    } catch {
      if (!controller.signal.aborted && focusId === id) problem = 'setup.restore.readFailed';
    } finally {
      picking = false;
    }
  }

  /** How old the backup is, before anything of it is stored (spec 05 §9). */
  function confirmBackup(shown: BackupShown, signal: AbortSignal): Promise<boolean> {
    return new Promise((resolve) => {
      const settle = (yes: boolean): void => {
        signal.removeEventListener('abort', onAbort);
        shownBackup = null;
        resolve(yes);
      };
      const onAbort = (): void => settle(false);
      signal.addEventListener('abort', onAbort, { once: true });
      shownBackup = { shown, answer: settle };
    });
  }

  /** Sync is off and there is another adult: who no longer sees what, before anything is stored (spec 02 §2). */
  function confirmApart(of: Apart, signal: AbortSignal): Promise<boolean> {
    return new Promise((resolve) => {
      const settle = (yes: boolean): void => {
        signal.removeEventListener('abort', onAbort);
        apart = null;
        resolve(yes);
      };
      const onAbort = (): void => settle(false);
      signal.addEventListener('abort', onAbort, { once: true });
      apart = { of, answer: settle };
    });
  }

  function confirmAnchor(choice: AnchorChoice, signal: AbortSignal): Promise<boolean> {
    return new Promise((resolve) => {
      const settle = (yes: boolean): void => {
        signal.removeEventListener('abort', onAbort);
        anchor = null;
        resolve(yes);
      };
      const onAbort = (): void => settle(false);
      signal.addEventListener('abort', onAbort, { once: true });
      anchor = { choice, answer: settle };
    });
  }

  async function restoreNow(): Promise<void> {
    return shell.ordinary(async ordinarySignal => {
      const file = picked;
      const id = focusId;
      const ports = shell.restorePorts();
      const imported = savedPhase === 'imported';
      if (busy || picking || (!imported && file === null) || id === null || ports === null) return;
      busy = true;
      problem = null;
      failure = null;
      progress = null;
      try {
        // The import marker is written after the last store write. The core
        // validates it again and skips file reads when only setup remains.
        const source = imported || file === null ? new Uint8Array() : pickedSource(file);
        if (!(source instanceof Uint8Array)) {
          try {
            await source.read(0, Math.min(source.size, 1));
          } catch {
            problem = 'setup.restore.readFailed';
            return;
          }
        }
        if (ordinarySignal.aborted || controller.signal.aborted) return;
        const { restoreFromFile } = await import('../../app/backup');
        const out: RestoreOutcome = await restoreFromFile({ id }, source, ports, {
          confirmBackup,
          confirmApart,
          confirmAnchor,
          onProgress: (p) => (progress = p),
          signal: AbortSignal.any([ordinarySignal, controller.signal]),
          ...(shell.device ? { deviceLabel: shell.device.label, platform: shell.device.platform } : {}),
        });
        if (out.ok) {
          done = true;
          // spec 05 §9: told how many couldn't be restored, before the shell moves on.
          if (out.damaged > 0) leftOut = out.damaged;
          else await openRestored();
          return;
        }
        failure = out;
        problem = restoreProblem(out);
        await shell.refreshSetups();
        const phase = await readSavedPhase(id);
        if (focusId === id) savedPhase = phase;
        removable = await shell.canRemoveSetup(id); // a restore that brought family data in before it stopped can no longer be removed
      } catch (e) {
        console.error(e);
        problem = 'setup.restore.problem.generic';
      } finally {
        busy = false;
        progress = null;
      }
    });
  }

  /** The profile is a finished one now: the shell opens it (its recovery runs there, in the background, until it is ok). */
  async function openRestored(): Promise<void> {
    setupFlow.reset();
    await shell.reload();
    shell.navigate('/', { replaceState: true });
  }

  async function giveUpNow(): Promise<void> {
    return shell.ordinary(async () => {
      const id = focusId;
      const ports = shell.restorePorts();
      if (busy || id === null || ports === null) return;
      busy = true;
      try {
        const { abandonRestore } = await import('../../app/backup');
        const r = await abandonRestore(ports, id);
        if (r.ok) {
          setupFlow.reset();
          await shell.rememberDisconnect(r.disconnect?.shortNpub ?? null);
          await shell.reload();
          shell.navigate('/', { replaceState: true });
        } else {
          giveUp = null;
          problem = r.reason === 'open-elsewhere' ? 'setup.restore.problem.openElsewhere' : 'setup.restore.giveUpRefused';
        }
      } catch (e) {
        // The code could not load, or the profile could not be read: said, not left unhandled.
        console.error(e);
        giveUp = null;
        problem = 'setup.restore.problem.generic';
      } finally {
        busy = false;
      }
    });
  }
</script>

<svelte:head>
  <title>{t('setup.restore.title')}</title>
</svelte:head>

<main class="setup-page">
  {#if removing && focus}
    <RemoveSetup profileId={focus.profileId} ondone={() => shell.navigate('/', { replaceState: true })} onkeep={() => (removing = false)} />
  {:else}
    <h1 tabindex="-1" use:focusOnMount>{t('setup.restore.title')}</h1>
    <!-- A finished set-up leaves the unfinished list before the page changes: with nothing in focus, this screen has just restored, not "not signed in yet". -->
    {#if focus === null && done && leftOut === null}
      <p class="status" role="status">{t('setup.restore.done')}</p>
    {:else if focus === null && !done}
      <p class="lede">{t('setup.restore.signInFirst')}</p>
      <div class="actions">
        <a class="button primary" href="/setup/sign-in?from=restore">{t('setup.restore.signIn')}</a>
        <a class="button" href="/setup">{t('common.back')}</a>
      </div>
    {:else if rekey}
      <p>{t('setup.restore.rekey')}</p>
      <div class="actions">
        <a class="button primary" href={forgottenLockHref(rekey.oldId)}>{t('setup.restore.rekeyContinue')}</a>
      </div>
    {:else if otherStep && focus}
      <p>{t('setup.restore.otherSetup')}</p>
      <div class="actions">
        <a class="button primary" href={stepHref(focus.next)}>{t('setup.restore.otherContinue')}</a>
      </div>
    {:else}
      <p class="lede">{t('setup.restore.intro')}</p>
      {#if savedPhase === 'imported'}
        <p class="notice">{t('setup.restore.importedNote')}</p>
      {:else if savedPhase === 'importing'}
        <p class="notice">{t('setup.restore.resumeNote')}</p>
      {/if}

      {#if shownBackup}
        <section aria-labelledby="backup-date-title" class="notice">
          <h2 id="backup-date-title">{t('setup.restore.dateTitle')}</h2>
          <p>{shownBackup.shown.at === null ? t('setup.restore.dateUnknown') : t(shownBackup.shown.from === 'file' ? 'setup.restore.dateFile' : 'setup.restore.dateNewest', { date: longDate(dateIn(shownBackup.shown.at, deviceClock().tz)) })}</p>
          <p>{t(shownBackup.shown.deviceOnly ? 'setup.restore.dateDeviceOnly' : 'setup.restore.dateAfter')}</p>
          <div class="actions">
            <button type="button" class="primary" onclick={() => shownBackup?.answer(true)}>{t('setup.restore.dateYes')}</button>
            <button type="button" onclick={() => shownBackup?.answer(false)}>{t('setup.restore.dateNo')}</button>
          </div>
        </section>
      {:else if apart}
        {@const names = apart.of.names.join(', ')}
        <section aria-labelledby="apart-title" class="notice">
          <h2 id="apart-title">{t('restore.apart.title')}</h2>
          <p>{t(apart.of.managing ? 'restore.apart.managing' : 'restore.apart.other', { names })}</p>
          <p>{t('restore.apart.back', { names })}</p>
          <div class="actions">
            <button type="button" class="primary" onclick={() => apart?.answer(false)}>{t('setup.restore.dateNo')}</button>
            <button type="button" onclick={() => apart?.answer(true)}>{t('restore.apart.yes')}</button>
          </div>
        </section>
      {:else if anchor}
        <section aria-labelledby="anchor-title" class="notice">
          <h2 id="anchor-title">{t('setup.restore.anchorTitle')}</h2>
          <p>
            {anchor.choice.name !== null
              ? t('setup.restore.anchorBody', { name: anchor.choice.name, npub: anchor.choice.shortNpub })
              : t('setup.restore.anchorUnnamed', { npub: anchor.choice.shortNpub })}
          </p>
          <div class="actions">
            <button type="button" class="primary" onclick={() => anchor?.answer(true)}>{t('setup.restore.anchorYes')}</button>
            <button type="button" onclick={() => anchor?.answer(false)}>{t('setup.restore.anchorNo')}</button>
          </div>
        </section>
      {:else if leftOut !== null}
        <p class="problem" role="alert">{t('setup.restore.damaged', { count: leftOut })}</p>
        <div class="actions">
          <button type="button" class="primary" onclick={() => void shell.ordinary(openRestored)}>{t('common.continue')}</button>
        </div>
      {:else if savedPhase === 'imported'}
        <div class="actions">
          <button type="button" class="primary" aria-disabled={busy} onclick={() => !busy && void restoreNow()}>{t('setup.restore.finish')}</button>
        </div>
      {:else}
        <div class="actions">
          <button type="button" aria-disabled={busy || picking} onclick={() => void pick()}>{picked ? t('setup.restore.change') : t('setup.restore.pick')}</button>
          <button type="button" class="primary" aria-disabled={busy || picking || picked === null} onclick={() => !busy && !picking && picked !== null && void restoreNow()}>{t('setup.restore.start')}</button>
        </div>
      {/if}
      {#if picked && savedPhase !== 'imported'}
        <p>{t('setup.restore.picked', { name: picked.name, size: size(picked.size) })}</p>
      {/if}

      <div class="status" role="status">
        {#if done}
          {t('setup.restore.done')}
        {:else if progress}
          {#if progress.phase === 'opening'}
            {t('setup.restore.phase.opening')}
          {:else if progress.phase === 'importing'}
            {t('setup.restore.phase.importing', { total: progress.total, blobs: progress.blobs })}
            {#if progress.remainingLocks !== null && progress.remainingLocks > 0}{t('setup.restore.phase.locks', { n: progress.remainingLocks })}{/if}
          {:else}
            {t('setup.restore.phase.finishing')}
          {/if}
        {/if}
      </div>
      {#if problem}
        <p class="problem" role="alert">{t(signerWords(problem, shell.snap.sessionState?.signerLink === 'nip55'))}</p>
      {/if}

      {#if stoppedForGood && !removable && !busy}
        {#if giveUp === 'asking'}
          <section aria-labelledby="giveup-title" class="notice">
            <h2 id="giveup-title">{t('setup.restore.giveUp')}</h2>
            <p>{t('setup.restore.giveUpBody')}</p>
            <div class="actions">
              <button type="button" class="primary" onclick={() => void giveUpNow()}>{t('setup.restore.giveUpConfirm')}</button>
              <button type="button" onclick={() => (giveUp = null)}>{t('setup.remove.keep')}</button>
            </div>
          </section>
        {:else}
          <div class="actions">
            <button type="button" onclick={() => (giveUp = 'asking')}>{t('setup.restore.giveUp')}</button>
          </div>
        {/if}
      {/if}

      <div class="actions">
        <a class="button" href="/setup">{t('common.back')}</a>
        {#if removable}
          <button type="button" onclick={() => (removing = true)}>{t('setup.remove.action')}</button>
        {/if}
      </div>
    {/if}
  {/if}
</main>
