import type { Fathom } from '../core';
import { CATCH_UP_PROGRESS_NAME, IDENTITY_INBOX_NAME, readSealedJson, writeSealedJson } from './key-names';
import type { RuntimePorts, SessionKeyStore } from './runtime-ports';
import { createRuntimeOutboxCoordinator, lazyLiveLane, type RestoreReading } from './runtime-outbox';

// The relays are read before a new sign-in cuts anything (spec 02 §2), as before a restore's cut and by the same lane, receiving only: nothing is published, and no media moves. The profile has been shut since its
// lock was forgotten, so what it holds can be days old. It goes on receiving until it is closed, so what still arrives while My Signet is asked is taken in too.

/** What reading the relays needs beside the re-key's own ports. Without a transport no relay is read. */
export type ReadingPorts = Pick<RuntimePorts, 'locks' | 'clock' | 'onError'> & Partial<Pick<RuntimePorts, 'timers' | 'env' | 'loadOutboxTransport' | 'monotonic'>>;

export interface RelaysRead {
  /** Whether a relay can be asked at all now. */
  able(): boolean;
  now(): RestoreReading | null;
  passes(): number;
  /** Resolves once another pass has ended, or after a few seconds. */
  next(): Promise<void>;
  close(): Promise<void>;
}

const LOOK_AGAIN_MS = 5_000;

export function readRelays(o: { fathom: Fathom; keyStore: SessionKeyStore; device: string; connected: () => boolean }, ports: ReadingPorts): RelaysRead {
  const { timers, env, loadOutboxTransport: load, locks } = ports;
  if (!timers || !env || !load) return { able: () => false, now: () => null, passes: () => 0, next: () => Promise.resolve(), close: () => Promise.resolve() };
  let closed = false, passes = 0, wake: () => void = () => undefined;
  const pressedAt = ports.clock.nowSeconds(), network = createRuntimeOutboxCoordinator();
  const lease = network.lease({
    current: () => (closed ? null : o.fathom),
    receiveOnly: () => true,
    clock: ports.clock, timers, env, automatic: true, live: lazyLiveLane, device: o.device, ...(ports.monotonic ? { monotonic: () => ports.monotonic!().ms } : {}),
    load: (attachment) => load(attachment),
    acquireNetwork: () => locks.tryHold('fathom-sync-network'),
    ...(locks.hold ? { holdNetwork: (signal: AbortSignal) => locks.hold!('fathom-sync-network', signal) } : {}),
    // The new profile goes on from here once it is opened.
    pagingProgress: { read: () => readSealedJson(o.keyStore, CATCH_UP_PROGRESS_NAME).catch(() => null), write: (value: { v: number }) => writeSealedJson(o.keyStore, CATCH_UP_PROGRESS_NAME, { ...value }) },
    identityProgress: { read: () => readSealedJson(o.keyStore, IDENTITY_INBOX_NAME).catch(() => null), write: (value: { v: number }) => writeSealedJson(o.keyStore, IDENTITY_INBOX_NAME, { ...value }) },
    // Every run is a person's press, so what an earlier one left unanswered is asked for again.
    identitySigner: { connected: o.connected, pairedAt: () => null, pressedAt: () => pressedAt },
    identityHooks: () => ({}),
    onError: (e) => { if (!closed) ports.onError?.(e); },
  });
  lease.subscribeRestoreReading(() => { passes++; wake(); });
  network.select(lease);
  return {
    able: () => env.online(),
    now: () => lease.restoreReading(),
    passes: () => passes,
    next: () => new Promise((resolve) => {
      const cancel = timers.schedule(LOOK_AGAIN_MS, resolve); wake = () => { cancel(); resolve(); };
    }),
    close: async () => { if (closed) return; closed = true; await lease.close(); },
  };
}
