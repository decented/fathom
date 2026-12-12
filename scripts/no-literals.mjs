// No-literals lint (spec 13 §5, 16 §8): components and routes carry no user-facing string literals;
// every visible or announced string is a message called through `t()`.
// Walks the Svelte AST (svelte/compiler `parse`), never a regex, over src/lib/ui/**/*.svelte and
// src/routes/**/*.svelte. Flags text nodes, string literals in `{...}` text tags, and literal values of the
// attributes in LITERAL_ATTRIBUTES, component props that carry text, and strings in `{@html}`, `{@const}`,
// `{#each [...]}` and call arguments inside template expressions.
//
// LIMIT: `<script>` and `<style>` blocks are NOT walked. A string bound in a script (`const label = 'Save'`)
// and then rendered as `{label}` passes this lint. UI reviews must check strings bound in `<script>` by hand.
//
// The scanned roots resolve from this file's location, never from the working directory.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'svelte/compiler';

/** The repository root, found from this script's own location (scripts/..). */
export const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
export const ROOTS = ['src/lib/ui', 'src/routes'];

/** Attributes whose literal value is read out to a person. */
export const LITERAL_ATTRIBUTES = [
  'aria-label',
  'aria-description',
  'aria-roledescription',
  'aria-valuetext',
  'aria-placeholder',
  'title',
  'placeholder',
  'alt',
];

/** Props of a component (capitalised tag) that carry text, besides every `aria-*` prop. */
export const COMPONENT_TEXT_PROPS = [
  'label', 'title', 'text', 'placeholder', 'description', 'heading', 'message', 'caption', 'hint', 'alt',
];

/** `<input type=...>` values whose `value` is the visible label. Elsewhere `value` is form data, never shown. */
export const VALUE_SHOWN_INPUT_TYPES = ['button', 'submit', 'reset'];

/** Extra text-bearing attributes on particular native elements (`value` on a button-like input is handled apart). */
export const ELEMENT_TEXT_ATTRIBUTES = {
  label: ['option', 'track', 'optgroup'],
  content: ['meta'],
};

/**
 * The explicit allow-list: text made only of these characters (plus whitespace) is not a string a translator
 * would touch. Letters and digits are never allowed. `?` and `!` are left out on purpose: a lone "?" is a word.
 */
export const ALLOWED_SYMBOLS = '·—–…•×÷±←→↑↓✓✕✗/\\|:;,.()[]-+=*&%#@~°«»<>';

const ALLOWED = new Set(ALLOWED_SYMBOLS);

/** @param {string} text */
function isSymbolsOnly(text) {
  for (const ch of text) {
    if (/\s/u.test(ch)) continue; // includes non-breaking space
    if (!ALLOWED.has(ch)) return false;
  }
  return true;
}

/**
 * The string pieces an expression can render, found without evaluating it: string literals, template text,
 * and both branches of `? :`, `&&`, `||`, `??` and `+`. Anything else (calls, identifiers) is not a literal.
 * @param {any} node
 * @returns {string[]}
 */
function literalPieces(node) {
  if (!node) return [];
  switch (node.type) {
    case 'Literal':
      return typeof node.value === 'string' ? [node.value] : [];
    case 'TemplateLiteral':
      return [...node.quasis.map((q) => q.value.cooked ?? q.value.raw), ...node.expressions.flatMap((e) => literalPieces(e))];
    case 'ConditionalExpression':
      return [...literalPieces(node.consequent), ...literalPieces(node.alternate)];
    case 'LogicalExpression':
      return [...literalPieces(node.left), ...literalPieces(node.right)];
    case 'BinaryExpression':
      return node.operator === '+' ? [...literalPieces(node.left), ...literalPieces(node.right)] : [];
    case 'ArrayExpression':
      return node.elements.flatMap((e) => literalPieces(e));
    case 'ObjectExpression':
      return node.properties.flatMap((p) => (p.type === 'Property' ? literalPieces(p.value) : []));
    case 'CallExpression':
    case 'NewExpression':
      // `t('some.id')` is the one place a string literal belongs; any other call's arguments are text.
      if (node.callee.type === 'Identifier' && node.callee.name === 't') return [];
      return node.arguments.flatMap((a) => literalPieces(a));
    case 'AwaitExpression':
      return literalPieces(node.argument);
    case 'TSAsExpression':
    case 'TSNonNullExpression':
    case 'ParenthesizedExpression':
      return literalPieces(node.expression);
    default:
      return [];
  }
}

/**
 * Every string literal and template text anywhere inside an expression (used for `{@html}`, where nothing is
 * safe to leave). Arguments of `t(...)` are message ids and are skipped.
 * @param {any} node
 * @returns {string[]}
 */
function deepStrings(node) {
  if (!node || typeof node !== 'object') return [];
  if (Array.isArray(node)) return node.flatMap(deepStrings);
  if (node.type === 'Literal') return typeof node.value === 'string' ? [node.value] : [];
  if (node.type === 'TemplateLiteral') {
    return [...node.quasis.map((q) => q.value.cooked ?? q.value.raw), ...node.expressions.flatMap(deepStrings)];
  }
  if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 't') return [];
  return Object.entries(node)
    .filter(([key]) => key !== 'loc' && key !== 'metadata')
    .flatMap(([, value]) => deepStrings(value));
}

/** The text of an attribute value that is one plain Text node (the AST gives an array when quoted); else null. */
function staticText(/** @type {any} */ value) {
  const only = Array.isArray(value) ? (value.length === 1 ? value[0] : null) : value;
  return only && only !== true && only.type === 'Text' ? only.data : null;
}

/** A piece is a problem when it is not blank and not made only of allowed symbols. */
const isProblem = (/** @type {string} */ piece) => piece.trim().length > 0 && !isSymbolsOnly(piece);

/**
 * @param {string} path
 * @param {string} source
 * @returns {import('./no-literals.d.mts').LiteralProblem[]}
 */
export function scanSvelte(path, source) {
  const ast = parse(source, { modern: true, filename: path });
  /** @type {import('./no-literals.d.mts').LiteralProblem[]} */
  const problems = [];
  const lineOf = (/** @type {number} */ offset) => source.slice(0, offset).split('\n').length;
  const report = (/** @type {number} */ offset, /** @type {'text' | 'expression' | 'attribute'} */ rule, /** @type {string} */ excerpt) =>
    problems.push({ path, line: lineOf(offset), rule, excerpt: excerpt.trim().replace(/\s+/g, ' ').slice(0, 80) });

  /**
   * @param {any} attr an Attribute node
   * @param {any} owner the element or component that carries it
   */
  function checkAttribute(attr, owner) {
    const name = String(attr.name);
    const isComponent = owner.type === 'Component' || owner.type === 'SvelteComponent';
    const tag = isComponent ? '' : String(owner.name ?? '').toLowerCase();
    /** A static `type` of button, submit or reset; a dynamic or missing `type` is not flagged. */
    const shownValue =
      !isComponent &&
      name === 'value' &&
      tag === 'input' &&
      (owner.attributes ?? []).some(
        (/** @type {any} */ a) =>
          a.type === 'Attribute' &&
          a.name === 'type' &&
          staticText(a.value) !== null &&
          VALUE_SHOWN_INPUT_TYPES.includes(String(staticText(a.value)).trim().toLowerCase()),
      );
    const textual = shownValue || (isComponent
      ? COMPONENT_TEXT_PROPS.includes(name) || name.startsWith('aria-')
      : LITERAL_ATTRIBUTES.includes(name) ||
        (Object.hasOwn(ELEMENT_TEXT_ATTRIBUTES, name) &&
          /** @type {Record<string, string[]>} */ (ELEMENT_TEXT_ATTRIBUTES)[name]?.includes(tag) === true));
    if (!textual || attr.value === true) return;
    const parts = Array.isArray(attr.value) ? attr.value : [attr.value];
    for (const part of parts) {
      const pieces = part.type === 'Text' ? [part.data] : part.type === 'ExpressionTag' ? literalPieces(part.expression) : [];
      for (const piece of pieces) if (isProblem(piece)) report(part.start, 'attribute', `${name}="${piece}"`);
    }
  }

  /** @param {any} node */
  function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    switch (node.type) {
      case 'Text':
        if (isProblem(node.data)) report(node.start, 'text', node.data);
        return;
      case 'ExpressionTag':
        for (const piece of literalPieces(node.expression)) if (isProblem(piece)) report(node.start, 'expression', piece);
        return;
      case 'HtmlTag':
        for (const piece of deepStrings(node.expression)) if (isProblem(piece)) report(node.start, 'expression', piece);
        return;
      case 'ConstTag':
        for (const d of node.declaration?.declarations ?? []) {
          for (const piece of literalPieces(d.init)) if (isProblem(piece)) report(node.start, 'expression', piece);
        }
        return;
      case 'Comment':
        return;
    }
    for (const attr of node.attributes ?? []) if (attr.type === 'Attribute') checkAttribute(attr, node);
    if (node.type === 'EachBlock') {
      for (const piece of literalPieces(node.expression)) if (isProblem(piece)) report(node.start, 'expression', piece);
    }
    // Directives, @const, @html and the like hold JS, not markup; only markup containers are descended into.
    for (const key of ['fragment', 'nodes', 'children', 'consequent', 'alternate', 'body', 'fallback', 'pending', 'then', 'catch']) {
      if (key in node) walk(node[key]);
    }
  }

  walk(ast.fragment);
  return problems;
}

/** @param {string} dir @returns {string[]} */
function svelteFiles(dir) {
  if (!existsSync(dir)) return [];
  const found = [];
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) found.push(...svelteFiles(full));
    else if (name.endsWith('.svelte')) found.push(full);
  }
  return found;
}

function main() {
  const files = ROOTS.flatMap((root) => svelteFiles(join(REPO_ROOT, root)));
  // A wrong root must fail loudly, never pass by finding nothing.
  if (files.length === 0 && existsSync(join(REPO_ROOT, 'src/routes'))) {
    console.error('no-literals: found no .svelte files although src/routes exists; the scan roots are wrong.');
    process.exit(1);
  }
  const problems = files.flatMap((file) => scanSvelte(relative(REPO_ROOT, file), readFileSync(file, 'utf8')));
  for (const p of problems) console.error(`${p.path}:${p.line} [${p.rule}] ${p.excerpt}`);
  if (problems.length > 0) {
    console.error(`no-literals: ${problems.length} problem(s). Move each string into messages/en-GB.json and call t().`);
    process.exit(1);
  }
  console.log(`no-literals: ${files.length} files clean`);
}

const entry = process.argv[1];
if (entry && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entry)) main();
