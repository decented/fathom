import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Drives the debug app on a USB phone for test/android-device: adb for the system (install state, reverse ports, the document picker, screenshots) and the
// WebView's DevTools socket for the page (a debug build is inspectable; a release never is). ANDROID_SERIAL picks the phone; ANDROID_HOME finds adb.
export const PACKAGE = 'org.decented.fathom.debug';
const ADB = join(process.env['ANDROID_HOME'] ?? '', 'platform-tools/adb');
const SERIAL = process.env['ANDROID_SERIAL'] ?? '';
// The same helpers the desktop probe build injects (src-tauri/probes/control.js), so a step reads the same on both shells.
const HELPERS = readFileSync(new URL('../../src-tauri/probes/control.js', import.meta.url), 'utf8');

export function adb(...args: string[]): string {
  if (!SERIAL) throw new Error('Set ANDROID_SERIAL to the phone');
  return execFileSync(ADB, ['-s', SERIAL, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

interface Reply { result?: { result?: { value?: unknown }; exceptionDetails?: { text?: string; exception?: { description?: string } } }; error?: { message: string } }

export class Phone {
  private socket: WebSocket | null = null;
  private forward = '';
  private hierarchy = '';
  private next = 1;
  private readonly pending = new Map<number, (message: Reply) => void>();
  readonly console: string[] = [];

  constructor(private readonly out: string) {}

  /** Starts the app with no data of its own and attaches to its page. */
  async start(fresh: boolean): Promise<void> {
    adb('shell', 'am', 'force-stop', PACKAGE);
    if (fresh) adb('shell', 'pm', 'clear', PACKAGE);
    adb('shell', 'am', 'start', '-W', '-n', `${PACKAGE}/org.fathom.trial.MainActivity`);
    await this.attach();
  }

  async attach(): Promise<void> {
    this.disconnect();
    let pid = '';
    for (let i = 0; i < 100 && !pid; i++) { try { pid = adb('shell', 'pidof', PACKAGE).trim(); } catch { await sleep(100); } }
    if (!pid) throw new Error('the app did not start');
    if (this.forward) adb('forward', '--remove', `tcp:${this.forward}`);
    this.forward = adb('forward', 'tcp:0', `localabstract:webview_devtools_remote_${pid}`).trim();
    // The first WebView can be replaced while it starts. Retry discovery and enabling
    // the debugger only. Never replay a command that could already have saved a change.
    let attempts = 0;
    const until = Date.now() + 20_000;
    do {
      let url: string | undefined;
      try {
        const response = await fetch(`http://127.0.0.1:${this.forward}/json/list`, { signal: AbortSignal.timeout(2000) });
        const pages = await response.json() as { type: string; url: string; webSocketDebuggerUrl: string }[];
        url = pages.find((p) => p.type === 'page' && p.url.startsWith('https://localhost'))?.webSocketDebuggerUrl;
      } catch { /* not listening yet */ }
      if (url) {
        try {
          await this.connect(url);
          return;
        } catch (error) {
          this.disconnect();
          if (++attempts === 3) throw error;
        }
      }
      await sleep(200);
    } while (Date.now() < until);
    throw new Error('no inspectable page');
  }

  private disconnect(): void {
    const socket = this.socket;
    this.socket = null;
    for (const resolve of this.pending.values()) resolve({ error: { message: 'The WebView connection closed' } });
    socket?.close();
  }

  private async connect(url: string): Promise<void> {
    const socket = new WebSocket(url);
    this.socket = socket;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out connecting to the WebView')), 5000);
      socket.onopen = () => { clearTimeout(timer); resolve(); };
      socket.onclose = socket.onerror = () => {
        clearTimeout(timer);
        if (this.socket === socket) this.disconnect();
        reject(new Error('The WebView connection closed'));
      };
    });
    socket.onmessage = (event) => {
      if (this.socket !== socket) return;
      const message = JSON.parse(String(event.data));
      if (message.id) this.pending.get(message.id)?.(message);
      else if (message.method === 'Runtime.exceptionThrown') { const d = message.params.exceptionDetails; this.console.push(`exception: ${d?.exception?.description ?? d?.text ?? 'unknown'}`); }
      else if (message.method === 'Runtime.consoleAPICalled') this.console.push(`${message.params.type}: ${message.params.args.map((a: { value?: unknown; description?: string }) => a.value ?? a.description).join(' ')}`);
    };
    await this.cdp('Runtime.enable');
  }

  /** A DevTools command on the page (the device set-up trial bypasses the page policy and adds a start-up script before a reload). */
  async cdp<T = unknown>(method: string, params: object = {}): Promise<T> {
    const reply = await this.send(method, params) as Reply & { result?: unknown };
    if (reply.error) throw new Error(`${method}: ${reply.error.message}`);
    return reply.result as T;
  }

  private send(method: string, params: object, timeoutMs = 10_000): Promise<Reply> {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error('No WebView connection'));
    const id = this.next++;
    return new Promise<Reply>((resolve) => {
      const finish = (reply: Reply): void => {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve(reply);
      };
      const timer = setTimeout(() => finish({ error: { message: `Timed out waiting for ${method}` } }), timeoutMs);
      this.pending.set(id, finish);
      try { socket.send(JSON.stringify({ id, method, params })); }
      catch { finish({ error: { message: `Could not send ${method} to the WebView` } }); }
    });
  }

  /** Runs an async function body in the page with `desk` helpers defined, and returns its JSON value. */
  async run<T = unknown>(body: string, timeoutMs = 120_000): Promise<T> {
    const expression = `(async () => { ${HELPERS}\n ${body} })()`;
    const reply = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, timeoutMs);
    if (reply.error) throw new Error(reply.error.message);
    const details = reply.result?.exceptionDetails;
    if (details) throw new Error(details.exception?.description ?? details.text ?? 'page exception');
    return reply.result?.result?.value as T;
  }

  screenshot(name: string): string {
    const path = join(this.out, `${name}.png`);
    writeFileSync(path, execFileSync(ADB, ['-s', SERIAL, 'exec-out', 'screencap', '-p'], { maxBuffer: 64 * 1024 * 1024 }));
    return path;
  }

  /** Taps the first on-screen node whose text or description matches, from a UI Automator dump (the system document picker). */
  async tap(match: RegExp, what: string, timeoutMs = 20_000): Promise<void> {
    const end = Date.now() + timeoutMs;
    const file = this.hierarchy ||= `/data/local/tmp/fathom-ui-${randomUUID()}.xml`;
    for (;;) {
      // Android may still be replacing the activity. Retry reading the hierarchy,
      // never the tap itself, which may already have reached the current screen.
      let xml: string;
      try {
        const report = adb('shell', 'uiautomator', 'dump', file);
        if (!report.includes(file) || /error|failed/i.test(report)) throw new Error('Android could not capture the screen hierarchy');
        xml = adb('shell', 'cat', file);
      } catch (error) {
        if (Date.now() >= end) throw error;
        await sleep(500);
        continue;
      }
      for (const node of xml.match(/<node [^>]*>/g) ?? []) {
        const text = /\btext="([^"]*)"/.exec(node)?.[1] ?? '', desc = /\bcontent-desc="([^"]*)"/.exec(node)?.[1] ?? '';
        const bounds = /\bbounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(node);
        if (bounds && (match.test(text) || match.test(desc))) {
          const [x1, y1, x2, y2] = bounds.slice(1).map(Number) as [number, number, number, number];
          adb('shell', 'input', 'tap', String(Math.round((x1 + x2) / 2)), String(Math.round((y1 + y2) / 2)));
          return;
        }
      }
      if (Date.now() > end) throw new Error(`nothing on screen matches ${what}`);
      await sleep(500);
    }
  }

  /** In the open system document picker: the Downloads root, then the file. */
  async pick(name: string): Promise<void> {
    await this.tap(/^Show roots$/, 'the picker menu');
    await this.tap(/^Downloads$/, 'Downloads');
    await this.tap(new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`), name, 30_000);
  }

  async stop(): Promise<void> {
    this.disconnect();
    if (this.forward) { try { adb('forward', '--remove', `tcp:${this.forward}`); } catch { /* already gone */ } }
    this.forward = '';
    if (this.hierarchy) {
      try { adb('shell', 'rm', this.hierarchy); } catch { /* no dump */ }
      this.hierarchy = '';
    }
  }
}
