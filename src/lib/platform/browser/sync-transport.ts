import type { FiniteFactReceiveTransport } from '../../app/finite-receive';
import type { BlobFetchTransport } from '../../app/blob-fetch';
import type { OutboxTransport, OutboxTransportAttachment } from '../../app/outbox-driver';
import type { RemovalTransport } from '../../app/removal-publisher';
import { createSyncWorkerPool,type SyncLiveTransport,type SyncNegentropyTransport } from './sync-worker-host';
import { startSyncWorker } from './sync-worker-start';
import { takeUploadBody } from './body-ownership';
import workerEntry from './sync-worker-entry.ts?worker&url';

export type BrowserSyncTransport = OutboxTransport & FiniteFactReceiveTransport & SyncNegentropyTransport & SyncLiveTransport & BlobFetchTransport & Required<Pick<RemovalTransport, 'deleteBlob'>>;
export interface BrowserSyncPool {
  /** One operation's view of the shared pool: its own mode-2 configuration, currentness and AUTH. */
  attach(attachment: OutboxTransportAttachment): BrowserSyncTransport;
  /** Terminates the Worker; later attachments are closed. */
  close(): Promise<void>;
}

/** One Worker and relay pool for every sync lane. Constructing it is inert; the first active mode-2 operation starts the Worker.
 * A poisoned pool tells `onPoison` (its owner then replaces it) and every attached view. */
export function createBrowserSyncPool(options: { onPoison?(): void } = {}): BrowserSyncPool {
  const pool = createSyncWorkerPool({
    ...(options.onPoison ? { onPoison: options.onPoison } : {}),
    start: (signal) => startSyncWorker(workerEntry, signal),
    build: __SYNC_BUILD__,
    takeUploadBody,
    instance() { return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join(''); },
  });
  return {
    attach(attachment) {
      return pool.attach({
        timers: attachment.timers,
        active: () => attachment.active(),
        authenticate: (input, signal) => attachment.authenticate(input, signal),
        poisoned: () => attachment.poisoned?.(),
        ...(attachment.terminated ? { terminated: attachment.terminated } : {}),
        configuration() {
          const configuration = attachment.configuration();
          return configuration?.mode === 2 ? configuration : null;
        },
      });
    },
    close: () => pool.close(),
  };
}
