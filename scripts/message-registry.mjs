// Message registry plugin (initial-JS budget, spec 16 §9). `t(id)` looks a message up by a string, so Paraglide's per-message tree-shaking cannot see which
// messages a chunk needs and the whole catalogue (about 40 KB gzipped) used to sit in the first page. This plugin makes the use visible: every source module
// that names a message id as a string literal (`t('settings.title')`, an id kept in a table or returned by a helper) or builds ids from a literal prefix
// (`calendar.view.${mode}`) gets one side-effect import per id it can mention, `virtual:fathom-message/<id>`. That virtual module imports the one message
// from Paraglide and registers it with src/lib/ui/catalogue.ts. The bundler then puts each message in the chunk of the modules that name it (a message two
// routes use goes to a chunk both load), and an id can only exist at run time if a loaded module names it, so a message is registered whenever it can be asked for.
// The imports are written on the module's first line, so line numbers in stack traces and source maps stay the same.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
export const VIRTUAL_PREFIX = 'virtual:fathom-message/';
const RESOLVED_PREFIX = '\0' + VIRTUAL_PREFIX;

/**
 * @param {string} file path of messages/en-GB.json
 * @returns {string[]} every message id
 */
export function readMessageIds(file) {
  return Object.keys(JSON.parse(readFileSync(file, 'utf8'))).filter((k) => !k.startsWith('$'));
}

/**
 * The message ids a source text can mention: each id written as a whole string literal, and every id that starts with a literal prefix a string or template
 * literal continues with `${` or a `+` (`'calendar.view.${mode}'`, `'guidance.choice.' + id`).
 * @param {string} code
 * @param {readonly string[]} ids
 * @param {ReadonlySet<string>} [idSet]
 * @returns {string[]} sorted
 */
export function mentionedIds(code, ids, idSet = new Set(ids)) {
  /** @type {Set<string>} */
  const found = new Set();
  for (const m of code.matchAll(/(['"`])([A-Za-z][\w.]*)\1/g)) if (idSet.has(m[2] ?? '')) found.add(m[2] ?? '');
  /** @type {Set<string>} */
  const prefixes = new Set();
  for (const m of code.matchAll(/(['"`])([A-Za-z][\w.]*\.)(?:\$\{|\1\s*\+)/g)) prefixes.add(m[2] ?? '');
  for (const p of prefixes) for (const id of ids) if (id.startsWith(p)) found.add(id);
  return [...found].sort();
}

/**
 * @param {string} code a TypeScript module or a Svelte component
 * @param {boolean} svelte
 * @param {readonly string[]} found ids from `mentionedIds`
 * @returns {string | null} the code with the registering imports added on its first line, or null when it names no message
 */
export function withRegistration(code, svelte, found) {
  if (found.length === 0) return null;
  const imports = found.map((id) => `import ${JSON.stringify(VIRTUAL_PREFIX + id)};`).join('');
  if (!svelte) return imports + code;
  const open = /<script\b[^>]*>/.exec(code);
  if (!open) return null;
  const at = open.index + open[0].length;
  return code.slice(0, at) + imports + code.slice(at);
}

/**
 * A path with forward slashes: the bundler names modules that way on Windows too (`D:/a/fathom/src/...`), while Node gives the repository as `D:\\a\\fathom\\`.
 * @param {string} path
 * @returns {string}
 */
export const slashed = (path) => path.replace(/\\/g, '/');

/**
 * @param {{ messages?: string; root?: string }} [options] `root` is the repository (the tests give a Windows one)
 * @returns {import('vite').Plugin}
 */
export function fathomMessageRegistry(options = {}) {
  const root = slashed(options.root ?? REPO_ROOT).replace(/\/$/, '');
  const ids = readMessageIds(options.messages ?? `${root}/messages/en-GB.json`);
  const idSet = new Set(ids);
  const messages = `${root}/src/lib/paraglide/messages.js`;
  const catalogue = `${root}/src/lib/ui/catalogue.ts`;
  return {
    name: 'fathom-message-registry',
    enforce: 'pre',
    resolveId(source) {
      return source.startsWith(VIRTUAL_PREFIX) ? '\0' + source : null;
    },
    load(id) {
      if (!id.startsWith(RESOLVED_PREFIX)) return null;
      const message = id.slice(RESOLVED_PREFIX.length);
      return `import { ${JSON.stringify(message)} as message } from ${JSON.stringify(messages)};\nimport { register } from ${JSON.stringify(catalogue)};\nregister(${JSON.stringify(message)}, message);\n`;
    },
    transform(code, module) {
      const id = slashed(module);
      if (id.includes('?') || id.includes('\0') || id.includes('/node_modules/')) return null;
      // Tests under test/ are covered too, so a test that names an id registers it as the app's own modules do.
      if (!(id.startsWith(root + '/src/') || id.startsWith(root + '/test/')) || id.startsWith(root + '/src/lib/paraglide') || id === catalogue) return null;
      const svelte = id.endsWith('.svelte');
      if (!svelte && !id.endsWith('.ts')) return null;
      const out = withRegistration(code, svelte, mentionedIds(code, ids, idSet));
      return out === null ? null : { code: out, map: null };
    },
  };
}
