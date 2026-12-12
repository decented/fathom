import * as nip44 from 'nostr-tools/nip44';
import type { DeviceKey } from '../../src/lib/core/events/fact-event';
import type { EventTemplate, IdentitySigner, SignedEvent } from '../../src/lib/core/ports';
import { signDeterministic } from '../deterministic-sign';
import { fakeClock, type FakeClock } from './clock';
import { SignerAborted, SignerRejected, SignerTimeout, SignerUnavailable } from './errors';

/** No request waits longer than 5 minutes (14 §3, 16 §1). */
export const SIGNER_TIMEOUT_MS = 5 * 60 * 1000;

/** One logged request. `client` is present only for requests made through a `pair()`ed signer. */
export interface SignerRequest {
  method: string;
  kind?: number;
  client?: string;
}

export interface Pairing {
  clientPubkey: string;
  perms: string[];
}

export interface FakeSignerOptions {
  key: DeviceKey;
  /** A child persona's route: it signs but refuses NIP-44, as My Signet does below full autonomy (16 §1, 01 §5). */
  dependant?: boolean;
  /** The approval policy; false makes the request fail with `SignerRejected`. */
  approve?: (req: { method: string; kind?: number }) => boolean;
  /** False makes a request fail with `SignerUnavailable`. */
  available?: () => boolean;
  /** Hold sign requests in `pending` until the test resolves or rejects them. */
  manual?: boolean;
  /** Fake-time delay before each request is answered (needs `clock.advance`). */
  latencyMs?: number;
  /** The clock that times latency and the 5-minute cap. Defaults to a fresh one, exposed as `.clock`. */
  clock?: FakeClock;
  /** My Signet's "Allow always" switch for this app. Off: NIP-44 requests fail with `SignerRejected`. Default on. */
  allowAlways?: boolean;
  /** Dependant routes only: how many distinct paired client keys it takes before refusing another (01 §5). */
  maxPairedApps?: number;
}

/** What `pair()` returns: an `IdentitySigner` whose requests are checked against the paired permissions. */
export interface PairedSigner extends IdentitySigner {
  clientPubkey: string;
  perms: string[];
}

export interface FakeSigner extends IdentitySigner {
  /** Every request, in order, whether it was answered, refused, timed out or is still waiting. */
  requests: SignerRequest[];
  /** Manual-mode sign requests waiting on the test. */
  pending: { resolve(): void; reject(err: Error): void }[];
  /** Every successful `pair()` call, in order. */
  pairings: Pairing[];
  clock: FakeClock;
  /** The signer stops answering: requests hang until `wake()` or the 5-minute cap. */
  asleep(): void;
  wake(): void;
  setAllowAlways(on: boolean): void;
  /** The NIP-46 pairing stand-in: returns a signer for this client key and logs the perms. */
  pair(opts: { clientPubkey: string; perms: string[]; signal?: AbortSignal }): Promise<PairedSigner>;
  /** Count logged requests, optionally by method and kind. Tests count prompts with this. */
  count(method?: string, kind?: number): number;
}

type Req = { method: string; kind?: number };

/** An in-process stand-in for My Signet (spec 16 §1). */
export function fakeSigner(o: FakeSignerOptions): FakeSigner {
  const clock = o.clock ?? fakeClock();
  const requests: SignerRequest[] = [];
  const pending: { resolve(): void; reject(err: Error): void }[] = [];
  const pairings: Pairing[] = [];
  const pairedClients = new Set<string>();
  const sleepers = new Set<() => void>();
  let sleeping = false;
  let allowAlways = o.allowAlways ?? true;

  function permitted(client: Pairing | undefined, req: Req): boolean {
    if (!client) return true;
    if (req.method === 'sign_event') return client.perms.includes('sign_event') || client.perms.includes(`sign_event:${req.kind}`);
    return client.perms.includes(req.method);
  }

  function check(req: Req, client: Pairing | undefined): void {
    if (o.available && !o.available()) throw new SignerUnavailable();
    if (!permitted(client, req)) throw new SignerRejected(`not permitted: ${req.method}`);
    if (req.method.startsWith('nip44_')) {
      if (!allowAlways) throw new SignerRejected('"Allow always" is off');
      if (o.dependant) throw new SignerRejected('ask your guardian: this account cannot do that');
    }
    if (o.approve && !o.approve(req)) throw new SignerRejected();
  }

  /**
   * One request: logged at once, then held while asleep, delayed by `latencyMs`, checked, and answered. Everything
   * runs on the injected clock, and the whole wait is capped at 5 minutes (`TimeoutError`, 14 §3).
   * With `hold`, the answer waits in `pending` for the test.
   */
  function request<T>(
    req: Req,
    client: Pairing | undefined,
    answer: () => T,
    hold?: (resolve: (v: T) => void) => void,
    signal?: AbortSignal,
  ): Promise<T> {
    requests.push(client ? { ...req, client: client.clientPubkey } : { ...req });
    // An aborted request is `AbortError` at once, however it is held (14 §3).
    if (signal?.aborted) return Promise.reject(new SignerAborted());
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const cleanups: (() => void)[] = [];
      const finish = (f: () => void) => {
        if (settled) return;
        settled = true;
        for (const c of cleanups) c();
        f();
      };
      const ok = (v: T) => finish(() => resolve(v));
      const fail = (e: Error) => finish(() => reject(e));
      let dropOnTimeout: (() => void) | undefined;
      if (signal) {
        const onAbort = () => {
          dropOnTimeout?.();
          fail(new SignerAborted());
        };
        signal.addEventListener('abort', onAbort, { once: true });
        cleanups.push(() => signal.removeEventListener('abort', onAbort));
      }
      cleanups.push(
        clock.schedule(SIGNER_TIMEOUT_MS, () => {
          dropOnTimeout?.();
          fail(new SignerTimeout());
        }),
      );

      const afterLatency = () => {
        if (settled) return;
        try {
          check(req, client);
          if (hold) {
            const entry = { resolve: () => hold(ok), reject: (e: Error) => fail(e) };
            // Entries stay in `pending` once answered (tests iterate it while resolving); only a timeout drops one.
            pending.push(entry);
            dropOnTimeout = () => {
              const i = pending.indexOf(entry);
              if (i >= 0) pending.splice(i, 1);
            };
          } else {
            ok(answer());
          }
        } catch (e) {
          fail(e as Error);
        }
      };
      const afterWake = () => {
        if (settled) return;
        if ((o.latencyMs ?? 0) > 0) cleanups.push(clock.schedule(o.latencyMs!, afterLatency));
        else afterLatency();
      };
      if (sleeping) {
        sleepers.add(afterWake);
        cleanups.push(() => sleepers.delete(afterWake));
      } else afterWake();
    });
  }

  function sign(t: EventTemplate): SignedEvent {
    return signDeterministic(t, o.key.secretKey);
  }

  function ops(client: Pairing | undefined): IdentitySigner {
    return {
      pubkey: o.key.pubkey,
      signEvent(t: EventTemplate): Promise<SignedEvent> {
        // Snapshot now: a manual approval signs what was asked, not what the caller's object later becomes.
        const snapshot: EventTemplate = { kind: t.kind, created_at: t.created_at, tags: t.tags.map((x) => [...x]), content: t.content };
        const req = { method: 'sign_event', kind: t.kind };
        if (!o.manual) return request(req, client, () => sign(snapshot));
        return request<SignedEvent>(req, client, () => sign(snapshot), (resolve) => resolve(sign(snapshot)));
      },
      nip44: {
        encrypt: (peer, plaintext) =>
          request({ method: 'nip44_encrypt' }, client, () => nip44.encrypt(plaintext, nip44.getConversationKey(o.key.secretKey, peer))),
        decrypt: (peer, ciphertext) =>
          request({ method: 'nip44_decrypt' }, client, () => nip44.decrypt(ciphertext, nip44.getConversationKey(o.key.secretKey, peer))),
      },
    };
  }

  return {
    ...ops(undefined),
    requests,
    pending,
    pairings,
    clock,
    asleep() {
      sleeping = true;
    },
    wake() {
      sleeping = false;
      const waiting = [...sleepers];
      sleepers.clear();
      for (const go of waiting) go();
    },
    setAllowAlways(on) {
      allowAlways = on;
    },
    async pair({ clientPubkey, perms, signal }) {
      const pairing: Pairing = { clientPubkey, perms: [...perms] };
      // Pairing is a request like any other: logged, held while asleep, delayed, capped (14 §3).
      await request({ method: 'connect' }, undefined, () => {
        if (o.dependant && o.maxPairedApps !== undefined && !pairedClients.has(clientPubkey) && pairedClients.size >= o.maxPairedApps) {
          throw new SignerRejected('this account has too many paired apps');
        }
        pairedClients.add(clientPubkey);
        pairings.push(pairing);
      }, undefined, signal);
      return { ...ops(pairing), clientPubkey, perms: pairing.perms };
    },
    count(method, kind) {
      return requests.filter((r) => (method === undefined || r.method === method) && (kind === undefined || r.kind === kind)).length;
    },
  };
}
