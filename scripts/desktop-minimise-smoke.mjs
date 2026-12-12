// A minimised window ends a device set-up scan (plan M5 device set-up, part 2): the probe build of the shell on this X11 machine, with a clean profile and no keychain, on the new device's own screen
// (/setup/device) with its camera answered by a canvas stream (a shim over getUserMedia, as the Android trial's), Scan pressed so the page's real scan is running; the window is then minimised with xdotool
// and brought back. The scan stops on `visibilitychange` and `pagehide` (platform/browser/device-setup-camera.ts); the shell hands the page nothing else.
//   VITE_FATHOM_TARGET=desktop npm run build && (cd src-tauri && cargo build --features probe) && node scripts/desktop-minimise-smoke.mjs [--keep]
// Covers: with the stream running, minimising the window reports the page hidden, fires `visibilitychange`, stops the stream's tracks and shows "The camera stopped"; bringing the window back reports it visible
// and does not restart the scan. X11 only (needs xdotool and xprop); Wayland and other window managers have not been run. No real camera, no real signer.
// Environment: FATHOM_PROBE_PORT (default 28450), FATHOM_SMOKE_DIR (default the system temporary directory).
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const keep = process.argv.includes('--keep');
const port = Number(process.env.FATHOM_PROBE_PORT ?? 28450);
const work = mkdtempSync(join(process.env.FATHOM_SMOKE_DIR ?? tmpdir(), 'fathom-minimise-smoke-'));
const out = join(work, 'out');
mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => { results.push(Boolean(ok)); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`); };
const x = (cmd, ...args) => spawnSync(cmd, args, { encoding: 'utf8' }).stdout.trim();

// Runs on every page load. The camera is a canvas stream (so the scan has frames and nothing to read); the page goes to the new device's screen once, presses Scan, and posts what it shows.
const probe = `
window.__tracks = [];
// WebKit can replace the navigator.mediaDevices wrapper between page load and Scan. Use the same
// prototype as the pairing tests and refuse any native permission dialog if the stand-in ever fails.
Object.defineProperty(MediaDevices.prototype, 'getUserMedia', { configurable: true, writable: true, value: async function () {
  const canvas = document.createElement('canvas'); canvas.width = 640; canvas.height = 480;
  const drawing = canvas.getContext('2d'); const stream = canvas.captureStream(30);
  const timer = setInterval(() => {
    if (!stream.active) { clearInterval(timer); return; }
    drawing.fillStyle = 'white'; drawing.fillRect(0, 0, 640, 480);
  }, 50);
  window.__tracks.push(...stream.getTracks());
  return stream;
} });
var log = [];
document.addEventListener('visibilitychange', () => log.push({ why: 'visibilitychange', hidden: document.hidden, state: document.visibilityState }));
if (!location.pathname.startsWith('/setup/device')) { location.replace('/setup/device'); }
else {
  var pressed = false;
  setInterval(() => {
    var scan = [...document.querySelectorAll('button')].find((b) => /Scan the other device/.test(b.textContent));
    if (scan && !pressed) { pressed = true; scan.click(); }
    var video = document.querySelector('video');
    post('visibility', { log, hidden: document.hidden, state: document.visibilityState, pressed,
      playing: !!video && !video.paused && video.readyState >= 2, live: window.__tracks.filter((t) => t.readyState === 'live').length, tracks: window.__tracks.length,
      alert: [...document.querySelectorAll('[role=alert]')].map((e) => e.textContent.trim()).join(' | ') });
  }, 300);
}`;
const script = join(out, 'visibility.run.js');
writeFileSync(script, `${readFileSync(join(root, 'src-tauri/probes/lib.js'), 'utf8')}\n${probe}\n`);
const read = () => { try { return JSON.parse(readFileSync(join(out, 'visibility.json'), 'utf8')); } catch { return null; } };
const until = async (test, ms = 20000) => { for (let t = 0; t < ms; t += 250) { const v = read(); if (v && test(v)) return v; await sleep(250); } return null; };

const child = spawn(join(root, 'src-tauri/target/debug/fathom-desktop'), [], {
  env: { ...process.env, FATHOM_SPIKE_SCRIPT: script, FATHOM_SPIKE_OUT: out, FATHOM_SPIKE_DATA: join(work, 'data'), FATHOM_VAULT_KEYCHAIN: 'off', FATHOM_TEST_PERMISSION: 'deny', FATHOM_PROBE_PORT: String(port) },
  stdio: ['ignore', 'pipe', 'ignore'],
});
let token = '';
child.stdout.on('data', (d) => { const m = /FATHOM_PROBE_TOKEN=([0-9a-f]+)/.exec(String(d)); if (m) token = m[1]; });
try {
  const scanning = await until((v) => v.pressed && v.playing && v.live > 0, 60000);
  check('the page is scanning: Scan pressed, the stream playing', scanning, JSON.stringify(scanning));
  await sleep(1500);
  const main = x('xdotool', 'search', '--pid', String(child.pid), '--onlyvisible', '--name', 'Fathom').split('\n').filter(Boolean).pop();
  check('the shell\'s window is on the X11 display', main);
  x('xdotool', 'windowminimize', main);
  const stopped = await until((v) => /The camera stopped/.test(v.alert), 8000);
  check('the window manager agrees it is minimised', /_NET_WM_STATE_HIDDEN/.test(x('xprop', '-id', main, '_NET_WM_STATE')));
  check('minimising the window with the scan running: the page reports hidden and visibilitychange fires', stopped && stopped.hidden === true && stopped.log.some((e) => e.why === 'visibilitychange' && e.hidden === true), JSON.stringify(stopped?.log));
  check('the scan ends as "The camera stopped" and the stream\'s tracks are stopped', stopped && stopped.live === 0, JSON.stringify({ alert: stopped?.alert, live: stopped?.live }));
  x('xdotool', 'windowmap', main); x('xdotool', 'windowactivate', main);
  const back = await until((v) => v.hidden === false, 8000);
  check('bringing it back: the page reports visible, and the stopped scan stays stopped', back && back.live === 0 && back.tracks === scanning?.tracks && /The camera stopped/.test(back.alert), JSON.stringify({ hidden: back?.hidden, alert: back?.alert, live: back?.live }));
} finally {
  await fetch(`http://127.0.0.1:${port}/__quit`, { method: 'POST', headers: { 'x-probe-token': token } }).catch(() => {});
  await Promise.race([new Promise((r) => child.on('exit', r)), sleep(6000)]);
  if (child.exitCode === null) child.kill('SIGKILL'); // the shell this run started, and no other
  if (!keep) rmSync(work, { recursive: true, force: true });
}
const failed = results.filter((ok) => !ok).length;
console.log(failed ? `${failed} FAILED` : `all ${results.length} passed`);
process.exit(failed ? 1 : 0);
