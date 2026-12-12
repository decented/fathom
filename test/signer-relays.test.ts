import { createHash } from 'node:crypto';
import { readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cspDirectivesFor, policyProblems } from '../scripts/csp.mjs';
import { INERT_REFERENCES, markedSignerRelays, namesProjectRunRelay, PROJECT_RUN_RELAY_HASHES, SIGNET_APP_ORIGIN, signerRelayProblems, SOURCE_LINK } from '../scripts/signer-relays-check.mjs';
import { normaliseSignerRelay, resolveSignerRelays, SHIPPED_SIGNER_RELAYS } from '../scripts/signer-relays.mjs';

// The signer relay build setting (spec 01 §2, 14 §10): unset is the shipped list, VITE_FATHOM_SIGNER_RELAYS is a private deployment's own, and a bad value fails the build.
// The tests on a real build output are test/signer-relays-build.

// The relay the project runs is held as a hash, so a test stands one in: a made-up host and its hash, given to the check in place of the shipped list.
const OWN = 'relay.project.example';
const OWN_HASHES = [createHash('sha256').update(OWN).digest('hex')];

describe('resolveSignerRelays', () => {
  it('is the shipped list when unset, empty or blank, and the shipped list names no relay the project runs', () => {
    for (const v of [undefined, '', '  ', ' \n ']) expect(resolveSignerRelays({ VITE_FATHOM_SIGNER_RELAYS: v })).toEqual(SHIPPED_SIGNER_RELAYS);
    expect(resolveSignerRelays({})).toEqual(['wss://relay.primal.net', 'wss://relay.damus.io']);
    for (const r of SHIPPED_SIGNER_RELAYS) expect(namesProjectRunRelay(r), r).toBe(false);
  });

  it('takes a comma- or space-separated list, in order, without repeats, lower-cased and without a trailing slash', () => {
    expect(resolveSignerRelays({ VITE_FATHOM_SIGNER_RELAYS: 'wss://One.example, wss://two.example:8443/ wss://one.example\nwss://three.example' })).toEqual(['wss://one.example', 'wss://two.example:8443', 'wss://three.example']);
  });

  it('may name a relay the project runs, which is how a private deployment keeps it', () => {
    expect(resolveSignerRelays({ VITE_FATHOM_SIGNER_RELAYS: `wss://${OWN}` })).toEqual([`wss://${OWN}`]);
  });

  it('fails the build when a value is set but names no relay: a bare comma, or only separators', () => {
    for (const v of [',', ' , ,', ',,,\n']) expect(() => resolveSignerRelays({ VITE_FATHOM_SIGNER_RELAYS: v }), JSON.stringify(v)).toThrow(/names no relay/);
  });

  it.each([
    ['another scheme', 'https://relay.example'],
    ['a plain websocket', 'ws://relay.example'],
    ['no scheme', 'relay.example'],
    ['a path', 'wss://relay.example/nostr'],
    ['a query', 'wss://relay.example/?a=1'],
    ['credentials', 'wss://user:pw@relay.example'],
    ['a wildcard', 'wss://*.example'],
    ['one bad entry among good ones', 'wss://good.example, wss:'],
  ])('fails the build on %s', (_name, value) => {
    expect(() => resolveSignerRelays({ VITE_FATHOM_SIGNER_RELAYS: value })).toThrow(/VITE_FATHOM_SIGNER_RELAYS/);
  });

  it('keeps a port and rejects a bare host', () => {
    expect(normaliseSignerRelay('wss://relay.example:8443')).toBe('wss://relay.example:8443');
    expect(() => normaliseSignerRelay('wss://')).toThrow();
  });
});

describe('the content security policy follows the list', () => {
  const page = (relays: readonly string[]): string => `<meta http-equiv="content-security-policy" content="${Object.entries(cspDirectivesFor(relays)).map(([k, v]) => `${k} ${v.map((x) => (['self', 'none', 'unsafe-inline'].includes(x) ? `'${x}'` : x)).join(' ')}`).join('; ')}">`;
  it('accepts a page made for the list it is checked against, and refuses a page made for another', () => {
    const own = ['wss://one.example', 'wss://two.example'];
    expect(policyProblems(page(own), own)).toEqual([]);
    expect(policyProblems(page(own), SHIPPED_SIGNER_RELAYS).join(' | ')).toContain('connect-src');
    expect(policyProblems(page(SHIPPED_SIGNER_RELAYS), own).join(' | ')).toContain('connect-src');
  });
});

describe('signerRelayProblems, on a fabricated build', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
  const build = (relays: readonly string[], extraJs = ''): string => {
    const dir = mkdtempSync(join(tmpdir(), 'fathom-relays-')); dirs.push(dir);
    mkdirSync(join(dir, '_app'));
    writeFileSync(join(dir, '200.html'), `<meta http-equiv="content-security-policy" content="connect-src 'self' ${relays.join(' ')}">`);
    writeFileSync(join(dir, '_app/a.js'), `const r=${JSON.stringify(relays)};${extraJs}`);
    return dir;
  };
  const SUGGESTED = ['wss://suggested.example'];
  const MEDIA = ['https://media.example'];

  it('accepts upstream font licence bytes only at their licence paths', () => {
    const dir = build(['wss://one.example']);
    mkdirSync(join(dir, 'fonts'));
    for (const family of ['AtkinsonHyperlegibleNext', 'BricolageGrotesque']) {
      const path = `fonts/OFL-${family}.txt`;
      const licence = readFileSync(join('static', path));
      writeFileSync(join(dir, path), licence);
      expect(signerRelayProblems(dir, ['wss://one.example'], SUGGESTED)).toEqual([]);
      writeFileSync(join(dir, path), Buffer.concat([licence, Buffer.from(' ')]));
      expect(signerRelayProblems(dir, ['wss://one.example'], SUGGESTED).join('|')).toContain('differs from the original');
      writeFileSync(join(dir, path), licence);
    }
    writeFileSync(join(dir, '_app/font.js'), 'fetch("https://openfontlicense.org")');
    expect(signerRelayProblems(dir, ['wss://one.example'], SUGGESTED).join('|')).toContain('_app/font.js names https://openfontlicense.org');
  });

  it('passes a build that names its own relays and the suggested ones', () => {
    expect(signerRelayProblems(build(['wss://one.example'], 'x("wss://suggested.example")'), ['wss://one.example'], SUGGESTED, 'web', MEDIA)).toEqual([]);
  });
  it('fails a build that names a relay of the other list', () => {
    expect(signerRelayProblems(build(['wss://one.example'], 'x("wss://other.example")'), ['wss://one.example'], SUGGESTED).join('|')).toContain('wss://other.example');
  });
  it('fails a build made for another list than the one it is checked against', () => {
    const problems = signerRelayProblems(build(['wss://one.example']), ['wss://two.example'], SUGGESTED).join('|');
    expect(problems).toContain("policy does not allow wss://two.example");
    expect(problems).toContain('the code does not name wss://two.example');
  });
  it('fails a build that names an address nothing of Fathom\'s put there: an SDK default relay, server or app address', () => {
    for (const stray of ['wss://nos.lol', 'ws://insecure.example', 'http://insecure.example', 'https://verify.signet.forgesworn.dev', 'https://mysignet.app']) {
      expect(signerRelayProblems(build(['wss://one.example'], `x("${stray}")`), ['wss://one.example'], SUGGESTED, 'web', MEDIA).join('|'), stray).toContain(stray);
    }
  });
  it('lets through the suggested media servers, the inert documentation links, and the link to My Signet in the Android build alone', () => {
    const js = `x("${MEDIA[0]}");x("${INERT_REFERENCES[0]}");x("${SIGNET_APP_ORIGIN}/?nostrconnect=")`;
    expect(signerRelayProblems(build(['wss://one.example'], js), ['wss://one.example'], SUGGESTED, 'android', MEDIA)).toEqual([]);
    for (const target of ['web', 'desktop'] as const) expect(signerRelayProblems(build(['wss://one.example'], js), ['wss://one.example'], SUGGESTED, target, MEDIA).join('|')).toContain(SIGNET_APP_ORIGIN);
  });
  it('lets every build hold the link to the source that About shows exactly as written, and refuses every other address on that host', () => {
    const problems = (js: string, target: 'web' | 'android' | 'desktop' = 'web'): string => signerRelayProblems(build(['wss://one.example'], js), ['wss://one.example'], SUGGESTED, target, MEDIA).join('|');
    for (const target of ['web', 'android', 'desktop'] as const) expect(problems(`x("${SOURCE_LINK}")`, target)).toBe('');
    // It is allowed only as the whole of a quoted string: the same quote, a single quote or a backtick, before and after it.
    for (const quote of ['"', "'", '`']) expect(problems(`x=1;y=${quote}${SOURCE_LINK}${quote};z=2`), quote).toBe('');
    // Recheck m1: nothing else follows or precedes it. Several of these are read as one address by a URL parser, which drops a tab or a newline and resolves `/../`.
    const NOT_THE_LINK = "not the link to Fathom's source";
    for (const [label, js] of [
      ['a tab then a path', `x("${SOURCE_LINK}\t/../../evil")`],
      ['a newline then a path', `x("${SOURCE_LINK}\n/../../evil")`],
      ['a carriage return', `x("${SOURCE_LINK}\r/../../evil")`],
      ['a closing bracket then a path', `x("${SOURCE_LINK})/../../evil")`],
      ['a greater-than then a path', `x("${SOURCE_LINK}>/../../evil")`],
      ['a single quote inside a double-quoted string', `x("${SOURCE_LINK}'/../../evil")`],
      ['a double quote inside a single-quoted string', `x('${SOURCE_LINK}"/../../evil')`],
      ['a space then a path', `x("${SOURCE_LINK} /../../evil")`],
      ['a closing brace then a path', `x("${SOURCE_LINK}}/../../evil")`],
      ['a space after it, quoted before', `x("${SOURCE_LINK} ")`],
      ['a space before it', `x(" ${SOURCE_LINK}")`],
      ['no quote before it', `x=${SOURCE_LINK};`],
      ['a quote only before it', `x("${SOURCE_LINK}`],
      ['the end of the text', `x="${SOURCE_LINK}`],
      ['a bracket before and after', `x(<${SOURCE_LINK}>)`],
      ['a quote of another kind either side', `x("${SOURCE_LINK}')`],
    ] as const) expect(problems(js), label).toContain(NOT_THE_LINK);
    // Anything longer, or only starting the same way, or the origin alone, or another case of the link.
    const origin = new URL(SOURCE_LINK).origin;
    const refused = ['/issues', '/', '/../x', '/%2e%2e/x', '/%2E%2E/x', '\\x', '?x', '#x', ':x', '@x', '.git', '-fork', 'x', '/x/y', ';x'].map((tail) => `${SOURCE_LINK}${tail}`);
    refused.push(`${origin}/someone/else`, `${origin}/decented`, origin, `${origin}/decented/Fathom`, SOURCE_LINK.toUpperCase(), `${origin.toUpperCase()}/decented/fathom/..`, `${origin}:443/decented/fathom`, `${origin}./decented/fathom`);
    for (const other of refused) expect(problems(`x("${other}")`), other).toMatch(/not the link to Fathom's source|user information|not a signer relay/);
    // The origin in any case is the same origin: the link itself is only exact.
    expect(problems(`x("${origin.toUpperCase()}/x")`)).toContain("not the link to Fathom's source");
    expect(problems('x("https://raw.githubusercontent.com/x")')).toContain('raw.githubusercontent.com');
    // The refusal does not depend on what follows later in the file.
    expect(problems(`x("${SOURCE_LINK}/issues");x("${SOURCE_LINK}")`)).toContain("not the link to Fathom's source");
  });
  it('reads the licence texts the package carries as documents, not as code: their web addresses are not contacts, but the relay the project runs and the link to My Signet are still refused in them', () => {
    const withNotices = (text: string): string => { const dir = build(['wss://one.example']); writeFileSync(join(dir, 'third-party-notices.txt'), text); writeFileSync(join(dir, 'LICENSE'), 'MIT'); return dir; };
    expect(signerRelayProblems(withNotices('See http://www.apache.org/licenses/LICENSE-2.0 and https://github.com/paulmillr/noble'), ['wss://one.example'], SUGGESTED, 'web', MEDIA, OWN_HASHES)).toEqual([]);
    expect(signerRelayProblems(withNotices(`see ${OWN}`), ['wss://one.example'], SUGGESTED, 'web', MEDIA, OWN_HASHES).join('|')).toContain('third-party-notices.txt names a relay the project runs');
    expect(signerRelayProblems(withNotices(`see ${SIGNET_APP_ORIGIN}`), ['wss://one.example'], SUGGESTED, 'web', MEDIA, OWN_HASHES).join('|')).toContain(SIGNET_APP_ORIGIN);
    // The same address in code is still a finding.
    expect(signerRelayProblems(build(['wss://one.example'], 'x("http://www.apache.org/licenses/LICENSE-2.0")'), ['wss://one.example'], SUGGESTED, 'web', MEDIA).join('|')).toContain('www.apache.org');
  });
  // Review 1.4: evasions that were not caught. The scheme is read in any case (browsers do), and an address followed by `@` is user information: the host that is contacted comes after it.
  it('fails an address whose scheme is in upper case, and one that hides its host behind user information', () => {
    const one = ['wss://one.example'];
    const problemsFor = (js: string): string => signerRelayProblems(build(one, js), one, SUGGESTED, 'web', MEDIA).join('|');
    expect(problemsFor('x("HTTPS://evil.example/x")')).toContain('evil.example');
    expect(problemsFor('x("Wss://evil.example")')).toContain('evil.example');
    expect(problemsFor('x("https://svelte.dev@evil.example/p")')).toContain('user information');
    expect(problemsFor('x("wss://one.example@evil.example")')).toContain('user information');
    expect(problemsFor('x("https://user:pw@media.example")')).toContain('user information');
    // The allowed ones still pass, in any case of scheme and host, and an `@` that is not right after an address is not user information.
    expect(problemsFor('x("https://svelte.dev/docs");x("HTTPS://SVELTE.DEV/x");x("wss://suggested.example");x("WSS://One.Example");x("https://media.example/blob")')).toBe('');
    expect(problemsFor('x("https://svelte.dev as me@example.com")')).toBe('');
  });
  // Recheck m2: user information can hide behind a character that is not part of the address, and a URL parser still reads the host after the `@`.
  it('fails an `@` anywhere between an address and the next `/`, `?`, `#`, backslash, white space, quote, backtick or angle bracket', () => {
    const one = ['wss://one.example'];
    const problemsFor = (js: string): string => signerRelayProblems(build(one, js), one, SUGGESTED, 'web', MEDIA).join('|');
    for (const input of ['https://svelte.dev!@evil.example/p', 'https://svelte.dev$@evil.example/p', 'https://svelte.dev%20@evil.example/p', 'wss://one.example;@evil.example', 'https://media.example,a@evil.example', 'https://media.example:80!@evil.example']) {
      expect(problemsFor(`x("${input}")`), input).toContain('user information');
    }
    // An `@` after the path, query, fragment, a space, a quote or a bracket is not user information.
    for (const input of ['https://svelte.dev/path@x', 'https://svelte.dev?a=b@x', 'https://svelte.dev#a@x', 'https://svelte.dev\\a@x']) {
      const found = problemsFor(`x("${input}")`);
      expect(found, input).not.toContain('user information');
    }
    expect(problemsFor('x("https://svelte.dev/path@x")')).toBe('');
    expect(problemsFor('x("https://svelte.dev"+"a@x");y="https://svelte.dev" + a@b')).toBe('');
    expect(problemsFor('x("https://svelte.dev<a@b>")')).toBe('');
  });

  // Recheck m3: the same text written with escaped slashes or percent-encoded characters, as a JSON data blob or a pre-encoded parameter can carry it.
  it('reads an address and a hashed host also with `\\/` and printable `%xx` decoded, and reports a problem once', () => {
    const one = ['wss://one.example'];
    const problemsFor = (js: string): string[] => signerRelayProblems(build(one, js), one, SUGGESTED, 'web', MEDIA, OWN_HASHES);
    expect(problemsFor('x("https:\\/\\/evil.example")').join('|')).toContain('evil.example');
    expect(problemsFor('x("relay=wss%3A%2F%2Fevil.example")').join('|')).toContain('wss://evil.example');
    expect(problemsFor('x("relay=wss%3a%2f%2fevil.example")').join('|')).toContain('wss://evil.example');
    // The hashed host, encoded: the first needs the decoded copy because the `2F` would stick to its first label.
    const NAMED = 'names a relay the project runs (held as a hash), which this build did not ask for';
    expect(problemsFor(`x("wss%3A%2F%2F${OWN}")`)).toContain(`_app/a.js ${NAMED}`);
    expect(problemsFor('x("relay%2eproject%2eexample")')).toContain(`_app/a.js ${NAMED}`);
    expect(problemsFor('x("relay%2Eproject%2Eexample")')).toContain(`_app/a.js ${NAMED}`);
    expect(problemsFor('x("https:\\/\\/relay.project.example")').join('|')).toContain(NAMED);
    // A decoded `@` is user information, too.
    expect(problemsFor('x("https%3A%2F%2Fsvelte.dev%40evil.example")').join('|')).toContain('user information');
    // A problem found in both copies is reported once; one found only when decoded is reported as it reads decoded.
    expect(problemsFor('x("https://evil.example");y("https:\\/\\/evil.example")')).toEqual(['_app/a.js names https://evil.example, which is not a signer relay of this build, a suggested server, an inert reference or (in the Android build only) the link to My Signet']);
    // A character that does not print (a line feed, a NUL) is left as it was, and an ordinary build text passes.
    expect(problemsFor('x("relay%0aproject.example");y("https%3A%2F%2Fsvelte.dev%2Fdocs%20x");z("%zz%2")')).toEqual([]);
    // An allowed address written with escaped slashes is still allowed.
    expect(problemsFor('x("https:\\/\\/svelte.dev");y("wss%3A%2F%2Fone.example")')).toEqual([]);
  });
  it('fails a build that names the relay the project runs unless its list asked for it, with or without a scheme, as a subdomain, in a document file, and never prints the host', () => {
    const one = ['wss://one.example'];
    const problemsFor = (js: string, relays: readonly string[] = one): string[] => signerRelayProblems(build(relays, js), relays, SUGGESTED, 'web', MEDIA, OWN_HASHES);
    const NAMED = 'names a relay the project runs (held as a hash), which this build did not ask for';
    // found in code, bare and with a scheme (the scheme's own message does not print the host either), in any case
    expect(problemsFor(`x("${OWN}")`)).toEqual([`_app/a.js ${NAMED}`]);
    expect(problemsFor(`x("wss://${OWN}")`).join('|')).toContain(NAMED);
    expect(problemsFor(`x("${OWN.toUpperCase()}")`).join('|')).toContain(NAMED);
    for (const text of problemsFor(`x("wss://${OWN}")`)) expect(text.toLowerCase()).not.toContain(OWN);
    // found as a subdomain, and with a port
    expect(problemsFor(`x("deeper.${OWN}")`).join('|')).toContain(NAMED);
    expect(problemsFor(`x("wss://${OWN}:8443/x")`).join('|')).toContain(NAMED);
    // found in a document file
    const dir = build(one);
    writeFileSync(join(dir, 'LICENSE'), `MIT, see ${OWN}`);
    expect(signerRelayProblems(dir, one, SUGGESTED, 'web', MEDIA, OWN_HASHES)).toEqual([`LICENSE ${NAMED}`]);
    // allowed when the build's own list asks for it (and for no other host of the same family)
    expect(problemsFor(`x("${OWN}")`, [`wss://${OWN}`])).toEqual([]);
    expect(problemsFor(`x("${OWN}")`, [`wss://${OWN.toUpperCase()}`])).toEqual([]);
    expect(problemsFor(`x("${OWN}")`, [`wss://other.${OWN}`]).join('|')).toContain(NAMED);
    // not found when absent, or when the word only looks like it (another host, a parent domain alone)
    expect(problemsFor('x("project.example");x("relay.example");x("xrelay.project.example")')).toEqual([]);
    expect(problemsFor('x("wss://other.example")')).toEqual(['_app/a.js names wss://other.example, which is not a signer relay of this build, a suggested server, an inert reference or (in the Android build only) the link to My Signet']);
  });

  it('holds the project\'s relays as hashes only: a non-empty list of 64 hex characters, found by name and by hash alike', () => {
    expect(PROJECT_RUN_RELAY_HASHES.length).toBeGreaterThan(0);
    for (const h of PROJECT_RUN_RELAY_HASHES) expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(namesProjectRunRelay(`see ${OWN} here`, OWN_HASHES)).toBe(true);
    expect(namesProjectRunRelay(`wss://RELAY.Project.Example/x`, OWN_HASHES)).toBe(true);
    expect(namesProjectRunRelay('see project.example and relay.example', OWN_HASHES)).toBe(false);
    expect(namesProjectRunRelay(`see ${OWN}`)).toBe(false);
  });
});

describe('markedSignerRelays', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'signer-marker-'));
  afterEach(() => rmSync(join(tmp, '.fathom-build.json'), { force: true }));
  it('reads the list the build was made with from its marker, and refuses a build without one', () => {
    expect(() => markedSignerRelays(tmp)).toThrow(/marker/);
    writeFileSync(join(tmp, '.fathom-build.json'), JSON.stringify({ target: 'web', testSigner: false, signerRelays: ['wss://a.example', 'wss://b.example'] }));
    expect(markedSignerRelays(tmp)).toEqual(['wss://a.example', 'wss://b.example']);
    writeFileSync(join(tmp, '.fathom-build.json'), JSON.stringify({ target: 'web', testSigner: false }));
    expect(() => markedSignerRelays(tmp)).toThrow(/signer relays/);
  });
});
