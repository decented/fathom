import { afterEach, describe, expect, it, vi } from 'vitest';
import QRCode from 'qrcode';
import { compactDeviceSetupQr, encodeDeviceSetupQr, expandDeviceSetupQr, type DeviceSetupQr } from '../../core/sync/device-setup-qr';
import { captureDeviceSetupCamera, consumeDeviceSetupCameraScan, type DeviceSetupCameraScan } from './device-setup-camera';

const qr: DeviceSetupQr = Object.freeze({ v: 1, type: 'fathom-adult-device-setup', familyId: '01'.repeat(16),
  person: '02'.repeat(32), manager: '03'.repeat(32), device: '04'.repeat(32), code: '05'.repeat(16),
  issuedAt: 1000, expiresAt: 1600, anchor: '06'.repeat(32), floorVersion: 1, head: '07'.repeat(32), headVersion: 2,
  chainDigest: '08'.repeat(32), relays: ['wss://example.test'] });
const wire = encodeDeviceSetupQr(qr, () => {});
function deferred<T>() { let resolve!: (value: T) => void, reject!: (reason: unknown) => void; const promise = new Promise<T>((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

/** Browser boundary double, independent qrcode encoder and REAL installed @forgesworn/qr decoder.
 * The separate browser witness must prove native video/canvas frame capture. */
type PictureVariant = 'normal' | 'inverted' | 'rotated' | 'mirrored';
function picture(text: string, variant: PictureVariant = 'normal'): Uint8ClampedArray {
  const matrix = QRCode.create(text, { errorCorrectionLevel: 'M' }).modules;
  const edge = (matrix.size + 8) * 4, pixels = new Uint8ClampedArray(edge * edge * 4).fill(255);
  for (let y = 0; y < edge; y++) for (let x = 0; x < edge; x++) {
    const row = Math.floor(y / 4) - 4, column = Math.floor(x / 4) - 4;
    if (row >= 0 && column >= 0 && row < matrix.size && column < matrix.size && matrix.get(row, column)) {
      const at = (y * edge + x) * 4; pixels[at] = 0; pixels[at + 1] = 0; pixels[at + 2] = 0;
    }
  }
  if (variant === 'normal') return pixels;
  const transformed = new Uint8ClampedArray(pixels.length);
  for (let y = 0; y < edge; y++) for (let x = 0; x < edge; x++) {
    const source = (y * edge + x) * 4;
    const target = (variant === 'rotated' ? x * edge + edge - 1 - y : variant === 'mirrored' ? y * edge + edge - 1 - x : y * edge + x) * 4;
    for (let channel = 0; channel < 4; channel++) transformed[target + channel] = variant === 'inverted' && channel < 3 ? 255 - pixels[source + channel]! : pixels[source + channel]!;
  }
  return transformed;
}
function world(text = compactDeviceSetupQr(wire), variant: PictureVariant = 'normal') {
  let original = picture(text, variant);
  const edge = Math.sqrt(original.length / 4);
  const stop1 = vi.fn(), stop2 = vi.fn();
  const track1 = Object.assign(new EventTarget(), { stop: stop1, readyState: 'live' });
  const track2 = Object.assign(new EventTarget(), { stop: stop2, readyState: 'live' });
  const stream = { getTracks: () => [track1, track2] } as unknown as MediaStream;
  const media = deferred<MediaStream>(), play = deferred<void>();
  const requested = vi.fn(() => media.promise), frames = new Map<number, FrameRequestCallback>(); let next = 0;
  const document = new EventTarget() as EventTarget & { hidden: boolean; createElement: ReturnType<typeof vi.fn> };
  document.hidden = false;
  const browserWindow = new EventTarget();
  let drawError: unknown, drawFails = false, readAbort: (() => void) | undefined;
  const captured: Uint8ClampedArray[] = [];
  const draw = vi.fn(() => { if (drawFails) throw drawError; });
  const canvas = { width: 0, height: 0, getContext: vi.fn(() => ({ drawImage: draw, getImageData: vi.fn(() => {
    const data = original.slice(); captured.push(data); readAbort?.(); return { data };
  }) })) };
  document.createElement = vi.fn(() => canvas);
  class Video {
    srcObject: MediaStream | null = null; muted = false; playsInline = false; readyState = 2;
    videoWidth = edge; videoHeight = edge; play = vi.fn(() => play.promise); pause = vi.fn();
  }
  const video = new Video() as unknown as HTMLVideoElement;
  vi.stubGlobal('HTMLVideoElement', Video); vi.stubGlobal('document', document); vi.stubGlobal('window', browserWindow);
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: requested } });
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.set(++next, callback); return next; });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id); });
  async function ready() {
    media.resolve(stream); play.resolve();
    for (let i = 0; i < 100 && !frames.size; i++) await tick();
    expect(frames.size).toBe(1);
  }
  function frame() { const pending = [...frames]; frames.clear(); for (const [, callback] of pending) callback(0); }
  return { video, stream, media, play, requested, stop1, stop2, track1, track2, frames, document, browserWindow, canvas, captured, draw,
    ready, frame, blank() { original = new Uint8ClampedArray(original.length).fill(255); }, show(next: string) { original = picture(next, variant); const side = Math.sqrt(original.length / 4); Object.assign(video, { videoWidth: side, videoHeight: side }); }, failDraw(error: unknown) { drawError = error; drawFails = true; }, abortRead(fn: () => void) { readAbort = fn; } };
}
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('a camera request that is answered no', () => {
  const refuse = async (name: string, target: string) => {
    vi.stubEnv('VITE_FATHOM_TARGET', target);
    const w = world(), pending = captureDeviceSetupCamera({ video: w.video }), result = pending.catch(error => error);
    w.media.reject(new DOMException('no', name)); await tick();
    return { error: await result as Error & { reason?: string }, w };
  };
  it('says no camera for NotFoundError on every target, and releases the camera owner', async () => {
    for (const target of ['web', 'android', 'desktop']) {
      const { error, w } = await refuse('NotFoundError', target);
      expect(error).toMatchObject({ name: 'NotFoundError', reason: 'no-camera' });
      const next = world(), scan = captureDeviceSetupCamera({ video: next.video }); await next.ready(); next.frame(); await scan; expect(w.requested).toHaveBeenCalledTimes(1);
    }
  });
  it('says refused for NotAllowedError in the desktop app only; the web and Android builds keep it as the browser\'s own error', async () => {
    expect((await refuse('NotAllowedError', 'desktop')).error).toMatchObject({ name: 'NotAllowedError', reason: 'camera-refused' });
    for (const target of ['web', 'android']) { const { error } = await refuse('NotAllowedError', target); expect(error.name).toBe('NotAllowedError'); expect(error.reason).toBeUndefined(); }
    const other = await refuse('NotReadableError', 'desktop'); expect(other.error.reason).toBeUndefined();
  });
  it('a refusal is not remembered: the next scan asks again', async () => {
    await refuse('NotAllowedError', 'desktop');
    const w = world(), pending = captureDeviceSetupCamera({ video: w.video }); await w.ready(); w.frame(); await pending;
    expect(w.requested).toHaveBeenCalledTimes(1);
  });
});

describe('private device setup camera owner', () => {
  it.each(['inverted', 'rotated', 'mirrored'] as const)('reads independently encoded %s adult and child frames and drains camera work', async variant => {
    for (const kind of ['fathom-adult-device-setup', 'fathom-child-device-setup'] as const) {
      const issued = encodeDeviceSetupQr({ ...qr, type: kind }, () => {});
      const w = world(compactDeviceSetupQr(issued), variant);
      const pending = captureDeviceSetupCamera({ video: w.video, kind });
      await w.ready(); w.frame();
      const token = await pending;
      expect(consumeDeviceSetupCameraScan(token)).toEqual({ ...qr, type: kind });
      expect(w.stop1).toHaveBeenCalledTimes(1); expect(w.stop2).toHaveBeenCalledTimes(1);
      expect(w.video.srcObject).toBeNull(); expect(w.frames.size).toBe(0);
      expect(w.canvas.width).toBe(0); expect(w.canvas.height).toBe(0);
      expect(w.captured).toHaveLength(1); expect(w.captured[0]!.every(value => value === 0)).toBe(true);
    }
  });

  it('decodes real QR pixels, drains both tracks/preview/canvas and issues a single-use opaque scan', async () => {
    const w = world(), pending = captureDeviceSetupCamera({ video: w.video }); await w.ready(); w.frame();
    const token = await pending;
    expect(w.requested).toHaveBeenCalledWith({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } } });
    expect(w.stop1).toHaveBeenCalledTimes(1); expect(w.stop2).toHaveBeenCalledTimes(1);
    expect(w.video.srcObject).toBeNull(); expect(w.video.pause).toHaveBeenCalledTimes(1);
    expect(w.canvas.width).toBe(0); expect(w.canvas.height).toBe(0); expect(w.frames.size).toBe(0);
    expect(w.captured).toHaveLength(1); expect(w.captured[0]!.every(value => value === 0)).toBe(true);
    expect(Object.keys(token)).toEqual([]); expect(Object.isFrozen(token)).toBe(true);
    expect(consumeDeviceSetupCameraScan(token)).toEqual(qr);
    expect(() => consumeDeviceSetupCameraScan(token)).toThrow('camera scan required');
    expect(() => consumeDeviceSetupCameraScan(Object.freeze({}) as DeviceSetupCameraScan)).toThrow('camera scan required');
  });
  it('reserves before option getters and refuses reentry without reading newer options', async () => {
    const w = world(); let nested: Promise<DeviceSetupCameraScan> | undefined; const read = vi.fn(() => w.video);
    const pending = captureDeviceSetupCamera({ get video() { nested = captureDeviceSetupCamera({ get video() { return read(); } }); void nested.catch(() => {}); return w.video; } });
    await expect(nested).rejects.toMatchObject({ name: 'InvalidStateError' }); expect(read).not.toHaveBeenCalled();
    await w.ready(); w.frame(); await pending;
  });
  it('owns a late stream after abort; a newer acquisition stays blocked until both tracks stop', async () => {
    const w = world(), abort = new AbortController(), pending = captureDeviceSetupCamera({ video: w.video, signal: abort.signal });
    const result = pending.catch(error => error); let settled = false; void pending.then(() => { settled = true; }, () => { settled = true; });
    abort.abort(); await tick(); expect(settled).toBe(false);
    await expect(captureDeviceSetupCamera({ video: w.video })).rejects.toMatchObject({ name: 'InvalidStateError' });
    w.media.resolve(w.stream); expect(await result).toMatchObject({ name: 'AbortError' });
    expect(w.stop1).toHaveBeenCalledTimes(1); expect(w.stop2).toHaveBeenCalledTimes(1); expect(w.video.play).not.toHaveBeenCalled();
    const next = world(), scan = captureDeviceSetupCamera({ video: next.video }); await next.ready(); next.frame(); await scan;
  });
  it('stops known tracks immediately but drains a pending play before release', async () => {
    const w = world(), abort = new AbortController(), pending = captureDeviceSetupCamera({ video: w.video, signal: abort.signal });
    const result = pending.catch(error => error); w.media.resolve(w.stream); await tick(); expect(w.video.play).toHaveBeenCalled();
    let settled = false; void result.then(() => { settled = true; });
    abort.abort(); expect(w.stop1).toHaveBeenCalledTimes(1); expect(w.video.srcObject).toBeNull();
    await tick(); expect(settled).toBe(false);
    await expect(captureDeviceSetupCamera({ video: w.video })).rejects.toMatchObject({ name: 'InvalidStateError' });
    w.play.resolve(); expect(await result).toMatchObject({ name: 'AbortError' }); expect(w.frames.size).toBe(0);
  });
  it('cancelled frame waits wake and drain without another animation frame', async () => {
    const w = world(), abort = new AbortController(), pending = captureDeviceSetupCamera({ video: w.video, signal: abort.signal });
    const result = pending.catch(error => error); await w.ready(); abort.abort();
    expect(await result).toMatchObject({ name: 'AbortError' }); expect(w.frames.size).toBe(0); expect(w.draw).not.toHaveBeenCalled();
  });
  it.each(['visibilitychange', 'pagehide'])('stops on %s without publishing camera completion', async name => {
    const w = world(), pending = captureDeviceSetupCamera({ video: w.video }), result = pending.catch(error => error); await w.ready();
    if (name === 'visibilitychange') { w.document.hidden = true; w.document.dispatchEvent(new Event(name)); }
    else w.browserWindow.dispatchEvent(new Event(name));
    expect(await result).toMatchObject({ name: 'AbortError' }); expect(w.stop1).toHaveBeenCalledTimes(1); expect(w.frames.size).toBe(0);
  });
  it('says why it stopped: a person cancelling is not the camera stopping by itself', async () => {
    const stoppedBy = async (act: (w: ReturnType<typeof world>, abort: AbortController) => void) => {
      const w = world(), abort = new AbortController(), pending = captureDeviceSetupCamera({ video: w.video, signal: abort.signal });
      const result = pending.catch(error => error); await w.ready(); act(w, abort); return result;
    };
    expect(await stoppedBy((_w, abort) => abort.abort())).toMatchObject({ name: 'AbortError', reason: 'cancelled' });
    expect(await stoppedBy(w => { w.document.hidden = true; w.document.dispatchEvent(new Event('visibilitychange')); })).toMatchObject({ name: 'AbortError', reason: 'camera-stopped' });
    expect(await stoppedBy(w => { w.browserWindow.dispatchEvent(new Event('pagehide')); })).toMatchObject({ name: 'AbortError', reason: 'camera-stopped' });
    expect(await stoppedBy(w => { w.track1.dispatchEvent(new Event('ended')); })).toMatchObject({ name: 'AbortError', reason: 'camera-stopped' });
  });
  it('wipes captured pixels when cancellation occurs during frame readback', async () => {
    const w = world(), abort = new AbortController(), pending = captureDeviceSetupCamera({ video: w.video, signal: abort.signal });
    const result = pending.catch(error => error); w.abortRead(() => abort.abort()); await w.ready(); w.frame();
    expect(await result).toMatchObject({ name: 'AbortError' }); expect(w.captured[0]!.every(value => value === 0)).toBe(true);
  });
  // Changed on purpose (a decoded QR that is not a set-up code of the kind wanted used to end the scan as `invalid-qr`): it now says so once and the scan carries on.
  const unusable: Array<[string, string]> = [['a URL', 'https://example.test/add-device?code=abc'], ['a QR holding plain text', 'hello'], ['a JSON payload', wire]];
  it.each(unusable)('a decoded QR that is %s does not end the scan: it is reported once, the camera stays on, nothing is kept', async (_name, text) => {
    const w = world(text), onUnusableCode = vi.fn(), pending = captureDeviceSetupCamera({ video: w.video, onUnusableCode });
    const result = pending.catch(error => error); await w.ready();
    for (let i = 0; i < 5; i++) { w.frame(); await tick(); }
    expect(onUnusableCode).toHaveBeenCalledTimes(1); expect(w.stop1).not.toHaveBeenCalled(); expect(w.frames.size).toBe(1);
    expect(w.captured).toHaveLength(5); expect(w.captured.every(pixels => pixels.every(value => value === 0))).toBe(true);
    w.show(compactDeviceSetupQr(wire)); w.frame();
    const scan = await result as DeviceSetupCameraScan; expect(consumeDeviceSetupCameraScan(scan)).toEqual(qr);
    expect(onUnusableCode).toHaveBeenCalledTimes(1); expect(w.stop1).toHaveBeenCalledTimes(1);
  });
  it('reports an unusable code again only after a frame that held no code', async () => {
    const w = world('hello'), onUnusableCode = vi.fn(), abort = new AbortController(), pending = captureDeviceSetupCamera({ video: w.video, signal: abort.signal, onUnusableCode });
    const result = pending.catch(error => error); await w.ready();
    w.frame(); await tick(); w.frame(); await tick(); expect(onUnusableCode).toHaveBeenCalledTimes(1);
    w.blank(); w.frame(); await tick(); expect(onUnusableCode).toHaveBeenCalledTimes(1);
    w.show('hello'); w.frame(); await tick(); expect(onUnusableCode).toHaveBeenCalledTimes(2);
    abort.abort(); expect(await result).toMatchObject({ name: 'AbortError', reason: 'cancelled' });
  });
  it('treats a code too large to use like any other unusable one, and an adult code on a child scan and the reverse', async () => {
    const big = (() => { // a well-formed compact code that declares 17 relays: refused as scope-too-large
      const A = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:', zero = compactDeviceSetupQr(encodeDeviceSetupQr({ ...qr, relays: [] }, () => {}));
      const bytes: number[] = []; const v = (c: string) => A.indexOf(c);
      for (let i = 0; i + 2 < zero.length; i += 3) { const n = v(zero[i]!) + v(zero[i + 1]!) * 45 + v(zero[i + 2]!) * 2025; bytes.push(n >> 8, n & 255); }
      if (zero.length % 3) bytes.push(v(zero[zero.length - 2]!) + v(zero[zero.length - 1]!) * 45);
      bytes[bytes.length - 1] = 17;
      let out = ''; for (let i = 0; i + 1 < bytes.length; i += 2) { const n = bytes[i]! * 256 + bytes[i + 1]!; out += A[n % 45]! + A[Math.floor(n / 45) % 45]! + A[Math.floor(n / 2025)]!; }
      if (bytes.length % 2) { const n = bytes[bytes.length - 1]!; out += A[n % 45]! + A[Math.floor(n / 45)]!; }
      return out;
    })();
    expect(() => expandDeviceSetupQr(big)).toThrow(expect.objectContaining({ reason: 'scope-too-large' }));
    const child = compactDeviceSetupQr(encodeDeviceSetupQr({ ...qr, type: 'fathom-child-device-setup' }, () => {}));
    for (const [kind, text] of [[undefined, big], [undefined, child], ['fathom-child-device-setup' as const, compactDeviceSetupQr(wire)]] as const) {
      const w = world(text), onUnusableCode = vi.fn(), pending = captureDeviceSetupCamera({ video: w.video, ...(kind ? { kind } : {}), onUnusableCode });
      const result = pending.catch(error => error); await w.ready(); w.frame(); await tick();
      expect(onUnusableCode).toHaveBeenCalledTimes(1); expect(w.stop1).not.toHaveBeenCalled(); expect(w.frames.size).toBe(1);
      w.show(compactDeviceSetupQr(encodeDeviceSetupQr({ ...qr, type: kind ?? 'fathom-adult-device-setup' }, () => {}))); w.frame();
      expect(consumeDeviceSetupCameraScan(await result as DeviceSetupCameraScan)).toMatchObject({ type: kind ?? 'fathom-adult-device-setup' });
    }
  });
  it('still ends the scan, as before, when the failure is not a QR we cannot use', async () => {
    const w = world(), pending = captureDeviceSetupCamera({ video: w.video, onUnusableCode: () => {} }), result = pending.catch(error => error);
    w.failDraw(new Error('draw failed')); await w.ready(); w.frame();
    expect(await result).toMatchObject({ message: 'draw failed' }); expect(w.stop1).toHaveBeenCalledTimes(1);
  });
  it('an unusable code is not a reason to fail when no one listens, and a throwing listener does not end the scan', async () => {
    for (const onUnusableCode of [undefined, () => { throw new Error('listener'); }]) {
      const w = world('hello'), pending = captureDeviceSetupCamera({ video: w.video, ...(onUnusableCode ? { onUnusableCode } : {}) });
      const result = pending.catch(error => error); await w.ready(); w.frame(); await tick();
      expect(w.stop1).not.toHaveBeenCalled(); expect(w.frames.size).toBe(1);
      w.show(compactDeviceSetupQr(wire)); w.frame(); expect(consumeDeviceSetupCameraScan(await result as DeviceSetupCameraScan)).toEqual(qr);
    }
  });
  it('skips unavailable video data without decoding and can still cancel', async () => {
    const w = world(), abort = new AbortController(), pending = captureDeviceSetupCamera({ video: w.video, signal: abort.signal });
    const result = pending.catch(error => error); Object.assign(w.video, { readyState: 1 }); await w.ready(); w.frame(); await tick();
    expect(w.draw).not.toHaveBeenCalled(); expect(w.frames.size).toBe(1); abort.abort(); expect(await result).toMatchObject({ name: 'AbortError' });
  });
  it('bounds native frame dimensions before pixel readback', async () => {
    const w = world(), pending = captureDeviceSetupCamera({ video: w.video }), result = pending.catch(error => error);
    Object.assign(w.video, { videoWidth: 10000, videoHeight: 5000 });
    w.failDraw(new Error('inspect dimensions')); await w.ready(); w.frame(); await result;
    expect(w.draw).toHaveBeenCalledWith(w.video, 0, 0, 1280, 640);
  });
  it('retains first falsy play failure while stopping every track', async () => {
    const w = world(), pending = captureDeviceSetupCamera({ video: w.video }), result = pending.catch(error => error);
    w.stop1.mockImplementation(() => { throw new Error('later stop'); }); w.media.resolve(w.stream); w.play.reject(false);
    expect(await result).toBe(false); expect(w.stop1).toHaveBeenCalledTimes(1); expect(w.stop2).toHaveBeenCalledTimes(1); expect(w.video.srcObject).toBeNull();
  });
  it('a falsy stop failure rejects success, still stops remaining tracks and detaches preview', async () => {
    const w = world(), pending = captureDeviceSetupCamera({ video: w.video }), result = pending.catch(error => error);
    w.stop1.mockImplementation(() => { throw 0; }); await w.ready(); w.frame();
    expect(await result).toBe(0); expect(w.stop2).toHaveBeenCalledTimes(1); expect(w.video.srcObject).toBeNull(); expect(w.canvas.width).toBe(0);
  });
  it('detaches the preview even when pause fails', async () => {
    const w = world(), pending = captureDeviceSetupCamera({ video: w.video }), result = pending.catch(error => error);
    vi.mocked(w.video.pause).mockImplementation(() => { throw false; }); await w.ready(); w.frame();
    expect(await result).toBe(false); expect(w.video.srcObject).toBeNull(); expect(w.stop2).toHaveBeenCalledTimes(1);
  });
  it('does not stop or detach an unrelated replacement preview stream', async () => {
    const w = world(), abort = new AbortController(), pending = captureDeviceSetupCamera({ video: w.video, signal: abort.signal });
    const result = pending.catch(error => error); await w.ready(); const foreign = {} as MediaStream; w.video.srcObject = foreign; abort.abort();
    expect(await result).toMatchObject({ name: 'AbortError' }); expect(w.video.srcObject).toBe(foreign); expect(w.video.pause).not.toHaveBeenCalled(); expect(w.stop1).toHaveBeenCalledTimes(1);
  });
  it('already aborted requests acquire nothing and release the reservation', async () => {
    const w = world(), abort = new AbortController(); abort.abort();
    await expect(captureDeviceSetupCamera({ video: w.video, signal: abort.signal })).rejects.toMatchObject({ name: 'AbortError' }); expect(w.requested).not.toHaveBeenCalled();
    const pending = captureDeviceSetupCamera({ video: w.video }); await w.ready(); w.frame(); await pending;
  });
  it('checks cancellation again at the public handoff after physical cleanup', async () => {
    const w = world(), abort = new AbortController(), pending = captureDeviceSetupCamera({ video: w.video, signal: abort.signal });
    const result = pending.catch(error => error); w.stop2.mockImplementation(() => { queueMicrotask(() => abort.abort()); });
    await w.ready(); w.frame(); expect(await result).toMatchObject({ name: 'AbortError' });
    expect(w.video.srcObject).toBeNull(); expect(w.captured[0]!.every(value => value === 0)).toBe(true);
  });
  it('does not acquire or modify an existing unrelated preview', async () => {
    const w = world(), foreign = {} as MediaStream; w.video.srcObject = foreign;
    await expect(captureDeviceSetupCamera({ video: w.video })).rejects.toThrow('camera unavailable');
    expect(w.requested).not.toHaveBeenCalled(); expect(w.video.srcObject).toBe(foreign); expect(w.video.pause).not.toHaveBeenCalled();
  });
  it('keeps the first falsy option-getter failure and releases the reservation', async () => {
    const w = world();
    await expect(captureDeviceSetupCamera({ get video(): HTMLVideoElement { throw false; } })).rejects.toBe(false);
    expect(w.requested).not.toHaveBeenCalled();
    const pending = captureDeviceSetupCamera({ video: w.video }); await w.ready(); w.frame(); await pending;
  });
  it('retains the cold decoder import through abort and stops tracks before it settles', async () => {
    const w = world(), abort = new AbortController(), entered = deferred<void>(), release = deferred<void>();
    vi.resetModules();
    vi.doMock('./device-setup-qr-decoder', async () => { entered.resolve(); await release.promise; return vi.importActual('./device-setup-qr-decoder'); });
    try {
      const fresh = await import('./device-setup-camera');
      const pending = fresh.captureDeviceSetupCamera({ video: w.video, signal: abort.signal }), result = pending.catch(error => error);
      w.media.resolve(w.stream); w.play.resolve(); await entered.promise;
      abort.abort(); expect(w.stop1).toHaveBeenCalledTimes(1); expect(w.video.srcObject).toBeNull();
      await expect(fresh.captureDeviceSetupCamera({ video: w.video })).rejects.toMatchObject({ name: 'InvalidStateError' });
      let settled = false; void result.then(() => { settled = true; }); await tick(); expect(settled).toBe(false);
      release.resolve(); expect(await result).toMatchObject({ name: 'AbortError' }); expect(w.frames.size).toBe(0);
    } finally { release.resolve(); vi.doUnmock('./device-setup-qr-decoder'); vi.resetModules(); }
  });
  it('stops when an owned camera track ends unexpectedly', async () => {
    const w = world(), pending = captureDeviceSetupCamera({ video: w.video }), result = pending.catch(error => error);
    await w.ready(); w.track1.readyState = 'ended'; w.track1.dispatchEvent(new Event('ended'));
    expect(await result).toMatchObject({ name: 'AbortError' }); expect(w.stop2).toHaveBeenCalledTimes(1); expect(w.video.srcObject).toBeNull(); expect(w.frames.size).toBe(0);
  });
  it('still owns tracks when stream enumeration triggers cancellation before returning them', async () => {
    const w = world(), abort = new AbortController();
    w.stream.getTracks = () => { abort.abort(); return [w.track1, w.track2] as unknown as MediaStreamTrack[]; };
    const pending = captureDeviceSetupCamera({ video: w.video, signal: abort.signal }), result = pending.catch(error => error);
    w.media.resolve(w.stream); expect(await result).toMatchObject({ name: 'AbortError' });
    expect(w.stop1).toHaveBeenCalledTimes(1); expect(w.stop2).toHaveBeenCalledTimes(1); expect(w.video.play).not.toHaveBeenCalled();
  });
});
