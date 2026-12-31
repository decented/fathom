import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// Hosted CI runs third-party actions with the repository's token. A tag can be moved to other code; a commit cannot. So every `uses:` in a workflow names a full 40-character commit, with the version it is in a trailing comment.
const WORKFLOWS = resolve(import.meta.dirname, '../.github/workflows');
const PINNED = /^[\w.-]+\/[\w.-]+(\/[\w./-]+)?@[0-9a-f]{40}\s+# v\d+\.\d+\.\d+\s*$/;

/** Every `uses:` value in a workflow's text, with its line number. A local action (`./`) is in the repository and needs no pin. */
function usesLines(text: string): { line: number; value: string }[] {
  return text.split('\n').flatMap((raw, i) => {
    const m = /^\s*(?:-\s+)?uses:\s*(.*)$/.exec(raw);
    return m && !m[1]!.startsWith('./') ? [{ line: i + 1, value: m[1]! }] : [];
  });
}

describe('the CI workflows pin every action to a commit', () => {
  const files = readdirSync(WORKFLOWS).filter((f) => /\.ya?ml$/.test(f));

  it('has a workflow to check', () => {
    expect(files).toContain('ci.yml');
  });

  for (const file of files) {
    it(`${file}: every \`uses:\` is owner/repo@<40 hex> with a "# vX.Y.Z" comment`, () => {
      const found = usesLines(readFileSync(join(WORKFLOWS, file), 'utf8'));
      expect(found.length).toBeGreaterThan(0);
      for (const { line, value } of found) expect(value, `${file}:${line}`).toMatch(PINNED);
    });
  }

  it('refuses a tag, a branch, a short hash and a missing version comment', () => {
    for (const bad of ['actions/checkout@v4', 'actions/checkout@main', 'actions/checkout@11d5960 # v4.4.0', `actions/checkout@${'a'.repeat(40)}`, `actions/checkout@${'A'.repeat(40)} # v4.4.0`]) expect(bad, bad).not.toMatch(PINNED);
    expect(`actions/checkout@${'a'.repeat(40)} # v4.4.0`).toMatch(PINNED);
    expect(usesLines('      - uses: ./local\n      - uses: a/b@v1\n        uses: c/d@x').map((u) => u.value)).toEqual(['a/b@v1', 'c/d@x']);
  });
});

// The names list is required only on a push in the project's own repository (review 1.10): a fork's own main has no secret and must not fail on every push, and a pull request is not required to have it.
// Nothing else tests the workflow expression, so a typo in it (a changed event name or repository) would leave every push unrequired, or every fork failing, with all tests green. The expression also has to sit
// where it takes effect (the `env` of the step that runs `npm run check:gates`, which holds the scrub gate), and the workflow has to start only on the two events the expression reasons about.
const REQUIRE_EXPRESSION = "${{ github.event_name == 'push' && github.repository == 'decented/fathom' && '1' || '' }}";
const TERMS_EXPRESSION = '${{ secrets.FATHOM_SCRUB_TERMS }}';

const indentOf = (line: string): number => line.length - line.trimStart().length;
const isCode = (line: string): boolean => line.trim() !== '' && !line.trim().startsWith('#');

/** The keys directly under the workflow's top-level `on:`. */
function triggerKeys(text: string): string[] {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => /^on:\s*$/.test(l));
  if (start === -1) return [];
  const keys: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (!isCode(line)) continue;
    if (indentOf(line) === 0) break;
    const m = /^ {2}([\w-]+):/.exec(line);
    if (m) keys.push(m[1]!);
  }
  return keys;
}

/** The `env` entries (name to value) of every step whose `run` is exactly `npm run check:gates`: one array item per such step. */
function checkStepEnvs(text: string): Record<string, string>[] {
  const lines = text.split('\n');
  const found: Record<string, string>[] = [];
  lines.forEach((line, i) => {
    if (!/^\s*-\s+run:\s+npm run check:gates\s*$/.test(line)) return;
    const dash = indentOf(line);
    const env: Record<string, string> = {};
    let envIndent = -1;
    for (const next of lines.slice(i + 1)) {
      if (!isCode(next)) continue;
      const at = indentOf(next);
      if (at <= dash) break; // the next step or job
      if (envIndent === -1) { if (/^\s*env:\s*$/.test(next)) envIndent = at; continue; }
      if (at <= envIndent) { envIndent = -2; continue; } // a key after the env block
      const m = /^\s*([A-Za-z_]\w*):\s*(.*?)\s*$/.exec(next);
      if (m && envIndent >= 0) env[m[1]!] = m[2]!;
    }
    found.push(env);
  });
  return found;
}

/** What is wrong with a workflow's text, as far as the names list is concerned: an empty list when it is as it should be. */
function namesListProblems(text: string): string[] {
  const problems: string[] = [];
  const keys = triggerKeys(text);
  if (keys.slice().sort().join(',') !== 'pull_request,push') problems.push(`the workflow starts on ${keys.join(', ') || 'nothing'}, not exactly push and pull_request`);
  const steps = checkStepEnvs(text);
  if (steps.length !== 1) problems.push(`${steps.length} steps run npm run check:gates, not one`);
  const env = steps[0] ?? {};
  if (env.FATHOM_SCRUB_TERMS !== TERMS_EXPRESSION) problems.push(`the check step's env has FATHOM_SCRUB_TERMS as ${env.FATHOM_SCRUB_TERMS ?? 'nothing'}`);
  if (env.FATHOM_SCRUB_REQUIRE_TERMS !== REQUIRE_EXPRESSION) problems.push(`the check step's env has FATHOM_SCRUB_REQUIRE_TERMS as ${env.FATHOM_SCRUB_REQUIRE_TERMS ?? 'nothing'}`);
  const lines = text.split('\n').filter((l) => /^\s*FATHOM_SCRUB_REQUIRE_TERMS:/.test(l));
  if (lines.length !== 1) problems.push(`FATHOM_SCRUB_REQUIRE_TERMS is set ${lines.length} times, not once`);
  return problems;
}

describe('the CI workflow requires the private names list only on a push in the project\'s own repository', () => {
  const text = readFileSync(join(WORKFLOWS, 'ci.yml'), 'utf8');

  it('starts on exactly a push (to main) and a pull request, so the expression is the only thing that decides', () => {
    expect(triggerKeys(text).sort()).toEqual(['pull_request', 'push']);
    expect(text).toMatch(/^on:\n {2}push:\n {4}branches: \[main\]\n {2}pull_request:/m);
  });

  it('gives the one step that runs `npm run check:gates` both the names secret and, from exactly this expression, the requirement', () => {
    const [env, ...others] = checkStepEnvs(text);
    expect(others).toEqual([]);
    expect(env).toMatchObject({ FATHOM_SCRUB_TERMS: TERMS_EXPRESSION, FATHOM_SCRUB_REQUIRE_TERMS: REQUIRE_EXPRESSION, CI: "'true'" });
    expect(namesListProblems(text)).toEqual([]);
  });

  // Each of these edits would leave every test green, and each is a way the names check fails open or the main branch goes red.
  it.each([
    ['the requirement moved to another job', (t: string) => {
      const line = t.split('\n').find((l) => /^\s*FATHOM_SCRUB_REQUIRE_TERMS:/.test(l))!;
      const removed = t.replace(`${line}\n`, '');
      return removed.replace(/^( {6}- run: npm run check:build\n)/m, `$1        env:\n${line}\n`);
    }],
    ['the names secret removed from the step', (t: string) => t.replace(/^\s*FATHOM_SCRUB_TERMS:.*\n/m, '')],
    ['a manual trigger added', (t: string) => t.replace(/^( {2}pull_request:\n)/m, '$1  workflow_dispatch:\n')],
    ['a scheduled trigger added', (t: string) => t.replace(/^( {2}pull_request:\n)/m, '$1  schedule:\n    - cron: "0 3 * * *"\n')],
    ['a changed repository in the expression', (t: string) => t.replace("github.repository == 'decented/fathom'", "github.repository == 'someone/fathom'")],
    ['the requirement set on a second step', (t: string) => t.replace(/^(\s*)- run: npm ci\n/m, '$1- run: npm ci\n$1  env:\n$1    FATHOM_SCRUB_REQUIRE_TERMS: 1\n')],
  ])('notices when %s', (_name, mutate) => {
    const mutated = mutate(text);
    expect(mutated).not.toBe(text);
    expect(namesListProblems(mutated)).not.toEqual([]);
  });
});

// `npm run check` is run in two jobs, and the slow tests in parts. A part left out of a matrix, or a gate left out of the script, would leave everything green with something unchecked.
describe('the CI workflow leaves nothing of the checks out', () => {
  const text = readFileSync(join(WORKFLOWS, 'ci.yml'), 'utf8');
  const { scripts } = JSON.parse(readFileSync(resolve(import.meta.dirname, '../package.json'), 'utf8')) as { scripts: Record<string, string> };

  /** What is wrong with the parts of the job that runs `command`: every part from 1 to the number the command names, each once. */
  function partProblems(yml: string, command: string): string[] {
    const jobs = yml.split(/^(?= {2}[\w-]+:\n)/m).filter((job) => job.includes(`      - run: ${command} `));
    if (jobs.length !== 1) return [`${jobs.length} jobs run ${command}, not one`];
    const of = /--shard=\$\{\{ matrix\.part \}\}\/(\d+)\n/.exec(jobs[0]!), parts = /^ {8}part: \[([\d, ]+)\]\n/m.exec(jobs[0]!);
    if (of === null || parts === null) return [`${command} is not run in parts`];
    const wanted = Array.from({ length: Number(of[1]) }, (_, i) => i + 1).join(', ');
    return parts[1] === wanted ? [] : [`${command} runs the parts ${parts[1]}, not ${wanted}`];
  }
  const SLOW = ['npm test --', 'npm run e2e:flows --'];

  it('`npm run check` is its gates and all the unit tests, and the gates are all there', () => {
    expect(scripts['check']).toBe('npm run check:gates && npm test -- --maxWorkers=2');
    expect(scripts['check:gates']!.split(' && ')).toEqual(['sync', 'scrub', 'globals', 'purity', 'lint:literals', 'typecheck', 'check:svelte'].map((name) => `npm run ${name}`));
  });

  it.each(SLOW)('`%s` is run in every one of its parts', (command) => {
    expect(partProblems(text, command)).toEqual([]);
  });

  it.each(SLOW)('`%s`: notices a part that is missing', (command) => {
    const mutated = text.replace(/^( {8}part: \[[\d, ]+), \d+\]/gm, '$1]');
    expect(mutated).not.toBe(text);
    expect(partProblems(mutated, command)).not.toEqual([]);
  });
});
