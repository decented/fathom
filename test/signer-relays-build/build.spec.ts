import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { policyOf, policyProblems, PROOF_ORIGINS } from '../../scripts/csp.mjs';
import { markedSignerRelays, namesProjectRunRelay, SUGGESTED_RELAYS, signerRelayProblems } from '../../scripts/signer-relays-check.mjs';
import { SHIPPED_SIGNER_RELAYS } from '../../scripts/signer-relays.mjs';

// The signer relay build setting and the Android-only same-phone link, on the built output (spec 01 §2, 14 §10, 16 §27 "Signer relays"): a shipped build carries the shipped list and no trace of a relay the project runs;
// a build with its own list carries exactly that list, in its policy and in its code, and none of the shipped signer relays that the app does not also suggest to a family. Real builds, each in its own directory.
const ROOT = resolve(import.meta.dirname, '../..');
const PRIVATE = ['wss://relay.private-one.example', 'wss://relay.private-two.example:8443'];
// The relay the project runs is held as a hash; a build here stands in a made-up host and its hash for it.
const own = 'relay.project.example';
const ownHashes = [createHash('sha256').update(own).digest('hex')];
const dirs = { shipped: 'build-relays-shipped', private: 'build-relays-private', project: 'build-relays-project' };

function build(dir: string, relays: string | undefined, target: 'web' | 'android' | 'desktop' = 'web'): string {
  const env: Record<string, string> = { ...(process.env as Record<string, string>), FATHOM_BUILD_DIR: dir, VITE_FATHOM_TARGET: target, NODE_ENV: 'production' };
  delete env['VITE_FATHOM_SIGNER_RELAYS'];
  delete env['VITE_FATHOM_TEST_SIGNER'];
  if (relays !== undefined) env['VITE_FATHOM_SIGNER_RELAYS'] = relays;
  rmSync(join(ROOT, dir), { recursive: true, force: true });
  execFileSync('node', ['node_modules/vite/bin/vite.js', 'build'], { cwd: ROOT, env, stdio: 'pipe' });
  return join(ROOT, dir);
}

function everyFileText(dir: string): string {
  let out = '';
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    out += statSync(p).isDirectory() ? everyFileText(p) : readFileSync(p, 'latin1');
  }
  return out;
}

function filesWithText(dir: string, pattern: RegExp, sub = ''): string[] {
  return readdirSync(join(dir, sub)).flatMap((name) => {
    const rel = join(sub, name);
    return statSync(join(dir, rel)).isDirectory() ? filesWithText(dir, pattern, rel) : pattern.test(readFileSync(join(dir, rel), 'latin1')) ? [rel] : [];
  });
}

afterAll(() => { for (const d of Object.values(dirs)) { rmSync(join(ROOT, d), { recursive: true, force: true }); rmSync(join(ROOT, `.svelte-kit-${d}`), { recursive: true, force: true }); } });

describe('a build with the shipped list', () => {
  it.each(['web', 'android', 'desktop'] as const)('%s: carries the shipped relays in its policy and code, and no trace of a relay the project runs', (target) => {
    const dir = build(dirs.shipped, undefined, target);
    expect(policyOf(readFileSync(join(dir, '200.html'), 'utf8'))?.['connect-src']).toEqual(["'self'", ...SHIPPED_SIGNER_RELAYS, ...PROOF_ORIGINS]);
    expect(policyProblems(readFileSync(join(dir, '200.html'), 'utf8'), SHIPPED_SIGNER_RELAYS)).toEqual([]);
    expect(signerRelayProblems(dir, SHIPPED_SIGNER_RELAYS, SUGGESTED_RELAYS, target)).toEqual([]);
    expect(markedSignerRelays(dir)).toEqual(SHIPPED_SIGNER_RELAYS);
    const all = everyFileText(dir);
    expect(namesProjectRunRelay(all), 'a relay the project runs in the shipped build').toBe(false);
    // Spec 01 §2, 14 §10: the same-phone link ("Open with Signet") is Android's only, so no other build contains the address `mysignet.app` at all. The signet-login library's own default for it,
    // its age-verification server and relay are not in any build: vite.config.ts points the import at the one module Fathom uses.
    for (const gone of ['verify.signet.forgesworn.dev', 'nos.lol']) expect(all, `${gone} in the ${target} build`).not.toContain(gone);
    if (target === 'android') expect(all, 'the android build holds the link').toContain('https://mysignet.app');
    else expect(filesWithText(dir, /mysignet\.app/), `files naming mysignet.app in the ${target} build`).toEqual([]);
  });
});

describe('a build with its own list', () => {
  it('carries exactly that list, in the policy and the code, and none of the shipped relays', () => {
    const dir = build(dirs.private, PRIVATE.join(', '));
    expect(policyOf(readFileSync(join(dir, '200.html'), 'utf8'))?.['connect-src']).toEqual(["'self'", ...PRIVATE, ...PROOF_ORIGINS]);
    expect(policyProblems(readFileSync(join(dir, '200.html'), 'utf8'), PRIVATE)).toEqual([]);
    expect(policyProblems(readFileSync(join(dir, '200.html'), 'utf8'), SHIPPED_SIGNER_RELAYS).join('|')).toContain('connect-src');
    expect(signerRelayProblems(dir, PRIVATE)).toEqual([]);
    expect(markedSignerRelays(dir)).toEqual(PRIVATE);
    const all = everyFileText(dir);
    for (const r of PRIVATE) expect(all).toContain(r);
    // None of the shipped signer relays, except one the app also pre-fills for a family (relay.primal.net is both): that one is in the code as a suggestion, and the page's policy (above) does not allow it.
    const shippedOnly = SHIPPED_SIGNER_RELAYS.filter((r) => !SUGGESTED_RELAYS.includes(r));
    expect(shippedOnly, 'the shipped list has a relay that is not also suggested, so this checks something').not.toEqual([]);
    for (const r of shippedOnly) expect(all, r).not.toContain(r.replace('wss://', ''));
    for (const r of SHIPPED_SIGNER_RELAYS) expect(policyOf(readFileSync(join(dir, '200.html'), 'utf8'))?.['connect-src'], r).not.toContain(r);
  });

  it('can name the relay the project runs, which is how the family keeps it', () => {
    const dir = build(dirs.project, `wss://${own}, wss://relay.private-two.example`);
    expect(signerRelayProblems(dir, [`wss://${own}`, 'wss://relay.private-two.example'], SUGGESTED_RELAYS, 'web', undefined, ownHashes)).toEqual([]);
    expect(policyOf(readFileSync(join(dir, '200.html'), 'utf8'))?.['connect-src']).toContain(`wss://${own}`);
    expect(signerRelayProblems(dir, SHIPPED_SIGNER_RELAYS, SUGGESTED_RELAYS, 'web', undefined, ownHashes).join('|')).toContain('names a relay the project runs');
  });

  it('fails the build on a malformed list', () => {
    expect(() => build(dirs.private, 'https://not-a-relay.example')).toThrow(/VITE_FATHOM_SIGNER_RELAYS: "https:\/\/not-a-relay.example" must start with wss/);
    expect(() => build(dirs.private, ',')).toThrow(/VITE_FATHOM_SIGNER_RELAYS: "," names no relay/);
  });
});
