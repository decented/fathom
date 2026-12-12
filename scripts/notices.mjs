// Third-party notices (spec 14 §10, 16 §27 "Notices"). Each package carries the MIT text of Fathom itself and notices for what is really in that package: the JavaScript the bundler put in the build
// (`fathomClosure` in notices-collect.mjs reads the bundler's own module list, so a package a direct dependency pulls in counts, and so does one that is only a development dependency but is bundled, as
// Svelte's runtime is), the Gradle runtime closure of the Android app, and the Cargo tree of the desktop shell. This file holds the parts that need no build tool and no disk: the licence classifier, the notices
// text and the check. A licence the classifier cannot place is a failure with a message naming the component, never a silent pass.
//   node scripts/notices.mjs [dir]     checks the package in dir (default build/): the closure record, the notices text and the MIT text
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MARKER_FILE } from './build-marker.mjs';
import { closureContactProblems } from './contacts-static.mjs';

export const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

/** What a package ships beside its code. Both are written into the build directory by the build. */
export const NOTICES_FILE = 'third-party-notices.txt';
export const CLOSURE_FILE = 'third-party-notices.json';
export const OWN_LICENCE_FILE = 'LICENSE';

/**
 * @typedef {{ file: string; text: string }} LicenceText
 * @typedef {{ ecosystem: 'npm' | 'cargo' | 'gradle'; name: string; version: string; licence: string | null; texts: LicenceText[]; ownText?: boolean; exception?: string }} Component
 * A licence exception, as loaded: a package pinned to its exact version that ships no licence file and takes the standard text of `licence`. `text` is the text with the copyright line filled in, `loadProblem` says why it could not be loaded.
 * @typedef {{ ecosystem: 'npm' | 'cargo' | 'gradle'; name: string; version: string; licence: string; reason: string; text: string; platforms?: string[]; loadProblem?: string }} LicenceException
 */

/**
 * The licences this project has accepted for what it ships (SPDX identifiers). Permissive ones, plus the two that spec 14 §10 names because the desktop closure has them: MPL-2.0 (weak copyleft, file level)
 * and Unicode-3.0. Anything else, including a copyleft licence, an unrecognised string and a missing field, is a failure that the owner rules on; it is never added here to make a build pass.
 */
export const ACCEPTED_LICENCES = new Set(['MIT', 'MIT-0', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC', '0BSD', 'Unlicense', 'Zlib', 'CC0-1.0', 'BlueOak-1.0.0', 'Unicode-3.0', 'MPL-2.0']);
/** Exceptions that may follow WITH. */
export const ACCEPTED_EXCEPTIONS = new Set(['LLVM-exception']);

/**
 * Whether every licence an SPDX expression names is one this project has accepted. An expression is read for the identifiers in it, not evaluated: "MIT OR GPL-2.0" fails because GPL-2.0 is not accepted,
 * even though the MIT half would do, so a choice between licences is made by the owner and not by this script. The older "MIT/Apache-2.0" spelling is read as OR.
 * @param {string | null | undefined} expression
 * @returns {{ ok: true; ids: string[] } | { ok: false; reason: string }}
 */
export function classifyLicence(expression) {
  if (typeof expression !== 'string' || expression.trim() === '') return { ok: false, reason: 'no licence is declared' };
  if (/^SEE LICEN[CS]E/i.test(expression.trim())) return { ok: false, reason: `${expression.trim()} is not a licence this project has accepted` };
  const tokens = expression.split(/[\s()/]+/).filter(Boolean);
  /** @type {string[]} */
  const ids = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = /** @type {string} */ (tokens[i]);
    if (token === 'AND' || token === 'OR') continue;
    if (token === 'WITH') {
      const exception = tokens[++i] ?? '';
      if (!ACCEPTED_EXCEPTIONS.has(exception)) return { ok: false, reason: `${exception || 'WITH'} is not a licence exception this project has accepted` };
      continue;
    }
    if (!ACCEPTED_LICENCES.has(token)) return { ok: false, reason: `${token} is not a licence this project has accepted` };
    ids.push(token);
  }
  return ids.length > 0 ? { ok: true, ids } : { ok: false, reason: 'no licence is declared' };
}

/**
 * The SPDX identifier for a licence as a Maven POM names it, or null for one this does not know.
 * @param {string} name
 * @param {string} url
 * @returns {string | null}
 */
export function gradleLicenceId(name, url) {
  const n = name.trim().toLowerCase(), u = url.trim().toLowerCase();
  if (n === 'apache-2.0' || /^(the )?apache (software )?licen[cs]e,? (version )?2(\.0)?$/.test(n) || /apache\.org\/licenses\/license-2\.0/.test(u)) return 'Apache-2.0';
  return null;
}

/** @param {Component} c */
const keyOf = (c) => `${c.ecosystem}: ${c.name} ${c.version}`;
/** @param {Component} c */
const licenceLabel = (c) => c.licence ?? 'NONE';
const NO_TEXT = '[no licence text]';
export const EXCEPTIONS_FILE = 'scripts/licence-exceptions/exceptions.json';
/** A licence text at least this long is printed once, however many components share it. */
const REPEAT_FROM = 1500;

/**
 * The reviewed licence exceptions (scripts/licence-exceptions/exceptions.json), with each text read and its copyright line filled in. Never throws: a file that is missing or malformed gives entries with `loadProblem`,
 * which `exceptionProblems` reports.
 * @param {string} [file]
 * @returns {LicenceException[]}
 */
export function loadExceptions(file = join(REPO_ROOT, EXCEPTIONS_FILE)) {
  /** @type {{ exceptions?: Record<string, any>[] }} */
  let parsed;
  try { parsed = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { return [{ ecosystem: 'npm', name: file, version: '-', licence: '', reason: '', text: '', loadProblem: `the exceptions file cannot be read: ${e instanceof Error ? e.message : String(e)}` }]; }
  return (Array.isArray(parsed.exceptions) ? parsed.exceptions : []).map((raw) => {
    /** @type {LicenceException} */
    const e = { ecosystem: raw.ecosystem, name: String(raw.name), version: String(raw.version), licence: String(raw.licence), reason: typeof raw.reason === 'string' ? raw.reason : '', text: '', ...(Array.isArray(raw.platforms) ? { platforms: raw.platforms.map(String) } : {}) };
    const unknown = Object.keys(raw).find((key) => !EXCEPTION_FIELDS.includes(key));
    if (unknown !== undefined) { e.loadProblem = `the field "${unknown}" is not one this file uses`; return e; }
    try {
      let text = readFileSync(join(dirname(file), String(raw.text)), 'utf8');
      const hasSlot = text.includes('{{copyright}}');
      if (hasSlot && !(typeof raw.copyright === 'string' && raw.copyright.trim())) e.loadProblem = `${raw.text} has a copyright line to fill and the entry gives none`;
      else if (!hasSlot && raw.copyright) e.loadProblem = `the entry gives a copyright line and ${raw.text} has no place for it`;
      else if (hasSlot) text = text.replace('{{copyright}}', String(raw.copyright).trim());
      e.text = text;
    } catch (err) { e.loadProblem = `${raw.text} cannot be read: ${err instanceof Error ? err.message : String(err)}`; }
    return e;
  });
}

/** A file that is a licence text. A NOTICE file is not one: Apache-2.0 asks for it to be carried with the licence, and it is no licence. */
const LICENCE_TEXT_FILE = /^(licen[cs]e|copying|unlicen[cs]e)([._ -].*)?$/i;
/**
 * Whether the files a package ships include a licence text.
 * @param {readonly LicenceText[]} texts
 */
export const hasLicenceFile = (texts) => texts.some((t) => LICENCE_TEXT_FILE.test(t.file) && t.text.trim() !== '');

/**
 * Whether the package ships a licence text of its own: its texts when they were read, or the `ownText` flag the closure record keeps (the record holds no texts).
 * @param {Component} c
 */
const shipsText = (c) => (Array.isArray(c.texts) ? hasLicenceFile(c.texts) : c.ownText === true);

const ECOSYSTEMS = ['npm', 'cargo', 'gradle'];
/** The names `process.platform` takes. */
const NODE_PLATFORMS = ['aix', 'android', 'cygwin', 'darwin', 'freebsd', 'haiku', 'linux', 'netbsd', 'openbsd', 'sunos', 'win32'];
const EXCEPTION_FIELDS = ['ecosystem', 'name', 'version', 'licence', 'text', 'copyright', 'platforms', 'reason'];

/** @param {{ ecosystem: string; name: string; version: string }} c */
const exceptionKey = (c) => `${c.ecosystem}: ${c.name} ${c.version}`;

/**
 * The closure with the exceptions applied: a component that ships no licence text and is listed (same ecosystem, name and exact version) takes the licence and the standard text the exception names, and carries the reason.
 * @param {readonly Component[]} components
 * @param {readonly LicenceException[]} exceptions
 * @returns {Component[]}
 */
export function applyExceptions(components, exceptions) {
  return components.map((c) => {
    const e = exceptions.find((x) => exceptionKey(x) === exceptionKey(c));
    if (!e || c.exception !== undefined || shipsText(c) || e.text.trim() === '' || e.loadProblem) return c;
    return { ...c, licence: e.licence, texts: [...(c.texts ?? []), { file: 'LICENSE (standard text)', text: e.text }], exception: e.reason };
  });
}

/**
 * Why the exceptions file cannot stand (an empty list when it can): an entry that is malformed, names a licence this project has not accepted or one the package does not declare, is for a package that is not in the closure
 * (or for another version of it), or is for one that now ships its own licence text. Only the exceptions of `ecosystems` (the ones the package under check has) are held against the closure, and one limited to other `platforms` than
 * this host's is skipped, since the closure is read for this host.
 * @param {readonly Component[]} components the closure as recorded (before the exceptions are applied)
 * @param {readonly LicenceException[]} exceptions
 * @param {readonly string[]} ecosystems
 * @param {string} [platform]
 * @returns {string[]}
 */
export function exceptionProblems(components, exceptions, ecosystems, platform = process.platform) {
  /** @type {string[]} */
  const problems = [];
  for (const e of exceptions) {
    const label = `licence exception for ${exceptionKey(e)}`;
    if (!ECOSYSTEMS.includes(e.ecosystem)) { problems.push(`${label} names an ecosystem that is not npm, cargo or gradle`); continue; }
    if (e.loadProblem) { problems.push(`${label}: ${e.loadProblem}`); continue; }
    // What an entry must be, wherever the package is: a mistake in one is never hidden by the ecosystem the check happens to be about.
    for (const named of e.platforms ?? []) if (!NODE_PLATFORMS.includes(named)) problems.push(`${label} names the platform "${named}", which is not a Node platform name (linux, darwin, win32, ...)`);
    const accepted = classifyLicence(e.licence);
    if (!accepted.ok || accepted.ids.length !== 1) problems.push(`${label} names ${e.licence || 'no licence'}, which is not a licence this project has accepted`);
    if (e.reason.trim() === '') problems.push(`${label} states no reason`);
    if (e.text.trim() === '') problems.push(`${label} has no licence text`);
    if (!ecosystems.includes(e.ecosystem)) continue;
    const present = components.find((c) => exceptionKey(c) === exceptionKey(e));
    if (!present) {
      if (e.platforms && !e.platforms.includes(platform)) continue;
      const other = components.filter((c) => c.ecosystem === e.ecosystem && c.name === e.name);
      problems.push(other.length > 0
        ? `${label} is for a version the closure no longer has (it has ${other.map((c) => c.version).join(', ')}): review the new version, then update or remove the exception`
        : `${label} is for a package that is not in the closure: remove it`);
      continue;
    }
    if (shipsText(present)) { problems.push(`${label} is no longer needed: the package ships its own licence text (remove the exception)`); continue; }
    if (present.licence !== null && accepted.ok) {
      const declared = classifyLicence(present.licence);
      if (!declared.ok || !declared.ids.includes(e.licence)) problems.push(`${label} names ${e.licence}, but the package declares ${present.licence}`);
    }
  }
  return problems;
}

/**
 * The canonical text to use for a Gradle module with no licence file of its own: only when its POM names exactly one licence and a text for it is held.
 * @param {Component} c
 * @param {Record<string, string>} canonical
 * @returns {string | null}
 */
function canonicalFor(c, canonical) {
  // Only a Gradle module: its licence is read from a POM, and a POM that names Apache-2.0 has no file to copy. An npm or Cargo package that ships no licence file is an exception the owner has reviewed, or a failure.
  if (c.ecosystem !== 'gradle') return null;
  const result = classifyLicence(c.licence);
  return result.ok && result.ids.length === 1 && canonical[/** @type {string} */ (result.ids[0])] ? /** @type {string} */ (canonical[/** @type {string} */ (result.ids[0])]) : null;
}

/**
 * The text of a package's notices: Fathom's own licence, then one entry per component, `=== <ecosystem>: <name> <version> (<licence>) ===` and the licence text the component carries, or, when it carries none, the standard text its exception or its POM names.
 * @param {readonly Component[]} components
 * @param {string} ownLicenceText
 * @param {Record<string, string>} canonical canonical licence texts by SPDX identifier
 * @param {readonly LicenceException[]} [exceptions] the reviewed exceptions: a listed package with no licence file gets the standard text and the reason
 * @returns {string}
 */
export function renderNotices(components, ownLicenceText, canonical, exceptions = []) {
  const sorted = applyExceptions(components, exceptions).sort((a, b) => keyOf(a).localeCompare(keyOf(b)));
  const lines = [
    'Fathom is released under the MIT licence:',
    '',
    ownLicenceText.trim(),
    '',
    `Fathom includes the following third-party components (${sorted.length}), listed from what is in this package. Each entry is the licence text the component carries or, for the few that carry none, the standard text of its licence, marked as such.`,
    '',
  ];
  // A long licence text that an earlier entry already carries word for word (the Apache-2.0 text in a hundred crates) is printed once; a later entry says where it is.
  /** @type {Map<string, string>} */
  const printed = new Map();
  /** @param {string} text @param {string} owner */
  const once = (text, owner) => {
    if (text.length < REPEAT_FROM) return text;
    const earlier = printed.get(text);
    if (earlier !== undefined) return `The licence text is the same as the one printed under ${earlier}.`;
    printed.set(text, owner);
    return text;
  };
  for (const c of sorted) {
    const own = (c.texts ?? []).map((t) => t.text.trim()).filter(Boolean);
    // A NOTICE file is printed beside the licence text, and is not one: without a licence file the standard text takes its place or the entry has none.
    const standard = hasLicenceFile(c.texts ?? []) ? null : canonicalFor(c, canonical)?.trim() ?? null;
    const texts = standard !== null ? [...own, standard] : own;
    const hasText = standard !== null || hasLicenceFile(c.texts ?? []);
    const note = c.exception ? `[This package ships no licence file. ${c.exception}]\n\n` : '';
    const body = hasText ? note + texts.map((t) => once(t, keyOf(c))).join('\n\n') : NO_TEXT;
    lines.push(`=== ${keyOf(c)} (${licenceLabel(c)}) ===`, body, '');
  }
  return lines.join('\n');
}

/** @param {string} text @returns {Map<string, string>} each entry's header (without the === marks) and its body */
function entriesOf(text) {
  /** @type {Map<string, string>} */
  const entries = new Map();
  const parts = text.split(/^=== (.+) ===$/m);
  for (let i = 1; i < parts.length; i += 2) entries.set(/** @type {string} */ (parts[i]), (parts[i + 1] ?? '').trim());
  return entries;
}

/**
 * Why a package's notices do not cover its closure (an empty list when they do): a component without an entry (by name, version and licence), a licence this project cannot classify, a missing licence text,
 * or no copy of Fathom's own licence.
 * @param {readonly Component[]} components the shipped closure
 * @param {string} noticesText
 * @param {string} ownLicenceText
 * @param {Record<string, string>} canonical
 * @param {readonly LicenceException[]} [exceptions]
 * @returns {string[]}
 */
export function noticeProblems(components, noticesText, ownLicenceText, canonical, exceptions = []) {
  /** @type {string[]} */
  const problems = [];
  if (ownLicenceText.trim() === '' || !noticesText.includes(ownLicenceText.trim())) problems.push("the notices do not carry Fathom's own licence text");
  const entries = entriesOf(noticesText);
  for (const c of applyExceptions(components, exceptions)) {
    const classified = classifyLicence(c.licence);
    if (!classified.ok) { problems.push(`${keyOf(c)} has a licence this project cannot classify: ${classified.reason}`); continue; }
    const header = `${keyOf(c)} (${licenceLabel(c)})`;
    const body = entries.get(header);
    if (body === undefined) { problems.push(`${keyOf(c)} has no notice`); continue; }
    if (body === '') problems.push(`${keyOf(c)} has an empty notice`);
    else if (body === NO_TEXT) problems.push(`${keyOf(c)} has no licence text (no licence file in the package, no canonical text for ${c.licence ?? 'its licence'}, and no entry in ${EXCEPTIONS_FILE})`);
  }
  return problems;
}

/** The canonical licence texts the repository holds (scripts/licence-texts/<SPDX id>.txt), by SPDX identifier. */
export function loadCanonicalTexts() {
  const dir = join(REPO_ROOT, 'scripts/licence-texts');
  /** @type {Record<string, string>} */
  const texts = {};
  if (existsSync(dir)) for (const name of readdirSync(dir)) if (name.endsWith('.txt')) texts[name.slice(0, -4)] = readFileSync(join(dir, name), 'utf8');
  return texts;
}

/**
 * The check of a package directory: the closure record the build wrote, the notices text and the MIT text, as spec 14 §10 asks. An Android package must have Gradle components in its closure and a desktop package
 * Cargo components; a web package has neither.
 * @param {string} dir
 * @param {Record<string, string>} [canonical]
 * @param {readonly LicenceException[]} [exceptions]
 * @param {string} [platform] the host the closure was read on
 * @returns {{ ok: boolean; message: string }}
 */
export function checkNotices(dir, canonical = loadCanonicalTexts(), exceptions = loadExceptions(), platform = process.platform) {
  /** @param {string} file */
  const need = (file) => (existsSync(join(dir, file)) ? null : `${join(dir, file)} does not exist (build the package, and for Android or desktop run its notices step: npm run notices:android, npm run notices:desktop)`);
  const missing = [need(MARKER_FILE), need(CLOSURE_FILE), need(NOTICES_FILE), need(OWN_LICENCE_FILE)].filter(Boolean);
  if (missing.length > 0) return { ok: false, message: `notices check: ${missing.join('; ')}` };
  const target = /** @type {{ target?: string }} */ (JSON.parse(readFileSync(join(dir, MARKER_FILE), 'utf8'))).target ?? 'web';
  const components = /** @type {{ components?: Component[] }} */ (JSON.parse(readFileSync(join(dir, CLOSURE_FILE), 'utf8'))).components;
  if (!Array.isArray(components) || components.length === 0) return { ok: false, message: `notices check: ${join(dir, CLOSURE_FILE)} lists no components` };
  const count = (/** @type {string} */ ecosystem) => components.filter((c) => c.ecosystem === ecosystem).length;
  /** @type {string[]} */
  const problems = [];
  if (target === 'android' && count('gradle') === 0) problems.push('the Android package has no Gradle components in its notices (npm run notices:android adds them)');
  if (target === 'desktop' && count('cargo') === 0) problems.push('the desktop package has no Cargo components in its notices (npm run notices:desktop adds them)');
  if (target !== 'android' && count('gradle') > 0) problems.push(`${count('gradle')} Gradle components in a ${target} package`);
  if (target !== 'desktop' && count('cargo') > 0) problems.push(`${count('cargo')} Cargo components in a ${target} package`);
  problems.push(...closureContactProblems(components));
  problems.push(...exceptionProblems(components, exceptions, ['npm', ...(target === 'android' ? ['gradle'] : target === 'desktop' ? ['cargo'] : [])], platform));
  problems.push(...noticeProblems(components, readFileSync(join(dir, NOTICES_FILE), 'utf8'), readFileSync(join(dir, OWN_LICENCE_FILE), 'utf8'), canonical, exceptions));
  return problems.length === 0
    ? { ok: true, message: `notices check: the ${target} package in ${dir} carries notices for ${components.length} components (npm ${count('npm')}, Gradle ${count('gradle')}, Cargo ${count('cargo')}) and the MIT text` }
    : { ok: false, message: `notices check: ${problems.join('; ')}` };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const result = checkNotices(process.argv[2] ?? join(REPO_ROOT, 'build'));
  console.log(result.message);
  process.exit(result.ok ? 0 : 1);
}
