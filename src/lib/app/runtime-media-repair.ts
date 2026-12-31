import type { Fathom } from '../core';
import type { Held } from '../core/ports';
import type { BlobUploadAuthResult } from '../core/sync/blob-upload-auth-types';
import { uploadRefusalStatus, type AttemptOutcome, type AttemptToken, type OutboxConfiguration, type OutboxSessionPort, type PreparedAttempt } from '../core/sync/outbox';
import { MIN_UPLOAD_CIPHERTEXT_BYTES, MAX_UPLOAD_CIPHERTEXT_BYTES } from '../core/sync/upload-limits';
import { captureMediaRepairPermission, emptyMediaRepairProgress, type ExplicitMediaRepairResult, type MediaRepairOptions } from './media-repair';
import { captureOwnedOperationPromises } from './owned-operation-promises';
import type { OutboxTransport, OutboxTransportAttachment } from './outbox-driver';
import type { RuntimeFactComparisonPorts } from './runtime-fact-comparison';
import type { Environment } from './runtime-ports';

export interface RuntimeMediaRepairPorts extends Omit<RuntimeFactComparisonPorts, 'load'> {
  mediaChoice(core: Fathom): boolean;
  load(attachment: OutboxTransportAttachment): Promise<OutboxTransport>;
}
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (cause: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); void promise.catch(() => {});
  return { promise, resolve, reject };
}
const NativeController = AbortController, abortNative = AbortController.prototype.abort, anyNative = AbortSignal.any;
const aborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;

/** Inert until the actual coordinator has installed its slot and observer. */
export function createRuntimeMediaRepair(ports: RuntimeMediaRepairPorts, options: unknown) {
  const answer = deferred<ExplicitMediaRepairResult>(), done = deferred<void>(), cancellation = new NativeController();
  let started = false, closed = false, answered = false, failed = false, failure: unknown, checking = false, adoptingAuth = false, cleanupStarted = false;
  let core: Fathom | null = null, env: Environment | null = null, selected: MediaRepairOptions | null = null, keyRevision: string | null = null;
  let outbox: OutboxSessionPort | null = null, configuration: OutboxConfiguration | null = null, prepared: PreparedAttempt | null = null;
  let token: AttemptToken | null = null, adoptingAttempt = false, transport: OutboxTransport | null = null, closingTransport: Promise<void> | null = null, network: Held | null = null;
  let offCore = () => {}, offEnv = () => {}, sending = false, authCalls = 0, progress = emptyMediaRepairProgress();
  const callbacks = new Set<Promise<void>>();
  const respond = (value: ExplicitMediaRepairResult): void => { if (!answered) { answered = true; answer.resolve(value); } };
  const refuse = (reason: Extract<ExplicitMediaRepairResult, { kind: 'refused' }>['reason']): void => respond({ kind: 'refused', reason, progress });
  const block = (reason: string): void => respond({ kind: 'blocked', reason, progress });
  function hold(cause: unknown): void {
    if (!failed) { failed = true; failure = cause; }
    try { ports.onError?.call(undefined, cause); } catch { /* Reporting grants no authority. */ }
  }
  const cleanup = (run: () => void): void => { try { run(); } catch (cause) { hold(cause); } };
  const admitted = (): boolean => !closed && !failed && ports.active() && !closed && !failed;
  function live(choice = true): boolean {
    if (!admitted() || !core || !env || !selected) return false;
    const current = ports.current; if (!admitted() || current.call(undefined) !== core || !admitted()) return false;
    const visible = env.visible; if (!admitted() || !visible.call(env) || !admitted()) return false;
    const online = env.online; if (!admitted() || !online.call(env) || !admitted()) return false;
    const snapshot = core.snapshot; if (!admitted()) return false; const view = snapshot.call(core);
    if (!admitted() || !view || view.ledger.record.eventId !== selected.expectedRecord) return false;
    const access = core.keyAccessRevision; if (!admitted() || access !== keyRevision) return false;
    if (choice) { const allowed = ports.mediaChoice; if (!admitted() || !allowed.call(undefined, core) || !admitted()) return false; }
    const latest = ports.current; return admitted() && latest.call(undefined) === core && admitted();
  }
  function releasePrepared(): void {
    if (adoptingAttempt) return;
    const value = token; token = null; prepared = null;
    if (value && outbox) cleanup(() => { const release = outbox!.release; release.call(outbox, value); });
  }
  function closeTransport(): Promise<void> {
    if (closingTransport) return closingTransport; if (!transport) return Promise.resolve();
    const actual = deferred<void>(); closingTransport = actual.promise;
    void Promise.resolve().then(() => { const close = transport!.close; return close.call(transport); }).then(actual.resolve, cause => { hold(cause); actual.reject(cause); });
    return actual.promise;
  }
  function beginClose(): void {
    if (!closed || cleanupStarted || adoptingAuth || adoptingAttempt) return;
    cleanupStarted = true;
    cleanup(() => abortNative.call(cancellation));
    releasePrepared(); cleanup(offCore); cleanup(offEnv); offCore = offEnv = () => {};
    void closeTransport().catch(() => {}); if (!started) done.resolve();
  }
  function close(): Promise<void> {
    if (!closed) { closed = true; refuse('cancelled'); options = undefined; }
    beginClose();
    return done.promise;
  }
  function retiring(): void { if (closed) return; try { ports.retiring(); } catch (cause) { hold(cause); } finally { void close(); } }
  function changed(): void {
    if (!started || closed || checking) return; checking = true;
    try { if (!live()) retiring(); } catch (cause) { hold(cause); retiring(); } finally { checking = false; }
  }
  function authorizeUpload(signal: AbortSignal): Promise<BlobUploadAuthResult> {
    const unavailable = (): BlobUploadAuthResult => ({ kind: 'unavailable', reason: 'cancelled' });
    if (closed || authCalls >= 1) return Promise.resolve(unavailable()); authCalls++;
    const logical = deferred<BlobUploadAuthResult>();
    const work = Promise.resolve().then(async () => {
      try {
        if (!sending || !token || !live() || aborted.call(signal)) { logical.resolve(unavailable()); return; }
        const owned = anyNative.call(AbortSignal, [signal, cancellation.signal]), actualToken = token;
        const begin = core!.beginBlobUploadAuthentication;
        if (!sending || !live() || aborted.call(owned) || token !== actualToken) { logical.resolve(unavailable()); return; }
        let physical!: ReturnType<typeof captureOwnedOperationPromises<BlobUploadAuthResult>>;
        adoptingAuth = true;
        try { const actual = begin.call(core, actualToken, owned); physical = captureOwnedOperationPromises(actual); }
        finally { adoptingAuth = false; beginClose(); }
        void physical.result.then(value => {
          try { logical.resolve(sending && token === actualToken && !aborted.call(owned) && live() ? value : unavailable()); }
          catch (cause) { hold(cause); retiring(); logical.resolve(unavailable()); }
        }, cause => { hold(cause); retiring(); logical.resolve(unavailable()); });
        void physical.settled.then(undefined, cause => { hold(cause); retiring(); logical.resolve(unavailable()); });
        const settled = await Promise.allSettled([physical.result, physical.settled]);
        for (const value of settled) if (value.status === 'rejected') { hold(value.reason); retiring(); }
      } catch (cause) { hold(cause); retiring(); logical.resolve(unavailable()); }
    });
    callbacks.add(work);
    void work.then(() => callbacks.delete(work), cause => { hold(cause); callbacks.delete(work); retiring(); logical.resolve(unavailable()); });
    return logical.promise;
  }
  async function run(): Promise<void> {
    try {
      if (!admitted()) { refuse('closed'); return; }
      selected = captureMediaRepairPermission(options, admitted); options = undefined;
      if (!selected) { refuse(closed ? 'cancelled' : 'permission-required'); return; }
      const current = ports.current; if (!admitted()) { refuse('cancelled'); return; } core = current.call(undefined);
      if (!admitted() || !core) { refuse('closed'); return; }
      const snapshot = core.snapshot; if (!admitted()) { refuse('cancelled'); return; } const view = snapshot.call(core);
      if (!admitted()) { refuse('cancelled'); return; } if (!view) { refuse('no-family'); return; }
      if (view.ledger.record.eventId !== selected.expectedRecord) { refuse('stale-record'); return; }
      if (view.ledger.record.storage.mode !== 2) { refuse('not-mode2'); return; }
      keyRevision = core.keyAccessRevision; if (!admitted()) { refuse('cancelled'); return; }
      const environment = ports.environment; if (!admitted()) { refuse('cancelled'); return; } env = environment.call(undefined);
      if (!live(false)) { refuse('cancelled'); return; }
      const choice = ports.mediaChoice; if (!admitted()) { refuse('cancelled'); return; }
      const allowed = choice.call(undefined, core); if (!admitted()) { refuse('cancelled'); return; }
      if (!allowed) { block('consent-unknown'); return; }
      const subscribeEnv = env.subscribe; if (!live()) { refuse('cancelled'); return; }
      offEnv = subscribeEnv.call(env, event => { if (event === 'hidden' || event === 'offline') retiring(); });
      if (!live()) { refuse('cancelled'); return; } const subscribe = core.subscribe; if (!live()) { refuse('cancelled'); return; } offCore = subscribe.call(core, changed);
      if (!live()) { refuse('cancelled'); return; } const getOutbox = core.outbox; if (!live()) { refuse('cancelled'); return; } outbox = getOutbox.call(core);
      if (!live()) { refuse('cancelled'); return; } const read = outbox.read; if (!live()) { refuse('cancelled'); return; }
      const queue = await read.call(outbox); if (!live()) { refuse('cancelled'); return; } configuration = queue.configuration;
      if (configuration.revision !== selected.configurationRevision) { refuse('stale-configuration'); return; }
      if (configuration.invalid.some(value => value.role === 'media')) { refuse('invalid-configuration'); return; }
      const endpoint = configuration.media.find(value => value.id === selected!.endpoint);
      if (!endpoint) { refuse('unconfigured-endpoint'); return; }
      const acquire = ports.acquireNetwork; if (!live()) { refuse('cancelled'); return; }
      if (acquire) { network = await acquire.call(undefined); if (!live()) { refuse('cancelled'); return; } }
      const prepare = core.prepareMediaRepair; if (!live()) { refuse('cancelled'); return; }
      const result = await prepare.call(core, { expectedRecord: selected.expectedRecord, configurationRevision: configuration.revision,
        endpoint: endpoint.id, sha256: selected.sha256, signal: cancellation.signal });
      if (result.kind === 'ready') {
        adoptingAttempt = true;
        try { prepared = result.attempt; token = prepared.token; } finally { adoptingAttempt = false; beginClose(); }
      }
      if (!live()) { releasePrepared(); refuse('cancelled'); return; }
      if (result.kind === 'refused') { refuse(result.reason); return; }
      if (result.kind === 'blocked') { block(result.reason); return; }
      const attempt = prepared!;
      if (attempt.payload.kind !== 'blob' || attempt.payload.sha256 !== selected.sha256 || attempt.key.type !== 'blob' || attempt.key.ref !== selected.sha256 ||
        attempt.endpoint.id !== endpoint.id || attempt.configurationRevision !== configuration.revision) throw Error('runtime media repair: invalid prepared ciphertext');
      const bytes = attempt.payload.bytes.byteLength;
      if (!Number.isSafeInteger(bytes) || bytes < MIN_UPLOAD_CIPHERTEXT_BYTES || bytes > MAX_UPLOAD_CIPHERTEXT_BYTES) { block('invalid-blob-size'); return; }
      progress = Object.freeze({ ...progress, prepared: 1 });
      const readClock = ports.clock; if (!live()) { refuse('cancelled'); return; } const clock = readClock.call(undefined); if (!live()) { refuse('cancelled'); return; }
      const readTimers = ports.timers; if (!live()) { refuse('cancelled'); return; } const timers = readTimers.call(undefined); if (!live()) { refuse('cancelled'); return; }
      const actualConfiguration = Object.freeze({ ...configuration, relays: Object.freeze([]), media: Object.freeze([endpoint]), invalid: Object.freeze([]) });
      const attachment: OutboxTransportAttachment = Object.freeze({ clock, timers, active: () => live(), configuration: () => live() ? actualConfiguration : null,
        authenticate: async () => ({ kind: 'unavailable' as const, reason: 'cancelled' as const }) });
      const load = ports.load; if (!live()) { refuse('cancelled'); return; } transport = await load.call(undefined, attachment); if (!live()) { refuse('cancelled'); return; }
      const send = transport.send; if (!live()) { refuse('cancelled'); return; }
      progress = Object.freeze({ ...progress, attempted: 1, attemptedBytes: bytes });
      let outcome: AttemptOutcome; sending = true;
      try { outcome = await send.call(transport, { endpoint: attempt.endpoint, payload: attempt.payload, authorizeUpload }, cancellation.signal); }
      finally { sending = false; }
      if (!live()) { refuse('cancelled'); return; }
      const kind = outcome.kind; if (!live()) { refuse('cancelled'); return; }
      // The publish lane has the one upload slot: no server was asked.
      const status = outcome.kind === 'refused' ? uploadRefusalStatus(outcome.note) : null;
      const slotBusy = outcome.kind === 'error' && outcome.code === 'upload-slot-busy';
      progress = Object.freeze({ ...progress, ...(kind === 'accepted' ? { accepted: 1 } : kind === 'refused' ? { refused: 1 } : kind === 'error' && !slotBusy ? { errors: 1 } : { unavailable: 1 }) });
      const complete = outbox.complete; if (!live()) { refuse('cancelled'); return; }
      const completed = await complete.call(outbox, token!, outcome); if (!live()) { refuse('cancelled'); return; }
      if (completed.kind === 'storage-error') { progress = Object.freeze({ ...progress, receiptErrors: 1 }); refuse('storage-error'); return; }
      progress = Object.freeze({ ...progress, ...(completed.kind === 'applied' ? { applied: 1 } : { ignored: 1 }) });
      respond({ kind: 'finished', progress, remotePossession: 'unverified', ...(status === null ? {} : { httpStatus: status }), ...(slotBusy ? { slotBusy } : {}) });
    } catch (cause) {
      if (!(closed && cause instanceof Error && cause.name === 'AbortError')) hold(cause);
      refuse('storage-error');
    } finally {
      retiring(); void close();
      while (callbacks.size) await Promise.allSettled([...callbacks]);
      try { await closeTransport(); } catch { /* Preserve the first exact physical failure. */ }
      while (callbacks.size) await Promise.allSettled([...callbacks]);
      cleanup(offCore); cleanup(offEnv); releasePrepared(); options = undefined;
      if (!failed && network) { try { const release = network.release; await release.call(network); network = null; } catch (cause) { hold(cause); } }
      if (failed) done.reject(failure); else done.resolve();
    }
  }
  const operation = Object.freeze({ result: answer.promise, settled: done.promise, cancel: retiring });
  return Object.freeze({ operation, start() { if (started || closed) return; started = true; void run(); }, changed, close });
}
