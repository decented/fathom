import { HEX64, toBase64, utf8 } from '../../core/bytes';
import { verifySignedEvent } from '../../core/events/event';
import { parseWire } from '../../core/events/wire';
import type { AttemptOutcome } from '../../core/sync/outbox';
import { browserEndpointCodec } from './sync-endpoint';

// Blossom delete (BUD-02 `DELETE /<sha256>`, spec 05 §7): a device asks a media server to drop a blob it uploaded, authorized by a kind-24242 `t=delete` event
// signed with the same device key as the upload. Runs in the sync Worker, whose CSP is the only one that reaches media servers. Best effort: a server may refuse or
// keep a copy, and an answer is never proof of removal.

export interface BlossomDeleteInput { endpoint: string; sha256: string; authorization: string }
export interface BlossomDeletePorts {
  fetch(input: string, init: RequestInit): Promise<Response>;
  timers: { schedule(ms: number, fn: () => void): () => void };
}

/** A delete that has had no answer in this long is a timeout (retried later by its receipt). */
export const BLOSSOM_DELETE_TIMEOUT_MS = 30_000;

/** The `Authorization` header for `wire`, or null when it is not a delete authorization for exactly this blob and server. */
export function blossomDeleteHeader(input: BlossomDeleteInput): string | null {
  if (!HEX64.test(input.sha256) || input.authorization.length > 16_384) return null;
  const normalized = browserEndpointCodec.normalize({ mode: 2, relays: [], media: [input.endpoint] });
  const host = browserEndpointCodec.mediaAuthHost?.(input.endpoint) ?? null;
  if (normalized.invalid.length || normalized.media.length !== 1 || normalized.media[0]!.id !== input.endpoint || host === null) return null;
  let event;
  try { event = verifySignedEvent(parseWire(input.authorization)); } catch { return null; }
  if (!event || event.kind !== 24242) return null;
  const tag = (name: string): string[] => event.tags.filter((value) => value[0] === name).map((value) => value[1] ?? '');
  if (tag('t').join() !== 'delete' || tag('x').join() !== input.sha256 || tag('server').join() !== host || tag('expiration').length !== 1) return null;
  return 'Nostr ' + toBase64(utf8(input.authorization)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** How a media server's answer counts: removed or already gone is accepted, a refusal is final, anything else is retried. */
export function blossomDeleteOutcome(status: number): AttemptOutcome {
  if ((status >= 200 && status < 300) || status === 404 || status === 410) return { kind: 'accepted' };
  if (status === 408 || status === 429 || status >= 500) return { kind: 'error', code: 'connection' };
  return { kind: 'refused', note: `http ${status}` };
}

/** Sends one authenticated `DELETE /<sha256>`; never throws. */
export async function deleteBlossomBlob(input: BlossomDeleteInput, ports: BlossomDeletePorts, signal: AbortSignal): Promise<AttemptOutcome> {
  const header = blossomDeleteHeader(input);
  if (header === null) return { kind: 'unavailable', reason: 'authorization-unavailable' };
  if (signal.aborted) return { kind: 'unavailable', reason: 'cancelled' };
  const cancellation = new AbortController();
  let timedOut = false;
  const stop = (): void => cancellation.abort();
  signal.addEventListener('abort', stop, { once: true });
  const clear = ports.timers.schedule(BLOSSOM_DELETE_TIMEOUT_MS, () => { timedOut = true; cancellation.abort(); });
  try {
    const url = `${input.endpoint}/${input.sha256}`;
    const response = await ports.fetch(url, { method: 'DELETE', mode: 'cors', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store',
      keepalive: false, signal: cancellation.signal, headers: { Authorization: header } });
    try { await response.body?.cancel(); } catch { /* the body is never read */ }
    if (response.redirected || response.url !== url) return { kind: 'error', code: 'protocol' };
    return blossomDeleteOutcome(response.status);
  } catch {
    if (timedOut) return { kind: 'error', code: 'timeout' };
    if (signal.aborted) return { kind: 'unavailable', reason: 'cancelled' };
    return { kind: 'error', code: 'connection' };
  } finally {
    clear();
    signal.removeEventListener('abort', stop);
  }
}
