import { type ChildProcess, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from '@playwright/test';

// The desktop shell as a test driver sees it (docs/m5-desktop-webview-spike.md): started with the probe feature, steered through its control socket.
export const ROOT = process.cwd();
export const BASE = 'http://127.0.0.1:28318'; // the probe build's control socket; the app itself is at fathom://localhost

export interface DesktopOptions {
  /** The probe's control port (the shell's FATHOM_PROBE_PORT): two shells at once need two. Default 28318. */
  port?: number;
  /** Added to the shell's environment (FATHOM_VAULT_KEYCHAIN=off, FATHOM_VAULT_SERVICE, ...). */
  env?: Record<string, string>;
  /** A script the shell runs in every document before the page's own scripts (the probe build's FATHOM_SPIKE_INIT). */
  init?: string;
}

export class Desktop {
  constructor(private readonly out: string, private readonly options: DesktopOptions = {}) { this.env = { ...(options.env ?? {}) }; }
  /** The environment this shell starts with (besides the process's own): it can be changed between a stop and the next start. */
  readonly env: Record<string, string>;
  private child!: ChildProcess;
  private n = 0;
  private token = ''; // this run's control token, printed by the shell on stdout
  private exited = true;
  private get headers(): Record<string, string> { return { 'x-probe-token': this.token }; }
  private get base(): string { return `http://127.0.0.1:${this.options.port ?? 28318}`; }
  readonly log: string[] = [];
  /** The shell's process id, for a test that kills it (and nothing else). */
  get pid(): number { return this.child.pid!; }
  get data(): string { return join(this.out, 'data'); }
  private get dialog(): string { return join(this.out, 'dialog.txt'); }
  /** What the next native file dialog answers: a path (the file is chosen) or nothing (cancelled). */
  answer(path: string): void { writeFileSync(this.dialog, path); }
  /** Starts the shell. `keep`: a start again on the data directory a former run of this object left (a restart); otherwise the folder is made clean. */
  async start(keep = false): Promise<void> {
    if (!keep) rmSync(this.out, { recursive: true, force: true });
    mkdirSync(this.out, { recursive: true });
    const probes = join(ROOT, 'src-tauri/probes');
    const script = join(this.out, 'control.run.js');
    writeFileSync(script, `${readFileSync(join(probes, 'lib.js'), 'utf8')}\n${readFileSync(join(probes, 'control.js'), 'utf8')}\npost('ready', { t: Date.now() });\n`);
    // A restart answers the page's first "ready" from the run before: it is cleared so the poll below waits for this run's.
    rmSync(join(this.out, 'ready.json'), { force: true });
    // The next native file dialog is answered from this file (the probe build's FATHOM_TEST_DIALOG): empty cancels, a path chooses that file.
    if (!existsSync(this.dialog)) writeFileSync(this.dialog, '');
    const init = this.options.init === undefined ? null : join(this.out, 'init.run.js');
    if (init) writeFileSync(init, this.options.init!);
    this.token = ''; this.exited = false;
    this.child = spawn(process.env.FATHOM_DESKTOP_BIN ?? join(ROOT, 'src-tauri/target/debug/fathom-desktop'), [], {
      env: { ...process.env, FATHOM_SPIKE_SCRIPT: script, FATHOM_SPIKE_OUT: this.out, FATHOM_SPIKE_DATA: this.data, FATHOM_SPIKE_IGNORE_TLS: '1', FATHOM_SPIKE_NO_OPEN: '1',
        ...(init ? { FATHOM_SPIKE_INIT: init } : {}), FATHOM_TEST_DIALOG: this.dialog,
        ...(this.options.port ? { FATHOM_PROBE_PORT: String(this.options.port) } : {}), ...this.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.child.once('exit', () => { this.exited = true; });
    this.child.stdout?.on('data', (d: Buffer) => { const m = /FATHOM_PROBE_TOKEN=([0-9a-f]+)/.exec(d.toString()); if (m?.[1]) this.token = m[1]; });
    this.child.stderr?.on('data', (d: Buffer) => this.log.push(d.toString()));
    await expect.poll(async () => {
      if (this.exited) throw new Error(`the shell exited while starting\n${this.log.join('').slice(-3000)}`);
      return (await fetch(`${this.base}/__probe?name=ready`, { headers: this.headers }).catch(() => null))?.status;
    }, { timeout: 60_000 }).toBe(200);
  }
  /** Runs `code` (an async function body) in the shell's page and returns what it returns. */
  async run<T>(code: string, timeout = 90_000): Promise<T> {
    const id = `r${++this.n}`;
    const wrapped = `(async()=>{try{const v=await (async()=>{${code}\n})();post('${id}',{ok:true,v});}catch(e){post('${id}',{ok:false,e:String(e&&e.message||e)+' | '+location.pathname+' | '+document.body.innerText.slice(0,500).replace(/\\s+/g,' ')});}})();`;
    const sent = await fetch(`${this.base}/__eval`, { method: 'POST', body: wrapped, headers: this.headers });
    expect(sent.status).toBe(200);
    let body = '';
    await expect.poll(async () => {
      if (this.exited) throw new Error(`the shell exited during a step\n${this.log.join('').slice(-3000)}`);
      const r = await fetch(`${this.base}/__probe?name=${id}`, { headers: this.headers }); if (r.status !== 200) return false; body = await r.text(); return body !== ''; // a result file read while it is still being written is empty
    }, { timeout }).toBe(true);
    const parsed = JSON.parse(body) as { ok: boolean; v?: T; e?: string };
    if (!parsed.ok) throw new Error(`desktop: ${parsed.e}`);
    return parsed.v as T;
  }
  /**
   * The page goes to `path` by a full load (a step that navigates must not wait for its own answer), and is ready for steps again. By `location.replace`, never `assign`: on WebKitGTK an assign keeps the old document in the
   * back/forward cache with any IndexedDB transaction it had running still open, and that holds the store against every later document of the shell (docs/m5-desktop-device-setup.md, "Case 10"). The app itself has no such load.
   */
  async goto(path: string): Promise<void> {
    await this.run(`setTimeout(() => location.replace(${JSON.stringify(path)}), 100); return true;`);
    await new Promise((done) => setTimeout(done, 1000));
    await this.settle();
  }
  /** Waits until a freshly loaded page has the driver's helpers (the first steps sent during a load can be lost). */
  async settle(): Promise<void> {
    for (let i = 0; i < 40; i++) { try { await this.run('return typeof desk === "object";', 3_000); return; } catch { /* still loading */ } }
    throw new Error('the page did not load');
  }
  /** A quit the shell does itself (the page's own pagehide and unload run). */
  async stop(): Promise<void> {
    if (this.exited) return;
    await fetch(`${this.base}/__quit`, { method: 'POST', headers: this.headers }).catch(() => {});
    await new Promise<void>((done) => { const t = setTimeout(() => { this.child.kill('SIGKILL'); done(); }, 8000); this.child.once('exit', () => { clearTimeout(t); done(); }); });
  }
  /** A kill that gives the shell no time: SIGKILL to this shell's own process id. */
  async kill(): Promise<void> {
    if (this.exited) return;
    await new Promise<void>((done) => { this.child.once('exit', () => done()); this.child.kill('SIGKILL'); });
  }
}

export interface SeenRequest { event: string; method: string; url: string; origin: string; host: string }
/** Records the Origin header of every HTTP request and WebSocket upgrade that reaches a server in this process (the fixture relays and Blossom servers). */
export function recordOrigins(): { seen: SeenRequest[]; stop(): void } {
  const seen: SeenRequest[] = [];
  const original = EventEmitter.prototype.emit;
  EventEmitter.prototype.emit = function (this: EventEmitter, event: string | symbol, ...args: unknown[]): boolean {
    const request = args[0] as { headers?: Record<string, string | undefined>; method?: string; url?: string } | undefined;
    if ((event === 'request' || event === 'upgrade') && request?.headers && typeof request.method === 'string') {
      seen.push({ event, method: request.method, url: request.url ?? '', origin: request.headers['origin'] ?? '(no Origin header)', host: request.headers['host'] ?? '' });
    }
    return original.call(this, event, ...args);
  };
  return { seen, stop: () => { EventEmitter.prototype.emit = original; } };
}
