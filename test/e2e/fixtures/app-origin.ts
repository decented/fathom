import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { extname, join, resolve, sep } from 'node:path';
import type { TlsMaterial } from './tls';

// Serves the production build (`build/`, made by the Playwright webServer command with the test signer) over HTTPS with the response headers its `_headers` file asks of the host,
// exactly as Netlify or Cloudflare Pages would apply them, so the Worker deployment preflight (sync-worker-start.ts) passes. One origin serves any number of browser contexts.
// Browsers must be told to trust the self-signed certificate: use `appOriginUse` in `test.use(...)` and pass `ignoreHTTPSErrors: true` to every `browser.newContext()`.
export const appOriginUse: { ignoreHTTPSErrors: boolean; launchOptions: { args: string[] } } = {
  ignoreHTTPSErrors: true,
  // Replaces the project's launch args, so the fake media devices stay on.
  launchOptions: { args: ['--ignore-certificate-errors', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] },
};

export interface HeaderRule { pattern: string; headers: [name: string, value: string][]; removals: string[] }
/** Netlify / Cloudflare Pages `_headers` syntax: an unindented path pattern, then indented `Name: value` lines; `! Name` detaches a header an earlier rule set. */
export function parseHeaders(text: string): HeaderRule[] {
  const rules: HeaderRule[] = [];
  let current: HeaderRule | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (!/^\s/.test(raw)) { current = { pattern: line, headers: [], removals: [] }; rules.push(current); continue; }
    if (!current) throw new Error('_headers: header with no path pattern');
    if (line.startsWith('!')) { current.removals.push(line.slice(1).trim().toLowerCase()); continue; }
    const header = /^([^:]+):\s*(.*)$/.exec(line);
    if (!header) throw new Error(`_headers: invalid line "${line}"`);
    current.headers.push([header[1]!.trim(), header[2]!]);
  }
  return rules;
}
function patternRegex(pattern: string): RegExp {
  const path = pattern.replace(/^https:\/\/[^/]+/, '');
  const body = path.split(/(\*|:[A-Za-z]\w*)/).map(part => part === '*' ? '.*' : /^:[A-Za-z]\w*$/.test(part) ? '[^/]+' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('');
  return new RegExp(`^${body}$`);
}
/** The headers a host applies to `path`: every matching rule in file order, values of one name combined with ", ", `!` removals honoured. */
export function headersFor(rules: readonly HeaderRule[], path: string): Record<string, string> {
  const values = new Map<string, { name: string; value: string[] }>();
  for (const rule of rules) {
    if (!patternRegex(rule.pattern).test(path)) continue;
    for (const removal of rule.removals) values.delete(removal);
    for (const [name, value] of rule.headers) {
      const key = name.toLowerCase(), entry = values.get(key);
      if (entry) entry.value.push(value); else values.set(key, { name, value: [value] });
    }
  }
  return Object.fromEntries([...values.values()].map(({ name, value }) => [name, value.join(', ')]));
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.wasm': 'application/wasm', '.map': 'application/json',
};
export interface AppOriginOptions {
  tls: TlsMaterial;
  /** The build output directory. Default `build`, relative to the working directory (the repository root under Playwright). */
  root?: string;
  /** Extra directories served under a path prefix, for test-only pages and bundles: `{ '/fixture/': '/abs/dir' }`. They take precedence over the build and 404 for unknown files. */
  mounts?: Record<string, string>;
  /** Extra rules in `_headers` syntax, applied after the build's own, for mounted files. */
  headers?: string;
}
export interface HostingManifest { format: number; entry: string; assets: string[]; csp: string }

export async function createAppOrigin(options: AppOriginOptions) {
  const root = resolve(options.root ?? 'build');
  if (!existsSync(join(root, '200.html'))) throw new Error(`No build at ${root}: run the Playwright webServer command (VITE_FATHOM_TEST_SIGNER=1 npm run build) first`);
  const rules = [...parseHeaders(existsSync(join(root, '_headers')) ? readFileSync(join(root, '_headers'), 'utf8') : ''), ...parseHeaders(options.headers ?? '')];
  const manifestPath = join(root, 'sync-worker-hosting.json');
  const hosting = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) as HostingManifest : null;
  const mounts = Object.entries(options.mounts ?? {}).map(([prefix, directory]) => [prefix.endsWith('/') ? prefix : `${prefix}/`, resolve(directory)] as const);
  const requests: { method: string; path: string; status: number }[] = [];

  function locate(base: string, relative: string): string | null {
    const file = resolve(base, `.${relative}`);
    if (file !== base && !file.startsWith(base + sep)) return null;
    if (existsSync(file) && statSync(file).isDirectory()) { const index = join(file, 'index.html'); return existsSync(index) ? index : null; }
    return existsSync(file) ? file : null;
  }
  const server = createServer(options.tls, (request, response) => {
    let path = '/';
    try { path = decodeURIComponent(new URL(request.url ?? '/', 'https://fixture.invalid').pathname); } catch { /* served as the root */ }
    const finish = (status: number, file: string | null): void => {
      requests.push({ method: request.method ?? '', path, status });
      if (!file || (request.method !== 'GET' && request.method !== 'HEAD')) { response.writeHead(file ? 405 : status).end(); return; }
      const body = readFileSync(file);
      response.writeHead(status, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'content-length': body.byteLength, ...headersFor(rules, path) })
        .end(request.method === 'HEAD' ? undefined : body);
    };
    const mount = mounts.find(([prefix]) => path.startsWith(prefix) || `${path}/` === prefix);
    if (mount) { const file = locate(mount[1], path.slice(mount[0].length - 1)); finish(file ? 200 : 404, file); return; }
    const file = locate(root, path);
    // A static SPA host answers unknown extensionless routes with the fallback shell.
    if (file) finish(200, file); else if (!extname(path)) finish(200, join(root, '200.html')); else finish(404, null);
  });
  await new Promise<void>((done, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', done); });
  const origin = `https://localhost:${(server.address() as AddressInfo).port}`;
  return {
    origin,
    /** `sync-worker-hosting.json` of the build: the Worker entry path and the exact CSP the host must send for it. Null if the build has none. */
    hosting,
    /** Every request served, oldest first. */
    requests,
    async close(): Promise<void> { server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done())); },
  };
}
export type AppOriginFixture = Awaited<ReturnType<typeof createAppOrigin>>;
