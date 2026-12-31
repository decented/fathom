<script lang="ts">
  import { onMount, tick } from 'svelte';
  import ConfirmDialog from '../log/ConfirmDialog.svelte';
  import { cryptoRng, systemClock } from '../../core';
  import { exportFileName } from '../../platform/browser/files';
  import { beginDeviceExport, type DeviceExport, type SavedFile } from '../device-files';
  import { fileProblem } from '../file-problem';
  import { dateIn } from '../../views';
  import { deviceClock } from '../plan/browser';
  import { shell } from '../shell/shell.svelte';
  import type { MessageId } from '../t';
  import { t } from '../t';
  import { APP_VERSION } from '../settings/about';
  import { afterSave, askedBefore, confirmSaved, type ExportView, keepAsked } from './export-made';
  import { exportProblem, keepsFileWhole, sizeParts } from './outcomes';

  // Export now (spec 05 §9, 15 §5; plan Task 20). The file is written a chunk at a time from the open profile, read back and checked before anyone is told it is saved, then saved
  // as `fathom-<date>.fathom` (a browser's download, or the save the app's dialog chose), and the time is noted for the reminder. A browser never says what became of a download, so there
  // the time is noted only once the person says the file is there. The export code is loaded when the button is pressed, not with the page.
  // Warn before an in-memory save based on this profile, then report the size of the verified file.
  let { onsaved }: { onsaved?: () => void } = $props();

  type View = { kind: 'idle' } | { kind: 'busy' } | { kind: 'warn'; bytes: number } | ExportView | { kind: 'problem'; why: MessageId };
  let view = $state.raw<View>({ kind: 'idle' });

  let exportButton = $state<HTMLButtonElement>();
  /** Notes the time of the export on show, for the profile it was made from. */
  let note: (at: number) => Promise<boolean> = () => Promise.resolve(false);

  const noteFor = (profileId: string, closed: () => boolean) => async (at: number): Promise<boolean> =>
    shell.db !== null && !closed() && await (await import('../../app/backup')).noteExported(shell.db, { nowSeconds: () => at }, profileId);
  /** Asks again about a download nobody has answered for: the person may have left this screen to look for the file. */
  async function askAgain(): Promise<void> {
    const { profile, session } = shell.snap, db = shell.db;
    if (!profile || !session || !db) return;
    const asked = await askedBefore(db, profile.id);
    if (!asked || view.kind !== 'idle' || shell.snap.profile?.id !== profile.id) return;
    note = noteFor(profile.id, () => session.closed);
    view = asked;
  }
  onMount(() => void askAgain());

  async function fileThere(): Promise<void> {
    const asked = view;
    if (asked.kind !== 'check') return;
    const next = await confirmSaved(asked, note);
    if (next.kind === 'saved' && shell.db && shell.snap.profile) await keepAsked(shell.db, shell.snap.profile.id, next);
    if (view !== asked) return;
    view = next;
    if (next.kind !== 'saved') return;
    onsaved?.();
    // The button pressed is gone: the focus goes to the one beside it.
    await tick();
    exportButton?.focus({ preventScroll: true });
    exportButton?.scrollIntoView({ behavior: 'instant', block: 'nearest' });
  }

  async function finishWarning(proceed: boolean): Promise<void> {
    if (view.kind !== 'warn') return;
    if (proceed) void exportNow(true);
    else { view = { kind: 'idle' }; await askAgain(); }
    await tick();
    exportButton?.focus({ preventScroll: true });
    // Escape can restore focus before the page settles, behind the phone navigation.
    exportButton?.scrollIntoView({ behavior: 'instant', block: 'nearest' });
  }

  const size = (bytes: number): string => {
    const p = sizeParts(bytes);
    return t(p.id, { n: p.n });
  };

  async function exportNow(confirmed: boolean): Promise<void> {
    const session = shell.snap.session;
    const profile = shell.snap.profile;
    if (view.kind === 'busy' || !session || !profile) return;
    // Spec 01 §4 "Resuming, in detail": a restored profile is not bound to the person until its recovery has finished, so a file made now would name an unbound device.
    if (shell.finishingRestore) {
      view = { kind: 'problem', why: 'backup.problem.finishing' };
      return;
    }
    view = { kind: 'busy' };
    try {
      const backup = await import('../../app/backup');
      if (!confirmed && keepsFileWhole(import.meta.env.VITE_FATHOM_TARGET)) {
        const own = await session.withHost((host) => backup.measureContents(host.store));
        if (own > backup.EXPORT_WARN_BYTES) {
          view = { kind: 'warn', bytes: own };
          return;
        }
      }
      let file: DeviceExport | null = null;
      const fileName = exportFileName(dateIn(deviceClock().nowSec, deviceClock().tz));
      let saved: SavedFile | null = null;
      let made: Awaited<ReturnType<typeof backup.makeExportTo>>;
      try {
        made = await session.withHost((host) => backup.makeExportTo(host, { clock: systemClock, rng: cryptoRng, app: `fathom ${APP_VERSION}` }, async () => (file = await beginDeviceExport(window, fileName))));
        if (!made.ok) {
          view = made.reason === 'cancelled' ? { kind: 'idle' } : { kind: 'problem', why: exportProblem(made.reason) };
          return;
        }
        saved = await (file as DeviceExport | null)!.finish();
        if (saved === null) { view = { kind: 'idle' }; return; }
      } finally {
        if (saved === null) await (file as DeviceExport | null)?.abort().catch(() => undefined);
      }
      note = noteFor(profile.id, () => session.closed);
      const next = await afterSave(saved, { bytes: made.bytes, large: made.large, damaged: made.written.damaged }, systemClock.nowSeconds(), note);
      if (shell.db) await keepAsked(shell.db, profile.id, next);
      view = next;
      if (view.kind === 'saved') onsaved?.();
    } catch (e) {
      console.error(e);
      view = { kind: 'problem', why: fileProblem(e, 'backup.problem.failed') };
    }
  }
</script>

<p>{t('backup.scope')}</p>
<p>{t(shell.snap.profile?.role === 'adult' ? 'solo.backupHelp' : 'backup.exportHelp')}</p>
{#if view.kind === 'warn'}
  <ConfirmDialog title={t('backup.largeTitle')} message={t('backup.largeWarn', { size: size(view.bytes) })}
    confirmLabel={t('backup.exportAnyway')} onconfirm={() => void finishWarning(true)} oncancel={() => void finishWarning(false)} />
{/if}
<div class="actions">
  <button type="button" class:primary={view.kind !== 'check'} bind:this={exportButton} aria-disabled={view.kind === 'busy'} onclick={() => void exportNow(false)}>
    {t('backup.exportNow')}
  </button>
</div>
<p role="status" class={view.kind === 'check' ? undefined : 'ok'}>
  {#if view.kind === 'busy'}
    {t('backup.exporting')}
  {:else if view.kind === 'check'}
    {t('backup.started', { name: view.name ?? '', size: size(view.bytes) })}
    {#if view.large}<span class="warn">{t('backup.savedLarge')}</span>{/if}
  {:else if view.kind === 'saved'}
    {#if view.name !== null}
      {t('backup.saved', { name: view.name, size: size(view.bytes) })}
    {:else}
      {t('backup.savedWithoutName', { size: size(view.bytes) })}
    {/if}
    {#if view.large}<span class="warn">{t('backup.savedLarge')}</span>{/if}
  {/if}
</p>
{#if view.kind === 'check'}
  <div class="actions">
    <button type="button" class="primary" onclick={() => void fileThere()}>{t('backup.fileThere')}</button>
  </div>
{/if}
{#if view.kind === 'saved' && !view.noted || view.kind === 'check' && view.failed}
  <p class="warn" role="status">{t('backup.reminderNotUpdated')}</p>
{/if}
{#if (view.kind === 'saved' || view.kind === 'check') && view.damaged > 0}
  <p class="problem" role="alert">{t('backup.savedDamaged', { count: view.damaged })}</p>
{/if}
{#if view.kind === 'problem'}
  <p class="problem" role="alert">{t(view.why)}</p>
{/if}
