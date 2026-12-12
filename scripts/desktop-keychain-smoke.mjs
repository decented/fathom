// The desktop KeyStore smoke run (plan M5 task 3; docs/m5-desktop-keystore.md): the probe build of the shell, steered through its control socket, against this machine's
// real Secret Service under a service name of this run only, which is emptied again at the end.
//   VITE_FATHOM_TEST_SIGNER=1 VITE_FATHOM_TARGET=desktop npm run build && (cd src-tauri && cargo build --features probe) && node scripts/desktop-keychain-smoke.mjs [--keep]
// 1. Keychain: first run, an entry, PIN 123456; the vault file and one keychain item exist; reload (locked), unlock; quit; start again, unlock with 123456, the entry is there;
//    the device set-up stamp committed to the image through the shell's own commands (directly, not through a proof: the routes are open, and a real-shell run of them is a separate step), a restart, the stamped image read back and opened through the keychain, unlock, the entry is there;
//    start once more with the keychain switched off (FATHOM_VAULT_KEYCHAIN=off, development builds only): the profile is refused with the keychain sentence before
//    the PIN is asked; then the keychain item deleted (the key lost): the lock screen says so at once and asks no PIN, which could not help, and signing in again with Signet re-keys the
//    profile to the end: the old vault file is a tombstone, the new profile has its own file and item, and the entry came across.
// 2. Fallback: the keychain off from the start: first run, the Settings sentence, PIN 123456, no vault file and no item; quit, start again, unlock, the entry is there;
//    start with the keychain on: the profile stays on the browser keystore.
// Environment: FATHOM_PROBE_PORT (default 28418), FATHOM_SMOKE_DIR (default the system temporary directory).
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const keep = process.argv.includes('--keep');
const port = Number(process.env.FATHOM_PROBE_PORT ?? 28418);
const work = mkdtempSync(join(process.env.FATHOM_SMOKE_DIR ?? tmpdir(), 'fathom-keychain-smoke-'));
const service = `org.fathom.test.smoke.${randomBytes(6).toString('hex')}`;
const ENTRY = 'Keychain smoke entry';
const binary = join(root, 'src-tauri/target/debug/fathom-desktop');
const probes = join(root, 'src-tauri/probes');

function items() {
  const out = execFileSync('gdbus', ['call', '--session', '--dest', 'org.freedesktop.secrets', '--object-path', '/org/freedesktop/secrets', '--method', 'org.freedesktop.Secret.Service.SearchItems', `{'service': '${service}'}`], { encoding: 'utf8' });
  return [...out.matchAll(/'(\/org\/freedesktop\/secrets\/[^']+)'/g)].map((m) => m[1]);
}
function deleteItems() {
  for (const item of items()) execFileSync('gdbus', ['call', '--session', '--dest', 'org.freedesktop.secrets', '--object-path', item, '--method', 'org.freedesktop.Secret.Item.Delete'], { encoding: 'utf8' });
}

let runs = 0;
class App {
  constructor(data, env = {}) { this.data = data; this.env = env; this.n = 0; this.token = ''; this.log = []; }
  get headers() { return { 'x-probe-token': this.token }; }
  async start() {
    this.out = join(work, `out-${++runs}`);
    mkdirSync(this.out, { recursive: true });
    const script = join(this.out, 'control.run.js');
    writeFileSync(script, `${readFileSync(join(probes, 'lib.js'), 'utf8')}\n${readFileSync(join(probes, 'control.js'), 'utf8')}\npost('ready', { t: Date.now() });\n`);
    this.child = spawn(binary, [], {
      env: { ...process.env, FATHOM_SPIKE_SCRIPT: script, FATHOM_SPIKE_OUT: this.out, FATHOM_SPIKE_DATA: this.data, FATHOM_SPIKE_NO_OPEN: '1', FATHOM_PROBE_PORT: String(port), FATHOM_VAULT_SERVICE: service, ...this.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.child.stdout.on('data', (d) => { const m = /FATHOM_PROBE_TOKEN=([0-9a-f]+)/.exec(String(d)); if (m) this.token = m[1]; });
    this.child.stderr.on('data', (d) => this.log.push(String(d)));
    this.exited = false; this.child.on('exit', () => { this.exited = true; });
    await this.poll(async () => (await fetch(`http://127.0.0.1:${port}/__probe?name=ready`, { headers: this.headers }).catch(() => null))?.status === 200, 'the app to start', 60_000);
  }
  async poll(fn, what, ms) {
    const end = Date.now() + ms;
    for (;;) { if (await fn()) return; if (this.exited) throw new Error(`the app exited while waiting for ${what}\n${this.log.join('').slice(-3000)}`); if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 250)); }
  }
  /** Runs `code` (an async function body) in the page once and returns what it returns. */
  async run(code, ms = 120_000) {
    const id = `r${++this.n}`;
    const wrapped = `(async()=>{try{const v=await (async()=>{${code}\n})();post('${id}',{ok:true,v});}catch(e){post('${id}',{ok:false,e:String(e&&e.message||e)+' | '+location.pathname+' | '+document.body.innerText.slice(0,600)});}})();`;
    await fetch(`http://127.0.0.1:${port}/__eval`, { method: 'POST', body: wrapped, headers: this.headers });
    let body = null;
    await this.poll(async () => { const r = await fetch(`http://127.0.0.1:${port}/__probe?name=${id}`, { headers: this.headers }); if (r.status === 200) body = await r.text(); return body !== null; }, `page step ${id}`, ms);
    const parsed = JSON.parse(body);
    if (!parsed.ok) throw new Error(`page: ${parsed.e}`);
    return parsed.v;
  }
  /** Waits until a freshly loaded page has the driver's helpers (after a reload the first runs can be lost). */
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
const WRITE_ENTRY = `
  await desk.nav('/log');
  (await desk.until(() => document.querySelector('a[href="/log/new"]'), 'new entry')).click();
  desk.fill(await desk.until(() => document.querySelector('#entry-title'), 'title'), '${ENTRY}');
  desk.fill(document.querySelector('#entry-text'), 'Kept across restarts.');
  await desk.click('button', /^\\s*Done\\s*$/);
  (await desk.until(() => document.querySelector('.actions button.primary'), 'save')).click();
  await desk.until(() => /\\/log\\/[0-9a-f]+/.test(location.pathname) && /saved=1/.test(location.search), 'saved');
  return location.pathname;`;
const SET_PIN = `
  await desk.nav('/settings');
  (await desk.until(() => document.querySelector('a[href="/settings/this-device"]'), 'this device')).click();
  await desk.click('button', /^\\s*Set an app lock\\s*$/);
  desk.fill(await desk.until(() => document.querySelector('#lock-set-new'), 'new PIN'), '123456');
  desk.fill(document.querySelector('#lock-set-again'), '123456');
  [...document.querySelectorAll('form button')].find((b) => /Set an app lock/.test(b.textContent)).click();
  await desk.until(() => /The lock is on\\./.test(desk.text()), 'lock on');
  return desk.text();`;
const SETTINGS_TEXT = `
  await desk.nav('/settings');
  (await desk.until(() => document.querySelector('a[href="/settings/this-device"]'), 'this device')).click();
  await desk.until(() => document.querySelector('#applock-h'), 'the app lock section');
  await desk.sleep(300);
  return desk.text();`;
const UNLOCK = `
  const input = await desk.until(() => { const i = document.querySelector('#lock-secret'); return i && !i.disabled && i; }, 'the lock screen');
  desk.fill(input, '123456');
  (await desk.until(() => { const b = [...document.querySelectorAll('button')].find((b) => /Unlock/.test(b.textContent)); return b && !b.disabled && b; }, 'unlock')).click();
  await desk.until(() => !document.querySelector('#lock-secret') && document.querySelector('nav[aria-label="Main navigation"]'), 'the app unlocked', 90000);
  return location.pathname;`;
const ENTRY_THERE = `await desk.nav('/log'); await desk.until(() => desk.text().includes('${ENTRY}'), 'the entry'); return true;`;
const RELOAD = `setTimeout(() => location.reload(), 100); return true;`;
const NO_KEYCHAIN = /No keychain was available on this computer when this profile was made/;

const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: Boolean(ok), detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`); };
const vaultFiles = (data) => (existsSync(join(data, 'vault')) ? readdirSync(join(data, 'vault')).filter((f) => f.endsWith('.vault')) : []);
let app = null;
try {
  // 1. With the keychain.
  const a = join(work, 'keychain');
  app = new App(a); await app.start();
  await app.run(FIRST_RUN); await app.run(WRITE_ENTRY);
  const settings = await app.run(SET_PIN);
  check('keychain: no fallback sentence in Settings', !NO_KEYCHAIN.test(settings));
  check('keychain: one vault file', vaultFiles(a).length === 1, vaultFiles(a).join(','));
  check('keychain: one keychain item for this run', items().length === 1, String(items().length));
  await app.run(RELOAD); await new Promise((r) => setTimeout(r, 1000)); await app.settle(); await app.run(UNLOCK); check('keychain: unlock after reload with 123456', true);
  await app.stop();
  app = new App(a); await app.start(); await app.run(UNLOCK); await app.run(ENTRY_THERE);
  check('keychain: restart, unlock with 123456, the entry is there', true);
  // The device set-up stamp through the shell's own commands: the page's KeyStore read this image's stamp when it was made, so the shell is quit at once.
  const profile = vaultFiles(a)[0].replace(/\.vault$/, ''), stampSlot = `fathom-${profile}.deviceSetupIncarnation`;
  const stamped = await app.run(`
    const invoke = (command, args) => window.__TAURI_INTERNALS__.invoke(command, args);
    const image = await invoke('vault_load', { profile: '${profile}' });
    const { revision } = await invoke('vault_commit', { profile: '${profile}', expectedRevision: image.revision, image: { slots: { ...image.slots, '${stampSlot}': 'v1' }, grace: image.grace } });
    return { revision, slots: Object.keys(image.slots).length };`);
  await app.stop();
  app = new App(a); await app.start();
  const reread = await app.run(`return window.__TAURI_INTERNALS__.invoke('vault_load', { profile: '${profile}' });`);
  check('stamp: a stamped image survives a restart and opens through the keychain', reread.revision === stamped.revision && reread.slots[stampSlot] === 'v1' && Object.keys(reread.slots).length === stamped.slots + 1 && items().length === 1, `${stamped.slots + 1} slots, items ${items().length}`);
  await app.run(UNLOCK); await app.run(ENTRY_THERE);
  check('stamp: the page opens the stamped image: unlock with 123456, the entry is there', true);
  await app.stop();
  app = new App(a, { FATHOM_VAULT_KEYCHAIN: 'off' }); await app.start();
  // The keychain is asked before the lock screen: no PIN is asked for a profile that cannot open.
  const refused = await app.run(`
    await desk.until(() => /did not answer/.test(desk.text()), 'the refusal');
    return { text: desk.text(), pin: document.querySelector('#lock-secret') !== null, retry: [...document.querySelectorAll('button')].some((b) => /Try again/.test(b.textContent)) };`);
  check('keychain: refused clearly with the keychain off, before the PIN, with Try again, and not as a lost key', /keychain, which did not answer/.test(refused.text) && !/cannot find the key/.test(refused.text) && !refused.pin && refused.retry);
  await app.stop();

  // The keychain item deleted: the key is lost, and the forgotten-lock re-key removes the old profile (its vault destroyed without the key).
  const before = vaultFiles(a);
  deleteItems();
  app = new App(a); await app.start();
  // No PIN first (15 §4): the store cannot check one without the key, so any PIN would get this same answer.
  const lost = await app.run(`
    await desk.until(() => /cannot find the key for this profile/.test(desk.text()), 'the lost key');
    return { text: desk.text(), pin: document.querySelector('#lock-secret') !== null };`);
  check('key lost: the lock screen says the key cannot be found', /Signing in again with Signet restores it/.test(lost.text));
  check('key lost: no PIN is asked', !lost.pin);
  await app.run(`
    await desk.click('a', /Forgotten your PIN/);
    await desk.click('button', /Sign in with Signet/);
    await desk.until(() => /You are signed in again/.test(desk.text()), 'the re-key', 240000);
    await desk.click('button', /Back to Fathom/);
    ${today} return true;`, 300_000);
  await app.run(ENTRY_THERE);
  const tombstone = (f) => readFileSync(join(a, 'vault', f)).toString('latin1') === 'FATHOMX1';
  const after = vaultFiles(a), fresh = after.filter((f) => !before.includes(f));
  check('key lost: re-keyed, the entry came across, the old vault file is a tombstone, the new profile has its own file and item',
    before.length === 1 && tombstone(before[0]) && fresh.length === 1 && !tombstone(fresh[0]) && items().length === 1, `${before} -> ${after}, items ${items().length}`);
  await app.stop();

  // 2. Without a keychain.
  const b = join(work, 'fallback');
  app = new App(b, { FATHOM_VAULT_KEYCHAIN: 'off' }); await app.start();
  await app.run(FIRST_RUN); await app.run(WRITE_ENTRY);
  check('fallback: Settings says so', NO_KEYCHAIN.test(await app.run(SETTINGS_TEXT)));
  await app.run(SET_PIN);
  check('fallback: no vault file', vaultFiles(b).length === 0);
  check('fallback: no new keychain item', items().length === 1, String(items().length));
  await app.run(RELOAD); await new Promise((r) => setTimeout(r, 1000)); await app.settle(); await app.run(UNLOCK);
  await app.stop();
  app = new App(b, { FATHOM_VAULT_KEYCHAIN: 'off' }); await app.start(); await app.run(UNLOCK); await app.run(ENTRY_THERE);
  check('fallback: restart, unlock with 123456, the entry is there', true);
  await app.stop();
  app = new App(b); await app.start(); await app.run(UNLOCK); await app.run(ENTRY_THERE);
  check('fallback: with a keychain later it stays on the browser keystore', NO_KEYCHAIN.test(await app.run(SETTINGS_TEXT)) && vaultFiles(b).length === 0);
  await app.stop(); app = null;
} catch (error) {
  check('smoke run', false, String(error && error.stack || error));
  if (app) { console.log(app.log.join('').slice(-4000)); await app.stop().catch(() => {}); }
} finally {
  deleteItems();
  check('cleanup: no keychain item of this run is left', items().length === 0);
  if (!keep) rmSync(work, { recursive: true, force: true }); else console.log(`kept ${work}`);
}
process.exit(results.every((r) => r.ok) ? 0 : 1);
