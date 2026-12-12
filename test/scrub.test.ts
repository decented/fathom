import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { scanText } from '../scripts/scrub.mjs';

// Patterns are assembled at runtime so this file itself passes the scrub gate.
const HOME = '/ho' + 'me/';
const USERS = '/Us' + 'ers/';
const WINDOWS_HOME = 'C:' + '\\Us' + 'ers\\someone';

/**
 * Every run of the gate in this file goes through here. The gate reads three variables that the environment of the test run may carry (a push to main sets
 * FATHOM_SCRUB_REQUIRE_TERMS=1 and CI=true, and FATHOM_SCRUB_TERMS may hold a real list), so each is cleared unless the test sets it itself.
 */
function runGate(script: string, cwd: string, env: Record<string, string> = {}) {
  return spawnSync(process.execPath, [script], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, CI: '', FATHOM_SCRUB_REQUIRE_TERMS: '', FATHOM_SCRUB_TERMS: '', ...env },
  });
}

describe('scanText', () => {
  it('passes clean text', () => {
    expect(scanText('a.ts', 'const x = 1;\n', [])).toEqual([]);
  });

  it('flags a home-directory path with its line number', () => {
    const problems = scanText('a.md', `line one\nsee ${HOME}someone/project\n`, []);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ path: 'a.md', line: 2, rule: 'home-path' });
  });

  it('flags a macOS home path', () => {
    expect(scanText('a.md', `${USERS}someone/x`, [])[0]?.rule).toBe('home-path');
  });

  it('flags private IPv4 addresses but not public ones', () => {
    const ten = '10' + '.1.2.3';
    const lan = '192' + '.168.0.9';
    const corp = '172' + '.20.1.1';
    expect(scanText('a', ten, []).map((p) => p.rule)).toEqual(['private-ip']);
    expect(scanText('a', lan, []).map((p) => p.rule)).toEqual(['private-ip']);
    expect(scanText('a', corp, []).map((p) => p.rule)).toEqual(['private-ip']);
    expect(scanText('a', '8.8.8.8 and 172.32.0.1', [])).toEqual([]);
  });

  it('matches private IPv4 only as a whole address', () => {
    const embeddedLeft = '1.' + '10' + '.1.2.3';
    const fiveParts = '10' + '.1.2.3.4';
    const ten = '10' + '.1.2.3';
    expect(scanText('a', embeddedLeft, [])).toEqual([]);
    expect(scanText('a', fiveParts, [])).toEqual([]);
    expect(scanText('a', ten, []).map((p) => p.rule)).toEqual(['private-ip']);
    expect(scanText('a', `see ${ten}.`, []).map((p) => p.rule)).toEqual(['private-ip']);
  });

  it('flags a Windows home path', () => {
    expect(scanText('a.md', `path ${WINDOWS_HOME}\\x`, [])[0]?.rule).toBe('home-path');
  });

  it('ignores empty and whitespace-only extra terms', () => {
    expect(scanText('a', 'ordinary text', ['', '  '])).toEqual([]);
  });

  it('flags an nsec and a PEM private key', () => {
    const nsec = 'nsec1' + 'q'.repeat(58);
    const pem = '-----BEGIN ' + 'PRIVATE KEY-----';
    const nsecHit = scanText('a', nsec, [])[0];
    const pemHit = scanText('a', pem, [])[0];
    expect(nsecHit?.rule).toBe('nsec');
    expect(pemHit?.rule).toBe('private-key');
    expect(nsecHit?.excerpt).not.toContain(nsec);
    expect(pemHit?.excerpt).not.toContain(pem);
  });

  it('flags extra terms case-insensitively', () => {
    const problems = scanText('a', 'Hello ExampleSecretName here', ['examplesecretname']);
    expect(problems[0]).toMatchObject({ rule: 'term', line: 1 });
  });

  // Recheck m4: a line with a private term may also trip another rule, and that rule prints an excerpt of the line. The term must not appear there.
  it('never prints a private term in the excerpt of another rule on the same line', () => {
    const ten = '10' + '.1.2.3';
    const line = `see ${HOME}zorblax/work at ${ten} for Zorblax and zorblax again`;
    const problems = scanText('a.md', `${line}\n`, ['zorblax']);
    expect(problems.map((p) => p.rule).sort()).toEqual(['home-path', 'private-ip', 'term']);
    for (const p of problems) expect(p.excerpt.toLowerCase(), p.rule).not.toContain('zorblax');
    expect(problems.find((p) => p.rule === 'home-path')?.excerpt).toBe(`see ${HOME}(private term)/work at ${ten} for (private term) and (private term) again`);
    // A line with no term keeps its excerpt as it was.
    expect(scanText('a.md', `see ${HOME}someone/x\n`, ['zorblax'])[0]?.excerpt).toBe(`see ${HOME}someone/x`);
  });

  it('redacts overlapping and repeated terms, and a term that the 120-character cut would have split', () => {
    const ten = '10' + '.1.2.3';
    const overlap = scanText('a', `${ten} abcabc`, ['abca', 'cabc']);
    expect(overlap.find((p) => p.rule === 'private-ip')?.excerpt).toBe(`${ten} (private term)`);
    // The term starts at the 120th character: cutting first would print its first letter.
    const long = scanText('a', `${ten} ${'x'.repeat(110)}zorblax tail`, ['zorblax']);
    expect(long.find((p) => p.rule === 'private-ip')?.excerpt).not.toContain('z');
  });

  // Recheck m5: a tracked file's name is checked against the terms too, and wherever a path is printed it is redacted.
  it('flags a private term in a file name, and prints that path with the term redacted', () => {
    const problems = scanText('docs/Zorblax-notes.md', 'clean\n', ['zorblax']);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ rule: 'term', excerpt: '(private term in a file name)', path: 'docs/(private term)-notes.md' });
    expect(JSON.stringify(problems).toLowerCase()).not.toContain('zorblax');
    // With no term in the name nothing is added.
    expect(scanText('docs/notes.md', 'clean\n', ['zorblax'])).toEqual([]);
  });

  it('redacts the term in the path of any other hit in that file as well', () => {
    const ten = '10' + '.1.2.3';
    const problems = scanText('zorblax/a.md', `at ${ten}\nsee ${HOME}someone/x\nZorblax\n`, ['zorblax']);
    expect(problems.map((p) => p.rule).sort()).toEqual(['home-path', 'private-ip', 'term', 'term']);
    for (const p of problems) expect(p.path).toBe('(private term)/a.md');
  });
});

describe('scrub CLI', () => {
  it('fails closed (exit 1) when run from a directory whose name contains a space', () => {
    const dir = mkdtempSync(join(tmpdir(), 'scrub e2e '));
    try {
      const script = join(dir, 'scrub.mjs');
      copyFileSync(new URL('../scripts/scrub.mjs', import.meta.url), script);
      const repo = join(dir, 'repo with space');
      mkdirSync(repo);
      const git = (...args: string[]) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
      expect(git('init').status).toBe(0);
      writeFileSync(join(repo, 'leak.md'), `see ${HOME}someone/project\n`);
      expect(git('add', 'leak.md').status).toBe(0);
      const run = runGate(script, repo);
      expect(run.status).toBe(1);
      expect(run.stderr).toContain('home-path');
      expect(run.stderr).toContain('leak.md:1');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Review R10-10: with no `.scrub-local` and no FATHOM_SCRUB_TERMS (a fresh clone, a fork's pull request) the term scan has nothing to look for. It still
  // passes, but says so: on stderr everywhere, and as a GitHub warning annotation in CI (`CI=true`, as the workflow sets it).
  it('says so when it has no private terms, loudly in CI, and counts the terms it has', () => {
    const dir = mkdtempSync(join(tmpdir(), 'scrub terms '));
    try {
      const script = join(dir, 'scrub.mjs');
      copyFileSync(new URL('../scripts/scrub.mjs', import.meta.url), script);
      const repo = join(dir, 'repo');
      mkdirSync(repo);
      const git = (...args: string[]) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
      expect(git('init').status).toBe(0);
      writeFileSync(join(repo, 'clean.md'), 'nothing here\n');
      expect(git('add', 'clean.md').status).toBe(0);
      const run = (env: Record<string, string>) => runGate(script, repo, env);
      const local = run({ FATHOM_SCRUB_TERMS: '' });
      expect(local.status).toBe(0);
      expect(local.stderr).toContain('no private terms');
      expect(local.stdout).not.toContain('::warning');
      const ci = run({ FATHOM_SCRUB_TERMS: '', CI: 'true' });
      expect(ci.status).toBe(0);
      expect(ci.stdout).toContain('::warning');
      expect(ci.stderr).toContain('no private terms');
      const terms = run({ FATHOM_SCRUB_TERMS: 'alpha,beta', CI: 'true' });
      expect(terms.status).toBe(0);
      expect(terms.stderr).not.toContain('no private terms');
      expect(terms.stdout).not.toContain('::warning');
      expect(terms.stdout).toContain('2 private terms');
      // A push to main of the project's own repository sets FATHOM_SCRUB_REQUIRE_TERMS=1 (.github/workflows/ci.yml, pinned by test/ci-workflow.test.ts): with no terms the gate fails, so main can never go green with the names unchecked.
      const required = run({ FATHOM_SCRUB_TERMS: '', CI: 'true', FATHOM_SCRUB_REQUIRE_TERMS: '1' });
      expect(required.status).toBe(1);
      expect(required.stderr).toContain('this run requires the private terms');
      expect(run({ FATHOM_SCRUB_TERMS: 'alpha', CI: 'true', FATHOM_SCRUB_REQUIRE_TERMS: '1' }).status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Review 1.1: the secret is easiest to fill by pasting `.scrub-local`, which is one term per line. A newline-separated value must be read as separate terms,
  // not as one term that matches no line.
  it('reads FATHOM_SCRUB_TERMS split on commas and on newlines, `\r\n` included, and finds a planted term', () => {
    const dir = mkdtempSync(join(tmpdir(), 'scrub lines '));
    try {
      const script = join(dir, 'scrub.mjs');
      copyFileSync(new URL('../scripts/scrub.mjs', import.meta.url), script);
      const repo = join(dir, 'repo');
      mkdirSync(repo);
      const git = (...args: string[]) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
      expect(git('init').status).toBe(0);
      writeFileSync(join(repo, 'note.md'), 'a line that says Second-Planted-Name here\n');
      expect(git('add', 'note.md').status).toBe(0);
      const run = (terms: string) => runGate(script, repo, { FATHOM_SCRUB_TERMS: terms });
      for (const [label, value, count] of [
        ['newlines', 'first-planted-name\nsecond-planted-name\nthird-planted-name', 3],
        ['CRLF', 'first-planted-name\r\nsecond-planted-name\r\n', 2],
        ['commas and newlines mixed, with blanks', ' first-planted-name , second-planted-name\n\n,\nthird-planted-name', 3],
      ] as const) {
        const found = run(value);
        expect(found.status, label).toBe(1);
        expect(found.stderr, label).toContain('note.md:1 [term]');
        expect(found.stderr, label).not.toContain('Second-Planted-Name');
        // The same terms with nothing planted: all of them are counted.
        writeFileSync(join(repo, 'note.md'), 'nothing here\n');
        const clean = run(value);
        expect(clean.status, label).toBe(0);
        expect(clean.stdout, label).toContain(`(${count} private terms)`);
        writeFileSync(join(repo, 'note.md'), 'a line that says Second-Planted-Name here\n');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Recheck m4 and m5, end to end: nothing the gate prints holds the term, whether it sits in a file's name or in a line that trips another rule.
  it('prints no private term from a file name or from a line that trips another rule, and fails on a term in a file name', () => {
    const dir = mkdtempSync(join(tmpdir(), 'scrub names '));
    try {
      const script = join(dir, 'scrub.mjs');
      copyFileSync(new URL('../scripts/scrub.mjs', import.meta.url), script);
      const repo = join(dir, 'repo');
      mkdirSync(repo);
      const git = (...args: string[]) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
      expect(git('init').status).toBe(0);
      // A clean text in a file whose name holds the term: only the name is wrong.
      writeFileSync(join(repo, 'zorblax-notes.md'), 'nothing here\n');
      // A binary file whose name holds the term.
      writeFileSync(join(repo, 'Zorblax.bin'), Buffer.from([0, 1, 2, 3]));
      // A line with a home-style path and a private address, both holding the term, in a file whose directory holds it too.
      mkdirSync(join(repo, 'zorblax-dir'));
      writeFileSync(join(repo, 'zorblax-dir', 'b.md'), `see ${HOME}zorblax/x at ${'10' + '.1.2.3'} zorblax\n`);
      expect(git('add', '.').status).toBe(0);
      const run = runGate(script, repo, { FATHOM_SCRUB_TERMS: 'zorblax' });
      expect(run.status).toBe(1);
      expect(run.stderr.toLowerCase()).not.toContain('zorblax');
      expect(run.stdout.toLowerCase()).not.toContain('zorblax');
      expect(run.stderr).toContain('(private term)-notes.md');
      expect(run.stderr).toContain('(private term in a file name)');
      expect(run.stderr).toContain('(private term).bin');
      expect(run.stderr).toContain('[home-path]');
      expect(run.stderr).toContain('[private-ip]');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
