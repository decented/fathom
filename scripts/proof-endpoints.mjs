// The timestamp calendars and block explorers Fathom may contact (src/lib/app/proof-endpoints.json), as the origins the page's policy and the address check allow.
// Calendars: `submit` is the pool a digest is posted to; `upgrade` the hosts its pending attestations name, the only hosts an upgrade is asked of.
import { readFileSync } from 'node:fs';

/** @returns {{ calendars: { submit: string; upgrade: string[] }[]; explorers: { host: string; api: string }[] }} */
export function proofEndpoints() {
  return JSON.parse(readFileSync(new URL('../src/lib/app/proof-endpoints.json', import.meta.url), 'utf8'));
}

/** Every origin in the list, each once, in file order. */
export function proofOrigins() {
  const e = proofEndpoints();
  const urls = [...e.calendars.flatMap((c) => [c.submit, ...c.upgrade]), ...e.explorers.map((x) => x.api)];
  return [...new Set(urls.map((u) => new URL(u).origin))];
}
