import { type Environment, type EnvEvent, type Timers, WRITER_CHANNEL, type WriterChannel, type WriterMessage } from '../../app/runtime-ports';

// Browser adapters for the runtime's ports (spec 14 §3; M2 plan Task 7): the page's visibility, connectivity and focus, the cross-tab
// writer channel, and timers. Every global is passed in, so tests supply fakes and src/lib/app never touches the page.

interface DocumentLike extends EventTarget {
  readonly visibilityState: string;
}

/** Spec 03 §3 triggers: `visibilitychange` (to and from visible), `online`/`offline` and `focus`. */
export function browserEnvironment(g: { document: DocumentLike; window: EventTarget; navigator: { readonly onLine: boolean } }): Environment {
  return {
    visible: () => g.document.visibilityState === 'visible',
    online: () => g.navigator.onLine,
    subscribe(fn) {
      const onVisibility = (): void => fn(g.document.visibilityState === 'visible' ? 'visible' : 'hidden');
      const on = (e: EnvEvent) => (): void => fn(e);
      const onOnline = on('online');
      const onOffline = on('offline');
      const onFocus = on('focus');
      g.document.addEventListener('visibilitychange', onVisibility);
      g.window.addEventListener('online', onOnline);
      g.window.addEventListener('offline', onOffline);
      g.window.addEventListener('focus', onFocus);
      return () => {
        g.document.removeEventListener('visibilitychange', onVisibility);
        g.window.removeEventListener('online', onOnline);
        g.window.removeEventListener('offline', onOffline);
        g.window.removeEventListener('focus', onFocus);
      };
    },
  };
}

interface ChannelLike {
  postMessage(message: unknown): void;
  addEventListener(type: 'message', fn: (e: { data: unknown }) => void): void;
  removeEventListener(type: 'message', fn: (e: { data: unknown }) => void): void;
  close(): void;
}

/** Spec 05 §4: `BroadcastChannel('fathom-writer')`, where a writer announces that it has closed or committed. Other tabs' messages are untrusted input and are checked. */
export function browserWriterChannel(Channel: new (name: string) => ChannelLike): WriterChannel {
  const channel = new Channel(WRITER_CHANNEL);
  const listeners = new Set<(m: WriterMessage) => void>();
  channel.addEventListener('message', (e) => {
    const d = e.data as { type?: unknown; profile?: unknown } | null;
    if (typeof d !== 'object' || d === null || (d.type !== 'writer-closed' && d.type !== 'commit') || typeof d.profile !== 'string') return;
    const m: WriterMessage = { type: d.type, profile: d.profile };
    for (const fn of [...listeners]) fn(m);
  });
  return {
    post: (m) => channel.postMessage(m),
    subscribe(fn) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
  };
}

/** Real timers, for the app; tests use the fake clock instead (spec 16 §1). */
export function systemTimers(g: { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(handle: unknown): void }): Timers {
  return {
    schedule(ms, fn) {
      const handle = g.setTimeout(fn, ms);
      return () => g.clearTimeout(handle);
    },
  };
}
