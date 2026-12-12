import { createSessionOutboxLifecycle } from '../../../src/lib/app/session-outbox-lifecycle';
import { META } from '../../../src/lib/core/store/store';
import { createBrowserSyncPool } from '../../../src/lib/platform/browser/sync-transport';
import { createSavedUploadCoreFixture } from './sync-upload';

/** Test-only same-realm Core/owner/native Worker composition. Store is in memory.
 * The public view exposes observations and lifecycle commands, never authority. */
export async function createSessionOwnerUploadFixture(endpoint: string) {
  const saved = await createSavedUploadCoreFixture(endpoint);
  const errors: string[] = [], before = await saved.store.meta(META.counter);
  // One pool for the fixture, as the Runtime keeps one per epoch.
  const pool = createBrowserSyncPool();
  const owner = createSessionOutboxLifecycle({
    core: saved.core, current: () => saved.core, clock: saved.clock,
    timers: { schedule(ms, fn) { const timer = window.setTimeout(fn, ms); return () => window.clearTimeout(timer); } },
    env: {
      online: () => navigator.onLine, visible: () => document.visibilityState === 'visible',
      subscribe(listener) {
        const visibility = () => listener(document.visibilityState === 'visible' ? 'visible' : 'hidden');
        const online = () => listener('online'), offline = () => listener('offline');
        document.addEventListener('visibilitychange', visibility); window.addEventListener('online', online); window.addEventListener('offline', offline);
        return () => { document.removeEventListener('visibilitychange', visibility); window.removeEventListener('online', online); window.removeEventListener('offline', offline); };
      },
    },
    load: async attachment => pool.attach(attachment),
    onError(error) { errors.push(error instanceof Error ? error.name : typeof error); },
  });
  async function evidence() {
    return { receipt: await saved.receipt(), counterBefore: before, counter: await saved.store.meta(META.counter),
      hash: saved.hash, bytes: [...saved.bytes], devicePubkey: saved.devicePubkey, errors: [...errors] };
  }
  return Object.freeze({
    start: () => owner.start(),
    async settled() { await owner.settled(); return evidence(); },
    evidence,
    async close() { try { await owner.close(); await pool.close(); } finally { await saved.close(); } return evidence(); },
  });
}

export type SessionOwnerUploadFixture = Awaited<ReturnType<typeof createSessionOwnerUploadFixture>>;
