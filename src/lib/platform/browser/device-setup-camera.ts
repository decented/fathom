import { DeviceSetupQrError, expandDeviceSetupQr, parseDeviceSetupQr, type DeviceSetupQr, type DeviceSetupQrType } from '../../core/sync/device-setup-qr';

/** A frame was decoded and all camera work drained. This conveys no family authority. */
export interface DeviceSetupCameraScan { readonly cameraScan: unique symbol }
const scans = new WeakMap<object, DeviceSetupQr>();
let busy = false;
/** Why the scan ended without a code: `cancelled` is the caller's own signal (a person pressing Cancel or leaving); `camera-stopped` is the camera ending by itself, because the page was hidden or
 * left, or the device took the camera back. The screen says which, so a person is never told "paused" for their own Cancel and a stopped camera is not left unexplained. */
export type DeviceSetupCameraStopReason = 'cancelled' | 'camera-stopped';
/** Why a camera request itself was answered no, for the screen to say: `no-camera` (the browser found none, `NotFoundError`) and, in the desktop app, `camera-refused` (`NotAllowedError`: the person chose Don't allow, or the
 * shell refuses every camera request on this system). The error is the browser's own, with the reason added; any other refusal goes on as it was. Compared inline so only the desktop build keeps the second. */
export type DeviceSetupCameraRefusalReason = 'no-camera' | 'camera-refused';
const refused = (error: unknown): unknown => {
  const name = error instanceof Error ? error.name : '';
  const reason: DeviceSetupCameraRefusalReason | null = name === 'NotFoundError' ? 'no-camera' : name === 'NotAllowedError' && import.meta.env.VITE_FATHOM_TARGET === 'desktop' ? 'camera-refused' : null;
  return reason ? Object.assign(error as Error, { reason }) : error;
};
const cancelled = (reason: DeviceSetupCameraStopReason = 'cancelled'): Error => Object.assign(new Error('Device setup camera stopped'), { name: 'AbortError', reason });
const invalid = (): Error => new TypeError('Device setup camera unavailable');

/** Single-use camera provenance, not a text/paste entry point or a chain proof. */
export function consumeDeviceSetupCameraScan(scan: DeviceSetupCameraScan): DeviceSetupQr {
  const qr = scans.get(scan);
  if (!qr) throw new TypeError('Device setup camera scan required');
  scans.delete(scan); return qr;
}

/** Call only from an explicit scan action. One physical acquisition across all callers.
 * Cancellation stops known tracks immediately, but late acquisition/import/play work
 * remains owned until it actually settles. No frames leave this browser. */
/** `kind` is the code type the scan reads (the adult code by default; a child's device reads a guardian's child code, M4 task 10).
 * A decoded QR that is not a set-up code of that kind (someone else's, the other kind's, or one too large to use) does not end the scan: `onUnusableCode` is called once when such a code comes into view
 * (not again for every frame it stays, and again only after a frame that held no code) and the camera keeps looking. It is told nothing about the code: the text is not kept. A code that reads
 * and is then refused, such as an expired one, is the caller's to judge after the scan returns. */
export function captureDeviceSetupCamera(options: { video: HTMLVideoElement; signal?: AbortSignal; kind?: DeviceSetupQrType; onUnusableCode?: () => void }): Promise<DeviceSetupCameraScan> {
  return scanCamera(options, deviceSetupCode, (qr) => {
    const token = Object.freeze(Object.create(null)) as DeviceSetupCameraScan;
    // Publish only after the finally below has drained and released the camera.
    scans.set(token, qr); return token;
  });
}

/** What a camera scan takes a code to be: `read` answers the code it holds, or undefined for text that is not one this scan can use (the scan then carries on); anything it throws ends the scan. */
type CodeReader<Code> = (text: string, kind: DeviceSetupQrType) => Code | undefined;
const deviceSetupCode: CodeReader<DeviceSetupQr> = (text, kind) => {
  // A code that is not a set-up code of this kind is a code we cannot use, not the end of the scan; anything else going wrong is.
  try { return parseDeviceSetupQr(expandDeviceSetupQr(text), kind); }
  catch (error) { if (!(error instanceof DeviceSetupQrError)) throw error; return undefined; }
};

/**
 * The same camera and decoder for a code that is not a device set-up code (a community calendar link, spec 09 §13): `read` is the caller's own parser, and the text of the first code it accepts
 * is returned. Nothing here knows what the code is for, and the set-up scan above is unchanged. One physical acquisition across both.
 */
export function captureCommunityCamera(options: { video: HTMLVideoElement; signal?: AbortSignal; onUnusableCode?: () => void }, read: (text: string) => boolean): Promise<string> {
  return scanCamera(options, (text) => (read(text) ? text : undefined), (text) => text);
}

function scanCamera<Code, Result>(options: { video: HTMLVideoElement; signal?: AbortSignal; kind?: DeviceSetupQrType; onUnusableCode?: () => void }, readCode: CodeReader<Code>, deliver: (code: Code) => Result): Promise<Result> {
  if (busy) return Promise.reject(Object.assign(new Error('Device setup camera busy'), { name: 'InvalidStateError' }));
  busy = true;
  let failed = false, failure: unknown;
  const latch = (error: unknown): void => { if (!failed) { failed = true; failure = error; } };
  let signal: AbortSignal | undefined, kind: DeviceSetupQrType = 'fathom-adult-device-setup', onUnusableCode: (() => void) | undefined;
  const live = (): void => { if (failed) throw failure; if (signal?.aborted) throw cancelled(); };
  const work = (async (): Promise<Result> => {
    let video: HTMLVideoElement | undefined, stream: MediaStream | undefined;
    let tracks: MediaStreamTrack[] | undefined, tracksStopped = false, previewOwned = false;
    let canvas: HTMLCanvasElement | undefined, pixels: Uint8ClampedArray | undefined;
    let frame: number | undefined, wake: (() => void) | undefined;
    let listening = false, unusableInView = false;
    const stopTracks = (): void => {
      if (tracksStopped || !tracks) return;
      tracksStopped = true;
      for (const track of tracks) { try { track.stop(); } catch (error) { latch(error); } }
    };
    const detach = (): void => {
      if (!previewOwned || !video) return;
      previewOwned = false;
      try {
        if (video.srcObject === stream) {
          try { video.pause(); } catch (error) { latch(error); }
          try { if (video.srcObject === stream) video.srcObject = null; } catch (error) { latch(error); }
        }
      } catch (error) { latch(error); }
    };
    const stopFor = (reason: DeviceSetupCameraStopReason) => (): void => {
      latch(cancelled(reason)); stopTracks(); detach();
      if (frame !== undefined) { try { cancelAnimationFrame(frame); } catch (error) { latch(error); } frame = undefined; }
      wake?.();
    };
    const stop = stopFor('cancelled'), stoppedByItself = stopFor('camera-stopped');
    const hidden = (): void => { if (document.hidden) stoppedByItself(); };
    try {
      // The reservation above precedes every caller-controlled getter.
      video = options.video; live(); signal = options.signal; live(); kind = options.kind ?? kind; live();
      { const listener = options.onUnusableCode; if (typeof listener === 'function') onUnusableCode = listener; } live();
      if (!(video instanceof HTMLVideoElement) || video.srcObject !== null || !navigator.mediaDevices?.getUserMedia || document.hidden) throw invalid();
      signal?.addEventListener('abort', stop, { once: true });
      document.addEventListener('visibilitychange', hidden); window.addEventListener('pagehide', stoppedByItself); listening = true;
      live();
      try { stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } } }); }
      catch (error) { throw refused(error); }
      // Late streams are acquired into this same owner before checking cancellation.
      tracks = [...stream.getTracks()]; live();
      for (const track of tracks) {
        track.addEventListener('ended', stoppedByItself, { once: true }); live();
        if (track.readyState === 'ended') throw invalid();
      }
      previewOwned = true; video.muted = true; video.playsInline = true; video.srcObject = stream;
      await video.play(); live();
      const decoder = await import('./device-setup-qr-decoder'); live();
      canvas = document.createElement('canvas');
      const context = canvas.getContext('2d', { willReadFrequently: true });
      live();
      if (!context) throw invalid();
      for (;;) {
        live();
        await new Promise<void>(resolve => { wake = resolve; frame = requestAnimationFrame(() => { frame = undefined; wake = undefined; resolve(); }); });
        live();
        const width = video.videoWidth, height = video.videoHeight;
        if (video.readyState < 2 || width === 0 || height === 0) continue;
        if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) throw invalid();
        const scale = Math.min(1, 1280 / Math.max(width, height));
        canvas.width = Math.max(1, Math.floor(width * scale)); canvas.height = Math.max(1, Math.floor(height * scale));
        context.drawImage(video, 0, 0, canvas.width, canvas.height); live();
        pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
        let qr: Code | undefined, unusable = false;
        try {
          live();
          // Decode actual RGBA pixels locally; no injected text decoder or URI handler.
          const decoded = decoder.decode({ data: pixels, width: canvas.width, height: canvas.height }, { channels: 4, inversion: 'both' });
          live();
          if (decoded) {
            qr = readCode(decoded.text, kind);
            unusable = qr === undefined;
          }
        } catch (error) { latch(error); throw failure; }
        finally {
          try { Uint8ClampedArray.prototype.fill.call(pixels, 0); } catch (error) { latch(error); }
          pixels = undefined;
        }
        live();
        if (unusable && !unusableInView) { try { onUnusableCode?.(); } catch { /* the listener's problem is not the scan's */ } }
        unusableInView = unusable;
        if (qr !== undefined) return deliver(qr);
      }
    } catch (error) { latch(error); throw failure; }
    finally {
      if (frame !== undefined) { try { cancelAnimationFrame(frame); } catch (error) { latch(error); } }
      if (pixels) { try { Uint8ClampedArray.prototype.fill.call(pixels, 0); } catch (error) { latch(error); } }
      for (const track of tracks ?? []) { try { track.removeEventListener('ended', stoppedByItself); } catch (error) { latch(error); } }
      stopTracks(); detach();
      if (canvas) {
        try { canvas.width = 0; } catch (error) { latch(error); }
        try { canvas.height = 0; } catch (error) { latch(error); }
      }
      try { signal?.removeEventListener('abort', stop); } catch (error) { latch(error); }
      if (listening) {
        try { document.removeEventListener('visibilitychange', hidden); } catch (error) { latch(error); }
        try { window.removeEventListener('pagehide', stoppedByItself); } catch (error) { latch(error); }
      }
      live();
    }
  })();
  // Both branches release only after physical work and cleanup have actually settled.
  return work.then(token => { busy = false; live(); return token; }, error => { busy = false; throw error; });
}
