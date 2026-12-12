// The signer relays in a finished build (spec 01 §2, 14 §10, 16 §27). The build's list is the shipped one (src/lib/app/signer-relays.json) or the private one a deployment gave in
// VITE_FATHOM_SIGNER_RELAYS (scripts/signer-relays.mjs), and the build records it in its marker (scripts/build-marker.mjs), which is where this reads it from. This reads the build output, not the source, and fails if
//   - a signer relay of this build is missing from the page's policy or from the code, or
//   - the build names a `wss://`, `ws://`, `https://` or `http://` address (the scheme in any case) that is none of: a signer relay of this build, a suggested family relay or media server
//     (src/lib/app/suggested-endpoints.json), an inert reference that no code connects to (INERT_REFERENCES), the link to Fathom's source in About (exactly SOURCE_LINK, written as the whole of a quoted string and nothing longer; every other address on its host is a problem), or Fathom's own link to My Signet in the Android build, or
//   - an address is followed, before the next `/`, `?`, `#`, backslash, white space, quote, backtick or angle bracket, by an `@`: it names user information, and the host that is contacted comes after the `@`, or
//   - the build names a relay the project runs (held only as a hash, PROJECT_RUN_RELAY_HASHES) that its list did not ask for.
// So a shipped build carries no trace of a private deployment's relays, a private build none of the shipped signer relays it did not keep (a shipped one that is also a suggested family relay is named as that), and
// no build carries an address that an SDK default or a dependency put there (vite.config.ts points `signet-login` at the one module Fathom uses, so the SDK's age-verification relay and server, and its own My Signet address, are not in the bundle).
//
// What this is, and is not: a tripwire for addresses that defaults or dependencies leave behind, written as text in the built files. It is not a defence against someone who means to hide an address. An address
// built from pieces (`"https:"+"//host"`) or a protocol-relative one (`//host`) is not an address to this check, and would get past it; so would any other way of writing a host that is not the text
// `scheme://host`. The relay the project runs is found as a host-like word (and each parent domain of one) whose SHA-256 is in the list; an address made of pieces does not show it either.
// Each file is read twice: as it is, and with `\/` turned into `/` and each `%xx` that stands for a printable ASCII character turned into that character, so a JSON blob with escaped slashes or a
// pre-encoded parameter (`wss%3A%2F%2Fhost`, `host%2eexample`) is read too. Any other way of writing a character (`\u002f`, `&#x2f;`, base64, a full-width dot, a host split by a comment or glued to a letter) is not.
//   node scripts/signer-relays-check.mjs [dir]     run after `npm run build` (dir defaults to build/); the list comes from the build's marker
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MARKER_FILE } from './build-marker.mjs';
import { policyOf, PROOF_ORIGINS } from './csp.mjs';

export const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

/**
 * Relays the project itself runs, as the SHA-256 (hex) of each host in lower case: the tree does not name them. Spec 14 §10: nothing the project runs ships, so no shipped build may name one.
 * A private deployment may name it in its own list. See namesProjectRunRelay.
 */
export const PROJECT_RUN_RELAY_HASHES = ['608f9bacd431f81d836b08dfe48070e0d3789a9be0db08db4e38888cd8c684ff'];

const HOST_LIKE = /[a-z0-9-]+(?:\.[a-z0-9-]+)+/g;

/** @param {string} host @returns {string} */
const hashOf = (host) => createHash('sha256').update(host).digest('hex');

/**
 * Which of the hashed hosts a text names: every host-like word in it (lower-cased), and each of its parent domains of two labels or more, is hashed and looked up.
 * Not found: a host with something glued to its front (`xrelay.example`), or with more labels after it (`relay.example.evil`); the word is read whole.
 * @param {string} text
 * @param {Iterable<string>} hashes hex SHA-256 of lower-case hosts
 * @returns {Set<string>} the hashes found
 */
function hashedHostsNamed(text, hashes) {
  const wanted = new Set(hashes);
  /** @type {Set<string>} */
  const found = new Set();
  if (wanted.size === 0) return found;
  /** @type {Map<string, string[]>} word -> the hashes among its suffixes */
  const seen = new Map();
  for (const m of text.toLowerCase().matchAll(HOST_LIKE)) {
    let hits = seen.get(m[0]);
    if (hits === undefined) {
      hits = [];
      const labels = m[0].split('.');
      for (let i = 0; i <= labels.length - 2; i++) {
        const h = hashOf(labels.slice(i).join('.'));
        if (wanted.has(h)) hits.push(h);
      }
      seen.set(m[0], hits);
    }
    for (const h of hits) found.add(h);
  }
  return found;
}

/**
 * Whether a text names a relay the project runs: a host, or a subdomain of one, whose hash is in the list. For a test that the code and the messages do not name it.
 * @param {string} text
 * @param {readonly string[]} [hashes]
 * @returns {boolean}
 */
export function namesProjectRunRelay(text, hashes = PROJECT_RUN_RELAY_HASHES) {
  return hashedHostsNamed(text, hashes).size > 0;
}

/** @param {string} relay a signer relay, `wss://host[:port]` @returns {string} its host in lower case ('' when it does not parse) */
function hostOfRelay(relay) {
  try { return new URL(relay).hostname.toLowerCase(); } catch { return ''; }
}

/**
 * Addresses that appear in every build as text and that no code connects to, each read in the built output:
 * `https://svelte.dev` and `https://paraglidejs.com` are documentation links in the Svelte and Paraglide runtimes' warnings; `http://www.w3.org` is the XML, XHTML and SVG namespace name;
 * `http://example.com` is the base Paraglide gives `new URL(path, base)` to read a relative path (nothing is fetched from it); `http://fallback.com` is the origin Paraglide's runtime
 * returns only when there is no `window`, as a string. Anything else with a host is a problem unless it is a signer relay or a suggested server of this build.
 */
export const INERT_REFERENCES = ['https://svelte.dev', 'https://paraglidejs.com', 'http://www.w3.org', 'http://example.com', 'http://fallback.com'];

/**
 * The files of a package that are text for people, not code: the third-party licence texts (their own web addresses, an Apache or MIT licence's, a package's home page, are not something the app contacts) and Fathom's MIT text.
 * No address in them is checked against the allowed set, but the relay the project runs and the link to My Signet (which only the Android build may hold) are refused in them like anywhere else.
 */
export const DOCUMENT_FILES = ['third-party-notices.txt', 'LICENSE'];

// Only these exact upstream licence documents may carry their attribution and licence URLs.
// A modified document is a build error even when the edit does not introduce an address.
const FONT_LICENCES = new Map([
  ['fonts/OFL-AtkinsonHyperlegibleNext.txt', 'aca6a428580965d2297d1b718042dd427c2a9443ece3b0d02d758e161e0c4030'],
  ['fonts/OFL-BricolageGrotesque.txt', '4b5a7d8f37f5602621c8a8d7358a6a2e71317e6c231c661e15aef0275d3e07ba'],
]);

/** The link About shows to Fathom's source (`SOURCE_REPO`, src/lib/ui/settings/about.ts): a link a person may follow, not an address the app contacts, so every build may hold it. It is allowed exactly as written here and nothing longer: any other address on its host is a problem. */
export const SOURCE_LINK = 'https://github.com/decented/fathom';
const SOURCE_LINK_ORIGIN = new URL(SOURCE_LINK).origin;
/** The quotes that may close a string, and so enclose the source link. */
const QUOTES = ['"', "'", '`'];
/**
 * Whether the address that starts at `at` in `text` is the source link and nothing more: exactly SOURCE_LINK (the case as written here), with the same quote, `"`, `'` or a backtick, just before it and just after it, so that the link is the whole of a quoted string.
 * Nothing else is the link: not white space after it (a URL parser drops a tab and a line break from the middle of an address), not a bracket, not the end of the text, and not a quote of one kind opened and another closed.
 */
const isSourceLink = (/** @type {string} */ text, /** @type {number} */ at) => {
  if (!text.startsWith(SOURCE_LINK, at)) return false;
  const before = text[at - 1];
  return before !== undefined && QUOTES.includes(before) && text[at + SOURCE_LINK.length] === before;
};

/** Fathom's own same-phone link (spec 01 §2, 14 §10): the Android build alone holds it, so the other builds may not name this host. */
export const SIGNET_APP_ORIGIN = 'https://mysignet.app';

const SUGGESTED = /** @type {{ relays: string[]; media: string[] }} */ (JSON.parse(readFileSync(new URL('../src/lib/app/suggested-endpoints.json', import.meta.url), 'utf8')));

/** The family relays the app pre-fills (spec 05 §1): the only relays besides the signer relays that a build may name. */
export const SUGGESTED_RELAYS = SUGGESTED.relays;

/** The media servers the app pre-fills (spec 05 §6): the only `https://` hosts a build may name besides its signer relays and the inert references. */
export const SUGGESTED_MEDIA = SUGGESTED.media;

/** @param {string} dir @returns {{ file: string; text: string }[]} every file below dir */
function filesOf(dir) {
  /** @type {{ file: string; text: string }[]} */
  const out = [];
  /** @param {string} d */
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out.push({ file: relative(dir, p), text: readFileSync(p, 'latin1') });
    }
  };
  walk(dir);
  return out;
}

/** What ends the part of an address that may hold user information: where the path, query or fragment would begin, a backslash (a URL parser reads it as a slash), white space, a quote, a backtick, or an angle bracket. */
const ENDS_AUTHORITY = /[^/?#\\\s"'`<>]*/y;

/**
 * Whether an `@` follows the address that ends at `end` in `text`, before the first of `/`, `?`, `#`, `\`, white space, `"`, `'`, a backtick, `<`, `>` or the end of the text.
 * Whatever stands between the address and that `@` is part of the user information (`https://svelte.dev!@evil.example`), and a URL parser takes the host to be what follows the `@`.
 * @param {string} text
 * @param {number} end
 * @returns {boolean}
 */
function hasUserInfo(text, end) {
  ENDS_AUTHORITY.lastIndex = end;
  return (ENDS_AUTHORITY.exec(text)?.[0] ?? '').includes('@');
}

/**
 * The text with `\/` turned into `/` and each `%xx` (two hex digits, in either case) that stands for a printable ASCII character turned into that character; any other `%` is left as it is.
 * @param {string} text
 * @returns {string} the text itself when nothing changed
 */
function decodedCopy(text) {
  if (!text.includes('\\/') && !text.includes('%')) return text;
  return text.replaceAll('\\/', '/').replace(/%([0-9a-f]{2})/gi, (all, hex) => {
    const code = parseInt(hex, 16);
    return code >= 0x20 && code <= 0x7e ? String.fromCharCode(code) : all;
  });
}

/**
 * Why a build does not carry exactly the signer relays it was made with (an empty list when it does).
 * @param {string} dir the build output directory
 * @param {readonly string[]} signerRelays the build's signer relays
 * @param {readonly string[]} [suggestedRelays]
 * @param {'web' | 'android' | 'desktop'} [target] the build's target; only the Android build may name Fathom's link to My Signet
 * @param {readonly string[]} [suggestedMedia]
 * @param {readonly string[]} [projectRunRelayHashes] the hashes of the hosts the project runs (a test passes its own)
 * @returns {string[]}
 */
export function signerRelayProblems(dir, signerRelays, suggestedRelays = SUGGESTED_RELAYS, target = 'web', suggestedMedia = SUGGESTED_MEDIA, projectRunRelayHashes = PROJECT_RUN_RELAY_HASHES) {
  if (!existsSync(join(dir, '200.html'))) return [`${dir}/200.html does not exist (run npm run build first)`];
  const files = filesOf(dir);
  const allowed = new Set([...signerRelays, ...suggestedRelays, ...suggestedMedia, ...PROOF_ORIGINS, ...INERT_REFERENCES, ...(target === 'android' ? [SIGNET_APP_ORIGIN] : [])].map((a) => a.toLowerCase()));
  // The hosts of this build's own list, hashed as the project's are: a project relay the list asked for is allowed to be named.
  const asked = new Set(signerRelays.map((r) => hashOf(hostOfRelay(r))));
  /** @type {string[]} */
  const problems = [];
  const connect = policyOf(files.find((f) => f.file === '200.html')?.text ?? '')?.['connect-src'] ?? [];
  for (const r of signerRelays) {
    if (!connect.includes(r)) problems.push(`the page's policy does not allow ${r}`);
    if (!files.some((f) => f.file.endsWith('.js') && f.text.includes(r))) problems.push(`the code does not name ${r}`);
  }
  for (const f of files) {
    const licenceHash = FONT_LICENCES.get(f.file.replaceAll('\\', '/'));
    const originalLicence = licenceHash !== undefined && createHash('sha256').update(f.text, 'latin1').digest('hex') === licenceHash;
    if (licenceHash && !originalLicence) problems.push(`${f.file} differs from the original font licence`);
    // The file as it is, and once more with its escapes read (decoded), when that is different: a problem found in both is the same string, and is reported once.
    const decoded = decodedCopy(f.text);
    for (const text of decoded === f.text ? [f.text] : [f.text, decoded]) {
      for (const m of text.matchAll(/(?:wss?|https?):\/\/[A-Za-z0-9][A-Za-z0-9._:-]*/gi)) {
        const origin = m[0].toLowerCase();
        if ((originalLicence || DOCUMENT_FILES.includes(f.file)) && origin !== SIGNET_APP_ORIGIN) continue;
        // A problem about the hashed host never prints it (that host is held as a hash so the tree does not name it); an address that is one of the project's relays is shown as "an address".
        // A build's own list (the operator's) is printed where a relay of that list is missing, above: there is nothing to hide from the operator.
        const withUserInfo = hasUserInfo(text, m.index + m[0].length);
        if (!withUserInfo && origin === SOURCE_LINK_ORIGIN) {
          if (!isSourceLink(text, m.index)) problems.push(`${f.file} names an address on ${SOURCE_LINK_ORIGIN} that is not the link to Fathom's source (${SOURCE_LINK})`);
          continue;
        }
        if (!withUserInfo && allowed.has(origin)) continue;
        const shown = namesProjectRunRelay(m[0], projectRunRelayHashes) ? 'an address' : m[0];
        if (withUserInfo) problems.push(`${f.file} names ${shown} with user information: the real host follows the @`);
        else problems.push(`${f.file} names ${shown}, which is not a signer relay of this build, a suggested server, an inert reference${target === 'android' ? '' : ' or (in the Android build only) the link to My Signet'}`);
      }
      for (const h of hashedHostsNamed(text, projectRunRelayHashes)) {
        if (!asked.has(h)) problems.push(`${f.file} names a relay the project runs (held as a hash), which this build did not ask for`);
      }
    }
  }
  return [...new Set(problems)];
}

/**
 * The signer relays a build was made with and the target it was made for, from its marker.
 * @param {string} dir
 * @returns {string[]}
 */
export function markedSignerRelays(dir) {
  const file = join(dir, MARKER_FILE);
  if (!existsSync(file)) throw new Error(`${file} does not exist: the build has no marker (run npm run build first)`);
  const marker = /** @type {{ signerRelays?: unknown }} */ (JSON.parse(readFileSync(file, 'utf8')));
  if (!Array.isArray(marker.signerRelays) || marker.signerRelays.length === 0 || !marker.signerRelays.every((r) => typeof r === 'string')) throw new Error(`${file} does not record the build's signer relays`);
  return marker.signerRelays;
}

/**
 * @param {string} dir
 * @returns {'web' | 'android' | 'desktop'}
 */
function markedTarget(dir) {
  const target = /** @type {{ target?: unknown }} */ (JSON.parse(readFileSync(join(dir, MARKER_FILE), 'utf8'))).target;
  if (target !== 'web' && target !== 'android' && target !== 'desktop') throw new Error(`${join(dir, MARKER_FILE)} does not record the build's target`);
  return target;
}

/**
 * @param {string} dir
 * @param {readonly string[]} signerRelays
 * @param {'web' | 'android' | 'desktop'} [target]
 * @returns {{ ok: boolean; message: string }}
 */
export function checkSignerRelays(dir, signerRelays, target = 'web') {
  const problems = signerRelayProblems(dir, signerRelays, SUGGESTED_RELAYS, target);
  return problems.length === 0
    ? { ok: true, message: `signer relays check: the ${target} build in ${dir} carries exactly the signer relays ${signerRelays.join(', ')}, and no other relay or server beyond the suggested ones` }
    : { ok: false, message: `signer relays check: ${problems.join('; ')}` };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const dir = process.argv[2] ?? join(REPO_ROOT, 'build');
  try {
    const result = checkSignerRelays(dir, markedSignerRelays(dir), markedTarget(dir));
    console.log(result.message);
    process.exit(result.ok ? 0 : 1);
  } catch (e) {
    console.log(`signer relays check: ${(e instanceof Error ? e.message : String(e))}`);
    process.exit(1);
  }
}
