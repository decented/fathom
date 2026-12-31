// Render the actual SignIn template with controlled route/status state. The
// repository has no browser DOM in Vitest; Svelte's server renderer exercises
// the real conditional markup without duplicating its visibility decisions.
import { readFileSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compile } from 'svelte/compiler';
import { render } from 'svelte/server';

const source = readFileSync(new URL('../../src/lib/ui/setup/SignIn.svelte', import.meta.url), 'utf8');
const markup = source.slice(source.indexOf('</script>') + '</script>'.length);
// These are dependency/value fixtures only. Every branch and native-choice
// condition comes from the production template above; no effects run here.
const state = `<script>
  let { phase, nip55, mode, busy = false, slow = false } = $props();
  const uri = null, statusId = 'setup.signin.starting';
  const FAILED = { SignerUnavailable: 'setup.signin.failed.unavailable' };
  const t = (id) => id;
  const signerWords = (id) => id;
  const run = () => {}, retry = () => {}, cancel = () => {}, showPeople = () => {}, focusOnMount = () => {};
  const AllowAlwaysFix = () => {}, OpenWithSignet = () => {}, BunkerLinkForm = () => {}, QrCode = () => {};
</script>`;
const cases = [
  ['qr-failed-trusted', 'failed', 'ok', 'qr'],
  ['bunker-failed-trusted', 'failed', 'ok', 'bunker'],
  ['native-failed-trusted', 'failed', 'ok', 'nip55'],
  ['qr-failed-absent', 'failed', 'absent', 'qr'],
  ['qr-failed-untrusted', 'failed', 'untrusted', 'qr'],
  ['qr-ready-trusted', 'qr', 'ok', 'qr'],
  ['checking', 'checking', 'absent', 'qr'],
  ['checking-slow', 'checking', 'absent', 'qr', { slow: true }],
  ['checking-slow-phone', 'checking', 'ok', 'nip55', { slow: true }],
  ['cancelling', 'checking', 'absent', 'qr', { busy: true }],
  ['kept', 'kept', 'absent', 'qr'],
  ['already', 'already', 'absent', 'qr'],
];
const folder = mkdtempSync(join(tmpdir(), 'fathom-signin-render-'));
try {
  // Resolve the same installed Svelte copy as the test runner, without any
  // dependency download or DOM shim. Cleanup removes only this owned directory.
  symlinkSync(realpathSync(new URL('../../node_modules', import.meta.url)), join(folder, 'node_modules'), 'dir');
  const compiled = compile(state + markup, { generate: 'server', runes: true, css: 'external', filename: 'SignIn.template-fixture.svelte' });
  const file = join(folder, 'component.mjs');
  writeFileSync(file, compiled.js.code);
  const { default: component } = await import(pathToFileURL(file).href);
  const results = cases.map(([name, kind, nip55, mode, more = {}]) => {
    const { body } = render(component, { props: { phase: { kind, error: 'SignerUnavailable' }, nip55, mode: { kind: mode }, ...more } });
    const labels = [...body.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/g)].map((m) => m[1].replace(/<[^>]*>/g, '').trim());
    const buttons = [...body.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)].map((m) => ({ label: m[2].replace(/<[^>]*>/g, '').trim(), off: /aria-disabled="true"|\sdisabled/.test(m[1]) }));
    return { name, buttons, text: body.replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim(), nativeChoice: labels.includes('setup.signin.nip55.use'), qrChoice: labels.includes('setup.signin.nip55.useCode') };
  });
  process.stdout.write(JSON.stringify(results));
} finally {
  rmSync(folder, { recursive: true, force: true });
}
