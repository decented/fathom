<script lang="ts">
  import type { ReadingNow } from '../../app/confirm';
  import { getLocale } from '../../paraglide/runtime.js';
  import { t } from '../t';
  import { hiddenWords } from './removal-words';
  import { serverText } from './sync-status';

  // The one part of a removal's question that changes while the question is open (02 §4 "Read before the cut"): whether what the device wrote is read yet. A screen reader hears each change once.
  // It is the last thing above the presses, and room is kept for the longest it can become: nothing above it and no press moves, and what is left over is only space before the presses.
  let { how, relays = [], family = [], waits = true, count, since, solo = false, device }: { how: ReadingNow['how']; /** Those that gave nothing. */ relays?: readonly string[]; /** Every relay of the family. */ family?: readonly string[];
    /** Whether a no means "Wait". */ waits?: boolean; /** Null where the question names the number itself. */ count: number | null; /** When the last batch of the device was made, in seconds; nothing where it has none. */ since?: number | undefined; solo?: boolean; device: string } = $props();
  /** A day as long as any: the room kept for the line that names one. */
  const LONG_DAY = Date.UTC(2000, 8, 30, 12) / 1000;
  /** The longest list of relays that could turn out to have given nothing: one at least was read. */
  const most = $derived([...family].sort((a, b) => b.length - a.length).slice(0, -1));
  const silent = (names: readonly string[]): string => {
    const list = new Intl.ListFormat(getLocale(), { style: 'long', type: 'conjunction' }).format(names.map(serverText));
    if (names.length > 1) return device === '' ? t('devices.confirm.silentManyIt', { relays: list }) : t('devices.confirm.silentMany', { relays: list, device });
    return device === '' ? t('devices.confirm.silentIt', { relay: list }) : t('devices.confirm.silent', { relay: list, device });
  };
</script>

{#snippet lines(at: ReadingNow['how'], names: readonly string[], cut: number, day: number | undefined)}
  {#if at === 'reading'}<p class="warn">{device === '' ? t('devices.confirm.readingIt') : t('devices.confirm.reading', { device })}</p>{/if}
  {#if at === 'short'}<p class="warn">{device === '' ? t('devices.confirm.unreadIt') : t('devices.confirm.unread', { device })}</p>{/if}
  {#if at === 'silent'}<p class="warn">{silent(names)}</p>{/if}
  {#if cut > 0}<p class="warn">{hiddenWords(cut, day, solo)}</p>{/if}
  {#if at === 'read' && cut === 0}<p>{t(device === '' ? 'devices.confirm.readAll' : 'devices.confirm.readAllOwn')}</p>{/if}
{/snippet}

{#if waits}<p>{device === '' ? t('devices.confirm.ifWaitIt') : t('devices.confirm.ifWait', { device })}</p>{/if}
<div class="stack">
  <div role="status">{@render lines(how, relays, count ?? 0, since)}</div>
  <div class="room" aria-hidden="true">{@render lines('reading', [], count === null ? 0 : Math.max(count, 10), LONG_DAY)}</div>
  <div class="room" aria-hidden="true">{@render lines('short', [], count === null ? 0 : Math.max(count, 10), LONG_DAY)}</div>
  {#if most.length > 0}<div class="room" aria-hidden="true">{@render lines('silent', most, count === null ? 0 : Math.max(count, 10), LONG_DAY)}</div>{/if}
</div>

<style>
  .stack {
    display: grid;
  }
  .stack > div {
    grid-area: 1 / 1;
    min-width: 0;
  }
  .room {
    visibility: hidden;
  }
  p {
    margin: 0 0 0.75rem;
    overflow-wrap: anywhere;
  }
  .warn {
    padding: 0.5rem 0.75rem;
    border-radius: var(--radius);
    background: var(--warn-bg);
    color: var(--warn-text);
  }
</style>
