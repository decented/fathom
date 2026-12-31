import { SYSTEM_OCR, validService } from '../../core/facts/connection';
import entry from '../../platform/browser/sync-worker-entry.ts?worker&url';
import { createSyncWorkerStarter } from '../../platform/browser/sync-worker-start';
import type { ModelJob, ModelReply } from '../../platform/browser/model-worker';
import { browserImageCodec } from '../../platform/browser/capture';
import { fitWithin, stripJpegMetadata } from '../../platform/browser/media';

/** `sent` is told the moment the job is handed over: from then on the provider may have the request, whatever becomes of the reply. */
export async function modelJob(
  job: ModelJob,
  signal: AbortSignal,
  allowed: () => boolean,
  sent?: () => void,
): Promise<ModelReply | { recognized: string }> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, job.task === 'transcribe' ? 120_000 : 30_000);
  let post: ((v: ModelJob) => void) | undefined;
  const start = createSyncWorkerStarter({
    pageUrl: () => location.href,
    fetch: (url, init) => fetch(url, init),
    createWorker(url, options) {
      const worker = new Worker(url, { ...options, name: 'fathom-model' });
      post = (v) => worker.postMessage(v);
      return worker;
    },
  });
  try {
    if (signal.aborted || !allowed()) throw new Error('Cancelled');
    if (job.service.provider === SYSTEM_OCR) {
      if (!validService(job.service)) throw new Error('Invalid local runtime');
      const selected = job.task !== 'catalogue';
      if (selected && (job.model !== SYSTEM_OCR || job.via !== 'direct' || job.task !== 'poster'))
        throw new Error('Invalid local model');
      const card = selected ? null : testCard();
      const jpeg = selected ? job.jpeg : card!.jpeg;
      const text = await systemText(jpeg, controller.signal, allowed);
      if (controller.signal.aborted || !allowed()) throw new Error('Cancelled');
      if (selected) return { recognized: text };
      return {
        models: text.trim() === card!.digits ? [{ id: SYSTEM_OCR, capabilities: ['vision'], via: 'direct' }] : [],
      };
    }
    const worker = await start(entry, controller.signal);
    try {
      return await new Promise<ModelReply>((resolve, reject) => {
        const fail = () => reject(new Error('Model unavailable'));
        controller.signal.addEventListener('abort', fail, { once: true });
        worker.onFailure(fail);
        worker.onMessage((reply) => {
          if (!reply || typeof reply !== 'object' || !('text' in reply || 'models' in reply)) fail();
          else resolve(reply as ModelReply);
        });
        if (signal.aborted || controller.signal.aborted || !allowed() || !post) fail();
        else {
          sent?.();
          post(job);
        }
      });
    } finally {
      worker.terminate();
    }
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
    controller.abort();
  }
}

export async function cleanPoster(file: File) {
  const codec = browserImageCodec(window);
  const image = await codec.decode(new Uint8Array(await file.arrayBuffer()), file.type);
  try {
    const { width, height } = fitWithin(image.width, image.height, 2048);
    const bytes = stripJpegMetadata(await codec.encodeJpeg(image, width, height, 0.85));
    return await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(new Error('Image unavailable'));
      reader.readAsDataURL(new Blob([bytes as BlobPart], { type: 'image/jpeg' }));
    });
  } finally {
    image.close();
  }
}

/** Probe an unlabelled catalogue entry with generated pixels, never a family photo. */
export function testCard() {
  const digits = String(1000 + (crypto.getRandomValues(new Uint16Array(1))[0]! % 9000));
  const canvas = document.createElement('canvas');
  canvas.width = 320;
  canvas.height = 150;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas unavailable');
  ctx.fillStyle = 'white';
  ctx.fillRect(0, 0, 320, 150);
  ctx.fillStyle = 'black';
  ctx.font = 'bold 84px sans-serif';
  ctx.fillText(digits, 30, 102);
  return { digits, jpeg: canvas.toDataURL('image/jpeg') };
}

type LocalDetector = new () => { detect: (image: ImageBitmap) => Promise<{ rawValue?: string }[]> };

/** This runtime receives decoded pixels in the current document. A generated card checks the OS actually recognises characters. */
async function systemText(jpeg: string, signal: AbortSignal, allowed: () => boolean): Promise<string> {
  const Detector = (window as Window & { TextDetector?: LocalDetector }).TextDetector;
  if (!Detector || signal.aborted || !allowed()) throw new Error('Recognition unavailable');
  const prefix = 'data:image/jpeg;base64,';
  if (!jpeg.startsWith(prefix) || jpeg.length > 6_000_000) throw new Error('Invalid local photo');
  const bytes = Uint8Array.from(atob(jpeg.slice(prefix.length)), (c) => c.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
  try {
    if (signal.aborted || !allowed()) throw new Error('Cancelled');
    return await new Promise<string>((resolve, reject) => {
      const cancel = () => reject(new Error('Cancelled'));
      signal.addEventListener('abort', cancel, { once: true });
      new Detector()
        .detect(bitmap)
        .then((rows) => {
          if (signal.aborted || !allowed()) return cancel();
          const text = rows
            .map((row) => row.rawValue ?? '')
            .join('\n')
            .trim();
          if (text.length > 100000) return reject(new Error('Too much text'));
          resolve(text);
        }, reject)
        .finally(() => signal.removeEventListener('abort', cancel));
    });
  } finally {
    bitmap.close();
  }
}

/** Confirm a catalogue entry with no modality metadata using a generated challenge. */
export async function checkTextModel(service: ModelJob['service'], model:string, via:string, signal:AbortSignal, allowed:()=>boolean) {
  const challenge=Array.from(crypto.getRandomValues(new Uint8Array(6)),b=>b.toString(16).padStart(2,'0')).join('');
  const reply=await modelJob({task:'probe-text',service,model,via,challenge},signal,allowed);
  return 'text' in reply && reply.text.trim()===challenge;
}
