import type { ChildDeviceInstallPorts } from '../../app/child-device-setup';
import type { DeviceSetupInputCollect } from '../../app/device-setup-target-collection';
import type { DeviceSetupHelloSend } from '../../app/device-setup-target-hello-transfer';
import type { DeviceKey } from '../../core';
import type { DeviceSetupQr } from '../../core/sync/device-setup-qr';

// A child's new device (spec 01 §7, 02 §3; M4 task 10): scan the guardian's child code, make the device key, send the hello to the code's relays, show the
// check words; once the guardian has confirmed and sent the setup data, receive it from the same relays, prove it and install the child's profile. Nothing
// is kept before the proof; a reload or Back starts again with a new code (the guardian's ceremony is spent by this hello).

/** `expired`: the scanned code is past its ten minutes (or not yet issued), so nothing was made or sent. `held`: the device's clock can't be trusted (`error` is `clock-rollback`), so nothing was made or sent. Both come only from the check after the scan. */
export type ChildTargetPhase = 'idle' | 'camera' | 'words' | 'receiving' | 'none' | 'refused' | 'already-here' | 'expired' | 'held' | 'done' | 'closed';
export interface ChildTargetState { readonly phase: ChildTargetPhase; readonly words: readonly string[] | null;
  /** `refused`: a send again was not made, because the code is no longer live (`error` is `expired` or `clock-rollback`); the key, code, words and Receive stay. */
  readonly hello: 'sending' | 'sent' | 'failed' | 'refused' | null;
  /** The install has begun: the hidden limit doesn't end this. */
  readonly installing: boolean; readonly error: unknown }

/** Whether the 2 minutes hidden apply (02 §3): the words or a receive, until the install begins. */
export const childTargetLimited = (state: Pick<ChildTargetState, 'phase' | 'words' | 'installing'>): boolean => !state.installing && (!!state.words || state.phase === 'receiving');

export function createChildDeviceSetupTarget(ports: { send?: DeviceSetupHelloSend; collect?: DeviceSetupInputCollect; install: ChildDeviceInstallPorts }) {
  let state = $state.raw<ChildTargetState>(Object.freeze({ phase: 'idle', words: null, hello: null, installing: false, error: null }));
  const stop = new AbortController();
  let closed = false, closing: Promise<void> | null = null;
  let helloJob: Promise<void> | null = null, receiveJob: Promise<void> | null = null;
  const owned = new Set<Promise<unknown>>();
  const own = <T>(job: Promise<T>): Promise<T> => {
    owned.add(job);
    void job.then(() => owned.delete(job), () => owned.delete(job));
    return job;
  };
  const set = (patch: Partial<ChildTargetState>): void => {
    if (closed) {
      // Completion may retire an install, but cannot resurrect a closed screen.
      if (state.phase !== 'done') state = Object.freeze({ ...state, ...patch, phase: 'closed', words: null });
    } else state = Object.freeze({ ...state, ...patch });
  };
  let qr: DeviceSetupQr | null = null, device: DeviceKey | null = null, hello: string | null = null;
  const authenticate = (input: { endpoint: string; challenge: string }, signal: AbortSignal) => {
    if (closed || signal.aborted || !device) return Promise.resolve({ kind: 'unavailable', reason: 'closed' } as const);
    const key = device;
    return own((async () => {
      const { deviceSetupAuth } = await import('../../core/sync/device-setup-auth');
      if (closed || signal.aborted) return { kind: 'unavailable', reason: 'closed' } as const;
      return deviceSetupAuth(key, () => ports.install.clock.nowSeconds())(input, signal);
    })());
  };
  // The adult's lease, on the child's code (device-setup-target.ts): the code is live from `issuedAt` to before `expiresAt` on a clock that never reads earlier than it did.
  let lastTime: number | null = null;
  const lease = (): 'live' | 'expired' | 'clock-rollback' => {
    let at: unknown;
    try { at = ports.install.clock.nowSeconds(); } catch { return 'clock-rollback'; }
    if (typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0) return 'clock-rollback';
    if (lastTime !== null && at < lastTime) return 'clock-rollback';
    lastTime = at;
    return !qr || !(at >= qr.issuedAt && at < qr.expiresAt) ? 'expired' : 'live';
  };
  // The check after the scan, before a key exists: the only place the code ends the step. From here on the guardian may have confirmed (it can't be known until the data
  // arrives), and this controller holds the only copy of the key it bound, so the code never takes the key, the words or Receive away (02 §3).
  const refuseScan = (): boolean => {
    const verdict = lease();
    if (verdict === 'live') return false;
    if (verdict === 'expired') set({ phase: 'expired', words: null, hello: null, error: null }); else set({ phase: 'held', words: null, hello: null, error: verdict });
    qr = null;
    return true;
  };
  /** A hello goes out only on a live code, and never during a receive or an install. A send it refuses is that send only. */
  function sendHello(): Promise<void> {
    if (!qr || !hello || !ports.send || closed || (state.phase !== 'words' && state.phase !== 'none')) return Promise.resolve();
    if (helloJob) return helloJob;
    const verdict = lease();
    if (verdict !== 'live') { set({ hello: 'refused', error: verdict }); return Promise.resolve(); }
    const wire = hello, code = qr, transport = ports.send;
    set({ hello: 'sending' });
    const job = own(Promise.resolve().then(async () => {
      if (closed) return;
      try { await transport.call(undefined, Object.freeze({ wire, relays: code.relays, signal: stop.signal, authenticate })); if (!closed) set({ hello: 'sent' }); }
      catch { if (!closed) set({ hello: 'failed' }); }
    }));
    helloJob = job;
    const clear = (): void => { if (helloJob === job) helloJob = null; };
    void job.then(clear, clear);
    return job;
  }
  return {
    get state(): ChildTargetState { return state; },
    /** `onUnusableCode`: a QR that is not a child's set-up code came into view; the scan carries on (the camera owner's contract). */
    start(args: { video: HTMLVideoElement; onUnusableCode?: () => void }): Promise<void> {
      if (state.phase !== 'idle' || closed) return Promise.resolve();
      set({ phase: 'camera' });
      return own((async () => {
        try {
          const camera = await import('../../platform/browser/device-setup-camera');
          if (closed) return;
          const scan = await camera.captureDeviceSetupCamera({ video: args.video, signal: stop.signal, kind: 'fathom-child-device-setup', ...(typeof args.onUnusableCode === 'function' ? { onUnusableCode: args.onUnusableCode } : {}) });
          if (closed) return;
          qr = camera.consumeDeviceSetupCameraScan(scan);
        } catch (error) { set({ phase: closed ? 'closed' : 'idle' }); throw error; }
        // Reject a dead code before making a key. Once confirmed, expiry never takes Receive away.
        if (closed || refuseScan()) return;
        const scanned = qr;
        if (!scanned) return;
        const [{ newDeviceKey }, { fromHex }, { deviceCheckWords }, { buildDeviceSetupHello }, { OpeningScope }] = await Promise.all([
          import('../../core/events/fact-event'), import('../../core/bytes'), import('../../core/sync/device-check-words'), import('../../core/sync/device-setup-message'), import('../../core/opening')]);
        if (closed) return;
        device = newDeviceKey(ports.install.rng);
        const code = fromHex(scanned.code, 16), scope = new OpeningScope();
        try {
          const words = Object.freeze([...deviceCheckWords(code, device.pubkey)]);
          hello = buildDeviceSetupHello({ device, recipient: scanned.device, code: scanned.code, rng: ports.install.rng, clock: ports.install.clock, scope, check: () => {} }).wire;
          set({ phase: 'words', words });
        } finally { code.fill(0); scope.cancel(); }
        await sendHello();
      })());
    },
    sendHello,
    receive(): Promise<void> {
      if (receiveJob) return receiveJob;
      if (!qr || !device || !ports.collect || closed || state.phase === 'receiving' || state.phase === 'done') return Promise.resolve();
      const code = qr, key = device, collect = ports.collect;
      set({ phase: 'receiving' });
      const job = own((async () => {
        const [{ proveChildDeviceSetup }, { installChildDevice }, { openDeviceSetupMessage }, { OpeningScope }] = await Promise.all([
          import('../../core/sync/child-device-setup'), import('../../app/child-device-setup'), import('../../core/sync/device-setup-message'), import('../../core/opening')]);
        if (closed) return;
        const wires: string[] = [];
        const open = (wire: string) => {
          if (closed) return null;
          const opening = new OpeningScope();
          try {
            const opened = openDeviceSetupMessage(wire, key, opening, () => {});
            if (opened.kind !== 'index' || opened.sender !== code.device) return null;
            return Object.freeze({ packet: opened.packet, part: opened.part, parts: opened.parts, ids: opened.ids, at: opened.inner.created_at });
          } catch { return null; } finally { opening.cancel(); }
        };
        try {
          await collect.call(undefined, Object.freeze({ relays: code.relays, device: key.pubkey, signal: stop.signal, authenticate, open, accept: (wire: string) => { if (!closed) wires.push(wire); } }));
        } catch { if (!closed) set({ phase: 'none' }); return; }
        if (closed) return;
        if (!wires.length) { set({ phase: 'none' }); return; }
        const scope = new OpeningScope();
        try {
          let proof;
          try { proof = proveChildDeviceSetup({ qr: code, device: key, wires, scope }); } catch { set({ phase: 'refused' }); return; }
          // Local installation owns this borrowed key until its actual body settles, including after close.
          set({ installing: true });
          try {
            const installed = await installChildDevice(ports.install, { qr: code, device: key, proof });
            set({ phase: installed.ok ? 'done' : 'already-here', words: null, installing: false });
          } catch (error) { set({ installing: false }); throw error; }
        } finally { scope.cancel(); }
      })());
      receiveJob = job;
      const clear = (): void => { if (receiveJob === job) receiveJob = null; };
      void job.then(clear, clear);
      return job;
    },
    close(): Promise<void> {
      if (closing) return closing;
      closed = true;
      if (state.phase !== 'done') state = Object.freeze({ ...state, phase: 'closed', words: null });
      // Assign before abort callbacks can reenter close. Never zero while an admitted body owns the key.
      closing = Promise.resolve().then(async () => {
        while (owned.size) await Promise.allSettled([...owned]);
        device?.secretKey.fill(0); device = null; qr = null; hello = null;
      });
      stop.abort();
      return closing;
    },
  };
}
