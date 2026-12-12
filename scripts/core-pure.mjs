// Side-effect gate for src/lib/core (M2 Task 20 review, builder call 6; spec 14 §2). vite.config.ts tells the bundler that every module under src/lib/core has no side effects
// (`sideEffects: false`), so one that nobody uses is dropped from the build. That is safe only while a core module does nothing at the top level but declare, so a module that gained a
// top-level call, assignment or control flow would be silently left out of the build. This script parses each non-test core file (TypeScript's own parser, not a regex) and fails on
// any top-level statement that is not one of:
//   - an import with something imported (a bare `import 'x'` runs the module for its effect), an export-from, `export *`;
//   - a type, interface, function, class (no static block, no impure static initialiser or computed key), enum or `declare` declaration;
//   - a const/let/var whose initialiser is pure: a literal, an object/array/template of pure parts, a function or arrow (not called), a reference or member read of a name, an
//     operator on pure operands, `new` of a pure constructor, or a call of a pure function. The allow-lists below name them; add to a list only for what a core file really needs.
// A core helper is allowed per file (`PURE_HELPERS`): a call counts only when its name is bound, in the file calling it, to the helper's own declaration (declared in that file, or
// imported by name from the file that declares it). A same-named function declared or imported from anywhere else is not the helper and fails, and so does a builtin name that the
// file has declared itself.
// `npm run purity` runs it, and `npm run check` includes it. Tests are exempt.
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

/** Constructors that only build a value (no I/O, no clock, no randomness). */
export const PURE_NEW = new Set(['Map', 'Set', 'WeakMap', 'WeakSet', 'TextEncoder', 'TextDecoder', 'Uint8Array', 'Uint16Array', 'Uint32Array', 'Int32Array', 'Float64Array', 'ArrayBuffer', 'RegExp']);

/** Functions (by dotted name) that only compute a value from their arguments. */
export const PURE_CALLS = new Set([
  'Object.freeze', 'Object.keys', 'Object.values', 'Object.entries', 'Object.fromEntries',
  'Symbol', 'Symbol.for', 'BigInt', 'Number', 'String', 'Array.from', 'Array.of', 'Array.isArray',
]);

/**
 * Core's own helpers that only compute a value from their arguments, by the file that declares them (repo-relative path without `.ts`): bytes.ts `utf8`; facts/fields.ts `req` and
 * `opt`, which build a field descriptor. Listing one is a claim a reviewer checks: it must do nothing but compute. The match is by binding (see the header), never by name alone.
 */
export const PURE_HELPERS = new Map([
  ['src/lib/core/bytes', new Set(['utf8'])],
  ['src/lib/core/facts/fields', new Set(['req', 'opt'])],
]);

const stripExt = (p) => posix.normalize(p.replaceAll('\\', '/')).replace(/\.(?:m?[jt]s)$/, '');

/** The names bound, in this file, to a helper in `PURE_HELPERS`: declared here as a function (or a const function) in the helper's own file, or imported by name from it. */
function helperBindings(sf, path) {
  const ownFile = stripExt(path);
  const own = PURE_HELPERS.get(ownFile);
  const bound = new Set();
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier) && st.moduleSpecifier.text.startsWith('.') && !st.importClause?.isTypeOnly) {
      const named = st.importClause?.namedBindings;
      const from = PURE_HELPERS.get(stripExt(posix.join(posix.dirname(ownFile), st.moduleSpecifier.text)));
      if (from && named && ts.isNamedImports(named)) for (const el of named.elements) if (!el.isTypeOnly && from.has((el.propertyName ?? el.name).text)) bound.add(el.name.text);
    } else if (own && ts.isFunctionDeclaration(st) && st.name && st.body && own.has(st.name.text)) bound.add(st.name.text);
    else if (own && ts.isVariableStatement(st) && (st.declarationList.flags & ts.NodeFlags.Const) !== 0) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && own.has(d.name.text) && d.initializer && (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer))) bound.add(d.name.text);
      }
    }
  }
  return bound;
}

/** Every name the file binds at the top level (imports, functions, variables, classes, enums). */
function declaredNames(sf) {
  const names = new Set();
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st) && st.importClause) {
      const c = st.importClause;
      if (c.name) names.add(c.name.text);
      if (c.namedBindings) {
        if (ts.isNamespaceImport(c.namedBindings)) names.add(c.namedBindings.name.text);
        else for (const el of c.namedBindings.elements) names.add(el.name.text);
      }
    } else if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st) || ts.isEnumDeclaration(st)) && st.name) names.add(st.name.text);
    else if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name)) names.add(d.name.text);
  }
  return names;
}

// The file being scanned (scanPurity is synchronous, so one scan at a time): which names are helpers there, and which are the file's own declarations (not builtins).
let helpersHere = new Set();
let declaredHere = new Set();
const rootOf = (name) => name.split('.')[0];

const dotted = (e) => {
  if (ts.isIdentifier(e)) return e.text;
  if (ts.isPropertyAccessExpression(e)) {
    const left = dotted(e.expression);
    return left === null ? null : `${left}.${e.name.text}`;
  }
  return null;
};

/** Why `e` is not a pure expression, or null when it is. */
function impure(e) {
  if (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isNonNullExpression(e) || ts.isTypeAssertionExpression(e)) return impure(e.expression);
  switch (e.kind) {
    case ts.SyntaxKind.NumericLiteral:
    case ts.SyntaxKind.BigIntLiteral:
    case ts.SyntaxKind.StringLiteral:
    case ts.SyntaxKind.NoSubstitutionTemplateLiteral:
    case ts.SyntaxKind.RegularExpressionLiteral:
    case ts.SyntaxKind.TrueKeyword:
    case ts.SyntaxKind.FalseKeyword:
    case ts.SyntaxKind.NullKeyword:
    case ts.SyntaxKind.Identifier:
    case ts.SyntaxKind.ThisKeyword:
    case ts.SyntaxKind.ArrowFunction:
    case ts.SyntaxKind.FunctionExpression:
      return null;
  }
  if (ts.isTemplateExpression(e)) return e.templateSpans.map((s) => impure(s.expression)).find((x) => x !== null) ?? null;
  if (ts.isArrayLiteralExpression(e)) return e.elements.map((x) => (ts.isSpreadElement(x) ? impure(x.expression) : impure(x))).find((x) => x !== null) ?? null;
  if (ts.isObjectLiteralExpression(e)) {
    for (const p of e.properties) {
      if (ts.isPropertyAssignment(p)) {
        if (ts.isComputedPropertyName(p.name)) {
          const w = impure(p.name.expression);
          if (w) return w;
        }
        const w = impure(p.initializer);
        if (w) return w;
      } else if (ts.isSpreadAssignment(p)) {
        const w = impure(p.expression);
        if (w) return w;
      } else if (ts.isComputedPropertyName(p.name ?? p)) return 'a computed key';
    }
    return null;
  }
  if (ts.isPropertyAccessExpression(e)) return impure(e.expression);
  if (ts.isElementAccessExpression(e)) return impure(e.expression) ?? impure(e.argumentExpression);
  if (ts.isPrefixUnaryExpression(e)) return e.operator === ts.SyntaxKind.PlusPlusToken || e.operator === ts.SyntaxKind.MinusMinusToken ? 'an increment' : impure(e.operand);
  if (ts.isTypeOfExpression(e) || ts.isVoidExpression(e)) return impure(e.expression);
  if (ts.isBinaryExpression(e)) {
    if (e.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && e.operatorToken.kind <= ts.SyntaxKind.LastAssignment) return 'an assignment';
    return impure(e.left) ?? impure(e.right);
  }
  if (ts.isConditionalExpression(e)) return impure(e.condition) ?? impure(e.whenTrue) ?? impure(e.whenFalse);
  if (ts.isNewExpression(e)) {
    const name = dotted(e.expression);
    if (name === null || !PURE_NEW.has(name) || declaredHere.has(rootOf(name))) return `new ${e.expression.getText()}(...)`;
    return (e.arguments ?? []).map(impure).find((x) => x !== null) ?? null;
  }
  if (ts.isCallExpression(e)) {
    const name = dotted(e.expression);
    const builtin = name !== null && PURE_CALLS.has(name) && !declaredHere.has(rootOf(name));
    if (name === null || !(builtin || helpersHere.has(name))) return `a call of ${e.expression.getText()}(...)`;
    return e.arguments.map(impure).find((x) => x !== null) ?? null;
  }
  if (ts.isClassExpression(e)) return classImpure(e);
  return ts.SyntaxKind[e.kind] ? `an expression (${ts.SyntaxKind[e.kind]})` : 'an expression';
}

/** A class runs code at definition for its heritage expression, static blocks, static field initialisers and computed keys. */
function classImpure(c) {
  for (const h of c.heritageClauses ?? []) for (const t of h.types) if (h.token === ts.SyntaxKind.ExtendsKeyword) {
    const w = impure(t.expression);
    if (w) return `class heritage: ${w}`;
  }
  for (const m of c.members) {
    if (ts.isClassStaticBlockDeclaration(m)) return 'a static block';
    if (m.name && ts.isComputedPropertyName(m.name)) {
      const w = impure(m.name.expression);
      if (w) return `a computed key: ${w}`;
    }
    const isStatic = (ts.getCombinedModifierFlags(m) & ts.ModifierFlags.Static) !== 0;
    if (isStatic && ts.isPropertyDeclaration(m) && m.initializer) {
      const w = impure(m.initializer);
      if (w) return `a static initialiser: ${w}`;
    }
  }
  return null;
}

/** @returns {import('./core-pure.d.mts').PurityProblem[]} */
export function scanPurity(path, text) {
  const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  helpersHere = helperBindings(sf, path);
  declaredHere = declaredNames(sf);
  const problems = [];
  const at = (node, why) => {
    const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    problems.push({ path, line: line + 1, why, excerpt: node.getText(sf).split('\n')[0].slice(0, 120) });
  };
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st)) {
      if (!st.importClause) at(st, "a bare import runs a module for its effect ('import \"x\"')");
    } else if (ts.isExportDeclaration(st) || ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st) || ts.isFunctionDeclaration(st) || ts.isEmptyStatement(st) || ts.isImportEqualsDeclaration(st)) {
      // declarations only
    } else if (ts.isEnumDeclaration(st)) {
      const w = st.members.map((m) => (m.initializer ? impure(m.initializer) : null)).find((x) => x !== null);
      if (w) at(st, `an enum initialiser: ${w}`);
    } else if (ts.isClassDeclaration(st)) {
      const w = classImpure(st);
      if (w) at(st, w);
    } else if (ts.isModuleDeclaration(st)) {
      if ((ts.getCombinedModifierFlags(st) & ts.ModifierFlags.Ambient) === 0) at(st, 'a namespace runs code');
    } else if (ts.isVariableStatement(st)) {
      if ((ts.getCombinedModifierFlags(st.declarationList) & ts.ModifierFlags.Ambient) !== 0 || st.modifiers?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword)) continue;
      for (const d of st.declarationList.declarations) {
        if (!d.initializer) continue;
        const w = impure(d.initializer);
        if (w) at(d, `a top-level initialiser with an effect: ${w}`);
      }
    } else if (ts.isExportAssignment(st)) {
      const w = impure(st.expression);
      if (w) at(st, `an export default with an effect: ${w}`);
    } else at(st, `a top-level statement that is not a declaration (${ts.SyntaxKind[st.kind]})`);
  }
  return problems;
}

/** The layer vite.config.ts marks side-effect free. */
export const PURE_ROOT = 'src/lib/core';

function files(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return files(p);
    return e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') && !e.name.endsWith('.d.ts') ? [p] : [];
  });
}

function main() {
  const all = files(PURE_ROOT);
  const problems = all.flatMap((f) => scanPurity(f, readFileSync(f, 'utf8')));
  for (const p of problems) console.error(`${p.path}:${p.line} ${p.why}\n    ${p.excerpt}`);
  if (problems.length > 0) {
    console.error(`core-pure: ${problems.length} top-level side effect(s) in ${PURE_ROOT}, which vite.config.ts marks side-effect free. Move the work into a function.`);
    process.exit(1);
  }
  console.log(`core-pure: ${all.length} files under ${PURE_ROOT} do nothing at the top level but declare`);
}

const entry = process.argv[1];
if (entry && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entry)) main();
