// The desktop "reminders while closed" smoke run (plan M5 task 6, desktop part B; docs/m5-desktop-reminders.md): the probe build of the shell, steered through its control socket, on a PRIVATE session bus
// (dbus-run-session) with stand-in notification and StatusNotifierWatcher services (scripts/desktop-reminders-standins.py), a temporary HOME and temporary XDG directories, its own data directory and no
// keychain. Nothing of the person's is read or written; the real tray crate and the real appindicator library register with the stand-in watcher.
//   VITE_FATHOM_TEST_SIGNER=1 VITE_FATHOM_TARGET=desktop npm run build && (cd src-tauri && cargo build --features probe) && node scripts/desktop-reminders-smoke.mjs [--keep]
//   ... && node scripts/desktop-reminders-smoke.mjs --real-session [--keep]   (the first-run steps need the test signer; --real-session needs no page)
// The default run covers: the switch in Settings (off by default, writes nothing); turning it on writes the start-at-login entry with the right `Exec`, the choice file (0600), the lists directory and the tray
// (registered with the watcher, menu Open Fathom and Quit); a real calendar event posts, while the window is closed, one notification with the generic words only (the file the page handed over and the notification
// carry no title); closing the window leaves the process alive with no WebKitWebProcess and the tray still registered; a click on the notification builds the window again at the lock screen and the fixed screen
// opens after unlock; the window closed and built again three times (the tray's Open Fathom, a second start, Open Fathom again) with the `fathom` scheme and the lock screen each time; with the switch off a
// closed window ends the process; turned off, the entry, the lists and the tray are gone; a start with `--background` and the switch on has the tray and the poll and no window, drops what is more than an hour
// late and posts what is less; a second `--background` does nothing; a plain second start from the background builds the window; Quit ends the process; a start with `--background` and the switch off ends
// at once and writes nothing; with no watcher on the bus the switch is off and refused, with the one sentence.
// Then, on a data folder of its own (--only=close runs just this part): failures at the close. With the private bus daemon stopped (SIGSTOP), the choice on and then off, closing the window leaves neither the
// process nor its web processes at 20 seconds (the watchdog ends it at 15); the same when the program cannot be started again (not executable, so the replacing fails) and when the tray host has gone.
// The last step: a start with --background and the choice on, the bus daemon stopped, gives up (the watchdog at 90 seconds) and writes nothing.
// Then six closes in one process: the open descriptors of the fresh image stay level (nothing but 0, 1 and 2 crosses the exec).
// Then a click on a notification while the window is closing (the main thread waits for a slow poll): the fresh process builds the window.
// FATHOM_SMOKE_BINARY names the shell to run (default src-tauri/target/debug/fathom-desktop); the file must be called fathom-desktop, because the checks find the shell's processes by that name.
// --real-session: the same temporary HOME, XDG directories and data directory, but the person's own session bus, with no stand-ins. It starts with `--background` and the choice already on, so no window opens, with
// one made-up reminder already due, then checks through the bus that the notification service answers (GetServerInformation), that the post returned a number, and that the tray item is in the watcher's
// RegisteredStatusNotifierItems; it clicks nothing, then quits the app and checks that no start-at-login file appeared in the real ~/.config/autostart. A notification and a tray icon appear briefly on the screen.
// Environment: FATHOM_PROBE_PORT (default 28458), FATHOM_SMOKE_DIR (default the system temporary directory).
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const keep = process.argv.includes('--keep');
const real = process.argv.includes('--real-session');
// --only=close: just the part on failures at the close (a data folder of its own); --only=wait: just its start at login with the bus daemon stopped; --only=fds: just its six closes; --only=click: just the click during the close.
const only = (process.argv.find((a) => a.startsWith('--only=')) ?? '').slice('--only='.length);

// The private bus: this script runs itself again under dbus-run-session, once.
if (!real && process.env.FATHOM_REMINDERS_SMOKE_BUS !== '1') {
  const run = spawnSync('dbus-run-session', ['--', process.execPath, ...process.argv.slice(1)], { stdio: 'inherit', env: { ...process.env, FATHOM_REMINDERS_SMOKE_BUS: '1' } });
  process.exit(run.status ?? 1);
}

const port = Number(process.env.FATHOM_PROBE_PORT ?? 28458);
const work = mkdtempSync(join(process.env.FATHOM_SMOKE_DIR ?? tmpdir(), 'fathom-reminders-smoke-'));
const binary = process.env.FATHOM_SMOKE_BINARY ?? join(root, 'src-tauri/target/debug/fathom-desktop');
const exe = realpathSync(binary);
const probes = join(root, 'src-tauri/probes');
const standins = join(root, 'scripts/desktop-reminders-standins.py');
const IDENTIFIER = 'org.fathom.desktopspike';
const home = join(work, 'home');
const dirs = { config: join(home, 'config'), data: join(home, 'data'), cache: join(home, 'cache'), state: join(home, 'state'), run: join(home, 'run') };
const dataDir = join(work, 'appdata');
for (const d of [...Object.values(dirs), dataDir]) mkdirSync(d, { recursive: true, mode: 0o700 });
const autostartFile = join(dirs.config, 'autostart', `${IDENTIFIER}.desktop`);
const realAutostart = join(homedir(), '.config', 'autostart');
const GENERIC = { title: 'Fathom: you have a reminder', body: 'Open Fathom to see what it is.' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, what, ms = 30_000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await sleep(250); } };

const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: Boolean(ok), detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`); };
const mode = (path) => statSync(path).mode & 0o777;
const listing = (dir) => (existsSync(dir) ? readdirSync(dir).sort() : []);
/** Every file under `dir` with its size and a hash of its contents: two of these equal means nothing was written, changed or removed. */
function tree(dir, prefix = '') {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).sort().flatMap((n) => {
    const p = join(dir, n); const s = lstatSync(p);
    return s.isDirectory() ? [`${prefix}${n}/`, ...tree(p, `${prefix}${n}/`)] : [`${prefix}${n} ${s.size} ${createHash('sha256').update(readFileSync(p)).digest('hex').slice(0, 12)}`];
  });
}

/** The environment of every process this script starts: a temporary HOME and XDG directories, and nothing that reaches the person's audio, keyring, portals or settings store. */
const baseEnv = () => ({
  ...process.env,
  HOME: home, XDG_CONFIG_HOME: dirs.config, XDG_DATA_HOME: dirs.data, XDG_CACHE_HOME: dirs.cache, XDG_STATE_HOME: dirs.state,
  // The tray crate writes the app's icon as a PNG under $XDG_RUNTIME_DIR/tray-icon (else the temporary folder): kept in the temporary home on the private bus, so the person's /run/user/<uid> is never touched. The real-session run keeps the real one (the bus address is in it).
  ...(real ? {} : { XDG_RUNTIME_DIR: dirs.run }),
  NO_AT_BRIDGE: '1', GTK_USE_PORTAL: '0', GIO_USE_VFS: 'local', GVFS_DISABLE_FUSE: '1', GSETTINGS_BACKEND: 'memory',
  PULSE_SERVER: 'unix:/nonexistent/fathom-smoke', PIPEWIRE_REMOTE: '/nonexistent/fathom-smoke',
  FATHOM_SPIKE_DATA: dataDir, FATHOM_SPIKE_NO_OPEN: '1', FATHOM_PROBE_PORT: String(port), FATHOM_VAULT_KEYCHAIN: 'off',
  // A real session must never meet the single-instance rule of an installed Fathom of the same identifier.
  ...(real ? {} : { FATHOM_SPIKE_SINGLE: '1' }),
});

// ---- Stand-in services ----
class Standins {
  constructor(flags, env = {}) { this.log = join(work, `standins-${Math.random().toString(16).slice(2, 8)}.log`); this.flags = flags; this.env = env; }
  async start() {
    this.child = spawn('python3', ['-I', standins, 'serve', '--log', this.log, ...this.flags], { env: { ...baseEnv(), ...this.env }, stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise((done, fail) => { this.child.stdout.on('data', (d) => { if (String(d).includes('ready')) done(); }); this.child.on('exit', () => fail(new Error('the stand-in services exited'))); });
  }
  events() { return readFileSync(this.log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); }
  stop() { this.child.removeAllListeners('exit'); this.child.kill('SIGTERM'); }
}
const tool = (...args) => spawnSync('python3', ['-I', standins, ...args], { env: baseEnv(), encoding: 'utf8' });
const trayItems = () => tool('items').stdout.split('\n').filter(Boolean);

// ---- The app ----
let runs = 0;
class App {
  constructor(args = [], port_ = port, program = binary) { this.args = args; this.port = port_; this.program = program; this.n = 0; this.token = ''; this.log = []; this.exited = false; this.code = null; }
  get headers() { return { 'x-probe-token': this.token }; }
  async spawn() {
    this.out = join(work, `out-${++runs}`);
    mkdirSync(this.out, { recursive: true });
    const script = join(this.out, 'control.run.js');
    writeFileSync(script, `${readFileSync(join(probes, 'lib.js'), 'utf8')}\n${readFileSync(join(probes, 'control.js'), 'utf8')}\npost('ready', { t: Date.now() });\n`);
    this.child = spawn(this.program, this.args, { env: { ...baseEnv(), FATHOM_SPIKE_SCRIPT: script, FATHOM_SPIKE_OUT: this.out, FATHOM_PROBE_PORT: String(this.port) }, stdio: ['ignore', 'pipe', 'pipe'] });
    this.child.stdout.on('data', (d) => { const m = /FATHOM_PROBE_TOKEN=([0-9a-f]+)/.exec(String(d)); if (m) this.token = m[1]; });
    this.child.stderr.on('data', (d) => this.log.push(String(d)));
    this.child.on('exit', (code) => { this.exited = true; this.code = code; });
    return this;
  }
  async poll(fn, what, ms) {
    const end = Date.now() + ms;
    for (;;) { if (await fn()) return; if (this.exited) throw new Error(`the app exited while waiting for ${what}\n${this.log.join('').slice(-3000)}`); if (Date.now() > end) throw new Error(`timed out waiting for ${what}\n${this.log.join('').slice(-1500)}`); await sleep(250); }
  }
  /** The body of a 200 answer, or null: no answer, another status, or an empty body (a probe file is read while the page is still writing it, so an empty one is not ready yet). */
  async control(path, method = 'GET') { const r = await fetch(`http://127.0.0.1:${this.port}${path}`, { method, headers: this.headers }).catch(() => null); const text = r && r.status === 200 ? await r.text() : null; return text === '' ? null : text; }
  /** The shell is up (its control socket answers), with or without a window. */
  async up() { await this.poll(async () => this.token && (await this.control('/__window')) !== null, 'the app to start', 90_000); return this; }
  /** The window has loaded the page. */
  async loaded() {
    await this.poll(async () => (await this.control('/__window')) && (await this.control('/__probe?name=ready')) !== null, 'the window', 90_000);
    for (let i = 0; i < 60; i++) { try { await this.run('return typeof desk === "object";', 3_000); return this; } catch { await sleep(500); } }
    throw new Error('the page did not load');
  }
  async window() { const t = await this.control('/__window'); return t ? JSON.parse(t) : null; }
  async windowIs(exists, ms = 30_000) { await this.poll(async () => (await this.window())?.exists === exists, exists ? 'the window to open' : 'the window to close', ms); }
  async close() { await this.control('/__close', 'POST'); }
  /** Forgets that the page said it was ready, so `loaded` waits for the next window's page. */
  async forgetReady() { rmSync(join(this.out, 'ready.json'), { force: true }); }
  async run(code, ms = 120_000) {
    const id = `r${++this.n}`;
    const wrapped = `(async()=>{try{const v=await (async()=>{${code}\n})();post('${id}',{ok:true,v});}catch(e){post('${id}',{ok:false,e:String(e&&e.message||e)+' | '+location.pathname+' | '+document.body.innerText.slice(0,800)});}})();`;
    const sent = await fetch(`http://127.0.0.1:${this.port}/__eval`, { method: 'POST', body: wrapped, headers: this.headers });
    if (sent.status !== 200) throw new Error(`the page could not be steered (${sent.status}): no window?`);
    let body = null;
    await this.poll(async () => { const r = await fetch(`http://127.0.0.1:${this.port}/__probe?name=${id}`, { headers: this.headers }); if (r.status === 200) { const text = await r.text(); if (text !== '') body = text; } return body !== null; }, `page step ${id}`, ms);
    const parsed = JSON.parse(body);
    if (!parsed.ok) throw new Error(`page: ${parsed.e}`);
    return parsed.v;
  }
  async quit() {
    await fetch(`http://127.0.0.1:${this.port}/__quit`, { method: 'POST', headers: this.headers }).catch(() => {});
    await this.poll(async () => this.exited, 'the app to quit', 15_000).catch(() => this.child.kill('SIGKILL'));
  }
  /** Every process below this one, by name. */
  descendants() { return descendantsOf(this.child.pid); }
  invoke(command, args) { return this.run(`try { return { ok: true, v: await window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(args ?? {})}) }; } catch (e) { return { ok: false, e: String(e) }; }`); }
  stderr() { return this.log.join(''); }
}
function procTree(root) {
  const parent = new Map(); const name = new Map(); const state = new Map();
  for (const n of readdirSync('/proc').filter((d) => /^\d+$/.test(d))) {
    try { const stat = readFileSync(`/proc/${n}/stat`, 'utf8'); const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' '); parent.set(Number(n), Number(rest[1])); state.set(Number(n), rest[0]); name.set(Number(n), readFileSync(`/proc/${n}/comm`, 'utf8').trim()); } catch { /* gone */ }
  }
  const found = []; const queue = [root];
  while (queue.length) { const p = queue.pop(); for (const [pid, ppid] of parent) if (ppid === p) { found.push({ pid, name: name.get(pid), zombie: state.get(pid) === 'Z' }); queue.push(pid); } }
  return found;
}
/** Every process below this one, by name (a collected-never zombie is marked, so a leftover web process cannot hide as a zombie). */
function descendantsOf(root) { return procTree(root).map((p) => (p.zombie ? `${p.name}(Z)` : p.name)); }

/** The count of each marker (as Latin-1 and as UTF-16) in the readable memory of one process, apart from mapped libraries and the program. Read through /proc/<pid>/mem: a descendant of this script may be read. */
function scan(pid, markers) {
  const hits = Object.fromEntries(markers.map((m) => [m, 0]));
  let fd; try { fd = openSync(`/proc/${pid}/mem`, 'r'); } catch (e) { return { error: String(e.code) }; }
  const needles = markers.flatMap((m) => [[m, Buffer.from(m, 'latin1')], [m, Buffer.from(m, 'utf16le')]]);
  let regions = 0; let bytes = 0;
  for (const line of readFileSync(`/proc/${pid}/maps`, 'utf8').split('\n')) {
    const m = /^([0-9a-f]+)-([0-9a-f]+) (r)..\S /.exec(line); if (!m || line.includes('[vvar]') || line.includes('[vsyscall]') || /\.so|\/fathom-desktop/.test(line)) continue;
    const start = BigInt(`0x${m[1]}`); const size = Number(BigInt(`0x${m[2]}`) - start); if (size > 1 << 30) continue;
    const buf = Buffer.allocUnsafe(size);
    try { const n = readSync(fd, buf, 0, size, start); regions++; bytes += n; for (const [k, nd] of needles) { let i = 0; while ((i = buf.indexOf(nd, i)) !== -1 && i < n) { hits[k]++; i += nd.length; } } } catch { /* a region that cannot be read */ }
  }
  closeSync(fd);
  return { hits, regions, mb: Math.round(bytes / 1e6) };
}
/** The shell and every process below it (zombies have no memory to read): the hits of each marker, in total and by process. */
function scanTree(rootPid, markers) {
  const processes = [{ pid: rootPid, name: 'fathom-desktop' }, ...procTree(rootPid).filter((p) => !p.zombie)];
  const by = processes.map((p) => ({ name: p.name, pid: p.pid, ...scan(p.pid, markers) }));
  const total = Object.fromEntries(markers.map((m) => [m, by.reduce((n, p) => n + (p.hits?.[m] ?? 0), 0)]));
  return { total, by, unreadable: by.filter((p) => p.error).map((p) => p.name) };
}
const cmdline = (pid) => { try { return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').slice(1).filter(Boolean); } catch { return null; } };
/** The unix process id that owns a name on the private bus, or null. */
function busOwnerPid(name) {
  const r = spawnSync('busctl', ['--user', 'call', 'org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'GetConnectionUnixProcessID', 's', name], { encoding: 'utf8', env: baseEnv() });
  const m = /^u (\d+)/.exec(r.stdout.trim()); return m ? Number(m[1]) : null;
}

// ---- Page steps (the desk helpers are probes/control.js) ----
const today = `await desk.until(() => [...document.querySelectorAll('h1')].some((h) => /^Today/.test(h.textContent.trim())), 'Today', 90000);`;
const FIRST_RUN = `
  await desk.click('a', /Set up Fathom/);
  await desk.click('button', /No, this is new/);
  (await desk.until(() => document.querySelector('input[name=style][value=journal]'), 'style')).click();
  desk.fill(document.querySelector('#person-name'), 'Smoke');
  document.querySelector('input[name=colour][value=blue]').click();
  await desk.click('button', /^\\s*Next\\s*$/);
  await desk.click('button', /Just me/);
  ${today} return true;`;
const SET_PIN = `
  await desk.nav('/settings');
  (await desk.until(() => document.querySelector('a[href="/settings/this-device"]'), 'this device')).click();
  await desk.click('button', /^\\s*Set an app lock\\s*$/);
  desk.fill(await desk.until(() => document.querySelector('#lock-set-new'), 'new PIN'), '123456');
  desk.fill(document.querySelector('#lock-set-again'), '123456');
  [...document.querySelectorAll('form button')].find((b) => /Set an app lock/.test(b.textContent)).click();
  await desk.until(() => /The lock is on\\./.test(desk.text()), 'lock on');
  return true;`;
const LOCKED = `await desk.until(() => { const i = document.querySelector('#lock-secret'); return i && !i.disabled && i; }, 'the lock screen'); return true;`;
const UNLOCK = `
  desk.fill(await desk.until(() => { const i = document.querySelector('#lock-secret'); return i && !i.disabled && i; }, 'the lock screen'), '123456');
  (await desk.until(() => { const b = [...document.querySelectorAll('button')].find((b) => /Unlock/.test(b.textContent)); return b && !b.disabled && b; }, 'unlock')).click();
  await desk.until(() => !document.querySelector('#lock-secret') && document.querySelector('nav[aria-label="Main navigation"]'), 'the app unlocked', 90000);
  return location.pathname;`;
const REMINDERS_PAGE = `
  await desk.nav('/settings');
  (await desk.until(() => document.querySelector('a[href="/settings/reminders"]'), 'reminders')).click();
  await desk.until(() => document.querySelector('#reminder-lead') && !document.querySelector('#reminder-lead').disabled, 'the reminders page');
  return true;`;
const PANEL = `
  const section = await desk.until(() => document.querySelector('#background-h')?.closest('section'), 'the background panel');
  const box = await desk.until(() => { const b = section.querySelector('input[type=checkbox]'); return b && b; }, 'the switch');
  return { text: section.innerText, checked: box.checked, disabled: box.disabled };`;
const CLICK_SWITCH = `
  const section = document.querySelector('#background-h').closest('section');
  const box = section.querySelector('input[type=checkbox]');
  await desk.until(() => !box.disabled, 'the switch to be enabled');
  box.click();
  await desk.sleep(800);
  await desk.until(() => !box.disabled || box.checked === false, 'the switch to settle', 30000);
  await desk.sleep(500);
  return { checked: box.checked, disabled: box.disabled, text: section.innerText };`;
const ENABLE_REMINDERS = `
  await desk.click('button', /Enable reminders and allow notifications/);
  await desk.until(() => /Reminders are on for this profile\\./.test(desk.text()), 'reminders on');
  return true;`;
/** A calendar event with the secret title, starting at HH:MM today, with one reminder at its start. */
const NEW_EVENT = (date, time) => `
  await desk.nav('/calendar');
  await desk.until(() => document.querySelector('a[href^="/calendar/new"]'), 'new event').then((a) => a.click());
  desk.fill(await desk.until(() => document.querySelector('#event-summary'), 'the title'), 'Secret dentist visit');
  desk.fill(document.querySelector('#event-start-date'), '${date}');
  desk.fill(document.querySelector('#event-start-time'), '${time}');
  for (const box of document.querySelectorAll('fieldset input[type=checkbox][value]')) {
    if (!['0', '15', '60', '1440'].includes(box.value)) continue;
    if (box.checked !== (box.value === '0')) box.click();
  }
  const zone = document.querySelector('#event-zone');
  if (zone && !zone.value) desk.fill(zone, Intl.DateTimeFormat().resolvedOptions().timeZone);
  await desk.sleep(300);
  (await desk.until(() => [...document.querySelectorAll('button')].find((b) => /^\\s*Save event\\s*$/.test(b.textContent) && !b.disabled), 'the Save event button')).click();
  (await desk.until(() => [...document.querySelectorAll('dialog button, [role=dialog] button')].find((b) => /Create audience/.test(b.textContent)), 'the audience question')).click();
  await desk.until(() => /\\/calendar\\/event\\/[0-9a-f]{64}\\/[0-9a-f]{32}$/.test(location.pathname), 'the event saved', 60000);
  return location.pathname;`;

// ---- Markers planted in the page, and what closing the window must leave of them ----
const M = { blob: 'ZQXBLOBPLAIN5521', title: 'ZQXTITLEFIELD4417', state: 'ZQXHISTSTATE7702', event: 'Secret dentist visit' };
const MARKERS = Object.values(M);
const PLANTED = [M.blob, M.title, M.state];
const mk = (m) => `['${m.slice(0, 6)}','${m.slice(6)}'].join('')`;
/** In the page: a Blob that is loaded then revoked (the decrypted-attachment case), the marker in history.state and in the title. The strings are built from parts, so the eval text never holds a marker whole. */
const PLANT = `
  const blob = new Blob([(${mk(M.blob)}).repeat(200)], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  await new Promise((ok) => { const i = new Image(); i.onload = ok; i.onerror = ok; i.src = url; setTimeout(ok, 4000); });
  URL.revokeObjectURL(url);
  history.pushState({ s: ${mk(M.state)} }, '', location.pathname);
  document.title = ${mk(M.title)};
  await desk.sleep(1500);
  return true;`;
/** Every process of this run's data folder that runs the shell's program (a web process has another name). */
function instances() {
  const out = [];
  for (const n of readdirSync('/proc').filter((d) => /^\d+$/.test(d))) {
    try {
      if (readFileSync(`/proc/${n}/comm`, 'utf8').trim() !== 'fathom-desktop') continue;
      if (realpathSync(`/proc/${n}/exe`) !== exe) continue;
      if (readFileSync(`/proc/${n}/environ`, 'utf8').split('\0').includes(`FATHOM_SPIKE_DATA=${dataDir}`)) out.push(Number(n));
    } catch { /* gone, or not ours */ }
  }
  return out;
}
/** Sockets held by a process and everything below it that are not on the loopback address (the probe's control socket is loopback; a relay would not be). */
function outsideSockets(rootPid) {
  const pids = new Set([rootPid, ...procTree(rootPid).map((p) => p.pid)]);
  return spawnSync('ss', ['-tunpH'], { encoding: 'utf8' }).stdout.split('\n').filter((l) => l && [...pids].some((p) => l.includes(`pid=${p},`)) && !/127\.0\.0\.1:\d+\s+127\.0\.0\.1:\d+/.test(l));
}
/** Scans the tree with the window open (the control), closes the window, waits for the process to replace itself and then for 3 seconds, and scans again. */
async function closeAndScan(target, label, markers) {
  const pid = target.child.pid;
  const control = scanTree(pid, markers);
  const oldToken = target.token;
  await target.close();
  // A fresh image prints a new control token (the pid does not change, and neither may the command line after the first replacement).
  await until(async () => target.token !== oldToken && (await target.control('/__window')) !== null, 'the process to be replaced', 30_000);
  const replaced = Date.now();
  await target.windowIs(false, 30_000);
  await sleep(Math.max(0, 3000 - (Date.now() - replaced)));
  const after = scanTree(pid, markers);
  const tray = await until(() => { const n = trayItems().length; return n === 1 ? 1 : null; }, 'one tray item', 15_000).catch(() => trayItems().length);
  const result = { label, pid, cmd: cmdline(pid), control, after, kids: descendantsOf(pid), tray, owner: busOwnerPid(`${IDENTIFIER}.SingleInstance`), sockets: outsideSockets(pid) };
  console.log(`SCAN ${label}: open ${JSON.stringify(control.total)} ${JSON.stringify(control.by.map((p) => `${p.name}:${p.mb}MB`))}; +3s ${JSON.stringify(after.total)} in ${JSON.stringify(after.by.map((p) => `${p.name}:${p.mb ?? p.error}MB`))}; children ${JSON.stringify(result.kids)}`);
  return result;
}

// ---- The run ----
let app = null; let services = null;
async function realSession() {
  // The real run: the choice already on, one made-up reminder already due, a start with --background (no window). Same temporary HOME, XDG directories and data directory.
  const before = listing(realAutostart);
  const profile = 'smoke-real';
  mkdirSync(join(dataDir, 'reminders'), { recursive: true, mode: 0o700 });
  writeFileSync(join(dataDir, 'background.json'), JSON.stringify({ v: 1, on: true, labels: { open: 'Open Fathom', quit: 'Quit' } }), { mode: 0o600 });
  const id = 'ab'.repeat(32);
  writeFileSync(join(dataDir, 'reminders', `${profile}.rem`), JSON.stringify({ v: 1, items: [{ id, at: Date.now() - 60_000, channel: 'calendar', title: GENERIC.title, body: GENERIC.body }], delivered: {} }), { mode: 0o600 });
  const info = spawnSync('busctl', ['--user', 'call', 'org.freedesktop.Notifications', '/org/freedesktop/Notifications', 'org.freedesktop.Notifications', 'GetServerInformation'], { encoding: 'utf8' });
  check('the notification service on the real session bus answers GetServerInformation', info.status === 0, info.stdout.trim());
  const watcherBefore = spawnSync('busctl', ['--user', 'get-property', 'org.kde.StatusNotifierWatcher', '/StatusNotifierWatcher', 'org.kde.StatusNotifierWatcher', 'RegisteredStatusNotifierItems'], { encoding: 'utf8' });
  console.log(`items before: ${watcherBefore.stdout.trim()}`);
  app = await new App(['--background']).spawn(); await app.up();
  check('a start with --background and the choice on opens no window', (await app.window())?.exists === false);
  const items = await until(() => { const r = spawnSync('busctl', ['--user', 'get-property', 'org.kde.StatusNotifierWatcher', '/StatusNotifierWatcher', 'org.kde.StatusNotifierWatcher', 'RegisteredStatusNotifierItems'], { encoding: 'utf8' }); return r.stdout.includes('tray_icon_tray_app_fathom') ? r.stdout.trim() : null; }, 'the tray item in the watcher', 30_000).catch(() => null);
  check('the tray item is in the real watcher’s RegisteredStatusNotifierItems', items, String(items));
  const posted = await until(() => /fathom: notification posted, id (\d+)/.exec(app.stderr()), 'the notification to be posted', 90_000).catch(() => null);
  check('the post returned an id from the real notification service', posted, posted ? `id ${posted[1]}` : app.stderr().slice(-500));
  await app.quit();
  check('the app quit', app.exited);
  const gone = await until(() => !spawnSync('busctl', ['--user', 'get-property', 'org.kde.StatusNotifierWatcher', '/StatusNotifierWatcher', 'org.kde.StatusNotifierWatcher', 'RegisteredStatusNotifierItems'], { encoding: 'utf8' }).stdout.includes('tray_icon_tray_app_fathom'), 'the tray item to go', 15_000).catch(() => false);
  check('the tray item left the watcher with the app', gone);
  check('no start-at-login file appeared in the real ~/.config/autostart', JSON.stringify(listing(realAutostart)) === JSON.stringify(before) && !listing(realAutostart).includes(`${IDENTIFIER}.desktop`), `${listing(realAutostart).join(', ')}`);
  check('the start-at-login file was never written, even in the temporary one', !existsSync(autostartFile));
}

async function privateBus() {
  services = new Standins(['--notifications', '--watcher']); await services.start();

  // 1. The switch in Settings: off by default, nothing written.
  app = await new App().spawn(); await app.up(); await app.loaded();
  await app.run(FIRST_RUN);
  await app.run(SET_PIN);
  check('the shell says a tray can be seen and the choice is off', JSON.stringify((await app.invoke('background_status')).v) === '{"available":true,"on":false,"login":false}');
  await app.run(REMINDERS_PAGE);
  let panel = await app.run(PANEL);
  check('Settings, Reminders has the switch: off, enabled, with the tray words in the sentence', !panel.checked && !panel.disabled && /Remind me when Fathom is closed/.test(panel.text) && !/no tray/.test(panel.text), JSON.stringify(panel.text.slice(0, 160)));
  check('nothing is written while it is off: no start-at-login file, no choice, no lists folder', !existsSync(autostartFile) && !existsSync(join(dataDir, 'background.json')) && !existsSync(join(dataDir, 'reminders')) && trayItems().length === 0);
  await app.run(ENABLE_REMINDERS);

  // 2. Turn it on.
  const on = await app.run(CLICK_SWITCH);
  check('turning it on shows the switch on, with what it does', on.checked && /keep running in the tray/.test(on.text), JSON.stringify(on.text.slice(-200)));
  const entry = existsSync(autostartFile) ? readFileSync(autostartFile, 'utf8') : '';
  // The shell requests 0644. A more restrictive file creation mask also applies to the child process.
  const reference = join(work, 'autostart-mode');
  writeFileSync(reference, '', { flag: 'wx', mode: 0o644 });
  check('the start-at-login entry is under XDG_CONFIG_HOME/autostart with the quoted executable and --background', entry.split('\n').includes(`Exec="${exe}" --background`) && entry.startsWith('[Desktop Entry]\n') && entry.includes('Type=Application') && mode(autostartFile) === mode(reference), entry.split('\n').find((l) => l.startsWith('Exec=')));
  const choice = JSON.parse(readFileSync(join(dataDir, 'background.json'), 'utf8'));
  check('the choice is saved (mode 0600) with the tray words', mode(join(dataDir, 'background.json')) === 0o600 && choice.on === true && choice.labels.open === 'Open Fathom' && choice.labels.quit === 'Quit', JSON.stringify(choice));
  check('the lists are now in files in a private folder', existsSync(join(dataDir, 'reminders')) && mode(join(dataDir, 'reminders')) === 0o700);
  const items = await until(() => { const i = trayItems(); return i.length === 1 ? i : null; }, 'the tray to register', 15_000).catch(() => null);
  check('the real tray registered with the stand-in watcher', items, String(items));
  check('the tray menu holds Open Fathom and Quit', JSON.stringify(JSON.parse(tool('labels').stdout || '[]')) === JSON.stringify(['Open Fathom', 'Quit']), tool('labels').stdout.trim());

  check('the status says the start-at-login entry is there', JSON.stringify((await app.invoke('background_status')).v) === '{"available":true,"on":true,"login":true}');

  // 3. A real calendar event, due soon: the page hands the shell a generic item.
  const soon = new Date(Date.now() + 100_000); soon.setSeconds(0, 0); soon.setMinutes(soon.getMinutes() + 1);
  const two = (n) => String(n).padStart(2, '0');
  const date = `${soon.getFullYear()}-${two(soon.getMonth() + 1)}-${two(soon.getDate())}`; const time = `${two(soon.getHours())}:${two(soon.getMinutes())}`;
  await app.run(NEW_EVENT(date, time));
  const listFile = await until(() => listing(join(dataDir, 'reminders')).find((n) => n.endsWith('.rem')), 'the page to hand over the reminder', 60_000);
  const handedOver = readFileSync(join(dataDir, 'reminders', listFile), 'utf8');
  check('the page handed the shell the reminder with the generic words only (no title anywhere in the file)', handedOver.includes(GENERIC.title) && !/dentist|Secret/i.test(handedOver) && JSON.parse(handedOver).items.length >= 1, handedOver.slice(0, 200));

  // 4. Close the window: the process is REPLACED (same pid), by a fresh one with the tray and the poll that has never loaded a page.
  //    Markers planted in the page (a Blob loaded then revoked, a title, history.state) and the event's own title are found in memory while the window is open (the control), and not at all 3 seconds after the close.
  const before = { pid: app.child.pid, cmd: cmdline(app.child.pid) };
  await app.run(PLANT);
  const closed = await closeAndScan(app, 'first close', MARKERS);
  check('closing the window replaced the process: the same pid, now started --resident', closed.pid === before.pid && !before.cmd.includes('--resident') && closed.cmd.includes('--resident'), `pid ${before.pid}: ${JSON.stringify(before.cmd)} -> ${JSON.stringify(closed.cmd)}`);
  check('control: while the window was open the scan found every marker (the blob, the title, history.state and the event title)', Object.values(closed.control.total).every((n) => n > 0) && closed.control.unreadable.length === 0, JSON.stringify(closed.control.total));
  check('3 seconds after the close: 0 hits for every marker in the process and in every child', Object.values(closed.after.total).every((n) => n === 0) && closed.after.unreadable.length === 0, JSON.stringify(closed.after.total));
  check('no WebKit child remains (zombies included)', !closed.kids.some((n) => /^WebKit/.test(n)), JSON.stringify(closed.kids));
  check('the tray is registered once, by the fresh process', closed.tray === 1, String(closed.tray));
  check('the single-instance name is owned by the fresh process (same pid)', closed.owner === before.pid, `owner ${closed.owner}`);
  check('the process tree holds no socket but the probe’s loopback control socket (nothing to a relay)', closed.sockets.length === 0, JSON.stringify(closed.sockets));
  const sinceNotify = services.events().filter((e) => e.ev === 'notify').length;
  const posted = await until(() => services.events().filter((e) => e.ev === 'notify').slice(sinceNotify)[0], 'the due reminder to be posted with the window closed', 240_000).catch(() => null);
  check('a due reminder still posts with the window closed, by the fresh process, with the generic words and the default action only', posted && posted.summary === GENERIC.title && posted.body === GENERIC.body && posted.app === 'Fathom' && JSON.stringify(posted.actions) === JSON.stringify(['default', GENERIC.body]), JSON.stringify(posted));
  check('the notification carries nothing of the event', posted && !/dentist|secret|calendar/i.test(JSON.stringify(posted)));

  // 5. A click on the notification builds the window again, at the lock screen; the fixed screen opens after unlock.
  app.forgetReady();
  tool('click', String(posted.id));
  await app.windowIs(true, 30_000);
  await app.loaded();
  await app.run(LOCKED);
  check('a click on the notification built the window again, at the lock screen', true);
  const opened = await app.run(UNLOCK);
  const path = await until(async () => { try { const p = await app.run('return location.pathname;', 5_000); return p === '/calendar' ? p : null; } catch { return null; } }, 'the fixed screen', 30_000).catch(() => null);
  check('after unlock the fixed screen (/calendar) opens, from the click', path === '/calendar', `unlocked on ${opened}, then ${path}`);

  // 6. Close and open three times: the tray's Open Fathom, a second start, Open Fathom again. Each window has the markers planted and is scanned after its close.
  const reopen = [
    ['the tray’s Open Fathom', () => { const r = tool('menu', 'Open Fathom'); return r.status === 0; }],
    ['a second start of the app', async () => { const second = spawn(binary, [], { env: { ...baseEnv(), FATHOM_SPIKE_OUT: join(work, 'out-second') }, stdio: 'ignore' }); await new Promise((r) => second.on('exit', r)); return true; }],
    ['the tray’s Open Fathom again', () => { const r = tool('menu', 'Open Fathom'); return r.status === 0; }],
  ];
  const pid = app.child.pid;
  for (const [i, [how, doIt]] of reopen.entries()) {
    await app.run(PLANT);
    const c = await closeAndScan(app, `close ${i + 1}`, PLANTED);
    app.forgetReady();
    const clicked = await doIt();
    await app.windowIs(true, 30_000); await app.loaded();
    const lock = await app.run(LOCKED).then(() => true, () => false);
    const state = await app.window();
    const loads = (await app.control('/__log')).split('\n').filter((l) => /navigation allowed: fathom:\/\/localhost\//.test(l)).length;
    check(`close and open ${i + 1} of 3 (${how}): same pid, no WebKit child while closed, 0 marker hits in the tree at +3 s, one tray item, and the window came back at the lock screen with the page loaded once`,
      c.pid === pid && c.cmd.includes('--resident') && !c.kids.some((n) => /^WebKit/.test(n)) && Object.values(c.after.total).every((n) => n === 0) && c.after.unreadable.length === 0 && Object.values(c.control.total).every((n) => n > 0) && c.tray === 1 && c.owner === pid && clicked && lock && state.visible && loads === 1,
      `kids ${JSON.stringify(c.kids)}, after ${JSON.stringify(c.after.total)}, control ${JSON.stringify(c.control.total)}, tray ${c.tray}, owner ${c.owner}, loads ${loads}`);
  }

  // 6b. A plain start landing while the window closes: whichever side wins the name, exactly one instance is left, with a window.
  for (let round = 1; round <= 4; round++) {
    const started = []; const ports = [];
    await app.close();
    for (let k = 0; k < 30; k++) {
      const extra = new App([], 28470 + round * 50 + k); ports.push(extra.port);
      await extra.spawn(); started.push(extra);
      await sleep(50);
    }
    await sleep(8000);
    const everyone = [app, ...started];
    const alive = everyone.filter((a) => !a.exited);
    const live = instances();
    const winner = alive[0];
    const win = winner ? await winner.window() : null;
    check(`a plain start landing during the switch (round ${round}, 30 starts over 1.5 s): exactly one instance is left, with a window`, alive.length === 1 && live.length === 1 && win?.exists === true, `alive ${alive.length}, processes ${live.length}, window ${JSON.stringify(win)}, pid ${live.join(',')} (first instance ${app.exited ? 'ended' : 'kept'})`);
    for (const a of started) if (a !== winner && !a.exited) a.child.kill('SIGKILL');
    if (winner && winner !== app) { app = winner; }
    if (!winner) throw new Error('no instance left');
    await app.loaded().catch(() => undefined);
    check(`  and one tray item (round ${round})`, await until(() => trayItems().length === 1, 'one tray item', 15_000).catch(() => false));
  }

  // 7. Turn it off: the entry, the lists and the tray go, and closing the window ends the process.
  await app.run(UNLOCK);
  // The person took the entry out of their own Startup Applications: the choice stays on, Settings says the app will not start at login, and opening Settings does not write the entry again.
  rmSync(autostartFile);
  await app.run(REMINDERS_PAGE);
  const noLogin = await app.run(PANEL);
  await sleep(1500);
  check('with the entry removed the status says so, Settings does not claim a start at login, and opening Settings does not write it again', JSON.stringify((await app.invoke('background_status')).v) === '{"available":true,"on":true,"login":false}' && noLogin.checked && /will not start when you sign in/.test(noLogin.text) && !/will start when you sign in/.test(noLogin.text) && !existsSync(autostartFile), JSON.stringify(noLogin.text.slice(-200)));
  const off = await app.run(CLICK_SWITCH);
  check('turning it off shows the switch off', !off.checked && !/keep running in the tray/.test(off.text), JSON.stringify(off.text.slice(-120)));
  check('the start-at-login entry is gone', !existsSync(autostartFile));
  check('the choice is saved as off and the lists folder is gone', JSON.parse(readFileSync(join(dataDir, 'background.json'), 'utf8')).on === false && !existsSync(join(dataDir, 'reminders')), listing(dataDir).join(','));
  const hidden = await until(() => tool('status').stdout.trim() === 'Passive' ? 'Passive' : null, 'the tray to be passive', 15_000).catch(() => null);
  check('the tray icon is hidden (its status is Passive, which a tray host takes off the screen)', hidden === 'Passive', tool('status').stdout.trim());
  // On and off again in the same run: one indicator, shown and hidden, and the menu follows the words.
  const again = await app.run(CLICK_SWITCH);
  const activeAgain = await until(() => tool('status').stdout.trim() === 'Active' ? 'Active' : null, 'the tray to be active again', 15_000).catch(() => null);
  check('turning it on again in the same run shows the one tray icon again (Active, still one item)', again.checked && activeAgain === 'Active' && trayItems().length === 1 && existsSync(autostartFile), `${tool('status').stdout.trim()}, ${trayItems().length} item(s)`);
  const offAgain = await app.run(CLICK_SWITCH);
  check('and off again: the entry is gone and the icon is hidden', !offAgain.checked && !existsSync(autostartFile) && (await until(() => tool('status').stdout.trim() === 'Passive' ? 1 : null, 'passive', 15_000).catch(() => null)));
  await app.close();
  await app.poll(async () => app.exited, 'the process to end with its window', 20_000).catch(() => undefined);
  check('with the switch off, closing the window ends the process (exit 0)', app.exited && app.code === 0, `exited ${app.exited}, code ${app.code}`);
  app = null;

  // 8. A start with --background and the switch off ends at once and writes nothing.
  const quiet = () => ({ data: tree(dataDir), config: tree(dirs.config) });
  const beforeQuiet = quiet();
  const offStart = await new App(['--background']).spawn();
  await offStart.poll(async () => offStart.exited, 'a --background start with the switch off to end', 20_000).catch(() => undefined);
  const afterQuiet = quiet();
  check('a start with --background and the switch off ends at once (exit 0) and writes nothing', offStart.exited && offStart.code === 0 && JSON.stringify(afterQuiet) === JSON.stringify(beforeQuiet), `exited ${offStart.exited} code ${offStart.code}; same files ${JSON.stringify(afterQuiet) === JSON.stringify(beforeQuiet)}`);
  if (!offStart.exited) offStart.child.kill('SIGKILL');

  // 9. A start with --background and the switch on: the tray and the poll, no window; old reminders dropped, recent kept.
  const profile = 'smokeprofile';
  mkdirSync(join(dataDir, 'reminders'), { recursive: true, mode: 0o700 });
  writeFileSync(join(dataDir, 'background.json'), JSON.stringify({ v: 1, on: true, labels: { open: 'Open Fathom', quit: 'Quit' } }), { mode: 0o600 });
  const stale = 'c1'.repeat(32); const recent = 'c2'.repeat(32);
  const item = (id, ageMs) => ({ id, at: Date.now() - ageMs, channel: 'log', title: GENERIC.title, body: GENERIC.body });
  writeFileSync(join(dataDir, 'reminders', `${profile}.rem`), JSON.stringify({ v: 1, items: [item(stale, 7_200_000), item(recent, 1_800_000)], delivered: {} }), { mode: 0o600 });
  const sinceBackground = services.events().filter((e) => e.ev === 'notify').length;
  app = await new App(['--background']).spawn(); await app.up();
  const afterStart = JSON.parse(readFileSync(join(dataDir, 'reminders', `${profile}.rem`), 'utf8'));
  check('a start with --background and the switch on opens no window, with the tray registered', (await app.window())?.exists === false && (await until(() => trayItems().length === 1, 'the tray', 15_000).catch(() => false)));
  check('the one-hour rule: a reminder two hours late was dropped at that start and one half an hour late was kept', afterStart.items.length === 1 && afterStart.items[0].id === recent, JSON.stringify(afterStart.items.map((i) => i.id.slice(0, 4))));
  check('no web process exists while there is no window', !app.descendants().some((n) => /^WebKit/.test(n)), JSON.stringify(app.descendants()));
  const late = await until(() => services.events().filter((e) => e.ev === 'notify').slice(sinceBackground)[0], 'the half-hour-late reminder to post', 60_000).catch(() => null);
  check('the reminder kept at that start posts, with the generic words', late && late.summary === GENERIC.title && late.body === GENERIC.body, JSON.stringify(late));
  check('the autostart entry written by the switch is not needed again: none was written by a start', !existsSync(autostartFile));

  // 10. A second --background does nothing; a plain second start builds the window.
  const second = await new App(['--background']).spawn();
  await second.poll(async () => second.exited, 'a second --background to end', 20_000).catch(() => undefined);
  check('a second --background while the app runs exits and does nothing: still no window, the first still alive', second.exited && second.code === 0 && (await app.window())?.exists === false && !app.exited, `second code ${second.code}`);
  const third = spawn(binary, [], { env: { ...baseEnv(), FATHOM_SPIKE_OUT: join(work, 'out-third') }, stdio: 'ignore' });
  await new Promise((r) => third.on('exit', r));
  await app.windowIs(true, 30_000);
  await app.loaded();
  await app.run(LOCKED);
  check('a plain second start from the background builds the window, at the lock screen', true);
  await app.run(UNLOCK);

  // 11. Quit from the tray ends the process.
  const quit = tool('menu', 'Quit');
  await app.poll(async () => app.exited, 'Quit to end the app', 20_000).catch(() => undefined);
  check('the tray’s Quit ends the process (exit 0)', quit.status === 0 && app.exited && app.code === 0, `exited ${app.exited}, code ${app.code}`);
  check('the lists stay in files after Quit (the choice is still on)', JSON.parse(readFileSync(join(dataDir, 'background.json'), 'utf8')).on === true);
  app = null;

  // 11b. A start at login waits for the panel's tray BEFORE the app is built (the choice is on from the steps above; the notification service is up and the watcher is not).
  services.stop(); services = new Standins(['--notifications']); await services.start();
  const everything = () => ({ data: tree(dataDir), config: tree(dirs.config) });
  const idle = everything();
  const waiter = await new App(['--background'], 28441).spawn();
  await sleep(6000);
  check('a start with --background, the choice on and no tray yet waits (alive, no window or control socket, nothing written)', !waiter.exited && waiter.token === '' && JSON.stringify(everything()) === JSON.stringify(idle), `exited ${waiter.exited}, token ${waiter.token ? 'yes' : 'no'}`);
  const plain = await new App([], 28442).spawn(); await plain.up(); await plain.loaded();
  check('a plain start during the wait becomes the real instance, with its window', (await plain.window())?.exists === true && !waiter.exited);
  const panel2 = new Standins(['--watcher']); await panel2.start();
  await waiter.poll(async () => waiter.exited, 'the waiting start to end once a tray exists', 30_000).catch(() => undefined);
  check('when the tray comes, the waiting start hands over to the real instance and ends (exit 0): exactly one instance is left, with its window', waiter.exited && waiter.code === 0 && instances().length === 1 && (await plain.window())?.exists === true, `waiter exited ${waiter.exited} code ${waiter.code}; ${instances().length} instance(s)`);
  await plain.quit(); panel2.stop();
  await sleep(1500);
  const idle2 = everything();
  const timed = Date.now();
  const giveUp = await new App(['--background'], 28443).spawn();
  await giveUp.poll(async () => giveUp.exited, 'the waiting start to give up', 90_000).catch(() => undefined);
  const waited = Math.round((Date.now() - timed) / 1000);
  check('with no tray ever, a start with --background gives up after about a minute (exit 0) and writes nothing', giveUp.exited && giveUp.code === 0 && waited >= 55 && waited <= 80 && JSON.stringify(everything()) === JSON.stringify(idle2), `${waited} s, code ${giveUp.code}`);
  const noBus = spawn(binary, ['--background'], { env: { ...baseEnv(), DBUS_SESSION_BUS_ADDRESS: 'unix:path=/nonexistent/fathom-smoke-bus' }, stdio: 'ignore' });
  const noBusEnded = await new Promise((done) => { const t = setTimeout(() => done(null), 8000); noBus.on('exit', (code) => { clearTimeout(t); done(code); }); });
  if (noBusEnded === null) noBus.kill('SIGKILL');
  check('with no session bus, a start with --background ends at once (exit 0) and writes nothing', noBusEnded === 0 && JSON.stringify(everything()) === JSON.stringify(idle2), `exit ${noBusEnded}`);

  // 12. No watcher on the bus: the switch is off and refused, with the one sentence.
  services.stop(); services = new Standins(['--notifications']); await services.start();
  rmSync(join(dataDir, 'background.json')); rmSync(join(dataDir, 'reminders'), { recursive: true, force: true });
  app = await new App().spawn(); await app.up(); await app.loaded();
  await app.run(UNLOCK);
  check('the shell says no tray can be seen', JSON.stringify((await app.invoke('background_status')).v) === '{"available":false,"on":false,"login":false}');
  await app.run(REMINDERS_PAGE);
  panel = await app.run(PANEL);
  check('Settings shows the switch off and disabled, with the one sentence', !panel.checked && panel.disabled && panel.text.includes('This desktop has no tray, so Fathom can’t keep running when closed.'), JSON.stringify(panel.text.slice(-120)));
  const refused = await app.invoke('background_set', { on: true, words: { open: 'Open Fathom', quit: 'Quit' } });
  check('asking the shell to turn it on is refused as unavailable', refused.ok === false && /unavailable/.test(refused.e), JSON.stringify(refused));
  check('nothing was written by the refusal: no entry, no choice, no lists', !existsSync(autostartFile) && !existsSync(join(dataDir, 'background.json')) && !existsSync(join(dataDir, 'reminders')) && trayItems().length === 0, '');
  await app.quit(); app = null;

  await closeFailures();
}

// ---- Failures at the close: a process that has hosted a page never stays running ----
const stateOf = (pid) => { try { const text = readFileSync(`/proc/${pid}/stat`, 'utf8'); return text.slice(text.lastIndexOf(')') + 2)[0]; } catch { return null; } };
/** Alive and not a zombie (a zombie left by a parent that went is for init to collect). */
const running = (pid) => { const state = stateOf(pid); return state !== null && state !== 'Z'; };
const TRAY_WORDS = { open: 'Open Fathom', quit: 'Quit' };
/** The private bus daemon's own process id (the bus driver is the daemon). */
const busDaemonPid = () => busOwnerPid('org.freedesktop.DBus');
/** A plain start, unlocked, with the choice set through the shell (the page's own switch is covered above). */
async function startedWith(on, { program = binary, port_ = port, args = [] } = {}) {
  const a = await new App(args, port_, program).spawn();
  app = a;
  await a.up(); await a.loaded(); await a.run(UNLOCK);
  const set = await a.invoke('background_set', { on, words: TRAY_WORDS });
  if (!set.ok || set.v.on !== on) throw new Error(`the choice could not be set to ${on}: ${JSON.stringify(set)}`);
  return a;
}
/** Closes the window and gives the process and the web processes it had `ms` to be gone. Anything still running afterwards is killed so the run goes on. */
async function closeAndWatch(a, kids, ms) {
  const pid = a.child.pid; const started = Date.now();
  await a.close();
  while (Date.now() - started < ms && !(a.exited && kids.every((k) => !running(k)))) await sleep(250);
  const seen = { exited: a.exited, code: a.code, took: Date.now() - started, left: kids.filter(running), cmd: a.exited ? null : cmdline(pid) };
  for (const k of [pid, ...kids]) if (running(k)) { try { process.kill(k, 'SIGKILL'); } catch { /* gone */ } }
  return seen;
}
const describe = (seen) => `exited ${seen.exited}${seen.exited ? `, code ${seen.code}` : ''} after ${(seen.took / 1000).toFixed(1)} s; web processes still running: ${seen.left.length}${seen.cmd ? `; still ${JSON.stringify(seen.cmd)}` : ''}`;
async function freshServices(flags = ['--notifications', '--watcher'], env = {}) {
  if (services) services.stop();
  services = new Standins(flags, env); await services.start(); await sleep(300);
}
/** A start at login (`--background`, the choice on) while the bus daemon is stopped: the wait for a tray cannot even ask the bus, so only the watchdog (90 s) ends it. Writes nothing. */
async function stoppedBusAtLogin() {
  rmSync(dataDir, { recursive: true, force: true }); mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dataDir, 'background.json'), JSON.stringify({ v: 1, on: true, labels: TRAY_WORDS }), { mode: 0o600 });
  await freshServices();
  const everything = () => ({ data: tree(dataDir), config: tree(dirs.config) });
  const idle = JSON.stringify(everything());
  const daemon = busDaemonPid();
  process.kill(daemon, 'SIGSTOP');
  const login = new App(['--background'], 28444); const started = Date.now();
  try {
    await login.spawn();
    await login.poll(async () => login.exited, 'the start at login to give up', 100_000).catch(() => undefined);
  } finally { process.kill(daemon, 'SIGCONT'); }
  const took = Math.round((Date.now() - started) / 1000);
  check('with the bus daemon stopped, a start with --background and the choice on gives up (exit 0) within 100 seconds and writes nothing', login.exited && login.code === 0 && took <= 100 && JSON.stringify(everything()) === idle, `exited ${login.exited}${login.exited ? `, code ${login.code}` : ''} after ${took} s; nothing written ${JSON.stringify(everything()) === idle}`);
  if (!login.exited) login.child.kill('SIGKILL');
}
/** Six closes in one process: the descriptors the fresh image holds stay level, because nothing but 0, 1 and 2 crosses the `exec` (before: 17 after the first close, 27 after the sixth). */
async function descriptorsStayLevel() {
  rmSync(dataDir, { recursive: true, force: true }); mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dataDir, 'background.json'), JSON.stringify({ v: 1, on: true, labels: TRAY_WORDS }), { mode: 0o600 });
  await freshServices();
  app = await new App(['--background']).spawn(); await app.up();
  const pid = app.child.pid;
  await until(() => trayItems().length >= 1, 'the tray', 15_000);
  const counts = [];
  for (let cycle = 0; cycle < 6; cycle++) {
    await app.forgetReady(); tool('menu', 'Open Fathom');
    await app.windowIs(true, 30_000); await app.loaded();
    const token = app.token;
    await app.close();
    await until(async () => app.token !== token, 'the process to be replaced', 30_000);
    await sleep(1500);
    await until(() => trayItems().length >= 1, 'the tray', 15_000);
    counts.push(readdirSync(`/proc/${pid}/fd`).length);
  }
  check('six closes in one process leave the same number of open descriptors in the fresh image each time (nothing but 0, 1 and 2 crosses the exec)', counts.every((n) => n === counts[0]), `open descriptors after each close: ${JSON.stringify(counts)}`);
  await app.quit(); app = null;
}
/** A notification clicked while the window is closing is not lost: the main thread is busy closing (it waits for a poll that is still posting), the click asks for the window, and the fresh process builds it. */
async function clickDuringTheClose() {
  rmSync(dataDir, { recursive: true, force: true }); mkdirSync(join(dataDir, 'reminders'), { recursive: true, mode: 0o700 });
  writeFileSync(join(dataDir, 'background.json'), JSON.stringify({ v: 1, on: true, labels: TRAY_WORDS }), { mode: 0o600 });
  await freshServices(['--notifications', '--watcher'], { FATHOM_STANDIN_SLOW_NOTIFY: '2.8' });
  app = await new App(['--background']).spawn(); await app.up();
  const pid = app.child.pid;
  // The page sweeps the lists of profiles it does not know once, when it starts (`dropReminderLeftovers`), and it does that after `loaded` has answered (that waits for the probe's helpers, which the shell
  // evaluates when the page has loaded, not for the app's own start-up): a list written right after `loaded` was taken by the sweep on a loaded machine and no post ever came. So a list of a profile the page
  // does not know is put there before the window is opened, and the sweep has run when it is gone.
  const marker = join(dataDir, 'reminders', 'sweepmarker.rem');
  writeFileSync(marker, JSON.stringify({ v: 1, items: [], delivered: {} }), { mode: 0o600 });
  await app.forgetReady(); tool('menu', 'Open Fathom'); await app.windowIs(true, 30_000); await app.loaded();
  await until(() => !existsSync(marker), 'the page to sweep the lists of profiles it does not know', 60_000);
  // The lists are written once it has: three profiles with a reminder due, which one poll posts as three notifications, each answered after
  // 2.8 s, holding the lists for about 8 seconds.
  for (let k = 0; k < 3; k++) {
    const id = String(k + 1).repeat(64);
    writeFileSync(join(dataDir, 'reminders', `clickprofile${k}.rem`), JSON.stringify({ v: 1, items: [{ id, at: Date.now() - 1000, channel: 'calendar', title: GENERIC.title, body: GENERIC.body }], delivered: {} }), { mode: 0o600 });
  }
  // The first poll is 30 seconds after the start. Once its first post has been answered (notification 1), close the window: the main thread waits for the poll's other posts before it replaces the process.
  await until(() => services.events().some((e) => e.ev === 'notify'), 'the first post to be answered', 90_000);
  const token = app.token;
  await app.close();
  await sleep(300);
  const clicked = tool('click', '1');
  // The click has to be heard inside the window the code promises: while the main thread is still held in `settle` (the poll's second post is still waiting for its answer). The stand-in services answer a Click
  // while a post waits, so this is so on a quiet or a loaded machine alike; if it was not (the click came after the second post was answered), the smoke itself was late and says so, instead of passing or failing the code.
  const seen = services.events();
  const second = seen.filter((e) => e.ev === 'notify')[1];
  const at = seen.findIndex((e) => e.ev === 'click');
  if (at < 0 || (second && seen.indexOf(second) < at)) throw new Error(`the click was not emitted before the poll's second post was answered (events ${JSON.stringify(seen.map((e) => e.ev))}): the smoke was late, not the code`);
  await until(async () => app.token !== token, 'the process to be replaced', 40_000);
  await sleep(2000);
  const window = await app.window();
  check('a notification clicked while the window was closing is not lost: the fresh process built the window', clicked.status === 0 && app.child.pid === pid && !app.exited && window?.exists === true, `click exit ${clicked.status}; window ${JSON.stringify(window)}; command line ${JSON.stringify(cmdline(pid))}`);
  await app.quit(); app = null;
}
async function closeFailures() {
  console.log('--- failures at the close');
  // A profile with a PIN, in a data folder of its own for this part.
  rmSync(dataDir, { recursive: true, force: true }); mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  rmSync(join(dirs.config, 'autostart'), { recursive: true, force: true });
  await freshServices();
  app = await new App().spawn(); await app.up(); await app.loaded();
  await app.run(FIRST_RUN); await app.run(SET_PIN);
  await app.quit(); app = null;

  // The bus daemon stopped (it takes a connection and never answers, so a new handshake never ends), the choice on and then off: closing the window still ends the process and its web processes,
  // by the watchdog (15 s), where without it the process was still running at 20 s with the page's memory in it.
  for (const on of [true, false]) {
    await freshServices();
    const a = await startedWith(on);
    await a.run(PLANT);
    if (on) await until(() => trayItems().length === 1, 'the tray', 15_000);
    const pid = a.child.pid; const kids = procTree(pid).map((p) => p.pid);
    const daemon = busDaemonPid();
    process.kill(daemon, 'SIGSTOP');
    let seen;
    try { seen = await closeAndWatch(a, kids, 20_000); } finally { process.kill(daemon, 'SIGCONT'); }
    check(`the bus daemon stopped, the choice ${on ? 'on' : 'off'}: closing the window ends the process and its ${kids.length} web processes within 20 seconds`, kids.length >= 2 && seen.exited && seen.code === 0 && seen.left.length === 0, describe(seen));
    app = null;
    await sleep(1000);
  }

  // The program cannot be started again (the file is not executable): the process exits, it does not stay.
  {
    await freshServices();
    // Beside the program itself: a temporary folder may be mounted without the right to run anything.
    const dir = mkdtempSync(join(dirname(binary), 'smoke-program-')); const copy = join(dir, 'fathom-desktop');
    copyFileSync(binary, copy); chmodSync(copy, 0o755);
    const a = await startedWith(true, { program: copy });
    await a.run(PLANT);
    await until(() => trayItems().length === 1, 'the tray', 15_000);
    const kids = procTree(a.child.pid).map((p) => p.pid);
    chmodSync(copy, 0o000);
    const seen = await closeAndWatch(a, kids, 20_000);
    check('the program not executable (the replacing fails): closing the window ends the process and its web processes', kids.length >= 2 && seen.exited && seen.code === 0 && seen.left.length === 0, describe(seen));
    chmodSync(copy, 0o755); rmSync(dir, { recursive: true, force: true });
    app = null;
  }

  // The tray's host gone while the window is open: closing ends the process (nothing would show the icon).
  {
    await freshServices(['--notifications']);
    const watcher = new Standins(['--watcher']); await watcher.start();
    const a = await startedWith(true);
    await a.run(PLANT);
    await until(() => trayItems().length === 1, 'the tray', 15_000);
    const kids = procTree(a.child.pid).map((p) => p.pid);
    watcher.stop(); await sleep(1000);
    const seen = await closeAndWatch(a, kids, 20_000);
    check('the tray host gone: closing the window ends the process and its web processes', kids.length >= 2 && seen.exited && seen.code === 0 && seen.left.length === 0, describe(seen));
    app = null;
  }

  await stoppedBusAtLogin();
  await descriptorsStayLevel();
  await clickDuringTheClose();
}

try {
  if (real) await realSession(); else if (only === 'close') await closeFailures(); else if (only === 'wait') await stoppedBusAtLogin(); else if (only === 'fds') await descriptorsStayLevel(); else if (only === 'click') await clickDuringTheClose(); else await privateBus();
} catch (error) {
  check('smoke run', false, String((error && error.stack) || error));
  if (app) console.log(app.stderr().slice(-4000));
} finally {
  if (app) await app.quit().catch(() => {});
  if (services) services.stop();
  if (!keep) rmSync(work, { recursive: true, force: true }); else console.log(`kept ${work}`);
}
const failed = results.filter((r) => !r.ok);
console.log(`${results.length - failed.length} passed, ${failed.length} failed`);
process.exit(failed.length === 0 ? 0 : 1);
