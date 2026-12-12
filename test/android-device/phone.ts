import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Drives the debug app on a USB phone for test/android-device: adb for the system (install state, reverse ports, the document picker, screenshots) and the
// WebView's DevTools socket for the page (a debug build is inspectable; a release never is). ANDROID_SERIAL picks the phone; ANDROID_HOME finds adb.
export const PACKAGE = 'org.fathom.trial.debug';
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
    this.socket?.close();
    let pid = '';
    for (let i = 0; i < 100 && !pid; i++) { try { pid = adb('shell', 'pidof', PACKAGE).trim(); } catch { await sleep(100); } }
    if (!pid) throw new Error('the app did not start');
    if (this.forward) adb('forward', '--remove', `tcp:${this.forward}`);
    this.forward = adb('forward', 'tcp:0', `localabstract:webview_devtools_remote_${pid}`).trim();
    let url = '';
    for (let i = 0; i < 100 && !url; i++) {
      try {
        const pages = await (await fetch(`http://127.0.0.1:${this.forward}/json/list`)).json() as { type: string; url: string; webSocketDebuggerUrl: string }[];
        url = pages.find((p) => p.type === 'page' && p.url.startsWith('https://localhost'))?.webSocketDebuggerUrl ?? '';
      } catch { /* not listening yet */ }
      if (!url) await sleep(200);
    }
    if (!url) throw new Error('no inspectable page');
    const socket = new WebSocket(url);
    await new Promise((done, fail) => { socket.onopen = done; socket.onerror = fail; });
    socket.onmessage = (event) => {
      const message = JSON.parse(String(event.data));
      if (message.id) { this.pending.get(message.id)?.(message); this.pending.delete(message.id); }
      else if (message.method === 'Runtime.exceptionThrown') { const d = message.params.exceptionDetails; this.console.push(`exception: ${d?.exception?.description ?? d?.text ?? 'unknown'}`); }
      else if (message.method === 'Runtime.consoleAPICalled') this.console.push(`${message.params.type}: ${message.params.args.map((a: { value?: unknown; description?: string }) => a.value ?? a.description).join(' ')}`);
    };
    this.socket = socket;
    await this.send('Runtime.enable', {});
  }

  /** A DevTools command on the page (the device set-up trial bypasses the page policy and adds a start-up script before a reload). */
  async cdp<T = unknown>(method: string, params: object = {}): Promise<T> {
    const reply = await this.send(method, params) as Reply & { result?: unknown };
    if (reply.error) throw new Error(`${method}: ${reply.error.message}`);
    return reply.result as T;
  }

  private send(method: string, params: object): Promise<Reply> {
    const id = this.next++;
    return new Promise((done) => { this.pending.set(id, done); this.socket!.send(JSON.stringify({ id, method, params })); });
  }

  /** Runs an async function body in the page with `desk` helpers defined, and returns its JSON value. */
  async run<T = unknown>(body: string, timeoutMs = 120_000): Promise<T> {
    const expression = `(async () => { ${HELPERS}\n ${body} })()`;
    const reply = await Promise.race([this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }),
      sleep(timeoutMs).then(() => { throw new Error(`phone step timed out: ${body.slice(0, 120)}`); })]);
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
    for (;;) {
      adb('shell', 'uiautomator', 'dump', '/sdcard/fathom-ui.xml');
      const xml = adb('shell', 'cat', '/sdcard/fathom-ui.xml');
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
    this.socket?.close();
    if (this.forward) { try { adb('forward', '--remove', `tcp:${this.forward}`); } catch { /* already gone */ } }
    try { adb('shell', 'rm', '-f', '/sdcard/fathom-ui.xml'); } catch { /* none */ }
  }
}
