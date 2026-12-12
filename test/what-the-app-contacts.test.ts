import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// docs/what-the-app-contacts.md says what a build contacts. It is tied to the code here: every host in the three endpoint files is named in the page, and every wss:// or https:// host the page names is in those files
// or in the short allow-list below. Add an endpoint to a file without updating the page, or name a host on the page that the code does not hold, and this fails.
const ROOT = resolve(import.meta.dirname, '..');
const read = (path: string): string => readFileSync(resolve(ROOT, path), 'utf8');
const json = <T>(path: string): T => JSON.parse(read(path)) as T;

/** Hosts the page may name that none of the three files holds: Fathom's own link to My Signet in the Android build (`SIGNET_APP_ORIGIN` in scripts/signer-relays-check.mjs) and the host of the link to the source in About (`SOURCE_LINK`, the same script). */
const ALLOWED_OTHER_HOSTS = ['mysignet.app', 'github.com'];

const hostOf = (address: string): string => new URL(address).hostname;

/** Every host the three endpoint files name: the signer relays, the suggested relays and media servers, the timestamp calendars (submit and upgrade) and the block explorers. */
export function endpointHosts(): string[] {
  const suggested = json<{ relays: string[]; media: string[] }>('src/lib/app/suggested-endpoints.json');
  const signers = json<string[]>('src/lib/app/signer-relays.json');
  const proof = json<{ calendars: { submit: string; upgrade: string[] }[]; explorers: { host: string; api: string }[] }>('src/lib/app/proof-endpoints.json');
  const addresses = [
    ...signers, ...suggested.relays, ...suggested.media,
    ...proof.calendars.flatMap((c) => [c.submit, ...c.upgrade]),
    ...proof.explorers.flatMap((e) => [e.api, `https://${e.host}`]),
  ];
  return [...new Set(addresses.map(hostOf))];
}

/** Every host the page writes after `wss://` or `https://` (a port, a path or a closing mark ends it). */
export function pageHosts(page: string): string[] {
  return [...new Set([...page.matchAll(/\b(?:wss|https):\/\/([a-z0-9][a-z0-9.-]*[a-z0-9])/gi)].map((m) => m[1]!.toLowerCase()))];
}

const page = read('docs/what-the-app-contacts.md');

describe('docs/what-the-app-contacts.md', () => {
  it('names every host of the three endpoint files', () => {
    const named = new Set(pageHosts(page));
    expect(endpointHosts().filter((h) => !named.has(h)), 'hosts in an endpoint file that the page does not name').toEqual([]);
  });

  it('names no wss:// or https:// host that is neither in those files nor in the allow-list', () => {
    const known = new Set([...endpointHosts(), ...ALLOWED_OTHER_HOSTS]);
    expect(pageHosts(page).filter((h) => !known.has(h)), 'hosts on the page that no endpoint file holds').toEqual([]);
  });

  it('keeps the allow-list to hosts the page really names, so it cannot grow unused', () => {
    const named = new Set(pageHosts(page));
    expect(ALLOWED_OTHER_HOSTS.filter((h) => !named.has(h))).toEqual([]);
  });

  it('points only at files that exist', () => {
    const paths = [...page.matchAll(/`((?:src|scripts|test|messages|docs)\/[A-Za-z0-9_./-]+)`/g)].map((m) => m[1]!);
    expect(paths.length).toBeGreaterThan(5);
    expect(paths.filter((p) => !existsSync(resolve(ROOT, p)))).toEqual([]);
  });
});

describe('the host readers', () => {
  it('read hosts without ports, paths or trailing marks', () => {
    expect(pageHosts('`wss://a.example`, `https://b.example/api`, https://c.example:8443/x. and https://d.example.')).toEqual(['a.example', 'b.example', 'c.example', 'd.example']);
  });
  it('find every file\'s hosts', () => {
    expect(endpointHosts()).toEqual(expect.arrayContaining(['relay.primal.net', 'relay.damus.io', 'blossom.ditto.pub', 'mempool.space', 'finney.calendar.eternitywall.com']));
  });
});
