// Runs one desktop-spike probe (src-tauri/probes/<name>.js) in the shell built with `--features probe` and prints its results.
//   node scripts/desktop-probe.mjs <name> [--wait <result-name>] [--data <dir>] [--out <dir>] [--keep]
// The probe script is src-tauri/probes/lib.js followed by <name>.js, run in the page after it loads; it posts JSON to /__probe?name=<n>, which the shell writes to <out>/<n>.json.
// The app is asked to quit (POST /__quit) when the awaited result has arrived or the timeout (default 90 s) passes.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
const name = args[0];
const opt = (flag, fallback) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : fallback);
if (!name) { console.error('usage: desktop-probe.mjs <name> [--wait <result>] [--data <dir>] [--out <dir>]'); process.exit(2); }
const out = opt('--out', join(root, 'src-tauri/target/probe-out'));
const data = opt('--data', join(root, 'src-tauri/target/probe-data'));
const wait = opt('--wait', name);
const timeout = Number(opt('--timeout', '90')) * 1000;
const port = 28318; // the probe build's control socket (src-tauri/src/main.rs CONTROL_PORT)
mkdirSync(out, { recursive: true });
const probes = join(root, 'src-tauri/probes');
const script = join(out, `${name}.run.js`);
writeFileSync(script, readFileSync(join(probes, 'lib.js'), 'utf8') + '\n' + readFileSync(join(probes, `${name}.js`), 'utf8'));
const result = join(out, `${wait}.json`);
if (existsSync(result)) writeFileSync(result, '');
const binary = join(root, 'src-tauri/target/debug/fathom-desktop');
const env = { ...process.env, FATHOM_SPIKE_SCRIPT: script, FATHOM_SPIKE_OUT: out, FATHOM_SPIKE_DATA: data };
const child = spawn(binary, [], { env, stdio: ['ignore', 'pipe', 'inherit'] });
// The control socket wants this run's token, which the shell prints on stdout (FATHOM_PROBE_TOKEN=<hex>).
let token = '';
child.stdout.on('data', (d) => { process.stderr.write(d); const m = /FATHOM_PROBE_TOKEN=([0-9a-f]+)/.exec(String(d)); if (m) token = m[1]; });
let exited = false;
child.on('exit', () => { exited = true; });
const started = Date.now();
while (!exited && Date.now() - started < timeout) {
  await new Promise((r) => setTimeout(r, 500));
  if (existsSync(result) && readFileSync(result, 'utf8').length > 0) break;
}
if (!exited) {
  await fetch(`http://127.0.0.1:${port}/__quit`, { method: 'POST', headers: { 'x-probe-token': token } }).catch(() => {});
  await Promise.race([new Promise((r) => child.on('exit', r)), new Promise((r) => setTimeout(r, 5000))]);
  if (!exited) child.kill('SIGKILL');
}
console.log(existsSync(result) && readFileSync(result, 'utf8') ? readFileSync(result, 'utf8') : `no result "${wait}" within ${timeout / 1000}s`);
