import type { DeviceSetupSourceSend } from '../../app/device-setup-source-transfer';
import type { Fathom } from '../../core';
import type { RelayAuthResult } from '../../core/sync/device-auth';
import { deviceSetupQrPath, type QrPath } from './qr';

// A guardian's screen for setting up a child's device (spec 01 §7, 02 §3; M4 task 10), inside the composition root's retained-core source owner: show the
// child code, read the hello from the family's relays, show the check words, and on the guardian's confirmation write the child's `device` fact and send
// the setup data over the same relays. The ceremony is the session's (in memory); closing this screen ends it.

type Collect = (input: Readonly<{ relays: readonly string[]; device: string; signal: AbortSignal; accept(wire: string): Promise<void>;
  report(status: 'reading' | 'failed' | 'flooded'): void; authenticate(input: { endpoint: string; challenge: string }, signal: AbortSignal): Promise<RelayAuthResult> }>) => Promise<void>;
export type ChildSourcePhase = 'idle' | 'issuing' | 'showing' | 'words' | 'confirming' | 'sending' | 'sent' | 'send-failed' | 'held' | 'refused' | 'closed';
export interface ChildSourceState {
  readonly phase: ChildSourcePhase; readonly qr: QrPath | null; readonly words: readonly string[] | null;
  readonly held: 'competing-hello' | 'known-device' | 'expired' | null; readonly relay: 'reading' | 'failed' | 'flooded' | null;
  /** Always null: the shared setup frame reads an `error` on every controller's state. */
  readonly error: unknown;
}

export function createChildDeviceSetupSource(core: Fathom, child: string, ports: { collect?: Collect; send?: DeviceSetupSourceSend }) {
  let state = $state.raw<ChildSourceState>(Object.freeze({ phase: 'idle', qr: null, words: null, held: null, relay: null, error: null }));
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
    set({ phase: 'sending' });
    const job = own(Promise.resolve().then(async () => {
      if (closed) return;
      const packet = await core.childDeviceSetupPacket(current);
      if (closed) return;
      if (packet.kind !== 'packet') { set({ phase: 'send-failed' }); return; }
      const stop = new AbortController(); sending = stop;
      try {
        await transport.call(undefined, Object.freeze({ wires: packet.wires, index: packet.index, relays: packet.relays, signal: stop.signal, authenticate, delivered }));
        set({ phase: 'sent' });
      } catch { set({ phase: 'send-failed' }); }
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
      if (state.phase !== 'idle' || closed) return Promise.resolve();
      set({ phase: 'issuing' });
      return own((async () => {
        const issued = await core.issueChildDeviceSetup({ child });
        if (closed) { if (issued.ok) retireCeremony(issued.ceremony); return; }
        if (!issued.ok) { set({ phase: 'refused' }); return; }
        ceremony = issued.ceremony;
        const code = JSON.parse(issued.qr) as { relays: string[]; device: string; issuedAt: number };
        expiresAt = issued.expiresAt; lastClock = code.issuedAt;
        relays = code.relays; device = code.device;
        // An oversized code is refused and its ceremony retired, as on the adult source.
        let qr: QrPath;
        try { qr = Object.freeze(deviceSetupQrPath(issued.qr)); }
        catch { ceremony = null; retireCeremony(issued.ceremony); set({ phase: 'refused' }); return; }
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
      if (!ceremony || state.phase !== 'words' || closed) return Promise.resolve();
      const current = ceremony;
      set({ phase: 'confirming' });
      return own((async () => {
        // The hello reader holds the network lock; the setup data needs it.
        await stopReading();
        if (closed) return;
        const result = await core.confirmChildDeviceSetup(current);
        if (closed) return;
        if (result.kind !== 'bound') { set({ phase: result.reason === 'expired' ? 'held' : 'refused', held: result.reason === 'expired' ? 'expired' : null, words: null }); return; }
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
