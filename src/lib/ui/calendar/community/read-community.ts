import entry from '../../../platform/browser/sync-worker-entry.ts?worker&url';
import { createSyncWorkerStarter } from '../../../platform/browser/sync-worker-start';
import type { CommunityOutcome, CommunityRelayResult } from '../../../platform/browser/community-relay-worker';

/** What one read of a followed community came back with: raw, unverified events (the page verifies them through core/calendar/community.ts) and how each relay answered. */
export interface CommunityRead { events: unknown[]; relays: CommunityRelayResult[] }
export interface CommunitySource { relays: readonly string[]; publisher: string; identifier: string }

const OUTCOMES: readonly CommunityOutcome[] = ['eose', 'auth-required', 'refused', 'timeout', 'failed', 'limit'];
const EVENTS_MAX = 3 * 1024;

function readReply(result: unknown): CommunityRead | undefined {
  if (!result || typeof result !== 'object') return;
  const { events, relays } = result as { events?: unknown; relays?: unknown };
  if (!Array.isArray(events) || events.length > EVENTS_MAX || !Array.isArray(relays) || relays.length < 1 || relays.length > 3) return;
  const heard: CommunityRelayResult[] = [];
  for (const relay of relays) {
    const { url, outcome } = (relay ?? {}) as { url?: unknown; outcome?: unknown };
    if (typeof url !== 'string' || !OUTCOMES.includes(outcome as CommunityOutcome)) return;
    heard.push({ url, outcome: outcome as CommunityOutcome });
  }
  return { events, relays: heard };
}

/**
 * Ask the relays a community link named for its calendar and events, in one single-use worker that is ended when the read finishes or `signal` aborts. The worker is sent
 * exactly the link's relays, publisher and identifier, nothing else; the startup verifier checks origin, JavaScript MIME and response policy first, as for reading a page.
 */
export async function readCommunity(source: CommunitySource, signal: AbortSignal): Promise<CommunityRead> {
  let send: ((value: unknown) => void) | undefined;
  const start = createSyncWorkerStarter({
    pageUrl: () => location.href,
    fetch: (url, init) => fetch(url, init),
    createWorker(url, options) {
      const worker = new Worker(url, { ...options, name: 'fathom-community' });
      send = (value) => worker.postMessage(value);
      return worker;
    },
  });
  const worker = await start(entry, signal);
  try {
    return await new Promise<CommunityRead>((resolve, reject) => {
      const fail = () => reject(new Error('Community unavailable'));
      if (signal.aborted || !send) return fail();
      signal.addEventListener('abort', fail, { once: true });
      worker.onFailure(fail);
      worker.onMessage((result) => {
        const read = readReply(result);
        if (read) resolve(read);
        else fail();
      });
      send({ relays: [...source.relays], publisher: source.publisher, identifier: source.identifier });
    });
  } finally {
    worker.terminate();
  }
}

/** A followed private calendar's source: the code's relays and calendar pubkey, nothing else (spec 09 B.8). */
export interface PrivateSource { relays: readonly string[]; pub: string }

/**
 * Ask the relays a private calendar's code named for its meta and live entries, in one single-use worker under its own name. The worker is sent exactly the relays and the
 * pubkey; it hands back the signed metas it verified, and `chooseLive` (in the page, with the held keys) answers with the live list or null. The keys never leave the page.
 */
export async function readPrivateCalendar(source: PrivateSource, signal: AbortSignal, chooseLive: (metas: unknown[]) => string[] | null): Promise<CommunityRead> {
  let send: ((value: unknown) => void) | undefined;
  const start = createSyncWorkerStarter({
    pageUrl: () => location.href,
    fetch: (url, init) => fetch(url, init),
    createWorker(url, options) {
      const worker = new Worker(url, { ...options, name: 'fathom-private-calendar' });
      send = (value) => worker.postMessage(value);
      return worker;
    },
  });
  const worker = await start(entry, signal);
  try {
    return await new Promise<CommunityRead>((resolve, reject) => {
      const fail = () => reject(new Error('Calendar unavailable'));
      if (signal.aborted || !send) return fail();
      signal.addEventListener('abort', fail, { once: true });
      worker.onFailure(fail);
      let answered = false;
      worker.onMessage((result) => {
        const metas = (result as { metas?: unknown } | null)?.metas;
        if (!answered && Array.isArray(metas) && metas.length <= EVENTS_MAX) {
          answered = true;
          let live: string[] | null = null;
          try { live = chooseLive(metas); } catch { live = null; }
          send?.({ live });
          return;
        }
        const read = readReply(result);
        if (read) resolve(read);
        else fail();
      });
      send({ relays: [...source.relays], pub: source.pub });
    });
  } finally {
    worker.terminate();
  }
}
