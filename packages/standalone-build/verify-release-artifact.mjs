#!/usr/bin/env node
/**
 * Fail-closed release artifact audit for wp-starter-kit consumer plugins.
 *
 * NOTE (plan 02 §1.2): this is the Phase-A *static* auditor (out-of-pipeline
 * ZIPs, dev-vendor leakage, php -l, DocBlock, coexistence). The canonical
 * Phase-B *runtime behavior* gate is `lydian release-gate --config
 * release-gate.yaml --format wpdev-receipt-v2` with driver `wp-runtime`,
 * which installs the exact dist/*.zip in a clean WP and asserts
 * `running_build_id` + empty debug.log. Both gates must pass; this file
 * never replaces the Lydian engine — it feeds the same
 * artifact_digest/running_build_id contract.
 *
 * Why this gate exists (proven production incidents):
 *
 * 1. Out-of-pipeline ZIPs reached production. A consumer ZIP was produced by
 *    zipping the dev tree directly (it shipped the full dev vendor tree —
 *    phpunit/phpstan/rector/polyfills — with eager autoload.files entries,
 *    composer.lock, tests/, dev/, .husky/, and no artifact-manifest.json).
 *    Nothing in the deploy path rejected it because the canonical assembler
 *    gates only run when the assembler itself produces the ZIP.
 *
 * 2. Cross-plugin global symbol collisions fatal WordPress at activation.
 *    WordPress loads active plugins in alphabetical folder order. A merged
 *    sibling plugin that runs `class_alias('TLDB_X', 'Legacy_X')` at load
 *    time bricks every request (and fails `plugin_sandbox_scrape()`) when a
 *    second plugin declares the real `class Legacy_X` and loads later. The
 *    activation request dies with "Plugin could not be activated because it
 *    triggered a fatal error" — sometimes once (order dependent), sometimes
 *    permanently (both active).
 *
 * This auditor is the single pre-deploy gate that rejects both classes of
 * broken artifacts BEFORE they touch a live site. Philosophy follows the
 * deployment SOP: fail-closed, structured report, non-zero exit on any
 * fatal finding.
 *
 * Usage:
 *   node verify-release-artifact.mjs <path-to-zip-or-dir> [options]
 *
 * Options:
 *   --plugins-dir=<dir>   Sibling plugin directory for coexistence scanning
 *   --php-bin=<bin>       PHP binary for `php -l` lint (default: php)
 *   --allow-unmanifested  Downgrade missing artifact-manifest.json to warning
 *                         (legacy artifacts; still audited for content)
 *   --skip-lint           Skip the PHP syntax lint pass
 *   --json                Emit the machine-readable report instead of text
 *
 * Exit codes: 0 = passed, 1 = one or more fatal findings.
 */

import { existsSync, readFileSync, readdirSync, rmSync, statSync, mkdtempSync, realpathSync } from "node:fs";
import { spawnSync } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Packages that must never ship in a production artifact vendor tree.
const DEV_VENDOR_PACKAGES = [
  "phpunit/phpunit",
  "phpstan/phpstan",
  "rector/rector",
  "yoast/phpunit-polyfills",
  "wpdev/plugin-core-test",
  "sebastian",
  "phar-io",
  "theseer",
  "myclabs",
  "nikic/php-parser",
  "phpdocumentor",
  "phpspec",
  "webmozart",
  "spatie/phpunit-watcher",
];

// Top-level paths a clean artifact must not ship.
const FORBIDDEN_TOP_LEVEL = [
  "composer.lock",
  "package-lock.json",
  "phpunit.xml.dist",
  "phpunit.xml",
  ".phpunit.result.cache",
  ".husky",
  ".github",
  ".git",
  ".idea",
  "node_modules",
  "tests",
  "dev",
];

// Top-level paths that indicate a sloppy build (warning only).
const WARN_TOP_LEVEL = [
  ".DS_Store",
  "test-results",
  "playwright.config.js",
  "commitlint.config.cjs",
  ".eslintrc.cjs",
  ".prettierignore",
  ".editorconfig",
];

function parseArgs(argv) {
  const opts = {
    target: null,
    pluginsDir: null,
    phpBin: process.env.WPDEV_PHP_BIN || "php",
    allowUnmanifested: false,
    skipLint: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--plugins-dir=")) opts.pluginsDir = path.resolve(arg.slice("--plugins-dir=".length));
    else if (arg.startsWith("--php-bin=")) opts.phpBin = arg.slice("--php-bin=".length);
    else if (arg === "--allow-unmanifested") opts.allowUnmanifested = true;
    else if (arg === "--skip-lint") opts.skipLint = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else if (!arg.startsWith("--") && !opts.target) opts.target = path.resolve(arg);
    else if (arg.startsWith("--")) throw new Error(`Unknown option '${arg}'`);
  }
  if (!opts.help && !opts.target) throw new Error("Target ZIP or directory is required");
  return opts;
}

function isZip(filePath) {
  return /\.zip$/i.test(filePath) && statSync(filePath).isFile();
}

/** Extract a ZIP into destDir via the system unzip binary. */
function extractZip(zipPath, destDir) {
  const res = spawnSync("unzip", ["-q", zipPath, "-d", destDir], { encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`Failed to extract ZIP (${zipPath}): ${(res.stderr || res.stdout || "").trim()}`);
  }
}

/** The single plugin folder inside an extracted artifact root. */
function resolveArtifactRoot(extractDir) {
  const entries = readdirSync(extractDir, { withFileTypes: true }).filter((e) => !e.name.startsWith("."));
  if (entries.length === 1 && entries[0].isDirectory()) return path.join(extractDir, entries[0].name);
  return extractDir;
}

function walkFiles(root) {
  const out = [];
  const stack = [{ dir: root, rel: "" }];
  while (stack.length > 0) {
    const item = stack.pop();
    if (!item) continue;
    const { dir, rel } = item;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      const childDir = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === ".git") continue;
        stack.push({ dir: childDir, rel: childRel });
      } else if (entry.isFile()) {
        out.push(childRel);
      }
    }
  }
  return out;
}

/** Strip comments (keep string literals) — for quoted-name scans. */
function stripPhpComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1")
    .replace(/#[^\n]*/g, "");
}

/** Strip comments and string literals so declaration regexes see code only. */
function stripPhpNoise(source) {
  return stripPhpComments(source).replace(/(['"])(?:\\.|(?!\1)[^\\])*\1/g, "''");
}

const GLOBAL_DECL_RE = /(?:^|[\n;{}]|\?>|<\?php)\s*(?:abstract\s+|final\s+|readonly\s+)*(class|interface|trait|enum)\s+([A-Za-z_]\w*)/gi;
const GLOBAL_FUNC_RE = /(?:^|[\n;{}]|\?>|<\?php)\s*(?:abstract\s+|final\s+)*function\s+([A-Za-z_]\w*)\s*\(/gi;
const CLASS_ALIAS_RE = /class_alias\s*\(/i;
const NAMESPACE_RE = /(?:^|[\n;{}]|\?>|<\?php)\s*namespace\s+[\w\\]+\s*;/i;

/**
 * Length-preserving code view: comments and string contents blanked to
 * spaces (quote characters and newlines kept), plus the string-literal
 * spans with decoded values. Offsets in the view align with the input, so
 * declaration positions and guard ranges can be compared directly.
 * Braces remaining in the view are structural.
 */
function blankPhpCodeView(src) {
  const view = src.split("");
  const stringSpans = [];
  const blank = (from, to) => {
    for (let j = from; j < to && j < view.length; j++) {
      if (view[j] !== "\n") view[j] = " ";
    }
  };
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === "<" && src.startsWith("<<<", i)) {
      // Heredoc/nowdoc bodies are string content, not code: an unmatched
      // brace or a `class` keyword inside one must not shift brace depth or
      // fabricate declarations. Blank through the closing marker line
      // (indented terminators are valid since PHP 7.3).
      const open = /^<<<[ \t]*(?:'([A-Za-z_]\w*)'|"([A-Za-z_]\w*)"|([A-Za-z_]\w*))[ \t]*\r?\n/.exec(src.slice(i));
      if (open) {
        const label = open[1] || open[2] || open[3];
        const bodyStart = i + open[0].length;
        const closeMatch = new RegExp(`^[ \\t]*${label};?[ \\t]*\\r?$`, "m").exec(src.slice(bodyStart));
        const end = closeMatch ? bodyStart + closeMatch.index + closeMatch[0].length : src.length;
        blank(i, end);
        i = end;
        continue;
      }
    }
    if (c === "'" || c === '"') {
      const start = i;
      const quote = c;
      i++;
      let value = "";
      while (i < src.length) {
        if (src[i] === "\\") { value += src[i + 1] ?? ""; i += 2; continue; }
        if (src[i] === quote) break;
        value += src[i];
        i++;
      }
      const end = Math.min(i + 1, src.length);
      stringSpans.push({ start, end, value });
      blank(start + 1, Math.max(start + 1, end - 1));
      i = end;
      continue;
    }
    if (c === "/" && src[i + 1] === "/") {
      let j = i;
      while (j < src.length && src[j] !== "\n") j++;
      blank(i, j);
      i = j;
      continue;
    }
    if (c === "#") {
      let j = i;
      while (j < src.length && src[j] !== "\n") j++;
      blank(i, j);
      i = j;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      const close = src.indexOf("*/", i + 2);
      const stop = close === -1 ? src.length : close + 2;
      blank(i, stop);
      i = stop;
      continue;
    }
    i++;
  }
  return { view: view.join(""), stringSpans };
}

const EXISTS_KIND_BY_FN = {
  class_exists: "class",
  interface_exists: "interface",
  trait_exists: "trait",
  enum_exists: "enum",
  function_exists: "function",
};

/**
 * Find alternative-syntax guard ranges: `if (!class_exists('X')): ... endif;`
 * (and the `=== false` / reversed-operand spellings). Braced guards need no
 * ranges: declarations inside them sit at brace depth >= 1 and are already
 * excluded by the depth scan. Returns [{start, end, kind, symbol}].
 */
function findAltSyntaxGuardRanges(view, stringSpans) {
  const ranges = [];
  const spanByStart = new Map(stringSpans.map((s) => [s.start, s.value]));
  // `\class_exists`, `! class_exists` and the two-argument
  // `class_exists('X', false)` spelling are all common guard forms.
  const patterns = [
    { re: /\bif\s*\(\s*(!\s*)?\\?(class_exists|interface_exists|trait_exists|enum_exists|function_exists)\s*\(\s*(['"])/g, reversed: false },
    { re: /\bif\s*\(\s*(?:false|0)\s*===\s*\\?(class_exists|interface_exists|trait_exists|enum_exists|function_exists)\s*\(\s*(['"])/g, reversed: true },
  ];
  for (const { re, reversed } of patterns) {
    let m;
    while ((m = re.exec(view)) !== null) {
      const kindFn = reversed ? m[1] : m[2];
      const negated = reversed ? true : Boolean(m[1]);
      const quotePos = m.index + m[0].length - 1;
      const symbol = spanByStart.get(quotePos);
      if (symbol === undefined) continue;
      // Consume the exists() call, then an optional === false comparison,
      // then the if-condition close paren and the alternative-syntax colon.
      let pos = quotePos + 1;
      while (pos < view.length && view[pos] !== "'" && view[pos] !== '"') pos++;
      if (pos >= view.length) continue; // unterminated string: let lint fail
      pos++; // closing quote
      const rest = view.slice(pos);
      const callMatch = rest.match(/^\s*(?:,\s*(?:false|true)\s*)?\)\s*(?:===?\s*false\s*)?\)\s*:/);
      if (!callMatch) continue;
      const comparesFalse = /===?\s*false/.test(callMatch[0]);
      // A positive exists() only guards with an explicit === false; a
      // negated exists() guards only without one. Anything else proves
      // the opposite branch.
      if (negated === comparesFalse) continue;
      const colonPos = pos + callMatch[0].length;
      const thenBranchEnd = findAltThenBranchEnd(view, colonPos);
      if (thenBranchEnd === -1) continue;
      ranges.push({
        start: m.index,
        end: thenBranchEnd,
        kind: EXISTS_KIND_BY_FN[kindFn],
        symbol: symbol.replace(/^\\+/, "").toLowerCase(),
      });
    }
  }
  return ranges;
}

/**
 * End of the `if (...) :` then-branch that starts at `colonPos`: the matching
 * `endif` (nested alternative-syntax ifs balanced) or the first top-level
 * `else`/`elseif`, whichever comes first. Declarations in an `else` branch run
 * exactly when the guarded symbol already exists, so they must not be
 * exempted by the then-branch guard. Returns -1 when unbalanced.
 */
function findAltThenBranchEnd(view, colonPos) {
  let depth = 0;
  let i = colonPos;
  while (i < view.length) {
    const m = /\b(endif|elseif|else|if)\b/i.exec(view.slice(i));
    if (!m) return -1;
    const word = m[1].toLowerCase();
    const at = i + m.index;
    if (word === "if") {
      // Only alternative-syntax `if (...):` nests a branch.
      let p = at + 2;
      while (p < view.length && view[p] !== "(") p++;
      if (p >= view.length) return -1;
      let parens = 0;
      let q = p;
      for (; q < view.length; q++) {
        if (view[q] === "(") parens++;
        else if (view[q] === ")") {
          parens--;
          if (parens === 0) { q++; break; }
        }
      }
      while (q < view.length && /\s/.test(view[q])) q++;
      if (view[q] === ":") depth++;
      i = q;
      continue;
    }
    if (word === "endif") {
      if (depth === 0) return at;
      depth--;
      i = at + 5;
      continue;
    }
    // else / elseif
    if (depth === 0) return at;
    i = at + word.length;
  }
  return -1;
}

function isEnclosedByAltGuard(offset, kind, symbol, ranges) {
  const needle = symbol.replace(/^\\+/, "").toLowerCase();
  const kindNeedle = String(kind).toLowerCase();
  return ranges.some((r) => r.kind === kindNeedle && r.symbol === needle && offset > r.start && offset < r.end);
}

/**
 * Collect global-namespace symbols declared at top level of a PHP file.
 * Files with a namespace block are skipped (their symbols are namespaced).
 * A declaration is excluded only when a recognized guard actually encloses
 * it (alternative-syntax `if (!exists(...)):` … `endif;` for its exact
 * symbol and kind) or it sits inside a braced block (depth > 0, which also
 * covers the inliner's generated wrappers). Guard-shaped text elsewhere in
 * the file — comments, strings, other symbols, other branches — exempts
 * nothing (P1-04).
 */
function collectGlobalSymbols(filePath, source, rawSource = source) {
  if (NAMESPACE_RE.test(source)) return { symbols: [], hasAliasCall: false };
  // Inline JavaScript inside PHP views declares JS globals, not PHP symbols:
  // blank out <script> bodies that contain no PHP open tag so the global
  // symbol regexes below only ever see real PHP declarations.
  const effectiveRaw = String(rawSource).replace(
    /<script\b[^>]*>([\s\S]*?)<\/script>/gi,
    (full, body) => (body.includes("<?") ? full : "<script></script>"),
  );
  const { view, stringSpans } = blankPhpCodeView(effectiveRaw);
  const guardRanges = findAltSyntaxGuardRanges(view, stringSpans);
  const symbols = new Set();
  let match;
  // Brace depth at each offset: declarations nested inside a class or
  // function body (methods, closures) are not top-level global symbols.
  // The view has comments and string contents blanked (length-preserving),
  // so remaining braces are structural.
  const depthAt = new Int32Array(view.length + 1);
  let depth = 0;
  for (let i = 0; i < view.length; i++) {
    depthAt[i] = depth;
    if (view[i] === "{") depth++;
    else if (view[i] === "}") depth = Math.max(0, depth - 1);
  }
  depthAt[view.length] = depth;
  // The declaration regexes include their leading anchor (newline, ;, {,
  // }, ?>, <?php) in match.index. Depth and guard checks must use the
  // keyword position, not the anchor: `{\nfunction` anchors at `{`
  // (depth 0) while the declaration sits at depth 1 and must stay excluded.
  const keywordOffsetInMatch = (full, keyword) => {
    const idx = full.toLowerCase().search(new RegExp(`\\b${keyword.toLowerCase()}\\b\\s*`));
    return idx === -1 ? 0 : idx;
  };
  const reDecl = new RegExp(GLOBAL_DECL_RE.source, "gi");
  while ((match = reDecl.exec(view)) !== null) {
    const kind = match[1];
    const sym = match[2];
    const declOffset = match.index + keywordOffsetInMatch(match[0], kind);
    if (depthAt[declOffset] > 0) continue;
    if (!isEnclosedByAltGuard(declOffset, kind, sym, guardRanges)) symbols.add(sym);
  }
  const reFunc = new RegExp(GLOBAL_FUNC_RE.source, "gi");
  while ((match = reFunc.exec(view)) !== null) {
    const declOffset = match.index + keywordOffsetInMatch(match[0], "function");
    if (depthAt[declOffset] > 0) continue;
    const sym = match[1];
    if (sym && !["if", "foreach", "for", "while", "switch", "function"].includes(sym.toLowerCase())) {
      if (!isEnclosedByAltGuard(declOffset, "function", sym, guardRanges)) symbols.add(sym);
    }
  }
  return { symbols, hasAliasCall: CLASS_ALIAS_RE.test(effectiveRaw) };
}

/**
 * Verify the generated closure loader graph for one artifact (P1-04):
 * the loader must register an SPL autoloader, its eager-preload loop must
 * existence-check with the generated `$wpdev_eager_fqcn` patterns, the
 * generated classmap must list symbols, and no Composer `files` entry may
 * bypass the loader for closure class files. Returns the exact symbol set
 * (lowercased, leading backslash stripped) the graph covers.
 */
function verifyClosureLoaderGraph(pluginDir) {
  const fail = { ok: false, symbols: new Set() };
  const closureDir = path.join(pluginDir, "src/FrameworkClosure");
  let loaderSrc;
  try {
    loaderSrc = readFileSync(path.join(closureDir, "functions-closure.php"), "utf8");
  } catch {
    return fail;
  }
  if (!/spl_autoload_register\s*\(/.test(loaderSrc)) return fail;
  // The generated loader itself passes through Plan 3 in Profile S, where
  // local variables are mangled to $_v_<8hex>: accept the clean template
  // variable or its mangled emission, per kind.
  const eagerVar = "(?:\\$wpdev_eager_fqcn|\\$_v_[0-9a-f]{8})";
  const eagerGuarded =
    new RegExp(`class_exists\\s*\\(\\s*${eagerVar}\\s*,\\s*false\\s*\\)`).test(loaderSrc) &&
    new RegExp(`trait_exists\\s*\\(\\s*${eagerVar}\\s*,\\s*false\\s*\\)`).test(loaderSrc) &&
    new RegExp(`interface_exists\\s*\\(\\s*${eagerVar}\\s*,\\s*false\\s*\\)`).test(loaderSrc);
  if (!eagerGuarded) return fail;
  let classmapSrc;
  try {
    classmapSrc = readFileSync(path.join(closureDir, "closure-classmap.php"), "utf8");
  } catch {
    return fail;
  }
  const mapSection = (() => {
    const mapStart = classmapSrc.indexOf("'map'");
    const traitsStart = classmapSrc.indexOf("'traits'", mapStart);
    return mapStart === -1 ? "" : classmapSrc.slice(mapStart, traitsStart === -1 ? undefined : traitsStart);
  })();
  const symbols = new Set();
  // Flattened emissions declare the SHORT name globally while the classmap
  // key stays the original FQCN (e.g. Limitations vs
  // WPDevFramework\Objects\Limitations). Record short-name -> closure
  // relative path so exemption can match the exact declaring file.
  const byShortName = new Map();
  const pairRe = /'((?:[^'\\]|\\.)*)'\s*=>\s*'((?:[^'\\]|\\.)*)'/g;
  let m;
  while ((m = pairRe.exec(mapSection)) !== null) {
    const key = m[1].replace(/\\([\\'])/g, "$1").replace(/^\\+/, "");
    const rel = m[2].replace(/\\([\\'])/g, "$1");
    symbols.add(key.toLowerCase());
    const short = key.split("\\").pop().toLowerCase();
    if (!byShortName.has(short)) byShortName.set(short, new Set());
    byShortName.get(short).add(rel.replace(/^\//, "").toLowerCase());
  }
  if (symbols.size === 0) return fail;
  try {
    const compPath = path.join(pluginDir, "composer.json");
    if (existsSync(compPath)) {
      const comp = JSON.parse(readFileSync(compPath, "utf8"));
      for (const f of comp?.autoload?.files || []) {
        const norm = String(f).replace(/^\.\//, "").replace(/\\/g, "/");
        if (norm.startsWith("src/FrameworkClosure/") && norm !== "src/FrameworkClosure/functions-closure.php") {
          return fail;
        }
      }
    }
  } catch {
    return fail;
  }
  return { ok: true, symbols, byShortName };
}

/** Scan one plugin folder for global symbols + class_alias usage. */
function scanPluginForCoexistence(pluginDir) {
  const result = {
    dir: pluginDir,
    slug: path.basename(pluginDir),
    declares: new Set(), // symbol -> declared by this plugin (top-level, global ns)
    aliasUsages: new Map(), // symbol -> files referencing it in alias context
    filesWithAliasCall: [],
  };
  const files = walkFiles(pluginDir).filter((f) => f.endsWith(".php"));
  // FrameworkClosure declarations are exempt only per-symbol, when the
  // generated loader graph provably guards that exact symbol's load path
  // (P1-04) — never by directory-wide exception.
  const closureGraph = verifyClosureLoaderGraph(pluginDir);
  for (const rel of files) {
    // Skip sibling vendor trees: third-party code is upstream's problem,
    // except composer autoload maps which eagerly load in production.
    if (rel.startsWith("vendor/") && !rel.startsWith("vendor/composer/")) continue;
    if (rel.startsWith("node_modules/") || rel.startsWith("tests/") || rel.startsWith("dev/")) continue;
    // Nested build outputs (dist/) are not runtime-loaded from a plugin
    // directory; their uniquified vendor autoloader names would otherwise
    // self-collide with the artifact being audited.
    if (rel.startsWith("dist/") || rel === "dist") continue;
    const abs = path.join(pluginDir, rel);
    let source;
    try {
      source = readFileSync(abs, "utf8");
    } catch {
      continue;
    }
    const stripped = stripPhpNoise(source);
    const { symbols, hasAliasCall } = collectGlobalSymbols(abs, stripped, source);
    const isClosureFile = rel.startsWith("src/FrameworkClosure/");
    for (const sym of symbols) {
      if (isClosureFile && closureGraph.ok) {
        const symLower = sym.replace(/^\\+/, "").toLowerCase();
        const closureRel = "/" + rel.slice("src/FrameworkClosure/".length);
        const shortPaths = closureGraph.byShortName?.get(symLower);
        if (
          closureGraph.symbols.has(symLower) ||
          (shortPaths && shortPaths.has(closureRel.replace(/^\//, "").toLowerCase()))
        ) {
          continue;
        }
      }
      result.declares.add(sym);
    }
    if (hasAliasCall) result.filesWithAliasCall.push(rel);

    // Alias-context references: target of class_alias() or compat class_map entries.
    if (hasAliasCall) {
      const withStrings = stripPhpComments(source);
      // Explicit class_alias('Target', 'Alias') second argument
      const directAliasRe = /class_alias\s*\([^,]+,\s*['"]\\?([A-Za-z_]\w*(?:\\[A-Za-z_]\w*)*)['"]/g;
      let m;
      while ((m = directAliasRe.exec(withStrings)) !== null) {
        const name = m[1].split("\\").pop();
        if (!result.aliasUsages.has(name)) result.aliasUsages.set(name, new Set());
        result.aliasUsages.get(name).add(rel);
      }
      // Compat map entries: 'Legacy_Name' => [ ... 'target' ... ]
      const mapAliasRe = /['"]([A-Za-z_]\w*)['"]\s*=>\s*\[[^\]]*['"]target['"]/g;
      while ((m = mapAliasRe.exec(withStrings)) !== null) {
        const name = m[1];
        if (!result.aliasUsages.has(name)) result.aliasUsages.set(name, new Set());
        result.aliasUsages.get(name).add(rel);
      }
    }
  }
  return result;
}

/**
 * Audit the artifact content. `root` is the plugin folder (extracted or given).
 * Returns { findings: [{check, severity, message}], stats }.
 */
function sanitizeStraussTargetDir(raw) {
  const v = String(raw ?? "vendor-prefixed");
  if (path.isAbsolute(v)) {
    const err = new Error(
      `Strauss target_directory '${v}' is absolute; refusing to audit scoping blind.`
    );
    err.code = "STRAUSS_TRAVERSAL";
    throw err;
  }
  const norm = path.posix.normalize(v.replace(/\\/g, "/"));
  if (norm === ".." || norm.startsWith("../") || norm.includes("/../") || norm.endsWith("/..")) {
    const err = new Error(
      `Strauss target_directory '${v}' escapes the artifact root; refusing to audit scoping blind.`
    );
    err.code = "STRAUSS_TRAVERSAL";
    throw err;
  }
  const trimmed = norm.replace(/^\/+|\/+$/g, "");
  if (!trimmed || trimmed === "." ) return "vendor-prefixed";
  return trimmed;
}

function isPathInsideRoot(root, target) {
  const resolvedRoot = path.resolve(root) + path.sep;
  const resolvedTarget = path.resolve(target);
  return resolvedTarget === path.resolve(root) || resolvedTarget.startsWith(resolvedRoot);
}

function auditArtifactTree(root, { artifactSlug }) {
  const findings = [];
  const stats = { files: 0, phpFiles: 0, vendorFiles: 0 };

  const allFiles = walkFiles(root);
  stats.files = allFiles.length;
  stats.phpFiles = allFiles.filter((f) => f.endsWith(".php")).length;
  stats.vendorFiles = allFiles.filter((f) => f.startsWith("vendor/")).length;

  // --- Check: build provenance -------------------------------------------
  const hasManifest = existsSync(path.join(root, "artifact-manifest.json"));
  const hasDistBuilt = existsSync(path.join(root, ".dist-built"));
  if (!hasManifest && !hasDistBuilt) {
    findings.push({
      check: "provenance",
      severity: "fatal",
      message:
        "No artifact-manifest.json and no .dist-built marker at the artifact root: " +
        "this ZIP did not come from the canonical release pipeline. " +
        "Rebuild with `composer release:dist` / `npm run release` (or pass --allow-unmanifested for legacy audits).",
    });
  } else if (hasManifest) {
    try {
      const manifest = JSON.parse(readFileSync(path.join(root, "artifact-manifest.json"), "utf8"));
      if (!manifest.manifestDigest) {
        findings.push({
          check: "provenance",
          severity: "fatal",
          message: "artifact-manifest.json is present but has no manifestDigest.",
        });
      }
    } catch (err) {
      findings.push({
        check: "provenance",
        severity: "fatal",
        message: `artifact-manifest.json is not valid JSON: ${err.message}`,
      });
    }
  }

  // --- Check: forbidden top-level paths -----------------------------------
  for (const rel of FORBIDDEN_TOP_LEVEL) {
    if (existsSync(path.join(root, rel))) {
      findings.push({
        check: "dev-tree",
        severity: "fatal",
        message: `Production artifact ships dev-only path '${rel}/'. The release pipeline must strip it (composer install --no-dev + purge).`,
      });
    }
  }
  for (const rel of WARN_TOP_LEVEL) {
    if (existsSync(path.join(root, rel))) {
      findings.push({
        check: "dev-tree",
        severity: "warning",
        message: `Artifact ships development leftover '${rel}'.`,
      });
    }
  }

  // --- Check: nested vendor directories inside installed packages -----------
  const nestedVendorHits = allFiles.filter((f) => {
    const parts = f.split("/");
    return parts[0] === "vendor" && parts.slice(1).includes("vendor");
  });
  if (nestedVendorHits.length > 0) {
    findings.push({
      check: "nested-vendor",
      severity: "fatal",
      message:
        `Production artifact ships nested vendor directory inside installed packages (${nestedVendorHits.slice(0, 3).join(", ")}). ` +
        `Path repository dev trees must be stripped during release packaging.`,
    });
  }

  // --- Check: dev vendor packages ------------------------------------------
  const vendorDir = path.join(root, "vendor");
  if (existsSync(vendorDir)) {
    const vendorTop = readdirSync(vendorDir, { withFileTypes: true }).map((e) => e.name);
    for (const pkg of DEV_VENDOR_PACKAGES) {
      const parts = pkg.split("/");
      const hit =
        vendorTop.includes(parts[0]) &&
        (parts.length === 1
          ? true
          : existsSync(path.join(vendorDir, parts[0], parts[1])));
      if (hit) {
        findings.push({
          check: "dev-vendor",
          severity: "fatal",
          message:
            `Dev dependency '${pkg}' is shipped in vendor/. Dev packages with composer ` +
            `"files" autoload entries load eagerly in production and can redeclare ` +
            `symbols with sibling plugins. Run composer install --no-dev for the artifact.`,
        });
      }
    }

    // --- Check: autoload maps reference existing files --------------------
    const autoloadFilesPhp = path.join(vendorDir, "composer", "autoload_files.php");
    if (existsSync(autoloadFilesPhp)) {
      const content = readFileSync(autoloadFilesPhp, "utf8");
      const entryRe = /=>\s*(\$vendorDir\s*\.\s*)?(\$baseDir\s*\.\s*)?'([^']+)'/g;
      let m;
      while ((m = entryRe.exec(content)) !== null) {
        const usesVendorDir = Boolean(m[1]);
        const rel = m[3].replace(/^\//, "");
        const abs = usesVendorDir ? path.join(vendorDir, rel) : path.join(root, rel);
        if (!existsSync(abs)) {
          findings.push({
            check: "autoload-integrity",
            severity: "fatal",
            message: `autoload_files.php references missing file '${rel}'. Deploying this artifact fatals with "require(): Failed opening required" (SOP §1).`,
          });
        }
        for (const pkg of DEV_VENDOR_PACKAGES) {
          if (rel.startsWith(`${pkg}/`) || rel.startsWith(`vendor/${pkg}/`)) {
            findings.push({
              check: "dev-vendor",
              severity: "fatal",
              message: `composer "files" autoload eagerly loads dev package file '${rel}' on EVERY request.`,
            });
          }
        }
      }
    }
  }

  // --- Check: Strauss scoping ----------------------------------------------
  // Explicitly configured packages must ship a prefixed autoloader. The
  // assembler proves already-prefixed inputs before publication (P2-01);
  // this audit is the defense-in-depth mirror: configured packages are
  // fatal when the prefixed autoloader is absent — regardless of what the
  // unscoped vendor tree happens to contain — and an unreadable
  // composer.json is itself fatal instead of silently disabling the check.
  let needsPrefix = false;
  let prefixTarget = "vendor-prefixed";
  const compPath = path.join(root, "composer.json");
  if (existsSync(compPath)) {
    try {
      const comp = JSON.parse(readFileSync(compPath, "utf8"));
      const strauss = comp?.extra?.strauss;
      // Strauss only runs for explicitly configured packages. An empty
      // packages list (the scaffold default) means nothing is configured
      // for prefixing, so vendor-prefixed output is not demanded; the
      // shipped vendor tree then carries only first-party/wpdev code.
      if (Array.isArray(strauss?.packages) && strauss.packages.length > 0) {
        needsPrefix = true;
        prefixTarget = sanitizeStraussTargetDir(strauss.target_directory || prefixTarget);
      }
    } catch (err) {
      // Sanitizer throws fail-closed on traversal; surface as fatal.
      if (err?.code === "STRAUSS_TRAVERSAL") {
        findings.push({
          check: "scoping",
          severity: "fatal",
          message: err.message,
        });
      } else {
        findings.push({
          check: "scoping",
          severity: "fatal",
          message:
            `composer.json is present but unreadable (${err.message}); Strauss scoping configuration cannot be verified. ` +
            "Refusing to audit scoping blind.",
        });
      }
    }
  }
  if (needsPrefix) {
    const prefixAutoload = path.join(root, prefixTarget, "autoload.php");
    if (!isPathInsideRoot(root, prefixAutoload)) {
      findings.push({
        check: "scoping",
        severity: "fatal",
        message: `Strauss target_directory '${prefixTarget}/' escapes the artifact root; refusing to audit scoping blind.`,
      });
    } else if (!existsSync(prefixAutoload)) {
      findings.push({
        check: "scoping",
        severity: "fatal",
        message:
          `Strauss scoping is configured (target '${prefixTarget}/') but '${prefixTarget}/autoload.php' is missing. ` +
          `Co-installed consumers sharing dependencies will collide on unscoped symbols.`,
      });
    }
  }

  return { findings, stats, allFiles };
}

/** Lint shipped PHP files (artifact's own code + composer maps + runtime vendor). */
function lintArtifactPhp(root, allFiles, phpBin) {
  const failures = [];
  const targets = allFiles.filter((f) => {
    if (!f.endsWith(".php")) return false;
    // Dual-load Real/ tree is intentional PHP 8.1+; Stub/ is the <8.1 path.
    if (f.includes("php-fault-tolerance/src/Real/") || f.endsWith("php-fault-tolerance/src/Real")) {
      return false;
    }
    // Skip test/doc/fixture subdirs if any survived in third-party vendor
    if (/\/(tests?|docs?|examples?|demo)\//i.test(f)) {
      return false;
    }
    return true;
  });
  for (const rel of targets) {
    const res = spawnSync(phpBin, ["-l", path.join(root, rel)], { encoding: "utf8" });
    if (res.status !== 0) {
      failures.push({ file: rel, error: (res.stderr || res.stdout || "").trim().split("\n").slice(0, 3).join(" | ") });
    }
  }
  return failures;
}

/**
 * Detect corrupted FQCN string literals (e.g. '\\\\WPDevFramework\\...')
 * that result from un-trimmed leading backslash doubling in string transformer.
 */
function auditCorruptedFqcnStrings(root, allFiles) {
  const failures = [];
  const targets = allFiles.filter((f) => f.endsWith(".php") && !/\/(tests?|docs?|examples?|demo)\//i.test(f));
  const corruptedRegex = /['"]\\\\\\\\[a-zA-Z_\x7f-\xff][a-zA-Z0-9_\x7f-\xff]*(\\\\[a-zA-Z0-9_\x7f-\xff]+)+/g;

  for (const rel of targets) {
    try {
      const content = readFileSync(path.join(root, rel), "utf8");
      if (content.includes("\\\\\\\\")) {
        const lines = content.split("\n");
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          const match = line.match(corruptedRegex);
          if (match) {
            failures.push({
              file: rel,
              line: i + 1,
              match: match[0].trim(),
            });
          }
        }
      }
    } catch {
      // Ignore read errors
    }
  }
  return failures;
}

/**
 * Cross-plugin coexistence audit: detects the alias-before-declaration
 * pattern that fatals WordPress during plugin activation.
 */
function auditCoexistence(root, artifactSymbols, artifactAliasUsages, pluginsDir, artifactSlug = "") {
  const findings = [];
  if (!pluginsDir || !existsSync(pluginsDir)) return findings;

  const currentSlug = artifactSlug || path.basename(root);

  const siblings = readdirSync(pluginsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .map((e) => path.join(pluginsDir, e.name))
    .filter((dir) => {
      const base = path.basename(dir);
      if (path.resolve(dir) === path.resolve(root) || base === path.basename(root)) return false;
      // Skip dev/source pairs of the same plugin (e.g. 'sample-plugin-dev' vs 'sample-plugin')
      if (base.replace(/-dev$/, "") === currentSlug.replace(/-dev$/, "")) return false;
      const siblingWpdevJson = path.join(dir, "wpdev.json");
      if (existsSync(siblingWpdevJson)) {
        try {
          const cfg = JSON.parse(readFileSync(siblingWpdevJson, "utf8"));
          if (cfg && cfg.slug === currentSlug) return false;
        } catch {
          /* ignore */
        }
      }
      // Inlined WPDev framework closure: 'wpdev' is the framework provider being inlined,
      // and runtime guards (!function_exists / !class_exists) ensure non-colliding coexistence.
      if (base === "wpdev" && existsSync(path.join(root, "src/FrameworkClosure"))) return false;
      return true;
    });

  for (const siblingDir of siblings) {
    const sibling = scanPluginForCoexistence(siblingDir);

    // 1. Same global symbol declared by both artifacts.
    for (const sym of artifactSymbols) {
      if (sibling.declares.has(sym)) {
        findings.push({
          check: "coexistence",
          severity: "fatal",
          message:
            `Global symbol '${sym}' is declared top-level by BOTH this artifact and sibling plugin '${sibling.slug}'. ` +
            `WordPress loads plugins alphabetically: whichever loads second fatals with ` +
            `"Cannot declare class ${sym}, because the name is already in use". Namespace the symbol.`,
        });
      }
    }

    // 2. Sibling creates aliases for names this artifact declares for real.
    for (const sym of artifactSymbols) {
      if (sibling.aliasUsages.has(sym) && !sibling.declares.has(sym)) {
        findings.push({
          check: "coexistence",
          severity: "fatal",
          message:
            `Sibling plugin '${sibling.slug}' creates dynamic aliases (class_alias/compat map) for ` +
            `'${sym}' (files: ${[...sibling.aliasUsages.get(sym)].join(", ")}). If the sibling loads ` +
            `first (alphabetical: ${sibling.slug} vs ${path.basename(root)}), the alias occupies the name ` +
            `and this artifact's real declaration fatals on activation.`,
        });
      }
    }

    // 3. This artifact creates aliases for a name a sibling declares for real.
    for (const [sym, files] of artifactAliasUsages) {
      if (sibling.declares.has(sym)) {
        findings.push({
          check: "coexistence",
          severity: "fatal",
          message:
            `This artifact creates dynamic aliases (class_alias/compat map) for '${sym}' ` +
            `(files: ${[...files].join(", ")}) while sibling plugin '${sibling.slug}' declares the ` +
            `real top-level symbol. Whoever loads second fatals with "Cannot declare class ${sym}".`,
        });
      }
    }
  }

  return findings;
}

/** Scan the artifact itself for global symbols + alias usage. */
function scanArtifactSymbols(root) {
  const scan = scanPluginForCoexistence(root);
  return scan;
}

async function runAudit(opts) {
  const findings = [];
  let artifactRoot = null;
  let tempExtract = null;

  if (isZip(opts.target)) {
    tempExtract = mkdtempSync(path.join(os.tmpdir(), "wpdev-artifact-audit-"));
    extractZip(opts.target, tempExtract);
    artifactRoot = resolveArtifactRoot(tempExtract);
  } else if (statSync(opts.target).isDirectory()) {
    artifactRoot = opts.target;
  } else {
    throw new Error(`Target is neither a ZIP nor a directory: ${opts.target}`);
  }

  const artifactSlug = path.basename(artifactRoot);
  const { findings: treeFindings, stats, allFiles } = auditArtifactTree(artifactRoot, { artifactSlug });
  findings.push(...treeFindings);

  // Global symbol scan of the artifact itself (for coexistence rules).
  const artifactScan = scanArtifactSymbols(artifactRoot);

  // Autoload integrity for the artifact's own composer.json files entries.
  const ownCompPath = path.join(artifactRoot, "composer.json");
  if (existsSync(ownCompPath)) {
    try {
      const comp = JSON.parse(readFileSync(ownCompPath, "utf8"));
      for (const rel of comp?.autoload?.files || []) {
        if (!existsSync(path.join(artifactRoot, rel))) {
          findings.push({
            check: "autoload-integrity",
            severity: "fatal",
            message: `composer.json autoload.files entry '${rel}' does not exist in the artifact.`,
          });
        }
      }
    } catch (err) {
      findings.push({
        check: "autoload-integrity",
        severity: "fatal",
        message: `Artifact composer.json is not valid JSON: ${err.message}`,
      });
    }
  }

  if (!opts.skipLint) {
    const lintFailures = lintArtifactPhp(artifactRoot, allFiles, opts.phpBin);
    for (const fail of lintFailures) {
      findings.push({
        check: "php-lint",
        severity: "fatal",
        message: `PHP syntax error in '${fail.file}': ${fail.error}`,
      });
    }
  }

  const corruptedFqcnFailures = auditCorruptedFqcnStrings(artifactRoot, allFiles);
  for (const fail of corruptedFqcnFailures) {
    findings.push({
      check: "corrupted-fqcn-string",
      severity: "fatal",
      message: `Corrupted FQCN string with quadruple backslashes detected in '${fail.file}' at line ${fail.line}: ${fail.match}`,
    });
  }

  findings.push(
    ...auditCoexistence(artifactRoot, artifactScan.declares, artifactScan.aliasUsages, opts.pluginsDir, artifactSlug)
  );

  if (tempExtract) rmSync(tempExtract, { recursive: true, force: true });

  const fatals = findings.filter((f) => f.severity === "fatal");
  const warnings = findings.filter((f) => f.severity === "warning");

  return {
    target: opts.target,
    artifactSlug,
    stats,
    artifactGlobalSymbols: [...artifactScan.declares].sort(),
    artifactUsesClassAlias: artifactScan.filesWithAliasCall,
    passed: fatals.length === 0,
    fatals,
    warnings,
  };
}

function formatReport(report) {
  const lines = [];
  lines.push(`Artifact audit: ${report.target}`);
  lines.push(
    `  files=${report.stats.files} php=${report.stats.phpFiles} vendor=${report.stats.vendorFiles} ` +
      `globalSymbols=${report.artifactGlobalSymbols.length}`
  );
  if (report.artifactUsesClassAlias.length) {
    lines.push(`  class_alias usage in artifact: ${report.artifactUsesClassAlias.join(", ")}`);
  }
  if (report.passed && report.warnings.length === 0) {
    lines.push("  ✅ PASSED — no fatal findings, no warnings.");
  } else if (report.passed) {
    lines.push(`  ✅ PASSED with ${report.warnings.length} warning(s).`);
  } else {
    lines.push(`  ❌ FAILED — ${report.fatals.length} fatal finding(s), ${report.warnings.length} warning(s).`);
  }
  for (const f of report.fatals) lines.push(`  [FATAL:${f.check}] ${f.message}`);
  for (const w of report.warnings) lines.push(`  [WARN:${w.check}] ${w.message}`);
  return lines.join("\n");
}

export async function verifyReleaseArtifact(options = {}) {
  const opts = parseArgs(options.argv || process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(
      "Usage: node verify-release-artifact.mjs <zip-or-dir> [--plugins-dir=<dir>] [--php-bin=<bin>] [--allow-unmanifested] [--skip-lint] [--json]\n"
    );
    return 0;
  }
  const report = await runAudit(opts);
  if (opts.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } else {
    process.stdout.write(formatReport(report) + "\n");
  }
  return report.passed ? 0 : 1;
}

/** Programmatic API for pipeline wiring. */
export async function auditArtifact(target, options = {}) {
  return runAudit({
    target: path.resolve(target),
    pluginsDir: options.pluginsDir ? path.resolve(options.pluginsDir) : null,
    phpBin: options.phpBin || process.env.WPDEV_PHP_BIN || "php",
    allowUnmanifested: Boolean(options.allowUnmanifested),
    skipLint: Boolean(options.skipLint),
    json: false,
  });
}

function isInvokedDirectly() {
  if (!process.argv[1]) return false;
  try {
    const realArgv = realpathSync(path.resolve(process.argv[1]));
    const realMeta = realpathSync(fileURLToPath(import.meta.url));
    return realArgv === realMeta;
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isInvokedDirectly()) {
  verifyReleaseArtifact().then((code) => process.exit(code));
}
