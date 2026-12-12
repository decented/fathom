/** Closed sending-algorithm boundary, owned by the current generation's actual
 * opening promise through cancellation and origin retirement. */
export async function loadOutboxDriver(): Promise<typeof import('./outbox-driver')> {
  return import('./outbox-driver');
}
