#!/usr/bin/env node

/**
 * Plan 3: WPDev Closure Inliner & Full Asset Minifier
 * 
 * Functions:
 * 1. Copies the exact runtime closure of WPDevFramework (classes, traits, database engine,
 *    and ALL core/admin/field/table/metabox functions) required by a consumer plugin
 *    into its staging tree (src/FrameworkClosure/).
 * 2. Wraps all inlined functions with if (!function_exists('...')) guards to support
 *    safe co-existence without class/function collision.
 * 3. Inlines comprehensive fallback definitions for all public WPDev APIs.
 * 4. Decouples plugin main file from the external wpdev plugin.
 * 5. Minifies 100% of first-party JS and CSS assets using esbuild.
 */

import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { copyFile, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const scriptDir = path.dirname(fileURLToPath(import.meta.url));

const REQUIRED_WPDEV_MODULE_FILES = [
  // BerlinDB Core Dependencies
  "modules/core/dependencies/berlindb/core/src/Database/Base.php",
  "modules/core/dependencies/berlindb/core/src/Database/Schema.php",
  "modules/core/dependencies/berlindb/core/src/Database/Table.php",
  "modules/core/dependencies/berlindb/core/src/Database/Column.php",
  "modules/core/dependencies/berlindb/core/src/Database/Query.php",
  "modules/core/dependencies/berlindb/core/src/Database/Row.php",
  "modules/core/dependencies/berlindb/core/src/Database/Queries/Compare.php",
  "modules/core/dependencies/berlindb/core/src/Database/Queries/Date.php",
  "modules/core/dependencies/berlindb/core/src/Database/Queries/Meta.php",
  // PSR Log Core Dependencies
  "modules/core/dependencies/psr/log/src/AbstractLogger.php",
  "modules/core/dependencies/psr/log/src/InvalidArgumentException.php",
  "modules/core/dependencies/psr/log/src/LoggerAwareInterface.php",
  "modules/core/dependencies/psr/log/src/LoggerAwareTrait.php",
  "modules/core/dependencies/psr/log/src/LoggerInterface.php",
  "modules/core/dependencies/psr/log/src/LoggerTrait.php",
  "modules/core/dependencies/psr/log/src/LogLevel.php",
  "modules/core/dependencies/psr/log/src/NullLogger.php",
  // Database engine
  "modules/core/src/Database/engine/class-base.php",
  "modules/core/src/Database/engine/class-table.php",
  "modules/core/src/Database/engine/class-schema.php",
  "modules/core/src/Database/engine/class-column.php",
  "modules/core/src/Database/engine/class-query.php",
  "modules/core/src/Database/engine/class-enum.php",
  "modules/core/src/Database/engine/class-compare.php",
  "modules/core/src/Database/engine/class-date.php",
  "modules/core/src/Database/engine/class-row.php",
  "modules/core/src/Database/engine/class-meta.php",
  "modules/core/src/Database/engine/class-meta-type-compat.php",
  // Traits, models, managers, registries
  "modules/core/src/traits/trait-singleton.php",
  "modules/core/src/traits/trait-delegates-component-registry.php",
  "modules/core/src/traits/trait-wpdev-settings-deprecated.php",
  "modules/core/src/traits/trait-wpdev-deprecated.php",
  "modules/core/src/traits/trait-wpdev-coupon-deprecated.php",
  "modules/core/src/traits/trait-wpdev-plan-deprecated.php",
  "modules/core/src/traits/trait-wpdev-site-deprecated.php",
  "modules/core/src/traits/trait-wpdev-subscription-deprecated.php",
  "modules/core/src/Model/class-base-model.php",
  "modules/core/src/Model/class-post-base-model.php",
  "modules/core/src/Model/traits/trait-billable.php",
  "modules/core/src/Model/traits/trait-limitable.php",
  "modules/core/src/Model/traits/trait-notable.php",
  "modules/core/src/managers/class-base-manager.php",
  "modules/core/src/class-registry-base.php",
  "modules/core/src/class-table-registry.php",
  "modules/core/src/class-service-registry.php",
  "modules/core/src/Contracts/interface-service-contract.php",
  "modules/core/src/Contracts/interface-ajax-service-contract.php",
  "modules/core/src/Contracts/interface-modal-service-contract.php",
  "modules/core/src/Contracts/interface-view-service-contract.php",
  "modules/core/src/Contracts/interface-component-registry-contract.php",
  "modules/core/src/Contracts/interface-module-contract.php",
  "modules/core/src/Services/class-ajax-service.php",
  "modules/core/src/Services/class-form-service.php",
  "modules/core/src/Services/class-modal-service.php",
  "modules/core/src/Services/class-screen-options-service.php",
  "modules/core/src/Services/class-tour-service.php",
  "modules/core/src/Services/class-view-service.php",
  "modules/core/src/class-hooks.php",
  "modules/core/src/class-current.php",
  "modules/core/src/class-logger.php",
  "modules/core/src/class-admin-notices.php",
  "modules/core/src/class-scripts.php",
  "modules/core/src/class-module-loader.php",
  "modules/core/src/class-module-autoloader.php",
  "modules/core/src/class-legacy-shim-autoloader.php",
  "modules/core/src/ajax/class-ajax.php",
  "modules/core/src/ajax/class-ajax-response.php",
  "modules/core/src/ajax/class-ajax-tab-loader.php",
  "modules/core/src/ajax/class-async-calls.php",
  "modules/core/src/ajax/class-light-ajax.php",
  "modules/core/src/class-user-switching.php",
  "modules/core/src/capabilities/class-capability-registry.php",
  "modules/core/src/class-documentation.php",
  "modules/core/src/class-helper.php",
  "modules/core/src/class-requirements.php",
  "modules/core/src/class-whitelabel.php",
  "modules/core/src/helpers/class-hash.php",
  "modules/core/src/helpers/class-arr.php",
  "modules/core/src/helpers/class-validator.php",
  "modules/core/src/helpers/class-sender.php",
  "modules/core/src/tour/class-tours.php",
  "modules/core/src/managers/class-base-manager.php",
  "modules/core/src/form/class-form-manager.php",
  // Table builder
  "modules/table-builder/src/table/class-base-list-table.php",
  // Admin pages
  "modules/admin-page-builder/src/admin/class-base-admin-page.php",
  "modules/admin-page-builder/src/admin/class-list-admin-page.php",
  "modules/admin-page-builder/src/admin/class-edit-admin-page.php",
  "modules/admin-page-builder/src/admin/class-wizard-admin-page.php",
  "modules/admin-page-builder/src/admin/trait-edit-object-page.php",
  "modules/metabox-builder/src/admin/trait-edit-page-widgets.php",
  "modules/metabox-builder/src/admin/class-post-edit-admin-page.php",
  "modules/metabox-builder/src/class-metabox-registry.php",
  "modules/metabox-builder/src/class-component-registry.php",
  "modules/admin-setting-page/src/class-settings-admin-page.php",
  // Settings panel & storage
  "modules/settings-panel-builder/src/class-settings-write-lock.php",
  "modules/settings-panel-builder/src/class-settings-storage.php",
  "modules/settings-panel-builder/src/class-settings-section-registry.php",
  "modules/settings-panel-builder/src/class-settings-save.php",
  "modules/settings-panel-builder/src/class-settings.php",
  // Form & Field
  "modules/field-builder/src/field/class-field.php",
  "modules/form-builder/src/form/class-form.php",
  // Builder Registries
  "modules/menu-builder/src/class-menu-registry.php",
  "modules/menu-builder/src/class-component-registry.php",
  "modules/admin-page-builder/src/class-page-template-registry.php",
  "modules/admin-page-builder/src/class-component-registry.php",
  "modules/field-builder/src/class-field-type-registry.php",
  "modules/field-builder/src/class-component-registry.php",
  "modules/form-builder/src/class-component-registry.php",
  "modules/table-builder/src/class-list-table-registry.php",
  "modules/table-builder/src/class-component-registry.php",
  "modules/tab-navigation/src/class-component-registry.php",
  "modules/tab-navigation/src/class-tab-navigation.php",
  "modules/core/src/view/class-module-view-registry.php",
  "modules/core/src/view/class-bounded-view-root-registry.php",
];

const REQUIRED_WPDEV_FUNCTION_DIRS = [
  "modules/core/src/functions",
  "modules/admin-page-builder/src/functions",
  "modules/field-builder/src/functions",
  "modules/form-builder/src/functions",
  "modules/settings-panel-builder/src/functions",
  "modules/table-builder/src/functions",
  "modules/menu-builder/src/functions",
  "modules/tab-navigation/src/functions",
  "modules/metabox-builder/src/functions",
];

const REQUIRED_WPDEV_FUNCTION_FILES = [
  "modules/core/src/functions-module-assets.php",
  "modules/core/src/functions-module-managers.php",
  "modules/core/src/functions-waas.php",
  "modules/core/src/capabilities.php",
  "modules/core/src/view/template-functions.php",
];

const REQUIRED_WPDEV_VIEW_DIRS = [
  "modules/admin-custom-page/views",
  "modules/admin-page-builder/views",
  "modules/admin-widget-builder/views",
  "modules/core/views",
  "modules/field-builder/views",
  "modules/form-builder/views",
  "modules/metabox-builder/views",
  "modules/settings-panel-builder/views",
  "modules/tab-navigation/views",
  "modules/table-builder/views",
  "views",
];

const REQUIRED_WPDEV_ASSET_DIRS = [
  "assets",
  "modules/core/assets",
  "modules/admin-page-builder/assets",
  "modules/admin-custom-page/assets",
  "modules/admin-widget-builder/assets",
  "modules/field-builder/assets",
  "modules/tab-navigation/assets",
  "modules/table-builder/assets",
  "modules/wizard/assets",
];

/**
 * Strip PHP comments, string literals, and heredocs/nowdocs, preserving line
 * breaks. Used so declaration scanning never matches words inside strings,
 * comments, or template blobs. Returns code with inert regions blanked.
 */
function blankPhpNoise(src) {
  let out = "";
  let i = 0;
  const n = src.length;
  const blankTo = (endIdx) => {
    for (; i < endIdx && i < n; i++) out += src[i] === "\n" ? "\n" : " ";
  };
  while (i < n) {
    const c = src[i];
    if (c === "'" || c === '"') {
      const q = c;
      out += " ";
      i++;
      while (i < n) {
        if (src[i] === "\\") { out += "  "; i += 2; continue; }
        if (src[i] === "\n") { out += "\n"; i++; continue; }
        if (src[i] === q) { out += " "; i++; break; }
        out += " "; i++;
      }
      continue;
    }
    if (c === "/" && src[i + 1] === "/") {
      let j = i;
      while (j < n && src[j] !== "\n") j++;
      blankTo(j);
      continue;
    }
    // `#[...]` is a PHP 8 attribute, not a `#` comment: leave it as code so
    // a declaration on the same line is not swallowed.
    if (c === "#" && src[i + 1] !== "[") {
      let j = i;
      while (j < n && src[j] !== "\n") j++;
      blankTo(j);
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      blankTo(end === -1 ? n : end + 2);
      continue;
    }
    const heredoc = src.slice(i).match(/^<<<[ \t]*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1[ \t]*\r?\n/);
    if (heredoc) {
      blankTo(i + heredoc[0].length);
      const tag = heredoc[2];
      // PHP 7.3+ allows an indented closing marker (and trailing spaces).
      const re = new RegExp(`^[ \\t]*${tag};?[ \\t]*\\r?$`, "m");
      const rest = src.slice(i);
      const m = re.exec(rest);
      if (m) blankTo(i + m.index + m[0].length);
      else i = n;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

/**
 * Parse declared class-like symbols of one PHP file, segment by segment.
 * Returns { namespace, declarations: [{kind, name, fqcn}], braced }.
 *
 * Braced namespaces (`namespace Foo { ... }`, including multiple blocks and
 * the global `namespace { }` form) are parsed per block instead of being
 * skipped: dependency trees (BerlinDB & friends) use them legitimately,
 * and a shipped file that the classmap cannot see is a silent autoload
 * hole. Unbracketed files are split at each `namespace X;` statement so
 * multi-namespace files attribute declarations to the right segment
 * instead of misattributing everything to the first namespace.
 * Input must already have comments/strings blanked (blankPhpNoise), so
 * every remaining brace is structural.
 */
function parsePhpDeclarations(cleanSrc) {
  // PHP keywords are case-insensitive (`CLASS Foo`, `Namespace Foo;`): the
  // parser must not disagree with the release audit about the same file.
  const DECL_RE = /(?:^|[;{}]|\?>|<\?php)\s*(?:abstract\s+|final\s+|readonly\s+)*(class|interface|trait|enum)\s+([A-Za-z_\x80-\xff][A-Za-z0-9_\x80-\xff]*)/gmi;

  const collectFrom = (text, namespace, declarations) => {
    const re = new RegExp(DECL_RE.source, "gmi");
    let m;
    while ((m = re.exec(text)) !== null) {
      declarations.push({
        // Downstream consumers compare against lowercase kinds.
        kind: m[1].toLowerCase(),
        name: m[2],
        fqcn: namespace !== "" ? `${namespace}\\${m[2]}` : m[2],
      });
    }
  };

  // Segment partition: [{namespace, text}] covering the whole file.
  const segments = [];
  const bracedRe = /(?:^|[;{}]|\?>|<\?php)\s*namespace\s+\\?([A-Za-z0-9_\\]*)\s*\{/gmi;
  let bm;
  let sawBraced = false;
  while ((bm = bracedRe.exec(cleanSrc)) !== null) {
    sawBraced = true;
    const openBrace = cleanSrc.indexOf("{", bm.index);
    let depth = 0;
    let closeBrace = -1;
    for (let i = openBrace; i < cleanSrc.length; i++) {
      if (cleanSrc[i] === "{") depth++;
      else if (cleanSrc[i] === "}") {
        depth--;
        if (depth === 0) { closeBrace = i; break; }
      }
    }
    if (closeBrace === -1) break; // unbalanced: caller treats leftovers as global segment
    const ns = (bm[1] || "").replace(/^\\+|\\+$/g, "");
    segments.push({ namespace: ns, start: openBrace + 1, end: closeBrace });
    bracedRe.lastIndex = closeBrace + 1;
  }

  const declarations = [];
  if (sawBraced && segments.length > 0) {
    for (const seg of segments) {
      collectFrom(";" + cleanSrc.slice(seg.start, seg.end), seg.namespace, declarations);
    }
    // Code outside braced blocks (declare directives, closing tags) can
    // only be global-segment code; scan it as such rather than dropping it.
    let cursor = 0;
    const outside = [];
    for (const seg of [...segments].sort((a, b) => a.start - b.start)) {
      if (seg.start > cursor) outside.push(cleanSrc.slice(cursor, seg.start));
      cursor = Math.max(cursor, seg.end + 1);
    }
    if (cursor < cleanSrc.length) outside.push(cleanSrc.slice(cursor));
    for (const text of outside) collectFrom(text, "", declarations);
    return { namespace: segments[0].namespace, declarations, braced: true };
  }

  // Unbracketed: split at each `namespace X;` statement.
  const nsRe = /(?:^|[;{}]|\?>|<\?php)\s*namespace\s+\\?([A-Za-z0-9_\\]+)\s*;/gmi;
  let globalText = "";
  let currentNs = "";
  let last = 0;
  let firstNs = null;
  let nm;
  while ((nm = nsRe.exec(cleanSrc)) !== null) {
    const stmtStart = nm.index;
    const stmtEnd = nm.index + nm[0].length;
    const before = cleanSrc.slice(last, stmtStart);
    if (currentNs === "" && firstNs === null) globalText += before;
    else if (before.trim() !== "") segments.push({ namespace: currentNs, text: before });
    currentNs = nm[1].replace(/^\\+|\\+$/g, "");
    if (firstNs === null) firstNs = currentNs;
    last = stmtEnd;
  }
  const tail = cleanSrc.slice(last);
  if (firstNs === null) {
    collectFrom(cleanSrc, "", declarations);
    return { namespace: "", declarations, braced: false };
  }
  if (globalText.trim() !== "") collectFrom(globalText, "", declarations);
  for (const seg of segments) collectFrom(seg.text, seg.namespace, declarations);
  collectFrom(tail, currentNs, declarations);
  return { namespace: firstNs, declarations, braced: false };
}

/**
 * True when a PHP file has no top-level executable side effects, i.e. every
 * depth-0 statement is a declaration, import, namespace/declare directive, a
 * harmless `defined(...) || exit`-style guard, a conditional shim guard, a
 * constant definition, or a function definition. Such files are safe to preload
 * eagerly with require_once.
 */
function isDeclarationPureFile(cleanSrc) {
  const s = String(cleanSrc).replace(/<\?php|\?>/g, " ");
  const heads = [];
  let buf = "";
  let cb = 0, pb = 0, sb = 0;
  let i = 0;
  const n = s.length;
  const pushHead = () => {
    if (buf.trim() !== "") heads.push(buf);
    buf = "";
  };
  while (i < n) {
    const ch = s[i];
    if (ch === "{" && pb === 0 && sb === 0) {
      if (cb === 0) pushHead();
      cb++;
      let d = 1;
      i++;
      while (i < n && d > 0) {
        if (s[i] === "{") d++;
        else if (s[i] === "}") d--;
        i++;
      }
      cb--;
      continue;
    }
    if (ch === "(") pb++;
    else if (ch === ")") { if (pb > 0) pb--; }
    else if (ch === "[") sb++;
    else if (ch === "]") { if (sb > 0) sb--; }
    else if (ch === "}") {
      if (cb > 0) { cb--; i++; continue; }
      return false;
    }
    buf += ch;
    if (ch === ";" && cb === 0 && pb === 0 && sb === 0) pushHead();
    i++;
  }
  pushHead();
  const allowed = [
    /^\s*$/,
    /^\s*namespace\b/,
    /^\s*use\b/,
    /^\s*declare\b/,
    /^\s*defined\s*\(/,
    /^\s*if\s*\(/,
    /^\s*const\b/,
    /^\s*define\s*\(/,
    /^\s*function\b/,
    /^\s*(?:abstract\s+|final\s+|readonly\s+)?(?:class|interface|trait|enum)\b/,
  ];
  return heads.every((h) => allowed.some((re) => re.test(h)));
}

/**
 * Dynamically discover every class/interface/trait/enum declared in an inlined
 * FrameworkClosure tree and emit a static O(1) classmap. Zero hardcoded symbol
 * names: the map is derived 100% from physical files on disk.
 *
 * @param {string} targetDir Absolute path of src/FrameworkClosure.
 * @returns {Promise<{ map: Record<string,string>, traits: string[], warnings: string[] }>}
 *   map: ORIGINAL FQCN => closure-relative path (posix, leading slash).
 *   traits: ORIGINAL FQCNs of pure-declaration trait files, safe for eager
 *     require_once preloading (paths resolve through `map`).
 *   warnings: non-fatal discovery notes (braced namespaces, impure trait files).
 */
export async function generateClosureClassmap(targetDir) {
  const map = {};
  const traits = [];
  const preloads = [];
  const warnings = [];
  const CORE_PRELOAD_ORDER = [
    "QualifierBase",
    "UserAccess",
    "BluePrint",
    "CapabilityPolicy",
    "ModuleInterface",
    "AbstractModule",
    "Plugin",
    "ModuleLoader",
    "RestHandler",
    "RestSetup",
    "Shortcode",
    "ShortcodesSetup",
    "Command",
    "CliSetup",
    "DeferredCall",
    "Template",
    "Assets",
  ];

  // Case-insensitive identity (PHP class names are case-insensitive):
  // lowercased FQCN -> { fqcn, rel, sha256 } of the winning declaration.
  const seenSymbols = new Map();

  async function visit(curDir) {
    const entries = await readdir(curDir, { withFileTypes: true });
    // Deterministic traversal: winner selection and diagnostics must not
    // depend on filesystem enumeration order.
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const full = path.join(curDir, entry.name);
      if (entry.isDirectory()) {
        const lower = entry.name.toLowerCase();
        // NOTE: "dependencies" is deliberately NOT skipped (P1-04): copied
        // dependency trees must be reachable through the closure classmap,
        // or the loader's legacy fallbacks consult an empty map for them.
        if (["views", "assets", "node_modules", ".git", "vendor", "tests", "unit-tests"].includes(lower)) continue;
        await visit(full);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith(".php")) continue;
      if (entry.name === "functions-closure.php" || entry.name === "closure-classmap.php") continue;
      const rel = "/" + path.relative(targetDir, full).replace(/\\/g, "/");
      const src = await readFile(full, "utf8");
      const clean = blankPhpNoise(src);
      const { declarations, braced } = parsePhpDeclarations(clean);
      if (braced && declarations.length === 0 && /\b(class|interface|trait|enum)\s+[A-Za-z_]/.test(clean)) {
        warnings.push(`braced-namespace file yielded no declarations for classmap: ${rel}`);
        continue;
      }
      const fileSha = crypto.createHash("sha256").update(src).digest("hex");
      for (const decl of declarations) {
        const key = decl.fqcn.toLowerCase();
        const seen = seenSymbols.get(key);
        if (seen) {
          if (seen.rel === rel) {
            // Same file declares the same FQCN twice: PHP fatal at runtime
            // (cannot redeclare class). Fail closed instead of silently
            // dropping the second declaration.
            throw new Error(
              `Ambiguous closure symbol ${decl.fqcn}: declared twice in the same file ${rel}. ` +
                "The closure classmap cannot resolve this symbol unambiguously; remove or rename one declaration.",
            );
          }
          if (seen.sha256 === fileSha) {
            // Byte-identical copies (mirrored trees): deterministic first
            // wins in sorted traversal order, recorded for visibility.
            warnings.push(`duplicate declaration ${decl.fqcn}: ${seen.rel} vs ${rel} (identical content, first wins)`);
            continue;
          }
          throw new Error(
            `Ambiguous closure symbol ${decl.fqcn}: declared by both ${seen.rel} and ${rel} with different content. ` +
              "The closure classmap cannot resolve this symbol unambiguously; remove or rename one declaration.",
          );
        }
        if (!seen) {
          seenSymbols.set(key, { fqcn: decl.fqcn, rel, sha256: fileSha });
          map[decl.fqcn] = rel;
        }
      }
      const base = entry.name.toLowerCase();
      const inTraitsDir = full.toLowerCase().split(path.sep).includes("traits");
      const traitDecls = declarations.filter((d) => d.kind === "trait");
      if (traitDecls.length > 0 && (inTraitsDir || base.startsWith("trait-"))) {
        const onlyTraits = traitDecls.length === declarations.length;
        if (onlyTraits && isDeclarationPureFile(clean)) {
          for (const traitDecl of traitDecls) traits.push(traitDecl.fqcn);
        } else {
          warnings.push(`trait file excluded from eager preload (impure or mixed): ${rel}`);
        }
      }

      // Collect pure-declaration core contracts and base classes for eager preload
      const inCoreDir = rel.startsWith("/Core/") || rel.startsWith("/core/");
      if (inCoreDir && isDeclarationPureFile(clean)) {
        for (const decl of declarations) {
          const shortName = decl.fqcn.split("\\").pop();
          if ((decl.kind === "class" || decl.kind === "interface") && CORE_PRELOAD_ORDER.includes(shortName)) {
            preloads.push(decl.fqcn);
          }
        }
      }
    }
  }
  await visit(targetDir);
  const sortedMap = {};
  for (const key of Object.keys(map).sort()) sortedMap[key] = map[key];
  traits.sort();

  preloads.sort((a, b) => {
    const aShort = a.split("\\").pop();
    const bShort = b.split("\\").pop();
    const aIdx = CORE_PRELOAD_ORDER.indexOf(aShort);
    const bIdx = CORE_PRELOAD_ORDER.indexOf(bShort);
    if (aIdx !== -1 && bIdx !== -1) return aIdx - bIdx;
    if (aIdx !== -1) return -1;
    if (bIdx !== -1) return 1;
    return a.localeCompare(b);
  });

  return { map: sortedMap, traits, preloads, warnings };
}

function phpStringLiteral(value) {
  return "'" + String(value).replace(/\\/g, "\\\\").replace(/'/g, "\\'") + "'";
}

function phpStringMap(obj) {
  const entries = Object.entries(obj).map(([k, v]) => `    ${phpStringLiteral(k)} => ${phpStringLiteral(v)},`);
  return `array(\n${entries.join("\n")}\n  )`;
}

function phpStringList(arr) {
  const entries = arr.map((v) => `    ${phpStringLiteral(v)},`);
  return `array(\n${entries.join("\n")}\n  )`;
}

/**
 * Resolve the emitted destination symbol for an ORIGINAL FQCN from a
 * transformer symbol map (`symbol-map.json` `classes` table). The table is
 * keyed by exact-case FQCN (plus a `\`-prefixed duplicate); matching falls
 * back case-insensitively because PHP class names are case-insensitive.
 * Returns the bare destination (no leading slash) or null when unknown.
 */
export function resolveMangledClassName(symbolClasses, fqcn) {
  if (!symbolClasses || typeof symbolClasses !== "object" || typeof fqcn !== "string" || fqcn === "") {
    return null;
  }
  if (Object.prototype.hasOwnProperty.call(symbolClasses, fqcn)) {
    return String(symbolClasses[fqcn]).replace(/^\\+/, "");
  }
  if (Object.prototype.hasOwnProperty.call(symbolClasses, `\\${fqcn}`)) {
    return String(symbolClasses[`\\${fqcn}`]).replace(/^\\+/, "");
  }
  const lower = fqcn.toLowerCase();
  for (const key of Object.keys(symbolClasses)) {
    if (key.toLowerCase() === lower || key.toLowerCase() === `\\${lower}`) {
      return String(symbolClasses[key]).replace(/^\\+/, "");
    }
  }
  return null;
}

/**
 * Post-transform enrichment for `closure-classmap.php`: the classmap is
 * generated pre-transform with ORIGINAL FQCN keys, but post-transform every
 * static reference uses the MANGLED destination — which no runtime loader can
 * derive from a hash. This adds `mangled => path` entries (same paths) so the
 * closure autoloader resolves mangled names O(1). Shape stays data-only
 * (`return array('map' => ..., 'traits' => ...)`), satisfying the Probe 2b
 * carve-out. Must run after `--batch`, before symbol-map deletion.
 *
 * @param {string} closureDir Absolute path of src/FrameworkClosure.
 * @param {object} symbolClasses Transformer `classes` table (FQCN => destination).
 * @returns {Promise<{ enriched: number, warnings: string[] }>}
 */
export async function enrichClosureClassmapFile(closureDir, symbolClasses) {
  const classmapPath = path.join(closureDir, "closure-classmap.php");
  let src;
  try {
    src = await readFile(classmapPath, "utf8");
  } catch {
    return { enriched: 0, warnings: [`closure-classmap.php not found in ${closureDir} (skipped)`] };
  }
  const destrung = src.replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/g, '""');
  if (
    !/return\s+array\s*\(/.test(destrung) ||
    /\b(class|function|trait|interface|echo|print|require|include|eval|exit|die)\b/.test(destrung)
  ) {
    throw new Error(`closure-classmap.php violates data-only shape: ${classmapPath}`);
  }
  const unescapePhpString = (s) => s.replace(/\\([\\'])/g, "$1");
  const map = {};
  const pairRe = /'((?:[^'\\]|\\.)*)'\s*=>\s*'((?:[^'\\]|\\.)*)'/g;
  let m;
  while ((m = pairRe.exec(src)) !== null) {
    map[unescapePhpString(m[1])] = unescapePhpString(m[2]);
  }
  const traitsMatch = src.match(/'traits'\s*=>\s*array\s*\(([\s\S]*?)\n\s*\)/);
  const traits = [];
  if (traitsMatch) {
    const itemRe = /'((?:[^'\\]|\\.)*)'\s*,?/g;
    let tm;
    while ((tm = itemRe.exec(traitsMatch[1])) !== null) {
      traits.push(unescapePhpString(tm[1]));
    }
  }
  const preloadsMatch = src.match(/'preloads'\s*=>\s*array\s*\(([\s\S]*?)\n\s*\)/);
  const preloads = [];
  if (preloadsMatch) {
    const itemRe = /'((?:[^'\\]|\\.)*)'\s*,?/g;
    let pm;
    while ((pm = itemRe.exec(preloadsMatch[1])) !== null) {
      preloads.push(unescapePhpString(pm[1]));
    }
  }
  const warnings = [];
  const additions = {};
  // PHP class names are case-insensitive: index emitted destinations by
  // lowercased name so Foo and FOO collide instead of silently coexisting.
  const emittedSeen = new Map();
  for (const existingKey of Object.keys(map)) {
    emittedSeen.set(existingKey.toLowerCase(), map[existingKey]);
  }
  for (const fqcn of Object.keys(map)) {
    const mangled = resolveMangledClassName(symbolClasses, fqcn);
    if (!mangled) {
      warnings.push(`no emitted destination for ${fqcn} (kept original-only)`);
      continue;
    }
    const mangledKey = mangled.toLowerCase();
    const existing = emittedSeen.get(mangledKey);
    if (existing !== undefined) {
      if (existing !== map[fqcn]) {
        // Two distinct originals emitting to one destination is a C1
        // short-name collision: both declarations would load under the
        // same emitted name. Fail closed (P1-04) instead of warning and
        // silently keeping the first — the assembler must never publish
        // an ambiguous closure map.
        throw new Error(
          `Ambiguous emitted closure symbol ${mangled}: both ${fqcn} (${map[fqcn]}) and an earlier original ` +
            `mapping to ${existing} claim this destination (C1 collision). Refusing to enrich the closure classmap.`,
        );
      }
      continue;
    }
    if (mangled !== fqcn) {
      additions[mangled] = map[fqcn];
      emittedSeen.set(mangledKey, map[fqcn]);
    }
  }
  const enrichedTraits = [...traits];
  for (const fqcn of traits) {
    const mangled = resolveMangledClassName(symbolClasses, fqcn);
    if (mangled && mangled !== fqcn && !enrichedTraits.includes(mangled)) {
      enrichedTraits.push(mangled);
    }
  }
  const enrichedPreloads = [...preloads];
  for (const fqcn of preloads) {
    const mangled = resolveMangledClassName(symbolClasses, fqcn);
    if (mangled && mangled !== fqcn && !enrichedPreloads.includes(mangled)) {
      enrichedPreloads.push(mangled);
    }
  }
  if (Object.keys(additions).length === 0) {
    return { enriched: 0, warnings };
  }
  const merged = { ...map };
  for (const key of Object.keys(additions).sort()) {
    merged[key] = additions[key];
  }
  const preloadsOut = preloadsMatch ? `\n  'preloads' => ${phpStringList(enrichedPreloads)},` : "";
  const out =
    `<?php\n` +
    `return array(\n  'map' => ${phpStringMap(merged)},\n  'traits' => ${phpStringList(enrichedTraits)},${preloadsOut}\n);\n`;
  await writeFile(classmapPath, out, "utf8");
  return { enriched: Object.keys(additions).length, warnings };
}

/**
 * Dynamically detects whether a consumer plugin depends on or uses the WPDev framework.
 *
 * Inspects multiple sources in priority order:
 * 1. Plugin header ("Requires Plugins: ...wpdev")
 * 2. wpdev.json / project.config.json (in staging or source root)
 * 3. composer.json (require / require-dev for wpdev/*)
 * 4. Embedded framework directories (includes/framework, packages/framework)
 *
 * No static consumer allowlist: unknown consumers fail closed
 * (isFrameworkConsumer: false) unless tiers 1-4 match.
 * @param {Object} options
 * @returns {{ isFrameworkConsumer: boolean, reason: string|null, metadata: Object }}
 */
export function detectConsumerFrameworkUsage({
  consumer,
  stagingPlugin = null,
  sourceRoot = null,
  mainPhpHeader = "",
  sourceComposerModel = null,
  wpdevConfig = null,
} = {}) {
  const metadata = {
    wpdevConfig: null,
    composerModel: null,
    embeddedFrameworkDir: null,
  };

  // 1. Check main PHP header
  if (mainPhpHeader && /Requires Plugins:.*wpdev/i.test(mainPhpHeader)) {
    return { isFrameworkConsumer: true, reason: "header_requires_wpdev", metadata };
  }

  // 2. Resolve and inspect wpdev.json or project.config.json
  let resolvedConfig = wpdevConfig;
  if (!resolvedConfig) {
    const configCandidates = [
      stagingPlugin ? path.join(stagingPlugin, "wpdev.json") : null,
      sourceRoot ? path.join(sourceRoot, "wpdev.json") : null,
      stagingPlugin ? path.join(stagingPlugin, "project.config.json") : null,
      sourceRoot ? path.join(sourceRoot, "project.config.json") : null,
    ].filter(Boolean);

    for (const cfgPath of configCandidates) {
      if (fs.existsSync(cfgPath)) {
        try {
          resolvedConfig = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
          break;
        } catch {}
      }
    }
  }
  if (resolvedConfig && typeof resolvedConfig === "object") {
    metadata.wpdevConfig = resolvedConfig;
    const phpFramework = resolvedConfig.features?.phpFramework || resolvedConfig.phpFramework || resolvedConfig.framework;
    if (phpFramework === "wpdev") {
      return { isFrameworkConsumer: true, reason: "wpdev_config_framework", metadata };
    }
    if (resolvedConfig.kitVersion || resolvedConfig.schema || resolvedConfig.vendorPrefix?.toLowerCase().includes("wpdev")) {
      return { isFrameworkConsumer: true, reason: "wpdev_kit_manifest", metadata };
    }
  }

  // 3. Inspect composer.json
  let resolvedComposer = sourceComposerModel;
  if (!resolvedComposer) {
    const composerCandidates = [
      stagingPlugin ? path.join(stagingPlugin, "composer.json") : null,
      sourceRoot ? path.join(sourceRoot, "composer.json") : null,
    ].filter(Boolean);

    for (const cPath of composerCandidates) {
      if (fs.existsSync(cPath)) {
        try {
          resolvedComposer = JSON.parse(fs.readFileSync(cPath, "utf8"));
          break;
        } catch {}
      }
    }
  }
  if (resolvedComposer && typeof resolvedComposer === "object") {
    metadata.composerModel = resolvedComposer;
    const req = { ...(resolvedComposer.require || {}), ...(resolvedComposer["require-dev"] || {}) };
    for (const pkg of Object.keys(req)) {
      if (pkg === "wpdev/framework" || pkg.startsWith("wpdev/")) {
        return { isFrameworkConsumer: true, reason: "composer_require_wpdev", metadata };
      }
    }
    // Check PSR-4 autoload for WPDev namespaces
    const psr4 = resolvedComposer.autoload?.["psr-4"] || {};
    for (const ns of Object.keys(psr4)) {
      if (/^WPDev\\/i.test(ns)) {
        return { isFrameworkConsumer: true, reason: "composer_psr4_wpdev", metadata };
      }
    }
  }

  // 4. Check for embedded framework directory
  const embeddedCandidates = [
    stagingPlugin ? path.join(stagingPlugin, "includes/framework") : null,
    sourceRoot ? path.join(sourceRoot, "includes/framework") : null,
    stagingPlugin ? path.join(stagingPlugin, "includes/wpdev-framework") : null,
    sourceRoot ? path.join(sourceRoot, "includes/wpdev-framework") : null,
    stagingPlugin ? path.join(stagingPlugin, "includes/wpdev") : null,
    sourceRoot ? path.join(sourceRoot, "includes/wpdev") : null,
    stagingPlugin ? path.join(stagingPlugin, "packages/framework") : null,
    sourceRoot ? path.join(sourceRoot, "packages/framework") : null,
  ].filter(Boolean);

  for (const dir of embeddedCandidates) {
    if (fs.existsSync(dir) && fs.readdirSync(dir).length > 0) {
      metadata.embeddedFrameworkDir = dir;
      return { isFrameworkConsumer: true, reason: "embedded_framework_dir", metadata };
    }
  }

  return { isFrameworkConsumer: false, reason: null, metadata };
}

function slugToPascalCase(slug) {
  return String(slug || "")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join("");
}

/**
 * Point the inlined core at the closure tree without replacing a PSR-4
 * prefix the consumer already owns. Composer matches the longest prefix,
 * so `Ns\Core\` can target the closure while `Ns\` stays on `src/`.
 *
 * @param {Record<string, string>|null|undefined} psr4
 * @param {string} consumerNs
 * @returns {Record<string, string>}
 */
export function assignInlinedFrameworkAutoload(psr4, consumerNs) {
  const next = { ...(psr4 || {}) };
  if (consumerNs) {
    next[`${consumerNs}\\Core\\`] = "src/FrameworkClosure/Core/Core/";
  }
  if (!Object.prototype.hasOwnProperty.call(next, "WPDev\\")) {
    next["WPDev\\"] = "src/FrameworkClosure/Core/";
  }
  return next;
}

export function resolveConsumerNamespace({
  consumer,
  sourceComposerModel = null,
  explicitNamespace = null,
  wpdevConfig = null,
} = {}) {
  if (explicitNamespace && typeof explicitNamespace === "string" && explicitNamespace.trim()) {
    return explicitNamespace.trim().replace(/^\\+|\\+$/g, "");
  }

  // Check wpdevConfig / wpdev.json globalName or namespace
  if (wpdevConfig && typeof wpdevConfig === "object") {
    const candidateName = wpdevConfig.globalName || wpdevConfig.namespace || wpdevConfig.rootNamespace;
    if (typeof candidateName === "string" && candidateName.trim()) {
      return candidateName.trim().replace(/\./g, "\\").replace(/^\\+|\\+$/g, "");
    }
  }

  const psr4 = sourceComposerModel?.autoload?.["psr-4"];
  if (psr4 && typeof psr4 === "object") {
    const rawKeys = Object.keys(psr4).map((k) => k.replace(/^\\+|\\+$/g, "")).filter(Boolean);
    // Ignore framework namespaces when resolving the consumer's own root namespace
    const nonFrameworkKeys = rawKeys.filter((k) => !/^WPDev(\\|$)/i.test(k));
    const keys = nonFrameworkKeys.length > 0 ? nonFrameworkKeys : rawKeys;
    if (keys.length === 1) {
      return keys[0];
    }
    if (keys.length > 1) {
      const normConsumer = String(consumer || "").toLowerCase().replace(/[^a-z0-9]/g, "");
      const match = keys.find((k) => {
        const norm = k.toLowerCase().replace(/[^a-z0-9]/g, "");
        return norm === normConsumer || norm.endsWith(normConsumer) || normConsumer.startsWith(norm) || norm.startsWith(normConsumer);
      });
      if (match) {
        return match;
      }
      const rootPrefixes = new Set(keys.map((k) => k.split("\\")[0]));
      if (rootPrefixes.size === 1) {
        return [...rootPrefixes][0];
      }
      throw new Error(
        `Ambiguous PSR-4 configuration for consumer '${consumer}': multiple root namespaces [${keys.join(
          ", "
        )}]. Explicit consumer namespace is required (fail-closed).`
      );
    }
  }

  if (consumer) {
    return slugToPascalCase(consumer);
  }

  throw new Error("Unable to resolve consumer namespace: consumer slug is required");
}

export function resolveStaticPhpPathExpression(expr, origDir) {
  if (!expr || typeof expr !== "string" || !origDir) {
    return null;
  }
  let clean = expr.trim();
  if (clean.startsWith("(") && clean.endsWith(")")) {
    clean = clean.slice(1, -1).trim();
  }
  const parts = [];
  let current = "";
  let inQuote = null;
  let parenDepth = 0;
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i];
    if (inQuote) {
      if (c === inQuote && clean[i - 1] !== "\\") {
        inQuote = null;
      }
      current += c;
    } else if (c === '"' || c === "'") {
      inQuote = c;
      current += c;
    } else if (c === "(") {
      parenDepth++;
      current += c;
    } else if (c === ")") {
      parenDepth--;
      current += c;
    } else if (parenDepth === 0 && (c === "," || c === "[" || c === "]" || c === "{" || c === "}" || c === ";")) {
      return null;
    } else if (c === "." && parenDepth === 0) {
      parts.push(current.trim());
      current = "";
    } else {
      current += c;
    }
  }
  if (inQuote || parenDepth !== 0) {
    return null;
  }
  if (current.trim()) {
    parts.push(current.trim());
  }

  let resolved = "";
  for (const part of parts) {
    if ((part.startsWith("'") && part.endsWith("'")) || (part.startsWith('"') && part.endsWith('"'))) {
      const lit = part.slice(1, -1);
      resolved = path.join(resolved || origDir, lit);
    } else if (part === "__DIR__") {
      resolved = origDir;
    } else if (part === "__FILE__") {
      resolved = path.join(origDir, "file.php");
    } else if (/^dirname\s*\(/.test(part)) {
      let count = 0;
      let p = part;
      const levelsMatch = p.match(/^dirname\s*\(\s*(.+?)\s*,\s*(\d+)\s*\)$/);
      if (levelsMatch) {
        count = parseInt(levelsMatch[2], 10);
        p = levelsMatch[1];
      } else {
        while (/^dirname\s*\(/.test(p)) {
          count++;
          p = p.replace(/^dirname\s*\(\s*/, "").replace(/\s*\)$/, "");
        }
      }
      let baseDir = origDir;
      if (p === "__FILE__") {
        count--;
      }
      for (let k = 0; k < count; k++) {
        baseDir = path.dirname(baseDir);
      }
      resolved = baseDir;
    } else {
      return null;
    }
  }
  return resolved ? path.resolve(resolved) : null;
}

export function removeWpdevPluginRequirement(mainPhp) {
  return mainPhp.replace(
    /^([ \t]*\*[ \t]*Requires Plugins:[ \t]*)(.+)$/gim,
    (match, prefix, pluginsList) => {
      const plugins = pluginsList
        .split(",")
        .map((p) => p.trim())
        .filter(Boolean);
      const remaining = plugins.filter((p) => p.toLowerCase() !== "wpdev");
      if (remaining.length === 0) {
        return "";
      }
      return `${prefix}${remaining.join(", ")}\n`;
    }
  );
}

export function injectFunctionsClosureLoader(mainPhp) {
  if (mainPhp.includes("functions-closure.php")) {
    return mainPhp;
  }
  const loaderSnippet = `\nif (file_exists(__DIR__ . '/src/FrameworkClosure/functions-closure.php')) {\n    require_once __DIR__ . '/src/FrameworkClosure/functions-closure.php';\n}`;
  if (/(require_once\s+\$vendor_autoload;\s*\})/s.test(mainPhp)) {
    return mainPhp.replace(/(require_once\s+\$vendor_autoload;\s*\})/s, `$1${loaderSnippet}`);
  }
  if (/(require(?:_once)?\s+['"][^'"]*vendor\/autoload\.php['"]\s*;)/.test(mainPhp)) {
    return mainPhp.replace(/(require(?:_once)?\s+['"][^'"]*vendor\/autoload\.php['"]\s*;)/, `$1${loaderSnippet}`);
  }
  if (/(require(?:_once)?\s+\$[^;]*autoload[^;]*;)/.test(mainPhp)) {
    return mainPhp.replace(/(require(?:_once)?\s+\$[^;]*autoload[^;]*;)/, `$1${loaderSnippet}`);
  }
  if (/(defined\s*\(\s*['"](?:ABSPATH|WPINC)['"]\s*\)\s*(?:\|\||or)\s*(?:exit|die)(?:\s*\([^)]*\))?\s*;)/i.test(mainPhp)) {
    return mainPhp.replace(/(defined\s*\(\s*['"](?:ABSPATH|WPINC)['"]\s*\)\s*(?:\|\||or)\s*(?:exit|die)(?:\s*\([^)]*\))?\s*;)/i, `$1${loaderSnippet}\n`);
  }
  if (/(if\s*\(\s*!\s*defined\s*\(\s*['"](?:ABSPATH|WPINC)['"]\s*\)\s*\)\s*(?:\{\s*)?(?:exit|die)(?:\s*\([^)]*\))?\s*;\s*(?:\}\s*)?)/i.test(mainPhp)) {
    return mainPhp.replace(/(if\s*\(\s*!\s*defined\s*\(\s*['"](?:ABSPATH|WPINC)['"]\s*\)\s*\)\s*(?:\{\s*)?(?:exit|die)(?:\s*\([^)]*\))?\s*;\s*(?:\}\s*)?)/i, `$1${loaderSnippet}\n`);
  }
  if (/(namespace\s+[A-Za-z0-9_\\]*\s*\{)/.test(mainPhp)) {
    return mainPhp.replace(/(namespace\s+[A-Za-z0-9_\\]*\s*\{)/, `$1${loaderSnippet}\n`);
  }
  if (/(namespace\s+[A-Za-z0-9_\\]+\s*;)/.test(mainPhp)) {
    return mainPhp.replace(/(namespace\s+[A-Za-z0-9_\\]+\s*;)/, `$1\n${loaderSnippet}\n`);
  }
  if (/(declare\s*\([^)]*\)\s*;)/.test(mainPhp)) {
    return mainPhp.replace(/(declare\s*\([^)]*\)\s*;)/, `$1\n${loaderSnippet}\n`);
  }
  if (/(<\?php[\s\S]*?\/\*\*[\s\S]*?\*\/\s*)/.test(mainPhp)) {
    return mainPhp.replace(/(<\?php[\s\S]*?\/\*\*[\s\S]*?\*\/\s*)/, `$1${loaderSnippet}\n`);
  }
  return mainPhp.replace(/(<\?php\s*)/, `$1${loaderSnippet}\n`);
}

export async function inlineWpdevClosure({
  stagingPlugin,
  consumer,
  contentRoot,
  sourceRoot = null,
  wpdevPluginDirOverride = null,
  sourceComposerModel = null,
  inlineFramework = null,
  frameworkProvider = null,
  consumerNamespace = null,
  bootstrapFile = null,
}) {
  let wpdevPluginDir;
  if (frameworkProvider) {
    wpdevPluginDir = frameworkProvider;
  } else if (wpdevPluginDirOverride && fs.existsSync(wpdevPluginDirOverride)) {
    wpdevPluginDir = wpdevPluginDirOverride;
  } else {
    const candidateProviderDirs = [
      sourceRoot ? path.join(sourceRoot, "includes/framework") : null,
      path.join(stagingPlugin, "includes/framework"),
      sourceRoot ? path.join(sourceRoot, "includes/wpdev-framework") : null,
      path.join(stagingPlugin, "includes/wpdev-framework"),
      sourceRoot ? path.join(sourceRoot, "includes/wpdev") : null,
      path.join(stagingPlugin, "includes/wpdev"),
      sourceRoot ? path.join(sourceRoot, "packages/framework") : null,
      path.join(stagingPlugin, "packages/framework"),
      contentRoot ? path.join(contentRoot, "plugins/wpdev") : path.join(process.cwd(), "plugins/wpdev"),
    ].filter(Boolean);
    wpdevPluginDir = candidateProviderDirs.find((d) => fs.existsSync(d)) || candidateProviderDirs[0];
  }
  const bootstrapFileName = bootstrapFile ? path.basename(bootstrapFile) : `${consumer}.php`;
  const mainPhpPath = path.join(stagingPlugin, bootstrapFileName);
  const mainPhpExists = fs.existsSync(mainPhpPath);
  const mainPhpHeader = mainPhpExists ? await readFile(mainPhpPath, "utf8") : "";
  const headerRequiresWpdev = /Requires Plugins:.*wpdev/i.test(mainPhpHeader);

  const frameworkUsage = detectConsumerFrameworkUsage({
    consumer,
    stagingPlugin,
    sourceRoot,
    mainPhpHeader,
    sourceComposerModel,
  });

  const shouldInline = inlineFramework === true
    || (inlineFramework !== false && (
      frameworkUsage.isFrameworkConsumer
      || wpdevPluginDirOverride !== null
      || Boolean(frameworkProvider)
    ));

  if (!shouldInline) {
    return { inlinedFiles: 0 };
  }

  // Preflight validation: missing required framework provider must fail closed BEFORE touching any headers (R09, V3-10)
  if (!fs.existsSync(wpdevPluginDir)) {
    throw new Error(`Required framework provider directory does not exist: ${wpdevPluginDir}`);
  }
  const providerEntries = fs.readdirSync(wpdevPluginDir).filter(e => !e.startsWith("."));
  if (providerEntries.length === 0) {
    throw new Error(`Framework provider directory '${wpdevPluginDir}' is empty`);
  }
  const hasFrameworkStructure = providerEntries.some(e => ["modules", "packages", "src"].includes(e));
  if (!hasFrameworkStructure) {
    throw new Error(`Framework provider directory '${wpdevPluginDir}' is incomplete (missing modules/, packages/, or src/)`);
  }

  const targetDir = path.join(stagingPlugin, "src/FrameworkClosure");
  const functionsDir = path.join(targetDir, "functions");
  await mkdir(functionsDir, { recursive: true });

  const destinationMap = new Map();
  const sourceToDestMap = new Map();
  const destToSourceMap = new Map();
  const inlinedManifest = [];
  let inlinedCount = 0;
  const copiedFiles = [];

  async function safeCopyFile(srcPath, destPath) {
    const bytes = await readFile(srcPath);
    const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
    if (destinationMap.has(destPath)) {
      const existing = destinationMap.get(destPath);
      if (existing.sha256 !== sha256) {
        throw new Error(
          `CRITICAL STRUCTURAL COLLISION: Destination '${destPath}' was targeted by multiple sources with conflicting content:\n` +
          `  1: ${existing.sourcePath} (SHA: ${existing.sha256})\n` +
          `  2: ${srcPath} (SHA: ${sha256})`
        );
      }
      return;
    }
    await mkdir(path.dirname(destPath), { recursive: true });
    await writeFile(destPath, bytes);
    destinationMap.set(destPath, { sourcePath: srcPath, sha256 });
    sourceToDestMap.set(path.resolve(srcPath), path.resolve(destPath));
    destToSourceMap.set(path.resolve(destPath), path.resolve(srcPath));
    inlinedManifest.push({
      source: path.relative(wpdevPluginDir, srcPath).replace(/\\/g, "/"),
      destination: path.relative(stagingPlugin, destPath).replace(/\\/g, "/"),
      sha256,
      bytes: bytes.length
    });
    copiedFiles.push(destPath);
    inlinedCount++;
  }

  // Discover all files in modules/ directory or fallback to REQUIRED_WPDEV_MODULE_FILES
  const modulesRoot = path.join(wpdevPluginDir, "modules");
  if (fs.existsSync(modulesRoot)) {
    async function visitDir(curDir) {
      const entries = await readdir(curDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue;
        const full = path.join(curDir, entry.name);
        if (entry.isDirectory()) {
          const lower = entry.name.toLowerCase();
          if (["tests", "unit-tests", "node_modules", ".git", "vendor", "dependencies", "functions", "legacy"].includes(lower)) {
            continue;
          }
          await visitDir(full);
        } else if (entry.isFile() && entry.name.endsWith(".php")) {
          const rel = path.relative(wpdevPluginDir, full).replace(/\\/g, "/");
          if (REQUIRED_WPDEV_FUNCTION_FILES.includes(rel)) {
            continue;
          }
          if (rel.includes("/src/")) {
            const dest = path.join(targetDir, rel);
            await safeCopyFile(full, dest);
          }
        }
      }
    }
    await visitDir(modulesRoot);
  }

  // Ensure all explicit REQUIRED_WPDEV_MODULE_FILES are copied
  for (const relFile of REQUIRED_WPDEV_MODULE_FILES) {
    const srcPath = path.join(wpdevPluginDir, relFile);
    if (fs.existsSync(srcPath)) {
      const destPath = path.join(targetDir, relFile);
      await safeCopyFile(srcPath, destPath);
    }
  }

  // Copy selected dependency trees wholesale (P1-04). The generic modules
  // walk skips `dependencies/` entirely, so without this the closure could
  // only reach the handful of explicitly listed BerlinDB/PSR-Log files —
  // and the closure classmap skipped the directory too, leaving the
  // loader's BerlinDB legacy fallback consulting an empty map. A tree is
  // required when the provider's own dependencies manifest declares it or
  // when its package directory is present; a required-but-missing tree
  // fails closed instead of shipping a closure with a dangling edge.
  const REQUIRED_DEPENDENCY_TREES = [
    "modules/core/dependencies/berlindb/core/src",
    "modules/core/dependencies/psr/log/src",
    "modules/core/dependencies/rakit/validation/src",
  ];
  const declaredDepRoots = new Set();
  try {
    const depManifestPath = path.join(wpdevPluginDir, "modules/core/dependencies/manifest.php");
    if (fs.existsSync(depManifestPath)) {
      const depManifestPhp = await readFile(depManifestPath, "utf8");
      for (const m of depManifestPhp.matchAll(/__DIR__\s*\.\s*'([^']+)'/g)) {
        declaredDepRoots.add(m[1].replace(/^\//, ""));
      }
    }
  } catch {
    // The manifest is advisory for requirement detection; directory
    // presence below still decides, and the assembler preflight is
    // fail-closed for the provider itself.
  }
  const DEP_COPY_SKIP_DIRS = new Set(["tests", "unit-tests", "docs", "examples", "node_modules", ".git", "vendor"]);
  async function copyDependencyTree(relDir) {
    const srcDir = path.join(wpdevPluginDir, relDir);
    async function walk(cur) {
      const entries = await readdir(cur, { withFileTypes: true });
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const entry of entries) {
        if (entry.name.startsWith(".") || entry.name === "Thumbs.db") continue;
        const srcPath = path.join(cur, entry.name);
        if (entry.isDirectory()) {
          if (DEP_COPY_SKIP_DIRS.has(entry.name.toLowerCase())) continue;
          await walk(srcPath);
        } else if (entry.isFile()) {
          const rel = path.relative(wpdevPluginDir, srcPath).replace(/\\/g, "/");
          await safeCopyFile(srcPath, path.join(targetDir, rel));
        }
      }
    }
    await walk(srcDir);
  }
  for (const relDir of REQUIRED_DEPENDENCY_TREES) {
    const srcDir = path.join(wpdevPluginDir, relDir);
    if (fs.existsSync(srcDir)) {
      await copyDependencyTree(relDir);
      continue;
    }
    const depRel = relDir.slice("modules/core/dependencies/".length);
    const declared =
      declaredDepRoots.has(depRel) ||
      [...declaredDepRoots].some((r) => depRel.startsWith(r + "/") || r.startsWith(depRel + "/"));
    const parentPresent = fs.existsSync(path.join(wpdevPluginDir, path.dirname(relDir)));
    if (declared || parentPresent) {
      throw new Error(
        `Required framework dependency tree missing for consumer '${consumer}': ${relDir} (provider '${wpdevPluginDir}'). ` +
          "The inlined closure references this dependency; refusing to ship an artifact whose autoload edge dangles.",
      );
    }
  }

  // Copy all function files into src/FrameworkClosure/functions/
  const functionFilesToProcess = [];
  for (const relDir of REQUIRED_WPDEV_FUNCTION_DIRS) {
    const srcDir = path.join(wpdevPluginDir, relDir);
    if (fs.existsSync(srcDir)) {
      const entries = await readdir(srcDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue;
        if (entry.name.endsWith(".php")) {
          const srcFile = path.join(srcDir, entry.name);
          const destFile = path.join(functionsDir, entry.name);
          await safeCopyFile(srcFile, destFile);
          functionFilesToProcess.push(destFile);
        }
      }
    }
  }
  for (const relFile of REQUIRED_WPDEV_FUNCTION_FILES) {
    const srcFile = path.join(wpdevPluginDir, relFile);
    if (fs.existsSync(srcFile)) {
      const destFile = path.join(functionsDir, path.basename(relFile));
      await safeCopyFile(srcFile, destFile);
      functionFilesToProcess.push(destFile);
    }
  }

  // Wrap all function definitions with if (!function_exists('...')) guards using PHP token_get_all
  const phpWrapperScript = `
function wrap_php_functions($code) {
    if (stripos($code, 'function') === false) {
        return $code;
    }
    $tokens = token_get_all($code);
    $output = "";
    $in_class = 0;
    $class_depth = 0;
    $len = count($tokens);
    for ($i = 0; $i < $len; $i++) {
        $t = $tokens[$i];
        if (is_array($t)) {
            if ($t[0] === T_CLASS || $t[0] === T_TRAIT || $t[0] === T_INTERFACE || (defined('T_ENUM') && $t[0] === T_ENUM)) {
                $in_class = 1;
            } elseif ($t[0] === T_FUNCTION && $in_class === 0) {
                $fn_name = "";
                for ($j = $i + 1; $j < $len; $j++) {
                    $tok_j = $tokens[$j];
                    if (is_array($tok_j) && ($tok_j[0] === T_WHITESPACE || $tok_j[0] === T_COMMENT || $tok_j[0] === T_DOC_COMMENT)) {
                        continue;
                    }
                    if ($tok_j === "&") {
                        continue;
                    }
                    if (is_array($tok_j) && $tok_j[0] === T_STRING) {
                        $fn_name = $tok_j[1];
                    }
                    break;
                }
                if ($fn_name !== "") {
                    $is_already_guarded = false;
                    $count = 0;
                    for ($b = $i - 1; $b >= 0 && $count < 30; $b--) {
                        $tb = $tokens[$b];
                        if (is_array($tb) && ($tb[0] === T_WHITESPACE || $tb[0] === T_COMMENT || $tb[0] === T_DOC_COMMENT)) continue;
                        $count++;
                        if (is_array($tb) && in_array($tb[0], [T_FUNCTION, T_CLASS, T_TRAIT, T_INTERFACE, T_RETURN], true)) break;
                        if ($tb === ";") break;
                        if (is_array($tb) && $tb[0] === T_STRING && strtolower($tb[1]) === "function_exists") {
                            for ($j = $b + 1; $j < $i; $j++) {
                                $tj = $tokens[$j];
                                if (is_array($tj) && ($tj[0] === T_WHITESPACE || $tj[0] === T_COMMENT || $tj[0] === T_DOC_COMMENT)) continue;
                                if ($tj === "(") continue;
                                if (is_array($tj) && $tj[0] === T_CONSTANT_ENCAPSED_STRING && substr(trim($tj[1]), 1, -1) === $fn_name) {
                                    $is_already_guarded = true;
                                }
                                break;
                            }
                        }
                    }
                    if ($is_already_guarded) {
                        $output .= $t[1];
                        continue;
                    }
                    $output .= "if (!function_exists(\x27" . $fn_name . "\x27)) {\n";
                    $func_tokens = [$t];
                    $i++;
                    $brace_count = 0;
                    $started = false;
                    for (; $i < $len; $i++) {
                        $tok = $tokens[$i];
                        $func_tokens[] = $tok;
                        $tok_str = is_array($tok) ? $tok[1] : $tok;
                        if ($tok_str === "{") {
                            $brace_count++;
                            $started = true;
                        } elseif ($tok_str === "}") {
                            $brace_count--;
                            if ($started && $brace_count === 0) {
                                break;
                            }
                        }
                    }
                    foreach ($func_tokens as $ft) {
                        $output .= is_array($ft) ? $ft[1] : $ft;
                    }
                    $output .= "\n}\n";
                    continue;
                }
            }
            $output .= $t[1];
        } else {
            if ($in_class > 0) {
                if ($t === "{") {
                    $class_depth++;
                } elseif ($t === "}") {
                    $class_depth--;
                    if ($class_depth <= 0) {
                        $in_class = 0;
                        $class_depth = 0;
                    }
                }
            }
            $output .= $t;
        }
    }
    return $output;
}
function wrap_traits_and_interfaces($code) {
    if (stripos($code, 'trait') === false && stripos($code, 'interface') === false) {
        return $code;
    }
    $tokens = token_get_all($code);
    $output = "";
    $ns = "";
    $len = count($tokens);
    for ($i = 0; $i < $len; $i++) {
        $t = $tokens[$i];
        if (is_array($t)) {
            if ($t[0] === T_NAMESPACE) {
                $ns = "";
                for ($j = $i + 1; $j < $len; $j++) {
                    if (is_array($tokens[$j]) && ($tokens[$j][0] === T_STRING || (defined('T_NAME_QUALIFIED') && $tokens[$j][0] === T_NAME_QUALIFIED))) {
                        $ns .= $tokens[$j][1];
                    } elseif ($tokens[$j] === ';') {
                        break;
                    }
                }
            } elseif ($t[0] === T_TRAIT || $t[0] === T_INTERFACE) {
                $kind = ($t[0] === T_TRAIT) ? 'trait_exists' : 'interface_exists';
                $name = "";
                for ($j = $i + 1; $j < $len; $j++) {
                    if (is_array($tokens[$j]) && ($tokens[$j][0] === T_WHITESPACE || $tokens[$j][0] === T_COMMENT || $tokens[$j][0] === T_DOC_COMMENT)) continue;
                    if (is_array($tokens[$j]) && $tokens[$j][0] === T_STRING) {
                        $name = $tokens[$j][1];
                    }
                    break;
                }
                if ($name !== "") {
                    $fqcn = ($ns !== '') ? ($ns . '\\\\' . $name) : $name;
                    $output .= "if (!" . $kind . "(\x27" . $fqcn . "\x27, false)) {\n";
                    $body_tokens = [$t];
                    $i++;
                    $brace_count = 0;
                    $started = false;
                    for (; $i < $len; $i++) {
                        $tok = $tokens[$i];
                        $body_tokens[] = $tok;
                        $tok_str = is_array($tok) ? $tok[1] : $tok;
                        if ($tok_str === "{") {
                            $brace_count++;
                            $started = true;
                        } elseif ($tok_str === "}") {
                            $brace_count--;
                            if ($started && $brace_count === 0) break;
                        }
                    }
                    foreach ($body_tokens as $bt) {
                        $output .= is_array($bt) ? $bt[1] : $bt;
                    }
                    $output .= "\n}\n";
                    continue;
                }
            }
            $output .= $t[1];
        } else {
            $output .= $t;
        }
    }
    return $output;
}
foreach ($argv as $idx => $f) {
    if ($idx === 0) continue;
    if (is_file($f)) {
        $src = file_get_contents($f);
        $res = wrap_php_functions($src);
        $res = wrap_traits_and_interfaces($res);
        file_put_contents($f, $res);
    }
}
`;
  if (functionFilesToProcess.length > 0) {
    await execFileAsync("php", ["-d", "memory_limit=1G", "-r", phpWrapperScript, "--", ...functionFilesToProcess]);
  }

  // Also apply trait/interface wrapper to all files in FrameworkClosure
  const wrapTraitsScript = `
${phpWrapperScript}
  $dir = $argv[1];
  $iterator = new RecursiveIteratorIterator(new RecursiveDirectoryIterator($dir, RecursiveDirectoryIterator::SKIP_DOTS));
  foreach ($iterator as $file) {
      if ($file->isFile() && $file->getExtension() === 'php') {
          $p = $file->getPathname();
          $code = file_get_contents($p);
          if (stripos($code, 'trait') === false && stripos($code, 'interface') === false) {
              continue;
          }
          $wrapped = wrap_traits_and_interfaces($code);
          if ($wrapped !== $code) {
              file_put_contents($p, $wrapped);
          }
      }
  }
`;
  await execFileAsync("php", ["-d", "memory_limit=1G", "-r", wrapTraitsScript, "--", targetDir]);

  // Normalize internal cross-module requires in all FrameworkClosure php files
  // using PHP's token_get_all to ensure 100% immunity to comments, docblocks, and strings
  const normalizeRequiresScript = `
function resolve_static_php_path_expr($expr, $orig_dir) {
    $clean = trim($expr);
    if (strpos($clean, '(') === 0 && substr($clean, -1) === ')') {
        $clean = trim(substr($clean, 1, -1));
    }
    $tokens = token_get_all('<?php ' . $clean . ';');
    $parts = [];
    $current = '';
    $parenDepth = 0;
    $count = count($tokens);
    for ($i = 1; $i < $count - 1; $i++) {
        $t = $tokens[$i];
        $s = is_array($t) ? $t[1] : $t;
        if ($s === '(') {
            $parenDepth++;
        } elseif ($s === ')') {
            $parenDepth--;
        } elseif ($parenDepth === 0 && ($s === ',' || $s === '[' || $s === ']' || $s === '{' || $s === '}' || $s === ';')) {
            return null;
        } elseif ($parenDepth === 0 && $s === '.') {
            $parts[] = trim($current);
            $current = '';
            continue;
        }
        $current .= $s;
    }
    if ($parenDepth !== 0) {
        return null;
    }
    if (trim($current) !== '') {
        $parts[] = trim($current);
    }

    $resolved = '';
    foreach ($parts as $part) {
        if ((strpos($part, "'") === 0 && substr($part, -1) === "'") || (strpos($part, '"') === 0 && substr($part, -1) === '"')) {
            $lit = substr($part, 1, -1);
            $base = $resolved !== '' ? $resolved : $orig_dir;
            $resolved = rtrim($base, '/\\\\') . '/' . ltrim($lit, '/\\\\');
        } elseif ($part === '__DIR__') {
            $resolved = $orig_dir;
        } elseif ($part === '__FILE__') {
            $resolved = $orig_dir . '/file.php';
        } elseif (preg_match('/^dirname\\s*\\(/', $part)) {
            $count = 0;
            $p = $part;
            if (preg_match('/^dirname\\s*\\(\\s*(.+?)\\s*,\\s*(\\d+)\\s*\\)$/', $p, $m)) {
                $count = (int)$m[2];
                $p = $m[1];
            } else {
                while (preg_match('/^dirname\\s*\\(\\s*/', $p)) {
                    $count++;
                    $p = preg_replace('/^dirname\\s*\\(\\s*/', '', $p);
                    $p = preg_replace('/\\s*\\)$/', '', $p);
                }
            }
            $baseDir = $orig_dir;
            if ($p === '__FILE__') $count--;
            for ($k = 0; $k < $count; $k++) {
                $baseDir = dirname($baseDir);
            }
            $resolved = $baseDir;
        } else {
            return null;
        }
    }
    if ($resolved !== '') {
        $real = realpath($resolved);
        return $real ? $real : $resolved;
    }
    return null;
}

function get_relative_closure_path($from_dir, $to_path) {
    $from = explode('/', rtrim(str_replace('\\\\', '/', $from_dir), '/'));
    $to = explode('/', rtrim(str_replace('\\\\', '/', $to_path), '/'));
    while (count($from) && count($to) && ($from[0] === $to[0])) {
        array_shift($from);
        array_shift($to);
    }
    return str_repeat('../', count($from)) . implode('/', $to);
}

$cfg_file = $argv[1];
$cfg = json_decode(file_get_contents($cfg_file), true);
$target_dir = $cfg['targetDir'];
$source_to_dest = $cfg['sourceToDest'];
$dest_to_source = $cfg['destToSource'];
$wpdev_dir = !empty($cfg['wpdevPluginDir']) ? realpath($cfg['wpdevPluginDir']) : null;
$source_root = !empty($cfg['sourceRoot']) ? realpath($cfg['sourceRoot']) : null;

$iterator = new RecursiveIteratorIterator(new RecursiveDirectoryIterator($target_dir, RecursiveDirectoryIterator::SKIP_DOTS));
foreach ($iterator as $file) {
    if (!$file->isFile() || $file->getExtension() !== 'php' || $file->getFilename() === 'functions-closure.php') {
        continue;
    }
    $full = $file->getPathname();
    $code = file_get_contents($full);
    if (stripos($code, 'require') === false && stripos($code, 'include') === false) {
        continue;
    }

    $dest_norm = str_replace('\\\\', '/', $full);
    $dest_real = realpath($full);
    $orig_src = null;
    if (isset($dest_to_source[$dest_norm])) {
        $orig_src = $dest_to_source[$dest_norm];
    } elseif ($dest_real && isset($dest_to_source[$dest_real])) {
        $orig_src = $dest_to_source[$dest_real];
    } elseif (strpos($dest_norm, '/private/var') === 0 && isset($dest_to_source[substr($dest_norm, 8)])) {
        $orig_src = $dest_to_source[substr($dest_norm, 8)];
    } elseif (strpos($dest_norm, '/var') === 0 && isset($dest_to_source['/private' . $dest_norm])) {
        $orig_src = $dest_to_source['/private' . $dest_norm];
    }
    $orig_dir = $orig_src ? dirname($orig_src) : null;
    $orig_real = $orig_src ? realpath($orig_src) : null;
    $dest_dir = dirname($full);

    $tokens = token_get_all($code);
    $count = count($tokens);
    $output = '';
    $modified = false;

    for ($i = 0; $i < $count; $i++) {
        $tok = $tokens[$i];
        if (is_array($tok) && in_array($tok[0], [T_REQUIRE, T_REQUIRE_ONCE, T_INCLUDE, T_INCLUDE_ONCE])) {
            $keyword = $tok[1];
            $expr = '';
            $raw_stmt = $keyword;
            $i++;
            while ($i < $count) {
                $t = $tokens[$i];
                $raw_stmt .= is_array($t) ? $t[1] : $t;
                $t_str = is_array($t) ? $t[1] : $t;
                if ($t_str === ';') {
                    break;
                }
                $expr .= $t_str;
                $i++;
            }
            $clean_expr = trim($expr);

            // Guard WP_List_Table loading
            if (strpos($clean_expr, 'class-wp-list-table.php') !== false) {
                $output .= "if (!class_exists('WP_List_Table', false) && defined('ABSPATH')) {\\n" .
                    "    if (!class_exists('Walker', false) && file_exists(ABSPATH . 'wp-includes/class-wp-walker.php')) {\\n" .
                    "        require_once ABSPATH . 'wp-includes/class-wp-walker.php';\\n" .
                    "    }\\n" .
                    "    if (file_exists(ABSPATH . 'wp-admin/includes/template.php')) {\\n" .
                    "        require_once ABSPATH . 'wp-admin/includes/template.php';\\n" .
                    "    }\\n" .
                    "    if (file_exists(ABSPATH . 'wp-admin/includes/screen.php')) {\\n" .
                    "        require_once ABSPATH . 'wp-admin/includes/screen.php';\\n" .
                    "    }\\n" .
                    "    if (file_exists(ABSPATH . 'wp-admin/includes/class-wp-list-table.php')) {\\n" .
                    "        require_once ABSPATH . 'wp-admin/includes/class-wp-list-table.php';\\n" .
                    "    }\\n" .
                    "}";
                $modified = true;
                continue;
            }

            if (!$orig_dir) {
                $output .= $raw_stmt;
                continue;
            }

            $targetSrcPath = resolve_static_php_path_expr($clean_expr, $orig_dir);
            if (!$targetSrcPath) {
                $output .= $raw_stmt;
                continue;
            }

            $targetDest = isset($source_to_dest[$targetSrcPath]) ? $source_to_dest[$targetSrcPath] : null;
            if (!$targetDest) {
                $targetReal = realpath($targetSrcPath);
                if ($targetReal && isset($source_to_dest[$targetReal])) {
                    $targetDest = $source_to_dest[$targetReal];
                } elseif (strpos($targetSrcPath, '/private/var') === 0 && isset($source_to_dest[substr($targetSrcPath, 8)])) {
                    $targetDest = $source_to_dest[substr($targetSrcPath, 8)];
                } elseif (strpos($targetSrcPath, '/var') === 0 && isset($source_to_dest['/private' . $targetSrcPath])) {
                    $targetDest = $source_to_dest['/private' . $targetSrcPath];
                }
            }
            if ($targetDest) {
                $rel = ltrim(get_relative_closure_path($dest_dir, $targetDest), '/');
                $output .= $keyword . " __DIR__ . '/" . $rel . "';";
                $modified = true;
                continue;
            }

            $real_wpdev = $wpdev_dir ? realpath($wpdev_dir) : null;
            $real_source_root = $source_root ? realpath($source_root) : null;
            $isInternalFramework = ($wpdev_dir && strpos($targetSrcPath, $wpdev_dir) === 0) || ($real_wpdev && strpos($targetSrcPath, $real_wpdev) === 0);
            $isInternalSource = ($source_root && strpos($targetSrcPath, $source_root) === 0) || ($real_source_root && strpos($targetSrcPath, $real_source_root) === 0);
            $isLocalRelative = ($orig_src && strpos($targetSrcPath, dirname($orig_src)) === 0) || ($orig_real && strpos($targetSrcPath, dirname($orig_real)) === 0);
            if ($isInternalFramework || $isInternalSource || $isLocalRelative) {
                if (!file_exists($targetSrcPath)) {
                    throw new Exception("Missing required inlined path '{$targetSrcPath}' referenced in {$full}");
                }
            }

            $output .= $raw_stmt;
            continue;
        }

        $output .= is_array($tok) ? $tok[1] : $tok;
    }

    if ($modified && $output !== $code) {
        file_put_contents($full, $output);
    }
}
`;

  const cfgFile = path.join(targetDir, ".closure-normalize-cfg.json");
  try {
    await writeFile(
      cfgFile,
      JSON.stringify({
        targetDir,
        sourceToDest: Object.fromEntries(sourceToDestMap),
        destToSource: Object.fromEntries(destToSourceMap),
        wpdevPluginDir: wpdevPluginDir ? path.resolve(wpdevPluginDir) : null,
        sourceRoot: sourceRoot ? path.resolve(sourceRoot) : null,
      }),
      "utf8"
    );
    await execFileAsync("php", ["-d", "memory_limit=1G", "-r", normalizeRequiresScript, "--", cfgFile]);
  } finally {
    try {
      await rm(cfgFile, { force: true });
    } catch {}
  }

  const consumerNs = resolveConsumerNamespace({
    consumer,
    sourceComposerModel,
    explicitNamespace: consumerNamespace,
  });

  // Create comprehensive master functions-closure.php
  const helperCode = `<?php
defined('ABSPATH') || exit;

$wpdev_is_host_framework_active = false;
if (defined('WPDEV_BOOTSTRAP_FILE') || defined('WPDEV_VERSION')) {
    $wpdev_is_host_framework_active = true;
} else {
    $wpdev_check_active = array();
    if (function_exists('get_option')) {
        $wpdev_check_active = (array) get_option('active_plugins', array());
    }
    if (function_exists('get_site_option')) {
        $wpdev_site_plugins = (array) get_site_option('active_sitewide_plugins', array());
        $wpdev_check_active = array_merge($wpdev_check_active, array_keys($wpdev_site_plugins));
    }
    foreach ($wpdev_check_active as $wpdev_active_entry) {
        if (!is_string($wpdev_active_entry)) {
            continue;
        }
        $wpdev_active_norm = str_replace('\\\\', '/', $wpdev_active_entry);
        if ('wpdev/wpdev.php' === $wpdev_active_norm || 'wpdev.php' === basename($wpdev_active_norm)) {
            $wpdev_is_host_framework_active = true;
            break;
        }
    }
    unset($wpdev_check_active, $wpdev_site_plugins, $wpdev_active_entry, $wpdev_active_norm);
}

if (!$wpdev_is_host_framework_active) {
    if (!defined('WPDEV_LOADED')) {
        define('WPDEV_LOADED', true);
    }
    if (!defined('WPDEV_PLUGIN_DIR')) {
        define('WPDEV_PLUGIN_DIR', __DIR__ . '/');
    }
    if (!defined('WPDEV_PLUGIN_URL') && function_exists('plugins_url')) {
        define('WPDEV_PLUGIN_URL', rtrim(plugins_url('', __FILE__), '/\\\\') . '/');
    }
}

// Co-existence gate (fixed 2026-10): when the site-wide wpdev framework
// plugin is active, THIS file must not declare a single framework symbol.
// The classmap require, the eager trait preload, and the closure
// autoloader below all load files that declare WPDevFramework\\* symbols —
// eagerly preloading them while the host plugin has not loaded yet meant
// the host's own declarations later fataled the whole request with
// "Cannot declare trait ..., because the name is already in use". With
// the host active the closure stays dormant and the consumer runs against
// the host framework (the kit soft-dependency model).
if (!$wpdev_is_host_framework_active) {

// Dynamic closure classmap (generated by generateClosureClassmap()): ORIGINAL FQCN
// => closure-relative path, plus eager trait preload list. Zero hardcoded symbol
// names; derived 100% from inlined files on disk.
$wpdev_closure_classmap_file = __DIR__ . '/closure-classmap.php';
$wpdev_closure_classmap = array('map' => array(), 'traits' => array(), 'preloads' => array());
if (is_file($wpdev_closure_classmap_file)) {
    $wpdev_closure_loaded = require $wpdev_closure_classmap_file;
    if (is_array($wpdev_closure_loaded)) {
        if (isset($wpdev_closure_loaded['map']) && is_array($wpdev_closure_loaded['map'])) {
            $wpdev_closure_classmap['map'] = $wpdev_closure_loaded['map'];
        }
        if (isset($wpdev_closure_loaded['traits']) && is_array($wpdev_closure_loaded['traits'])) {
            $wpdev_closure_classmap['traits'] = $wpdev_closure_loaded['traits'];
        }
        if (isset($wpdev_closure_loaded['preloads']) && is_array($wpdev_closure_loaded['preloads'])) {
            $wpdev_closure_classmap['preloads'] = $wpdev_closure_loaded['preloads'];
        }
    }
    unset($wpdev_closure_loaded);
}

// Eagerly preload pure-declaration trait files and core base contracts
$wpdev_preloads = isset($wpdev_closure_classmap['preloads']) && is_array($wpdev_closure_classmap['preloads'])
    ? $wpdev_closure_classmap['preloads']
    : array();
$wpdev_eager_load = array_merge($wpdev_closure_classmap['traits'], $wpdev_preloads);
foreach ($wpdev_eager_load as $wpdev_eager_fqcn) {
    if (!is_string($wpdev_eager_fqcn) || $wpdev_eager_fqcn === '') {
        continue;
    }
    if (trait_exists($wpdev_eager_fqcn, false) || class_exists($wpdev_eager_fqcn, false) || interface_exists($wpdev_eager_fqcn, false)) {
        continue;
    }
    if (!isset($wpdev_closure_classmap['map'][$wpdev_eager_fqcn])) {
        continue;
    }
    $wpdev_eager_rel = $wpdev_closure_classmap['map'][$wpdev_eager_fqcn];
    if (!is_string($wpdev_eager_rel) || $wpdev_eager_rel === '' || strpos($wpdev_eager_rel, '..') !== false) {
        continue;
    }
    $wpdev_eager_file = __DIR__ . $wpdev_eager_rel;
    if (is_file($wpdev_eager_file)) {
        require_once $wpdev_eager_file;
    }
}
unset($wpdev_preloads, $wpdev_eager_load, $wpdev_eager_fqcn, $wpdev_eager_rel, $wpdev_eager_file);

// Dynamic O(1) closure autoloader: exact classmap hit first, generic legacy-root
// swaps second (framework identity only — WPDev<->WPDevFramework, BerlinDB vendored
// path, *-Core cross-roots — never project names). Replaces all per-module
// hardcoded path branches and static preload maps.
spl_autoload_register(function ($class) use ($wpdev_closure_classmap) {
    static $wpdev_closure_loading = array();
    if (isset($wpdev_closure_loading[$class])) {
        return;
    }
    $wpdev_closure_map = isset($wpdev_closure_classmap['map']) && is_array($wpdev_closure_classmap['map']) ? $wpdev_closure_classmap['map'] : array();
    $wpdev_closure_want = null;
    if (isset($wpdev_closure_map[$class])) {
        $wpdev_closure_want = $class;
    } else {
        $wpdev_closure_candidates = array();
        if (0 === strpos($class, 'WPDev\\\\')) {
            $wpdev_closure_candidates[] = 'WPDevFramework\\\\' . substr($class, 6);
        } elseif (0 === strpos($class, 'BerlinDB\\\\')) {
            $wpdev_closure_candidates[] = 'WPDev\\\\Dependencies\\\\BerlinDB\\\\' . substr($class, 9);
        } else {
            $wpdev_closure_core_sep = strpos($class, '\\\\Core\\\\');
            if ($wpdev_closure_core_sep !== false && $wpdev_closure_core_sep > 0) {
                $wpdev_closure_core_root = substr($class, 0, $wpdev_closure_core_sep);
                $wpdev_closure_core_rest = substr($class, $wpdev_closure_core_sep + 6);
                if (strpos($wpdev_closure_core_root, '\\\\') === false && $wpdev_closure_core_rest !== '') {
                    foreach (array('WPDevFramework', 'WPDev', '${consumerNs}') as $wpdev_closure_candidate_root) {
                        if ($wpdev_closure_candidate_root !== '' && $wpdev_closure_candidate_root !== $wpdev_closure_core_root) {
                            $wpdev_closure_candidates[] = $wpdev_closure_candidate_root . '\\\\Core\\\\' . $wpdev_closure_core_rest;
                        }
                    }
                }
            }
        }
        foreach ($wpdev_closure_candidates as $wpdev_closure_candidate) {
            if (isset($wpdev_closure_map[$wpdev_closure_candidate])) {
                $wpdev_closure_want = $wpdev_closure_candidate;
                break;
            }
        }
        unset($wpdev_closure_candidate);
    }
    if ($wpdev_closure_want === null) {
        return;
    }
    $wpdev_closure_rel = $wpdev_closure_map[$wpdev_closure_want];
    if (!is_string($wpdev_closure_rel) || $wpdev_closure_rel === '' || strpos($wpdev_closure_rel, '..') !== false) {
        return;
    }
    $wpdev_closure_file = __DIR__ . $wpdev_closure_rel;
    if (!is_file($wpdev_closure_file)) {
        return;
    }
    // WordPress core table bootstrap (environment setup, not symbol resolution).
    if (!class_exists('WP_List_Table', false) && defined('ABSPATH')
        && (false !== strpos($wpdev_closure_file, '/table-builder/') || false !== strpos($wpdev_closure_file, 'list-table'))
    ) {
        if (!class_exists('Walker', false) && file_exists(ABSPATH . 'wp-includes/class-wp-walker.php')) {
            require_once ABSPATH . 'wp-includes/class-wp-walker.php';
        }
        if (file_exists(ABSPATH . 'wp-admin/includes/template.php')) {
            require_once ABSPATH . 'wp-admin/includes/template.php';
        }
        if (file_exists(ABSPATH . 'wp-admin/includes/screen.php')) {
            require_once ABSPATH . 'wp-admin/includes/screen.php';
        }
        if (file_exists(ABSPATH . 'wp-admin/includes/class-wp-list-table.php')) {
            require_once ABSPATH . 'wp-admin/includes/class-wp-list-table.php';
        }
    }
    $wpdev_closure_loading[$class] = true;
    require_once $wpdev_closure_file;
    unset($wpdev_closure_loading[$class]);
    if ($wpdev_closure_want !== $class && !class_exists($class, false) && !interface_exists($class, false) && !trait_exists($class, false)) {
        if (class_exists($wpdev_closure_want, false) || interface_exists($wpdev_closure_want, false) || trait_exists($wpdev_closure_want, false)) {
            class_alias($wpdev_closure_want, $class);
        }
    }
}, true, true);

} // end co-existence gate ($wpdev_is_host_framework_active === false)

$wpdev_closure_functions_dir = __DIR__ . '/functions';
if (!$wpdev_is_host_framework_active) {
    if (is_dir($wpdev_closure_functions_dir)) {
        $wpdev_closure_fn_files = glob($wpdev_closure_functions_dir . '/*.php');
        if (is_array($wpdev_closure_fn_files)) {
            foreach ($wpdev_closure_fn_files as $wpdev_fn_file) {
                require_once $wpdev_fn_file;
            }
        }
    }
} else {
    if (function_exists('add_action')) {
        add_action('plugins_loaded', function() use ($wpdev_closure_functions_dir) {
            if (!defined('WPDEV_BOOTSTRAP_FILE') && is_dir($wpdev_closure_functions_dir)) {
                $wpdev_closure_fn_files = glob($wpdev_closure_functions_dir . '/*.php');
                if (is_array($wpdev_closure_fn_files)) {
                    foreach ($wpdev_closure_fn_files as $wpdev_fn_file) {
                        require_once $wpdev_fn_file;
                    }
                }
            }
        }, 1);
    }
}

if (!$wpdev_is_host_framework_active) {
    if (class_exists(\\WPDevFramework\\Core\\Module_Loader::class)) {
        $closure_modules_dir = __DIR__ . '/modules';
        if (is_dir($closure_modules_dir)) {
            $module_dirs = glob($closure_modules_dir . '/*', GLOB_ONLYDIR);
            if (is_array($module_dirs)) {
                foreach ($module_dirs as $m_dir) {
                    $m_slug = basename($m_dir);
                    if (method_exists(\\WPDevFramework\\Core\\Module_Loader::class, 'has') && \\WPDevFramework\\Core\\Module_Loader::has($m_slug)) {
                        continue;
                    }
                    if (isset(\\WPDevFramework\\Core\\Module_Loader::all()[$m_slug])) {
                        continue;
                    }
                    \\WPDevFramework\\Core\\Module_Loader::register($m_slug, array(
                        'path'         => $m_dir,
                        'dependencies' => array(),
                        'enabled'      => true,
                    ));
                }
            }
        }
    }

    if (class_exists(\\WPDevFramework\\Core\\Module_Autoloader::class)) {
        \\WPDevFramework\\Core\\Module_Autoloader::init();
    }
    if (class_exists(\\WPDevFramework\\Core\\Legacy_Shim_Autoloader::class)) {
        \\WPDevFramework\\Core\\Legacy_Shim_Autoloader::init();
    }
}


if (!defined('WPDEV_BOOTSTRAP_FILE') && !$wpdev_is_host_framework_active) {
    if (!function_exists('wpdev_path')) {
        function wpdev_path($dir = '') {
            if ('views' === $dir || 'views/' === $dir || (is_string($dir) && 0 === strpos($dir, 'views/'))) {
                $sub = ltrim(substr((string)$dir, 5), '/');
                return __DIR__ . '/views' . ($sub !== '' ? '/' . $sub : '');
            }
            if ('' !== (string)$dir && file_exists(__DIR__ . '/' . ltrim((string)$dir, '/'))) {
                return __DIR__ . '/' . ltrim((string)$dir, '/');
            }
            return defined('WPDEV_PLUGIN_DIR') ? WPDEV_PLUGIN_DIR . $dir : dirname(__DIR__) . '/' . ltrim((string)$dir, '/');
        }
    }

    if (!function_exists('wpdev_url')) {
        function wpdev_url($dir = '') {
            if (defined('WPDEV_PLUGIN_URL')) {
                return apply_filters('wpdev_url', WPDEV_PLUGIN_URL . $dir);
            }
            $rel = ltrim((string)$dir, '/');
            if ('' !== $rel && file_exists(__DIR__ . '/' . $rel)) {
                return plugins_url($rel, __FILE__);
            }
            return plugins_url($rel, __FILE__);
        }
    }

    if (!function_exists('wpdev_require_public_function')) {
        function wpdev_require_public_function($basename) {
            $name = preg_replace('/\\.php$/i', '', (string) $basename);
            $local = __DIR__ . "/functions/{$name}.php";
            if (!file_exists($local)) {
                return false;
            }
            require_once $local;
            return true;
        }
    }

    if (!function_exists('wpdev_services')) {
        function wpdev_services($id = null) {
            if (class_exists(\\WPDevFramework\\Core\\Service_Registry::class)) {
                return null === $id ? \\WPDevFramework\\Core\\Service_Registry::all() : \\WPDevFramework\\Core\\Service_Registry::get($id);
            }
            return null;
        }
    }

    if (!function_exists('wpdev_kses_data')) {
        function wpdev_kses_data($data) {
            if (function_exists('wp_kses_data')) {
                return wp_kses_data($data);
            }
            return $data;
        }
    }

    if (!function_exists('wpdev_get_isset')) {
        function wpdev_get_isset($arr, $key, $default = null) {
            return is_array($arr) && isset($arr[$key]) ? $arr[$key] : $default;
        }
    }

    if (!function_exists('wpdev_request')) {
        function wpdev_request($key, $default = false) {
            $value = isset($_REQUEST[$key]) ? (function_exists('stripslashes_deep') ? stripslashes_deep($_REQUEST[$key]) : $_REQUEST[$key]) : $default;
            return function_exists('apply_filters') ? apply_filters('wpdev_request', $value, $key, $default) : $value;
        }
    }

    if (!class_exists('WPDev_Standalone_Container', false)) {
        class WPDev_Standalone_Container {
            public $tables = array();
            public function __get($name) {
                if ('settings' === $name && class_exists(\\WPDevFramework\\Settings::class)) {
                    return \\WPDevFramework\\Settings::get_instance();
                }
                if ('scripts' === $name && class_exists(\\WPDevFramework\\Scripts::class)) {
                    return \\WPDevFramework\\Scripts::get_instance();
                }
                if ('notices' === $name && class_exists(\\WPDevFramework\\Admin_Notices::class)) {
                    return \\WPDevFramework\\Admin_Notices::get_instance();
                }
                if ('helper' === $name && class_exists(\\WPDevFramework\\Helper::class)) {
                    return \\WPDevFramework\\Helper::get_instance();
                }
                if ('currents' === $name && class_exists(\\WPDevFramework\\Current::class)) {
                    return \\WPDevFramework\\Current::get_instance();
                }
                return null;
            }
            public function __isset($name) {
                return in_array($name, array('settings', 'scripts', 'notices', 'helper', 'currents', 'tables'), true);
            }
            public function is_loaded() {
                return true;
            }
        }
    }

    if (!function_exists('wpdev')) {
        function wpdev() {
            static $instance = null;
            if (null === $instance) {
                $instance = new WPDev_Standalone_Container();
            }
            return $instance;
        }
    }
}


if (!$wpdev_is_host_framework_active) {
    if (class_exists(\\WPDevFramework\\Core\\Bounded_View_Root_Registry::class, false)) {
        \\WPDevFramework\\Core\\Bounded_View_Root_Registry::register('closure-views', __DIR__ . '/views', 'internal-private');
    }
    if (class_exists(\\WPDevFramework\\Core\\Module_View_Registry::class, false)) {
        \\WPDevFramework\\Core\\Module_View_Registry::register('closure-root', __DIR__ . '/views');
    }
}

if (!defined('WPDEV_BOOTSTRAP_FILE') && !$wpdev_is_host_framework_active) {
    if (!function_exists('wpdev_get_version')) {
        function wpdev_get_version() {
            return defined('WPDEV_VERSION') ? WPDEV_VERSION : (class_exists(\\WPDev::class) ? \\WPDev::VERSION : '2.13.11');
        }
    }

    if (!function_exists('wpdev_boot_closure_lifecycle')) {
        function wpdev_boot_closure_lifecycle() {
            if (class_exists(\\WPDevFramework\\Light_Ajax::class)) {
                \\WPDevFramework\\Light_Ajax::get_instance();
            }
            if (class_exists(\\WPDevFramework\\Ajax::class)) {
                \\WPDevFramework\\Ajax::get_instance();
            }
            if (!did_action('wpdev_load')) {
                do_action('wpdev_load');
            }
            if (!did_action('wpdev_admin_pages')) {
                do_action('wpdev_admin_pages');
            }
            if (!did_action('wpdev_register_forms')) {
                do_action('wpdev_register_forms');
            }
        }
        if (function_exists('add_action')) {
            add_action('plugins_loaded', function() {
                if (class_exists(\\WPDevFramework\\Light_Ajax::class)) {
                    \\WPDevFramework\\Light_Ajax::get_instance();
                }
                if (class_exists(\\WPDevFramework\\Ajax::class)) {
                    \\WPDevFramework\\Ajax::get_instance();
                }
            }, 1);
            add_action('plugins_loaded', 'wpdev_boot_closure_lifecycle', 20);
            add_action('init', function() {
                wpdev_boot_closure_lifecycle();
                if (function_exists('wp_script_is') && class_exists(\\WPDevFramework\\Scripts::class)) {
                    \\WPDevFramework\\Scripts::ensure_defaults_registered();
                }
            }, 1);
            add_action('admin_enqueue_scripts', function() {
                if (function_exists('wp_script_is') && class_exists(\\WPDevFramework\\Scripts::class)) {
                    \\WPDevFramework\\Scripts::ensure_defaults_registered();
                }
            }, 1);
            if (function_exists('did_action') && (did_action('plugins_loaded') > 0 || did_action('init') > 0)) {
                if (!defined('WP_SANDBOX_SCRAPING') || !WP_SANDBOX_SCRAPING) {
                    wpdev_boot_closure_lifecycle();
                    if (function_exists('wp_script_is') && class_exists(\\WPDevFramework\\Scripts::class)) {
                        \\WPDevFramework\\Scripts::ensure_defaults_registered();
                    }
                }
            }
        }
    }
}
`;
  await writeFile(path.join(targetDir, "functions-closure.php"), helperCode, "utf8");

  // Copy all view templates into src/FrameworkClosure/views/
  const viewsDir = path.join(targetDir, "views");
  await mkdir(viewsDir, { recursive: true });

  async function copyDirRecursive(src, dest, baseSrcDir) {
    if (!fs.existsSync(src)) return;
    await mkdir(dest, { recursive: true });
    const entries = await readdir(src, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "Thumbs.db") continue;
      const srcPath = path.join(src, entry.name);
      const destPath = path.join(dest, entry.name);
      if (entry.isDirectory()) {
        await copyDirRecursive(srcPath, destPath, baseSrcDir);
      } else if (entry.isFile()) {
        await safeCopyFile(srcPath, destPath);
      }
    }
  }

  for (const relDir of REQUIRED_WPDEV_VIEW_DIRS) {
    const srcDir = path.join(wpdevPluginDir, relDir);
    await copyDirRecursive(srcDir, viewsDir, srcDir);
  }

  // Copy all assets into src/FrameworkClosure/assets/
  const assetsDir = path.join(targetDir, "assets");
  await mkdir(assetsDir, { recursive: true });

  const assetDirsToProcess = new Set(REQUIRED_WPDEV_ASSET_DIRS);
  if (fs.existsSync(modulesRoot)) {
    const modEntries = await readdir(modulesRoot, { withFileTypes: true });
    for (const me of modEntries) {
      if (me.isDirectory()) {
        const candidateAssetDir = `modules/${me.name}/assets`;
        if (fs.existsSync(path.join(wpdevPluginDir, candidateAssetDir))) {
          assetDirsToProcess.add(candidateAssetDir);
        }
      }
    }
  }

  for (const relDir of assetDirsToProcess) {
    const srcDir = path.join(wpdevPluginDir, relDir);
    if (!fs.existsSync(srcDir)) continue;

    // Root framework assets and modules/core/assets populate src/FrameworkClosure/assets/
    if (relDir === "assets" || relDir === "modules/core/assets") {
      await copyDirRecursive(srcDir, assetsDir, srcDir);
    }

    // Keep module-local copies so wpdev_get_module_asset_url can
    // is_readable() + fall back from .min.js to .js without cross-module collisions.
    if (relDir.startsWith("modules/")) {
      await copyDirRecursive(srcDir, path.join(targetDir, relDir), srcDir);
    }
  }

  // Copy packages/framework/src/ into src/FrameworkClosure/Core/
  const devPackagesSrc = path.join(contentRoot, "plugins", `${consumer}-dev`, "packages/framework/src");
  const devVendorSrc = path.join(contentRoot, "plugins", `${consumer}-dev`, "vendor/wpdev/framework/src");
  const starterKitFrameworkSrc = path.join(scriptDir, "../framework/src");
  const coreCandidates = [
    sourceRoot ? path.join(sourceRoot, "packages/framework/src") : null,
    sourceRoot ? path.join(sourceRoot, "vendor/wpdev/framework/src") : null,
    devPackagesSrc,
    devVendorSrc,
    starterKitFrameworkSrc,
    path.join(wpdevPluginDir, "packages/framework/src"),
    path.join(wpdevPluginDir, "vendor/wpdev/framework/src"),
  ].filter(Boolean);
  const frameworkSrcToCopy = coreCandidates.find((d) => fs.existsSync(d)) || null;
  const coreDestDir = path.join(targetDir, "Core");
  if (frameworkSrcToCopy) {
    await copyDirRecursive(frameworkSrcToCopy, coreDestDir, frameworkSrcToCopy);
  }

  if (inlinedCount === 0) {
    throw new Error(
      `Framework provider '${wpdevPluginDir}' yielded 0 inlined files for consumer '${consumer}'`
    );
  }

  // Scope framework core to consumer namespace
  await scopeFrameworkCoreForConsumer(coreDestDir, stagingPlugin, consumer, consumerNs);

  // Write inlined files manifest
  const manifestData = {
    consumer,
    totalFiles: inlinedManifest.length,
    manifestDigest: crypto.createHash("sha256").update(JSON.stringify(inlinedManifest)).digest("hex"),
    files: inlinedManifest
  };
  await writeFile(
    path.join(targetDir, "inlined-files-manifest.json"),
    JSON.stringify(manifestData, null, 2),
    "utf8"
  );

  // Update composer.json in staging to autoload functions-closure.php and Core classes
  const composerJsonPath = path.join(stagingPlugin, "composer.json");
  let composerData = sourceComposerModel
    ? JSON.parse(JSON.stringify(sourceComposerModel))
    : null;
  if (!composerData && fs.existsSync(composerJsonPath)) {
    try {
      composerData = JSON.parse(await readFile(composerJsonPath, "utf8"));
    } catch (err) {
      throw new Error(`staging composer.json is invalid JSON: ${err.message}`);
    }
  }
  if (composerData) {
    composerData.autoload = composerData.autoload || {};
    composerData.autoload.files = composerData.autoload.files || [];
    if (!composerData.autoload.files.includes("src/FrameworkClosure/functions-closure.php")) {
      composerData.autoload.files.unshift("src/FrameworkClosure/functions-closure.php");
    }
    composerData.autoload["psr-4"] = assignInlinedFrameworkAutoload(
      composerData.autoload["psr-4"],
      consumerNs,
    );
    await writeFile(composerJsonPath, JSON.stringify(composerData, null, 2), "utf8");
  }

  // Decouple main plugin file header and inject closure loader (only after closure files succeed!)
  if (mainPhpExists) {
    let mainPhp = await readFile(mainPhpPath, "utf8");
    mainPhp = removeWpdevPluginRequirement(mainPhp);
    mainPhp = mainPhp.replace(/add_action\(\s*'admin_notices',\s*'[^']+_wpdev_dependency_notice'\s*\);/g, "");
    mainPhp = mainPhp.replace(/(?:\/\*(?:(?!\*\/)[\s\S])*?)?BEGIN wpdev-dependency-notice[\s\S]*?END wpdev-dependency-notice(?:\s*\*\/)?/gi, "");
    mainPhp = injectFunctionsClosureLoader(mainPhp);
    await writeFile(mainPhpPath, mainPhp, "utf8");
  }

  // When framework closure has been inlined, clean up any embedded framework tree in staging
  // so the output bundle does not double-ship the entire framework.
  for (const fwDir of [
    "includes/framework",
    "includes/wpdev-framework",
    "includes/wpdev",
    "packages/framework",
  ]) {
    const candidate = path.join(stagingPlugin, fwDir);
    if (fs.existsSync(candidate)) {
      await rm(candidate, { recursive: true, force: true });
    }
  }

  // Dynamic closure classmap: derived 100% from the final inlined tree (zero
  // hardcoded symbol names). The runtime autoloader in functions-closure.php
  // consults it first; see generateClosureClassmap().
  const closureClassmap = await generateClosureClassmap(targetDir);
  const classmapPhp = `<?php
return array(
  'map' => ${phpStringMap(closureClassmap.map)},
  'traits' => ${phpStringList(closureClassmap.traits)},
  'preloads' => ${phpStringList(closureClassmap.preloads || [])},
);
`;
  await writeFile(path.join(targetDir, "closure-classmap.php"), classmapPhp, "utf8");

  return { inlinedFiles: inlinedCount, manifestDigest: manifestData.manifestDigest, closureClassmapWarnings: closureClassmap.warnings };
}

export async function scopeFrameworkCoreForConsumer(coreDestDir, stagingPlugin, consumer, consumerNs = null) {
  let wpdevConfig = null;
  if (stagingPlugin) {
    const wpdevJsonPath = path.join(stagingPlugin, "wpdev.json");
    if (fs.existsSync(wpdevJsonPath)) {
      try {
        wpdevConfig = JSON.parse(await readFile(wpdevJsonPath, "utf8"));
      } catch {}
    }
  }
  const effectiveNs = consumerNs || resolveConsumerNamespace({ consumer, wpdevConfig });

  // 1. Process Core/Plugin.php in coreDestDir
  const pluginPhp = path.join(coreDestDir, "Core/Plugin.php");
  if (fs.existsSync(pluginPhp)) {
    let content = await readFile(pluginPhp, "utf8");
    content = content.replace(/namespace\s+WPDev\\Core\s*;/g, `namespace ${effectiveNs}\\Core;`);
    if (!content.includes("'WPDev\\Core\\Plugin'")) {
      content += `\nif ( ! \\class_exists( 'WPDev\\\\Core\\\\Plugin', false ) ) {\n    \\class_alias( Plugin::class, 'WPDev\\\\Core\\\\Plugin' );\n}\n`;
    }
    await writeFile(pluginPhp, content, "utf8");
  }

  // 2. Process Core/ModuleLoader.php in coreDestDir
  const loaderPhp = path.join(coreDestDir, "Core/ModuleLoader.php");
  if (fs.existsSync(loaderPhp)) {
    let content = await readFile(loaderPhp, "utf8");
    content = content.replace(/namespace\s+WPDev\\Core\s*;/g, `namespace ${effectiveNs}\\Core;`);
    content = content.replace(/public\s+function\s+register\(\s*ModuleInterface\s+\$module\s*\)/g, "public function register( object $module )");
    if (!content.includes("'WPDev\\Core\\ModuleLoader'")) {
      content += `\nif ( ! \\class_exists( 'WPDev\\\\Core\\\\ModuleLoader', false ) ) {\n    \\class_alias( ModuleLoader::class, 'WPDev\\\\Core\\\\ModuleLoader' );\n}\n`;
    }
    await writeFile(loaderPhp, content, "utf8");
  }

  // 3. Process Core/AbstractModule.php
  const absModulePhp = path.join(coreDestDir, "Core/AbstractModule.php");
  if (fs.existsSync(absModulePhp)) {
    let content = await readFile(absModulePhp, "utf8");
    content = content.replace(/namespace\s+WPDev\\Core\s*;/g, `namespace ${effectiveNs}\\Core;`);
    if (!content.includes("'WPDev\\Core\\AbstractModule'")) {
      content += `\nif ( ! \\class_exists( 'WPDev\\\\Core\\\\AbstractModule', false ) ) {\n    \\class_alias( AbstractModule::class, 'WPDev\\\\Core\\\\AbstractModule' );\n}\n`;
    }
    await writeFile(absModulePhp, content, "utf8");
  }

  // 4. Process Core/ModuleInterface.php
  const modInterfacePhp = path.join(coreDestDir, "Core/ModuleInterface.php");
  if (fs.existsSync(modInterfacePhp)) {
    let content = await readFile(modInterfacePhp, "utf8");
    content = content.replace(/namespace\s+WPDev\\Core\s*;/g, `namespace ${effectiveNs}\\Core;`);
    if (!content.includes("'WPDev\\Core\\ModuleInterface'")) {
      content += `\nif ( ! \\interface_exists( 'WPDev\\\\Core\\\\ModuleInterface', false ) ) {\n    \\class_alias( ModuleInterface::class, 'WPDev\\\\Core\\\\ModuleInterface' );\n}\n`;
    }
    await writeFile(modInterfacePhp, content, "utf8");
  }

  // 5. Rewrite bare WPDev\Core references in staging files outside FrameworkClosure/Core
  async function rewriteBareCoreRefs(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "vendor" || entry.name === "vendor-prefixed") continue;
        if (full === coreDestDir) continue;
        await rewriteBareCoreRefs(full);
      } else if (entry.isFile() && entry.name.endsWith(".php")) {
        let code = await readFile(full, "utf8");
        let modified = false;
        const coreClasses = ["Plugin", "AbstractModule", "ModuleInterface", "ModuleLoader"];
        for (const cls of coreClasses) {
          const useRegex = new RegExp(`use\\s+WPDev\\\\Core\\\\${cls}(\\s*;|\\s+as)`, "g");
          if (useRegex.test(code)) {
            code = code.replace(useRegex, `use ${effectiveNs}\\Core\\${cls}$1`);
            modified = true;
          }
          const fqcnRegex = new RegExp(`\\\\WPDev\\\\Core\\\\${cls}`, "g");
          if (fqcnRegex.test(code)) {
            code = code.replace(fqcnRegex, `\\${effectiveNs}\\Core\\${cls}`);
            modified = true;
          }
        }
        if (modified) {
          await writeFile(full, code, "utf8");
        }
      }
    }
  }
  await rewriteBareCoreRefs(stagingPlugin);

  return { consumerNs: effectiveNs };
}

/**
 * Production SCRIPT_DEBUG=false rewrites foo.js → foo.min.js in
 * wpdev_get_asset() / wpdev_get_module_asset_url(). The inliner used to
 * minify in place and leave the original filename, so standalone ZIPs
 * 404'd functions-core.min.js / jalaali.min.js and admin.min.js then
 * threw `wpdev_on_load is not defined`.
 */
export const REQUIRED_FRAMEWORK_CLOSURE_MIN_ASSETS = Object.freeze([
  "js/admin.min.js",
  "js/functions/functions-core.min.js",
  "js/functions/functions-utils.min.js",
  "js/lib/jalaali.min.js",
  "js/lib/flatpickr-l10n/fa.min.js",
]);

const MINIFY_SKIP_DIRS = new Set([
  "vendor",
  "node_modules",
  ".git",
  "tests",
  "dist",
  "packages",
]);

function minifiedSiblingPath(file) {
  return file.replace(/(\.js|\.css)$/i, ".min$1");
}

export function assertFrameworkClosureMinifiedAssets(stagingPlugin) {
  const assetsRoot = path.join(stagingPlugin, "src/FrameworkClosure/assets");
  const missing = [];
  for (const rel of REQUIRED_FRAMEWORK_CLOSURE_MIN_ASSETS) {
    const full = path.join(assetsRoot, rel);
    if (!fs.existsSync(full)) {
      missing.push(rel);
    }
  }
  if (missing.length > 0) {
    throw new Error(
      "FrameworkClosure is missing production .min assets (SCRIPT_DEBUG=false 404s, then wpdev_on_load is not defined):\n" +
        missing.map((rel) => `  - src/FrameworkClosure/assets/${rel}`).join("\n"),
    );
  }
  return { checked: REQUIRED_FRAMEWORK_CLOSURE_MIN_ASSETS.length };
}

export async function minifyAssetsInTree(dir, contentRoot = "", options = {}) {
  let minifiedCount = 0;
  const filesToMinify = [];

  const kitRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const baseRoot = contentRoot || process.cwd();
  const candidateRoots = [
    options.packageRoot,
    baseRoot,
    process.env.WPDEV_CONTENT_ROOT,
    kitRoot,
    process.cwd(),
  ].filter(Boolean);
  const searched = [];

  let esbuildModulePath = null;
  for (const root of candidateRoots) {
    const candidates = [
      path.join(root, "node_modules/esbuild/lib/main.js"),
    ];
    searched.push(...candidates);
    const found = candidates.find((p) => fs.existsSync(p));
    if (found) {
      esbuildModulePath = found;
      break;
    }
  }

  let esbuild = null;
  if (esbuildModulePath) {
    try {
      esbuild = await import(esbuildModulePath);
    } catch (err) {
      throw new Error(`esbuild module exists but failed to load (${esbuildModulePath}): ${err.message}`);
    }
  }

  let localEsbuildBin = null;
  for (const root of candidateRoots) {
    const candidates = [
      path.join(root, "node_modules/.bin/esbuild"),
    ];
    searched.push(...candidates);
    const found = candidates.find((p) => fs.existsSync(p));
    if (found) {
      localEsbuildBin = found;
      break;
    }
  }

  if (!esbuild && !localEsbuildBin) {
    throw new Error(`esbuild binary/module not found (searched: ${searched.join(", ")})`);
  }

  async function visit(current) {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (MINIFY_SKIP_DIRS.has(entry.name)) {
          continue;
        }
        await visit(full);
        continue;
      }
      if (entry.isFile()) {
        const name = entry.name.toLowerCase();
        if ((name.endsWith(".js") || name.endsWith(".css")) && !name.includes(".min.")) {
          filesToMinify.push(full);
        }
      }
    }
  }

  await visit(dir);

  if (esbuild && typeof esbuild.transform === "function") {
    await Promise.all(
      filesToMinify.map(async (file) => {
        const ext = file.endsWith(".css") ? "css" : "js";
        const content = await readFile(file, "utf8");
        try {
          const res = await esbuild.transform(content, { minify: true, loader: ext });
          const name = path.basename(file).toLowerCase();
          if (name.includes(".min.")) {
            await writeFile(file, res.code, "utf8");
          } else {
            const sibling = minifiedSiblingPath(file);
            if (fs.existsSync(sibling) && !options.overwriteExistingMin) {
              // Preserve pre-existing minified asset
              return;
            }
            await writeFile(sibling, res.code, "utf8");
          }
          minifiedCount++;
        } catch (err) {
          throw new Error(`In-process asset minification failed for ${file}:\n${err.message}`);
        }
      })
    );
  } else {
    await Promise.all(
      filesToMinify.map(async (file) => {
        try {
          const name = path.basename(file).toLowerCase();
          const outfile = name.includes(".min.") ? file : minifiedSiblingPath(file);
          if (outfile !== file && fs.existsSync(outfile) && !options.overwriteExistingMin) {
            // Preserve pre-existing minified asset
            return;
          }
          await execFileAsync(localEsbuildBin, [
            file,
            "--minify",
            `--outfile=${outfile}`,
          ]);
          minifiedCount++;
        } catch (err) {
          throw new Error(`Asset minification failed for ${file} with esbuild:\n${err.message}\n${err.stderr || ""}`);
        }
      })
    );
  }

  let siblingsWritten = 0;
  for (const file of filesToMinify) {
    const name = path.basename(file).toLowerCase();
    if (name.includes(".min.")) {
      continue;
    }
    const sibling = minifiedSiblingPath(file);
    if (fs.existsSync(sibling)) {
      siblingsWritten += 1;
    }
  }

  return {
    totalAssets: filesToMinify.length,
    minifiedAssets: minifiedCount,
    minSiblingsWritten: siblingsWritten,
  };
}
