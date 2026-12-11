/**
 * COMMON-R6 §1: unified AST-based import-boundary gate for Paseo plugins.
 *
 * Mirrors the Paseo 0.20.3 compiler boundary (plugins/compiler-build.js):
 *  - client-reachable files must never import Node builtins at runtime;
 *  - every non-exempt external package must be declared in package.json;
 *  - `@getpaseo/client` is NOT host-exempt (even `import type` needs a
 *    declaration), `@getpaseo/protocol` is exempt for type-only imports.
 *
 * Parsing uses the TypeScript AST (TSX/JSX aware) — never regex stripping, so
 * apostrophes in JSX text and pseudo-imports inside comments/strings cannot
 * cause false positives. Both entry graphs (index.server.* / index.client.*)
 * are walked through local relative imports, including TS ESM `.js`/`.mjs`
 * suffix mappings.
 *
 * CLI: `node scripts/check-import-boundary.mjs` — exit 0 with a scan summary,
 * or exit 1 with one stderr line per violation. Also imported by release.mjs'
 * pre-release gate and by scripts/check-import-boundary.test.mjs.
 */
import ts from "typescript";
import { isBuiltin } from "node:module";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Always exempt on both runtimes, for runtime AND type-only imports. */
const ALWAYS_EXEMPT = new Set([
  "@getpaseo/plugin",
  "zod",
  "react",
  "react-native",
  "@tanstack/react-query",
  "@types/node",
]);
/** Exempt ONLY when isTypeOnly === true. */
const TYPE_ONLY_EXEMPT = new Set(["@getpaseo/protocol"]);

const DECLARATION_FIELDS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
];

/** @scope/pkg keeps two segments; anything else keeps the first. */
function packageName(specifier) {
  if (specifier.startsWith("@")) {
    const parts = specifier.split("/");
    return parts.length >= 2 ? parts[0] + "/" + parts[1] : specifier;
  }
  return specifier.split("/")[0];
}

function scriptKindFor(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".tsx") return ts.ScriptKind.TSX;
  if (ext === ".jsx") return ts.ScriptKind.JSX;
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/**
 * Extract every import/re-export node with its isTypeOnly flag via the TS AST:
 * ImportDeclaration, ExportDeclaration, import("…")/require("…") calls and
 * ImportTypeNode (`typeof import("…")` / `import("…").Type`).
 */
function extractImports(filePath, source) {
  const sourceFile = ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(filePath),
  );
  const imports = [];
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      let isTypeOnly = Boolean(clause?.isTypeOnly);
      // `import { type A, type B }` with no default import is type-only too.
      if (
        !isTypeOnly &&
        clause &&
        !clause.name &&
        clause.namedBindings &&
        ts.isNamedImports(clause.namedBindings)
      ) {
        isTypeOnly =
          clause.namedBindings.elements.length > 0 &&
          clause.namedBindings.elements.every((element) => element.isTypeOnly);
      }
      imports.push({ specifier: node.moduleSpecifier.text, isTypeOnly });
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      imports.push({
        specifier: node.moduleSpecifier.text,
        isTypeOnly: Boolean(node.isTypeOnly),
      });
    } else if (
      ts.isCallExpression(node) &&
      node.arguments.length >= 1 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      const expression = node.expression;
      if (
        expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(expression) && expression.text === "require")
      ) {
        imports.push({ specifier: node.arguments[0].text, isTypeOnly: false });
      }
    } else if (ts.isImportTypeNode(node)) {
      const argument = node.argument;
      if (ts.isLiteralTypeNode(argument) && ts.isStringLiteral(argument.literal)) {
        imports.push({ specifier: argument.literal.text, isTypeOnly: true });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return imports;
}

const RESOLVE_SUFFIXES = ["", ".ts", ".tsx", ".js", ".mjs", "/index.ts", "/index.tsx"];

/** Resolve a relative specifier; also maps TS ESM `.js`/`.mjs` to `.ts`/`.tsx`. */
function resolveLocal(fromFile, specifier) {
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [base];
  const stripped = base.replace(/\.(js|mjs)$/, "");
  if (stripped !== base) candidates.push(stripped);
  for (const candidate of candidates) {
    for (const suffix of RESOLVE_SUFFIXES) {
      const full = candidate + suffix;
      if (existsSync(full) && statSync(full).isFile()) return full;
    }
  }
  return null;
}

function isRelative(specifier) {
  return specifier.startsWith("./") || specifier.startsWith("../");
}

/** Recursively collect every locally reachable source file from one entry. */
function collectReachable(entry) {
  const visited = new Set();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.shift();
    if (visited.has(file)) continue;
    visited.add(file);
    const source = readFileSync(file, "utf8");
    for (const item of extractImports(file, source)) {
      if (!isRelative(item.specifier)) continue;
      const resolved = resolveLocal(file, item.specifier);
      if (resolved && !visited.has(resolved)) queue.push(resolved);
    }
  }
  return visited;
}

function findEntry(root, names) {
  for (const name of names) {
    const full = path.join(root, name);
    if (existsSync(full) && statSync(full).isFile()) return full;
  }
  return null;
}

/**
 * Run the boundary check against a plugin root (defaults to this repository).
 * Returns { declared, entries, scannedServer, scannedClient, violations };
 * each violation carries { file, specifier, packageName, reason }.
 */
export function checkImportBoundary(root = DEFAULT_ROOT) {
  root = path.resolve(root);
  const manifest = JSON.parse(
    readFileSync(path.join(root, "package.json"), "utf8").replace(/^\uFEFF/, ""),
  );
  const declared = new Set();
  for (const field of DECLARATION_FIELDS) {
    for (const name of Object.keys(manifest[field] ?? {})) declared.add(name);
  }

  const entries = {
    server: findEntry(root, ["index.server.ts", "index.server.tsx"]),
    client: findEntry(root, ["index.client.ts", "index.client.tsx"]),
  };
  const serverFiles = entries.server ? collectReachable(entries.server) : new Set();
  const clientFiles = entries.client ? collectReachable(entries.client) : new Set();

  const relative = (file) => path.relative(root, file).split(path.sep).join("/");
  const violations = [];
  const allFiles = new Set([...serverFiles, ...clientFiles]);
  for (const file of [...allFiles].sort()) {
    const inClient = clientFiles.has(file);
    const source = readFileSync(file, "utf8");
    for (const { specifier, isTypeOnly } of extractImports(file, source)) {
      if (isRelative(specifier)) continue; // local graph edge, already walked
      if (specifier.startsWith("node:") || isBuiltin(specifier)) {
        if (inClient && !isTypeOnly) {
          violations.push({
            file: relative(file),
            specifier,
            packageName: specifier,
            reason: `client-reachable file imports Node builtin "${specifier}" at runtime; only type-only Node imports are allowed on the client side`,
          });
        }
        continue; // server side may use Node builtins freely
      }
      const pkgName = packageName(specifier);
      if (ALWAYS_EXEMPT.has(pkgName)) continue;
      if (TYPE_ONLY_EXEMPT.has(pkgName) && isTypeOnly) continue;
      if (!declared.has(pkgName)) {
        violations.push({
          file: relative(file),
          specifier,
          packageName: pkgName,
          reason: `package "${pkgName}" is not declared in package.json (${DECLARATION_FIELDS.join("/")}) and is not host-exempt${isTypeOnly ? "; type-only imports of this package still require a declaration" : ""}`,
        });
      }
    }
  }

  return {
    declared,
    entries: {
      server: entries.server ? relative(entries.server) : null,
      client: entries.client ? relative(entries.client) : null,
    },
    scannedServer: [...serverFiles].sort().map(relative),
    scannedClient: [...clientFiles].sort().map(relative),
    violations,
  };
}

const isMainModule =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMainModule) {
  try {
    const report = checkImportBoundary();
    if (report.violations.length > 0) {
      console.error(`import-boundary: FAILED with ${report.violations.length} violation(s)`);
      for (const violation of report.violations) {
        console.error(`  ${violation.file}: "${violation.specifier}" — ${violation.reason}`);
      }
      process.exitCode = 1;
    } else {
      console.log(
        `import-boundary: OK (server: ${report.scannedServer.length} files, client: ${report.scannedClient.length} files, 0 violations)`,
      );
    }
  } catch (error) {
    console.error(`import-boundary: check failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
