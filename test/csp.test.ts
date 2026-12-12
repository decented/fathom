import { readFileSync, readdirSync } from 'node:fs';
import { cameraPolicy } from './camera/policy.mjs';
import { describe, expect, it } from 'vitest';
import { CSP_DIRECTIVES, policyOf, policyProblems, PROOF_ORIGINS, SIGNER_RELAYS } from '../scripts/csp.mjs';
import { resolveSignerRelays } from '../scripts/signer-relays.mjs';

// The content security policy (spec 14 §2, M2 final review F5): scripts only from this origin, connections only to this origin, signer relays and proof origins.
const page = (policy: string): string => `<head><meta http-equiv="content-security-policy" content="${policy}"></head>`;
const SHIPPED = `default-src 'self'; worker-src 'self'; connect-src 'self' wss://relay.primal.net wss://relay.damus.io ${PROOF_ORIGINS.join(' ')}; font-src 'self'; img-src 'self' blob: data:; manifest-src 'self'; media-src 'self' blob:; object-src 'none'; script-src 'self' 'sha256-abc='; style-src 'self'; style-src-attr 'unsafe-inline'; base-uri 'self'; form-action 'self'`;

describe('the content security policy', () => {
  it('takes its connections from the build\'s signer relays (the shipped file, or the private list in the environment), not from a second list', () => {
    expect(SIGNER_RELAYS).toEqual(resolveSignerRelays(process.env));
    expect(CSP_DIRECTIVES['connect-src']).toEqual(['self', ...SIGNER_RELAYS, ...PROOF_ORIGINS]);
  });

  it('keeps every camera fixture local by default and checks the same policy as the app when built', () => {
    const fixtures = readdirSync('test', { withFileTypes: true }).filter(dir => dir.isDirectory() && /^camera(?:-|$)/.test(dir.name));
    expect(fixtures.length).toBeGreaterThan(0);
    for (const fixture of fixtures) {
      const html = readFileSync('test/' + fixture.name + '/index.html', 'utf8');
      expect(policyOf(html)?.['connect-src'], fixture.name).toEqual(["'self'"]);
      expect(policyProblems(cameraPolicy().transformIndexHtml(html)), fixture.name).toEqual([]);
    }
  });

  it('has no unsafe-eval and no unsafe-inline for scripts', () => {
    expect(JSON.stringify(CSP_DIRECTIVES)).not.toContain('unsafe-eval');
    expect(CSP_DIRECTIVES['script-src']).toEqual(['self']);
  });

  it('accepts the policy Kit writes, with its hash for the inline script', () => {
    expect(policyProblems(page(SHIPPED))).toEqual([]);
    expect(policyOf(page(SHIPPED))?.['script-src']).toEqual(["'self'", "'sha256-abc='"]);
  });

  it.each([
    ['no policy at all', '<head></head>', 'no content-security-policy meta tag'],
    ['unsafe-eval', page(SHIPPED.replace("script-src 'self'", "script-src 'self' 'unsafe-eval'")), 'unsafe-eval'],
    ['unsafe-inline scripts', page(SHIPPED.replace("script-src 'self'", "script-src 'self' 'unsafe-inline'")), 'script-src'],
    ['another origin to connect to', page(SHIPPED.replace('wss://relay.primal.net', 'wss://relay.primal.net wss://evil.example')), 'connect-src'],
    ['every websocket', page(SHIPPED.replace('wss://relay.primal.net', 'wss:')), 'connect-src'],
    ['a missing directive', page(SHIPPED.replace("object-src 'none'; ", '')), 'object-src is missing'],
  ])('refuses %s', (_name, html, why) => {
    expect(policyProblems(html).join(' | ')).toContain(why);
  });
});
