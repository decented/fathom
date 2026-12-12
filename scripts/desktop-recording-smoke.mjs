// The desktop voice-note and permission smoke run (plan M5 task 2 gaps; docs/m5-desktop-recording.md): the probe build of the shell on this Linux machine, steered through its control socket, with no
// keychain (so the session's keyring is never touched). The camera/microphone dialog is real (a GTK window naming what is asked and the app); a driver cannot click it, so a development build
// presses its button itself after showing it (FATHOM_TEST_PERMISSION=allow|deny). With --xdotool the dialog is instead found on the X11 display and answered by keystroke.
//   VITE_FATHOM_TEST_SIGNER=1 VITE_FATHOM_TARGET=desktop npm run build && (cd src-tauri && cargo build --features probe) && node scripts/desktop-recording-smoke.mjs [--xdotool] [--keep]
// Covers: a voice note recorded with the real microphone through the self-test (which finds this webview's MediaRecorder empty and takes the WAV recorder), a file that is not empty, a RIFF/WAVE header,
// the stored type, playback in the entry with the time advancing; the dialog's text; an Allow remembered for the run (no second dialog); a refusal reaching the page as the screen's message; the next
// press asking again. Environment: FATHOM_PROBE_PORT (default 28448), FATHOM_SMOKE_DIR (default the system temporary directory).
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const keep = process.argv.includes('--keep');
const useXdotool = process.argv.includes('--xdotool');
const hideWindow = process.argv.includes('--hide'); // also minimise the window for a few seconds in the middle of a recording (X11, needs xdotool)
const port = Number(process.env.FATHOM_PROBE_PORT ?? 28448);
const work = mkdtempSync(join(process.env.FATHOM_SMOKE_DIR ?? tmpdir(), 'fathom-recording-smoke-'));
const binary = join(root, 'src-tauri/target/debug/fathom-desktop');
const probes = join(root, 'src-tauri/probes');

class App {
  constructor(data, permission) { this.data = data; this.permission = permission; this.n = 0; this.token = ''; this.log = []; }
  get headers() { return { 'x-probe-token': this.token }; }
  async start() {
    this.out = join(work, `out-${Date.now()}`);
    mkdirSync(this.out, { recursive: true });
    const script = join(this.out, 'control.run.js');
    writeFileSync(script, `${readFileSync(join(probes, 'lib.js'), 'utf8')}\n${readFileSync(join(probes, 'control.js'), 'utf8')}\npost('ready', { t: Date.now() });\n`);
    const env = { ...process.env, FATHOM_SPIKE_SCRIPT: script, FATHOM_SPIKE_OUT: this.out, FATHOM_SPIKE_DATA: this.data, FATHOM_SPIKE_NO_OPEN: '1', FATHOM_PROBE_PORT: String(port), FATHOM_VAULT_KEYCHAIN: 'off' };
    if (this.permission) env.FATHOM_TEST_PERMISSION = this.permission; else delete env.FATHOM_TEST_PERMISSION;
    this.child = spawn(binary, [], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    this.child.stdout.on('data', (d) => { const m = /FATHOM_PROBE_TOKEN=([0-9a-f]+)/.exec(String(d)); if (m) this.token = m[1]; });
    this.child.stderr.on('data', (d) => this.log.push(String(d)));
    this.exited = false; this.child.on('exit', () => { this.exited = true; });
    await this.poll(async () => (await fetch(`http://127.0.0.1:${port}/__probe?name=ready`, { headers: this.headers }).catch(() => null))?.status === 200, 'the app to start', 60_000);
  }
  async poll(fn, what, ms) {
    const end = Date.now() + ms;
    for (;;) { if (await fn()) return; if (this.exited) throw new Error(`the app exited while waiting for ${what}\n${this.log.join('').slice(-3000)}`); if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 250)); }
  }
  async run(code, ms = 120_000) {
    const id = `r${++this.n}`;
    const wrapped = `(async()=>{try{const v=await (async()=>{${code}\n})();post('${id}',{ok:true,v});}catch(e){post('${id}',{ok:false,e:String(e&&e.message||e)+' | '+location.pathname+' | '+document.body.innerText.slice(0,800)});}})();`;
    await fetch(`http://127.0.0.1:${port}/__eval`, { method: 'POST', body: wrapped, headers: this.headers });
    let body = null;
    await this.poll(async () => { const r = await fetch(`http://127.0.0.1:${port}/__probe?name=${id}`, { headers: this.headers }); if (r.status === 200) body = await r.text(); return body !== null; }, `page step ${id}`, ms);
    const parsed = JSON.parse(body);
    if (!parsed.ok) throw new Error(`page: ${parsed.e}`);
    return parsed.v;
  }
  async decisions() { return (await fetch(`http://127.0.0.1:${port}/__log`, { headers: this.headers })).text(); }
  async settle() {
    for (let i = 0; i < 40; i++) { try { await this.run('return typeof desk === "object";', 3_000); return; } catch { /* the page is still loading */ } }
    throw new Error('the page did not load');
  }
  async stop() {
    await fetch(`http://127.0.0.1:${port}/__quit`, { method: 'POST', headers: this.headers }).catch(() => {});
    await this.poll(async () => this.exited, 'the app to quit', 10_000).catch(() => this.child.kill('SIGKILL'));
  }
}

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
const NEW_ENTRY = (title) => `
  await desk.nav('/log');
  (await desk.until(() => document.querySelector('a[href="/log/new"]'), 'new entry')).click();
  desk.fill(await desk.until(() => document.querySelector('#entry-title'), 'title'), '${title}');
  desk.fill(document.querySelector('#entry-text'), 'A voice note on the desktop.');
  return true;`;
// Presses Record, and returns once the timer shows (or the screen's message appears). `seconds` of speech-length silence later, "I'm done".
const RECORD = `
  await desk.click('button', /Record a voice note/);
  await desk.until(() => document.querySelector('[role=timer]') || document.querySelector('[role=alert]'), 'the timer or a message', 60000);
  return { timer: Boolean(document.querySelector('[role=timer]')), alert: document.querySelector('[role=alert]')?.textContent ?? null };`;
const DONE = `
  await desk.click('button', /I'm done/);
  await desk.until(() => document.querySelectorAll('ul.attached li').length >= 1, 'the attached voice note', 30000);
  return true;`;

const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: Boolean(ok), detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// With --xdotool: finds the dialog window (its title is "Fathom" and it is not the main window) and presses its mnemonic.
async function answerDialog(key) {
  for (let i = 0; i < 40; i++) {
    const ids = spawnSync('xdotool', ['search', '--onlyvisible', '--name', '^Fathom$'], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
    const dialog = ids.find((id) => { const g = spawnSync('xdotool', ['getwindowgeometry', id], { encoding: 'utf8' }).stdout; const m = /Geometry: (\d+)x(\d+)/.exec(g); return m && Number(m[1]) < 800; });
    if (dialog) { spawnSync('xdotool', ['windowfocus', dialog]); await sleep(300); spawnSync('xdotool', ['key', '--window', dialog, key]); return dialog; }
    await sleep(250);
  }
  return null;
}

let app = null;
try {
  const data = join(work, 'data');
  mkdirSync(data);
  app = new App(data, useXdotool ? null : 'allow'); await app.start(); await app.settle();
  await app.run(FIRST_RUN);

  await app.run(NEW_ENTRY('Voice note smoke'));
  const pending = useXdotool ? app.run(RECORD) : null;
  if (useXdotool) { const id = await answerDialog('alt+a'); check('the dialog was found and answered with Alt+A', id !== null, String(id)); }
  const started = await (pending ?? app.run(RECORD));
  check('the recording screen shows its timer after Allow', started.timer && !started.alert, JSON.stringify(started));
  let decisions = await app.decisions();
  const heading = /media dialog: (Allow Fathom to use the microphone\?) \| ([^\n]*)/.exec(decisions);
  check('the dialog named the microphone, the app and its origin', heading && /fathom:\/\/localhost/.test(heading[2]) && /microphone/.test(heading[2]), heading ? heading[0] : decisions.slice(-400));
  await sleep(3500);
  await app.run(DONE);
  check('the voice note is attached', true);

  // Remembered for the run: a second recording does not ask again.
  const dialogsBefore = (decisions.match(/media dialog:/g) ?? []).length;
  await app.run(RECORD);
  await sleep(1500);
  await app.run(`await desk.click('button', /I'm done/); await desk.until(() => document.querySelectorAll('ul.attached li').length >= 2, 'the second voice note', 30000); return true;`);
  decisions = await app.decisions();
  check('an Allow is remembered for the run: the second recording showed no dialog', (decisions.match(/media dialog:/g) ?? []).length === dialogsBefore, `${dialogsBefore} dialog(s)`);

  if (hideWindow) {
    // The window is minimised in the middle of a recording: does the page hide, does the recording go on, and what does the file hold?
    await app.run(RECORD);
    const main = spawnSync('xdotool', ['search', '--onlyvisible', '--name', 'Fathom'], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean).find((id) => Number(/Geometry: (\d+)x/.exec(spawnSync('xdotool', ['getwindowgeometry', id], { encoding: 'utf8' }).stdout)?.[1]) >= 800);
    await sleep(1500);
    spawnSync('xdotool', ['windowminimize', main]);
    await sleep(4000);
    const hidden = await app.run(`return { state: document.visibilityState, timer: document.querySelector('[role=timer]')?.textContent };`).catch((e) => ({ error: String(e) }));
    spawnSync('xdotool', ['windowmap', main]); spawnSync('xdotool', ['windowactivate', main]);
    await sleep(2000);
    const shown = await app.run(`return { state: document.visibilityState, timer: document.querySelector('[role=timer]')?.textContent };`);
    await app.run(`await desk.click('button', /I'm done/); await desk.until(() => document.querySelectorAll('ul.attached li').length >= 3, 'the third voice note', 30000); return true;`);
    console.log(`INFO hidden for 4 s of an 7.5 s recording: ${JSON.stringify({ hidden, shown })}`);
    const kept = await app.run(`return document.querySelectorAll('ul.attached li').length;`);
    check('a recording across a minimised window ends cleanly and is kept', kept === 3, `${kept} voice notes`);
  }

  // Save, open, play.
  await app.run(`await desk.click('button', /^\\s*Done\\s*$/); (await desk.until(() => document.querySelector('.actions button.primary'), 'save')).click();
    await desk.until(() => /^\\/log\\/[0-9a-f]+$/.test(location.pathname) && location.search.includes('saved=1'), 'saved', 60000); return true;`);
  const played = await app.run(`
    // The page's policy allows no fetch of a blob: URL, so the Blob is caught as the player makes its URL.
    let made = null; const make = URL.createObjectURL.bind(URL); URL.createObjectURL = (b) => { made = b; return make(b); };
    const buttons = [...document.querySelectorAll('button')].filter((b) => /^\\s*Play\\s*$/.test(b.textContent));
    buttons[0].click();
    const audio = await desk.until(() => document.querySelector('audio'), 'the audio element', 30000);
    await desk.until(() => audio.readyState >= 2, 'the audio ready', 30000);
    const blob = made; const head = new Uint8Array(await blob.slice(0, 44).arrayBuffer());
    const tag = (o, n) => String.fromCharCode(...head.slice(o, o + n));
    const view = new DataView(head.buffer);
    await desk.sleep(1500);
    const pcm = new Int16Array((await blob.slice(44).arrayBuffer())); let peak = 0; for (const v of pcm) peak = Math.max(peak, Math.abs(v));
    return { peak, count: buttons.length, size: blob.size, type: blob.type, riff: tag(0, 4), wave: tag(8, 4), fmt: tag(12, 4), channels: view.getUint16(22, true), rate: view.getUint32(24, true), bits: view.getUint16(34, true), dataBytes: view.getUint32(40, true), duration: audio.duration, currentTime: audio.currentTime, paused: audio.paused, error: audio.error && audio.error.code };`);
  console.log(`INFO playback: ${JSON.stringify(played)}`);
  check('the stored voice note is not empty and has a RIFF/WAVE header', played.size > 44 + 16000 && played.riff === 'RIFF' && played.wave === 'WAVE' && played.fmt === 'fmt ', `${played.size} bytes`);
  check('it is mono, 16-bit, with the data size the file really holds', played.channels === 1 && played.bits === 16 && played.dataBytes === played.size - 44, `${played.rate} Hz`);
  check('it holds sound, not digital silence', played.peak > 0, `peak ${played.peak} of 32767`);
  check('it carries the type audio/wav', played.type === 'audio/wav', played.type);
  check('it plays in the entry: no error, the time advances', played.error === null && played.currentTime > 0.5 && played.duration > 2.5, `duration ${played.duration}, time ${played.currentTime}`);
  await app.stop(); app = null;

  // A refusal: the same profile, a fresh run (nothing remembered), the person says no.
  app = new App(data, useXdotool ? null : 'deny'); await app.start(); await app.settle();
  await app.run(`await desk.until(() => document.querySelector('nav[aria-label="Main navigation"]') || document.querySelector('#lock-secret'), 'the app', 90000); return true;`);
  await app.run(NEW_ENTRY('Refused'));
  const pending2 = useXdotool ? app.run(RECORD) : null;
  if (useXdotool) await answerDialog('alt+d');
  const refused = await (pending2 ?? app.run(RECORD));
  console.log(`INFO refusal: ${JSON.stringify(refused)}`);
  check('a refusal reaches the page as the screen\'s message and no recording starts', !refused.timer && /not allowed to use the camera or microphone/.test(refused.alert ?? ''), refused.alert ?? '');
  decisions = await app.decisions();
  const firstCount = (decisions.match(/media dialog:/g) ?? []).length;
  await app.run(`await desk.sleep(500); return true;`);
  const pending3 = useXdotool ? app.run(RECORD) : null;
  if (useXdotool) await answerDialog('alt+d');
  await (pending3 ?? app.run(RECORD));
  decisions = await app.decisions();
  check('a refusal is not remembered: the next press asks again', (decisions.match(/media dialog:/g) ?? []).length === firstCount + 1, `${firstCount} then ${(decisions.match(/media dialog:/g) ?? []).length}`);
  const edit = await app.run(`return document.querySelectorAll('ul.attached li').length;`);
  check('nothing was attached after the refusals', edit === 0, String(edit));
  await app.stop(); app = null;
} catch (error) {
  check('smoke run', false, String(error && error.stack || error));
  if (app) { console.log(app.log.join('').slice(-4000)); await app.stop().catch(() => {}); }
} finally {
  if (!keep) rmSync(work, { recursive: true, force: true }); else console.log(`kept ${work}`);
}
process.exit(results.every((r) => r.ok) ? 0 : 1);
