import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkWorkerPrecache } from './sync-worker-probe-runner.mjs';
import ts from 'typescript';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
export const WORKER_CSP = JSON.parse(readFileSync(new URL('../src/lib/platform/browser/sync-worker-policy.json', import.meta.url), 'utf8')).csp;
const DIRECTORY = '_app/immutable/workers';

/** @param {string} dir */
function workerFiles(dir) {
  const directory = join(dir, DIRECTORY);
  if (!existsSync(directory)) throw new Error('sync worker build: worker directory is missing');
  /** @param {string} path @returns {string[]} */
  const walk = (path) => readdirSync(path, { withFileTypes: true }).flatMap((entry) => {
    const file = join(path, entry.name);
    return entry.isDirectory() ? walk(file) : entry.name.endsWith('.js') ? [`/${relative(dir, file).split('\\').join('/')}`] : [];
  });
  const assets = walk(directory).sort();
  const entries = assets.filter((asset) => /\/sync-worker-entry-[\w-]+\.js$/.test(asset));
  if (entries.length !== 1 || assets.length !== 1) throw new Error('sync worker build: exactly one self-contained fixed worker entry is required');
  const source = ts.createSourceFile(entries[0], readFileSync(join(dir, entries[0]), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  if (source.parseDiagnostics.length) throw new Error('sync worker build: invalid worker JavaScript');
  const visit = (node) => {
    if ((ts.isIdentifier(node) && node.text === 'importScripts')
      || (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === 'importScripts')
      || ts.isImportDeclaration(node) || (ts.isExportDeclaration(node) && node.moduleSpecifier)
      || (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
        || (ts.isIdentifier(node.expression) && node.expression.text === 'importScripts')
        || (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'importScripts')
        || (ts.isElementAccessExpression(node.expression) && ts.isStringLiteralLike(node.expression.argumentExpression) && node.expression.argumentExpression.text === 'importScripts'))))
      throw new Error('sync worker build: external worker imports require reviewed graph support');
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { entry: entries[0], assets };
}

/** Generate static-host metadata; the deployed host must actually apply these response headers.
 * @param {string} dir
 */
export function writeSyncWorkerHosting(dir) {
  const { entry, assets } = workerFiles(dir);
  // Netlify/Cloudflare Pages syntax. Other hosts use the manifest's same exact policy.
  const headers = `${entry}\n  Content-Security-Policy: ${WORKER_CSP}\n  Cross-Origin-Resource-Policy: same-origin\n  X-Content-Type-Options: nosniff\n`;
  const headerFile = join(dir, '_headers');
  const blocks = [];
  let block = [];
  for (const line of (existsSync(headerFile) ? readFileSync(headerFile, 'utf8') : '').replace(/\r\n/g, '\n').split('\n')) {
    if (line && !/^\s|^#/.test(line) && block.length) { blocks.push(block.join('\n')); block = []; }
    block.push(line);
  }
  blocks.push(block.join('\n'));
  // Remove only an entire generated relative-path stanza, never a suffix of an absolute host rule.
  const existing = blocks.filter((value) => value.trimEnd() !== headers.trimEnd()).join('\n').trimEnd();
  writeFileSync(headerFile, `${existing ? `${existing}\n\n` : ''}${headers}`);
  writeFileSync(join(dir, 'sync-worker-hosting.json'), `${JSON.stringify({ format: 1, entry, assets, csp: WORKER_CSP }, null, 2)}\n`);
}

/** Validate active per-path policy rules, including inherited wildcard rules.
 * @param {string} content
 * @param {string} entry
 */
function checkHostingPolicy(content, entry) {
  const rules = [];
  let current = null;
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (!/^\s/.test(raw)) { current = { pattern: line, policies: [], remove: false }; rules.push(current); continue; }
    if (!current) throw new Error('worker response header instructions contain an orphan header');
    if (/^!\s*content-security-policy$/i.test(line)) { current.remove = true; continue; }
    const header = /^([^:]+):\s*(.*)$/.exec(line);
    if (!header) throw new Error('worker response header instructions contain an invalid header');
    if (header[1].trim().toLowerCase() === 'content-security-policy') current.policies.push(header[2]);
  }
  const policies = [];
  let exact = 0;
  for (const rule of rules) {
    if (!rule.policies.length && !rule.remove) continue;
    const path = rule.pattern.replace(/^https:\/\/[^/]+/, '');
    if (!path.startsWith('/') || (path.match(/\*/g)?.length ?? 0) > 1) throw new Error('worker response policy uses an unsupported path pattern');
    const regex = path.split(/(\*|:[A-Za-z]\w*)/).map((part) => part === '*' ? '.*' : /^:[A-Za-z]\w*$/.test(part) ? '[^/]+' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('');
    if (!new RegExp(`^${regex}$`).test(entry)) continue;
    if (rule.pattern === entry) exact++;
    if (rule.remove) throw new Error('worker response policy is removed by a matching rule');
    policies.push(...rule.policies);
  }
  if (exact !== 1 || policies.length !== 1 || policies[0] !== WORKER_CSP) throw new Error('worker response header instructions are missing or conflicting');
}

/** The actual worker graph must be emitted, cached with the shell and supplied a hosting policy.
 * @param {string} dir
 * @returns {Promise<{ok:boolean;message:string}>}
 */
export async function checkSyncWorkerBuild(dir) {
  try {
    const { entry, assets } = workerFiles(dir);
    const manifest = JSON.parse(readFileSync(join(dir, 'sync-worker-hosting.json'), 'utf8'));
    if (manifest.format !== 1 || manifest.entry !== entry || manifest.csp !== WORKER_CSP || JSON.stringify(manifest.assets) !== JSON.stringify(assets)) throw new Error('hosting manifest is stale');
    const headers = readFileSync(join(dir, '_headers'), 'utf8');
    checkHostingPolicy(headers, entry);
    await checkWorkerPrecache(dir, assets);
    return { ok: true, message: `sync worker build: ${assets.length} worker asset(s) emitted and precached; exact entry CSP hosting instructions generated` };
  } catch (error) { return { ok: false, message: `sync worker build: ${error instanceof Error ? error.message : 'invalid artifact'}` }; }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const result = await checkSyncWorkerBuild(join(ROOT, 'build'));
  console.log(result.message);
  process.exit(result.ok ? 0 : 1);
}
