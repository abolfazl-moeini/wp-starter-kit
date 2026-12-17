/**
 * Fail-closed Profile S gates shared by the assembler and CLI parsers.
 *
 * Profile S must not ship a ZIP after a skipped Rector pass, invalid transformer
 * JSON, or an unknown protection profile.
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const ALLOWED_BUILD_PROFILES = new Set(["s", "clean", "spaghetti", "standalone"]);

const REQUIRED_BUILD_TOOLS = [
  ["php", ["-v"]],
  ["zip", ["-v"]],
  ["unzip", ["-v"]],
  ["rsync", ["--version"]],
  ["composer", ["--version"]],
];

// Remediation hints for the toolchain preflight. Without these, a missing binary surfaces as a
// bare `spawn composer ENOENT`, which reads like a pipeline bug rather than a missing
// prerequisite — and it does so from five different test files at once.
const TOOLCHAIN_HINTS = {
  php: "install PHP and put it on PATH, or pass --php-bin / set WPDEV_PHP_BIN",
  zip: "install the `zip` CLI (e.g. `brew install zip`)",
  unzip: "install the `unzip` CLI",
  rsync: "install `rsync`",
  composer: "install Composer (https://getcomposer.org/download/) and put it on PATH",
};

function describeToolchainFailure(command, err) {
  const message = String(err?.message || err || "");
  const notFound = err?.code === "ENOENT" || /ENOENT/.test(message);
  const hint = TOOLCHAIN_HINTS[command] || "install it and ensure it is on PATH";
  return notFound
    ? `${command} is not installed or not on PATH (${hint})`
    : `${command} failed to execute: ${message} (${hint})`;
}

function readArgValue(argv, index, flag) {
  const arg = argv[index];
  if (arg === flag) {
    const next = argv[index + 1];
    if (!next || next.startsWith("--")) {
      throw new Error(`Invalid ${flag}: a value is required`);
    }
    return { value: next, consumed: 1 };
  }
  if (arg === `${flag}=`) {
    throw new Error(`Invalid ${flag}: a value is required`);
  }
  if (typeof arg === "string" && arg.startsWith(`${flag}=`)) {
    return { value: arg.slice(`${flag}=`.length), consumed: 0 };
  }
  return null;
}

export function parseClosedProfileFlags(argv = []) {
  const selected = [];
  let inlineFramework;
  let spaghetti;
  let minifyAssets;
  let skipZip = false;
  let targetPhp;
  let phpBin;
  let enforceTargetPhp;
  let frameworkFlatten;
  let frameworkStrip;
  let frameworkMangle;
  let stripComments;
  let sawObfuscateFlag = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--obfuscate") {
      sawObfuscateFlag = true;
      continue;
    }
    if (arg === "--inline-framework" || arg === "--standalone") {
      inlineFramework = true;
      continue;
    }
    if (arg === "--no-inline-framework" || arg === "--no-standalone") {
      inlineFramework = false;
      continue;
    }
    if (arg === "--spaghetti") {
      spaghetti = true;
      continue;
    }
    if (arg === "--no-spaghetti") {
      spaghetti = false;
      continue;
    }
    if (arg === "--minify-assets") {
      minifyAssets = true;
      continue;
    }
    if (arg === "--no-minify-assets") {
      minifyAssets = false;
      continue;
    }
    if (arg === "--skip-zip") {
      skipZip = true;
      continue;
    }
    const targetPhpArg = readArgValue(argv, i, "--target-php");
    if (targetPhpArg) {
      targetPhp = String(targetPhpArg.value).trim();
      i += targetPhpArg.consumed;
      continue;
    }
    const phpBinArg = readArgValue(argv, i, "--php-bin");
    if (phpBinArg) {
      phpBin = String(phpBinArg.value).trim();
      i += phpBinArg.consumed;
      continue;
    }
    if (arg === "--enforce-target-php") {
      enforceTargetPhp = true;
      continue;
    }
    if (arg === "--no-enforce-target-php") {
      enforceTargetPhp = false;
      continue;
    }
    // Effective-stage overrides (P1-03): carried into the BuildPlan so the
    // central pipeline, the assembler CLI, and direct API callers share one
    // policy derivation instead of re-deriving flags per entry point.
    if (arg === "--framework-flatten") { frameworkFlatten = true; continue; }
    if (arg === "--no-framework-flatten") { frameworkFlatten = false; continue; }
    if (arg === "--framework-strip") { frameworkStrip = true; continue; }
    if (arg === "--no-framework-strip") { frameworkStrip = false; continue; }
    if (arg === "--framework-mangle") { frameworkMangle = true; continue; }
    if (arg === "--no-framework-mangle") { frameworkMangle = false; continue; }
    if (arg === "--strip-comments") { stripComments = true; continue; }
    if (arg === "--no-strip-comments") { stripComments = false; continue; }
    if (arg === "--profile") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("Invalid --profile: a value is required (s, clean, spaghetti, or standalone)");
      }
      const value = next.trim().toLowerCase();
      if (!ALLOWED_BUILD_PROFILES.has(value)) {
        throw new Error(
          `Invalid --profile '${value}'. Allowed: ${Array.from(ALLOWED_BUILD_PROFILES).join(", ")}`,
        );
      }
      selected.push(value);
      i++;
      continue;
    }
    if (arg === "--profile=") {
      throw new Error("Invalid --profile: a value is required (s, clean, spaghetti, or standalone)");
    }
    if (typeof arg === "string" && arg.startsWith("--profile=")) {
      const value = arg.slice("--profile=".length).trim().toLowerCase();
      if (!ALLOWED_BUILD_PROFILES.has(value)) {
        throw new Error(
          `Invalid --profile '${value}'. Allowed: ${Array.from(ALLOWED_BUILD_PROFILES).join(", ")}`,
        );
      }
      selected.push(value);
    }
  }
  const hasIndependentCapability = inlineFramework !== undefined || spaghetti !== undefined;
  if (sawObfuscateFlag && !hasIndependentCapability) {
    selected.push("s");
  }
  const unique = [...new Set(selected)];
  if (unique.length > 1) {
    throw new Error(`Conflicting profile flags: ${unique.join(", ")}`);
  }

  const legacyProfile = unique[0] || (hasIndependentCapability ? null : "clean");

  if (hasIndependentCapability) {
    const obfuscate = Boolean(sawObfuscateFlag || legacyProfile === "s");
    if (legacyProfile === "clean" && (obfuscate || spaghetti === true)) {
      throw new Error("Conflicting profile flags: clean, s");
    }
    if (legacyProfile === "spaghetti" && obfuscate) {
      throw new Error("Conflicting profile flags: spaghetti, s");
    }
    const inlineResolved = inlineFramework ?? (legacyProfile === "s" || legacyProfile === "clean" || legacyProfile === "standalone" ? true : false);
    const spaghettiResolved = spaghetti ?? (legacyProfile === "s" || legacyProfile === "spaghetti" ? true : false);
    return {
      profile: legacyProfile || "custom",
      isObfuscate: obfuscate,
      inlineFramework: Boolean(inlineResolved),
      spaghetti: Boolean(spaghettiResolved),
      obfuscate,
      minifyAssets,
      skipZip,
      targetPhp,
      phpBin,
      enforceTargetPhp,
      frameworkFlatten,
      frameworkStrip,
      frameworkMangle,
      stripComments,
    };
  }

  const profile = legacyProfile || "clean";
  return {
    profile,
    isObfuscate: profile === "s",
    inlineFramework: profile === "s" || profile === "clean" || profile === "standalone" ? true : false,
    spaghetti: profile === "s" || profile === "spaghetti",
    obfuscate: profile === "s",
    minifyAssets: minifyAssets ?? (profile === "s"),
    skipZip,
    targetPhp,
    phpBin,
    enforceTargetPhp,
    frameworkFlatten,
    frameworkStrip,
    frameworkMangle,
    stripComments,
  };
}

export function requireRectorForProfileS({ rectorBin, rectorConfig }) {
  const missing = [];
  if (!rectorBin || !fs.existsSync(rectorBin)) missing.push(rectorBin || "vendor/bin/rector");
  if (!rectorConfig || !fs.existsSync(rectorConfig)) missing.push(rectorConfig || "rector-downgrade-php74.php");
  if (missing.length > 0) {
    throw new Error(
      `Profile S requires Rector PHP 7.4 downgrade (missing ${missing.join(", ")})`,
    );
  }
  return { rectorBin, rectorConfig };
}

export function collectFirstPartyPhpFiles(rootDir) {
  const skipDirs = new Set(["vendor", "vendor-prefixed", "dependencies", "node_modules", ".git"]);
  const files = [];

  function walk(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (skipDirs.has(entry.name)) continue;
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith(".php")) {
        files.push(full);
      }
    }
  }

  walk(rootDir);
  return files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function parseTransformerBatchLog(stdout, { expectedFiles = null } = {}) {
  const parsed = extractJsonArray(stdout);
  if (!Array.isArray(parsed)) {
    throw new Error("transformer --batch JSON must be an array of file records");
  }
  for (const rec of parsed) {
    if (!rec || typeof rec !== "object" || Array.isArray(rec) || typeof rec.file !== "string" || rec.file.length === 0) {
      throw new Error("transformer --batch record missing file path");
    }
    // F11: a record without a verified content hash and byte count proves
    // nothing about the write. Forged/truncated entries must fail closed.
    if (typeof rec.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(rec.sha256)) {
      throw new Error(`transformer --batch record for '${rec.file}' is missing a valid sha256 digest`);
    }
    if (!Number.isSafeInteger(rec.bytes) || rec.bytes <= 0) {
      throw new Error(`transformer --batch record for '${rec.file}' is missing a valid byte count`);
    }
  }

  if (Array.isArray(expectedFiles)) {
    const got = new Set(parsed.map((rec) => path.resolve(rec.file)));
    const missing = expectedFiles.filter((file) => !got.has(path.resolve(file)));
    if (missing.length > 0) {
      throw new Error(
        `transformer --batch omitted ${missing.length} PHP file(s), e.g. ${missing[0]}`,
      );
    }
    if (parsed.length !== expectedFiles.length) {
      throw new Error(
        `transformer --batch record count ${parsed.length} !== expected ${expectedFiles.length}`,
      );
    }
  } else if (parsed.length === 0) {
    throw new Error("transformer --batch JSON array is empty");
  }

  return parsed;
}

function extractJsonArray(stdout) {
  const trimmed = String(stdout || "").trim();
  if (!trimmed) {
    throw new Error("transformer --batch produced empty stdout");
  }
  try {
    return JSON.parse(trimmed);
  } catch (first) {
    const start = trimmed.indexOf("[");
    const end = trimmed.lastIndexOf("]");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        /* fall through */
      }
    }
    throw new Error(`transformer --batch did not emit valid JSON: ${first.message}`);
  }
}

export const CRITICAL_ELIGIBILITY_PATTERNS = new Set([
  "eval",
  "create_function",
  "string_assert",
  "preg_replace_e",
]);

export function assertEligibilityAllowsObfuscation(eligibility) {
  const patterns = Array.isArray(eligibility?.forbiddenPatterns) ? eligibility.forbiddenPatterns : [];
  const critical = patterns.filter((item) => CRITICAL_ELIGIBILITY_PATTERNS.has(item.pattern));
  if (critical.length > 0) {
    throw new Error(`Critical security violation in eligibility spike: ${JSON.stringify(critical)}`);
  }
  return patterns;
}

export function assertSymbolMapHasNoCollisions(symMap, options = {}) {
  if (!symMap || typeof symMap !== "object" || Array.isArray(symMap)) {
    throw new Error("symbol map must be an object");
  }
  const checkFlattenCollisions = Boolean(
    options.checkFlattenCollisions ??
    options.flattenNamespaces ??
    options.spaghetti ??
    options.buildPlan?.capabilities?.spaghetti ??
    false
  );
  const symbolPaths = options.symbolPaths || symMap.symbolPaths || symMap.__symbolPaths || {};
  const classesMeta = options.classesMeta || symMap.classes_meta || symMap.__classes_meta || {};
  const declarations = Array.isArray(options.declarations)
    ? options.declarations
    : Array.isArray(symMap.declarations)
      ? symMap.declarations
      : null;
  const rawRetained =
    options.retainedNamespaces ??
    symMap.retained_namespaces ??
    symMap.retainedNamespaces ??
    [];
  const retainedNamespaces = new Set(
    Array.isArray(rawRetained)
      ? rawRetained
      : (rawRetained && typeof rawRetained === "object")
        ? Object.keys(rawRetained)
        : []
  );

  let totalChecked = 0;

  // 1. If typed declaration records are provided, validate declaration-level collision gate (V3-04)
  if (declarations && declarations.length > 0) {
    const declsByCategoryAndDest = {
      classes: new Map(),
      functions: new Map(),
      constants: new Map(),
    };

    for (const decl of declarations) {
      const fqcn = String(decl.fqcn || decl.symbol || "").trim();
      if (!fqcn) continue;
      const isAlias = Boolean(decl.isAlias ?? decl.is_alias ?? false);
      const isGlobal = Boolean(
        decl.isGlobal ??
        decl.is_global ??
        (!decl.namespace && !fqcn.includes("\\"))
      );
      const ns = decl.namespace !== undefined
        ? String(decl.namespace || "").trim()
        : (fqcn.includes("\\") ? fqcn.slice(0, fqcn.lastIndexOf("\\")) : "");
      const shortName = String(
        decl.name || (fqcn.includes("\\") ? fqcn.slice(fqcn.lastIndexOf("\\") + 1) : fqcn)
      ).trim();
      const kind = String(decl.kind || "class").toLowerCase();

      let category = "classes";
      if (kind === "function") {
        category = "functions";
      } else if (kind === "constant") {
        category = "constants";
      }
      const caseInsensitive = category === "classes" || category === "functions";

      // Compute effective destination if not explicit
      let dest = decl.effectiveDestination;
      if (!dest) {
        const table = (symMap[category] && typeof symMap[category] === "object") ? symMap[category] : {};
        const isFlattened = checkFlattenCollisions && (!ns || !retainedNamespaces.has(ns));
        if (isFlattened) {
          if (table[fqcn]) {
            const mapped = String(table[fqcn]).replace(/^\\/, "");
            dest = mapped.includes("\\") ? mapped.slice(mapped.lastIndexOf("\\") + 1) : mapped;
          } else {
            dest = shortName;
          }
        } else {
          if (table[fqcn]) {
            dest = String(table[fqcn]).replace(/^\\/, "");
          } else {
            dest = fqcn;
          }
        }
      }

      if (!isAlias) {
        const destKey = caseInsensitive ? dest.toLowerCase() : dest;
        const categoryMap = declsByCategoryAndDest[category];

        if (categoryMap.has(destKey)) {
          const existing = categoryMap.get(destKey);
          const existingPath = existing.file
            ? `${existing.fqcn} (${existing.file}${existing.line ? `:${existing.line}` : ""})`
            : (symbolPaths[existing.fqcn] ? `${existing.fqcn} (${symbolPaths[existing.fqcn]})` : existing.fqcn);
          const currentPath = decl.file
            ? `${fqcn} (${decl.file}${decl.line ? `:${decl.line}` : ""})`
            : (symbolPaths[fqcn] ? `${fqcn} (${symbolPaths[fqcn]})` : fqcn);

          const reason = checkFlattenCollisions ? "under namespace flattening" : "under symbol mapping";
          const existingDesc = existing.isGlobal ? "global" : "namespaced";
          const currentDesc = isGlobal ? "global" : "namespaced";

          throw new Error(
            `symbol map collision in ${category}: ${existingDesc} declaration '${existing.fqcn}' and ${currentDesc} declaration '${fqcn}' collide on effective destination '${dest}' ${reason}: [${existingPath}, ${currentPath}]`
          );
        }
        categoryMap.set(destKey, { ...decl, fqcn, isGlobal, file: decl.file, line: decl.line });
      }
      totalChecked++;
    }
  }

  // 2. Validate section tables (classes, functions, constants)
  for (const section of ["classes", "functions", "constants"]) {
    const table = symMap[section] && typeof symMap[section] === "object" ? symMap[section] : {};
    const fqcnsByMangled = new Map();
    const globalsByMangled = new Map();
    const shortNamesToFqcns = new Map();
    const caseInsensitive = section === "classes" || section === "functions";

    // First pass: register all FQCNs (containing backslash)
    for (const [symbol, rawMangled] of Object.entries(table)) {
      if (typeof symbol !== "string" || symbol.startsWith("\\")) continue;
      const mangled = String(rawMangled || "").replace(/^\\/, "");
      if (!mangled) continue;

      if (symbol.includes("\\")) {
        const mangledKey = caseInsensitive ? mangled.toLowerCase() : mangled;
        if (fqcnsByMangled.has(mangledKey)) {
          const existing = fqcnsByMangled.get(mangledKey);
          const isSameSymbol = caseInsensitive
            ? existing.toLowerCase() === symbol.toLowerCase()
            : existing === symbol;
          if (!isSameSymbol) {
            throw new Error(
              `symbol map collision in ${section}: ${existing} and ${symbol} both mangle to ${mangled}`,
            );
          }
        }
        fqcnsByMangled.set(mangledKey, symbol);

        const shortName = symbol.slice(symbol.lastIndexOf("\\") + 1);
        const shortKey = caseInsensitive ? shortName.toLowerCase() : shortName;
        if (!shortNamesToFqcns.has(shortKey)) {
          shortNamesToFqcns.set(shortKey, []);
        }
        shortNamesToFqcns.get(shortKey).push(symbol);
        totalChecked++;
      }
    }

    // Collect alias FQCNs so backward-compatibility shims do not trigger false collisions
    const aliasFqcns = new Set();
    if (declarations) {
      for (const d of declarations) {
        if (d.isAlias || d.is_alias) {
          aliasFqcns.add(String(d.symbol || d.fqcn || "").trim());
        }
      }
    }

    // C1 Gate: Check short-name collisions across distinct FQCNs under namespace flattening
    if (checkFlattenCollisions) {
      for (const [shortKey, fqcns] of shortNamesToFqcns.entries()) {
        const flattenedFqcns = fqcns.filter((s) => {
          if (aliasFqcns.has(s)) return false;
          const sNs = s.includes("\\") ? s.slice(0, s.lastIndexOf("\\")) : "";
          return !sNs || !retainedNamespaces.has(sNs);
        });
        if (flattenedFqcns.length > 1) {
          // Pure destination contract: distinct mangled destinations cannot collide
          // at runtime (references are rewritten to exact destinations by the
          // declared-universe resolver), so only a SHARED destination fails closed.
          // No namespace-prefix bypass: framework and consumer symbols obey the
          // same math.
          const destinations = flattenedFqcns.map((s) => String(table[s] || "").toLowerCase());
          if (new Set(destinations).size === flattenedFqcns.length) {
            continue;
          }

          const pathDetails = flattenedFqcns
            .map((s) => (symbolPaths[s] ? `${s} (${symbolPaths[s]})` : s))
            .join(", ");
          throw new Error(
            `symbol map collision in ${section}: short-name collision under namespace flattening: '${shortKey}' is shared by multiple FQCNs: [${pathDetails}]`,
          );
        }
      }
    }

    // Second pass: register short names and globals (no backslash)
    for (const [symbol, rawMangled] of Object.entries(table)) {
      if (typeof symbol !== "string" || symbol.startsWith("\\") || symbol.includes("\\")) continue;
      const mangled = String(rawMangled || "").replace(/^\\/, "");
      if (!mangled) continue;

      const mangledKey = caseInsensitive ? mangled.toLowerCase() : mangled;
      const shortKey = caseInsensitive ? symbol.toLowerCase() : symbol;

      const fqcnsForShort = (shortNamesToFqcns.get(shortKey) || []).filter((s) => {
        if (aliasFqcns.has(s)) return false;
        const sNs = s.includes("\\") ? s.slice(0, s.lastIndexOf("\\")) : "";
        return !sNs || !retainedNamespaces.has(sNs);
      });
      if (fqcnsForShort.length > 1) {
        const pathDetails = fqcnsForShort
          .map((s) => (symbolPaths[s] ? `${s} (${symbolPaths[s]})` : s))
          .join(", ");
        throw new Error(
          `symbol map collision in ${section}: ambiguous short name '${symbol}' belongs to multiple FQCNs and cannot be mapped${pathDetails ? ` (colliding: ${pathDetails})` : ""}`,
        );
      }

      if (fqcnsByMangled.has(mangledKey)) {
        const fqcn = fqcnsByMangled.get(mangledKey);
        const fqcnShort = fqcn.slice(fqcn.lastIndexOf("\\") + 1);
        const matchesShort = caseInsensitive
          ? fqcnShort.toLowerCase() === symbol.toLowerCase()
          : fqcnShort === symbol;
        if (!matchesShort) {
          throw new Error(
            `symbol map collision in ${section}: ${fqcn} and ${symbol} both mangle to ${mangled}`,
          );
        }
        // V3-04: Check if symbol is a distinct declaration rather than a short alias
        const isDistinctDeclaration = Boolean(
          (symbolPaths[symbol] && symbolPaths[fqcn] && symbolPaths[symbol] !== symbolPaths[fqcn]) ||
          (classesMeta[symbol] && classesMeta[fqcn])
        );
        const fqcnNs = fqcn.includes("\\") ? fqcn.slice(0, fqcn.lastIndexOf("\\")) : "";
        const isFqcnFlattened = !fqcnNs || !retainedNamespaces.has(fqcnNs);
        if (isDistinctDeclaration && checkFlattenCollisions && isFqcnFlattened) {
          const path1 = symbolPaths[fqcn] ? `${fqcn} (${symbolPaths[fqcn]})` : fqcn;
          const path2 = symbolPaths[symbol] ? `${symbol} (${symbolPaths[symbol]})` : symbol;
          throw new Error(
            `symbol map collision in ${section}: global declaration '${symbol}' collides with namespaced declaration '${fqcn}' under namespace flattening: [${path2}, ${path1}]`,
          );
        }
        if (isDistinctDeclaration) {
          totalChecked++;
        }
      } else {
        if (checkFlattenCollisions && shortNamesToFqcns.has(shortKey)) {
          const collidingFqcns = (shortNamesToFqcns.get(shortKey) || []).filter((f) => {
            const fNs = f.includes("\\") ? f.slice(0, f.lastIndexOf("\\")) : "";
            return !fNs || !retainedNamespaces.has(fNs);
          });
          if (collidingFqcns.length > 0) {
            const isDistinctDeclaration = Boolean(
              (symbolPaths[symbol] && collidingFqcns.some((f) => symbolPaths[f] && symbolPaths[f] !== symbolPaths[symbol])) ||
              classesMeta[symbol]
            );
            if (isDistinctDeclaration) {
              const path1 = symbolPaths[collidingFqcns[0]] ? `${collidingFqcns[0]} (${symbolPaths[collidingFqcns[0]]})` : collidingFqcns[0];
              const path2 = symbolPaths[symbol] ? `${symbol} (${symbolPaths[symbol]})` : symbol;
              throw new Error(
                `symbol map collision in ${section}: global declaration '${symbol}' collides with namespaced declaration '${collidingFqcns[0]}' under namespace flattening: [${path2}, ${path1}]`,
              );
            }
          }
        }
        if (globalsByMangled.has(mangledKey)) {
          const existing = globalsByMangled.get(mangledKey);
          const isSameSymbol = caseInsensitive
            ? existing.toLowerCase() === symbol.toLowerCase()
            : existing === symbol;
          if (!isSameSymbol) {
            throw new Error(
              `symbol map collision in ${section}: ${existing} and ${symbol} both mangle to ${mangled}`,
            );
          }
        }
        globalsByMangled.set(mangledKey, symbol);
        totalChecked++;
      }
    }
  }
  return totalChecked;
}

export function assertZipHasNoSecretIntermediates(entries) {
  const secrets = [];
  const secretPattern = /(^|\/)(?:symbol[-_]map|symbols)[^/]*\.json$/i;
  for (const entry of entries || []) {
    const name = typeof entry === "string" ? entry : entry?.name;
    if (!name) continue;
    if (secretPattern.test(name)) secrets.push(name);
  }
  if (secrets.length > 0) {
    throw new Error(`secret build intermediate packaged in ZIP: ${secrets.join(", ")}`);
  }
}

async function firstLineVersion(command, args) {
  const { stdout, stderr } = await execFileAsync(command, args);
  const lines = String(stdout || stderr).trim().split("\n").map((l) => l.trim()).filter(Boolean);
  const versionLine = lines.find((l) => /(?:version|v\d|\bzip\s+\d|\b\d+\.\d+)/i.test(l)) || lines[0] || "";
  return versionLine.slice(0, 240);
}

export async function collectToolchainEvidence({ rectorBin = null } = {}) {
  const evidence = {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
  };
  const probes = [
    ["php", ["-r", "echo PHP_VERSION;"], "php"],
    ["zip", ["-v"], "zip"],
    ["unzip", ["-v"], "unzip"],
    ["rsync", ["--version"], "rsync"],
    ["composer", ["--version"], "composer"],
  ];
  for (const [command, args, key] of probes) {
    try {
      evidence[key] = await firstLineVersion(command, args);
    } catch (err) {
      throw new Error(`Profile S toolchain preflight failed: ${describeToolchainFailure(command, err)}`);
    }
  }
  if (rectorBin) {
    try {
      evidence.rector = await firstLineVersion("php", [rectorBin, "--version"]);
    } catch (err) {
      throw new Error(`Profile S toolchain preflight failed: rector (${err.message})`);
    }
  }
  evidence.go = await collectGoProvenance();
  // Release evidence (P2-03): bind the artifact to the exact kit revision
  // that built it. Best-effort outside a git checkout ("unknown"/null),
  // never a build failure — provenance, not a gate.
  try {
    const kitRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
    const { stdout: head } = await execFileAsync("git", ["-C", kitRoot, "rev-parse", "HEAD"]);
    evidence.kitRevision = String(head || "").trim() || "unknown";
    const { stdout: statusOut } = await execFileAsync("git", ["-C", kitRoot, "status", "--porcelain=v1"]);
    evidence.kitDirty = String(statusOut || "").trim().length > 0;
  } catch {
    evidence.kitRevision = "unknown";
    evidence.kitDirty = null;
  }
  return evidence;
}

/**
 * Explicit Go transformer provenance.
 *
 * A missing optional tool is a recorded fact (never a silent pass), and a
 * broken installation is a hard failure. Set WPDEV_REQUIRE_GO_TOOLCHAIN=1 to
 * make an absent Go toolchain fatal for protected builds.
 */
export async function collectGoProvenance() {
  let binaryPath = "";
  try {
    const { stdout } = await execFileAsync(process.platform === "win32" ? "where" : "which", ["wpdev-build"]);
    binaryPath = String(stdout || "").trim().split("\n")[0].trim();
  } catch {
    binaryPath = "";
  }

  if (binaryPath === "") {
    const required = /^(1|true|yes|on)$/i.test(String(process.env.WPDEV_REQUIRE_GO_TOOLCHAIN || ""));
    if (required) {
      throw new Error(
        "Profile S toolchain preflight failed: wpdev-build is required (WPDEV_REQUIRE_GO_TOOLCHAIN) but was not found on PATH"
      );
    }
    return { available: false, status: "unavailable", reason: "wpdev-build not found on PATH" };
  }

  try {
    await execFileAsync(binaryPath, ["--version"]);
  } catch (err) {
    throw new Error(
      `Profile S toolchain preflight failed: wpdev-build found at ${binaryPath} but is not executable (${err.message})`
    );
  }

  const digest = await sha256File(binaryPath);
  return {
    available: true,
    status: "verified",
    binaryPath,
    version: await firstLineVersion(binaryPath, ["--version"]),
    sha256: digest,
  };
}

/**
 * @param {string} filePath
 * @returns {Promise<string>}
 */
async function sha256File(filePath) {
  const crypto = await import("node:crypto");
  const { readFile } = await import("node:fs/promises");
  return crypto.createHash("sha256").update(await readFile(filePath)).digest("hex");
}

/**
 * Fail-closed provenance gate for protected (Profile S) builds.
 *
 * @param {{ toolchain?: any, capabilities?: any, consumer?: string }} params
 */
export function assertTransformerProvenanceDeclared({ toolchain = null, capabilities = null, consumer = "unknown" } = {}) {
  if (!capabilities || !capabilities.obfuscate) {
    return;
  }
  if (!toolchain || typeof toolchain !== "object" || typeof toolchain.go !== "object" || toolchain.go === null) {
    throw new Error(
      `Profile S provenance gate failed for '${consumer}': toolchain evidence carries no explicit Go transformer provenance`
    );
  }
  if (toolchain.go.available === true && !/^[a-f0-9]{64}$/.test(String(toolchain.go.sha256 || ""))) {
    throw new Error(
      `Profile S provenance gate failed for '${consumer}': Go toolchain is present without a verifiable binary digest`
    );
  }
}

export async function assertRequiredBuildTools(commands = REQUIRED_BUILD_TOOLS) {
  const missing = [];
  for (const [command, args] of commands) {
    try {
      await execFileAsync(command, args);
    } catch (err) {
      missing.push(describeToolchainFailure(command, err));
    }
  }
  if (missing.length > 0) {
    throw new Error(`Profile S toolchain preflight failed: missing ${missing.join("; ")}`);
  }
}

export async function secureUnlinkSymbolMap(mapFile) {
  if (!mapFile || !fs.existsSync(mapFile)) return;
  try {
    const stat = fs.statSync(mapFile);
    if (stat.isFile() && stat.size > 0) {
      fs.writeFileSync(mapFile, Buffer.alloc(Math.min(stat.size, 64 * 1024 * 1024), 0));
    }
  } catch {
    // Still unlink even if the overwrite fails.
  }
  await rm(mapFile, { force: true });
}

export async function resolveAndValidateTargetPhpInterpreter({
  targetPhp = "7.4",
  phpBin,
  enforceTarget = false,
} = {}) {
  const envTargetBin =
    process.env[`WPDEV_PHP${targetPhp.replace(".", "")}_BIN`] ||
    process.env.WPDEV_PHP_TARGET_BIN ||
    (targetPhp === "7.4" ? process.env.WPDEV_PHP74_BIN : undefined);

  const selectedBin = phpBin || envTargetBin || "php";

  let stdout = "";
  try {
    const res = await execFileAsync(selectedBin, [
      "-d",
      "xdebug.mode=off",
      "-r",
      "echo PHP_MAJOR_VERSION . '.' . PHP_MINOR_VERSION;",
    ]);
    stdout = String(res.stdout || "").trim();
  } catch (err) {
    throw new Error(
      `Target PHP interpreter '${selectedBin}' failed execution: ${err.message}`,
    );
  }

  const actualVersion = stdout;
  const matchesTarget = actualVersion === targetPhp;

  if (enforceTarget && !matchesTarget) {
    throw new Error(
      `Target PHP interpreter '${selectedBin}' version mismatch: expected PHP ${targetPhp}, got PHP ${actualVersion}`,
    );
  }

  if (envTargetBin && !matchesTarget) {
    throw new Error(
      `Target PHP interpreter '${selectedBin}' configured via environment has version mismatch: expected PHP ${targetPhp}, got PHP ${actualVersion}`,
    );
  }

  return {
    bin: selectedBin,
    version: actualVersion,
    isExactTarget: matchesTarget,
  };
}

/**
 * Build the exact-target evidence record for one invocation (P1-05).
 * Resolves the interpreter through the shared resolver (which throws on
 * enforcement mismatch, so callers fail before accepting cached artifacts)
 * and binds version + binary identity + verification mode. The evidence
 * carries no absolute workstation path: `binDigest` is the content hash of
 * the resolved binary file, usable for cache comparison anywhere.
 */
export async function buildTargetPhpEvidence({
  targetPhp = "7.4",
  phpBin,
  enforceTargetPhp = false,
} = {}) {
  const interpreter = await resolveAndValidateTargetPhpInterpreter({
    targetPhp,
    phpBin,
    enforceTarget: Boolean(enforceTargetPhp),
  });

  let binDigest = null;
  try {
    let binPath = interpreter.bin;
    if (!binPath.includes("/")) {
      const { stdout } = await execFileAsync(process.platform === "win32" ? "where" : "which", [binPath]);
      binPath = String(stdout || "").trim().split("\n")[0].trim() || binPath;
    }
    binDigest = await sha256File(binPath);
  } catch {
    binDigest = null;
  }

  return {
    targetPhp,
    resolvedVersion: interpreter.version,
    isExactTarget: Boolean(interpreter.isExactTarget),
    enforceTargetPhp: Boolean(enforceTargetPhp),
    verificationMode: interpreter.isExactTarget ? "exact-target" : "host-only",
    binDigest,
  };
}

function sanitizeStraussTargetDir(raw) {
  const v = String(raw ?? "vendor-prefixed");
  if (path.isAbsolute(v)) {
    throw new Error(
      `Profile S cannot prove Strauss scoping for configured packages: target_directory '${v}' is absolute and escapes the source tree.`
    );
  }
  const norm = path.posix.normalize(v.replace(/\\/g, "/"));
  if (norm === ".." || norm.startsWith("../") || norm.includes("/../") || norm.endsWith("/..")) {
    throw new Error(
      `Profile S cannot prove Strauss scoping for configured packages: target_directory '${v}' escapes the source tree.`
    );
  }
  const trimmed = norm.replace(/^\/+|\/+$/g, "");
  if (!trimmed || trimmed === ".") return "vendor-prefixed";
  return trimmed;
}

function isPathInsideRoot(root, target) {
  const resolvedRoot = path.resolve(root) + path.sep;
  const resolvedTarget = path.resolve(target);
  return resolvedTarget === path.resolve(root) || resolvedTarget.startsWith(resolvedRoot);
}

/** First declared class-like FQCN in one PHP file (best-effort static scan). */
function firstDeclaredFqcnInFile(filePath) {
  let text;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
  const nsMatch = text.match(/(?:^|[;{}]|<\?php)\s*namespace\s+\\?([A-Za-z0-9_\\]+)\s*;/m);
  const declMatch = text.match(/(?:^|[;{}]|<\?php)\s*(?:abstract\s+|final\s+|readonly\s+)*(?:class|interface|trait|enum)\s+([A-Za-z_]\w*)/m);
  if (!declMatch) return null;
  const ns = nsMatch ? nsMatch[1].replace(/^\\+/, "") : "";
  return ns ? `${ns}\\${declMatch[1]}` : declMatch[1];
}

/** Whether one PHP file declares the exact FQCN (single unbracketed namespace assumed). */
function fileDeclaresFqcn(filePath, fqcn) {
  let text;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch {
    return false;
  }
  const target = fqcn.replace(/^\\+/, "").toLowerCase();
  const sep = target.lastIndexOf("\\");
  const shortName = sep === -1 ? target : target.slice(sep + 1);
  const expectedNs = sep === -1 ? "" : target.slice(0, sep);
  const nsMatch = text.match(/(?:^|[;{}]|<\?php)\s*namespace\s+\\?([A-Za-z0-9_\\]+)\s*;/m);
  const actualNs = nsMatch ? nsMatch[1].replace(/^\\+/, "").toLowerCase() : "";
  if (actualNs !== expectedNs) return false;
  const declRe = /(?:^|[;{}]|<\?php)\s*(?:abstract\s+|final\s+|readonly\s+)*(?:class|interface|trait|enum)\s+([A-Za-z_]\w*)/gm;
  let m;
  while ((m = declRe.exec(text)) !== null) {
    if (m[1].toLowerCase() === shortName) return true;
  }
  return false;
}

/**
 * Strauss scoping contract for Profile S (P2-01).
 *
 * Profile S stages the preinstalled vendor tree and regenerates Composer
 * maps, but it has no scoping stage of its own. An explicitly configured
 * Strauss package list therefore cannot be taken on faith: either the
 * candidate arrives already prefixed and the proof below succeeds, or the
 * build stops before publication naming the packages and the supported
 * next step (Profile A). An empty/absent list is valid and untouched.
 *
 * Proof for already-prefixed inputs (all required):
 *  1. `namespace_prefix` and `<target_directory>/autoload.php` exist;
 *  2. every configured package is present in vendor/composer/installed.json
 *     (identity);
 *  3. effective autoload: one sampled prefixed symbol per package is a key
 *     in the generated Strauss classmap whose mapped file exists and
 *     declares that exact symbol (or, when no classmap file exists, the
 *     symbol resolves in a fresh process loading only the prefixed
 *     autoloader).
 */
export async function assertProfileSScopingProvable({ composerModel, sourceDir, phpBin = "php" } = {}) {
  const strauss = composerModel?.extra?.strauss;
  const packages = Array.isArray(strauss?.packages) ? strauss.packages.filter((p) => typeof p === "string" && p.trim()) : [];
  if (packages.length === 0) {
    return { checked: false, packages: [] };
  }
  const rawTargetDir = strauss.target_directory || "vendor-prefixed";
  const targetDirName = sanitizeStraussTargetDir(rawTargetDir);
  const namespacePrefix = typeof strauss.namespace_prefix === "string" ? strauss.namespace_prefix.replace(/^\\+|\\+$/g, "") : "";
  const fail = (reason) => {
    throw new Error(
      `Profile S cannot prove Strauss scoping for package(s) [${packages.join(", ")}]: ${reason}. ` +
        "Supported next steps: build with Profile A (locked composer install + Strauss prefixing), " +
        "ship an already-prefixed vendor tree that passes this proof, or remove the packages from extra.strauss.packages if they need no prefixing.",
    );
  };

  if (!namespacePrefix) fail(`namespace_prefix is not configured (target '${targetDirName}/')`);
  const prefixAutoload = path.join(sourceDir, targetDirName, "autoload.php");
  if (!isPathInsideRoot(sourceDir, prefixAutoload)) {
    fail(`target_directory '${rawTargetDir}' escapes the source tree`);
  }
  if (!fs.existsSync(prefixAutoload)) {
    fail(`'${targetDirName}/autoload.php' is not present in the source tree (no already-prefixed input to prove)`);
  }

  let installed = null;
  try {
    installed = JSON.parse(fs.readFileSync(path.join(sourceDir, "vendor/composer/installed.json"), "utf8"));
  } catch {
    installed = null;
  }
  const installedPackages = Array.isArray(installed) ? installed : installed?.packages;
  if (!Array.isArray(installedPackages)) {
    fail("vendor/composer/installed.json is missing or unreadable (package identity cannot be proven)");
  }

  const sampleOriginalFqcn = (pkgEntry) => {
    const pkgDir = path.join(sourceDir, "vendor", pkgEntry.name);
    if (!fs.existsSync(pkgDir)) return null;
    const skipDirs = new Set(["tests", "test", "docs", "examples", "example", "vendor", "node_modules"]);
    let visited = 0;
    const stack = [pkgDir];
    while (stack.length > 0 && visited < 400) {
      const dir = stack.pop();
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : 1));
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (!skipDirs.has(entry.name.toLowerCase())) stack.push(full);
          continue;
        }
        if (!entry.isFile() || !entry.name.endsWith(".php") || visited >= 400) continue;
        visited++;
        const declared = firstDeclaredFqcnInFile(full);
        if (declared) return declared;
      }
    }
    return null;
  };

  // Prefixed symbol derivation mirrors Strauss: namespaced originals get
  // `<namespace_prefix>\<Original>`, global originals get the classmap
  // prefix join (`<classmap_prefix><Original>`, e.g. WpdevVendor_TCPDF).
  const classmapPrefix =
    typeof strauss.classmap_prefix === "string" && strauss.classmap_prefix
      ? strauss.classmap_prefix
      : `${namespacePrefix}_`;
  const probes = [];
  for (const pkg of packages) {
    const entry = installedPackages.find((p) => p.name === pkg);
    if (!entry) fail(`package '${pkg}' is not present in vendor/composer/installed.json (identity unproven)`);
    const original = sampleOriginalFqcn(entry);
    if (!original) fail(`package '${pkg}' has no discoverable declared symbol to prove prefixing against`);
    probes.push(original.includes("\\") ? `${namespacePrefix}\\${original}` : `${classmapPrefix}${original}`);
  }

  // Primary proof: the generated Strauss classmap is what the prefixed
  // autoloader actually consults. Each sampled prefixed symbol must be a
  // classmap key whose mapped file exists and declares that exact symbol.
  // (A fresh-process class_exists probe is brittle here: legitimately
  // prefixed classes may extend symbols from sibling prefixed packages,
  // and executing their files proves nothing about the classmap wiring.)
  const classmapPath = path.join(path.dirname(prefixAutoload), "autoload-classmap.php");
  if (fs.existsSync(classmapPath)) {
    const classmapPhp = fs.readFileSync(classmapPath, "utf8");
    const classmap = new Map();
    const pairRe = /'((?:[^'\\]|\\.)*)'\s*=>\s*\$[A-Za-z_]\w*\s*\.\s*'([^']+)'/g;
    let pm;
    while ((pm = pairRe.exec(classmapPhp)) !== null) {
      classmap.set(pm[1].replace(/\\([\\'])/g, "$1").toLowerCase(), pm[2].replace(/^\/+/, ""));
    }
    if (classmap.size === 0) {
      fail(`'${targetDirName}/autoload-classmap.php' carries no readable classmap entries`);
    }
    const targetRoot = path.dirname(prefixAutoload);
    for (const fqcn of probes) {
      const rel = classmap.get(fqcn.toLowerCase());
      if (!rel) {
        fail(`prefixed symbol '${fqcn}' is absent from '${targetDirName}/autoload-classmap.php' (loader cannot resolve it)`);
      }
      const mappedFile = path.join(targetRoot, rel);
      if (!fs.existsSync(mappedFile)) {
        fail(`classmap entry for '${fqcn}' points at missing file '${rel}'`);
      }
      if (!fileDeclaresFqcn(mappedFile, fqcn)) {
        fail(`mapped file '${rel}' does not declare '${fqcn}'`);
      }
    }
    return { checked: true, packages, probedSymbols: probes, proof: "strauss-classmap" };
  }

  // Fallback proof (no Strauss classmap file): fresh-process resolution
  // through the prefixed autoloader only.
  const probeScript = [
    `require ${JSON.stringify(prefixAutoload)};`,
    `$bases = ${JSON.stringify(probes)};`,
    `foreach ($bases as $f) { echo $f, '=', (class_exists($f) || interface_exists($f) || trait_exists($f) || enum_exists($f)) ? '1' : '0', "\\n"; }`,
  ].join("\n");
  let stdout = "";
  try {
    const res = await execFileAsync(phpBin, ["-r", probeScript], { timeout: 60000, maxBuffer: 4 * 1024 * 1024 });
    stdout = String(res.stdout || "");
  } catch (err) {
    fail(`prefixed-autoload probe failed to execute (${err.message})`);
  }
  for (const fqcn of probes) {
    if (!stdout.split("\n").includes(`${fqcn}=1`)) {
      fail(`prefixed symbol '${fqcn}' does not resolve through '${targetDirName}/autoload.php' in a fresh process`);
    }
  }
  return { checked: true, packages, probedSymbols: probes, proof: "fresh-process" };
}

export async function validatePhpSyntaxTree(
  dir,
  {
    phpBin,
    targetPhp = "7.4",
    enforceTarget = false,
  } = {}
) {
  const interpreter = await resolveAndValidateTargetPhpInterpreter({
    targetPhp,
    phpBin,
    enforceTarget,
  });

  const phpFiles = [];
  async function walk(current) {
    let entries;
    try {
      entries = await fs.promises.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        // Dual-load libraries: Real/ implementation is PHP 8.1+ only and conditionally loaded on runtime.
        if (fullPath.includes(path.join("php-fault-tolerance", "src", "Real"))) {
          continue;
        }
        const lowerDir = entry.name.toLowerCase();
        const ancestors = path.relative(dir, fullPath).split(path.sep).filter(Boolean);
        const inThirdParty = ancestors.some((part) =>
          part === "vendor" || part === "vendor-prefixed" || part === "node_modules" || part === "dependencies",
        );
        const fixtureDir = ["examples", "example", "tests", "test", "docs", "doc", "demo", "demos", "sample", "samples"].includes(lowerDir);
        if (inThirdParty && fixtureDir) {
          continue;
        }
        await walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(".php")) {
        phpFiles.push(fullPath);
      }
    }
  }

  let dirStat;
  try {
    dirStat = await fs.promises.stat(dir);
  } catch (e) {
    throw new Error(`Directory or file to validate does not exist: ${dir}`);
  }

  if (dirStat.isFile()) {
    if (dir.endsWith(".php")) {
      phpFiles.push(dir);
    }
  } else if (dirStat.isDirectory()) {
    await walk(dir);
  }

  if (phpFiles.length === 0) {
    return {
      interpreter: { bin: interpreter.bin, version: interpreter.version },
      targetPhp,
      enforceTarget: Boolean(enforceTarget),
      targetPhpVerified: interpreter.isExactTarget,
    };
  }

  const phpValidatorScript = `
  $php8TokenIds = [];
  foreach (['T_ENUM', 'T_READONLY', 'T_MATCH', 'T_NULLSAFE_OBJECT_OPERATOR'] as $const) {
      if (defined($const)) {
          $php8TokenIds[constant($const)] = $const;
      }
  }
  $attrId = defined('T_ATTRIBUTE') ? constant('T_ATTRIBUTE') : -1;
  $fnId = defined('T_FN') ? constant('T_FN') : T_FUNCTION;
  $ellipsisId = defined('T_ELLIPSIS') ? constant('T_ELLIPSIS') : -1;
  $doubleArrowId = defined('T_DOUBLE_ARROW') ? constant('T_DOUBLE_ARROW') : -1;

  $prevSig = function($tokens, $idx) {
      for ($j = $idx - 1; $j >= 0; $j--) {
          $t = $tokens[$j];
          if (is_array($t) && in_array($t[0], [T_WHITESPACE, T_COMMENT, T_DOC_COMMENT], true)) continue;
          return $j;
      }
      return null;
  };
  $nextSig = function($tokens, $idx, $count) {
      for ($j = $idx + 1; $j < $count; $j++) {
          $t = $tokens[$j];
          if (is_array($t) && in_array($t[0], [T_WHITESPACE, T_COMMENT, T_DOC_COMMENT], true)) continue;
          return $j;
      }
      return null;
  };

  function validateSingleFile($path, $php8TokenIds, $attrId, $fnId, $ellipsisId, $doubleArrowId, $prevSig, $nextSig) {
      if (!is_file($path)) return null;
      $fileSize = filesize($path);
      // Dual-load libraries: Real/ implementation is PHP 8.1+ only and conditionally loaded on runtime.
      if (strpos($path, 'php-fault-tolerance' . DIRECTORY_SEPARATOR . 'src' . DIRECTORY_SEPARATOR . 'Real') !== false) {
          return null;
      }

      // Large files (> 200KB) such as massive lookup tables or datasets:
      // check whether any suspect syntax tokens/keywords exist before allocating huge token streams.
      if ($fileSize > 200000) {
          $escaped = escapeshellarg($path);
          $phpBin = defined('PHP_BINARY') && PHP_BINARY ? PHP_BINARY : 'php';
          exec(escapeshellarg($phpBin) . " -l $escaped 2>&1", $lintOut, $lintCode);
          if ($lintCode !== 0) {
              return $path . ': ' . implode(' ', $lintOut);
          }
          $sample = file_get_contents($path);
          $suspectPattern = '/(?:#\\[|\\?->|\\.\\.\\.|\\benum\\s+|\\breadonly\\s+|\\bmatch\\s*[\\(\\s]|\\bfunction\\b|\\bfn\\b|\\bcatch\\s*[\\(\\s]|\\bconst\\s+)/i';
          if (!preg_match($suspectPattern, $sample)) {
              unset($sample);
              return null;
          }
          $code = $sample;
          unset($sample);
      } else {
          $code = file_get_contents($path);
      }

      try {
          $tokens = token_get_all($code, TOKEN_PARSE);
      } catch (\\ParseError $e) {
          return $path . ': ' . $e->getMessage();
      }
      $count = count($tokens);
      for ($i = 0; $i < $count; $i++) {
          $token = $tokens[$i];
          $tokenId = is_array($token) ? $token[0] : null;
          $tokenText = is_array($token) ? $token[1] : $token;

          if ($tokenId !== null && isset($php8TokenIds[$tokenId])) {
              return $path . ': PHP 7.4 incompatibility: ' . $php8TokenIds[$tokenId] . ' remains after downgrade';
          }

          if ($tokenId === $ellipsisId || $tokenText === '...') {
              $pi = $prevSig($tokens, $i);
              $ni = $nextSig($tokens, $i, $count);
              if ($pi !== null && $ni !== null && $tokens[$pi] === '(' && $tokens[$ni] === ')') {
                  return $path . ': PHP 7.4 incompatibility: first-class callable syntax (...) detected';
              }
          }

          if ($tokenId === $attrId) {
              $attrTokens = [];
              $j = $i + 1;
              while ($j < $count && $tokens[$j] !== ']') {
                  $attrTokens[] = is_array($tokens[$j]) ? $tokens[$j][1] : $tokens[$j];
                  $j++;
              }
              $attrName = trim(implode('', $attrTokens));
              $cleanAttrName = ltrim($attrName, "\\\\");
              if (!in_array($cleanAttrName, ['ReturnTypeWillChange', 'AllowDynamicProperties', 'Override'], true)) {
                  return $path . ': PHP 7.4 incompatibility: T_ATTRIBUTE remains after downgrade: ' . $attrName;
              }
              $i = $j;
              continue;
          }

          if ($tokenId === T_FUNCTION || $tokenId === $fnId) {
              $isArrow = ($tokenId === $fnId);
              while ($i < $count && $tokens[$i] !== '(') {
                  $i++;
              }
              $depth = 1;
              $paramTokens = [];
              $i++;
              while ($i < $count && $depth > 0) {
                  if ($tokens[$i] === '(') $depth++;
                  elseif ($tokens[$i] === ')') $depth--;
                  if ($depth > 0) $paramTokens[] = $tokens[$i];
                  $i++;
              }
              $lastSigParam = null;
              for ($k = count($paramTokens) - 1; $k >= 0; $k--) {
                  $t = $paramTokens[$k];
                  if (is_array($t) && in_array($t[0], [T_WHITESPACE, T_COMMENT, T_DOC_COMMENT], true)) continue;
                  $lastSigParam = is_array($t) ? $t[1] : $t;
                  break;
              }
              if ($lastSigParam === ',') {
                  return $path . ': PHP 7.4 incompatibility: trailing comma detected in parameter list';
              }
              $inDefault = false;
              $nestedDepth = 0;
              $visibilityTokens = [T_PUBLIC, T_PROTECTED, T_PRIVATE];
              if (defined('T_READONLY')) $visibilityTokens[] = constant('T_READONLY');
              foreach ($paramTokens as $pt) {
                  $ptId = is_array($pt) ? $pt[0] : null;
                  $ptText = is_array($pt) ? $pt[1] : $pt;
                  if ($pt === '(' || $pt === '[') {
                      $nestedDepth++;
                  } elseif ($pt === ')' || $pt === ']') {
                      $nestedDepth--;
                  }
                  if ($nestedDepth === 0) {
                      if ($pt === '=') $inDefault = true;
                      elseif ($pt === ',') $inDefault = false;
                  }
                  if ($inDefault && ($ptId === T_NEW || $ptText === 'new')) {
                      return $path . ': PHP 7.4 incompatibility: new in initializer detected in parameter default';
                  }
                  elseif (!$inDefault && $pt === '|') {
                      return $path . ': PHP 7.4 incompatibility: union type parameter detected in function declaration';
                  }
                  if (!$inDefault && ($ptId === T_STRING || (defined('T_STATIC') && $ptId === constant('T_STATIC')))) {
                      $lowerPt = strtolower($ptText);
                      if (in_array($lowerPt, ['mixed', 'never', 'static', 'false', 'true', 'null'], true)) {
                          return $path . ': PHP 7.4 incompatibility: ' . $ptText . ' type detected in parameter list';
                      }
                  }
                  if (!$inDefault && in_array($ptId, $visibilityTokens, true)) {
                      return $path . ': PHP 7.4 incompatibility: constructor property promotion detected in parameter list';
                  }
              }
              for ($pIdx = 0; $pIdx < count($paramTokens); $pIdx++) {
                  $pToken = $paramTokens[$pIdx];
                  $pId = is_array($pToken) ? $pToken[0] : null;
                  $pText = is_array($pToken) ? $pToken[1] : $pToken;
                  if (defined('T_AMPERSAND_NOT_FOLLOWED_BY_VAR_OR_VARARG') && $pId === constant('T_AMPERSAND_NOT_FOLLOWED_BY_VAR_OR_VARARG')) {
                      return $path . ': PHP 7.4 incompatibility: intersection type parameter detected';
                  }
                  if ($pText === '&') {
                      $nextP = $paramTokens[$pIdx + 1] ?? null;
                      $nextId = is_array($nextP) ? $nextP[0] : null;
                      if ($nextId === $ellipsisId) {
                          $afterEllipsis = $paramTokens[$pIdx + 2] ?? null;
                          $afterId = is_array($afterEllipsis) ? $afterEllipsis[0] : null;
                          if ($afterId === T_VARIABLE) continue;
                      }
                      if ($nextId !== T_VARIABLE) {
                          return $path . ': PHP 7.4 incompatibility: intersection type parameter detected';
                      }
                  }
              }
              $returnTokens = [];
              $hasColon = false;
              while ($i < $count && $tokens[$i] !== '{' && $tokens[$i] !== ';' && $tokens[$i] !== $doubleArrowId && (is_array($tokens[$i]) ? $tokens[$i][0] !== $doubleArrowId : true)) {
                  if ($tokens[$i] === ':') {
                      $hasColon = true;
                  } elseif ($hasColon) {
                      $returnTokens[] = $tokens[$i];
                  }
                  $i++;
              }
              if ($hasColon) {
                  foreach ($returnTokens as $rt) {
                      $rtId = is_array($rt) ? $rt[0] : null;
                      $rtText = is_array($rt) ? $rt[1] : $rt;
                      if ($rtText === '|') {
                          return $path . ': PHP 7.4 incompatibility: union return type detected in function declaration';
                      }
                      if ($rtId === T_STRING && in_array(strtolower($rtText), ['mixed', 'never', 'static', 'true', 'false', 'null'], true)) {
                          return $path . ': PHP 7.4 incompatibility: ' . $rtText . ' return type detected in function declaration';
                      }
                      if (defined('T_STATIC') && $rtId === constant('T_STATIC')) {
                          return $path . ': PHP 7.4 incompatibility: static return type detected in function declaration';
                      }
                      if ($rtText === '&' || (defined('T_AMPERSAND_NOT_FOLLOWED_BY_VAR_OR_VARARG') && $rtId === constant('T_AMPERSAND_NOT_FOLLOWED_BY_VAR_OR_VARARG'))) {
                          return $path . ': PHP 7.4 incompatibility: intersection return type detected in function declaration';
                      }
                  }
              }
          }

          if ($tokenId === T_CATCH) {
              $open = $nextSig($tokens, $i, $count);
              if ($open !== null && $tokens[$open] === '(') {
                  $hasVar = false;
                  $j = $open + 1;
                  $depth = 1;
                  while ($j < $count && $depth > 0) {
                      $ct = $tokens[$j];
                      if ($ct === '(') $depth++;
                      elseif ($ct === ')') $depth--;
                      elseif ($depth === 1 && is_array($ct) && $ct[0] === T_VARIABLE) $hasVar = true;
                      $j++;
                  }
                  if (!$hasVar) {
                      return $path . ': PHP 7.4 incompatibility: non-capturing catch detected';
                  }
              }
          }

          if ($tokenId === T_CONST) {
              $n1 = $nextSig($tokens, $i, $count);
              if ($n1 !== null && is_array($tokens[$n1]) && $tokens[$n1][0] === T_STRING) {
                  $n2 = $nextSig($tokens, $n1, $count);
                  if ($n2 !== null && is_array($tokens[$n2]) && $tokens[$n2][0] === T_STRING) {
                      return $path . ': PHP 7.4 incompatibility: typed class constant detected';
                  }
              }
          }

          if ($tokenId === T_STRING) {
              $ni = $nextSig($tokens, $i, $count);
              if ($ni !== null && $tokens[$ni] === ':') {
                  $nni = $nextSig($tokens, $ni, $count);
                  $pi = $prevSig($tokens, $i);
                  $prevTok = $pi !== null ? $tokens[$pi] : null;
                  $isScopeOrTernaryQ = ($prevTok === '?' || (is_array($prevTok) && $prevTok[1] === '?'));
                  if ($nni !== null && $tokens[$nni] !== ':' && (is_array($tokens[$nni]) ? $tokens[$nni][1] !== ':' : true)
                      && ($prevTok === '(' || $prevTok === ',') && !$isScopeOrTernaryQ) {
                      return $path . ': PHP 7.4 incompatibility: named argument detected: ' . $tokenText;
                  }
              }
          }
      }
      return null;
  }

  $batchErrors = [];
  while (($line = fgets(STDIN)) !== false) {
      $fPath = trim($line);
      if ($fPath === '') continue;
      $err = validateSingleFile($fPath, $php8TokenIds, $attrId, $fnId, $ellipsisId, $doubleArrowId, $prevSig, $nextSig);
      if ($err !== null) {
          $batchErrors[] = $err;
      }
  }

  if (!empty($batchErrors)) {
      fwrite(STDERR, implode("\\n", $batchErrors) . "\\n");
      exit(1);
  }
  echo "SYNTAX_OK\\n";
  `;

  const BATCH_SIZE = 50;
  const allErrors = [];

  for (let i = 0; i < phpFiles.length; i += BATCH_SIZE) {
    const chunk = phpFiles.slice(i, i + BATCH_SIZE);
    const child = execFile(
      interpreter.bin,
      ["-d", "memory_limit=256M", "-d", "xdebug.mode=off", "-r", phpValidatorScript],
      { maxBuffer: 10 * 1024 * 1024 }
    );
    let stdoutData = "";
    let stderrData = "";
    child.stdout.on("data", (data) => { stdoutData += data; });
    child.stderr.on("data", (data) => { stderrData += data; });

    child.stdin.write(chunk.join("\n") + "\n");
    child.stdin.end();

    const exitCode = await new Promise((resolve, reject) => {
      child.on("close", resolve);
      child.on("error", reject);
    });

    if (exitCode !== 0 || !stdoutData.includes("SYNTAX_OK")) {
      const errOut = (stderrData || stdoutData).trim();
      if (errOut) {
        allErrors.push(errOut);
      }
    }
  }

  if (allErrors.length > 0) {
    throw new Error(`PHP syntax error in transformed files: ${allErrors.join("\n")}`);
  }

  return {
    interpreter: { bin: interpreter.bin, version: interpreter.version },
    targetPhp,
    enforceTarget: Boolean(enforceTarget),
    targetPhpVerified: interpreter.isExactTarget,
  };
}
