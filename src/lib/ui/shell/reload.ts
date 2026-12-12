import { SKIP_WAITING, SKIP_WAITING_ASKED } from '../../platform/sw/shell-worker';
import { usesServiceWorker } from '../../platform/target';

// "Reload" on the screens that say the app was updated in another tab, or that the data on the device is from a newer version (M2 final re-check). Under the versioned
// service worker (spec 14 §7) a plain reload is served the old version's shell again and meets the same newer database. So, on this explicit press only, a worker that is
// waiting is told to take over first, and the page reloads when it has. No editor is open on these screens (the update screen has replaced the app), and nothing else
// ever asks a worker to skip waiting.
//
// Waking and activating the worker can take longer than any fixed time on a slow device, and a reload before it has taken over is served by the old shell, which shows the
// same screen again. So a slow takeover is waited for, with a visible status, and never reloaded past; only a worker that has stopped being able to take over (or a much
// longer cap) ends the wait without a reload, with a message that says what to do.
//
// The browser can also drop a takeover it was asked for (M4 F1). Chromium stops the old worker before it activates the new one; when something starts the old worker again
// while it is stopping, the activation is not retried, and asking again does nothing (only the first pending `skipWaiting` arms it), so the wait would run to the cap. A
// navigation re-arms it: the browser tries to activate a waiting worker on every navigation it handles. This page's own reload must not be that navigation (when it reaches
// the old worker as that worker is being stopped, the browser neither answers it nor falls back, and the page hangs). So, once the waiting worker has said it asked
// (SKIP_WAITING_ASKED) and is still waiting at the next wait, an inert same-origin document is loaded in a hidden frame (`rearm`), and the page keeps waiting for the takeover
// as before. The frame goes when the wait ends.
/** How often, while the new worker has not yet taken over, the status is refreshed and the worker is asked again (and, once it has said it asked, the takeover re-armed). */
export const TAKEOVER_WAIT_MS = 5000;
/** The longest the wait goes on for before it says to close every tab: the reload is then not done, because it would only land on the old version. */
export const TAKEOVER_CAP_MS = 60_000;

/** `updating`: the new version is taking over, the page reloads when it has. `stuck`: it did not, and the person is told what to do. */
export type ReloadStatus = 'updating' | 'stuck';

export interface ReloadPorts {
  serviceWorker: (Pick<ServiceWorkerContainer, 'getRegistration' | 'addEventListener' | 'removeEventListener'> & Partial<Pick<ServiceWorkerContainer, 'startMessages'>>) | undefined;
  reload(): void;
  /** Reports the state of the wait to the screen. */
  onStatus?(status: ReloadStatus): void;
  clock?: { now(): number; setTimeout(fn: () => void, ms: number): unknown; clearTimeout(id: unknown): void };
  /** Has the browser try the activation again without navigating this page (`rearmInFrame`). Returns what undoes it. */
  rearm?(): () => void;
}

/** A document the shell precaches that is not the app (so nothing boots in the frame): the web app manifest. */
export const REARM_URL = '/manifest.webmanifest';

/** Loads REARM_URL in a hidden frame that may not run scripts: a navigation the browser checks for a waiting worker. Returns the frame's remover. */
export function rearmInFrame(doc: Document = document): () => void {
  const frame = doc.createElement('iframe');
  frame.hidden = true;
  frame.setAttribute('aria-hidden', 'true');
  frame.setAttribute('sandbox', 'allow-same-origin'); // same origin, so the service worker handles its navigation; no scripts
  frame.src = REARM_URL;
  doc.body.append(frame);
  return () => frame.remove();
}

const REAL_CLOCK = {
  now: (): number => Date.now(),
  setTimeout: (fn: () => void, ms: number): unknown => setTimeout(fn, ms),
  clearTimeout: (id: unknown): void => clearTimeout(id as ReturnType<typeof setTimeout>),
};

function defaultPorts(): ReloadPorts {
  return { serviceWorker: typeof navigator === 'undefined' || !usesServiceWorker ? undefined : navigator.serviceWorker, reload: () => location.reload(), rearm: () => rearmInFrame() };
}

export async function reloadToUpdate(ports: ReloadPorts = defaultPorts()): Promise<void> {
  try {
    const waiting = (await ports.serviceWorker?.getRegistration())?.waiting;
    if (waiting && ports.serviceWorker) {
      if (!(await takeOver(waiting, ports.serviceWorker, ports))) return;
    }
  } catch (e) {
    console.error(e); // a reload with no new worker is still a reload
  }
  ports.reload();
}

/** True when the new version has taken over (reload now); false when it has not and the wait ended with the `stuck` status. */
function takeOver(worker: ServiceWorker, container: NonNullable<ReloadPorts['serviceWorker']>, ports: ReloadPorts): Promise<boolean> {
  const clock = ports.clock ?? REAL_CLOCK;
  const started = clock.now();
  return new Promise<boolean>((resolve) => {
    let timer: unknown;
    let asked = false; // the waiting worker said it had called skipWaiting
    let disarm = (): void => {};
    const end = (reload: boolean): void => {
      clock.clearTimeout(timer);
      disarm();
      container.removeEventListener('controllerchange', onChange);
      container.removeEventListener('message', onMessage);
      resolve(reload);
    };
    const onChange = (): void => end(true);
    const onMessage = (event: Event): void => {
      if ((event as MessageEvent).data?.type === SKIP_WAITING_ASKED) asked = true;
    };
    const ask = (): void => {
      try {
        worker.postMessage({ type: SKIP_WAITING }); // asking again is harmless: it wakes a worker that went to sleep
      } catch (e) {
        console.error(e);
      }
    };
    const tick = (): void => {
      if (worker.state === 'activated') return end(true); // it took over; the event only needs to have been missed
      if (worker.state === 'redundant' || clock.now() - started >= TAKEOVER_CAP_MS) {
        ports.onStatus?.('stuck');
        return end(false);
      }
      // The browser was asked and the worker is still waiting, not even activating: it dropped the takeover (a frame while it is only slow does no harm). A fresh frame
      // each time, in case a frame's navigation went nowhere.
      if (asked && worker.state === 'installed') {
        disarm();
        disarm = (): void => {};
        try {
          disarm = ports.rearm?.() ?? disarm; // a failed frame must not stop the wait: the next tick and the 60 s cap still run
        } catch (e) {
          console.error(e);
        }
      }
      ask();
      timer = clock.setTimeout(tick, TAKEOVER_WAIT_MS);
    };
    container.addEventListener('controllerchange', onChange);
    container.addEventListener('message', onMessage);
    container.startMessages?.(); // a listener added with addEventListener does not start the page's message queue by itself
    ports.onStatus?.('updating');
    ask();
    timer = clock.setTimeout(tick, TAKEOVER_WAIT_MS);
  });
}
