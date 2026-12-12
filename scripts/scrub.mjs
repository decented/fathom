// Scrub gate: fails if tracked files contain home paths, private IPs, secrets
// or locally configured private terms. Extra terms come from the git-ignored
// file `.scrub-local` (one per line) and the env var FATHOM_SCRUB_TERMS
// (terms separated by commas or newlines, so a pasted `.scrub-local` works; set as a CI secret). Never commit the terms themselves.
// With FATHOM_SCRUB_REQUIRE_TERMS=1 (a push to main of the project's own
// repository) the gate fails when no terms are loaded. A pull request, a fork
// and a fresh clone are not required to have them: the gate passes and says the
// names were not checked. A term is also looked for in each tracked file's name,
// and nothing the gate prints shows one: a hit prints `(private term)`, and the
// excerpt and the path of any other hit have each occurrence replaced the same way.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const RULES = [
  { rule: 'home-path', re: /(?:\/home\/[A-Za-z0-9_.-]+|\/Users\/[A-Za-z0-9_.-]+|[A-Za-z]:\\Users\\)/ },
  {
    rule: 'private-ip',
    re: /(?<![\d.])(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})(?!\d|\.\d)/,
  },
  { rule: 'nsec', re: /\bnsec1[02-9ac-hj-np-z]{58}\b/ },
  { rule: 'private-key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
];

const REDACTED = '(private term)';

/**
 * The text with every occurrence of a private term replaced by `(private term)`: the same matching as the term rule (case-insensitive, on the lower-cased text), overlapping
 * occurrences merged into one. Whatever the gate prints from a line or a path goes through this, so a term is never printed.
 * @param {string} text
 * @param {string[]} terms lower-case, non-empty
 * @returns {string}
 */
function redact(text, terms) {
  const lower = text.toLowerCase();
  if (!terms.some((t) => lower.includes(t))) return text;
  // A few characters change length when lower-cased, so the positions in `lower` would not be those in `text`: withhold the whole text rather than risk showing a term.
  if (lower.length !== text.length) return REDACTED;
  /** @type {[number, number][]} */
  const spans = [];
  for (const term of terms) {
    for (let at = lower.indexOf(term); at !== -1; at = lower.indexOf(term, at + 1)) spans.push([at, at + term.length]);
  }
  spans.sort((x, y) => x[0] - y[0]);
  let out = '';
  let done = 0;
  for (const [start, end] of spans) {
    if (end <= done) continue;
    // An occurrence that overlaps the one before only extends it.
    if (start >= done) out += text.slice(done, start) + REDACTED;
    done = end;
  }
  return out + text.slice(done);
}

/**
 * @param {string} path the file's path, which is also checked against the terms
 * @param {string} text
 * @param {string[]} extraTerms
 * @returns {import('./scrub.d.mts').ScrubProblem[]} every `path` in it has the terms redacted
 */
export function scanText(path, text, extraTerms) {
  const terms = extraTerms.map((t) => t.trim().toLowerCase()).filter((t) => t.length > 0);
  const shownPath = redact(path, terms);
  const problems = [];
  if (shownPath !== path) problems.push({ path: shownPath, line: 0, rule: 'term', excerpt: '(private term in a file name)' });
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const { rule, re } of RULES) {
      if (!re.test(line)) continue;
      const secret = rule === 'nsec' || rule === 'private-key';
      problems.push({ path: shownPath, line: i + 1, rule, excerpt: secret ? '(secret redacted)' : redact(line, terms).slice(0, 120) });
    }
    const lower = line.toLowerCase();
    for (const term of terms) {
      if (lower.includes(term)) problems.push({ path: shownPath, line: i + 1, rule: 'term', excerpt: REDACTED });
    }
  }
  return problems;
}

function loadTerms() {
  const terms = [];
  if (existsSync('.scrub-local')) terms.push(...readFileSync('.scrub-local', 'utf8').split('\n'));
  if (process.env.FATHOM_SCRUB_TERMS) terms.push(...process.env.FATHOM_SCRUB_TERMS.split(/[,\r\n]/));
  return terms.map((t) => t.trim()).filter((t) => t.length > 0);
}

function main() {
  const files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    encoding: 'utf8',
  })
    .split('\0')
    .filter((f) => f.length > 0 && existsSync(f));
  const terms = loadTerms();
  // No terms (a fresh clone, or a fork's pull request, which gets no secrets): the term scan looks for nothing. A run that is not required to have them passes, but never silently:
  // a notice everywhere, and a warning annotation in CI (the workflow sets CI=true), where the FATHOM_SCRUB_TERMS secret should have supplied them.
  if (terms.length === 0) {
    console.error('scrub: no private terms loaded (no .scrub-local, FATHOM_SCRUB_TERMS empty): personal and private names were NOT checked.');
    if (process.env.CI === 'true') console.log('::warning title=Scrub gate::No private terms loaded (FATHOM_SCRUB_TERMS empty): personal and private names were not checked.');
    // A run that must have them (a push to main of the project's own repository sets FATHOM_SCRUB_REQUIRE_TERMS=1) fails here, so main cannot go green with the names unchecked.
    if (process.env.FATHOM_SCRUB_REQUIRE_TERMS === '1') {
      console.error('scrub: this run requires the private terms (FATHOM_SCRUB_REQUIRE_TERMS=1) and none were loaded. Set the FATHOM_SCRUB_TERMS secret.');
      process.exit(1);
    }
  }
  const problems = [];
  for (const file of files) {
    const buf = readFileSync(file);
    // A binary file's contents are not read, but its name still is.
    problems.push(...scanText(file, buf.includes(0) ? '' : buf.toString('utf8'), terms));
  }
  for (const p of problems) console.error(`${p.line > 0 ? `${p.path}:${p.line}` : p.path} [${p.rule}] ${p.excerpt}`);
  if (problems.length > 0) {
    console.error(`scrub: ${problems.length} problem(s). Fix the lines; never bypass.`);
    process.exit(1);
  }
  console.log(`scrub: ${files.length} files clean (${terms.length} private terms)`);
}

// Compare real paths so spaces, symlinks and Windows paths cannot make the gate a silent no-op.
const entry = process.argv[1];
if (entry && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entry)) main();
