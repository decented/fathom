import type { BoundNegentropyOperation,BoundNegentropySummary } from './finite-negentropy-binding';
import type { NegentropyExchangeReply, NegentropyQueryScope } from './finite-negentropy-types';
import { captureNegentropyFrame,negentropyHex } from './finite-negentropy-parser';
import { captureNegentropySummary,decodeNegentropyHex } from './sync-worker-negentropy-protocol';
import type { FiniteFactBatchReply, FiniteFactReceiveSummary, FiniteFactReceiveTransportOperation } from '../../app/finite-receive';
import { verifySignedEvent } from '../../core/events/event';
import { KIND_FACT, readFactTags } from '../../core/events/fact-event';
import { noticeShape } from '../../core/events/notice-shape';
import { parseWire, wireJson } from '../../core/events/wire';
import { LIVE_SUBSCRIPTIONS_MAX } from '../../core/sync/finite-receive-types';
import type { DeviceAuthResult, DeviceAuthRequest } from '../../core/sync/relay-protocol';
import type { AttemptOutcome } from '../../core/sync/outbox';
import { RelayPhysicalWork } from '../../core/sync/relay-physical';
import type { BlossomUploadAuthReply, BlossomUploadInput, UploadOperation } from './blossom-upload-types';
import type { BlobFetchOutcome, BlossomFetchInput, FetchOperation } from './blossom-fetch-types';
import type { BlossomDeleteInput } from './blossom-delete';
import type { CalendarReadOperation, IdentityPublicationOutcome, OwnedRelayPublication, PhysicallyOwnedRelayBinding, RelayBinding } from './relay-binding';
import { PCAL_DELETE_KIND, PCAL_ENTRY_KIND, PCAL_META_KIND, readPcalTags } from '../../core/calendar/pcal-wire';
import type { CalendarReadResult, CalendarReadStop } from '../../app/calendar-transport';
import type { SignedEvent } from '../../core/ports';
import { browserEndpointCodec } from './sync-endpoint';
import { parseHostSyncMessage, parseWorkerSyncMessage, sameWorkerScope, type WorkerScope, type WorkerSyncMessage } from './sync-worker-protocol';

interface BaseOperation { request: string; endpoint: string; cancellation: AbortController }
interface EventOperation extends BaseOperation {
  kind: 'event'; auth: Map<string, { complete(result: DeviceAuthResult): void }>;
  eventId: string; owned: boolean;
  /** `identity`: spec 05 §6, an identity-addressed wrap. `calendar`: spec 09 B.4, a granted private calendar event. Both go on their own unauthenticated
   * connection with no AUTH; `device` is the device-authenticated one. */
  role: 'device' | 'identity' | 'calendar'; resultSent: boolean;
  /** A calendar publication's signer, whose grant it needs. */
  pub?: string; failureSent: boolean; constructing: boolean; handle: OwnedRelayPublication<IdentityPublicationOutcome> | null;
}
interface BlobOperation extends BaseOperation {
  kind: 'blob'; sha256: string; declaredSize: number; handle: UploadOperation | null; resultSent: boolean; authRequested: boolean;
  auth: { id: string; complete(result: BlossomUploadAuthReply): void } | null;
}
/** Spec 05 §6 (M4 task 8): one `GET /<sha256>` from a media server. */
interface FetchOperationState extends BaseOperation {
  kind: 'fetch'; sha256: string; declaredSize: number; handle: FetchOperation | null; resultSent: boolean;
}
interface QueryOperation extends BaseOperation {
  kind: 'query'; live: boolean; identity?: boolean; auth: Map<string, { complete(result: DeviceAuthResult): void }>;
  handle: FiniteFactReceiveTransportOperation | null; resultSent: boolean; lastSequence: number;
  batch: { sequence: number; complete(reply: FiniteFactBatchReply): void } | null;
}
interface NegOperation extends BaseOperation {
  kind:'neg';auth:Map<string,{complete(result:DeviceAuthResult):void}>;authIds:Set<string>;
  handle:BoundNegentropyOperation|null;resultSent:boolean;failureSent:boolean;constructing:boolean;lastSequence:number;
  exchange:{sequence:number;complete(reply:NegentropyExchangeReply):void}|null;
}
/** Spec 09 B.8: one reader filter on the calendar connection, for a granted key. */
interface CalendarReadState extends BaseOperation { kind: 'calendar-read'; pub: string; handle: CalendarReadOperation | null; resultSent: boolean }
type Operation = EventOperation | BlobOperation | FetchOperationState | QueryOperation | NegOperation | CalendarReadState;
/** Calendar reads at once in one Worker; more are answered `busy`. Each holds one of the pool's four sockets while it runs. */
const CALENDAR_READS_MAX = 2;
const ENTRY_ADDRESS = /^30871:([0-9a-f]{64}):[0-9a-f]{32}$/;
/** Spec 09 B.3/B.4: a 30871/30872 with exactly the `d` and `n` tags and string content, or the entry's kind 5 (empty content, exactly
 * `["a","30871:<its own signer>:<32 hex>"]` then `["k","30871"]`). Who signed it is checked against the grants separately. */
/** Device and identity keys one Worker keeps (M6), and the pool views whose grants it holds at once. */
const PROTECTED_KEYS_MAX = 4096, CALENDAR_VIEWS_MAX = 16;
function calendarShape(event: SignedEvent): boolean {
  if (event.kind === PCAL_ENTRY_KIND || event.kind === PCAL_META_KIND) return typeof event.content === 'string' && !!readPcalTags(event);
  if (event.kind !== PCAL_DELETE_KIND || event.content !== '' || event.tags.length !== 2) return false;
  const [a, k] = event.tags;
  const address = a?.length === 2 && a[0] === 'a' ? ENTRY_ADDRESS.exec(a[1]!) : null;
  return !!address && address[1] === event.pubkey && k?.length === 2 && k[0] === 'k' && k[1] === String(PCAL_ENTRY_KIND);
}
export interface SyncWorkerServicePorts {
  build: string;
  /** `transfer` lists the buffers the message hands over (a fetched blob), so a large body is moved, not copied. */
  post(message: WorkerSyncMessage, transfer?: readonly ArrayBuffer[]): void;
  binding(input: { instance: string; authenticate(request: DeviceAuthRequest, signal: AbortSignal): Promise<DeviceAuthResult> }): RelayBinding & Partial<Pick<PhysicallyOwnedRelayBinding, 'beginSend' | 'beginIdentityPublication' | 'beginCalendarPublication' | 'calendarRead' | 'retired'>>;
  upload?(input: BlossomUploadInput, authorize: (signal: AbortSignal) => Promise<BlossomUploadAuthReply>, signal: AbortSignal): UploadOperation;
  download?(input: BlossomFetchInput, signal: AbortSignal): FetchOperation;
  /** Spec 05 §7: one authenticated Blossom delete (`blossom-delete.ts`); never throws. */
  deleteBlob?(input: BlossomDeleteInput, signal: AbortSignal): Promise<AttemptOutcome>;
}

/** Ciphertext-only worker. Private publication/upload results do not free physical reservations. */
export function createSyncWorkerService(ports: SyncWorkerServicePorts): { receive(value: unknown): void; close(): Promise<void> } {
  let scope: WorkerScope | null = null, binding: ReturnType<SyncWorkerServicePorts['binding']> | null = null, closed = false, authSerial = 0;
  let offConnection = (): void => {};
  const lifetime = new RelayPhysicalWork();
  let retirement: { scope: WorkerScope; request: string } | null = null;
  const relays = new Set<string>(), media = new Set<string>(), operations = new Map<string, Operation>();
  /** Spec 09 B.4: this scope's calendar grants, per pool view: calendar key → its share's relays. Each `calendar-grants` replaces its own view's; none until one arrives. */
  const grants = new Map<string, Map<string, ReadonlySet<string>>>();
  /**
   * Spec 09 B.4 (M6): keys that are a device's or an identity's, never a calendar key's. The page declares them (`calendar-protect`), and the Worker learns them from
   * what it carries: the signer of a fact or a device deletion, of an AUTH event, and the recipient of a gift-wrap read. Add-only; past its bound every calendar
   * grant fails closed.
   */
  const protectedKeys = new Set<string>();
  let protectSaturated = false;
  /** A calendar key may use this relay: not a device or identity key, granted for it by some view, and configured. */
  const granted = (pub: string, endpoint: string): boolean => !protectSaturated && !protectedKeys.has(pub) && relays.has(endpoint)
    && [...grants.values()].some((view) => !!view.get(pub)?.has(endpoint));
  /** Calendar work a grant no longer covers stops (spec 09 B.4). */
  function revokeUngranted(): void {
    for (const operation of [...operations.values()]) {
      if (operation.kind === 'calendar-read' && !granted(operation.pub, operation.endpoint)) cancelOperation(operation);
      else if (operation.kind === 'event' && operation.role === 'calendar' && !(operation.pub !== undefined && granted(operation.pub, operation.endpoint))) cancelOperation(operation);
    }
  }
  function protect(keys: Iterable<unknown>): void {
    let added = false;
    for (const key of keys) {
      if (typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key) || protectedKeys.has(key)) continue;
      if (protectedKeys.size >= PROTECTED_KEYS_MAX) protectSaturated = true; else protectedKeys.add(key);
      added = true;
    }
    if (!added) return;
    for (const view of grants.values()) for (const key of [...view.keys()]) if (protectSaturated || protectedKeys.has(key)) view.delete(key);
    revokeUngranted();
  }
  /** The recipient of a gift-wrap read (a device's or the identity's key). */
  const learnFilter = (filter: unknown): void => {
    try {
      const f = filter as { kinds?: unknown; '#p'?: unknown };
      if (Array.isArray(f.kinds) && f.kinds.length === 1 && f.kinds[0] === 1059 && Array.isArray(f['#p'])) protect(f['#p']);
    } catch { /* not a filter */ }
  };
  /** The signer of an AUTH event the page signed for this device. */
  const learnAuth = (result: { kind: string; eventWire?: string }): void => {
    if (result.kind !== 'signed' || typeof result.eventWire !== 'string') return;
    try { const event = JSON.parse(result.eventWire) as { pubkey?: unknown }; protect([event.pubkey]); } catch { /* not an event */ }
  };
  /** Blossom deletes in flight (spec 05 §7), by request. */
  const deletes = new Map<string, AbortController>();
  /** Device sockets that became ready with no publication on them yet: endpoint → connection id. */
  const unnotified = new Map<string, string>(), told = new Map<string, string>();
  const safe = (fn: () => void): void => {
    try { void lifetime.observe(fn, true); } catch { /* Exact uncertainty is retained; other cleanup continues. */ }
  };
  function lookup<T>(read: () => T): T | undefined {
    try { return lifetime.call(read); } catch { return undefined; }
  }
  function ownTerminal(handle: { readonly settled: Promise<void> }): void {
    const terminal = handle.settled;
    if (!terminal || typeof terminal.then !== 'function') throw Error('Missing actual service operation retirement');
    void lifetime.observe(() => terminal, true);
  }
  function ownBinding(current: ReturnType<SyncWorkerServicePorts['binding']>): void {
    const terminal = current.retired;
    if (!terminal || typeof terminal.then !== 'function') {
      lifetime.fail(Error('Missing actual binding pool retirement'));
      return;
    }
    void lifetime.observe(() => terminal, true);
  }
  function retirePool(request: string): void {
    if (closed || retirement || !scope) return;
    const owner = { scope: { ...scope }, request }; retirement = owner;
    const reply = (type: 'pool-retired' | 'pool-retirement-failed'): void => {
      if (retirement !== owner) return;
      retirement = null;
      try { ports.post({ type, ...owner }); } catch { /* No retry or alternate positive proof. */ }
    };
    void lifetime.settled.then(() => reply('pool-retired'), () => reply('pool-retirement-failed'));
    void stop();
  }
  /** init/configure allowlists must already be conservative canonical endpoints. */
  function allowlists(message: { relays: string[]; media: string[] }): boolean {
    const normalized = browserEndpointCodec.normalize({ mode: 2, relays: message.relays, media: message.media });
    return !(normalized.invalid.length || normalized.relays.length !== message.relays.length || normalized.media.length !== message.media.length
      || message.relays.some((endpoint) => !normalized.relays.some((target) => target.id === endpoint))
      || message.media.some((endpoint) => !normalized.media.some((target) => target.id === endpoint) || !browserEndpointCodec.mediaAuthHost?.(endpoint)));
  }
  function cancelOperation(operation: Operation): void {
    if (operation.kind === 'event') finishEvent(operation, { kind: 'unavailable', reason: 'cancelled' });
    else if (operation.kind === 'blob') cancelBlob(operation, 'cancelled');
    else if (operation.kind === 'fetch') cancelFetch(operation, 'cancelled');
    else if (operation.kind === 'query') cancelQuery(operation);
    else if (operation.kind === 'calendar-read') cancelCalendarRead(operation);
    else cancelNeg(operation);
  }
  function post(message: WorkerSyncMessage, transfer?: readonly ArrayBuffer[]): void { if (!closed) { try { if (transfer) ports.post(message, transfer); else ports.post(message); } catch { void close(); } } }
  function finishEvent(operation: EventOperation, outcome: AttemptOutcome, answered = true): void {
    if (operations.get(operation.request) !== operation || operation.resultSent) return;
    operation.resultSent = true;
    if (!operation.owned) operations.delete(operation.request);
    for (const request of [...operation.auth.values()]) request.complete({ kind: 'unavailable', reason: 'cancelled' });
    operation.auth.clear(); safe(() => operation.cancellation.abort());
    if (scope && answered) {
      const message: WorkerSyncMessage = { type: operation.owned ? 'publication-result' : 'result', scope, request: operation.request, outcome };
      post(parseWorkerSyncMessage(message) ? message : { type: operation.owned ? 'publication-result' : 'result', scope, request: operation.request, outcome: { kind: 'error', code: 'protocol' } });
    }
  }
  function publicationFailure(operation: EventOperation): void {
    if (operations.get(operation.request) !== operation || operation.failureSent) return;
    operation.failureSent = true;
    // No relay answered this, so no result goes: the host would take one for a relay's answer. The failure alone ends it unconfirmed (spec 05 §6).
    finishEvent(operation, { kind: 'error', code: 'protocol' }, false);
    // A fixed bounded failure crosses IPC. Arbitrary cleanup causes remain private.
    if (scope) post({ type: 'publication-retirement-failed', scope, request: operation.request });
  }
  function publicationSettled(operation: EventOperation): void {
    if (operations.get(operation.request) !== operation || operation.failureSent || operation.constructing) return;
    if (!operation.resultSent) finishEvent(operation, { kind: 'error', code: 'protocol' });
    if (operation.failureSent || operations.get(operation.request) !== operation) return;
    operations.delete(operation.request);
    if (scope) post({ type: 'publication-settled', scope, request: operation.request });
    if (operation.role === 'device') tellOpened(operation.endpoint);
  }
  /** Tells the page of a device socket no ordinary publication reported, once. Not while a gift wrap has it: the outbox would take that publication for old work. */
  function tellOpened(endpoint: string): void {
    const connectionId = unnotified.get(endpoint);
    if (!scope || connectionId === undefined || told.get(endpoint) === connectionId || !relays.has(endpoint)
      || [...operations.values()].some((value) => value.kind === 'event' && value.role === 'device' && value.endpoint === endpoint)) return;
    told.set(endpoint, connectionId); post({ type: 'opened', scope, endpoint, connectionId });
  }
  function beginPublication(operation: EventOperation, eventId: string, eventWire: string): void {
    try { lifetime.call(() => {
      // Admission precedes callback-bearing method lookup and construction.
      const current = binding, method = operation.role === 'identity' ? current?.beginIdentityPublication : operation.role === 'calendar' ? current?.beginCalendarPublication : current?.beginSend;
      if (closed || operations.get(operation.request) !== operation) return;
      if (operation.resultSent) { publicationSettled(operation); return; }
      if (!method) { finishEvent(operation, { kind: 'error', code: 'protocol' }); publicationSettled(operation); return; }
      operation.constructing = true;
      const input = { endpoint: operation.endpoint, eventId, eventWire };
      // An identity-addressed wrap or a calendar event never goes over the device-authenticated socket, and carries no AUTH callback.
      const handle: OwnedRelayPublication<IdentityPublicationOutcome> = operation.role !== 'device'
        ? (method as PhysicallyOwnedRelayBinding['beginIdentityPublication']).call(current, input, operation.cancellation.signal)
        : (method as PhysicallyOwnedRelayBinding['beginSend']).call(current, input, operation.cancellation.signal, (request, signal) => authenticateFor(operation, request, signal));
      operation.handle = handle; operation.constructing = false;
      // Adopt the real terminal even if the factory reentered cancel/close.
      ownTerminal(handle);
      const settled = handle.settled;
      if (!settled || typeof settled.then !== 'function') throw Error('Missing actual publication retirement');
      try {
        // A ready logical result must be observed before its ready physical terminal.
        const result = handle.result;
        if (!result || typeof result.then !== 'function') throw Error('Missing actual publication result');
        void lifetime.observe(() => Promise.resolve(result).then(value => finishEvent(operation, value.kind === 'unavailable' && value.reason === 'authentication-required'
          ? { kind: 'unavailable', reason: 'authorization-unavailable' } : value), () => finishEvent(operation, { kind: 'error', code: 'connection' })), true);
      } finally {
        // Even failed result reflection cannot discard a known actual terminal.
        void Promise.resolve(settled).then(() => publicationSettled(operation), () => publicationFailure(operation));
      }
    }); } catch (cause) { lifetime.fail(cause); operation.constructing = false; publicationFailure(operation); }
  }
  function calendarReadResult(operation: CalendarReadState, value: CalendarReadResult): void {
    if (operations.get(operation.request) !== operation || operation.resultSent) return;
    operation.resultSent = true;
    safe(() => operation.cancellation.abort());
    if (scope) {
      const message: WorkerSyncMessage = { type: 'calendar-read-result', scope, request: operation.request, stop: value.stop, events: [...value.events] };
      post(parseWorkerSyncMessage(message) ? message : { type: 'calendar-read-result', scope, request: operation.request, stop: 'failed', events: [] });
    }
  }
  function cancelCalendarRead(operation: CalendarReadState, stop: CalendarReadStop = 'cancelled'): void {
    calendarReadResult(operation, { stop, events: [] });
    safe(() => operation.handle?.cancel());
  }
  function calendarReadSettled(operation: CalendarReadState): void {
    if (operations.get(operation.request) !== operation) return;
    // A faulty binding cannot settle without an answer; the read still counts against the limit until its socket has retired.
    if (!operation.resultSent) calendarReadResult(operation, { stop: 'failed', events: [] });
    operations.delete(operation.request);
  }
  function blobResult(operation: BlobOperation, outcome: AttemptOutcome): void {
    if (operations.get(operation.request) !== operation || operation.resultSent) return;
    operation.resultSent = true;
    operation.auth?.complete({ kind: 'unavailable' }); operation.auth = null;
    safe(() => operation.cancellation.abort());
    if (scope) {
      const message: WorkerSyncMessage = { type: 'upload-result', scope, request: operation.request, sha256: operation.sha256, declaredSize: operation.declaredSize, outcome };
      post(parseWorkerSyncMessage(message) ? message : { ...message, outcome: { kind: 'error', code: 'protocol' } });
    }
  }
  function cancelBlob(operation: BlobOperation, reason: 'cancelled' | 'closed'): void {
    blobResult(operation, { kind: 'unavailable', reason });
    safe(() => operation.handle?.cancel(reason));
  }
  function blobSettled(operation: BlobOperation): void {
    if (operations.get(operation.request) !== operation) return;
    // A faulty factory cannot turn physical completion without an outcome into acceptance.
    if (!operation.resultSent) blobResult(operation, { kind: 'error', code: 'protocol' });
    operations.delete(operation.request);
    if (scope) post({ type: 'upload-settled', scope, request: operation.request, sha256: operation.sha256, declaredSize: operation.declaredSize });
  }
  function fetchResult(operation: FetchOperationState, outcome: BlobFetchOutcome): void {
    if (operations.get(operation.request) !== operation || operation.resultSent) return;
    operation.resultSent = true;
    safe(() => operation.cancellation.abort());
    if (scope) {
      const message: WorkerSyncMessage = { type: 'download-result', scope, request: operation.request, sha256: operation.sha256, declaredSize: operation.declaredSize, outcome };
      if (parseWorkerSyncMessage(message)) post(message, outcome.kind === 'fetched' ? [outcome.body] : undefined);
      else post({ ...message, outcome: { kind: 'error', code: 'protocol' } });
    }
  }
  function cancelFetch(operation: FetchOperationState, reason: 'cancelled' | 'closed'): void {
    fetchResult(operation, { kind: 'unavailable', reason });
    safe(() => operation.handle?.cancel(reason));
  }
  function fetchSettled(operation: FetchOperationState): void {
    if (operations.get(operation.request) !== operation) return;
    // A faulty factory cannot turn physical completion without an outcome into a blob.
    if (!operation.resultSent) fetchResult(operation, { kind: 'error', code: 'protocol' });
    operations.delete(operation.request);
    if (scope) post({ type: 'download-settled', scope, request: operation.request, sha256: operation.sha256, declaredSize: operation.declaredSize });
  }
  function queryResult(operation: QueryOperation, result: FiniteFactReceiveSummary): void {
    if (operations.get(operation.request) !== operation || operation.resultSent) return;
    operation.resultSent = true;
    for (const auth of [...operation.auth.values()]) auth.complete({ kind: 'unavailable', reason: 'cancelled' });
    operation.auth.clear(); operation.batch?.complete('unavailable'); operation.batch = null;
    safe(() => operation.cancellation.abort());
    if (scope) {
      const message: WorkerSyncMessage = { type: 'query-result', scope, request: operation.request, result };
      post(parseWorkerSyncMessage(message) ? message : { ...message, result: { stop: { kind: 'error', code: 'protocol' }, receivedEvents: 0, receivedBytes: 0, deliveredEvents: 0, relayComplete: 'unverified' } });
    }
  }
  function cancelQuery(operation: QueryOperation): void {
    queryResult(operation, { stop: { kind: 'unavailable', reason: 'cancelled' }, receivedEvents: 0, receivedBytes: 0, deliveredEvents: 0, relayComplete: 'unverified' });
    safe(() => operation.handle?.cancel());
  }
  function querySettled(operation: QueryOperation): void {
    if (operations.get(operation.request) !== operation) return;
    if (!operation.resultSent) queryResult(operation, { stop: { kind: 'error', code: 'protocol' }, receivedEvents: 0, receivedBytes: 0, deliveredEvents: 0, relayComplete: 'unverified' });
    operations.delete(operation.request); if (scope) post({ type: 'query-settled', scope, request: operation.request });
  }
  const negEmpty=(stop:BoundNegentropySummary['stop']):BoundNegentropySummary=>({stop,sentFrames:0,receivedFrames:0,binaryBytes:0});
  function negResult(operation:NegOperation,value:BoundNegentropySummary):void {
    if(operations.get(operation.request)!==operation||operation.resultSent)return;
    operation.resultSent=true;
    const exchange=operation.exchange;operation.exchange=null;if(exchange)exchange.complete({kind:'unavailable'});
    for(const auth of [...operation.auth.values()])auth.complete({kind:'unavailable',reason:'cancelled'});operation.auth.clear();
    try{operation.cancellation.abort();}catch{negFailure(operation);}
    if(scope)post({type:'neg-result',scope,request:operation.request,result:captureNegentropySummary(value)??negEmpty({kind:'error',code:'protocol'})});
  }
  function negFailure(operation:NegOperation):void {
    if(operations.get(operation.request)!==operation||operation.failureSent)return;
    operation.failureSent=true;negResult(operation,negEmpty({kind:'error',code:'protocol'}));
    safe(()=>operation.handle?.cancel());
    if(scope)post({type:'neg-retirement-failed',scope,request:operation.request});
  }
  function cancelNeg(operation:NegOperation,reason:'cancelled'|'closed'='cancelled'):void {
    negResult(operation,negEmpty({kind:'unavailable',reason}));
    try{void lifetime.observe(()=>operation.handle?.cancel(reason),true).catch(()=>negFailure(operation));}catch{negFailure(operation);}
  }
  function negSettled(operation:NegOperation):void {
    if(operations.get(operation.request)!==operation||operation.failureSent||operation.constructing)return;
    if(!operation.resultSent)negResult(operation,negEmpty({kind:'error',code:'protocol'}));
    if(operation.failureSent)return;operations.delete(operation.request);
    if(scope)post({type:'neg-settled',scope,request:operation.request});
  }
  /** Pool-level fallback for bindings without per-operation AUTH: the first operation on that endpoint. */
  function authenticate(request: DeviceAuthRequest, signal: AbortSignal): Promise<DeviceAuthResult> {
    const operation = [...operations.values()].find((value): value is EventOperation|QueryOperation|NegOperation => (value.kind === 'event' && !value.resultSent && value.role === 'device' || value.kind === 'query' && !value.identity || value.kind === 'neg') && value.endpoint === request.endpoint);
    return operation ? authenticateFor(operation, request, signal) : Promise.resolve({ kind: 'unavailable', reason: 'cancelled' });
  }
  /** A shared socket routes each challenge to the operation (and so the host view) that met it. */
  function authenticateFor(operation: EventOperation | QueryOperation | NegOperation, request: DeviceAuthRequest, signal: AbortSignal): Promise<DeviceAuthResult> {
    if (closed || !scope || operations.get(operation.request) !== operation || operation.kind === 'event' && operation.resultSent || request.endpoint !== operation.endpoint
      || signal.aborted || operation.cancellation.signal.aborted) return Promise.resolve({ kind: 'unavailable', reason: 'cancelled' });
    if(operation.kind==='neg'&&operation.authIds.size>=3){negFailure(operation);return Promise.resolve({kind:'unavailable',reason:'cancelled'});}
    const currentScope = scope, authId = `auth-${++authSerial}`;
    if(operation.kind==='neg')operation.authIds.add(authId);
    return new Promise((resolve) => {
      let done = false;
      const abort = (): void => complete({ kind: 'unavailable', reason: 'cancelled' });
      function complete(result: DeviceAuthResult): void {
        if (done) return; done = true; operation!.auth.delete(authId); safe(() => signal.removeEventListener('abort', abort)); resolve(result);
      }
      operation.auth.set(authId, { complete }); signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) { abort(); return; }
      post({ type: operation.kind === 'neg' ? 'neg-authenticate' : operation.kind === 'query' ? 'query-authenticate' : 'authenticate', scope: currentScope, request: operation.request, authId, endpoint: operation.endpoint, challenge: request.challenge });
    });
  }
  function authorize(operation: BlobOperation, signal: AbortSignal): Promise<BlossomUploadAuthReply> {
    if (closed || !scope || operations.get(operation.request) !== operation || operation.resultSent || signal.aborted || operation.cancellation.signal.aborted) return Promise.resolve({ kind: 'unavailable' });
    if (operation.authRequested) {
      blobResult(operation, { kind: 'error', code: 'protocol' }); safe(() => operation.handle?.cancel());
      return Promise.resolve({ kind: 'unavailable' });
    }
    operation.authRequested = true;
    const currentScope = scope, authId = `upload-auth-${++authSerial}`;
    return new Promise((resolve) => {
      let done = false;
      const abort = (): void => complete({ kind: 'unavailable' });
      function complete(result: BlossomUploadAuthReply): void {
        if (done) return; done = true; operation.auth = null; safe(() => signal.removeEventListener('abort', abort)); resolve(result);
      }
      operation.auth = { id: authId, complete }; signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) { abort(); return; }
      post({ type: 'authorize-upload', scope: currentScope, request: operation.request, authId });
    });
  }
  async function stop(): Promise<void> {
    if (closed) return;
    const release = lifetime.reserve(); closed = true;
    try {
      for (const removal of [...deletes.values()]) removal.abort();
      deletes.clear();
      for (const operation of [...operations.values()]) {
        if (operation.kind === 'event') finishEvent(operation, { kind: 'unavailable', reason: 'closed' });
        else if (operation.kind === 'blob') cancelBlob(operation, 'closed');
        else if (operation.kind === 'fetch') cancelFetch(operation, 'closed');
        else if(operation.kind==='query')cancelQuery(operation);
        else if (operation.kind === 'calendar-read') cancelCalendarRead(operation);
        else cancelNeg(operation,'closed');
      }
      operations.clear(); grants.clear();
      const off = offConnection; offConnection = () => {}; safe(off);
      const current = binding; binding = null; relays.clear(); media.clear(); scope = null;
      // Legacy close stays prompt; the separate lifetime joins every actual body.
      if (current) { try { await lifetime.observe(() => current.close(), true); } catch { /* retained physical uncertainty */ } }
    } finally { lifetime.finish(); release(); }
  }
  function close(): Promise<void> { retirement = null; return stop(); }
  return {
    receive(value) {
      if (closed) return;
      const message = parseHostSyncMessage(value);
      if (!message || closed) return;
      if (message.type === 'init') {
        if (message.scope.build !== ports.build) return;
        if (scope) { if (sameWorkerScope(scope, message.scope)) post({ type: 'ready', scope }); return; }
        if (!allowlists(message)) return;
        scope = { ...message.scope }; for (const endpoint of message.relays) relays.add(endpoint); for (const endpoint of message.media) media.add(endpoint);
        try { lifetime.call(() => {
          if (closed || !scope) return;
          const factory = ports.binding;
          if (closed || !scope) return;
          const current = factory.call(ports, { instance: scope.instance, authenticate });
          binding = current; ownBinding(current);
          // A factory may return after reentrant retirement. Adopt and close it.
          if (closed) { binding = null; safe(() => current.close()); return; }
          const subscribe = current.subscribeConnection;
          if (closed) return;
          const off = subscribe.call(current, (event) => {
            // Only the device socket notifies; its news belongs to a device publication, never an identity or calendar one.
            // An owned one (a gift wrap) has no driver to tell.
            const operation = [...operations.values()].find((value) => value.kind === 'event' && value.role === 'device' && !value.owned && !value.resultSent && value.endpoint === event.endpoint);
            if (scope && operation) { unnotified.delete(event.endpoint); post({ type: 'connected', scope, request: operation.request, endpoint: operation.endpoint, connectionId: event.connectionId }); }
            // A socket opened by a query, NEG or live subscription: the page's drivers hear at once (receipt reset, spec 05 §5), and the first publication on it says so
            // again, to a driver that attached since. Each ignores a connection it knows.
            else { unnotified.set(event.endpoint, event.connectionId); tellOpened(event.endpoint); }
          });
          if (typeof off !== 'function') throw Error('Missing actual connection cleanup');
          if (closed) { safe(off); return; }
          offConnection = off;
          if (scope) post({ type: 'ready', scope });
        }); } catch { void stop(); }
        return;
      }
      if (!scope || !sameWorkerScope(scope, message.scope)) return;
      if (message.type === 'retire-pool') { retirePool(message.request); return; }
      if (!binding) return;
      if (message.type === 'shutdown') { void close(); return; }
      if (message.type === 'configure') {
        // In-place allowlist change for the union of host views; work on a removed endpoint is cancelled.
        if (!allowlists(message)) return;
        relays.clear(); media.clear();
        for (const endpoint of message.relays) relays.add(endpoint); for (const endpoint of message.media) media.add(endpoint);
        for (const operation of [...operations.values()]) if (!(operation.kind === 'blob' || operation.kind === 'fetch' ? media : relays).has(operation.endpoint)) cancelOperation(operation);
        // Sockets to relays no longer configured close once their work is cancelled.
        for (const endpoint of [...unnotified.keys()]) if (!relays.has(endpoint)) { unnotified.delete(endpoint); told.delete(endpoint); }
        const retain = lookup(() => binding?.retain);
        if (retain && binding) { const current = binding; safe(() => retain.call(current, new Set(relays))); }
        return;
      }
      if (message.type === 'calendar-protect') { protect(message.keys); return; }
      if (message.type === 'calendar-grants') {
        // A view's grants: a key this Worker knows as a device's or an identity's is never granted (M6); views beyond the bound grant nothing.
        const view = new Map<string, ReadonlySet<string>>();
        for (const grant of message.grants) if (!protectSaturated && !protectedKeys.has(grant.pub)) view.set(grant.pub, new Set(grant.relays));
        if (view.size === 0) grants.delete(message.view);
        else if (grants.has(message.view) || grants.size < CALENDAR_VIEWS_MAX) grants.set(message.view, view);
        revokeUngranted();
        return;
      }
      if (message.type === 'auth-result' || message.type === 'query-auth-result' || message.type === 'neg-auth-result') learnAuth(message.result);
      if ('filter' in message && (message.type === 'query-start' || message.type === 'live-start' || message.type === 'identity-query-start' || message.type === 'neg-start' || message.type === 'identity-neg-start')) learnFilter(message.filter);
      if (message.type === 'cancel') {
        const operation = operations.get(message.request);
        if (operation) cancelOperation(operation);
        const removal = deletes.get(message.request);
        if (removal) { deletes.delete(message.request); removal.abort(); }
        return;
      }
      if (message.type === 'auth-result') {
        const operation = operations.get(message.request), request = operation?.kind === 'event' ? operation.auth.get(message.authId) : undefined;
        if (request) request.complete(message.result.kind === 'signed' ? { ...message.result } : { kind: 'unavailable', reason: 'signer-unreachable' });
        return;
      }
      if (message.type === 'upload-auth-result') {
        const operation = operations.get(message.request);
        if (operation?.kind === 'blob' && !operation.resultSent && operation.auth?.id === message.authId) operation.auth.complete(message.result);
        return;
      }
      if (message.type === 'query-auth-result') {
        const operation = operations.get(message.request);
        if (operation?.kind === 'query' && !operation.resultSent) operation.auth.get(message.authId)?.complete(message.result.kind === 'signed' ? message.result : { kind: 'unavailable', reason: 'signer-unreachable' });
        return;
      }
      if (message.type === 'query-batch-result') {
        const operation = operations.get(message.request);
        if (operation?.kind === 'query' && !operation.resultSent && operation.batch?.sequence === message.sequence) operation.batch.complete(message.result);
        return;
      }
      if(message.type==='neg-auth-result'){
        const operation=operations.get(message.request);if(operation?.kind==='neg'&&!operation.resultSent)operation.auth.get(message.authId)?.complete(message.result.kind==='signed'?message.result:{kind:'unavailable',reason:'signer-unreachable'});return;
      }
      if(message.type==='neg-reply'){
        const operation=operations.get(message.request);
        if(operation?.kind==='neg'&&!operation.resultSent&&operation.exchange?.sequence===message.sequence){
          const pending=operation.exchange;operation.exchange=null;const reply=message.reply;
          if(reply.kind==='continue'){const frame=decodeNegentropyHex(reply.frame);pending.complete(frame?{kind:'continue',frame}:{kind:'invalid'});}else pending.complete({kind:reply.kind});
        }
        return;
      }
      if (operations.has(message.request)) return;
      if (message.type === 'blob-delete') {
        // Spec 05 §7: best effort and bounded by the client's own timeout; it holds no socket or reservation, so it is not a physical operation.
        const remove = media.has(message.endpoint) && !deletes.has(message.request) ? lookup(() => ports.deleteBlob) : undefined;
        if (closed) return;
        if (!remove) { post({ type: 'result', scope, request: message.request, outcome: { kind: 'error', code: 'protocol' } }); return; }
        const cancellation = new AbortController(); deletes.set(message.request, cancellation);
        void Promise.resolve().then(() => remove.call(ports, { endpoint: message.endpoint, sha256: message.sha256, authorization: message.authorization }, cancellation.signal))
          .then((outcome) => outcome, (): AttemptOutcome => ({ kind: 'error', code: 'protocol' }))
          .then((outcome) => {
            if (deletes.get(message.request) !== cancellation) return;
            deletes.delete(message.request);
            if (!closed && scope) post({ type: 'result', scope, request: message.request, outcome });
          });
        return;
      }
      if (message.type === 'upload') {
        const knownEndpoint = media.has(message.endpoint);
        const busy = knownEndpoint && [...operations.values()].some((operation) => operation.kind === 'blob');
        const upload = knownEndpoint && !busy ? lookup(() => ports.upload) : undefined;
        if (closed) return;
        if (!upload) {
          post({ type: 'upload-result', scope, request: message.request, sha256: message.sha256, declaredSize: message.declaredSize,
            outcome: { kind: 'error', code: busy ? 'upload-slot-busy' : 'protocol' } });
          if (scope) post({ type: 'upload-settled', scope, request: message.request, sha256: message.sha256, declaredSize: message.declaredSize });
          return;
        }
        const operation: BlobOperation = { kind: 'blob', request: message.request, endpoint: message.endpoint, sha256: message.sha256, declaredSize: message.declaredSize,
          cancellation: new AbortController(), handle: null, auth: null, authRequested: false, resultSent: false };
        operations.set(operation.request, operation);
        try { lifetime.call(() => {
          if (closed || operation.resultSent || operations.get(operation.request) !== operation) return;
          const handle = upload.call(ports, { endpoint: message.endpoint, sha256: message.sha256, declaredSize: message.declaredSize, body: message.body }, (signal) => authorize(operation, signal), operation.cancellation.signal);
          operation.handle = handle;
          ownTerminal(handle);
          void lifetime.observe(() => handle.result.then((outcome) => blobResult(operation, outcome), () => blobResult(operation, { kind: 'error', code: 'protocol' })), true);
          void handle.settled.then(() => blobSettled(operation), () => { blobResult(operation, { kind: 'error', code: 'protocol' }); /* no settlement proof */ });
          if (operation.resultSent) safe(() => handle.cancel());
        }); } catch (cause) { lifetime.fail(cause); blobResult(operation, { kind: 'error', code: 'protocol' }); safe(() => operation.handle?.cancel()); }
        return;
      }
      if (message.type === 'download') {
        const invalid = !media.has(message.endpoint) || [...operations.values()].some((operation) => operation.kind === 'fetch');
        const download = invalid ? undefined : lookup(() => ports.download);
        if (closed) return;
        if (invalid || !download) {
          post({ type: 'download-result', scope, request: message.request, sha256: message.sha256, declaredSize: message.declaredSize, outcome: { kind: 'error', code: 'protocol' } });
          if (scope) post({ type: 'download-settled', scope, request: message.request, sha256: message.sha256, declaredSize: message.declaredSize });
          return;
        }
        const operation: FetchOperationState = { kind: 'fetch', request: message.request, endpoint: message.endpoint, sha256: message.sha256, declaredSize: message.declaredSize,
          cancellation: new AbortController(), handle: null, resultSent: false };
        operations.set(operation.request, operation);
        try { lifetime.call(() => {
          if (closed || operation.resultSent || operations.get(operation.request) !== operation) return;
          const handle = download.call(ports, { endpoint: message.endpoint, sha256: message.sha256, declaredSize: message.declaredSize }, operation.cancellation.signal);
          operation.handle = handle;
          ownTerminal(handle);
          void lifetime.observe(() => handle.result.then((outcome) => fetchResult(operation, outcome), () => fetchResult(operation, { kind: 'error', code: 'protocol' })), true);
          void handle.settled.then(() => fetchSettled(operation), () => { fetchResult(operation, { kind: 'error', code: 'protocol' }); /* no settlement proof */ });
          if (operation.resultSent) safe(() => handle.cancel());
        }); } catch (cause) { lifetime.fail(cause); fetchResult(operation, { kind: 'error', code: 'protocol' }); safe(() => operation.handle?.cancel()); }
        return;
      }
      if (message.type === 'query-start' || message.type === 'live-start' || message.type === 'identity-query-start') {
        const failure: FiniteFactReceiveSummary = { stop: { kind: 'unavailable', reason: 'busy' }, receivedEvents: 0, receivedBytes: 0, deliveredEvents: 0, relayComplete: 'unverified' };
        const current = binding, live = message.type === 'live-start', identity = message.type === 'identity-query-start';
        // Live subscriptions share sockets with everything and never take the one finite query/NEG slot.
        const invalid = !relays.has(message.endpoint) || (live ? [...operations.values()].filter((operation) => operation.kind === 'query' && operation.live).length >= LIVE_SUBSCRIPTIONS_MAX
          : [...operations.values()].some((operation) => operation.kind === 'query' && !operation.live || operation.kind === 'neg'));
        // An identity read has its own unauthenticated binding entry: it is never given an AUTH callback (spec 05 §6).
        const query = invalid ? undefined : lookup(() => identity ? current.identityQuery : live ? current.live : current.query);
        if (closed) return;
        if (invalid || !query) {
          post({ type: 'query-result', scope, request: message.request, result: failure }); if (scope) post({ type: 'query-settled', scope, request: message.request }); return;
        }
        const operation: QueryOperation = { kind: 'query', live, ...(identity ? { identity } : {}), request: message.request, endpoint: message.endpoint, cancellation: new AbortController(), auth: new Map(), handle: null, resultSent: false, lastSequence: 0, batch: null };
        operations.set(operation.request, operation);
        try { lifetime.call(() => {
          if (closed || operation.resultSent || operations.get(operation.request) !== operation) return;
          const handle = query.call(current, { endpoint: message.endpoint, filter: message.filter }, { ...(identity ? {} : { authenticate: (request: DeviceAuthRequest, signal: AbortSignal) => authenticateFor(operation, request, signal) }), batch(sequence: number, wires: readonly string[]) {
            if (operation.resultSent || operations.get(operation.request) !== operation || operation.batch || sequence !== operation.lastSequence + 1 || !scope) return Promise.resolve('unavailable');
            operation.lastSequence = sequence;
            return new Promise<FiniteFactBatchReply>((resolve) => {
              operation.batch = { sequence, complete(reply) { if (operation.batch?.sequence !== sequence) return; operation.batch = null; resolve(reply); } };
              post({ type: 'query-batch', scope: scope!, request: operation.request, sequence, wires });
            });
          }, ...(live ? { eose() { if (scope && !operation.resultSent && operations.get(operation.request) === operation) post({ type: 'live-eose', scope, request: operation.request }); } } : {}) }, operation.cancellation.signal);
          operation.handle = handle;
          ownTerminal(handle);
          void lifetime.observe(() => handle.result.then((value) => queryResult(operation, value), () => queryResult(operation, { ...failure, stop: { kind: 'error', code: 'protocol' } })), true);
          void handle.settled.then(() => querySettled(operation), () => queryResult(operation, { ...failure, stop: { kind: 'error', code: 'protocol' } }));
          if (operation.resultSent) safe(() => handle.cancel());
        }); } catch (cause) { lifetime.fail(cause); queryResult(operation, { ...failure, stop: { kind: 'error', code: 'protocol' } }); safe(() => operation.handle?.cancel()); }
        return;
      }
      if (message.type === 'calendar-read-start') {
        const pub = message.filter.authors[0];
        const reads = [...operations.values()].filter(operation => operation.kind === 'calendar-read').length;
        // Spec 09 B.8: only a granted key, on that grant's relay, which is also configured; never authenticated.
        const stop: CalendarReadStop | null = !granted(pub, message.endpoint) ? 'failed' : reads >= CALENDAR_READS_MAX ? 'busy' : null;
        const read = stop ? undefined : lookup(() => binding?.calendarRead);
        if (closed) return;
        if (stop || !read) { post({ type: 'calendar-read-result', scope, request: message.request, stop: stop ?? 'failed', events: [] }); return; }
        const operation: CalendarReadState = { kind: 'calendar-read', request: message.request, endpoint: message.endpoint, pub, cancellation: new AbortController(), handle: null, resultSent: false };
        operations.set(operation.request, operation);
        try { lifetime.call(() => {
          if (closed || operation.resultSent || operations.get(operation.request) !== operation) return;
          const current = binding;
          const handle = read.call(current, { endpoint: message.endpoint, filter: message.filter }, operation.cancellation.signal);
          operation.handle = handle;
          ownTerminal(handle);
          void lifetime.observe(() => handle.result.then(value => calendarReadResult(operation, value), () => calendarReadResult(operation, { stop: 'failed', events: [] })), true);
          void handle.settled.then(() => calendarReadSettled(operation), () => calendarReadSettled(operation));
          if (operation.resultSent) safe(() => handle.cancel());
        }); } catch (cause) { lifetime.fail(cause); cancelCalendarRead(operation, 'failed'); operations.delete(operation.request); }
        return;
      }
      if(message.type==='neg-start'||message.type==='identity-neg-start'){
        const identity=message.type==='identity-neg-start';
        const refuse=():void=>{if(scope){post({type:'neg-result',scope,request:message.request,result:negEmpty({kind:'unavailable',reason:'busy'})});if(scope)post({type:'neg-settled',scope,request:message.request});}};
        if(!relays.has(message.endpoint)||[...operations.values()].some(operation=>operation.kind==='query'&&!operation.live||operation.kind==='neg')){refuse();return;}
        const operation:NegOperation={kind:'neg',request:message.request,endpoint:message.endpoint,cancellation:new AbortController(),auth:new Map(),authIds:new Set(),handle:null,resultSent:false,failureSent:false,constructing:false,lastSequence:0,exchange:null};operations.set(operation.request,operation);
        try{lifetime.call(()=>{
          // An identity comparison has its own unauthenticated binding entry: it is never given an AUTH callback (spec 05 §6).
          const current=binding,method=identity?current?.identityNegentropy:current?.negentropy;
          if(operation.resultSent||operations.get(operation.request)!==operation){negSettled(operation);return;}
          if(!method){negResult(operation,negEmpty({kind:'error',code:'protocol'}));negSettled(operation);return;}
          const initial=decodeNegentropyHex(message.initial)!;operation.constructing=true;
          const handle=method.call(current,{endpoint:message.endpoint,filter:message.filter}as NegentropyQueryScope,initial,{...(identity?{}:{authenticate:(request:DeviceAuthRequest,signal:AbortSignal)=>authenticateFor(operation,request,signal)}),exchange(frame:Uint8Array){
            if(operation.resultSent||operations.get(operation.request)!==operation||!scope)return Promise.resolve({kind:'unavailable'});
            if(operation.exchange||operation.lastSequence>=64){negFailure(operation);return Promise.resolve({kind:'unavailable'});}
            const owned=captureNegentropyFrame(frame);if(!owned){negFailure(operation);return Promise.resolve({kind:'invalid'});}
            const sequence=++operation.lastSequence;
            return new Promise<NegentropyExchangeReply>(resolve=>{
              operation.exchange={sequence,complete:resolve};post({type:'neg-exchange',scope:scope!,request:operation.request,sequence,frame:negentropyHex(owned)});
            });
          }},operation.cancellation.signal);
          operation.handle=handle;operation.constructing=false;
          ownTerminal(handle);
          const result=handle.result;
          if(!result||typeof result.then!=='function')throw Error('Missing actual NEG binding result');
          void lifetime.observe(()=>result.then(value=>negResult(operation,value),()=>negFailure(operation)),true);
          const settled=handle.settled;
          if(!settled||typeof settled.then!=='function')throw Error('Missing actual NEG binding settlement');
          void settled.then(()=>negSettled(operation),()=>negFailure(operation));
          if(operation.resultSent)cancelNeg(operation);
        });}catch(cause){lifetime.fail(cause);operation.constructing=false;negFailure(operation);}
        return;
      }
      const refusePublication = (): void => {
        if (!scope) return;
        const owned = message.type === 'publish-owned' || message.type === 'publish-identity' || message.type === 'publish-calendar';
        post({ type: owned ? 'publication-result' : 'result', scope, request: message.request, outcome: { kind: 'error', code: 'protocol' } });
        if (owned && scope) post({ type: 'publication-settled', scope, request: message.request });
      };
      // Publications share sockets with each other and the one query/NEG; the same event on one endpoint stays exclusive.
      if (!relays.has(message.endpoint) || [...operations.values()].filter((operation) => operation.kind === 'event').length >= 4
        || [...operations.values()].some((operation) => operation.kind === 'event' && operation.endpoint === message.endpoint && operation.eventId === message.eventId)) {
        refusePublication(); return;
      }
      const event = verifySignedEvent(parseWire(message.wire));
      // Facts on the device connection; gift wraps (spec 05 §5) with exactly one `p` tag on an owned device or identity publication only.
      const wrap = event?.kind === 1059 && event.tags.length === 1 && event.tags[0]!.length === 2 && event.tags[0]![0] === 'p' && /^[0-9a-f]{64}$/.test(event.tags[0]![1]!);
      // Spec 05 §7: a NIP-09 deletion this device signed for facts it authored (only `e` tags and one `k` 4460) goes on the device connection like a fact.
      const deletion = event?.kind === 5 && event.content === '' && event.tags.length >= 2 && event.tags.length <= 101
        && event.tags.slice(0, -1).every((tag) => tag.length === 2 && tag[0] === 'e' && /^[0-9a-f]{64}$/.test(tag[1]!))
        && event.tags.at(-1)!.length === 2 && event.tags.at(-1)![0] === 'k' && event.tags.at(-1)![1] === String(KIND_FACT);
      // Spec 02 §4: this device's notice of a removal, in its one shape, goes there too.
      const notice = !!event && noticeShape(event);
      // Spec 09 B.4: a private calendar event goes on the calendar connection only, signed by a granted key, to one of that grant's relays.
      const kindOk = message.type === 'publish-calendar' ? !!event && calendarShape(event) && granted(event.pubkey, message.endpoint)
        : message.type === 'publish-identity' ? wrap : message.type === 'publish-owned' ? wrap || event?.kind === KIND_FACT && !!readFactTags(event)
        : event?.kind === KIND_FACT && !!readFactTags(event) || deletion || notice;
      if (!event || event.id !== message.eventId || !kindOk || wireJson(event) !== message.wire) {
        refusePublication(); return;
      }
      // M6: a fact, a device deletion or a notice is signed by this device's key, which is never a calendar key.
      if (message.type !== 'publish-calendar' && (event.kind === KIND_FACT || deletion || notice)) protect([event.pubkey]);
      const operation: EventOperation = { kind: 'event', request: message.request, endpoint: message.endpoint, eventId: event.id, cancellation: new AbortController(), auth: new Map(),
        owned: message.type === 'publish-owned' || message.type === 'publish-identity' || message.type === 'publish-calendar',
        role: message.type === 'publish-identity' ? 'identity' : message.type === 'publish-calendar' ? 'calendar' : 'device',
        ...(message.type === 'publish-calendar' ? { pub: event.pubkey } : {}), resultSent: false, failureSent: false, constructing: false, handle: null };
      operations.set(operation.request, operation);
      const opened = unnotified.get(operation.endpoint);
      if (opened !== undefined && scope && operation.role === 'device' && !operation.owned) { unnotified.delete(operation.endpoint); post({ type: 'connected', scope, request: operation.request, endpoint: operation.endpoint, connectionId: opened }); }
      if (operation.owned) { beginPublication(operation, event.id, message.wire); return; }
      try {
        void lifetime.observe(() => {
          const current = binding, send = current?.send;
          if (closed || operation.resultSent || operations.get(operation.request) !== operation) return;
          if (!send) throw Error('Missing actual publication constructor');
          return send.call(current, { endpoint: operation.endpoint, eventId: event.id, eventWire: message.wire }, operation.cancellation.signal, (request, signal) => authenticateFor(operation, request, signal))
            .then((outcome) => finishEvent(operation, outcome), () => finishEvent(operation, { kind: 'error', code: 'connection' }));
        }, true);
      } catch { finishEvent(operation, { kind: 'error', code: 'connection' }); }
    },
    close,
  };
}
