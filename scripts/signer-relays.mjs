// The signer relays a build connects to (spec 01 §2, 14 §10). The shipped list is src/lib/app/signer-relays.json. A private or self-hosted deployment builds with its own list by
// setting VITE_FATHOM_SIGNER_RELAYS to a comma- or space-separated list of `wss://` addresses; unset or empty is the shipped list. There is no setting at run time: the page's
// content security policy (scripts/csp.mjs, svelte.config.js) and the code (vite.config.ts pins the list to a constant) both take the list from here at build time, so the two cannot differ.
// A value that is set but names no relay, or is not a list of plain `wss://host[:port]` addresses, fails the build, so a misspelt list never ships as the shipped one.
import { readFileSync } from 'node:fs';

/** The list this repository ships: relays that are run by other people and that My Signet listens on. */
export const SHIPPED_SIGNER_RELAYS = /** @type {string[]} */ (JSON.parse(readFileSync(new URL('../src/lib/app/signer-relays.json', import.meta.url), 'utf8')));

/**
 * One `wss://host[:port]` address, lower-cased with no trailing slash; throws on anything else (another scheme, a path, a query, credentials, an address that is not a host name).
 * @param {string} text
 * @returns {string}
 */
export function normaliseSignerRelay(text) {
  /** @type {URL} */
  let url;
  try { url = new URL(text); } catch { throw new Error(`VITE_FATHOM_SIGNER_RELAYS: "${text}" is not an address`); }
  if (url.protocol !== 'wss:') throw new Error(`VITE_FATHOM_SIGNER_RELAYS: "${text}" must start with wss://`);
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '' || (url.pathname !== '/' && url.pathname !== '')) throw new Error(`VITE_FATHOM_SIGNER_RELAYS: "${text}" must be wss://host or wss://host:port, with no path, query or credentials`);
  if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(url.hostname)) throw new Error(`VITE_FATHOM_SIGNER_RELAYS: "${text}" must name a host`);
  return `wss://${url.host}`;
}

/**
 * @param {Record<string, string | undefined>} [env]
 * @returns {string[]} the build's signer relays, in order and without repeats
 */
export function resolveSignerRelays(env = process.env) {
  const raw = env['VITE_FATHOM_SIGNER_RELAYS'];
  if (raw === undefined || raw.trim() === '') return [...SHIPPED_SIGNER_RELAYS];
  const items = raw.split(/[\s,]+/).filter((r) => r !== '');
  if (items.length === 0) throw new Error(`VITE_FATHOM_SIGNER_RELAYS: "${raw.trim()}" names no relay (leave it unset or empty for the shipped list)`);
  const listed = items.map(normaliseSignerRelay);
  return [...new Set(listed)];
}
