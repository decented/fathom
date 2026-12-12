import type { EventTemplate, IdentitySigner, SignedEvent } from '../core';
import type { SessionSigner } from './runtime-ports';

// The signer lane (spec 15 §3 Sessions: "each open session has one signer lane, with at most one real request out at a time until the
// signer's answer or failure settles. Background work never waits on that lane"; spec 03 §3 "without stacking a second prompt while one is
// on the signer's screen"; M2 Task 7 review M2). One lane per open profile session, shared by the person's own requests and by every child
// pass the session runs. Two things are tracked apart:
//  - a job: a piece of work that will ask the signer (a batch request, a recovery). `begin()` takes the lane for it and says no when the
//    lane is taken, so scheduler rounds hand the work over and carry on instead of waiting (or stacking another request).
//  - a real request: one call on the connected signer. It holds the lane until the signer's call settles, not until the caller gave up: a
//    budget abort rejects only the caller's promise, so the next request waits for the signer's answer or failure, never stacks on it.

const unavailable = (why: string): Error => Object.assign(new Error(why), { name: 'SignerUnavailable' });

export interface LaneProxy extends IdentitySigner, Pick<SessionSigner, 'checkAllowAlways'> {
  /** Rejects every request of this proxy that is still waiting or out, and any it is given later; the signer's own call is left to settle. */
  abort(): void;
}

export interface SignerLane {
  /** Whether a job holds the lane or a real request is out (or waiting for its turn). */
  busy(): boolean;
  /** Whether a real request is out (or waiting for its turn): a job can hold the lane with none, while it waits on something else, such as the person (R5-04). */
  requestOut(): boolean;
  /** Takes the lane for a job; null when it is taken, and then `onFree` fires once the lane is free. Call the result when the job is over. */
  begin(): (() => void) | null;
  /** `fn` runs once the lane is free after someone was turned away by `begin()`. */
  onFree(fn: () => void): () => void;
  /** An `IdentitySigner` for one user of the lane: the person's session, or one child pass. Requests go to the lane one at a time. */
  proxy(pubkey: string): LaneProxy;
  /** Whether a late answer is kept (B4): the runtime asks a pending look to wait for the page. */
  hasKept(): boolean;
  /** Stops new requests and drops a kept late answer and the record of requests sent under a mark. */
  close(): void;
}

/** What a real request's end says (01 §2). `noAnswer`: deferred, timed out or unavailable after the call settled; NIP-55 may offer a tap. `answered`: the signer spoke, yes or no. Any other failure says neither. */
export interface LaneWatch {
  noAnswer(): void;
  answered(): void;
  /** The lane has just kept a late answer, one its caller gave up on (B4, C8): a look at the child whose template it is should save it at once. */
  kept?(): void;
  /** The count of real requests out (or waiting for their turn) has just changed: what shows the lane's state, as a reason that is read from it, is told. It asks for no round and no request. */
  requestsChanged?(): void;
}

export function createSignerLane(current: () => SessionSigner | null, watch?: LaneWatch): SignerLane {
  let working = false;
  let out = 0; // real requests started or waiting for their turn
  let tail: Promise<void> = Promise.resolve();
  let wanted = false;
  let closed = false;
  const freed = new Set<() => void>();
  // A signed answer that arrived after its caller had given up, kept for the same template if it is asked again (03 §3 a late answer to an earlier send is accepted).
  let late: { key: string; event: SignedEvent } | null = null;
  // Batch 25 (C1): the mark under which each exact template last went to the signer. It is the lane's, not a queue's or a proxy's: a child pass builds a new queue and a new proxy on every look, and a template must be sent at most once under one mark whichever pass asks.
  // Written when the real call starts (a request that was abandoned while waiting never reaches the signer, so it is not recorded). Memory only; `close()` drops it, as it drops the kept answer.
  const sentUnder = new Map<string, number>();

  const busy = (): boolean => working || out > 0;
  /** Tells the watch that the count of requests out moved. Whatever it does never reaches the lane: a fault there would end the tail every later request waits on. */
  const changed = (): void => {
    try {
      watch?.requestsChanged?.();
    } catch {
      // not the lane's to report
    }
  };
  function maybeFree(): void {
    if (busy() || !wanted || closed) return;
    wanted = false;
    for (const fn of [...freed]) fn();
  }

  function proxy(pubkey: string): LaneProxy {
    const pending = new Set<(e: Error) => void>();
    let aborted = false;

    function call<T>(fn: (s: SessionSigner) => Promise<T>, keep?: (v: T) => void, key?: string): Promise<T> {
      if (aborted || closed) return Promise.reject(unavailable('the request was abandoned'));
      return new Promise<T>((resolve, reject) => {
        pending.add(reject);
        out++;
        const turn = tail;
        // Settles when this request's real call has: the next request waits for it.
        tail = (async () => {
          await turn;
          try {
            const s = current();
            if (aborted || closed || s === null) {
              reject(unavailable(s === null ? 'no signer is connected' : 'the request was abandoned'));
              return;
            }
            let real: Promise<T>;
            try {
              const mark = s.answeringMark?.();
              if (key !== undefined && typeof mark === 'number') sentUnder.set(key, mark);
              real = fn(s);
            } catch (e) {
              real = Promise.reject(e);
            }
            await real.then(
              (v) => {
                // Kept only when the caller gave up while the session stayed open: after close nothing is kept (spec 15 §3 closing clears memory).
                if (aborted && !closed && keep) {
                  keep(v);
                  watch?.kept?.();
                }
                if (!closed) watch?.answered();
                pending.delete(reject);
                resolve(v);
              },
              (e: unknown) => {
                pending.delete(reject);
                if (!closed) {
                  const name = (e as { name?: unknown } | null)?.name;
                  if ((e as { deferred?: unknown } | null)?.deferred === true || name === 'TimeoutError' || name === 'SignerUnavailable') watch?.noAnswer();
                  else if (name === 'SignerRejected') watch?.answered();
                }
                reject(e);
              },
            );
          } finally {
            pending.delete(reject);
            out--;
            maybeFree();
            if (!closed) changed();
          }
        })();
        // Told once the request has its place in the line: a watch that starts a request of its own, when told, goes after this one (wait ruling §7, review 38 finding 7).
        changed();
      });
    }

    return {
      pubkey,
      signEvent(t: EventTemplate): Promise<SignedEvent> {
        const key = JSON.stringify(t);
        if (late !== null && late.key === key) {
          const { event } = late;
          late = null;
          return Promise.resolve(event);
        }
        return call((s) => s.signEvent(t), (event) => void (late = { key, event }), key);
      },
      mayAskAgain(t: EventTemplate): boolean {
        if (aborted || closed) return false;
        const key = JSON.stringify(t);
        if (late !== null && late.key === key) return true; // B4: a kept answer for exactly this template: saved at once, with no signer call
        const mark = current()?.answeringMark?.();
        return typeof mark === 'number' && sentUnder.get(key) !== mark; // B2: once for each mark
      },
      nip44: {
        encrypt: (peer, text) => call((s) => s.nip44.encrypt(peer, text)),
        decrypt: (peer, text) => call((s) => s.nip44.decrypt(peer, text)),
      },
      screenAllowed: () => current()?.screenAllowed?.() === true,
      // Read when asked: only a connection that has its own check shows one (01 §2), and NIP-46 keeps its plain round trip.
      get checkAllowAlways() {
        return current()?.checkAllowAlways === undefined ? undefined : () => call((s) => s.checkAllowAlways!());
      },
      abort() {
        aborted = true;
        for (const reject of [...pending]) reject(unavailable('the request was abandoned'));
        pending.clear();
      },
    };
  }

  return {
    busy,
    requestOut: () => out > 0,
    begin() {
      if (busy()) {
        wanted = true;
        return null;
      }
      working = true;
      let ended = false;
      return () => {
        if (ended) return;
        ended = true;
        working = false;
        maybeFree();
      };
    },
    onFree(fn) {
      freed.add(fn);
      return () => {
        freed.delete(fn);
      };
    },
    proxy,
    hasKept: () => late !== null,
    close() {
      closed = true;
      late = null;
      sentUnder.clear();
      freed.clear();
    },
  };
}
