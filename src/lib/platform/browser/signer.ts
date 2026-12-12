// Signer adapter over signet-login's headless NIP-46 API (spec 14 §3; M2 plan decision 9).
// Only the headless functions are used: the login modal, redirect and Amber paths are never called.
import type { BunkerSignerImpl } from 'signet-login';
import type { ClientKey } from '../../core/events/fact-event';
import type { EventTemplate, IdentitySigner, SignedEvent } from '../../core/ports';

/**
 * signet-login's root entry cannot be tree-shaken: its headless constructors share a module with the login UI, jsqr and qrcode (about 250 KB raw). It is
 * loaded on first use, in its own chunk, so the shell's initial JavaScript stays inside the 250 KB budget (16 §9, 14 §9). The service worker precaches
 * the chunk with the rest of the build, so a signer still connects offline-first. Every caller is already async.
 * The bundler points this import at the library's signers module (vite.config.ts), which holds the three functions used here and none of the login UI or the SDK's own default addresses.
 */
type SignetLogin = typeof import('signet-login');
// A chunk that cannot be fetched (offline before the service worker controls the page) is "cannot reach the signer", which is retried (14 §3), not a refusal.
const signetLogin = (): Promise<SignetLogin> =>
  import('signet-login').catch((e: unknown) => {
    throw named('SignerUnavailable', 'the signer library could not be loaded', e);
  });

/** No request waits longer than 5 minutes (14 §3). */
export const SIGNER_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * The pairing permissions: exactly what Fathom signs and decrypts with the person's identity (01 §2). My Signet treats the list as a
 * hard ceiling: it signs these silently under "Allow always" and refuses any other kind at once, so 4464 and 4469 must be listed
 * and the person confirms them in Fathom. Kind 30485 joins when mode 3 is built.
 */
export const SIGNER_PERMS: readonly string[] = Object.freeze(['sign_event:4461', 'sign_event:4464', 'sign_event:4469', 'nip44_encrypt', 'nip44_decrypt']);

/** A child persona's session asks only for what it signs: guardian links (01 §2, §5). */
export const CHILD_SIGNER_PERMS: readonly string[] = Object.freeze(['sign_event:4465']);

/**
 * Which ceiling a pairing asks for (01 §2). Callers pick a scope, never a list, so no call can pair with no perms (which My Signet reads
 * as no ceiling) or with a bare `sign_event` (every kind).
 */
export type SignerScope = 'identity' | 'child';

const SCOPE_PERMS: Readonly<Record<SignerScope, readonly string[]>> = Object.freeze({ identity: SIGNER_PERMS, child: CHILD_SIGNER_PERMS });

/** The four error names a caller may branch on (14 §3). */
export type SignerErrorName = 'TimeoutError' | 'SignerUnavailable' | 'AbortError' | 'SignerRejected';

const ERROR_NAMES: ReadonlySet<string> = new Set<SignerErrorName>(['TimeoutError', 'SignerUnavailable', 'AbortError', 'SignerRejected']);

/** The adapter's signer: the core port plus the connection controls the app needs. */
export interface BrowserSigner extends IdentitySigner {
  /** The ceiling this session was paired under. A `child` session cannot do NIP-44 (01 §2). */
  readonly scope: SignerScope;
  /** One NIP-46 `ping` (a reachability check; no prompt). */
  ping(): Promise<void>;
  /** NIP-46 `logout`: My Signet ends this client's row (spec 01 §2). Best effort, on a deliberate Remove or give-up. */
  logout?(): Promise<void>;
  /** Closes the connection promptly. The ordinary adapter retains its private
   * key copy until actual abandoned SDK requests also retire. Safe to call twice. */
  close(): Promise<void>;
}

/** How long a logout may hold up what the person asked for. */
export const LOGOUT_WAIT_MS = 5_000;
function withinLogoutWait(work: Promise<void>): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, LOGOUT_WAIT_MS);
    work.then(() => { clearTimeout(timer); resolve(); }, (error: unknown) => { clearTimeout(timer); reject(error); });
  });
}

function named(name: SignerErrorName, message: string, cause?: unknown): Error {
  const e = new Error(message, cause === undefined ? undefined : { cause });
  e.name = name;
  return e;
}

// Messages signet-login 0.17.3 throws; it has no error classes (dist/signers.js).
const TIMEOUT_RE = /^nip46-\w+-timeout$/;
const PUBLISH_FAILED_RE = /^nip46-\w+-publish-failed$/;
const TIMEOUT_MESSAGES = new Set(['nostrconnect-timeout', 'bunker-connect-timeout']);
// My Signet's replies that mean "can't answer for now" are retried (14 §3): `serving paused`, `serving stopped`, `busy`, `rate limited`.
// Every other reply is a refusal, shown once: `not connected` ("Allow always" is off), `permission not granted`, `user denied`, ...
const UNAVAILABLE_MESSAGES = new Set(['serving paused', 'serving stopped', 'busy', 'rate limited', 'bunker-closed', 'this signer is not open anymore, create a new one', 'nostrconnect-subscription-closed']);

/**
 * Maps any failure to one of the four names (14 §3):
 * timeouts → `TimeoutError`; transport, closed-connection and relay failures → `SignerUnavailable`;
 * an aborted pairing or request → `AbortError`; anything else, including every error the signer itself returned, → `SignerRejected`
 * (so an unknown refusal is shown once rather than retried every 30 s).
 */
export function mapSignerError(err: unknown): Error {
  if (err instanceof Error && ERROR_NAMES.has(err.name)) return err;
  const message = err instanceof Error ? err.message : String(err);
  if (message === 'nostrconnect-aborted') return named('AbortError', message, err);
  if (TIMEOUT_RE.test(message) || TIMEOUT_MESSAGES.has(message)) return named('TimeoutError', message, err);
  if (PUBLISH_FAILED_RE.test(message) || UNAVAILABLE_MESSAGES.has(message)) return named('SignerUnavailable', message, err);
  return named('SignerRejected', message, err);
}

/**
 * Runs `work` under the 5-minute ceiling (14 §3). The ceiling is `TimeoutError`; a caller's abort is `AbortError`;
 * every other failure goes through `mapSignerError`. The cap retires its timer and
 * listener; the connection owner separately retains actual SDK work that outlives it.
 */
function capped<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (f: () => void) => {
      if (done) return;
      done = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      f();
    };
    const onAbort = () => finish(() => reject(named('AbortError', 'the request was aborted')));
    if (signal?.aborted) {
      work.catch(() => {});
      return onAbort();
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => finish(() => reject(named('TimeoutError', 'the signer did not answer within 5 minutes'))), SIGNER_TIMEOUT_MS);
    work.then(
      (v) => finish(() => resolve(v)),
      (e) => finish(() => reject(mapSignerError(e))),
    );
  });
}

/** signet-login types NIP-44 and NIP-46 as optional on its shared signer interface; a bunker signer always has both. */
function need<T>(part: T | undefined): T {
  if (part === undefined) throw new Error('this signer does not support the request');
  return part;
}

type OrdinarySignerRetirement = { stop(): void; done: Promise<void> };
const ordinarySigners = new Set<OrdinarySignerRetirement>();

/** One actual ordinary SDK connection lifetime, reserved before its lazy import.
 * Failed actual close is retained as a hold until page retirement. No caller's
 * capped result is allowed to erase that physical ownership. */
function ownOrdinarySigner(stop: () => void) {
  let yes!: () => void, no!: (error: unknown) => void, finished = false;
  let requestStop: (() => void) | null = stop;
  const done = new Promise<void>((resolve, reject) => { yes = resolve; no = reject; });
  void done.catch(() => {});
  const entry: OrdinarySignerRetirement = { stop: () => requestStop?.(), done };
  ordinarySigners.add(entry);
  return {
    finish(failed = false, cause?: unknown): void {
      if (finished) return; finished = true; requestStop = null;
      if (failed) no(cause);
      else { ordinarySigners.delete(entry); yes(); }
    },
  };
}

/** Private composition prerequisite only. The root must FIRST fence new ordinary
 * entry and drain actual setup/open/rekey/key-allocation work. This then stops
 * existing ordinary SDK owners and waits for real attempts, abandoned requests,
 * late acquired connections and actual close. It grants no profile/phase access.
 * Ordinary session close remains independent of abandoned request settlement. */
export async function retireOrdinarySignerConnections(): Promise<void> {
  const owned = [...ordinarySigners]; let failed = false, failure: unknown;
  const latch = (error: unknown): void => { if (!failed) { failed = true; failure = error; } };
  for (const owner of owned) { try { owner.stop(); } catch (error) { latch(error); } }
  await Promise.all(owned.map(owner => owner.done.catch(latch)));
  if (failed) throw failure;
}

/** Ordinary close keeps its responsiveness contract. Physical retirement owns
 * each actual SDK method promise, actual close and the retained private copy. */
function wrap(inner: BunkerSignerImpl, copy: Uint8Array, scope: SignerScope,
  owner: ReturnType<typeof ownOrdinarySigner>): BrowserSigner {
  let closed = false;
  const pending = new Set<Promise<void>>();
  const live = (): void => { if (closed) throw named('SignerUnavailable', 'this signer is closed'); };
  const call = <T>(f: () => Promise<T>): Promise<T> => {
    if (closed) return Promise.reject(named('SignerUnavailable', 'this signer is closed'));
    // Reserve BEFORE provider/method getters, including a reentrant close.
    let settled!: () => void;
    const physical = new Promise<void>(resolve => { settled = resolve; });
    pending.add(physical);
    let work: Promise<T>;
    try { work = Promise.resolve(f()); } catch (e) { work = Promise.reject(e); }
    const retire = (): void => { pending.delete(physical); settled(); };
    void work.then(retire, retire);
    return capped(work);
  };
  return {
    pubkey: inner.pubkey,
    scope,
    signEvent: (t: EventTemplate) => call(() => { const method = inner.signEvent; live(); return method.call(inner, t) as Promise<SignedEvent>; }),
    nip44: {
      encrypt: (peer, plaintext) => call(() => { const port = need(inner.nip44); live(); const method = port.encrypt; live(); return method.call(port, peer, plaintext); }),
      decrypt: (peer, ciphertext) => call(() => { const port = need(inner.nip44); live(); const method = port.decrypt; live(); return method.call(port, peer, ciphertext); }),
    },
    ping: () => call(() => { const port = need(inner.nip46); live(); const method = port.ping; live(); return method.call(port); }),
    // Best effort, on a deliberate Remove or give-up (01 §2): a Signet that does not answer holds up nothing, so this settles within LOGOUT_WAIT_MS however it goes.
    logout: () => withinLogoutWait(call(() => { const port = need(inner.nip46); live(); const method = port.logout; live(); return method.call(port); })),
    async close() {
      if (closed) return;
      closed = true; let failed = false, failure: unknown;
      try { await inner.close(); }
      catch (error) { failed = true; failure = error; throw error; }
      finally {
        const retired = (): void => { copy.fill(0); owner.finish(failed, failure); };
        // No new calls can enter after closed=true. Do not make ordinary close
        // wait for requests whose logical ceiling already returned to its UI.
        if (!pending.size) retired();
        else void Promise.allSettled([...pending]).then(retired);
      }
    },
  };
}

/** Closes and wipes a late connection while its ordinary caller stays prompt.
 * The caller separately registers this actual promise with its physical owner. */
function discardLate(attempt: Promise<BunkerSignerImpl>, copy: Uint8Array): Promise<void> {
  return attempt.then(
    async s => { try { await s.close(); } finally { copy.fill(0); } },
    () => { copy.fill(0); },
  );
}

/**
 * Runs one connection attempt under the 5-minute ceiling (14 §3), with a private copy of the client key: signet-login keeps the
 * array it is given and its own UI zeroes keys it owns, so the caller's key is never passed in and never zeroed here (01 §2).
 */
async function connect(
  client: ClientKey,
  scope: SignerScope,
  start: (copy: Uint8Array, abort: AbortSignal, lib: SignetLogin) => Promise<BunkerSignerImpl>,
  signal?: AbortSignal,
): Promise<{ signer: BrowserSigner; bunkerUri: string }> {
  if (signal?.aborted) throw named('AbortError', 'the pairing was aborted');
  const copy = client.secretKey.slice();
  const stop = new AbortController();
  let connected: BrowserSigner | null = null;
  const owner = ownOrdinarySigner(() => { stop.abort(); if (connected) void connected.close().catch(() => {}); });
  const relay = () => stop.abort();
  signal?.addEventListener('abort', relay, { once: true });
  try {
    const attempt = (async () => {
      // The library loads here, once, for every path; an abort that arrives while it loads stops before anything is sent with the key copy.
      const lib = await signetLogin();
      if (stop.signal.aborted) throw named('AbortError', 'the pairing was aborted');
      return start(copy, stop.signal, lib);
    })();
    try {
      const inner = await capped(attempt, stop.signal);
      if (stop.signal.aborted) throw named('AbortError', 'the pairing was aborted');
      const bunkerUri = inner.bunkerUri;
      if (stop.signal.aborted) throw named('AbortError', 'the pairing was aborted');
      connected = wrap(inner, copy, scope, owner);
      if (stop.signal.aborted) throw named('AbortError', 'the pairing was aborted');
      return { signer: connected, bunkerUri };
    } catch (e) {
      stop.abort(); // tell the library to stop waiting; if it still hands a signer back, close it and zero the copy
      if (connected) void connected.close().catch(() => {});
      else {
        const retirement = discardLate(attempt, copy);
        void retirement.then(() => owner.finish(), error => owner.finish(true, error));
      }
      throw e;
    }
  } finally {
    signal?.removeEventListener('abort', relay);
  }
}

/** A random 128-bit secret the signer echoes back to prove it is the peer we invited (NIP-46). */
function pairingSecret(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * App-initiated pairing (plan decision 9): hands a `nostrconnect://` URI to `onUri`, waits for the person to approve it in Signet,
 * and returns the signer with the `bunker://` URI to store for reconnecting. `client` is the NIP-46 client key, never a device key (01 §2).
 * The URI carries `perms`, a hard ceiling in My Signet (01 §2). The request timeout is 5 minutes, passed to signet-login (14 §3).
 */
export async function pairSigner(opts: {
  client: ClientKey;
  relays: readonly string[];
  origin: string;
  onUri: (uri: string) => void;
  signal?: AbortSignal;
  /** `identity` (default) asks for `SIGNER_PERMS`; `child` asks for `CHILD_SIGNER_PERMS` only (01 §2). */
  scope?: SignerScope;
}): Promise<{ signer: BrowserSigner; bunkerUri: string }> {
  const scope = opts.scope ?? 'identity';
  const perms = SCOPE_PERMS[scope];
  if (!perms) throw new TypeError(`unknown signer scope: ${String(scope)}`);
  return connect(
    opts.client,
    scope,
    async (copy, abort, { buildNostrConnectUri, createBunkerSignerFromNostrConnect }) => {
      const uri = buildNostrConnectUri({
        clientPubkeyHex: opts.client.pubkey,
        relayUrls: [...opts.relays],
        secret: pairingSecret(),
        perms: [...perms],
        appName: 'Fathom',
        appUrl: opts.origin,
      });
      opts.onUri(uri);
      return createBunkerSignerFromNostrConnect({ uri, clientSecretKey: copy, abortSignal: abort, timeoutMs: SIGNER_TIMEOUT_MS, requestTimeoutMs: SIGNER_TIMEOUT_MS });
    },
    opts.signal,
  );
}

/**
 * A stored `bunker://` link as a reconnect uses it: without its `secret` parameter, everything else as written (01 §2). The secret is the pairing's one-time proof. A signer that
 * answers a hand-off with a slot secret of its own (a Heartwood) refuses a reconnect that replays it, from the very client key it paired; with none, signet-login sends `connect` with
 * an empty secret and the signer knows the client by its key. The stored link is not changed: this runs only where it is used.
 */
export function withoutPairingSecret(bunkerUri: string): string {
  const q = bunkerUri.indexOf('?');
  if (q < 0) return bunkerUri;
  const hash = bunkerUri.indexOf('#', q);
  const tail = hash < 0 ? '' : bunkerUri.slice(hash);
  const kept = bunkerUri.slice(q + 1, hash < 0 ? undefined : hash).split('&').filter((part) => part !== '' && paramName(part) !== 'secret');
  return bunkerUri.slice(0, q) + (kept.length > 0 ? `?${kept.join('&')}` : '') + tail;
}
function paramName(part: string): string {
  const raw = part.split('=')[0]!.replace(/\+/g, ' ');
  try { return decodeURIComponent(raw); } catch { return raw; }
}

/**
 * Reconnects with the stored `bunker://` URI, minus its pairing `secret` (`withoutPairingSecret`), and the same client key, so Signet sees the same client (01 §2). Never `appName` or `appUrl`: without them
 * `connect` keeps two parameters, and My Signet does not label the connection "App" (01 §2, 14 §3). `scope` records which ceiling this stored pairing was made under (default `identity`). `timeoutMs` bounds the handshake and is clamped to the 5-minute cap (14 §3).
 */
export async function reconnectSigner(opts: { client: ClientKey; bunkerUri: string; timeoutMs?: number; scope?: SignerScope; signal?: AbortSignal }): Promise<BrowserSigner> {
  const timeoutMs = Math.min(opts.timeoutMs ?? SIGNER_TIMEOUT_MS, SIGNER_TIMEOUT_MS);
  const { signer } = await connect(opts.client, opts.scope ?? 'identity', (copy, _abort, lib) => lib.createBunkerSigner({ uri: withoutPairingSecret(opts.bunkerUri), clientSecretKey: copy, timeoutMs, requestTimeoutMs: SIGNER_TIMEOUT_MS }), opts.signal);
  return signer;
}

/**
 * The pasted-bunker path (01 §2): an identity session with no perms and no appName/appUrl, so it has no ceiling. The handshake is bounded by the
 * 5-minute cap (14 §3), so after a timeout the library closes its client and no half-open one keeps the key copy.
 */
export async function pairBunker(opts: { client: ClientKey; bunkerUri: string; signal?: AbortSignal }): Promise<{ signer: BrowserSigner; bunkerUri: string }> {
  return connect(opts.client, 'identity', (copy, _abort, lib) => lib.createBunkerSigner({ uri: opts.bunkerUri, clientSecretKey: copy, timeoutMs: SIGNER_TIMEOUT_MS, requestTimeoutMs: SIGNER_TIMEOUT_MS }), opts.signal);
}

const ALLOW_ALWAYS_PROBE = 'fathom: allow-always check';

/**
 * One NIP-44 encrypt-then-decrypt to the person's own key, at the end of sign-in (plan decision 9; 01 §2). Without "Allow always"
 * the signer refuses it: that surfaces as `SignerRejected`, for the caller to explain how to fix it. Any other failure keeps its name.
 */
export async function checkAllowAlways(signer: IdentitySigner & { scope?: SignerScope }): Promise<void> {
  // A child session's ceiling is sign_event:4465 only, so NIP-44 is always refused there (01 §2): asking would blame "Allow always" wrongly.
  if (signer.scope === 'child') throw new Error('checkAllowAlways is for identity sessions: a child session cannot do NIP-44');
  const sealed = await signer.nip44.encrypt(signer.pubkey, ALLOW_ALWAYS_PROBE);
  const opened = await signer.nip44.decrypt(signer.pubkey, sealed);
  if (opened !== ALLOW_ALWAYS_PROBE) throw named('SignerRejected', 'the signer returned a different text on decrypt');
}

/** The "can I reach my signer" check (01 §2): one NIP-46 `ping`, no prompt. */
export function ping(signer: BrowserSigner): Promise<void> {
  return signer.ping();
}
