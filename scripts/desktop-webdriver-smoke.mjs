// One WebDriver smoke test of the desktop shell through tauri-driver and WebKitWebDriver: the app opens, the Today heading shows, and `location.origin` is printed (`fathom://localhost` on Linux and macOS).
//   node scripts/desktop-webdriver-smoke.mjs --native-driver <path to WebKitWebDriver or a wrapper> [--data <webview data dir with a profile>] [--tauri-driver <path>]
// tauri-driver is built with `cargo install tauri-driver --locked`; WebKitWebDriver comes from the webkit2gtk-driver package.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
const opt = (flag, fallback) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : fallback);
const nativeDriver = opt('--native-driver');
const tauriDriver = opt('--tauri-driver', join(root, 'src-tauri/target/driver-root/bin/tauri-driver'));
const application = opt('--app', join(root, 'src-tauri/target/debug/fathom-desktop'));
const port = 4444;
if (!nativeDriver) { console.error('--native-driver is required'); process.exit(2); }
const env = { ...process.env, ...(opt('--data') ? { FATHOM_SPIKE_DATA: opt('--data') } : {}) };
const driver = spawn(tauriDriver, ['--port', String(port), '--native-port', '4445', '--native-driver', nativeDriver], { stdio: ['ignore', 'inherit', 'inherit'], env });
const call = async (method, path, body) => {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const json = await res.json();
  if (!res.ok) throw new Error(`${method} ${path}: ${JSON.stringify(json)}`);
  return json.value;
};
let session = null, exitCode = 1;
try {
  for (let i = 0; i < 40; i++) { try { await call('GET', '/status'); break; } catch { await new Promise((r) => setTimeout(r, 250)); } }
  const created = await call('POST', '/session', { capabilities: { alwaysMatch: { browserName: 'wry', 'tauri:options': { application } } } });
  session = created.sessionId;
  const heading = async () => { try { const el = await call('POST', `/session/${session}/element`, { using: 'css selector', value: 'h1' }); return await call('GET', `/session/${session}/element/${Object.values(el)[0]}/text`); } catch { return null; } };
  let text = null;
  for (let i = 0; i < 120 && !(text && /^Today/.test(text)); i++) { text = await heading(); await new Promise((r) => setTimeout(r, 500)); }
  const url = await call('GET', `/session/${session}/url`);
  const origin = await call('POST', `/session/${session}/execute/sync`, { script: 'return location.origin', args: [] });
  console.log(JSON.stringify({ url, origin, h1: text, pass: !!text && /^Today/.test(text) }));
  exitCode = text && /^Today/.test(text) ? 0 : 1;
} catch (e) { console.error(String(e)); }
finally {
  if (session) await call('DELETE', `/session/${session}`).catch(() => {});
  driver.kill('SIGTERM');
}
process.exit(exitCode);
