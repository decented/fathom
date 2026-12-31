import { verifySignedEvent } from '../events/event';
import { isPlainObject } from '../facts/content';
import type { Clock, EventTemplate, IdentitySigner, KV, Locks, SignedEvent } from '../ports';

export type QueueState = 'waiting' | 'requested' | 'signed' | 'rejected';

export interface QueueItem {
  id: string;
  label: string;
  template: EventTemplate;
  state: QueueState;
  requestedAt: number | null;
  attempts: number;
  signed: SignedEvent | null;
}

export interface SignQueue {
  enqueue(id: string, label: string, template: EventTemplate): Promise<QueueItem>;
  drain(): Promise<void>;
  retry(id: string): Promise<void>;
  get(id: string): Promise<QueueItem | null>;
  list(): Promise<QueueItem[]>;
  /** Removes the item (its work is done, or its template is to be rebuilt); a no-op when there is none. */
  forget(id: string): Promise<void>;
}

const BASE = 'signq:';
const STATES: readonly QueueState[] = ['waiting', 'requested', 'signed', 'rejected'];

const sameTemplate = (a: EventTemplate, b: EventTemplate): boolean =>
  a.kind === b.kind && a.created_at === b.created_at && a.content === b.content && JSON.stringify(a.tags) === JSON.stringify(b.tags);

/** The verified copy of the answer if it is exactly the template we sent, signed by `pubkey`; otherwise null. Never throws. */
function matched(answer: unknown, t: EventTemplate, pubkey: string): SignedEvent | null {
  try {
    const v = verifySignedEvent(answer);
    if (!v) return null;
    return v.pubkey === pubkey && sameTemplate(v, t) ? v : null;
  } catch {
    return null;
  }
}

/**
 * Pending-signer queue (spec 03 §3): never holds the signer open, resends byte-identical templates, accepts late answers.
 * In-process exclusion is an in-flight set and one promise chain for KV writes. With `locks`, `drain` also runs inside
 * `withLock('fathom-signq-' + device)`, so two queues over one KV (two tabs) never request the same item at once
 * (M1c Task 9); `device` is the device pubkey, defaulting to the signer's pubkey.
 *
 * Items are kept under `signq:<signer pubkey>:<id>` (M1c final review L1), so queues of different signers over one KV
 * never list, drain or overwrite each other's items: an item is only ever answered by the signer it was built for.
 * With `writable`, every KV write is skipped once it returns false (M1c final review L5: a drain still waiting on the
 * signer after its session closed must not write over a store another tab now owns); the item then stays as it was
 * stored, and a later session sends the same template again.
 */
export function createSignQueue(deps: { kv: KV; signer: IdentitySigner; clock: Clock; requestWindowSec?: number; locks?: Locks; device?: string; writable?: () => boolean }): SignQueue {
  const requestWindow = deps.requestWindowSec ?? 300;
  const PREFIX = `${BASE}${deps.signer.pubkey}:`;
  const canWrite = (): boolean => !deps.writable || deps.writable();
  const inFlight = new Set<string>();
  let chain: Promise<unknown> = Promise.resolve();

  /** Every KV read-modify-write goes through here, one at a time. Never held across `signer.signEvent`. */
  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = chain.then(fn);
    chain = run.catch(() => undefined);
    return run;
  }

  /** The stored item; a corrupt row (unparseable, or not an item for this id) is treated as absent, so it never blocks the others. */
  async function load(id: string): Promise<QueueItem | null> {
    const raw = await deps.kv.get(PREFIX + id);
    if (raw === null) return null;
    let item: unknown;
    try {
      item = JSON.parse(raw);
    } catch {
      return null;
    }
    if (!isPlainObject(item) || item.id !== id || !isPlainObject(item.template) || !STATES.includes(item.state as QueueState)) return null;
    return item as unknown as QueueItem;
  }

  /** False when the write was skipped (`writable` said no). */
  async function save(item: QueueItem): Promise<boolean> {
    if (!canWrite()) return false;
    await deps.kv.put(PREFIX + item.id, JSON.stringify(item));
    return true;
  }

  /** Mark one due item in flight and store it as requested; null if it is in flight, gone or not due. */
  function claim(id: string): Promise<QueueItem | null> {
    return serial(async () => {
      if (inFlight.has(id)) return null;
      const item = await load(id);
      if (!item) return null;
      const now = deps.clock.nowSeconds();
      // spec 03 §3: no second prompt while one is on the signer's screen (until the window passes). Over NIP-55 a request sent again by the window is silent (01 §2), and a person's tap sends it at once: nothing of its own is on the screen, because `inFlight` above says so.
      const ordinary = item.state === 'waiting' || (item.state === 'requested' && (item.requestedAt === null || now - item.requestedAt >= requestWindow || deps.signer.screenAllowed?.() === true));
      // Batch 25 (B2, B4): the signer may say a requested item is due again inside its window, silently (a fresh screen answer's mark, or a kept late answer for this template). That is not a new request: `requestedAt` stays, so the window ends when it would have.
      const onSay = !ordinary && item.state === 'requested' && deps.signer.mayAskAgain?.(item.template) === true;
      if (!ordinary && !onSay) return null;
      const sent: QueueItem = onSay ? { ...item, attempts: item.attempts + 1 } : { ...item, state: 'requested', requestedAt: now, attempts: item.attempts + 1 };
      // Marked in flight only once stored: a failed or skipped save leaves the item as it was and no id is leaked.
      if (!(await save(sent))) return null;
      inFlight.add(id);
      return sent;
    });
  }

  /**
   * Re-read the stored item and write the outcome; a signed item is never changed. The item may have been forgotten and its id taken by another request while the signer
   * had this one: an answer to a template that is no longer the stored one, or a refusal of it, is dropped (it answers nothing that is still asked).
   */
  function settle(sent: QueueItem, change: (stored: QueueItem) => QueueItem): Promise<void> {
    return serial(async () => {
      const stored = await load(sent.id);
      if (!stored || stored.state === 'signed' || !sameTemplate(stored.template, sent.template)) return;
      await save(change(stored));
    });
  }

  async function attempt(sent: QueueItem): Promise<void> {
    try {
      let answer: unknown;
      try {
        answer = await deps.signer.signEvent(sent.template);
      } catch (err) {
        // spec 03 §3: unreachable or timed out stays waiting (as 'requested' within the window); only a refusal is final.
        if (err instanceof Error && err.name === 'SignerRejected') await settle(sent, (s) => ({ ...s, state: 'rejected' }));
        return;
      }
      // spec 03 §3: the answer must be the template we sent, signed by the person's key; anything else is rejected.
      const ok = matched(answer, sent.template, deps.signer.pubkey);
      await settle(sent, (s) => ({ ...s, state: ok ? 'signed' : 'rejected', signed: ok }));
    } finally {
      inFlight.delete(sent.id);
    }
  }

  async function drainNow(): Promise<void> {
    const items = await list();
    // Every successful claim is attempted, even if another claim fails; the first KV error is reported at the end.
    const claims = await Promise.allSettled(items.map((i) => claim(i.id)));
    const sent = claims.flatMap((c) => (c.status === 'fulfilled' && c.value !== null ? [c.value] : []));
    const outcomes = await Promise.allSettled(sent.map((i) => attempt(i)));
    const failed = [...claims, ...outcomes].find((r) => r.status === 'rejected');
    if (failed) throw (failed as PromiseRejectedResult).reason;
  }

  async function list(): Promise<QueueItem[]> {
    const keys = await deps.kv.keys(PREFIX);
    const items = await Promise.all(keys.map((k) => load(k.slice(PREFIX.length))));
    return items.filter((i): i is QueueItem => i !== null);
  }

  return {
    async enqueue(id, label, template) {
      // spec 03 §3: the first template for an id is the one that is ever sent.
      return serial(async () => {
        const existing = await load(id);
        if (existing) return existing;
        const item: QueueItem = {
          id,
          label,
          template: { kind: template.kind, created_at: template.created_at, tags: template.tags.map((t) => [...t]), content: template.content },
          state: 'waiting',
          requestedAt: null,
          attempts: 0,
          signed: null,
        };
        await save(item);
        return item;
      });
    },
    drain() {
      const run = (): Promise<void> => drainNow();
      return deps.locks ? deps.locks.withLock('fathom-signq-' + (deps.device ?? deps.signer.pubkey), run) : run();
    },
    async retry(id) {
      // spec 03 §3: a refusal is retried only when the person asks.
      await serial(async () => {
        const item = await load(id);
        if (item && item.state === 'rejected') await save({ ...item, state: 'waiting', requestedAt: null });
      });
    },
    get: load,
    list,
    forget(id) {
      return serial(async () => {
        if (canWrite()) await deps.kv.delete(PREFIX + id);
      });
    },
  };
}
