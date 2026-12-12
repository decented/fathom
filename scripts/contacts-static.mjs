// What a package's native closure could contact, by inspection (spec 14 §10, 16 §27 "Contacts"): 14 §10 lists the only things a client may contact and bans analytics, crash reporting, remote logging, advertising and update
// checks "in the source or in what ships". The browser-boundary test (test/e2e/contacts.spec.ts) runs the web build. For the Android and desktop packages, whose native halves it cannot run without a phone or a shell, this reads
// what they ship: a Gradle or Cargo component whose job is to reach a server (an HTTP, TLS or WebSocket client, an analytics, crash-reporting or advertising SDK) fails the notices check, so adding one is a decision and not an accident.
// The deny-lists are not a proof that nothing connects (code in the app itself can); they are the cheap half of the evidence, labelled so in the report.

/** Gradle groups (prefixes) and exact modules whose purpose is to reach a server or to measure a user. */
export const GRADLE_NETWORK_OR_TELEMETRY = [
  /^com\.google\.android\.gms[:.]/, /^com\.google\.firebase[:.]/, /^com\.google\.android\.play[:.]/, /^com\.google\.android\.datatransport[:.]/, /^com\.crashlytics[:.]/, /^io\.sentry[:.]/,
  /^com\.squareup\.(okhttp|okhttp3|retrofit2?|okio)[:.]/, /^org\.apache\.http/, /^org\.apache\.httpcomponents[:.]/, /^com\.android\.volley[:.]/, /^org\.chromium\.net[:.]/, /^io\.grpc[:.]/, /^io\.ktor[:.]/,
  /^com\.mixpanel[:.]/, /^com\.amplitude[:.]/, /^com\.segment[:.]/, /^com\.facebook[:.]/, /^com\.adjust[:.]/, /^com\.appsflyer[:.]/, /^com\.onesignal[:.]/, /^io\.branch[:.]/, /^com\.bugsnag[:.]/,
];

/** Cargo crates that open connections to remote servers (HTTP, WebSocket and TLS clients and the stacks under them), or that report on a user. */
export const CARGO_NETWORK_OR_TELEMETRY = [
  'reqwest', 'hyper', 'hyper-util', 'hyper-rustls', 'hyper-tls', 'ureq', 'curl', 'curl-sys', 'isahc', 'surf', 'attohttpc', 'minreq', 'tungstenite', 'tokio-tungstenite', 'async-tungstenite', 'websocket', 'h2', 'quinn', 'h3',
  'rustls', 'native-tls', 'openssl', 'openssl-sys', 'boring', 'security-framework', 'schannel', 'tokio-rustls', 'tokio-native-tls', 'sentry', 'sentry-core', 'opentelemetry', 'tauri-plugin-updater', 'tauri-plugin-http',
  'tauri-plugin-websocket', 'tauri-plugin-log', 'tauri-plugin-shell', 'tauri-plugin-deep-link', 'trust-dns-resolver', 'hickory-resolver', 'c-ares',
];

/**
 * The components of a native closure that exist to reach a server or to report on a person (an empty list when there are none).
 * @param {readonly { ecosystem: string; name: string; version: string }[]} components
 * @returns {string[]}
 */
export function closureContactProblems(components) {
  /** @type {string[]} */
  const problems = [];
  for (const c of components) {
    if (c.ecosystem === 'gradle' && GRADLE_NETWORK_OR_TELEMETRY.some((p) => p.test(`${c.name}:`))) problems.push(`gradle: ${c.name} ${c.version} is a network client or a telemetry SDK, which 14 §10 does not allow in a package`);
    if (c.ecosystem === 'cargo' && CARGO_NETWORK_OR_TELEMETRY.includes(c.name)) problems.push(`cargo: ${c.name} ${c.version} is a network client, a TLS stack or a telemetry crate, which 14 §10 does not allow in a package`);
  }
  return problems;
}

/**
 * What the Android project says about the network, from its manifest and Capacitor configuration. Cleartext traffic is off, the webview may navigate to no other origin, Capacitor's own HTTP and cookie plugins are off
 * (they would let the page's requests leave through native code, outside the page's policy), and the only network permission is INTERNET.
 * @param {string} manifest AndroidManifest.xml
 * @param {{ server?: { cleartext?: boolean; allowNavigation?: unknown[] }; android?: { allowMixedContent?: boolean }; plugins?: Record<string, { enabled?: boolean }> }} capacitor capacitor.config.json
 * @returns {string[]}
 */
export function androidContactProblems(manifest, capacitor) {
  /** @type {string[]} */
  const problems = [];
  if (!/android:usesCleartextTraffic="false"/.test(manifest)) problems.push('the manifest does not set usesCleartextTraffic to false');
  if (capacitor.server?.cleartext !== false) problems.push('capacitor.config.json does not set server.cleartext to false');
  if (capacitor.android?.allowMixedContent !== false) problems.push('capacitor.config.json does not set android.allowMixedContent to false');
  if (!Array.isArray(capacitor.server?.allowNavigation) || capacitor.server.allowNavigation.length > 0) problems.push('capacitor.config.json lets the webview navigate to other origins (server.allowNavigation is not empty)');
  for (const plugin of ['CapacitorHttp', 'CapacitorCookies']) if (capacitor.plugins?.[plugin]?.enabled !== false) problems.push(`capacitor.config.json does not turn ${plugin} off`);
  const permissions = [...manifest.matchAll(/<uses-permission\s+android:name="([^"]+)"/g)].map((m) => m[1]);
  const networkish = permissions.filter((p) => /INTERNET|NETWORK|WIFI|LOCATION|BLUETOOTH|NEARBY|USB|NFC|AD_ID|READ_PHONE|GET_ACCOUNTS/.test(p ?? ''));
  if (networkish.length !== 1 || networkish[0] !== 'android.permission.INTERNET') problems.push(`the manifest asks for network-related permissions beyond INTERNET: ${networkish.join(', ')}`);
  return problems;
}

/**
 * What the desktop shell says about reaching a remote page: its capability is local (a page from another origin gets no command) and it grants no plugin permission (no HTTP, opener-by-page or shell plugin).
 * @param {{ local?: boolean; remote?: unknown; permissions?: string[] }} capability src-tauri/capabilities/main.json
 * @returns {string[]}
 */
export function desktopContactProblems(capability) {
  /** @type {string[]} */
  const problems = [];
  if (capability.local !== true) problems.push('the main capability is not local');
  if (capability.remote !== undefined) problems.push('the main capability names a remote origin');
  for (const permission of capability.permissions ?? []) if (!/^allow-[a-z-]+$/.test(permission) || /^(http|websocket|shell|opener|updater|fs|process|os):/.test(permission)) problems.push(`the main capability grants ${permission}, which is not one of the shell's own commands`);
  return problems;
}
