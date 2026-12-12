// A `bunker://` link's relays (spec 01 §2, 14 §2): where Fathom would have to connect. The content security policy lets the page connect only to the signer relays
// (src/lib/app/signer-relays.json), so a link on any other relay could never answer. Refused when pasted (ui/setup/bunker.ts), and a stored one is the pair-again state (key-names.ts `readSignerConnection`).

const normal = (relay: string): string => relay.trim().replace(/\/+$/, '').toLowerCase();

/** The relays a `bunker://` link names (its `relay` parameters), as written. */
export function bunkerRelays(link: string): string[] {
  const query = link.indexOf('?');
  if (query < 0) return [];
  return new URLSearchParams(link.slice(query + 1).split('#')[0]).getAll('relay').map((r) => r.trim()).filter((r) => r !== '');
}

export type BunkerCheck = { ok: true } | { ok: false; reason: 'not-bunker' } | { ok: false; reason: 'relay'; relay: string };

/** Whether a link can be tried: it must be a bunker link, and at least one of its relays must be one Fathom may connect to. */
export function checkBunkerLink(link: string, allowed: readonly string[]): BunkerCheck {
  const text = link.trim();
  if (!text.startsWith('bunker://')) return { ok: false, reason: 'not-bunker' };
  const named = bunkerRelays(text);
  const ok = new Set(allowed.map(normal));
  if (named.some((r) => ok.has(normal(r)))) return { ok: true };
  return { ok: false, reason: 'relay', relay: named[0] ?? '' };
}
