#!/usr/bin/env node
/**
 * CLI wrapper for atomic production deployment of standalone plugin ZIPs.
 * Implements the sibling-staging extraction and atomic rename procedure
 * to guarantee zero transient incomplete-tree Fatal errors.
 * 
 * Usage:
 *   node deploy-standalone-plugin.mjs <path-to-zip> [plugin-slug] [options]
 * 
 * Options:
 *   --plugins-dir=<dir>    Target wp-content/plugins directory
 *   --content-root=<dir>   WordPress wp-content root directory
 *   --bootstrap=<file>     Main bootstrap file (default: <plugin-slug>.php)
 *   --keep-backup          Preserve backup directory after success
 *   --health-url=<url>     Web probe endpoint emitting the candidate build
 *                          identity JSON (enables web runtime verification)
 *   --health-token=<tok>   Optional probe credential header (separate from
 *                          candidate identity acceptance)
 *   --runtime-refresh-cmd=<cmd>
 *                          Operator command refreshing the serving pool
 *                          (e.g. docker restart <web>; runs before probe)
 *   --runtime-scope=<name> Verified-scope label recorded in the receipt
 *   --require-runtime-verification
 *                          Fail closed unless web runtime proof is configured
 *   --runtime-mode=<web|filesystem-only>
 *                          Explicit mode override (default: web iff
 *                          --health-url is set, else filesystem-only)
 */

import crypto from "node:crypto";
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { runDirectDeployTransaction } from "./build-all-standalone-plugins.mjs";
import { resolveContentRoot } from "./resolve-content-root.mjs";
import { readEmbeddedManifestFromZip, readZipEntries } from "./canonical-artifact-manifest.mjs";
import { auditArtifact } from "./verify-release-artifact.mjs";
import {
  createCommandRuntimeRefresh,
  createHttpRuntimeProbe,
  fetchRuntimeIdentity,
} from "./runtime-verification.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function parseDeployArgs(argv = process.argv.slice(2)) {
  let zipPath = null;
  let pluginSlug = null;
  const options = {
    pluginsDir: null,
    contentRoot: null,
    bootstrapFile: null,
    preserveBackup: false,
    healthUrl: null,
    healthToken: null,
    skipVerify: false,
    allowUnmanifested: false,
    requireRuntimeVerification: false,
    runtimeMode: null,
    runtimeRefreshCmd: null,
    runtimeScope: null,
    healthTimeoutMs: null,
  };

  for (const arg of argv) {
    if (arg === "--keep-backup") {
      options.preserveBackup = true;
    } else if (arg === "--skip-verify") {
      options.skipVerify = true;
    } else if (arg === "--allow-unmanifested") {
      options.allowUnmanifested = true;
    } else if (arg.startsWith("--plugins-dir=")) {
      const val = arg.slice("--plugins-dir=".length);
      if (!val) throw new Error("Value for --plugins-dir cannot be empty");
      options.pluginsDir = path.resolve(val);
    } else if (arg.startsWith("--content-root=")) {
      const val = arg.slice("--content-root=".length);
      if (!val) throw new Error("Value for --content-root cannot be empty");
      options.contentRoot = path.resolve(val);
    } else if (arg.startsWith("--bootstrap=")) {
      const val = arg.slice("--bootstrap=".length);
      if (!val) throw new Error("Value for --bootstrap cannot be empty");
      if (path.isAbsolute(val) || val.includes("..") || val.includes("\\") || val.includes("\0") || /^[a-zA-Z]:/.test(val)) {
        throw new Error(`Invalid bootstrap path '${val}': must be relative within target root`);
      }
      options.bootstrapFile = val;
    } else if (arg.startsWith("--health-url=")) {
      const val = arg.slice("--health-url=".length).trim();
      if (!val) throw new Error("Value for --health-url cannot be empty");
      options.healthUrl = val;
    } else if (arg.startsWith("--health-token=")) {
      const val = arg.slice("--health-token=".length).trim();
      if (!val) throw new Error("Value for --health-token cannot be empty");
      options.healthToken = val;
    } else if (arg === "--require-runtime-verification") {
      options.requireRuntimeVerification = true;
    } else if (arg.startsWith("--runtime-mode=")) {
      const val = arg.slice("--runtime-mode=".length).trim();
      if (!val) throw new Error("Value for --runtime-mode cannot be empty");
      if (val !== "web" && val !== "filesystem-only") {
        throw new Error(`Invalid --runtime-mode '${val}' (expected 'web' or 'filesystem-only')`);
      }
      options.runtimeMode = val;
    } else if (arg.startsWith("--runtime-refresh-cmd=")) {
      const val = arg.slice("--runtime-refresh-cmd=".length).trim();
      if (!val) throw new Error("Value for --runtime-refresh-cmd cannot be empty");
      options.runtimeRefreshCmd = val;
    } else if (arg.startsWith("--runtime-scope=")) {
      const val = arg.slice("--runtime-scope=".length).trim();
      if (!val) throw new Error("Value for --runtime-scope cannot be empty");
      options.runtimeScope = val;
    } else if (arg.startsWith("--health-timeout-ms=")) {
      const val = Number(arg.slice("--health-timeout-ms=".length).trim());
      if (!Number.isFinite(val) || val <= 0) {
        throw new Error("Value for --health-timeout-ms must be a positive number");
      }
      options.healthTimeoutMs = val;
    } else if (arg.startsWith("--")) {
      throw new Error(`Unknown option '${arg}'`);
    } else {
      if (!zipPath) {
        zipPath = path.resolve(arg);
      } else if (!pluginSlug) {
        const candidate = arg.trim();
        if (!/^[a-z0-9_-]+$/i.test(candidate) || candidate.includes("/") || candidate.includes("\\") || candidate === "." || candidate === "..") {
          throw new Error(`Invalid plugin slug '${candidate}': must be a single safe path segment`);
        }
        pluginSlug = candidate;
      } else {
        throw new Error(`Unexpected extra argument '${arg}'`);
      }
    }
  }

  return { zipPath, pluginSlug, options };
}

/**
 * Liveness + identity check against an operator-configured endpoint.
 *
 * When `expectedBuildId` is supplied (the deployment path always does),
 * acceptance requires the JSON identity emitted by executing candidate
 * code to match — a healthy HTTP 200 from stale bytecode is a failure.
 * Without an expected identity the legacy token-echo behavior applies
 * for standalone diagnostic use only; it proves liveness, never identity.
 */
export async function executeWebRuntimeHealthCheck({
  healthUrl,
  healthToken = null,
  timeoutMs = 5000,
  pluginSlug = null,
  expectedBuildId = null,
  expectedManifestDigest = null,
  fetchImpl = undefined,
}) {
  if (!healthUrl) return { passed: true, reason: "No health URL configured" };
  const identity = await fetchRuntimeIdentity({
    url: healthUrl,
    token: healthToken,
    timeoutMs,
    ...(fetchImpl ? { fetchImpl } : {}),
  });

  if (expectedBuildId) {
    if (identity.buildId !== expectedBuildId) {
      throw new Error(
        `Runtime identity mismatch: serving runtime reports buildId='${identity.buildId}' but expected '${expectedBuildId}'. ` +
          "The web pool is executing stale bytecode or a different artifact than the approved candidate."
      );
    }
    if (expectedManifestDigest && identity.manifestDigest && identity.manifestDigest !== expectedManifestDigest) {
      throw new Error(
        `Runtime manifest digest mismatch: serving runtime reports '${identity.manifestDigest}' but expected '${expectedManifestDigest}'`
      );
    }
    if (identity.ready === false) {
      throw new Error(`Runtime probe reported not ready (buildId=${identity.buildId ?? "unknown"})`);
    }
  } else if (healthToken && !identity.body.includes(healthToken) && !identity.headers.get("x-wpdev-health-token")) {
    throw new Error("Web health check response did not match expected health token");
  }

  return {
    passed: true,
    status: identity.status,
    url: identity.url,
    buildId: identity.buildId,
    manifestDigest: identity.manifestDigest,
    ready: identity.ready,
  };
}

export async function runDeployCli(argv = process.argv.slice(2)) {
  let parsed;
  try {
    parsed = parseDeployArgs(argv);
  } catch (err) {
    console.error(`Error: ${err.message}`);
    return 1;
  }
  const { zipPath, pluginSlug: explicitSlug, options } = parsed;

  if (!zipPath) {
    console.error("Error: Path to plugin ZIP archive is required.");
    console.error("Usage: node deploy-standalone-plugin.mjs <path-to-zip> [plugin-slug] [options]");
    return 1;
  }

  if (!existsSync(zipPath)) {
    console.error(`Error: Plugin ZIP not found at '${zipPath}'`);
    return 1;
  }

  // Infer plugin slug if not explicitly passed
  let pluginSlug = explicitSlug;
  if (!pluginSlug) {
    const baseName = path.basename(zipPath);
    const matched = baseName.match(/^([a-z0-9_-]+?)(?:-profile-[as])?\.zip$/i);
    if (matched) {
      pluginSlug = matched[1];
    } else {
      // Try to read root directory from ZIP
      try {
        const zipBytes = await fs.readFile(zipPath);
        const entries = readZipEntries(zipBytes);
        const firstEntry = entries[0]?.name || "";
        const slashIdx = firstEntry.indexOf("/");
        if (slashIdx > 0) {
          pluginSlug = firstEntry.slice(0, slashIdx);
        }
      } catch {
        // Ignored
      }
    }
  }

  if (!pluginSlug) {
    console.error("Error: Could not determine plugin slug. Please specify it as the second argument.");
    return 1;
  }

  const pluginsDir = options.pluginsDir
    ? path.resolve(options.pluginsDir)
    : options.contentRoot
      ? path.join(path.resolve(options.contentRoot), "plugins")
      : path.join(resolveContentRoot({ scriptDir: __dirname }), "plugins");

  const contentRoot = options.contentRoot
    ? path.resolve(options.contentRoot)
    : options.pluginsDir
      ? path.dirname(path.resolve(options.pluginsDir))
      : resolveContentRoot({ scriptDir: __dirname });

  console.log(`\n🚀 Starting atomic deployment for '${pluginSlug}'...`);
  console.log(`   Archive:      ${zipPath}`);
  console.log(`   Plugins Dir:  ${pluginsDir}`);
  console.log(`   Content Root: ${contentRoot}\n`);

  const startTime = Date.now();

  // Production web delivery cannot be qualified by filesystem evidence:
  // fail before the audit when runtime proof is required but unconfigured.
  if (options.runtimeMode === "web" && !options.healthUrl) {
    console.error(
      "Error: --runtime-mode=web requires --health-url=<url> emitting the candidate build identity. " +
        "Refusing to start a web-mode deploy with no probe endpoint configured."
    );
    return 1;
  }
  if (options.requireRuntimeVerification && !options.healthUrl) {
    console.error(
      "Error: --require-runtime-verification requires --health-url=<url> emitting the candidate build identity. " +
        "Filesystem-only evidence cannot qualify production web delivery."
    );
    return 1;
  }

  // Pin the exact bytes about to be audited; the digest is rechecked after
  // the audit and again inside the transaction before journaling, which
  // binds audit -> journal -> swap to one byte sequence.
  const pinnedZipSha256 = crypto
    .createHash("sha256")
    .update(await fs.readFile(zipPath))
    .digest("hex");

  // Pre-flight artifact audit (fail-closed, SOP §3: a broken artifact must be
  // rejected before it touches the live site — never patched at runtime).
  if (!options.skipVerify) {
    console.log("  [0/4] Auditing artifact (provenance, dev vendor, autoload integrity, coexistence)...");
    const audit = await auditArtifact(zipPath, {
      pluginsDir,
      allowUnmanifested: options.allowUnmanifested,
    });
    if (!audit.passed) {
      console.error("\n❌ Deployment REJECTED by artifact audit:");
      for (const f of audit.fatals) {
        console.error(`   [FATAL:${f.check}] ${f.message}`);
      }
      for (const w of audit.warnings) {
        console.error(`   [WARN:${w.check}] ${w.message}`);
      }
      console.error(
        "\n   Rebuild the artifact through the canonical release pipeline" +
          "\n   (`composer release:dist` / `npm run release`), or re-run with" +
          "\n   --allow-unmanifested / --skip-verify ONLY if you fully accept the risks above."
      );
      return 1;
    }
    for (const w of audit.warnings) {
      console.warn(`   [WARN:${w.check}] ${w.message}`);
    }
    console.log("  [0/4] Artifact audit passed ✅\n");
  } else {
    console.log("  [0/4] Artifact audit SKIPPED (--skip-verify) ⚠️\n");
  }

  const zipBytesAfterAudit = await fs.readFile(zipPath);
  const auditZipSha256 = crypto.createHash("sha256").update(zipBytesAfterAudit).digest("hex");
  if (auditZipSha256 !== pinnedZipSha256) {
    console.error(
      `Error: ZIP changed during audit (pinned ${pinnedZipSha256.slice(0, 12)}… ≠ current ${auditZipSha256.slice(0, 12)}…). Refusing to deploy unpinned bytes.`
    );
    return 1;
  }
  let expectedBuildId = null;
  try {
    expectedBuildId = readEmbeddedManifestFromZip(zipBytesAfterAudit, pluginSlug)?.manifest?.buildId || null;
  } catch {
    expectedBuildId = null;
  }

  const httpProbe = options.healthUrl
    ? createHttpRuntimeProbe({
        healthUrl: options.healthUrl,
        healthToken: options.healthToken,
        timeoutMs: options.healthTimeoutMs || 5000,
      })
    : undefined;
  const runtimeProbe = httpProbe
    ? async (ctx) => {
        console.log(`  [3b/4] Probing serving runtime identity at ${options.healthUrl}...`);
        const evidence = await httpProbe(ctx);
        console.log(`  [3b/4] Serving runtime reports buildId=${evidence.buildId ?? "(none)"}`);
        return evidence;
      }
    : undefined;
  const runtimeRefresh = options.runtimeRefreshCmd
    ? createCommandRuntimeRefresh(options.runtimeRefreshCmd)
    : undefined;

  try {
    const result = await runDirectDeployTransaction({
      zipPath,
      pluginSlug,
      options: {
        ...options,
        contentRoot,
        pluginsDir,
        // Bind audit -> journal -> swap to the pinned bytes, and gate the
        // commit on serving-runtime identity (refresh, then probe) when a
        // health endpoint is configured. A healthy HTTP response alone is
        // never acceptance: the executed candidate must report the
        // expected build identity.
        expectedZipSha256: pinnedZipSha256,
        expectedBuildId,
        runtimeProbe,
        runtimeRefresh,
        runtimeScope: options.runtimeScope || undefined,
        runtimeVerificationMode: options.runtimeMode || (options.healthUrl ? "web" : "filesystem-only"),
        requireRuntimeVerification: options.requireRuntimeVerification,
        runtimeProbeTimeoutMs: options.healthTimeoutMs || undefined,
        onPhaseChange: async (phase) => {
          switch (phase) {
            case "backup_rename_intent":
              console.log("  [1/4] Moving existing plugin to backup...");
              break;
            case "candidate_swap_intent":
              console.log("  [2/4] Swapping staged candidate into target...");
              break;
            case "target_verification_intent":
              console.log("  [3/4] Verifying deployed tree integrity and syntax...");
              break;
            case "target_verified":
              console.log("  [4/4] Verification successful, cleaning up temporary staging...");
              break;
          }
        },
      },
    });

    const elapsed = Date.now() - startTime;
    console.log(`\n✅ Deployment successful in ${elapsed}ms!`);
    console.log(`   Target: ${result.deployedTargetDir}`);
    if (result.runtimeVerification) {
      const rv = result.runtimeVerification;
      console.log(
        `   Runtime: ${rv.status} (scope=${rv.scope}, buildId=${rv.buildId || "n/a"}${rv.verifiedAt ? `, verifiedAt=${rv.verifiedAt}` : ""})`
      );
      if (rv.status === "filesystem-only") {
        console.log("   ⚠️ Filesystem-only evidence: serving runtime was NOT proven. Do not treat as production web qualification.");
      }
    }
    if (result.backupDir) {
      console.log(`   Backup preserved: ${result.backupDir}`);
    }
    return 0;
  } catch (err) {
    const elapsed = Date.now() - startTime;
    console.error(`\n❌ Deployment FAILED after ${elapsed}ms: ${err.message}`);
    if (err.runtimeRecovery) {
      console.error(
        `   Runtime recovery: ${err.runtimeRecovery.status}` +
          (err.runtimeRecovery.previousBuildId ? ` (previous buildId=${err.runtimeRecovery.previousBuildId})` : "") +
          (err.runtimeRecovery.error ? ` — ${err.runtimeRecovery.error}` : "")
      );
    }
    if (err.rollbackError) {
      console.error("   EMERGENCY: Rollback failed. Target state is unverified and backup is preserved.");
    } else {
      console.error("   Target plugin directory was protected or restored to previous backup.");
    }
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runDeployCli().then((code) => {
    process.exit(code);
  });
}
