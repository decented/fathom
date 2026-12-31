import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { checkBundle, checkInitialChunks, checkNoPeerConnection, checkAndroidCode, checkTargetCode, ANDROID_MARKERS, DESKTOP_MARKERS, initialChunks, LAZY_MARKERS, MARKERS } from '../scripts/check-bundle.mjs';

// The production-bundle check (plan decision 14): fails a normal build that holds any fake-signer marker, and in --expect mode fails a test build that lacks them.
const dirs: string[] = [];
function build(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'fathom-bundle-'));
  dirs.push(dir);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('checkBundle', () => {
  it('passes a build with no marker and names the file when one is found, nested or not', () => {
    expect(checkBundle(build({ '_app/immutable/app.js': 'console.log(1)' }), false).ok).toBe(true);
    for (const marker of MARKERS) {
      const r = checkBundle(build({ 'a.js': 'x', '_app/immutable/chunks/fake.js': `const a="${marker}";` }), false);
      expect(r.ok, marker).toBe(false);
      expect(r.message).toContain('_app/immutable/chunks/fake.js');
    }
  });

  it('in expect mode needs every marker, so a check that looks in the wrong place cannot pass', () => {
    expect(checkBundle(build({ 'a.js': MARKERS.map((m) => `"${m}"`).join(';') }), true).ok).toBe(true);
    expect(checkBundle(build({ 'a.js': `"${MARKERS[0]}"` }), true).ok).toBe(false);
    expect(checkBundle(join(tmpdir(), 'fathom-no-such-build'), false).ok).toBe(false);
  });
});

// Plan Task 20: the export, restore and re-key code stays out of the first page.
const html = (...chunks: string[]): string =>
  `<html><head>${chunks.map((c) => `<link href="/_app/immutable/${c}" rel="modulepreload">`).join('')}</head><body><script>Promise.all([import("/_app/immutable/entry/start.js"),import("/_app/immutable/entry/app.js")])</script></body></html>`;
const lazy = LAZY_MARKERS.map((m) => `"${m}"`).join(';');

describe('checkInitialChunks', () => {
  it('reads the first page\'s chunks from index.html', () => {
    expect(initialChunks(build({ 'index.html': html('chunks/a.js', 'chunks/b.js') }))).toEqual(['_app/immutable/chunks/a.js', '_app/immutable/chunks/b.js', '_app/immutable/entry/start.js', '_app/immutable/entry/app.js']);
  });

  it('passes when the lazy code is only in a chunk the first page does not load', () => {
    const dir = build({ 'index.html': html('chunks/a.js'), '_app/immutable/chunks/a.js': 'x', '_app/immutable/chunks/lazy.js': lazy, '_app/immutable/entry/start.js': 'x', '_app/immutable/entry/app.js': 'x' });
    expect(checkInitialChunks(dir).ok).toBe(true);
  });

  it('fails when a first-page chunk holds any of it', () => {
    const dir = build({ 'index.html': html('chunks/a.js'), '_app/immutable/chunks/a.js': `"${LAZY_MARKERS[0]}"`, '_app/immutable/entry/start.js': 'x', '_app/immutable/entry/app.js': 'x', '_app/immutable/chunks/lazy.js': lazy });
    const r = checkInitialChunks(dir);
    expect(r.ok).toBe(false);
    expect(r.message).toContain('chunks/a.js');
  });

  it('fails when the markers are nowhere in the build, so a renamed message cannot make it pass', () => {
    const dir = build({ 'index.html': html('chunks/a.js'), '_app/immutable/chunks/a.js': 'x', '_app/immutable/entry/start.js': 'x', '_app/immutable/entry/app.js': 'x' });
    expect(checkInitialChunks(dir).ok).toBe(false);
  });
});

// A marker whose last use has gone fails every build as "not in the build at all", so it is caught here, without one.
describe('the lazy-code markers', () => {
  /** The markers a dependency holds, and the file of it that does. */
  const DEPENDENCY: Record<string, string> = { 'keystore-kit-encryption-key': 'keystore-kit/dist/keystore.js' };
  const root = fileURLToPath(new URL('..', import.meta.url));
  /** The build writes a list of strings with backticks and no spaces. */
  const asBuilt = (text: string): string => text.replace(/,\s+/g, ',').replace(/['"]/g, '`');
  it('each still occur in the source, or in the dependency named for it', () => {
    const sources: string[] = [];
    const walk = (dir: string): void => {
      for (const each of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, each.name);
        if (each.isDirectory()) walk(path);
        else if (/\.(ts|svelte)$/.test(each.name) && !/\.test\.ts$/.test(each.name)) sources.push(readFileSync(path, 'utf8'));
      }
    };
    walk(join(root, 'src'));
    sources.push(readFileSync(join(root, 'messages/en-GB.json'), 'utf8'));
    const built = sources.map(asBuilt);
    const gone = LAZY_MARKERS.filter((marker) => {
      const file = DEPENDENCY[marker];
      if (file !== undefined) return !readFileSync(join(root, 'node_modules', file), 'utf8').includes(marker);
      return !(marker.includes('`') ? built : sources).some((text) => text.includes(marker));
    });
    expect(gone).toEqual([]);
  });
});

describe('checkTargetCode', () => {
  it('recognises the actual desktop backup instructions even after wording changes', async () => {
    const { readFileSync } = await import('node:fs');
    const catalogue = JSON.parse(readFileSync(new URL('../messages/en-GB.json', import.meta.url), 'utf8'));
    const help = catalogue['backup.auto.help'];
    expect(help).toBeTypeOf('string');
    const dir = build({ '_app/immutable/backup.js': JSON.stringify(help) });
    expect(checkTargetCode(dir, 'web').ok).toBe(false);
    expect(checkTargetCode(dir, 'android').ok).toBe(false);
  });


  it('fails a web or Android build holding desktop vault code, and a desktop build without it', () => {
    const clean = build({ '_app/immutable/a.js': 'export const x = 1;' });
    const desktop = build({ '_app/immutable/a.js': DESKTOP_MARKERS.join(' ') });
    expect(checkTargetCode(clean, 'web').ok).toBe(true);
    expect(checkTargetCode(clean, 'android').ok).toBe(true);
    expect(checkTargetCode(desktop, 'web')).toMatchObject({ ok: false, message: expect.stringContaining('DESKTOP VAULT CODE IN THE WEB BUILD') });
    expect(checkTargetCode(desktop, 'android').ok).toBe(false);
    expect(checkTargetCode(desktop, 'desktop').ok).toBe(true);
    expect(checkTargetCode(clean, 'desktop').ok).toBe(false);
  });
});

describe('checkAndroidCode', () => {
  it('fails a web or desktop build holding the Android screen plugin, and an Android build without it', () => {
    const clean = build({ '_app/immutable/a.js': 'export const x = 1;' });
    const android = build({ '_app/immutable/a.js': ANDROID_MARKERS.join(' ') });
    expect(ANDROID_MARKERS).toContain('FathomScreen');
    expect(ANDROID_MARKERS).toContain('FathomBack');
    expect(checkAndroidCode(clean, 'web').ok).toBe(true);
    expect(checkAndroidCode(clean, 'desktop').ok).toBe(true);
    expect(checkAndroidCode(android, 'web')).toMatchObject({ ok: false, message: expect.stringContaining('ANDROID SCREEN CODE IN THE WEB BUILD') });
    expect(checkAndroidCode(android, 'desktop').ok).toBe(false);
    expect(checkAndroidCode(android, 'android').ok).toBe(true);
    expect(checkAndroidCode(clean, 'android').ok).toBe(false);
  });
});

// 14 §10 and 16 §27 "Contacts": the contact test cannot start a WebRTC connection in its browser, so the build is checked instead: no JavaScript file of it may hold the peer-connection API (a STUN or ICE exchange would
// reach a server no proxy and no policy of the page can stop).
describe('no peer connection in the build', () => {
  it('passes a build whose JavaScript never names RTCPeerConnection', () => {
    expect(checkNoPeerConnection(build({ 'a.js': 'fetch("/x")', 'index.html': '<p>RTCPeerConnection</p>' }))).toMatchObject({ ok: true });
  });
  it('fails a build that names it, in any chunk, the prefixed spelling included, saying which file', () => {
    for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'mozRTCPeerConnection']) {
      const result = checkNoPeerConnection(build({ '_app/immutable/chunks/x.js': `new ${name}({iceServers:[]})`, 'fine.js': 'x' }));
      expect(result.ok, name).toBe(false);
      expect(result.message, name).toContain('_app/immutable/chunks/x.js');
    }
  });
  it('fails when there is no build to read, rather than passing on nothing', () => {
    expect(checkNoPeerConnection(join(tmpdir(), 'fathom-no-such-build'))).toMatchObject({ ok: false });
  });
});

// Review R10-05: the Join diagnostics are recorded in the marker and refused outside a test build.
describe('Join diagnostics in a build', () => {
  it('passes a build with them off or unrecorded, and fails one with them on unless FATHOM_TEST_BUILD is exactly 1', async () => {
    const { checkJoinTrace } = await import('../scripts/check-bundle.mjs');
    expect(checkJoinTrace({ joinTrace: false }, {}).ok).toBe(true);
    expect(checkJoinTrace(null, {}).ok).toBe(true);
    for (const env of [{}, { FATHOM_TEST_BUILD: '' }, { FATHOM_TEST_BUILD: 'true' }]) expect(checkJoinTrace({ joinTrace: true }, env)).toMatchObject({ ok: false, message: expect.stringContaining('VITE_FATHOM_JOIN_TRACE') });
    expect(checkJoinTrace({ joinTrace: true }, { FATHOM_TEST_BUILD: '1' }).ok).toBe(true);
  });
  it('vite.config.ts pins the flag from the environment, as it pins the test signer, so a .env file cannot set it', async () => {
    const { readFileSync } = await import('node:fs');
    const config = readFileSync(new URL('../vite.config.ts', import.meta.url), 'utf8');
    expect(config).toContain("'import.meta.env.VITE_FATHOM_JOIN_TRACE': JSON.stringify(JOIN_TRACE)");
    expect(config).toContain("const JOIN_TRACE = joinTraceOn() ? '1' : '';");
  });
});
