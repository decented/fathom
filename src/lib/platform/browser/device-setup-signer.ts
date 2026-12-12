import { getPublicKey } from 'nostr-tools/pure';
import { observeDeviceSetupSignerLifetime } from './device-setup-signer-retirement';
import type { BunkerSignerImpl } from 'signet-login';
import { HEX64, toHex } from '../../core/bytes';
import type { ClientKey } from '../../core/events/fact-event';
import type { EventTemplate, SignedEvent } from '../../core/ports';
import { captureBoundedJson } from '../../core/facts/json-capture';
import { isPlainObject } from '../../core/facts/content';
import { mapSignerError, SIGNER_PERMS, SIGNER_TIMEOUT_MS, withoutPairingSecret, type BrowserSigner } from './signer';

type Library = typeof import('signet-login');
const wipe = (bytes: Uint8Array): void => { Uint8Array.prototype.fill.call(bytes, 0); };
function named(name: 'AbortError' | 'TimeoutError' | 'SignerUnavailable', message: string): Error { return Object.assign(new Error(message), { name }); }
const aborted = (): Error => named('AbortError', 'device setup signer operation was cancelled');
function checkSignal(signal?: AbortSignal): void { if (signal?.aborted) throw aborted(); }
function checkUri(uri: unknown): asserts uri is string {
  if (typeof uri !== 'string' || uri.length > 8192 || !/^bunker:\/\/[0-9a-f]{64}(?:\?[^\u0000-\u0020\u007f]*)?$/.test(uri)) throw new TypeError('Invalid device setup bunker URI');
}
function ownClient(client: ClientKey): ClientKey {
  const raw = client.secretKey, pubkey = client.pubkey;
  if (!(raw instanceof Uint8Array) || Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!.call(raw) !== 32
    || typeof pubkey !== 'string' || !HEX64.test(pubkey)) throw new TypeError('Invalid device setup signer key');
  const copy = new Uint8Array(32); Uint8Array.prototype.set.call(copy, raw);
  try { if (getPublicKey(copy) !== pubkey) throw new TypeError('Device setup signer key mismatch'); return Object.freeze({ pubkey, secretKey: copy }) as ClientKey; }
  catch (error) { wipe(copy); throw error; }
}

/** The logical ceiling chooses the first error; settlement retains the actual work promise.
 * stop may initiate close, but never substitutes a detached cleanup for physical ownership. */
async function settleOwned<T>(work: Promise<T>, signal?: AbortSignal, stop?: (error: unknown) => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined, onAbort: (() => void) | undefined;
  const logical = new Promise<T>((resolve, reject) => {
    let done = false;
    const finish = (failed: boolean, value: T | unknown): void => {
      if (done) return; done = true;
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
      if (failed) { try { stop?.(value); } catch { /* retain the chosen operation failure */ } reject(value); } else resolve(value as T);
    };
    onAbort = () => finish(true, aborted());
    if (signal?.aborted) onAbort();
    else {
      signal?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => finish(true, named('TimeoutError', 'device setup signer did not answer within five minutes')), SIGNER_TIMEOUT_MS);
    }
    // Attach even for an already-aborted signal; every actual rejection remains observed.
    work.then(value => finish(false, value), error => {
      let mapped: unknown = error; try { mapped = mapSignerError(error); } catch { /* retain hostile/falsy provider causes */ }
      finish(true, mapped);
    });
  });
  try { return await logical; }
  catch (error) { await work.then(() => {}, () => {}); throw error; }
  finally { if (timer !== undefined) clearTimeout(timer); if (onAbort) signal?.removeEventListener('abort', onAbort); }
}

function wrapOwned(inner: BunkerSignerImpl, copy: Uint8Array, finish: ReturnType<typeof observeDeviceSetupSignerLifetime>, signal?: AbortSignal): BrowserSigner {
  let closed = false, failed = false, failure: unknown, actualClose: Promise<void> | null = null, closing: Promise<void> | null = null;
  const pending = new Set<Promise<unknown>>();
  let cleanupFailed = false, cleanupFailure: unknown;
  const latch = (error: unknown): unknown => { if (!failed) { failed = true; failure = error; } return failure; };
  const beginClose = (): Promise<void> => {
    closed = true;
    if (!actualClose) {
      actualClose = Promise.resolve().then(() => inner.close()).catch(error => { cleanupFailed = true; cleanupFailure = error; throw latch(error); });
      void actualClose.catch(() => {});
    }
    return actualClose;
  };
  const live = (): void => { if (failed) throw failure; if (closed) throw named('SignerUnavailable', 'device setup signer is closed'); checkSignal(signal); };
  const call = <T>(start: () => Promise<T>): Promise<T> => {
    if (failed) return Promise.reject(failure);
    if (closed) return Promise.reject(named('SignerUnavailable', 'device setup signer is closed'));
    // Registration precedes method lookup and provider dispatch, including abandoned calls.
    const raw = Promise.resolve().then(() => { live(); return start(); });
    const operation = settleOwned(raw, signal, error => { latch(error); void beginClose(); })
      .then(result => { live(); return result; })
      .catch(async error => {
        const first = latch(error);
        // Await the actual close, never the enclosing close() which drains this operation.
        await beginClose().then(() => {}, () => {}); throw first;
      }).finally(() => { pending.delete(operation); });
    pending.add(operation); void operation.catch(() => {}); return operation;
  };
  const pubkey = inner.pubkey;
  if (typeof pubkey !== 'string' || !HEX64.test(pubkey)) throw new TypeError('Invalid device setup signer identity');
  return Object.freeze({
    pubkey, scope: 'identity' as const,
    signEvent(template: EventTemplate) {
      try {
        live(); const invalid = (): never => { throw new TypeError('Invalid device setup signing template'); };
        const owned = captureBoundedJson(template, live, invalid);
        if (!isPlainObject(owned) || Object.keys(owned).length !== 4 || ![4461, 4464, 4469].includes(owned.kind as number)
          || !Number.isSafeInteger(owned.created_at) || (owned.created_at as number) < 0 || typeof owned.content !== 'string' || !Array.isArray(owned.tags)
          || owned.tags.some(tag => !Array.isArray(tag) || tag.some(value => typeof value !== 'string'))) invalid();
        return call(() => { const method = inner.signEvent; live(); return method.call(inner, owned as unknown as EventTemplate) as Promise<SignedEvent>; });
      } catch (error) { const rejected = Promise.reject(latch(error)); void rejected.catch(() => {}); return rejected; }
    },
    nip44: Object.freeze({
      encrypt: (peer: string, plaintext: string) => call(() => { const port = inner.nip44; live(); const method = port?.encrypt; live(); if (!port || !method) throw new TypeError('Signer lacks NIP44'); return method.call(port, peer, plaintext); }),
      decrypt: (peer: string, ciphertext: string) => call(() => { const port = inner.nip44; live(); const method = port?.decrypt; live(); if (!port || !method) throw new TypeError('Signer lacks NIP44'); return method.call(port, peer, ciphertext); }),
    }),
    ping: () => call(() => { const port = inner.nip46; live(); const method = port?.ping; live(); if (!port || !method) throw new TypeError('Signer lacks NIP46'); return method.call(port); }),
    close(): Promise<void> {
      if (!closing) {
        const stop = beginClose();
        closing = (async () => {
          try {
            while (pending.size) await Promise.allSettled([...pending]);
            await stop.then(() => {}, () => {});
            if (failed) throw failure;
          } finally { try { wipe(copy); } catch (error) { if (!cleanupFailed) { cleanupFailed = true; cleanupFailure = error; } throw error; } finally { finish(cleanupFailed, cleanupFailure); } }
        })();
        void closing.catch(() => {});
      }
      return closing;
    },
  });
}

async function connectOwned(client: ClientKey, signal: AbortSignal | undefined,
  start: (lib: Library, owned: ClientKey, abort: AbortSignal) => Promise<BunkerSignerImpl>) {
  checkSignal(signal); const owned = ownClient(client), stop = new AbortController(), finish = observeDeviceSetupSignerLifetime();
  let cleanupFailed = false, cleanupFailure: unknown;
  const relay = (): void => stop.abort();
  let inner: BunkerSignerImpl | null = null, transferred = false;
  const actual = Promise.resolve().then(async () => {
    checkSignal(signal); const lib = await import('signet-login'); checkSignal(signal); checkSignal(stop.signal);
    const result = await start(lib, owned, stop.signal); inner = result; return result;
  });
  try {
    signal?.addEventListener('abort', relay, { once: true });
    const connected = await settleOwned(actual, signal, () => stop.abort());
    checkSignal(signal); const bunkerUri = connected.bunkerUri;
    checkUri(bunkerUri);
    const signer = wrapOwned(connected, owned.secretKey, finish, signal); checkSignal(signal);
    transferred = true; return Object.freeze({ signer, bunkerUri });
  } catch (error) {
    stop.abort();
    // settleOwned already drains the real attempt, including a connection resolving after abort.
    await actual.then(() => {}, () => {});
    const retained = inner as BunkerSignerImpl | null;
    if (retained) { try { await retained.close(); } catch (cleanupError) { cleanupFailed = true; cleanupFailure = cleanupError; } }
    throw error;
  } finally {
    try { signal?.removeEventListener('abort', relay); }
    finally { if (!transferred) { try { wipe(owned.secretKey); } finally { finish(cleanupFailed, cleanupFailure); } } }
  }
}

/** Private camera setup adapter; ordinary sessions keep their separate responsiveness contract.
 * No connection/request timeout or cancellation releases actual attempt/late-close ownership. */
export async function reconnectDeviceSetupSigner(args: { client: ClientKey; bunkerUri: string; signal?: AbortSignal }): Promise<BrowserSigner> {
  const client = args.client, signal = args.signal;
  const stored = args.bunkerUri; checkUri(stored); const uri = withoutPairingSecret(stored); // a reconnect never resends the pairing secret (01 §2)
  const connected = await connectOwned(client, signal, (lib, owned, abort) => {
    const create = lib.createBunkerSigner; checkSignal(abort);
    return create.call(lib, { uri, clientSecretKey: owned.secretKey, timeoutMs: SIGNER_TIMEOUT_MS, requestTimeoutMs: SIGNER_TIMEOUT_MS });
  });
  try { checkSignal(signal); return connected.signer; }
  catch (error) { try { await connected.signer.close(); } catch { /* preserve abort */ } throw error; }
}

export async function pairDeviceSetupSigner(args: { client: ClientKey; relays: readonly string[]; origin: string; onUri(uri: string): void; signal?: AbortSignal }) {
  const client = args.client, signal = args.signal, origin = args.origin, onUri = args.onUri, input = args.relays;
  if (!Array.isArray(input) || typeof origin !== 'string' || origin.length > 8192 || typeof onUri !== 'function') throw new TypeError('Invalid device setup pairing context');
  const count = input.length, relays: string[] = [];
  if (count < 1 || count > 16) throw new TypeError('Invalid device setup signer relays');
  for (let index = 0; index < count; index++) {
    const property = Object.getOwnPropertyDescriptor(input, String(index));
    if (!property || !Object.hasOwn(property, 'value') || typeof property.value !== 'string' || property.value.length < 1 || property.value.length > 8192) throw new TypeError('Invalid device setup signer relay');
    relays.push(property.value);
  }
  if (input.length !== count) throw new TypeError('Changed device setup signer relays');
  const connected = await connectOwned(client, signal, async (lib, owned, abort) => {
    const build = lib.buildNostrConnectUri; checkSignal(abort); const create = lib.createBunkerSignerFromNostrConnect; checkSignal(abort);
    const secret = crypto.getRandomValues(new Uint8Array(16)); let uri: string;
    try { checkSignal(abort); uri = build.call(lib, { clientPubkeyHex: owned.pubkey, relayUrls: relays, secret: toHex(secret), perms: [...SIGNER_PERMS], appName: 'Fathom', appUrl: origin }); }
    finally { wipe(secret); }
    checkSignal(abort); onUri(uri); checkSignal(abort);
    return create.call(lib, { uri, clientSecretKey: owned.secretKey, abortSignal: abort, timeoutMs: SIGNER_TIMEOUT_MS, requestTimeoutMs: SIGNER_TIMEOUT_MS });
  });
  try { checkSignal(signal); return connected; }
  catch (error) { try { await connected.signer.close(); } catch { /* preserve abort */ } throw error; }
}
