<script lang="ts">
  import { tick } from 'svelte';
  import ConfirmDialog from '../log/ConfirmDialog.svelte';
  import { cryptoRng, systemClock } from '../../core';
  import { exportFileName } from '../../platform/browser/files';
  import { beginDeviceExport, type DeviceExport, type SavedFile } from '../device-files';
  import { dateIn } from '../../views';
  import { deviceClock } from '../plan/browser';
  import { shell } from '../shell/shell.svelte';
  import type { MessageId } from '../t';
  import { t } from '../t';
  import { APP_VERSION } from '../settings/about';
  import { exportProblem, keepsFileWhole, sizeParts } from './outcomes';

  // Export now (spec 05 §9, 15 §5; plan Task 20). The file is written a chunk at a time from the open profile, read back and checked before anyone is told it is saved, then saved
  // as `fathom-<date>.fathom` (a browser's download, or the save the app's dialog chose), and the time is noted for the reminder. The export code is loaded when the button is pressed, not with the page.
  // Warn before an in-memory save based on this profile, then report the size of the verified file.
  let { onsaved }: { onsaved?: () => void } = $props();

  type View = { kind: 'idle' } | { kind: 'busy' } | { kind: 'warn'; bytes: number } | { kind: 'saved'; name: string | null; bytes: number; large: boolean; damaged: number; noted: boolean } | { kind: 'problem'; why: MessageId };
  let view = $state.raw<View>({ kind: 'idle' });

  let exportButton = $state<HTMLButtonElement>();

  async function finishWarning(proceed: boolean): Promise<void> {
    if (view.kind !== 'warn') return;
    if (proceed) void exportNow(true);
    else view = { kind: 'idle' };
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
      const noted = shell.db !== null && !session.closed && await backup.noteExported(shell.db, systemClock, profile.id);
      view = { kind: 'saved', noted, name: saved.name, bytes: made.bytes, large: made.large, damaged: made.written.damaged };
      onsaved?.();
    } catch (e) {
      console.error(e);
      view = { kind: 'problem', why: 'backup.problem.failed' };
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
  <button type="button" class="primary" bind:this={exportButton} aria-disabled={view.kind === 'busy'} onclick={() => void exportNow(false)}>
    {t('backup.exportNow')}
  </button>
</div>
<p role="status" class="ok">
  {#if view.kind === 'busy'}
    {t('backup.exporting')}
  {:else if view.kind === 'saved'}
    {#if view.name !== null}
      {t('backup.saved', { name: view.name, size: size(view.bytes) })}
    {:else}
      {t('backup.savedWithoutName', { size: size(view.bytes) })}
    {/if}
    {#if view.large}<span class="warn">{t('backup.savedLarge')}</span>{/if}
  {/if}
</p>
{#if view.kind === 'saved' && !view.noted}
  <p class="warn" role="status">{t('backup.reminderNotUpdated')}</p>
{/if}
{#if view.kind === 'saved' && view.damaged > 0}
  <p class="problem" role="alert">{t('backup.savedDamaged', { count: view.damaged })}</p>
{/if}
{#if view.kind === 'problem'}
  <p class="problem" role="alert">{t(view.why)}</p>
{/if}
