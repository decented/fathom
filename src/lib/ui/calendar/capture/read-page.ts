import entry from '../../../platform/browser/sync-worker-entry.ts?worker&url';
import { createSyncWorkerStarter } from '../../../platform/browser/sync-worker-start';

/** The sync worker startup verifier checks origin, JavaScript MIME and response CSP before creating this isolated reader. */
export async function readPage(address: string, signal: AbortSignal): Promise<string> {
  let send: ((value: string) => void) | undefined;
  const start = createSyncWorkerStarter({
    pageUrl: () => location.href,
    fetch: (url, init) => fetch(url, init),
    createWorker(url, options) {
      const worker = new Worker(url, { ...options, name: 'fathom-calendar-page' });
      send = (value) => worker.postMessage(value);
      return worker;
    },
  });
  const worker = await start(entry, signal);
  try {
    const page = await new Promise<{ text: string; html: boolean }>((resolve, reject) => {
      const fail = () => reject(new Error('Page unavailable'));
      if (signal.aborted || !send) {
        fail();
        return;
      }
      signal.addEventListener('abort', fail, { once: true });
      worker.onFailure(fail);
      worker.onMessage((result) => {
        if (
          result &&
          typeof result === 'object' &&
          'text' in result &&
          typeof result.text === 'string' &&
          'html' in result &&
          typeof result.html === 'boolean'
        )
          resolve({ text: result.text, html: result.html });
        else fail();
      });
      send(address);
    });
    if (!page.html) return page.text.trim();
    // Template contents have an inert owner document. Keep all imported nodes out of the live document.
    const template = document.createElement('template');
    template.innerHTML = page.text;
    for (const node of template.content.querySelectorAll('script,style,template,iframe,object,head,noscript'))
      node.remove();
    for (const node of template.content.querySelectorAll('br,p,li,h1,h2,h3,div')) node.after('\n');
    return (template.content.textContent ?? '').trim();
  } finally {
    worker.terminate();
  }
}
