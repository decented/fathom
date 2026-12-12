import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import { DEPENDENCY_LICENCES } from './licences';
import { loadShipped, readPackageFile, shippedLicences } from './notices';
import NoticesView from './NoticesView.svelte';

// About lists the packages the build in hand ships, read from the notices that build wrote (spec 14 §10, 16 §27 "Notices"), and links the full text.
const record = (...names: [string, string | null][]) => ({ components: names.map(([name, licence]) => ({ ecosystem: 'npm', name, version: '1.0.0', licence })) });
const names = (list: { name: string }[] | null) => list?.map((d) => d.name);
const WEB = record(['@forgesworn/qr', 'MIT'], ['@noble/ciphers', 'MIT'], ['@noble/ciphers', 'MIT'], ['@noble/hashes', 'MIT'], ['nostr-tools', 'Unlicense'], ['svelte', 'MIT'], ['signet-login', 'MIT']);
const ANDROID = record(...(['@capacitor/android', '@capacitor/core', ...names(DEPENDENCY_LICENCES.filter((d) => !d.name.startsWith('@capacitor/')))!] as string[]).map((n) => [n, 'MIT'] as [string, string]));
const response = (body: string, type: string, ok = true) => (async () => new Response(body, { status: ok ? 200 : 404, headers: { 'content-type': type } })) as unknown as typeof fetch;

describe('the packages About lists for a build', () => {
  it('a web or desktop closure has no Capacitor package, so About lists none; the Android closure has both', () => {
    expect(names(shippedLicences(DEPENDENCY_LICENCES, WEB))).toEqual(['@forgesworn/qr', '@noble/ciphers', '@noble/hashes', 'nostr-tools', 'signet-login']);
    expect(names(shippedLicences(DEPENDENCY_LICENCES, ANDROID))).toEqual(DEPENDENCY_LICENCES.map((d) => d.name));
  });
  it('shows the licence the build records, once per distinct licence, and a package in no record is not listed', () => {
    const two = record(['nostr-tools', 'Unlicense'], ['nostr-tools', 'MIT'], ['keystore-kit', null]);
    expect(shippedLicences(DEPENDENCY_LICENCES, two)).toEqual([
      { name: 'keystore-kit', licence: 'MIT' },
      { name: 'nostr-tools', licence: 'Unlicense, MIT' },
    ]);
  });
  it('a record that is not one gives null, so About says it cannot read the list and shows none of its own', () => {
    for (const bad of [null, 'x', {}, { components: 'no' }]) expect(shippedLicences(DEPENDENCY_LICENCES, bad)).toBeNull();
  });
  it('reads the record from the build\'s file, and gives null when the host answers with its own page or an error', async () => {
    expect(names(await loadShipped(DEPENDENCY_LICENCES, response(JSON.stringify(WEB), 'application/json')))).toContain('signet-login');
    expect(await loadShipped(DEPENDENCY_LICENCES, response('<!doctype html><html></html>', 'text/html'))).toBeNull();
    expect(await loadShipped(DEPENDENCY_LICENCES, response('{', 'application/json'))).toBeNull();
    expect(await readPackageFile('/x', response('', 'text/plain', false))).toBeNull();
    expect(await readPackageFile('/x', response('<!doctype html>', 'text/plain'))).toBeNull();
    expect(await readPackageFile('/x', (async () => { throw new Error('offline'); }) as unknown as typeof fetch)).toBeNull();
    expect(await readPackageFile('/x', response('MIT License', 'text/plain'))).toBe('MIT License');
  });
});

describe('About and the notices page', () => {
  it('About links the notices page and reads its list from the build\'s record, not from a static list', () => {
    const source = readFileSync('src/lib/ui/settings/AboutSection.svelte', 'utf8');
    expect(source).toMatch(/href="\/settings\/about\/notices"/);
    expect(source).toMatch(/loadShipped\(DEPENDENCY_LICENCES\)/);
    expect(source).not.toMatch(/each DEPENDENCY_LICENCES/);
  });
  it('the notices page loads its text only in the browser, so a first render says it is loading', () => {
    const body = render(NoticesView, { props: {} }).body;
    expect(body).toContain('Loading the notices.');
    expect(body).toContain('href="/settings/about"');
  });
  it('the route is its own page, so its text is a separate chunk from About', () => {
    expect(readFileSync('src/routes/settings/about/notices/+page.svelte', 'utf8')).toContain('NoticesView');
  });
});
