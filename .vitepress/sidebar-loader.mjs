import { readFileSync, statSync, realpathSync } from 'fs';
import { resolve, dirname, sep } from 'path';
import { parse } from '@babel/parser';

const MAX_IMPORT_DEPTH = 5;
// Extensions tried when resolving a relative import like './gen-docs/_sidebar'.
const IMPORT_EXTS = ['', '.json', '.ts', '.js'];

// Builds a sidebar loader bound to a single `root` directory. Everything the
// loader reads must resolve to a regular file inside `root` — a relative import
// in a legacy sidebar can only pull in other files from the copied external
// content, never escape to an arbitrary path on the build machine. When
// `failOnError` is set (CI), a broken/unparseable/missing sidebar fails the
// build instead of silently degrading to an empty sidebar.
export function createSidebarLoader({ root, failOnError = false }) {
  // Canonicalize the root once so a symlinked parent (e.g. /var -> /private/var
  // on macOS) does not cause false "escapes root" rejections below.
  let canonicalRoot;
  try {
    canonicalRoot = realpathSync(root);
  } catch {
    canonicalRoot = resolve(root);
  }

  // Names of modules still shipping a legacy JS/TS sidebar; reported once by the
  // caller as a single migration reminder after all sidebars are loaded.
  const legacySidebars = [];

  function sidebarError(message) {
    if (failOnError) {
      throw new Error(`[sidebar] ${message}`);
    }
    console.error(`[sidebar] ${message} — sidebar will be empty.`);
    return [];
  }

  // Given candidate absolute paths, returns the canonical (symlinks resolved)
  // path of the first one that is an existing *regular file* inside the root.
  // Never reads file contents, so a non-regular file (a directory, or a device
  // like /dev/zero) can never hang or bloat the build. Throws if a candidate
  // exists but resolves — via path or symlink — outside the root. Returns null
  // if none of the candidates exist.
  function resolveSafePath(candidates) {
    for (const candidate of candidates) {
      let stat;
      try {
        // statSync follows symlinks; a broken symlink surfaces as ENOENT.
        stat = statSync(candidate);
      } catch (err) {
        if (err.code === 'ENOENT') continue;
        throw err;
      }
      // Skip anything that is not a plain file: directories, FIFOs, and
      // character devices such as /dev/zero (which would otherwise be read
      // forever on the line below).
      if (!stat.isFile()) continue;
      const real = realpathSync(candidate);
      if (real !== canonicalRoot && !real.startsWith(canonicalRoot + sep)) {
        throw new Error(`"${candidate}" escapes external-content root`);
      }
      return real;
    }
    return null;
  }

  // Candidate files for a resolved import base, most-specific first. Besides the
  // plain extensions this also covers two shapes a module team hits on a normal
  // refactor: a `.js` specifier that points at a `.ts` file, and a folder import
  // resolved through its index file.
  function candidatePaths(resolvedBase) {
    const paths = IMPORT_EXTS.map((ext) => resolvedBase + ext);
    if (resolvedBase.endsWith('.js')) {
      paths.push(resolvedBase.slice(0, -'.js'.length) + '.ts');
    }
    for (const ext of ['.json', '.ts', '.js']) {
      paths.push(`${resolvedBase}/index${ext}`);
    }
    return paths;
  }

  // Turns a Babel AST node into a plain JS value WITHOUT executing any code.
  // Only pure literals are accepted. A reference to a locally-imported module
  // (e.g. `items: commandsSidebar`) or a local constant is resolved by statically
  // parsing it too; anything else (function call, spread, dynamic expression, ...)
  // throws.
  function literalFromNode(node, ctx) {
    switch (node.type) {
      case 'StringLiteral':
      case 'NumericLiteral':
      case 'BooleanLiteral':
        return node.value;
      case 'NullLiteral':
        return null;
      case 'TemplateLiteral':
        if (node.expressions.length === 0) {
          return node.quasis[0].value.cooked;
        }
        throw new Error('template literal with embedded expression');
      case 'UnaryExpression':
        if (node.operator === '-') return -literalFromNode(node.argument, ctx);
        if (node.operator === '+') return +literalFromNode(node.argument, ctx);
        throw new Error(`unsupported unary operator "${node.operator}"`);
      // Unwrap TypeScript-only wrappers that carry no runtime value:
      // `x as const`, `x satisfies T`, `x!`, and `(x)`.
      case 'TSAsExpression':
      case 'TSSatisfiesExpression':
      case 'TSNonNullExpression':
      case 'ParenthesizedExpression':
        return literalFromNode(node.expression, ctx);
      case 'ArrayExpression':
        return node.elements.map((el) => {
          if (el === null) throw new Error('sparse array element');
          if (el.type === 'SpreadElement') throw new Error('spread element');
          return literalFromNode(el, ctx);
        });
      case 'ObjectExpression': {
        const obj = {};
        for (const prop of node.properties) {
          if (prop.type !== 'ObjectProperty') {
            throw new Error(`unsupported property "${prop.type}"`);
          }
          if (prop.computed) throw new Error('computed object key');
          let key;
          if (prop.key.type === 'Identifier') {
            key = prop.key.name;
          } else if (prop.key.type === 'StringLiteral') {
            key = prop.key.value;
          } else if (prop.key.type === 'NumericLiteral') {
            key = String(prop.key.value);
          } else {
            throw new Error(`unsupported key type "${prop.key.type}"`);
          }
          obj[key] = literalFromNode(prop.value, ctx);
        }
        return obj;
      }
      case 'Identifier': {
        const binding = ctx.imports.get(node.name);
        if (binding) return resolveImportedExport(binding, ctx);
        if (ctx.localVars.has(node.name)) {
          if (ctx.resolving.has(node.name)) {
            throw new Error(`circular reference to "${node.name}"`);
          }
          ctx.resolving.add(node.name);
          try {
            return literalFromNode(ctx.localVars.get(node.name), ctx);
          } finally {
            ctx.resolving.delete(node.name);
          }
        }
        throw new Error(`unresolved identifier "${node.name}"`);
      }
      default:
        throw new Error(`non-literal expression "${node.type}"`);
    }
  }

  // Collects import bindings of a parsed module: localName -> { source, imported }.
  function collectImports(ast) {
    const imports = new Map();
    for (const node of ast.program.body) {
      if (node.type !== 'ImportDeclaration') continue;
      for (const spec of node.specifiers) {
        if (spec.type === 'ImportDefaultSpecifier') {
          imports.set(spec.local.name, {
            source: node.source.value,
            imported: 'default',
          });
        } else if (spec.type === 'ImportSpecifier') {
          imports.set(spec.local.name, {
            source: node.source.value,
            imported:
              spec.imported.type === 'Identifier'
                ? spec.imported.name
                : spec.imported.value,
          });
        }
        // Namespace imports (`import * as x`) are unsupported and will surface
        // as an "unresolved identifier" if referenced.
      }
    }
    return imports;
  }

  // Collects top-level `const`/`let`/`var` (and `export const`) bindings:
  // localName -> init AST node. Lets `const sidebar = [...]; export default sidebar`
  // resolve without executing anything.
  function collectLocalVars(ast) {
    const vars = new Map();
    for (const node of ast.program.body) {
      let decl = null;
      if (node.type === 'VariableDeclaration') {
        decl = node;
      } else if (
        node.type === 'ExportNamedDeclaration' &&
        node.declaration &&
        node.declaration.type === 'VariableDeclaration'
      ) {
        decl = node.declaration;
      }
      if (!decl) continue;
      for (const d of decl.declarations) {
        if (d.id.type === 'Identifier' && d.init) {
          vars.set(d.id.name, d.init);
        }
      }
    }
    return vars;
  }

  // Resolves a relative import binding to the exported literal of the target
  // file, which is parsed statically (never executed) and must live inside the
  // root.
  function resolveImportedExport(binding, ctx) {
    if (ctx.depth >= MAX_IMPORT_DEPTH) {
      throw new Error('import nesting too deep');
    }
    const { source, imported } = binding;
    if (!source.startsWith('./') && !source.startsWith('../')) {
      throw new Error(`non-relative import "${source}"`);
    }
    const resolvedBase = resolve(ctx.dir, source);
    const filePath = resolveSafePath(candidatePaths(resolvedBase));
    if (!filePath) throw new Error(`cannot resolve import "${source}"`);
    return loadModuleExport(filePath, imported, ctx.depth + 1);
  }

  // Reads a JS/TS/JSON module file as DATA and statically evaluates one of its
  // exports. The file is never imported or executed, so malicious top-level
  // code in an external repo cannot run here. `filePath` must already be a
  // validated path returned by resolveSafePath.
  function loadModuleExport(filePath, exportName, depth) {
    const src = readFileSync(filePath, 'utf8');

    if (filePath.endsWith('.json')) {
      if (exportName !== 'default') {
        throw new Error(`JSON module has no named export "${exportName}"`);
      }
      return JSON.parse(src);
    }

    const ast = parse(src, { sourceType: 'module', plugins: ['typescript'] });
    const ctx = {
      imports: collectImports(ast),
      localVars: collectLocalVars(ast),
      resolving: new Set(),
      dir: dirname(filePath),
      depth,
    };

    for (const node of ast.program.body) {
      if (exportName === 'default' && node.type === 'ExportDefaultDeclaration') {
        return literalFromNode(node.declaration, ctx);
      }
      if (node.type === 'ExportNamedDeclaration') {
        // export const NAME = [...]
        if (
          node.declaration &&
          node.declaration.type === 'VariableDeclaration'
        ) {
          for (const d of node.declaration.declarations) {
            if (d.id.type === 'Identifier' && d.id.name === exportName) {
              return literalFromNode(d.init, ctx);
            }
          }
        }
        // export { NAME } and export { NAME } from './other'
        for (const spec of node.specifiers ?? []) {
          if (spec.type !== 'ExportSpecifier') continue;
          const exportedName =
            spec.exported.type === 'Identifier'
              ? spec.exported.name
              : spec.exported.value;
          if (exportedName !== exportName) continue;
          const localName =
            spec.local.type === 'Identifier'
              ? spec.local.name
              : spec.local.value;
          // Re-export from another module: resolve from that source, not from
          // this file's own imports.
          if (node.source) {
            return resolveImportedExport(
              { source: node.source.value, imported: localName },
              ctx,
            );
          }
          return literalFromNode({ type: 'Identifier', name: localName }, ctx);
        }
      }
    }
    throw new Error(`export "${exportName}" not found`);
  }

  // Loads a module's sidebar. Prefers the inert _sidebar.json; falls back to a
  // legacy _sidebar.{ts,js} parsed as data (never executed) with a migration
  // notice. Any failure is reported via sidebarError (fatal in CI, empty
  // fallback locally).
  function readSidebar(repoName) {
    const base = resolve(root, `${repoName}/docs/user`);

    // Recommended format: inert JSON, parsed directly.
    const jsonPath = resolveSafePath([`${base}/_sidebar.json`]);
    if (jsonPath) {
      try {
        const data = JSON.parse(readFileSync(jsonPath, 'utf8'));
        if (!Array.isArray(data)) {
          throw new Error('_sidebar.json is not an array');
        }
        return data;
      } catch (err) {
        return sidebarError(
          `${repoName}: _sidebar.json is present but invalid (${err.message})`,
        );
      }
    }

    // Legacy format: JS/TS module read as text and parsed via AST, never run.
    for (const name of ['_sidebar.ts', '_sidebar.js', '_sidebar']) {
      const filePath = resolveSafePath([`${base}/${name}`]);
      if (!filePath) continue;
      legacySidebars.push(repoName);
      try {
        const data = loadModuleExport(filePath, 'default', 0);
        if (!Array.isArray(data)) {
          throw new Error('default export is not an array');
        }
        return data;
      } catch (err) {
        return sidebarError(
          `${repoName}: "${name}" could not be statically parsed (${err.message}). ` +
            `Migrate it to _sidebar.json`,
        );
      }
    }

    return sidebarError(
      `${repoName}: no _sidebar.json or _sidebar.{ts,js} found`,
    );
  }

  return { readSidebar, legacySidebars };
}
