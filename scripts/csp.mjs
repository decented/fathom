// The content security policy (spec 14 §2, M2 final review F5), and the check that a build carries it.
//   node scripts/csp.mjs     fails if build/200.html and build/index.html do not carry the policy (no unsafe-eval, no unsafe-inline for scripts, connections only to this
//                            origin and the build's signer relays: src/lib/app/signer-relays.json, or the list VITE_FATHOM_SIGNER_RELAYS gives a private build)
// Fathom talks to one place besides its own origin: the signer relays, resolved by scripts/signer-relays.mjs, the resolver that also pins the list in the code, so the list is never written twice. This is a static SPA, so
// Kit writes the policy as a `<meta http-equiv>` tag in the fallback page (svelte.config.js `kit.csp`), with a hash for its one inline script. Styles: the stylesheet files are
// 'self'; inline `style` attributes (Svelte's `style:` directive and the shell's own `display: contents`) are the one thing allowed inline.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveSignerRelays } from './signer-relays.mjs';
import { proofOrigins } from './proof-endpoints.mjs';

export const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
export const BUILD_DIR = 'build';
/** The signer relays of this build: the shipped list, or the private list in VITE_FATHOM_SIGNER_RELAYS (read from the environment when this module loads). */
export const SIGNER_RELAYS = resolveSignerRelays(process.env);
/** The timestamp calendars and block explorers (src/lib/app/proof-endpoints.json): fixed shipped origins, contacted only when a person turns timestamps on or presses "Check online" (M7, owner 7 December 2026). */
export const PROOF_ORIGINS = proofOrigins();

/**
 * The policy for a build with these signer relays.
 * @param {readonly string[]} relays
 * @returns {Record<string, string[]>}
 */
export function cspDirectivesFor(relays) {
  return {
    'default-src': ['self'],
    'script-src': ['self'],
    'style-src': ['self'],
    'style-src-attr': ['unsafe-inline'],
    // Photos and video posters are decrypted into blob: URLs; the QR code is a data: URL.
    'img-src': ['self', 'blob:', 'data:'],
    // Recordings and videos are played from blob: URLs.
    'media-src': ['self', 'blob:'],
    'font-src': ['self'],
    'connect-src': ['self', ...relays, ...PROOF_ORIGINS],
    'worker-src': ['self'],
    'manifest-src': ['self'],
    'object-src': ['none'],
    'base-uri': ['self'],
    'form-action': ['self'],
  };
}

/** @type {Record<string, string[]>} */
export const CSP_DIRECTIVES = cspDirectivesFor(SIGNER_RELAYS);

/** The policy of a page: its `<meta http-equiv="content-security-policy">` content parsed into directive to values, or null when there is none. */
export function policyOf(html) {
  const m = /<meta\s+http-equiv="content-security-policy"\s+content="([^"]*)"/i.exec(html);
  if (!m) return null;
  /** @type {Record<string, string[]>} */
  const out = {};
  for (const part of m[1].split(';')) {
    const [name, ...values] = part.trim().split(/\s+/);
    if (name) out[name] = values;
  }
  return out;
}

/**
 * Why a page's policy is not the one Fathom ships (an empty list when it is).
 * @param {string} html
 * @param {readonly string[]} [relays] the signer relays the build was made with (this process's by default)
 * @returns {string[]}
 */
export function policyProblems(html, relays = SIGNER_RELAYS) {
  const policy = policyOf(html);
  if (!policy) return ['no content-security-policy meta tag'];
  /** @type {string[]} */
  const problems = [];
  const quoted = (v) => (['self', 'none', 'unsafe-inline'].includes(v) ? `'${v}'` : v);
  for (const [name, values] of Object.entries(cspDirectivesFor(relays))) {
    const have = policy[name];
    if (!have) problems.push(`${name} is missing`);
    else if (name === 'script-src') {
      // Kit adds a hash for its one inline script to the list; the rest is exactly 'self'.
      const rest = have.filter((v) => !v.startsWith("'sha256-"));
      if (rest.join(' ') !== values.map(quoted).join(' ')) problems.push(`${name} is ${have.join(' ')}`);
    } else if (have.join(' ') !== values.map(quoted).join(' ')) problems.push(`${name} is ${have.join(' ')}, expected ${values.map(quoted).join(' ')}`);
  }
  for (const [name, values] of Object.entries(policy)) {
    if (values.includes("'unsafe-eval'")) problems.push(`${name} allows unsafe-eval`);
    if (values.includes('*') || values.includes('http:') || values.includes('https:') || values.includes('ws:') || values.includes('wss:')) problems.push(`${name} allows a whole scheme or every origin`);
  }
  if (policy['script-src']?.includes("'unsafe-inline'")) problems.push('script-src allows unsafe-inline');
  if ((policy['connect-src'] ?? []).some((v) => v !== "'self'" && !relays.includes(v) && !PROOF_ORIGINS.includes(v))) problems.push('connect-src names an origin that is not a signer relay, a timestamp calendar or a block explorer');
  return problems;
}

/**
 * @param {string} dir the build output directory
 * @returns {{ ok: boolean; message: string }}
 */
export function checkCsp(dir) {
  /** @type {string[]} */
  const problems = [];
  for (const page of ['200.html', 'index.html']) {
    const file = join(dir, page);
    if (!existsSync(file)) return { ok: false, message: `csp check: ${file} does not exist (run npm run build first)` };
    for (const p of policyProblems(readFileSync(file, 'utf8'))) problems.push(`${page}: ${p}`);
  }
  return problems.length === 0 ? { ok: true, message: `csp check: 200.html and index.html carry the policy (connections: this origin and ${SIGNER_RELAYS.join(', ')})` } : { ok: false, message: `csp check: ${problems.join('; ')}` };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const result = checkCsp(join(REPO_ROOT, BUILD_DIR));
  console.log(result.message);
  process.exit(result.ok ? 0 : 1);
}
