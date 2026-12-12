// "Open with Signet" on the same phone (spec 01 §2, 14 §10). My Signet does not register the `nostrconnect://` scheme, so a bare pairing URI as a link opens nothing (or another app).
// What it registers (by its manifest and `native-url.ts`, main 49e30cc, read not run): `signet-grant:`, `nostrsigner:`, and verified App Links for `https://mysignet.app/pair*`
// (companion pairing, which does not take a NIP-46 request) and the exact path `https://mysignet.app/`, where a `nostrconnect` query parameter is the pairing request, the same
// carrier signet-login's own same-device button uses. So this is the root path with that parameter. The QR keeps the bare URI: My Signet's scanner reads it as is.
// Only Android offers the link (OpenWithSignet.svelte): the query string carries the pairing secret to `mysignet.app`'s web server when the App Link does not resolve (17 S16).

const SIGNET_APP_ORIGIN = 'https://mysignet.app';

/** The link that hands the `nostrconnect://` pairing URI to My Signet on the same phone. */
export function openWithSignetHref(uri: string): string {
  return `${SIGNET_APP_ORIGIN}/?${new URLSearchParams({ nostrconnect: uri }).toString()}`;
}
