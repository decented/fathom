import type { DeviceSetupSourceSend } from '../../app/device-setup-source-transfer';
import type { Fathom } from '../../core';
import type { RelayAuthResult } from '../../core/sync/device-auth';
import { deviceSetupQrPath, type QrPath } from './qr';

// A guardian's screen for setting up a child's device (spec 01 §7, 02 §3; M4 task 10), inside the composition root's retained-core source owner: show the
// child code, read the hello from the family's relays, show the check words, and on the guardian's confirmation write the child's `device` fact and send
// the setup data over the same relays. The ceremony is the session's (in memory); closing this screen ends it.

type Collect = (input: Readonly<{ relays: readonly string[]; device: string; signal: AbortSignal; accept(wire: string): Promise<void>;
  report(status: 'reading' | 'failed' | 'flooded'): void; authenticate(input: { endpoint: string; challenge: string }, signal: AbortSignal): Promise<RelayAuthResult> }>) => Promise<void>;
/** `not-started`: no code could be made. `not-confirmed`: the confirmation did not go through. `send-failed`: the setup data did not go. Each can be tried again (`start`, `confirm`, `send`), and `why`
 * says what was in the way: another tab writes, too many codes are open, this device is not ready (or failed), the setup data could not be made, or the relays. `refused` can't: this device never can, the
 * new device was `removed` meanwhile, the family is `too-large` for a set-up packet, or the relays' addresses are too long for a code (`code-too-large`). */
export type ChildSourceWhy = 'other-tab' | 'busy' | 'not-ready' | 'not-prepared' | 'network' | 'removed' | 'too-large' | 'code-too-large';
export type ChildSourcePhase = 'idle' | 'issuing' | 'not-started' | 'showing' | 'words' | 'confirming' | 'not-confirmed' | 'sending' | 'sent' | 'send-failed' | 'held' | 'refused' | 'closed';
export interface ChildSourceState {
  readonly phase: ChildSourcePhase; readonly qr: QrPath | null; readonly words: readonly string[] | null;
  readonly held: 'competing-hello' | 'known-device' | 'expired' | null; readonly relay: 'reading' | 'failed' | 'flooded' | null;
  readonly why: ChildSourceWhy | null;
  /** Always null: the shared setup frame reads an `error` on every controller's state. */
  readonly error: unknown;
}

/** What is in the way for now, of the core's refusals; null for one that waiting does not change. */
const forNow = (reason: string): ChildSourceWhy | null => reason === 'not-writer' ? 'other-tab' : reason === 'busy' ? 'busy' : reason === 'no-family' || reason === 'state-not-ready' || reason === 'closed' ? 'not-ready' : null;

/** Refusals that say this device is not one that can set the child's up. */
const NEVER: ReadonlySet<string> = new Set(['not-mode2', 'not-a-guardian', 'not-a-child', 'no-link', 'sender-not-bound', 'no-root']);

const failed = (error: unknown): null => { console.error(error); return null; };

export function createChildDeviceSetupSource(core: Fathom, child: string, ports: { collect?: Collect; send?: DeviceSetupSourceSend }) {
  let state = $state.raw<ChildSourceState>(Object.freeze({ phase: 'idle', qr: null, words: null, held: null, relay: null, why: null, error: null }));
  let ceremony: string | null = null, relays: readonly string[] = [], device = '', closed = false;
  const set = (patch: Partial<ChildSourceState>): void => { if (!closed) state = Object.freeze({ ...state, ...patch }); };
  let reading: { stop: AbortController; done: Promise<void> } | null = null, sending: AbortController | null = null;
  let sendJob: Promise<void> | null = null, closing: Promise<void> | null = null;
  let expiresAt = 0, lastClock = 0;
  let retirementFailed = false, retirementFailure: unknown;
  const retireCeremony = (id: string): void => {
    try { core.closeChildDeviceSetup(id); }
    catch (error) { if (!retirementFailed) { retirementFailed = true; retirementFailure = error; } throw error; }
  };
  const owned = new Set<Promise<unknown>>();
  const own = <T>(job: Promise<T>): Promise<T> => {
    owned.add(job);
    void job.then(() => owned.delete(job), () => owned.delete(job));
    return job;
  };
  // Which relays took which wire, across "send again" (02 §3): only what lacks quorum goes again.
  const delivered = new Map<string, Set<string>>();
  const authenticate = (input: { endpoint: string; challenge: string }, signal: AbortSignal): Promise<RelayAuthResult> =>
    closed || signal.aborted ? Promise.resolve({ kind: 'unavailable', reason: 'closed' }) : own(core.authenticateRelay(input, signal));
  const stopReading = (): Promise<void> => {
    const current = reading; reading = null;
    if (!current) return Promise.resolve();
    current.stop.abort();
    // Retain the reader even when a confirmation/hold already took it out of `reading`.
    return own(current.done.then(() => {}, () => {}));
  };
  const hold = (reason: NonNullable<ChildSourceState['held']>): void => { set({ phase: 'held', held: reason, qr: null, words: null }); void stopReading(); };
  const accept = (wire: string): Promise<void> => {
    if (!ceremony || closed) return Promise.resolve();
    const current = ceremony;
    return own((async () => {
      const result = await core.acceptChildDeviceSetupHello(current, wire);
      if (closed || state.held === 'expired') return;
      if (result.kind === 'candidate') { if (state.phase === 'showing' || state.phase === 'words') set({ phase: 'words', words: result.words, qr: null }); }
      else if (result.kind === 'held' && result.reason !== 'closed') hold(result.reason);
    })());
  };
  function send(): Promise<void> {
    if (!ceremony || closed || !ports.send) return Promise.resolve();
    if (sendJob) return sendJob;
    const current = ceremony, transport = ports.send;
    set({ phase: 'sending', why: null });
    const job = own(Promise.resolve().then(async () => {
      if (closed) return;
      const packet = await core.childDeviceSetupPacket(current).catch(failed); // a store that failed: nothing was made, and it can be made again
      if (closed) return;
      if (packet === null || packet.kind !== 'packet') {
        const reason = packet?.reason;
        if (reason === 'recipient-not-bound') set({ phase: 'refused', why: 'removed' });
        else if (reason === 'scope-too-large') set({ phase: 'refused', why: 'too-large' });
        else if (reason !== undefined && NEVER.has(reason)) set({ phase: 'refused', why: null });
        else set({ phase: 'send-failed', why: reason === 'not-writer' ? 'other-tab' : 'not-prepared' });
        return;
      }
      const stop = new AbortController(); sending = stop;
      try {
        await transport.call(undefined, Object.freeze({ wires: packet.wires, index: packet.index, relays: packet.relays, signal: stop.signal, authenticate, delivered }));
        set({ phase: 'sent' });
      } catch { set({ phase: 'send-failed', why: 'network' }); }
      finally { if (sending === stop) sending = null; }
    }));
    sendJob = job;
    const clear = (): void => { if (sendJob === job) sendJob = null; };
    void job.then(clear, clear);
    return job;
  }
  return {
    get state(): ChildSourceState { return state; },
    start(): Promise<void> {
      if ((state.phase !== 'idle' && state.phase !== 'not-started') || closed) return Promise.resolve();
      set({ phase: 'issuing', why: null });
      return own((async () => {
        const issued = await core.issueChildDeviceSetup({ child }).catch((error: unknown) => { set({ phase: 'not-started', why: 'not-ready' }); throw error; });
        if (closed) { if (issued.ok) retireCeremony(issued.ceremony); return; }
        if (!issued.ok) { const why = forNow(issued.reason); set({ phase: why === null ? 'refused' : 'not-started', why }); return; }
        ceremony = issued.ceremony;
        const code = JSON.parse(issued.qr) as { relays: string[]; device: string; issuedAt: number };
        expiresAt = issued.expiresAt; lastClock = code.issuedAt;
        relays = code.relays; device = code.device;
        // An oversized code is refused and its ceremony retired, as on the adult source.
        let qr: QrPath;
        try { qr = Object.freeze(deviceSetupQrPath(issued.qr)); }
        catch { ceremony = null; retireCeremony(issued.ceremony); set({ phase: 'refused', why: 'code-too-large' }); return; }
        set({ phase: 'showing', qr });
        if (ports.collect) {
          const stop = new AbortController(), collect = ports.collect;
          const done = own(Promise.resolve().then(() => {
            if (closed || stop.signal.aborted) return;
            return collect.call(undefined, Object.freeze({ relays, device, signal: stop.signal, accept, authenticate,
              report: (status: 'reading' | 'failed' | 'flooded') => { if (!stop.signal.aborted) set({ relay: status }); } }));
          }).catch(() => { if (!stop.signal.aborted) set({ relay: 'failed' }); }));
          reading = { stop, done };
        }
      })());
    },
    refreshClock(now: number): void {
      if (state.phase !== 'showing' && state.phase !== 'words') return;
      if (!Number.isSafeInteger(now) || now < lastClock || now >= expiresAt) hold('expired');
      else lastClock = now;
    },
    /** The guardian confirmed the words: the binding, then the setup data at once. */
    confirm(): Promise<void> {
      if (!ceremony || (state.phase !== 'words' && state.phase !== 'not-confirmed') || closed) return Promise.resolve();
      const current = ceremony;
      set({ phase: 'confirming', why: null });
      return own((async () => {
        // The hello reader holds the network lock; the setup data needs it.
        await stopReading();
        if (closed) return;
        // Asking again is safe: a confirmation that did go through answers with the binding it made.
        const result = await core.confirmChildDeviceSetup(current).catch(failed);
        if (closed) return;
        if (result === null) { set({ phase: 'not-confirmed', why: 'not-ready' }); return; }
        if (result.kind !== 'bound') {
          const why = result.reason === 'recipient-not-bound' ? 'not-ready' : forNow(result.reason);
          if (result.reason === 'expired') set({ phase: 'held', held: 'expired', words: null });
          else if (why !== null) set({ phase: 'not-confirmed', why });
          else set({ phase: 'refused', words: null });
          return;
        }
        set({ words: null });
        await send();
      })());
    },
    send,
    close(): Promise<void> {
      if (closing) return closing;
      // Fence admission and hide the code immediately; completion waits for actual bodies.
      closed = true;
      state = Object.freeze({ ...state, phase: 'closed', qr: null, words: null });
      let reader = Promise.resolve();
      closing = Promise.resolve().then(async () => {
        await reader;
        while (owned.size) await Promise.allSettled([...owned]);
        if (ceremony) { retireCeremony(ceremony); ceremony = null; }
        if (retirementFailed) throw retirementFailure;
      });
      sending?.abort(); reader = stopReading();
      return closing;
    },
  };
}
