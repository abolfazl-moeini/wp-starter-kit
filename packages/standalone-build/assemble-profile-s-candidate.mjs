#!/usr/bin/env node

/**
 * Plan 3: Profile S Feasibility Prototype Assembler (Complete Mangling Pipeline)
 * 
 * Complies with Plan 3 Specification:
 * - Consumes accepted Profile A candidate ZIP.
 * - Extracts to disposable staging.
 * - Applies file-role allowlist: purges development docs (.md, test configs) while preserving LICENSE/NOTICE.
 * - Applies Plan 3 Transformer across all files (Internal classes mangled, functions mangled, comments stripped).
 * - Validates PHP syntax.
 * - Generates signed release manifest and canonical Profile S ZIP.
 */

import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { cp, lstat, mkdir, readdir, readFile, rm, writeFile, copyFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import { runPlan3EligibilitySpike } from "./run-plan3-eligibility-spike.mjs";
import {
  assertFrameworkClosureMinifiedAssets,
  enrichClosureClassmapFile,
  inlineWpdevClosure,
  minifyAssetsInTree,
} from "./inline-wpdev-closure.mjs";
import { purgeDevelopmentTree, getRsyncExcludeArgs } from "./dev-purge-policy.mjs";
import { validateClassCompleteness } from "./class-completeness-gate.mjs";
import { collectCanonicalFiles, createCanonicalZip, generateArtifactManifest, normalizeStagingTree, readZipEntries, verifyZipAgainstManifest } from "./canonical-artifact-manifest.mjs";
import { verifyProfileSArtifact } from "./verify-profile-s-artifact.mjs";
import { resolveConsumerSource, TARGET_REGISTRY } from "./target-registry.mjs";
import {
  assertDuckTypedModuleLoaders,
  rewriteModuleLoaderRegisterToDuckTyped,
} from "./module-loader-coexistence-gate.mjs";
import {
  assertEligibilityAllowsObfuscation,
  assertProfileSScopingProvable,
  assertRequiredBuildTools,
  assertSymbolMapHasNoCollisions,
  assertTransformerProvenanceDeclared,
  assertZipHasNoSecretIntermediates,
  collectFirstPartyPhpFiles,
  collectToolchainEvidence,
  parseClosedProfileFlags,
  parseTransformerBatchLog,
  requireRectorForProfileS,
  buildTargetPhpEvidence,
  resolveAndValidateTargetPhpInterpreter,
  secureUnlinkSymbolMap,
  validatePhpSyntaxTree,
} from "./profile-s-fail-closed.mjs";
import {
  findCompatibilityDirs,
  deriveAutoExcludeClassmap,
  sanitizeComposerClassmap,
} from "./composer-classmap-isolation.mjs";
import { resolveContentRoot } from "./resolve-content-root.mjs";
import {
  createBuildPlan,
  deriveResolvedProfile,
  deriveTransformPolicy,
  resolveArtifactZipName,
  validateBuildPlan,
} from "./build-plan.mjs";

const execFileAsync = promisify(execFile);
const scriptDir = path.dirname(fileURLToPath(import.meta.url));

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let bit = 0; bit < 8; bit += 1)
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

/**
 * Insert classmap lines after Composer's `array (` or `array(` header.
 * Composer 2 writes a space before the parenthesis in autoload_static.php.
 * The runtime loader reads that static map, not autoload_classmap.php.
 *
 * @param {string} source
 * @param {string} headerLiteral Header without a required space, e.g. `return array(`.
 * @param {string[]} additions
 * @returns {string}
 */
export function spliceComposerArrayHeader(source, headerLiteral, additions) {
  if (typeof source !== "string" || !Array.isArray(additions) || additions.length === 0) {
    return source;
  }
  const escaped = headerLiteral
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace("array\\(", "array\\s*\\(");
  const header = new RegExp(escaped);
  if (!header.test(source)) {
    return source;
  }
  return source.replace(header, (match) => `${match}\n${additions.join("\n")}`);
}

function crc32(data) {
  let value = 0xffffffff;
  for (const byte of data)
    value = CRC_TABLE[(value ^ byte) & 0xff] ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}

async function filesUnder(root) {
  const result = [];
  const EXCLUDED_DIRS = new Set([
    "node_modules",
    ".git",
    ".github",
    ".husky",
    ".idea",
    ".vscode",
    ".cursor",
    "tests",
    "dev",
    "docs",
    "coverage",
    "artifacts",
    "bin",
  ]);

  async function visit(relative) {
    const directory = relative ? path.join(root, relative) : root;
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory() && EXCLUDED_DIRS.has(entry.name)) {
        continue;
      }
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await visit(child);
      else if (entry.isFile()) result.push(child.replace(/\\/g, "/"));
    }
  }
  await visit("");
  return result.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

async function normalizeTreeTimestampsAndPermissions(dir) {
  await normalizeStagingTree(dir);
}

export function parseAssembleCli(argv = process.argv) {
  const positional = [];
  const args = argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--profile") {
      i++;
      continue;
    }
    if (arg.startsWith("--")) continue;
    positional.push(arg);
  }
  const flags = parseClosedProfileFlags(argv);
  const contentRoot = positional[0]
    ? path.resolve(positional[0])
    : resolveContentRoot({ scriptDir });
  const consumer = positional[1];
  if (!consumer) {
    throw new Error(
      "consumer argument is required. Usage: node assemble-profile-s-candidate.mjs <contentRoot> <consumer> [outputDir]",
    );
  }
  const outputDir = path.resolve(positional[2] || path.join(contentRoot, "dist"));
  const pluginsRaw = positional[3];
  const pluginsDirArg = pluginsRaw && pluginsRaw !== "null" && pluginsRaw !== "undefined"
    ? path.resolve(pluginsRaw)
    : null;
  return { contentRoot, consumer, outputDir, pluginsDirArg, ...flags };
}

export async function assembleProfileSCandidate(options = {}) {
  const parsed = options.consumer
    ? {
        contentRoot: options.contentRoot ? path.resolve(options.contentRoot) : resolveContentRoot({ scriptDir }),
        consumer: options.consumer,
        sourceRoot: options.sourceRoot ? path.resolve(options.sourceRoot) : null,
        outputDir: path.resolve(options.outputDir),
        pluginsDirArg: options.pluginsDir || options.pluginsDirArg || null,
        isObfuscate: options.isObfuscate,
        obfuscate: options.obfuscate,
        profile: options.profile,
        inlineFramework: options.inlineFramework,
        spaghetti: options.spaghetti,
        minifyAssets: options.minifyAssets,
        skipZip: options.skipZip,
        targetPhp: options.targetPhp || options.phpTarget,
        emitDistDir: options.emitDistDir ?? true,
        phpBin: options.phpBin,
        enforceTargetPhp: options.enforceTargetPhp,
        functionPrefix: options.functionPrefix,
        frameworkFlatten: options.frameworkFlatten,
        frameworkStrip: options.frameworkStrip,
        frameworkMangle: options.frameworkMangle,
        stripComments: options.stripComments,
      }
    : parseAssembleCli(options.argv || process.argv);
  const {
    contentRoot,
    consumer,
    sourceRoot,
    outputDir,
    pluginsDirArg,
    emitDistDir = true,
  } = parsed;

  if (options.buildPlan) {
    validateBuildPlan(options.buildPlan);
  }

  const buildPlan = options.buildPlan || createBuildPlan({
    consumer,
    profile: parsed.profile,
    isObfuscate: parsed.isObfuscate,
    obfuscate: parsed.obfuscate,
    inlineFramework: parsed.inlineFramework,
    spaghetti: parsed.spaghetti,
    minifyAssets: parsed.minifyAssets,
    skipZip: parsed.skipZip,
    targetPhp: parsed.targetPhp,
    sourceRoot,
    contentRoot,
    pluginsDir: pluginsDirArg,
    frameworkProvider: options.frameworkProvider || parsed.frameworkProvider,
    frameworkFlatten: parsed.frameworkFlatten,
    frameworkStrip: parsed.frameworkStrip,
    frameworkMangle: parsed.frameworkMangle,
    stripComments: parsed.stripComments,
    phpBin: parsed.phpBin,
    enforceTargetPhp: parsed.enforceTargetPhp,
    functionPrefix: options.functionPrefix,
    frozenClasses: options.frozenClasses,
    frozenFunctions: options.frozenFunctions,
    frozenConstants: options.frozenConstants,
    frozenProperties: options.frozenProperties,
    frozenMethods: options.frozenMethods,
    frozenVars: options.frozenVars,
    gettextDomains: options.gettextDomains,
    reflectionCallbacks: options.reflectionCallbacks,
  });

  // A prebuilt plan and individual options must never silently diverge
  // (P1-03): when a caller supplies both, capability/target disagreements
  // are a hard error instead of whichever value happens to be read later.
  // skipZip remains an OR-merge (documented directory-only override).
  if (options.buildPlan) {
    const planOptionChecks = [
      ["inlineFramework", options.inlineFramework, buildPlan.capabilities.inlineFramework],
      ["spaghetti", options.spaghetti, buildPlan.capabilities.spaghetti],
      ["obfuscate", options.obfuscate, buildPlan.capabilities.obfuscate],
      ["frameworkFlatten", options.frameworkFlatten, buildPlan.capabilities.frameworkFlatten],
      ["frameworkStrip", options.frameworkStrip, buildPlan.capabilities.frameworkStrip],
      ["frameworkMangle", options.frameworkMangle, buildPlan.capabilities.frameworkMangle],
      ["stripComments", options.stripComments, buildPlan.capabilities.stripComments],
      ["functionPrefix", options.functionPrefix ?? null, buildPlan.functionPrefix ?? null],
      ["targetPhp", options.targetPhp || options.phpTarget, buildPlan.targetPhp],
      ["phpBin", options.phpBin, buildPlan.phpBin],
      ["enforceTargetPhp", options.enforceTargetPhp, buildPlan.enforceTargetPhp],
    ];
    for (const [field, optionValue, planValue] of planOptionChecks) {
      if (optionValue !== undefined && optionValue !== null && String(optionValue) !== String(planValue)) {
        throw new Error(
          `Conflicting assemble options: '${field}'=${optionValue} disagrees with buildPlan ${field}=${planValue}. ` +
            "Pass either a buildPlan or individual options, not contradictory values for both.",
        );
      }
    }
    // Preservation inputs are execution-contract inputs: a nonempty
    // individual list alongside a prebuilt plan would be silently dropped
    // (createBuildPlan never runs on this path), bypassing the fail-closed
    // nonempty-preservation rejection. Compare against the plan policy.
    const PRESERVATION_OPTION_FIELDS = [
      "frozenClasses",
      "frozenFunctions",
      "frozenConstants",
      "frozenProperties",
      "frozenMethods",
      "frozenVars",
      "gettextDomains",
      "reflectionCallbacks",
    ];
    for (const field of PRESERVATION_OPTION_FIELDS) {
      const optionValue = options[field];
      if (optionValue === undefined || optionValue === null) continue;
      const planValue = buildPlan.preservationPolicy?.[field];
      if (JSON.stringify(optionValue) !== JSON.stringify(planValue)) {
        throw new Error(
          `Conflicting assemble options: '${field}'=${JSON.stringify(optionValue)} disagrees with buildPlan ${field}=${JSON.stringify(planValue)}. ` +
            "Pass either a buildPlan or individual options, not contradictory values for both.",
        );
      }
    }
  }

  const isObfuscate = buildPlan.capabilities.obfuscate;
  // Single shared profile derivation (P1-03): assembler, manifest writer,
  // and validator all consume deriveResolvedProfile over the same tuple.
  const profile = deriveResolvedProfile(buildPlan.capabilities);
  const skipZip = Boolean(buildPlan.skipZip || parsed.skipZip || options.skipZip);
  const signal = options.signal;
  const exec = (file, args, extra = {}) => execFileAsync(file, args, signal ? { ...extra, signal } : extra);
  await assertRequiredBuildTools();

  const enforceTargetPhp = Boolean(
    parsed.enforceTargetPhp ?? options.enforceTargetPhp ?? (process.env.WPDEV_ENFORCE_TARGET_PHP === "1" || process.env.WPDEV_ENFORCE_TARGET_PHP === "true")
  );

  const targetInterpreter = await resolveAndValidateTargetPhpInterpreter({
    targetPhp: buildPlan.targetPhp,
    phpBin: parsed.phpBin || options.phpBin || process.env.WPDEV_PHP_BIN || process.env.WPDEV_PHP74_BIN,
    enforceTarget: enforceTargetPhp,
  });

  // V3-16: never silently claim target-runtime validation we did not actually perform.
  // The PHP syntax gate below runs on `targetInterpreter.bin`. When that interpreter is not
  // the declared target version, the target-compatibility claim is unproven — the gate is
  // only a host-token blacklist. Make that explicit instead of passing silently.
  const targetPhpVerified = targetInterpreter.isExactTarget;
  if (!targetPhpVerified && !enforceTargetPhp) {
    const envHint = `WPDEV_PHP${String(buildPlan.targetPhp).replace(".", "")}_BIN`;
    console.warn(
      `⚠️  Target PHP ${buildPlan.targetPhp} compatibility is UNVERIFIED for '${consumer}': ` +
      `the syntax gate will run on PHP ${targetInterpreter.version} (${targetInterpreter.bin}). ` +
      `Set ${envHint} to a real PHP ${buildPlan.targetPhp} binary, or pass --enforce-target-php to fail closed.`
    );
  }

  const resolvedSource = sourceRoot
    ? {
        sourceDir: sourceRoot,
        deployDir: path.join(outputDir, consumer),
        bootstrapFile: options.bootstrapFile || TARGET_REGISTRY[consumer]?.bootstrapFile || `${consumer}.php`,
        entry: TARGET_REGISTRY[consumer] || { bootstrapFile: options.bootstrapFile || `${consumer}.php` },
      }
    : await resolveConsumerSource({ contentRoot, consumer, pluginsDir: pluginsDirArg });
  const devDir = resolvedSource.sourceDir;

  /**
   * Header-aware bootstrap resolution (production incident fix): the wpdev.json
   * slug may differ from the live plugin folder/entry (e.g. slug 'tamland-lms'
   * vs entry 'tamland-lms-integration.php', with `${slug}.php` present only as
   * a header-less compat shim). Blindly trusting `${consumer}.php` produced a
   * staged artifact whose "entry file" had no plugin header — which the
   * black-box gate correctly rejects. Resolve the entry by its actual header
   * instead, keeping the explicit option/registry value as the first candidate.
   */
  const hasPluginHeader = (filePath) => {
    try {
      return fs.readFileSync(filePath, "utf8").slice(0, 8000).includes("Plugin Name:");
    } catch {
      return false;
    }
  };
  const resolveBootstrapFile = () => {
    const preferred = options.bootstrapFile || resolvedSource.bootstrapFile || null;
    const candidates = [];
    if (preferred) candidates.push(path.resolve(devDir, preferred));
    const sourceFolderName = path.basename(devDir);
    candidates.push(path.join(devDir, `${sourceFolderName}.php`));
    candidates.push(path.join(devDir, `${consumer}.php`));
    for (const candidate of candidates) {
      if (fs.existsSync(candidate) && hasPluginHeader(candidate)) return candidate;
    }
    // Last resort: any root-level PHP file carrying a plugin header.
    try {
      for (const entry of fs.readdirSync(devDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith(".php")) continue;
        const candidate = path.join(devDir, entry.name);
        if (hasPluginHeader(candidate)) return candidate;
      }
    } catch {
      /* fall through to fail-closed error */
    }
    throw new Error(
      `No bootstrap file with a "Plugin Name:" header found in source root '${devDir}' ` +
        `(checked: ${candidates.map((c) => path.basename(c)).join(", ")}). The scaffold bootstrap must carry the plugin header.`
    );
  };
  const bootstrapFile = resolveBootstrapFile();
  // Artifact root identity = the LIVE plugin folder name (WordPress uses the
  // folder for the active_plugins option; zipping under a different root would
  // orphan the site's activation state on deploy). When devDir is *-dev, the live
  // folder name is the slug without '-dev' (e.g. tamland-core).
  const artifactRootName =
    options.deployDirectoryName ||
    resolvedSource.entry?.deployDirectoryName ||
    (consumer && !consumer.endsWith("-dev") ? consumer : null) ||
    (path.basename(devDir).endsWith("-dev")
      ? path.basename(devDir).slice(0, -4)
      : path.basename(devDir));

  const stagingRoot = await (await import("node:fs/promises")).mkdtemp(path.join(os.tmpdir(), `profile-s-${consumer}-`));
  const stagingPlugin = path.join(stagingRoot, artifactRootName);
  await mkdir(stagingPlugin, { recursive: true });

  try {
    console.log(`==> 2. Syncing source into disposable staging: ${stagingPlugin}`);
    const rsyncExcludes = getRsyncExcludeArgs();
    await exec("rsync", [
      "-a",
      ...rsyncExcludes,
      `${devDir}/`,
      `${stagingPlugin}/`
    ]);

    const baselineZip = path.join(stagingRoot, `${consumer}-source-baseline.zip`);
    await createCanonicalZip({
      sourceRoot: stagingPlugin,
      outputZip: baselineZip,
      rootName: artifactRootName,
    });
    const baselineBytes = await readFile(baselineZip);
    const baselineSha = crypto.createHash("sha256").update(baselineBytes).digest("hex");
    console.log("==> Source baseline recorded: " + baselineSha);

    // Capture & normalize authoritative source Composer model before dev purge (R01, R13)
    let sourceComposerModel = null;
    const sourceCompJsonPath = path.join(devDir, "composer.json");
    if (fs.existsSync(sourceCompJsonPath)) {
      try {
        sourceComposerModel = JSON.parse(await readFile(sourceCompJsonPath, "utf8"));
      } catch (err) {
        throw new Error(`Source composer.json is invalid JSON: ${err.message}`);
      }
      if (Array.isArray(sourceComposerModel.autoload?.files)) {
        for (const relFile of sourceComposerModel.autoload.files) {
          const fileInDev = path.join(devDir, relFile);
          if (!fs.existsSync(fileInDev)) {
            throw new Error(
              `Source composer.json declared autoload file '${relFile}' does not exist in source tree`
            );
          }
        }
      }
    }

    // Strauss contract (P2-01): explicitly configured scoping packages
    // must be provably prefixed in the source tree (already-prefixed
    // input) before any staging mutation is published. Profile S has no
    // scoping stage of its own, so an unproven configuration stops here.
    const scopingProof = await assertProfileSScopingProvable({
      composerModel: sourceComposerModel,
      sourceDir: devDir,
      phpBin: targetInterpreter.bin,
    });
    if (scopingProof.checked) {
      console.log(
        `==> Strauss scoping proven for [${scopingProof.packages.join(", ")}] via ${scopingProof.probedSymbols.length} prefixed symbol probe(s)`,
      );
    }

    console.log("==> 3. Purging development documents (.md, dev configs) while preserving LICENSE/NOTICE...");
    await purgeDevelopmentTree(stagingPlugin, consumer);

    // Gate: Verify all production classes from devDir/src exist in stagingPlugin/src.
    // Legacy TARGET_REGISTRY is empty. requiredFqcns live on the registry loaded
    // from the consumer build config and passed in by the pipeline.
    const completenessRegistry = options.registry || TARGET_REGISTRY;
    await validateClassCompleteness({ devDir, stagingPlugin, consumer, registry: completenessRegistry });

    let inlined = { inlinedFiles: 0 };
    if (buildPlan.capabilities.inlineFramework) {
      console.log("==> 3b. Inlining proven WPDev runtime closure & decoupling plugin headers...");
      inlined = await inlineWpdevClosure({
        stagingPlugin,
        consumer,
        contentRoot,
        sourceRoot: devDir,
        wpdevPluginDirOverride: pluginsDirArg ? path.join(pluginsDirArg, "wpdev") : null,
        sourceComposerModel,
        inlineFramework: true,
        frameworkProvider: buildPlan.source.frameworkProvider,
        bootstrapFile,
        consumerNamespace: options.consumerNamespace || buildPlan.source?.consumerNamespace || null,
      });
      if (inlined.inlinedFiles > 0) {
        console.log(`==> Inlined ${inlined.inlinedFiles} WPDev framework files into self-contained staging tree!`);
      }
      for (const warning of inlined.closureClassmapWarnings || []) {
        console.log(`==> closure-classmap warning: ${warning}`);
      }
    } else {
      console.log("==> 3b. Skipping framework inlining (inlineFramework=false)");
    }

    // 3a. Downgrade all PHP files to PHP 7.4 via Rector (fail-closed for Profile S)
    const starterKitRoot = path.resolve(scriptDir, "../..");
    const consumerRector = path.join(devDir, "vendor/bin/rector");
    const starterKitRector = path.join(starterKitRoot, "vendor/bin/rector");
    const candidateRector = fs.existsSync(consumerRector) ? consumerRector : starterKitRector;

    const { rectorBin, rectorConfig } = requireRectorForProfileS({
      rectorBin: candidateRector,
      rectorConfig: path.join(scriptDir, "rector-downgrade-php74.php"),
    });

    console.log("==> 3a. Running Rector PHP 7.4 Downgrade pipeline on staging tree...");
    try {
      await exec("php", [
        "-d",
        "xdebug.mode=off",
        "-d",
        "memory_limit=2G",
        rectorBin,
        "process",
        "-c",
        rectorConfig,
        "--clear-cache",
        "--no-progress-bar",
      ], {
        cwd: starterKitRoot,
        maxBuffer: 50 * 1024 * 1024,
        env: {
          ...process.env,
          RECTOR_TARGET_DIR: stagingPlugin,
        },
      });
      console.log("==> Rector downgrade to PHP 7.4 completed successfully!");
    } catch (err) {
      const details = [err.message, err.stdout, err.stderr].filter(Boolean).join("\n");
      throw new Error(`Rector PHP 7.4 downgrade failed: ${details}`);
    }

    const toolchain = await collectToolchainEvidence({ rectorBin });
    assertTransformerProvenanceDeclared({ toolchain, capabilities: buildPlan.capabilities, consumer });
    console.log(
      `==> Go transformer provenance: ${toolchain.go.available ? `verified (${toolchain.go.version})` : `unavailable (${toolchain.go.reason})`}`
    );
    let dynamicEdges = [];

    const runTransformer = buildPlan.capabilities.obfuscate ||
                           buildPlan.capabilities.spaghetti ||
                           buildPlan.capabilities.inlineFramework;
    if (runTransformer) {
      console.log("==> 4. Running Plan 3 Eligibility & Safety Spike on extracted tree...");
      const eligibility = await runPlan3EligibilitySpike({ rootDir: stagingPlugin });
      dynamicEdges = assertEligibilityAllowsObfuscation(eligibility);
      console.log(`==> Eligibility spike passed (${eligibility.eligibleFiles.length} private units eligible, ${dynamicEdges.length} non-critical dynamic edges recorded)`);

      console.log("==> 5. Applying Plan 3 transformer (flatten/mangle/strip per BuildPlan)...");
      const transformerScript = path.join(scriptDir, "plan3/transformer.php");
      const mapFile = path.join(stagingRoot, "symbol-map.json");
      const seed = `profile-s-${consumer}-seed`;
      // One effective policy (P1-03): every flag below derives from the
      // plan via deriveTransformPolicy and the identical array feeds
      // --dump-map and --batch, so execution cannot diverge from the plan.
      const transformPolicy = deriveTransformPolicy(buildPlan.capabilities);
      const flattenFlag = transformPolicy.flatten ? "--flatten=1" : "--flatten=0";
      const mangleFlag = transformPolicy.mangle ? "--mangle=1" : "--mangle=0";
      const stripFlag = transformPolicy.stripComments ? "--strip-comments=1" : "--strip-comments=0";
      const fwFlattenFlag = transformPolicy.frameworkFlatten ? "--framework-flatten=1" : "--framework-flatten=0";
      const fwStripFlag = transformPolicy.frameworkStrip ? "--framework-strip=1" : "--framework-strip=0";
      const fwMangleFlag = transformPolicy.frameworkMangle ? "--framework-mangle=1" : "--framework-mangle=0";
      // Project-reserved global function prefix (build.config.json ->
      // functionPrefix): frozen cross-artifact contract names. The identical
      // array feeds --dump-map and --batch so execution cannot diverge.
      const planFunctionPrefix = buildPlan.functionPrefix ?? options.functionPrefix ?? parsed.functionPrefix ?? null;
      if (planFunctionPrefix !== null && planFunctionPrefix !== buildPlan.functionPrefix) {
        throw new Error(
          `Conflicting assemble options: 'functionPrefix'=${planFunctionPrefix} disagrees with buildPlan functionPrefix=${buildPlan.functionPrefix}. ` +
            "Pass either a buildPlan or individual options, not contradictory values for both.",
        );
      }
      const functionPrefixArgs = buildPlan.functionPrefix ? [`--function-prefix=${buildPlan.functionPrefix}`] : [];

      await exec("php", [
        "-d",
        "memory_limit=1G",
        transformerScript,
        "--dump-map",
        stagingPlugin,
        mapFile,
        seed,
        flattenFlag,
        mangleFlag,
        stripFlag,
        fwFlattenFlag,
        fwStripFlag,
        fwMangleFlag,
        ...functionPrefixArgs,
      ], {
        maxBuffer: 50 * 1024 * 1024,
      });
      const dumpedMap = JSON.parse(await readFile(mapFile, "utf8"));
      assertSymbolMapHasNoCollisions(dumpedMap, {
        spaghetti: buildPlan.capabilities.spaghetti,
        flattenNamespaces: buildPlan.capabilities.spaghetti,
        retainedNamespaces: dumpedMap.retained_namespaces || dumpedMap.retainedNamespaces,
        buildPlan,
      });

      const mainFile = `${consumer}.php`;
      const expectedPhpFiles = collectFirstPartyPhpFiles(stagingPlugin);
      const { stdout: batchOut } = await exec("php", [
        "-d",
        "memory_limit=1G",
        transformerScript,
        "--batch",
        stagingPlugin,
        mapFile,
        seed,
        mainFile,
        flattenFlag,
        mangleFlag,
        stripFlag,
        fwFlattenFlag,
        fwStripFlag,
        fwMangleFlag,
        ...functionPrefixArgs,
      ], {
        maxBuffer: 50 * 1024 * 1024,
      });
      const manifestLog = parseTransformerBatchLog(batchOut, { expectedFiles: expectedPhpFiles });
      console.log(`==> Transformed ${manifestLog.length} files (flatten=${buildPlan.capabilities.spaghetti} mangle=${buildPlan.capabilities.obfuscate})`);
      if (buildPlan.capabilities.spaghetti || buildPlan.capabilities.inlineFramework) {
        const enrichment = await enrichClosureClassmapFile(
          path.join(stagingPlugin, "src", "FrameworkClosure"),
          dumpedMap.classes || {},
        );
        for (const warning of enrichment.warnings) {
          console.log(`==> closure-classmap enrichment warning: ${warning}`);
        }
        console.log(`==> Enriched closure-classmap.php with ${enrichment.enriched} emitted-symbol entries`);
      }
    } else {
      console.log("==> 4. Skipping AST Transformer (spaghetti=false, obfuscate=false, inlineFramework=false)");
    }

    if (buildPlan.capabilities.spaghetti || buildPlan.capabilities.inlineFramework) {
      const loaderRewrite = rewriteModuleLoaderRegisterToDuckTyped(stagingPlugin);
      assertDuckTypedModuleLoaders(stagingPlugin);
      console.log(
        `==> 5a. ModuleLoader coexistence gate: ${loaderRewrite.scanned} file(s) scanned, ${loaderRewrite.rewritten} register() hint(s) normalized to object`,
      );
    }

    // Do not wrap ->register() in catch-and-boot: duplicate Help Hub / menu
    // pages are created when Module::boot() runs both from boot_all() and
    // from a Throwable fallback. Late modules boot via ModuleLoader::$booted.

    if (buildPlan.assetPolicy.minifyAssets) {
      console.log("==> 5b. Minifying first-party JS and CSS assets...");
      const minResult = await minifyAssetsInTree(stagingPlugin, contentRoot, {
        packageRoot: starterKitRoot,
        overwriteExistingMin: Boolean(buildPlan.assetPolicy.overwriteExistingMin),
      });
      console.log(
        `==> Minified ${minResult.minifiedAssets} first-party JS/CSS assets in staging (${minResult.minSiblingsWritten || 0} .min siblings)!`,
      );
      assertFrameworkClosureMinifiedAssets(stagingPlugin);
    } else {
      console.log("==> 5b. Skipping asset minification (minifyAssets=false)");
    }

    // Phase 3: Dump optimized autoloader classmap so all mangled classes are registered in Composer classmap
    if (fs.existsSync(path.join(stagingPlugin, "vendor"))) {
      const devSourceDir = resolvedSource.sourceDir;

      const stagingCompJson = path.join(stagingPlugin, "composer.json");
      const srcCompJson = devSourceDir ? path.join(devSourceDir, "composer.json") : null;
      let compData = sourceComposerModel
        ? JSON.parse(JSON.stringify(sourceComposerModel))
        : {};
      if (fs.existsSync(stagingCompJson)) {
        const stagingData = JSON.parse(fs.readFileSync(stagingCompJson, "utf8"));
        compData = {
          ...compData,
          ...stagingData,
          autoload: {
            ...(compData.autoload || {}),
            ...(stagingData.autoload || {}),
            files: [
              ...new Set([
                ...(compData.autoload?.files || []),
                ...(stagingData.autoload?.files || []),
              ]),
            ],
            "psr-4": {
              ...(compData.autoload?.["psr-4"] || {}),
              ...(stagingData.autoload?.["psr-4"] || {}),
            },
          },
        };
      } else if (srcCompJson && fs.existsSync(srcCompJson) && !sourceComposerModel) {
        compData = JSON.parse(fs.readFileSync(srcCompJson, "utf8"));
      }

      // Fallback: If autoload files or psr-4 are missing, harvest them from existing vendor/composer in staging
      const vendorComposerDir = path.join(stagingPlugin, "vendor/composer");
      if (fs.existsSync(vendorComposerDir)) {
        if (!compData.autoload?.files || compData.autoload.files.length === 0) {
          const autoFilesPath = path.join(vendorComposerDir, "autoload_files.php");
          if (fs.existsSync(autoFilesPath)) {
            const content = fs.readFileSync(autoFilesPath, "utf8");
            const discoveredFiles = [];
            for (const m of content.matchAll(/\$baseDir\s*\.\s*['"]\/([^'"]+)['"]/g)) {
              discoveredFiles.push(m[1].replace(/\\/g, "/"));
            }
            if (discoveredFiles.length > 0) {
              compData.autoload = compData.autoload || {};
              compData.autoload.files = discoveredFiles;
            }
          }
        }
        if (!compData.autoload?.["psr-4"] || Object.keys(compData.autoload["psr-4"]).length === 0) {
          const autoPsr4Path = path.join(vendorComposerDir, "autoload_psr4.php");
          if (fs.existsSync(autoPsr4Path)) {
            const content = fs.readFileSync(autoPsr4Path, "utf8");
            const discoveredPsr4 = {};
            for (const m of content.matchAll(/['"]([^'"]+)['"]\s*=>\s*array\(\$baseDir\s*\.\s*['"]\/([^'"]*)['"]\)/g)) {
              discoveredPsr4[m[1]] = m[2] ? (m[2].replace(/\\/g, "/") + "/") : "";
            }
            if (Object.keys(discoveredPsr4).length > 0) {
              compData.autoload = compData.autoload || {};
              compData.autoload["psr-4"] = discoveredPsr4;
            }
          }
        }
      }

      const candidateDirs = ["src", "includes", "inc", "classes", "src/FrameworkClosure"].filter(d => fs.existsSync(path.join(stagingPlugin, d)));
      
      // Preserve declared autoload.files in exact order, adding only proven closure entries
      const declaredFiles = Array.isArray(compData.autoload?.files) ? compData.autoload.files : [];
      for (const f of declaredFiles) {
        if (!fs.existsSync(path.join(stagingPlugin, f))) {
          throw new Error(`Declared autoload file '${f}' does not exist in staging tree`);
        }
      }
      const closureFunctions = "src/FrameworkClosure/functions-closure.php";
      const finalAutoloadFiles = declaredFiles.filter(f => f !== closureFunctions);
      if (fs.existsSync(path.join(stagingPlugin, closureFunctions))) {
        finalAutoloadFiles.unshift(closureFunctions);
      }

      // Preserve declared autoload.classmap in exact order, adding candidate directories for mangled symbol dumping
      const declaredClassmap = Array.isArray(compData.autoload?.classmap) ? compData.autoload.classmap : [];
      for (const item of declaredClassmap) {
        if (!fs.existsSync(path.join(stagingPlugin, item))) {
          throw new Error(`Declared autoload classmap path '${item}' does not exist in staging tree`);
        }
      }
      const closureCandidateDirs = candidateDirs.map(d => d.endsWith("/") ? d : d + "/");
      const mergedClassmap = [...new Set([...declaredClassmap, ...(closureCandidateDirs.length > 0 ? closureCandidateDirs : ["./"])])];

      const autoCompatDirs = findCompatibilityDirs(stagingPlugin, candidateDirs);
      const mergedExcludes = deriveAutoExcludeClassmap(
        compData.autoload?.["exclude-from-classmap"],
        autoCompatDirs,
      );

      const tempComp = {
        ...compData,
        name: compData.name || "release/" + consumer,
        autoload: {
          ...(compData.autoload || {}),
          "classmap": mergedClassmap,
          ...(mergedExcludes.length > 0 ? { "exclude-from-classmap": mergedExcludes } : {}),
          "psr-4": compData.autoload?.["psr-4"] || {},
          "files": finalAutoloadFiles
        }
      };
      await writeFile(path.join(stagingPlugin, "composer.json"), JSON.stringify(tempComp, null, 2), "utf8");
      console.log("==> Dumping optimized Composer classmap for mangled symbols...");
      await exec("composer", ["dump-autoload", "--no-dev", "--optimize", "--no-scripts", "--no-plugins"], { cwd: stagingPlugin });

      // Restore composer.json preserving declared classmap and proven closure files
      const restoredCompData = {
        ...compData,
        autoload: {
          ...(compData.autoload || {}),
          ...(declaredClassmap.length > 0 ? { classmap: declaredClassmap } : {}),
          ...(finalAutoloadFiles.length > 0 ? { files: finalAutoloadFiles } : {}),
        }
      };
      await writeFile(path.join(stagingPlugin, "composer.json"), JSON.stringify(restoredCompData, null, 2), "utf8");

      const classmapFile = path.join(stagingPlugin, "vendor/composer/autoload_classmap.php");
      const mapFile = path.join(stagingRoot, "symbol-map.json");
      if (fs.existsSync(classmapFile) && fs.existsSync(mapFile)) {
        let cmap = await readFile(classmapFile, "utf8");
        const symMap = JSON.parse(await readFile(mapFile, "utf8"));
        const consumerEntries = [];

        if (symMap.classes) {
          for (const [fqcn, mangled] of Object.entries(symMap.classes)) {
            if (fqcn.startsWith("\\") || fqcn.includes("\\_c_") || fqcn.includes("\\_fc_")) continue;
            const escMangled = `'${mangled}' => \\$baseDir \\. '([^']+)'`;
            const m = cmap.match(new RegExp(escMangled));
            if (m && m[1]) {
              const rel = m[1];
              if (rel.includes("FrameworkClosure") || rel.includes("functions-closure")) {
                continue;
              }
              const escapedFqcn = fqcn.replace(/\\/g, "\\\\");
              consumerEntries.push({ cls: escapedFqcn, rel });
            }
          }
        }

        let additions = [];
        for (const entry of consumerEntries) {
          if (fs.existsSync(path.join(stagingPlugin, entry.rel.slice(1))) && !cmap.includes(`'${entry.cls}'`)) {
            additions.push(`    '${entry.cls}' => $baseDir . '${entry.rel}',`);
          }
        }
        if (additions.length > 0) {
          cmap = spliceComposerArrayHeader(cmap, "return array(", additions);
          await writeFile(classmapFile, cmap, "utf8");
        }

        const staticFile = path.join(stagingPlugin, "vendor/composer/autoload_static.php");
        if (fs.existsSync(staticFile)) {
          let sContent = await readFile(staticFile, "utf8");
          const staticAdditions = [];
          for (const entry of consumerEntries) {
            if (fs.existsSync(path.join(stagingPlugin, entry.rel.slice(1))) && !sContent.includes(`'${entry.cls}'`)) {
              staticAdditions.push(`        '${entry.cls}' => __DIR__ . '/../..' . '${entry.rel}',`);
            }
          }
          const patchedStatic = spliceComposerArrayHeader(
            sContent,
            "public static $classMap = array(",
            staticAdditions,
          );
          if (patchedStatic !== sContent) {
            await writeFile(staticFile, patchedStatic, "utf8");
          }
        }
      }

      const sanitizeRes = sanitizeComposerClassmap(stagingPlugin, {
        psr4: compData.autoload?.["psr-4"] || {},
        vendorPrefix: options.vendorPrefix || "WpdevVendor",
      });
      if (sanitizeRes.strippedCount > 0) {
        console.log(
          `==> [Composer] Stripped ${sanitizeRes.strippedCount} foreign compatibility class(es) from classmap:`,
          sanitizeRes.stripped.map((s) => s.normalizedClass).join(", "),
        );
      }
    }


    await secureUnlinkSymbolMap(path.join(stagingRoot, "symbol-map.json"));

    // 5c. Uniquify the Composer autoloader bootstrap classes (production
    // incident fix): composer derives ComposerAutoloaderInit<md5> /
    // ComposerStaticInit<md5> from the composer.json content. Co-installed
    // copies of a consumer built from the SAME composer.json therefore declare
    // the SAME global class names, and whichever WordPress loads second fatals
    // with "Cannot declare class ComposerAutoloaderInit…, because the name is
    // already in use" — a fatal that surfaces as an intermittent "Plugin could
    // not be activated" error. Suffix the identifiers per artifact root so
    // every artifact owns a unique autoloader bootstrap.
    const uniquifyComposerAutoloaderInit = () => {
      const vendorComposerDir = path.join(stagingPlugin, "vendor", "composer");
      if (!fs.existsSync(path.join(vendorComposerDir, "autoload_real.php"))) {
        return { filesChanged: 0, suffix: null };
      }
      const suffix = crypto
        .createHash("sha256")
        .update(artifactRootName)
        .digest("hex")
        .slice(0, 12);
      let filesChanged = 0;
      const renameTargets = [
        path.join(vendorComposerDir, "autoload_real.php"),
        path.join(vendorComposerDir, "autoload_static.php"),
        path.join(stagingPlugin, "vendor", "autoload.php"),
      ];
      for (const filePath of renameTargets) {
        if (!fs.existsSync(filePath)) continue;
        const original = fs.readFileSync(filePath, "utf8");
        const renamed = original
          .replace(/\bComposerAutoloaderInit([0-9a-f]{32})\b/g, `ComposerAutoloaderInit$1_${suffix}`)
          .replace(/\bComposerStaticInit([0-9a-f]{32})\b/g, `ComposerStaticInit$1_${suffix}`);
        if (renamed !== original) {
          fs.writeFileSync(filePath, renamed, "utf8");
          filesChanged += 1;
        }
      }
      if (filesChanged > 0) {
        console.log(`==> 5c. Uniquified Composer autoloader init classes (suffix _${suffix}) in ${filesChanged} file(s)`);
      }
      return { filesChanged, suffix };
    };
    uniquifyComposerAutoloaderInit();

    console.log("==> 6. Validating PHP syntax across all transformed files...");
    await validatePhpSyntaxTree(stagingPlugin, {
      phpBin: targetInterpreter.bin,
      targetPhp: buildPlan.targetPhp,
      enforceTarget: enforceTargetPhp,
    });
    console.log(
      targetPhpVerified
        ? `==> PHP syntax check green (verified on target PHP ${buildPlan.targetPhp}).`
        : `==> PHP syntax check green on PHP ${targetInterpreter.version}; target PHP ${buildPlan.targetPhp} was NOT verified (see warning above).`
    );

    const manifestProfile = profile === "s" ? "Profile S" : (profile === "clean" ? "clean" : String(buildPlan.artifactIdentity.capabilityTag));
    console.log(`==> 7. Generating canonical artifact manifest (profile: ${manifestProfile})...`);
    const resolvedProfile = deriveResolvedProfile(buildPlan.capabilities);
    // Exact-target evidence bound into the manifest (P1-05): the artifact
    // records the target it was built for and whether the syntax/runtime
    // gates actually ran on an interpreter of that version. Host-only
    // evidence is explicit, never silently promoted to exact-target proof.
    const targetEvidence = await buildTargetPhpEvidence({
      targetPhp: buildPlan.targetPhp,
      phpBin: targetInterpreter.bin,
      enforceTargetPhp,
    });

    // Embedded serving-runtime build identity (P1-02). The identity is a
    // PHP literal generated BEFORE packaging, derived from the canonical
    // file digest of everything except the identity file itself, plus the
    // consumer slug. It is stable across rebuilds with identical inputs
    // and changes whenever shipped contents change. Deployment probes read
    // it by executing the deployed file in the web SAPI — stale OPcache
    // bytecode reports the previous identity, which is exactly the failure
    // this contract exists to detect. Never hash the ZIP into this file
    // (self-referential) and never derive the probe response from the
    // on-disk manifest alone.
    const preIdentityFiles = (await collectCanonicalFiles(stagingPlugin)).filter(
      (f) => f.path !== "build-identity.php"
    );
    const preIdentityDigest = crypto
      .createHash("sha256")
      .update(preIdentityFiles.map((f) => `${f.path}:${f.sha256}:${f.size}`).join("\n"))
      .digest("hex");
    const runtimeBuildId = `build-${artifactRootName}-${preIdentityDigest.slice(0, 16)}`;
    // NOTE: no comments in the generated file — Profile S strips comments
    // before this file is written, and the artifact verifier would
    // (correctly) reject a post-transform DocBlock as unstripped.
    const buildIdentityPhp = [
      "<?php",
      `$wpdevBuildIdentity = [`,
      `    'build_id' => ${JSON.stringify(runtimeBuildId)},`,
      `    'consumer' => ${JSON.stringify(artifactRootName)},`,
      `    'profile' => ${JSON.stringify(manifestProfile)},`,
      `];`,
      `if (PHP_SAPI !== 'cli'`,
      `    && isset($_SERVER['SCRIPT_FILENAME'])`,
      `    && realpath((string) $_SERVER['SCRIPT_FILENAME']) === __FILE__`,
      `    && isset($_GET['wpdev_build_identity'])`,
      `) {`,
      `    http_response_code(200);`,
      `    header('Content-Type: application/json');`,
      `    echo json_encode($wpdevBuildIdentity + ['ready' => true]);`,
      `    exit;`,
      `}`,
      `return $wpdevBuildIdentity;`,
      "",
    ].join("\n");
    await writeFile(path.join(stagingPlugin, "build-identity.php"), buildIdentityPhp, "utf8");
    console.log(`==> Embedded serving-runtime build identity: ${runtimeBuildId}`);

    const artifactManifest = await generateArtifactManifest({
      rootDir: stagingPlugin,
      consumer: artifactRootName,
      profile: manifestProfile,
      buildId: runtimeBuildId,
      phpTarget: `${buildPlan.targetPhp}+`,
      toolchain: { ...toolchain, targetEvidence },
      transformerProvenance: {
        engine: "php-plan3",
        astTransformer: "plan3/transformer.php",
        go: toolchain.go,
      },
      resolvedProfile,
      obfuscate: isObfuscate,
      spaghetti: Boolean(buildPlan.capabilities.spaghetti),
      dynamicEdges,
      capabilities: buildPlan.capabilities,
      planFingerprint: buildPlan.artifactIdentity.fingerprint,
      capabilityTag: buildPlan.artifactIdentity.capabilityTag,
    });
    console.log(`==> Artifact manifest generated: ${artifactManifest.files.length} production files (digest: ${artifactManifest.manifestDigest})`);

    const stagedCandidateZip = path.join(stagingRoot, `${consumer}-candidate.zip`);
    console.log(`==> 8. Creating canonical staged candidate ZIP at: ${stagedCandidateZip}`);
    await createCanonicalZip({
      sourceRoot: stagingPlugin,
      outputZip: stagedCandidateZip,
      rootName: artifactRootName,
    });

    const zipBytes = await readFile(stagedCandidateZip);
    const zipSha256 = crypto.createHash("sha256").update(zipBytes).digest("hex");
    console.log(`==> Candidate ZIP SHA-256: ${zipSha256}`);
    assertZipHasNoSecretIntermediates(readZipEntries(zipBytes));

    console.log("==> 8b. Verifying packaged ZIP parity against canonical artifact manifest...");
    const zipVerifyReport = await verifyZipAgainstManifest({
      zipPath: stagedCandidateZip,
      consumer: artifactRootName,
      manifest: artifactManifest,
    });
    if (zipVerifyReport.status !== "valid") {
      throw new Error(`Packaged candidate ZIP failed manifest parity verification:\n${JSON.stringify(zipVerifyReport, null, 2)}`);
    }
    console.log("==> ZIP manifest parity verified 100% valid (0 missing, 0 unexpected, 0 modified)!");

    console.log("==> 8c. Running black-box verification probes on staged candidate ZIP...");
    const verifyReport = await verifyProfileSArtifact({
      zipPath: stagedCandidateZip,
      consumer: artifactRootName,
      profile,
      // The verifier derives its expectations from the same plan tuple the
      // transformer executed (P1-03) instead of falling back to profile-name
      // inference, which passed vacuously for non-"s" obfuscating tuples.
      capabilities: buildPlan.capabilities,
      stripComments: buildPlan.capabilities.stripComments,
      inlineFramework: buildPlan.capabilities.inlineFramework,
      obfuscate: buildPlan.capabilities.obfuscate,
      targetPhp: buildPlan.targetPhp,
      phpBin: targetInterpreter.bin,
      requireManifest: true,
    });
    if (verifyReport.status !== "passed" || verifyReport.testsFailed > 0) {
      throw new Error(
        `Packaged candidate ZIP failed black-box verification probes:\n${JSON.stringify(verifyReport, null, 2)}`
      );
    }
    console.log(`==> Black-box verification verified 100% green (${verifyReport.testsPassed} probes passed, 0 failed)!`);

    // Verify external harness preparation on candidate
    console.log("==> 9. Testing external harness preparation gate...");
    const harnessRes = await exec(process.execPath, [
      path.join(scriptDir, "prepare-artifact-phpunit-harness.mjs"),
      contentRoot,
      artifactRootName,
      stagedCandidateZip,
      zipSha256,
    ]);
    const harnessStatus = JSON.parse(harnessRes.stdout).status;
    if (harnessStatus !== "prepared-unexercised") {
      throw new Error(`Harness preparation gate did not report prepared-unexercised (got: ${harnessStatus})`);
    }
    console.log("==> Harness preparation gate verified:", harnessStatus);

    // 10. Fail-closed artifact audit on the STAGED bytes, before any public
    // output is touched. A fatal here must leave the previous published ZIP
    // and directory byte-identical. (Previously this audit ran after the
    // rename, so a rejected candidate replaced the last good release.)
    let artifactAuditStatus = "skipped-diagnostic";
    if (!options.skipArtifactAudit) {
      console.log("==> 10. Running fail-closed artifact audit on staged ZIP...");
      const { auditArtifact } = await import("./verify-release-artifact.mjs");
      const audit = await auditArtifact(stagedCandidateZip, {
        pluginsDir: pluginsDirArg || null,
        phpBin: targetInterpreter.bin,
      });
      if (!audit.passed) {
        const lines = audit.fatals.map((f) => `  [FATAL:${f.check}] ${f.message}`);
        throw new Error(
          `Staged artifact failed release audit (${audit.fatals.length} fatal) — publication refused, previous outputs preserved:\n${lines.join("\n")}`
        );
      }
      for (const w of audit.warnings) {
        console.warn(`==> [AUDIT WARN:${w.check}] ${w.message}`);
      }
      artifactAuditStatus = "passed";
      console.log("==> Artifact audit passed ✅");
    }

    // 11. Publication: ONLY publish to the public output after ALL gates
    // (parity, black-box probes, harness preparation, release audit) pass
    // on the exact staged bytes. Recheck the staged digest immediately
    // before the rename so the published ZIP is the audited ZIP.
    const prePublishBytes = await readFile(stagedCandidateZip);
    const prePublishSha = crypto.createHash("sha256").update(prePublishBytes).digest("hex");
    if (prePublishSha !== zipSha256) {
      throw new Error(`Candidate ZIP hash mismatch before publication (staged: ${zipSha256}, pre-publish: ${prePublishSha})`);
    }

    await mkdir(outputDir, { recursive: true });
    const targetArtifactName = resolveArtifactZipName(buildPlan);
    const outputZip = path.join(outputDir, targetArtifactName);
    if (!skipZip) {
      const tempPublishZip = path.join(outputDir, `.${targetArtifactName}.tmp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
      try {
        await copyFile(stagedCandidateZip, tempPublishZip);
        await fs.promises.rename(tempPublishZip, outputZip);
      } catch (publishErr) {
        await rm(tempPublishZip, { force: true }).catch(() => {});
        throw publishErr;
      }
      console.log(`==> Published verified candidate to: ${outputZip}`);
    } else {
      // No-final-ZIP mode: remove any stale public ZIP only now that the
      // directory candidate has passed every gate.
      if (fs.existsSync(outputZip)) {
        await rm(outputZip, { force: true });
      }
      console.log("==> skipZip: verified candidate ZIP was not published");
    }

    const targetDir = path.join(outputDir, artifactRootName);
    if (emitDistDir) {
      const tempTargetDir = path.join(outputDir, `.${consumer}.dist-tmp-${Date.now()}`);
      const backupTargetDir = path.join(outputDir, `.${consumer}.dist-old-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
      await cp(stagingPlugin, tempTargetDir, { recursive: true });
      let backedUp = false;
      try {
        if (fs.existsSync(targetDir)) {
          await fs.promises.rename(targetDir, backupTargetDir);
          backedUp = true;
        }
        await fs.promises.rename(tempTargetDir, targetDir);
      } catch (swapErr) {
        // Restore the previous directory byte-identically on swap failure.
        if (backedUp && !fs.existsSync(targetDir) && fs.existsSync(backupTargetDir)) {
          await fs.promises.rename(backupTargetDir, targetDir).catch(() => {});
          backedUp = false;
        }
        await rm(tempTargetDir, { recursive: true, force: true }).catch(() => {});
        throw swapErr;
      }
      if (backedUp) {
        await rm(backupTargetDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
      }
    }

    const result = {
      consumer,
      buildId: runtimeBuildId,
      profile: manifestProfile,
      resolvedProfile: profile,
      obfuscate: isObfuscate,
      capabilities: buildPlan.capabilities,
      planFingerprint: buildPlan.artifactIdentity.fingerprint,
      toolchain,
      targetPhp: buildPlan.targetPhp,
      targetEvidence,
      stage: "feasibility-prototype",
      inputProfileAZipSha256: baselineSha,
      sourceBaselineSha256: baselineSha,
      outputProfileSZipPath: skipZip ? null : outputZip,
      outputProfileSZipSha256: zipSha256,
      distRoot: targetDir,
      manifest: artifactManifest,
      manifestDigest: artifactManifest.manifestDigest,
      signing: "not-performed; external trusted signing required",
      verification: {
        status: "passed",
        probesPassed: verifyReport.testsPassed,
        probesFailed: 0,
        harnessStatus,
        artifactAudit: artifactAuditStatus,
        auditedZipSha256: zipSha256,
        runtimeIdentity: {
          buildId: runtimeBuildId,
          file: "build-identity.php",
          probeQuery: "wpdev_build_identity=1",
        },
      },
      status: "experimental-candidate-assembled",
    };
    console.log(JSON.stringify(result, null, 2));
    return result;
  } finally {
    await secureUnlinkSymbolMap(path.join(stagingRoot, "symbol-map.json"));
    if (typeof stagingPlugin === "string") {
      await secureUnlinkSymbolMap(path.join(stagingPlugin, "symbol-map.json"));
    }
    if (process.env.WPDEV_KEEP_STAGING === "1") {
      console.log(`==> Staging retained for inspection: ${stagingRoot}`);
    } else {
      await rm(stagingRoot, { recursive: true, force: true });
    }
  }
}

export async function protectCrossPluginModuleRegistrations(stagingPlugin, consumer) {
  void stagingPlugin;
  void consumer;
  // Intentionally a no-op. Catch-and-boot on ->register() re-runs Module::boot()
  // after boot_all(), so Help Hub (and any page with a portable Registrar)
  // registers admin_menu callbacks twice and duplicates brand-menu items.
  return { protectedCount: 0 };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assembleProfileSCandidate().catch((err) => {
    console.error("Profile S Assembler failed:", err);
    process.exit(1);
  });
}
