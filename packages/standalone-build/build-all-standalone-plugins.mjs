#!/usr/bin/env node

/**
 * Unified Central Build & Test Pipeline for Standalone Obfuscated Plugins
 * 
 * Usage:
 *   node tools/build-all-standalone-plugins.mjs [--deploy] [--test] [--changed] [--force] [--suite=<name>]
 */

import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { copyFile, rm, readFile, rename, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import {
  isValidConsumerName,
  CACHE_SCHEMA_VERSION,
  DEPLOY_JOURNAL_SCHEMA_VERSION,
  computeAllFingerprintsParallel,
  computeArtifactTestCoverage,
  computeTestDependencyFingerprint,
  createDeployReceiptRecord,
  createTargetCacheRecord,
  createTestEvidenceRecord,
  deriveJournalPaths,
  loadBuildCacheRecord,
  loadDeployJournalRecord,
  loadDeployReceiptRecord,
  planDependencyGraphBuild,
  recoverInterruptedDeployment,
  validateCachedTargetArtifact,
  validateDeployJournalSchema,
  validateDeployReceiptRecord,
  validateJournalTransition,
  validateTestEvidenceRecord,
  writeAtomicCacheFile,
  TransactionJournalManager,
  fsyncDir,
  TEST_SPEC_MAP,
  REQUIRED_ARTIFACT_TESTS,
} from "./build-cache-engine.mjs";

import {
  collectComposerAutoloadFileTargets,
  readEmbeddedManifestFromZip,
  readZipEntries,
  verifyArtifactManifest,
} from "./canonical-artifact-manifest.mjs";

import {
  resolveImpactedTests,
  TEST_DEPENDENCY_GRAPH,
} from "./test-impact-map.mjs";

import { BuildDag } from "./build-dag-runner.mjs";
import { TARGET_REGISTRY, listStandaloneConsumers, loadTargetRegistry } from "./target-registry.mjs";
import { resolveContentRoot } from "./resolve-content-root.mjs";
import { buildTargetPhpEvidence, parseClosedProfileFlags } from "./profile-s-fail-closed.mjs";
import { assembleProfileSCandidate } from "./assemble-profile-s-candidate.mjs";
import { createBuildPlan, deriveResolvedProfile, resolveArtifactZipName, resolveReleaseProfile } from "./build-plan.mjs";
import {
  assertApprovedDeployDigest,
  createCommandRuntimeRefresh,
  createHttpRuntimeProbe,
  extractDeployIdentityFromZip,
  readEmbeddedBuildIdFromDir,
  resolveRuntimeVerificationConfig,
  verifyDeployedRuntime,
} from "./runtime-verification.mjs";

const execFileAsync = promisify(execFile);
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
function getContentRoot() {
  try {
    return resolveContentRoot({ scriptDir });
  } catch (err) {
    // node --test imports this module from the package directory.
    // Release CLI invocations must not silently build the wrong tree.
    if (process.env.NODE_TEST_CONTEXT) {
      return process.cwd();
    }
    throw err;
  }
}

let cachedContentRoot;
function defaultContentRoot() {
  if (cachedContentRoot === undefined) {
    cachedContentRoot = getContentRoot();
  }
  return cachedContentRoot;
}

export const MAX_JOBS_LIMIT = Math.max(1, Math.min(8, os.cpus().length || 4));

export class BoundedTailBuffer {
  constructor(maxBytes = 64 * 1024) {
    this.maxBytes = maxBytes;
    this.chunks = [];
    this.currentBytes = 0;
    this.totalBytes = 0;
    this.truncated = false;
    this.bytesDropped = 0;
    this.boundaryAdjustedBytes = 0;
  }

  push(chunk) {
    if (!chunk) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.totalBytes += buf.length;
    this.chunks.push(buf);
    this.currentBytes += buf.length;

    while (this.currentBytes > this.maxBytes && this.chunks.length > 0) {
      this.truncated = true;
      const first = this.chunks[0];
      if (this.currentBytes - first.length >= this.maxBytes) {
        this.currentBytes -= first.length;
        this.bytesDropped += first.length;
        this.chunks.shift();
      } else {
        const excess = this.currentBytes - this.maxBytes;
        this.chunks[0] = first.subarray(excess);
        this.currentBytes -= excess;
        this.bytesDropped += excess;
        break;
      }
    }
  }

  toBuffer() {
    if (this.chunks.length === 0) return Buffer.alloc(0);
    if (this.chunks.length === 1) return this.chunks[0];
    return Buffer.concat(this.chunks);
  }

  toString() {
    const rawBuf = this.toBuffer();
    if (rawBuf.length === 0) return "";

    let start = 0;
    // Discard any split UTF-8 continuation bytes at the beginning of the truncated window
    if (this.truncated) {
      while (start < rawBuf.length && (rawBuf[start] & 0xC0) === 0x80) {
        start++;
      }
    }

    let end = rawBuf.length;
    // Trim incomplete trailing multi-byte UTF-8 sequence at the end of the window
    for (let i = 1; i <= 4 && end - i >= start; i++) {
      const b = rawBuf[end - i];
      if ((b & 0x80) === 0) {
        break;
      }
      if ((b & 0xE0) === 0xC0) {
        if (i < 2) end = end - i;
        break;
      }
      if ((b & 0xF0) === 0xE0) {
        if (i < 3) end = end - i;
        break;
      }
      if ((b & 0xF8) === 0xF0) {
        if (i < 4) end = end - i;
        break;
      }
    }

    if (start >= end) return "";
    this.boundaryAdjustedBytes = start + (rawBuf.length - end);
    return rawBuf.subarray(start, end).toString("utf8");
  }

  getMetadata() {
    const tailStr = this.toString();
    return {
      totalBytes: this.totalBytes,
      bufferedBytes: this.currentBytes,
      truncated: this.truncated,
      bytesDropped: this.bytesDropped,
      boundaryAdjustedBytes: this.boundaryAdjustedBytes,
      tail: tailStr,
    };
  }
}

export async function runSelectedNodeTests({
  testFiles = [],
  jobsLimit = 4,
  signal = null,
  executor = null,
  cwd = null,
  scriptDir: customScriptDir = scriptDir,
} = {}) {
  const resolvedCwd = cwd || customScriptDir;
  if (!Array.isArray(testFiles)) {
    throw new Error("runSelectedNodeTests: testFiles must be an array");
  }
  if (testFiles.length === 0) {
    return {
      selected: 0,
      concurrency: 1,
      durationMs: 0,
      stdout: "",
      stderr: "",
      stdoutTail: "",
      stderrTail: "",
      stdoutTotalBytes: 0,
      stderrTotalBytes: 0,
      stdoutTruncated: false,
      stderrTruncated: false,
    };
  }

  if (typeof jobsLimit !== "number" || !Number.isInteger(jobsLimit) || jobsLimit < 1 || jobsLimit > MAX_JOBS_LIMIT) {
    throw new Error(`runSelectedNodeTests: invalid jobsLimit '${jobsLimit}' (must be positive integer between 1 and ${MAX_JOBS_LIMIT})`);
  }
  const numericJobs = jobsLimit;

  const testsDir = path.join(customScriptDir, "tests");
  const seenLower = new Set();
  const fullPaths = [];

  for (const rawName of testFiles) {
    if (typeof rawName !== "string" || !rawName.trim()) {
      throw new Error(`runSelectedNodeTests: invalid test file entry: ${JSON.stringify(rawName)}`);
    }
    const cleanName = rawName.trim();
    if (cleanName.includes("..") || cleanName.includes("/") || cleanName.includes("\\")) {
      throw new Error(`runSelectedNodeTests: invalid test file path (must be basename in tests directory): '${cleanName}'`);
    }
    if (!cleanName.endsWith(".test.mjs")) {
      throw new Error(`runSelectedNodeTests: test file must have .test.mjs extension: '${cleanName}'`);
    }

    const lower = cleanName.toLowerCase();
    if (seenLower.has(lower)) {
      throw new Error(`runSelectedNodeTests: duplicate or case-colliding test file detected: '${cleanName}'`);
    }
    seenLower.add(lower);

    const fullPath = path.join(testsDir, cleanName);
    if (!fs.existsSync(fullPath)) {
      throw new Error(`runSelectedNodeTests: test file does not exist: '${fullPath}'`);
    }
    const st = await fs.promises.lstat(fullPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`runSelectedNodeTests: test file must be a regular file, not a symlink: '${fullPath}'`);
    }
    fullPaths.push(fullPath);
  }

  const testArgs = ["--test", `--test-concurrency=${numericJobs}`, ...fullPaths];

  const startTime = Date.now();
  if (executor) {
    const execOptions = { cwd: resolvedCwd };
    if (signal) execOptions.signal = signal;
    const testRes = await executor(process.execPath, testArgs, execOptions);
    const durationMs = Date.now() - startTime;

    const outBuf = new BoundedTailBuffer(64 * 1024);
    if (testRes.stdout) outBuf.push(testRes.stdout);
    const outMeta = outBuf.getMetadata();

    const errBuf = new BoundedTailBuffer(64 * 1024);
    if (testRes.stderr) errBuf.push(testRes.stderr);
    const errMeta = errBuf.getMetadata();

    return {
      selected: testFiles.length,
      concurrency: numericJobs,
      stdout: outMeta.tail,
      stderr: errMeta.tail,
      stdoutTail: outMeta.tail,
      stderrTail: errMeta.tail,
      stdoutTotalBytes: outMeta.totalBytes,
      stderrTotalBytes: errMeta.totalBytes,
      stdoutTruncated: outMeta.truncated,
      stderrTruncated: errMeta.truncated,
      durationMs,
    };
  }

  const MAX_CAPTURE_BYTES = 64 * 1024;
  const stdoutBuf = new BoundedTailBuffer(MAX_CAPTURE_BYTES);
  const stderrBuf = new BoundedTailBuffer(MAX_CAPTURE_BYTES);

  return new Promise((resolve, reject) => {
    let settled = false;
    const finalize = (err, val) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(val);
    };

    const spawnOpts = {
      cwd: resolvedCwd,
      stdio: ["ignore", "pipe", "pipe"],
    };
    if (signal) spawnOpts.signal = signal;
    const child = spawn(process.execPath, testArgs, spawnOpts);

    const fullTestLog = fs.createWriteStream("/tmp/node-test-full.log", { flags: "w" });
    child.stdout.on("data", (chunk) => {
      stdoutBuf.push(chunk);
      try { fullTestLog.write(chunk); } catch {}
    });

    child.stderr.on("data", (chunk) => {
      stderrBuf.push(chunk);
      try { fullTestLog.write(chunk); } catch {}
    });

    child.on("error", (err) => {
      try { fullTestLog.end(); } catch {}
      finalize(err);
    });

    child.on("close", (code) => {
      try { fullTestLog.end(); } catch {}
      const durationMs = Date.now() - startTime;
      const outMeta = stdoutBuf.getMetadata();
      const errMeta = stderrBuf.getMetadata();

      let outStr = outMeta.tail;
      if (outMeta.truncated) {
        outStr = `[... truncated ${outMeta.totalBytes - outMeta.bufferedBytes} bytes ...]\n` + outStr;
      }
      let errStr = errMeta.tail;
      if (errMeta.truncated) {
        errStr = `[... truncated ${errMeta.totalBytes - errMeta.bufferedBytes} bytes ...]\n` + errStr;
      }

      if (code !== 0) {
        const err = new Error(`Node tests failed with exit code ${code}\n${errStr}\n${outStr}`);
        err.code = code;
        err.stdout = outStr;
        err.stderr = errStr;
        err.stdoutTail = outMeta.tail;
        err.stderrTail = errMeta.tail;
        err.stdoutTotalBytes = outMeta.totalBytes;
        err.stderrTotalBytes = errMeta.totalBytes;
        err.stdoutTruncated = outMeta.truncated;
        err.stderrTruncated = errMeta.truncated;
        return finalize(err);
      }
      finalize(null, {
        selected: testFiles.length,
        concurrency: numericJobs,
        stdout: outStr,
        stderr: errStr,
        stdoutTail: outMeta.tail,
        stderrTail: errMeta.tail,
        stdoutTotalBytes: outMeta.totalBytes,
        stderrTotalBytes: errMeta.totalBytes,
        stdoutTruncated: outMeta.truncated,
        stderrTruncated: errMeta.truncated,
        durationMs,
      });
    });
  });
}

export function canonicalizePath(targetPath) {
  if (!targetPath) return targetPath;
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    const segments = [];
    let curr = resolved;
    while (curr !== path.dirname(curr)) {
      if (fs.existsSync(curr)) {
        try {
          const realParent = fs.realpathSync(curr);
          return path.join(realParent, ...segments);
        } catch {
          break;
        }
      }
      segments.unshift(path.basename(curr));
      curr = path.dirname(curr);
    }
    return resolved;
  }
}

export async function acquireInterProcessLock({
  lockFile,
  resourceName = path.basename(lockFile),
  signal = null,
  timeoutMs = 0,
  pollIntervalMs = 50,
}) {
  const canonDir = canonicalizePath(path.dirname(lockFile));
  const canonLockFile = path.join(canonDir, path.basename(lockFile));
  await fs.promises.mkdir(canonDir, { recursive: true });

  const lockToken = crypto.randomUUID();
  const lockPayload = JSON.stringify({
    pid: process.pid,
    host: os.hostname(),
    token: lockToken,
    time: Date.now(),
  });

  const startTime = Date.now();

  while (true) {
    if (signal?.aborted) {
      throw new Error(`Lock acquisition aborted for ${resourceName}`);
    }

    try {
      const handle = await fs.promises.open(canonLockFile, "wx");
      await handle.writeFile(lockPayload, "utf8");
      await handle.close();

      let released = false;
      return {
        lockFile: canonLockFile,
        token: lockToken,
        release: async () => {
          if (released) return;
          released = true;
          try {
            const cur = JSON.parse(await fs.promises.readFile(canonLockFile, "utf8"));
            if (cur.token === lockToken) {
              await fs.promises.rm(canonLockFile, { force: true });
            }
          } catch {
            // Never remove a lock whose ownership can no longer be proven
          }
        },
      };
    } catch (err) {
      if (err.code !== "EEXIST") {
        throw err;
      }

      let reclaim = false;
      try {
        const lockData = JSON.parse(await fs.promises.readFile(canonLockFile, "utf8"));
        if (!Number.isSafeInteger(lockData.pid) || typeof lockData.host !== "string") {
          throw new Error("deployment lock has invalid ownership metadata");
        }
        if (lockData.host === os.hostname()) {
          try {
            process.kill(lockData.pid, 0);
          } catch (killErr) {
            if (killErr.code === "ESRCH") {
              reclaim = true;
            }
          }
        }
      } catch (lockError) {
        throw new Error(`Deployment lock for ${resourceName} cannot be safely validated: ${lockError.message}`);
      }

      if (reclaim) {
        const reclaimPath = `${canonLockFile}.reclaim-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        try {
          await fs.promises.rename(canonLockFile, reclaimPath);
          await fs.promises.rm(reclaimPath, { force: true }).catch(() => {});
          continue;
        } catch {
          // Reclaim race lost to another concurrent process
        }
      }

      if (timeoutMs > 0 && Date.now() - startTime < timeoutMs) {
        await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
        continue;
      }

      throw new Error(`Deployment lock active for ${resourceName} (concurrent deploy detected)`);
    }
  }
}

export async function atomicDeployPlugin(profileSZip, pluginName, options = {}) {
  if (typeof pluginName !== "string" || !/^[a-z0-9_-]+$/i.test(pluginName) || pluginName.includes("/") || pluginName.includes("\\") || pluginName === "." || pluginName === "..") {
    throw new Error(`Invalid plugin slug '${pluginName}': must be a single safe path segment`);
  }
  if (options.stagingToken && (options.stagingToken.includes("/") || options.stagingToken.includes("\\") || options.stagingToken.includes("..") || options.stagingToken === "." || options.stagingToken.trim() === "")) {
    throw new Error(`Invalid staging token '${options.stagingToken}': must not escape plugins directory`);
  }
  if (options.backupToken && (options.backupToken.includes("/") || options.backupToken.includes("\\") || options.backupToken.includes("..") || options.backupToken === "." || options.backupToken.trim() === "")) {
    throw new Error(`Invalid backup token '${options.backupToken}': must not escape plugins directory`);
  }
  if (options.bootstrapFile && (path.isAbsolute(options.bootstrapFile) || options.bootstrapFile.includes("..") || options.bootstrapFile.includes("\\") || options.bootstrapFile.includes("\0") || /^[a-zA-Z]:/.test(options.bootstrapFile))) {
    throw new Error(`Invalid bootstrap path '${options.bootstrapFile}': must be relative within target root`);
  }

  // Serving-runtime verification contract (P1-02): resolve before any disk
  // mutation so a misconfigured production deploy fails closed up front.
  // Disk evidence alone never qualifies web delivery; see
  // runtime-verification.mjs.
  const runtimeConfig = resolveRuntimeVerificationConfig(options);

  const resolvedContentRoot = canonicalizePath(
    options.contentRoot
      ? path.resolve(options.contentRoot)
      : options.pluginsDir
        ? path.dirname(path.resolve(options.pluginsDir))
        : defaultContentRoot()
  );
  const resolvedPluginsDir = canonicalizePath(
    options.pluginsDir
      ? path.resolve(options.pluginsDir)
      : path.join(resolvedContentRoot, "plugins")
  );
  const targetDir = path.join(resolvedPluginsDir, pluginName);
  const tempExtractDir = path.join(
    resolvedPluginsDir,
    options.stagingToken || `.${pluginName}.staging-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  );
  const backupDir = path.join(
    resolvedPluginsDir,
    options.backupToken || `.${pluginName}.backup-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  );

  let deployLock = null;
  if (!options.skipPluginLock && !options.parentLockToken) {
    const lockFile = path.join(resolvedPluginsDir, `.${pluginName}.deploy.lock`);
    deployLock = await acquireInterProcessLock({
      lockFile,
      resourceName: pluginName,
      signal: options.signal,
    });
  }

  let swapDone = false;
  let backupExists = false;
  let txPhase = "staged";

  try {
    if (fs.existsSync(targetDir)) {
      await assertDeployTargetSafe(targetDir);
    }

    // 2. Preflight binary check on ZIP
    const zipStat = await fs.promises.lstat(profileSZip);
    if (zipStat.isSymbolicLink() || !zipStat.isFile()) {
      throw new Error(`Deploy input '${profileSZip}' must be a regular file, not a symlink or directory`);
    }

    const zipBytes = await fs.promises.readFile(profileSZip);
    const computedZipSha = crypto.createHash("sha256").update(zipBytes).digest("hex");
    if (options.expectedZipSha && computedZipSha !== options.expectedZipSha) {
      throw new Error(`Deploy input ZIP digest mismatch (expected ${options.expectedZipSha}, got ${computedZipSha})`);
    }
    const entries = readZipEntries(zipBytes);

    // 3. Strict single root requirement
    const expectedPrefix = `${pluginName}/`;
    for (const entry of entries) {
      if (entry.name !== pluginName && entry.name !== expectedPrefix && !entry.name.startsWith(expectedPrefix)) {
        throw new Error(`ZIP entry '${entry.name}' does not reside in single root '${pluginName}/'`);
      }
    }

    await fs.promises.mkdir(tempExtractDir, { recursive: true });
    const snapshotZipPath = path.join(tempExtractDir, `.snapshot-${Date.now()}.zip`);
    await fs.promises.writeFile(snapshotZipPath, zipBytes, { flag: "wx", mode: 0o400 });

    if (typeof options.onPreflightComplete === "function") {
      await options.onPreflightComplete();
    }

    try {
      await execFileAsync("unzip", ["-q", snapshotZipPath, "-d", tempExtractDir], {
        cwd: resolvedContentRoot,
        signal: options.signal,
      });
    } finally {
      await fs.promises.rm(snapshotZipPath, { force: true }).catch(() => {});
    }

    const extractedPluginDir = path.join(tempExtractDir, pluginName);
    if (!fs.existsSync(extractedPluginDir)) {
      throw new Error(`Expected root directory '${pluginName}' missing from extracted ZIP`);
    }

    // 4. Manifest integrity check on candidate
    const verifyReport = await verifyArtifactManifest({ rootDir: extractedPluginDir, consumer: pluginName });
    if (verifyReport.status !== "valid") {
      throw new Error(`Atomic deploy aborted: extracted candidate failed integrity check (${verifyReport.status})`);
    }

    // Approved serving-runtime identity: the candidate manifest's buildId,
    // cross-checked against any caller-pinned value. Accepting a pin without
    // comparing it to the extracted manifest would let the pool "verify" the
    // old serving build against newly installed bytes (identity mismatch).
    let manifestBuildId = null;
    try {
      const candidateManifest = JSON.parse(
        await fs.promises.readFile(path.join(extractedPluginDir, "artifact-manifest.json"), "utf8")
      );
      manifestBuildId = candidateManifest.buildId || null;
    } catch {
      manifestBuildId = null;
    }
    if (options.expectedBuildId && manifestBuildId && options.expectedBuildId !== manifestBuildId) {
      throw new Error(
        `Candidate build identity mismatch: caller pinned '${options.expectedBuildId}' but the artifact manifest embeds '${manifestBuildId}'`
      );
    }
    if (options.expectedBuildId && !manifestBuildId) {
      throw new Error(
        `Candidate carries no build identity in its artifact manifest; caller-pinned identity '${options.expectedBuildId}' cannot be bound to the deployed bytes`
      );
    }
    const candidateBuildId = manifestBuildId || options.expectedBuildId || null;

    // Web-mode verification proves the serving pool executes THIS candidate.
    // Without an identity there is nothing to prove against: refuse before
    // the swap instead of forcing a rollback after an outage window.
    if (runtimeConfig.mode === "web" && !candidateBuildId) {
      throw new Error(
        "Runtime verification (web mode) requires a candidate build identity, but this artifact has none. " +
          "Rebuild with the current assembler (build-identity.php) or use explicit filesystem-only mode for local/fixture deploys."
      );
    }

    // Pre-swap PHP syntax validation on candidate bootstrap
    // Phase 2: registry injected via options (config-driven); legacy frozen TARGET_REGISTRY is the fallback.
    const targetMeta = options.registry?.[pluginName] || TARGET_REGISTRY[pluginName];
    const bootstrapRelPath = options.bootstrapFile || targetMeta?.bootstrapFile || `${pluginName}.php`;
    const candidateBootstrap = path.join(extractedPluginDir, bootstrapRelPath);
    if (!fs.existsSync(candidateBootstrap)) {
      throw new Error(`Atomic deploy aborted: candidate bootstrap '${bootstrapRelPath}' is missing`);
    }
    const candidateBootstrapStat = await fs.promises.lstat(candidateBootstrap);
    if (candidateBootstrapStat.isSymbolicLink() || !candidateBootstrapStat.isFile() || candidateBootstrapStat.size === 0) {
      throw new Error(`Atomic deploy aborted: candidate bootstrap '${bootstrapRelPath}' is empty or not a regular file`);
    }
    await execFileAsync("php", ["-l", candidateBootstrap], {
      cwd: extractedPluginDir,
      signal: options.signal,
    });

    // Mandatory Framework Closure preflight: registered framework consumers, or
    // any candidate that already has a FrameworkClosure tree, must ship the file.
    const candidateClosure = path.join(extractedPluginDir, "src/FrameworkClosure/functions-closure.php");
    const candidateClosureDir = path.join(extractedPluginDir, "src/FrameworkClosure");
    const requiresFrameworkClosure = Boolean(targetMeta?.sharedFramework) || fs.existsSync(candidateClosureDir);
    if (requiresFrameworkClosure) {
      if (!fs.existsSync(candidateClosure)) {
        throw new Error("Atomic deploy aborted: candidate FrameworkClosure/functions-closure.php is missing");
      }
      const closureStat = await fs.promises.lstat(candidateClosure);
      if (closureStat.isSymbolicLink() || !closureStat.isFile() || closureStat.size === 0) {
        throw new Error("Atomic deploy aborted: candidate FrameworkClosure/functions-closure.php is empty or not a regular file");
      }
      await execFileAsync("php", ["-l", candidateClosure], {
        cwd: extractedPluginDir,
        signal: options.signal,
      });
    }

    // Mandatory Composer Autoloader targets preflight verification
    const candidateVendorAutoload = path.join(extractedPluginDir, "vendor/autoload.php");
    if (fs.existsSync(candidateVendorAutoload)) {
      const vendorStat = await fs.promises.lstat(candidateVendorAutoload);
      if (vendorStat.isSymbolicLink() || !vendorStat.isFile() || vendorStat.size === 0) {
        throw new Error("Atomic deploy aborted: vendor/autoload.php is empty or not a regular file");
      }
      const candidateAutoloadReal = path.join(extractedPluginDir, "vendor/composer/autoload_real.php");
      if (!fs.existsSync(candidateAutoloadReal)) {
        throw new Error("Atomic deploy aborted: vendor/composer/autoload_real.php is missing");
      }
      const realStat = await fs.promises.lstat(candidateAutoloadReal);
      if (realStat.isSymbolicLink() || !realStat.isFile() || realStat.size === 0) {
        throw new Error("Atomic deploy aborted: vendor/composer/autoload_real.php is empty or not a regular file");
      }
      await execFileAsync("php", ["-l", candidateVendorAutoload], {
        cwd: extractedPluginDir,
        signal: options.signal,
      });
      await execFileAsync("php", ["-l", candidateAutoloadReal], {
        cwd: extractedPluginDir,
        signal: options.signal,
      });

      const candidateAutoloadTargets = await collectComposerAutoloadFileTargets(extractedPluginDir);
      for (const relTarget of candidateAutoloadTargets) {
        const absTarget = path.join(extractedPluginDir, relTarget);
        if (!fs.existsSync(absTarget)) {
          throw new Error(`Atomic deploy aborted: mandatory autoload target '${relTarget}' is missing from candidate`);
        }
        const tgtStat = await fs.promises.lstat(absTarget);
        if (tgtStat.isSymbolicLink() || !tgtStat.isFile() || tgtStat.size === 0) {
          throw new Error(`Atomic deploy aborted: mandatory autoload target '${relTarget}' is empty or not a regular file`);
        }
        if (relTarget.endsWith(".php")) {
          await execFileAsync("php", ["-l", absTarget], {
            cwd: extractedPluginDir,
            signal: options.signal,
          });
        }
      }
    }

    // 5. Atomic swap
    if (fs.existsSync(targetDir)) {
      if (typeof options.onPhaseChange === "function") {
        await options.onPhaseChange("backup_rename_intent");
      }
      await rename(targetDir, backupDir);
      backupExists = true;
      txPhase = "backup_renamed";
      if (options.injectFault === "after_backup_rename") {
        throw new Error("Fault injected immediately after target backup rename");
      }
      await fsyncDir(resolvedPluginsDir);
      if (options.injectFault === "after_backup_rename_fsync") {
        throw new Error("Fault injected during/after backup fsync");
      }
      if (typeof options.onPhaseChange === "function") {
        await options.onPhaseChange("backup_renamed");
      }
    }
    if (typeof options.onPhaseChange === "function") {
      await options.onPhaseChange("candidate_swap_intent");
    }
    await rename(extractedPluginDir, targetDir);
    swapDone = true;
    txPhase = "candidate_swapped";
    if (options.injectFault === "after_candidate_swap") {
      throw new Error("Fault injected immediately after candidate swap");
    }
    await fsyncDir(resolvedPluginsDir);
    if (options.injectFault === "after_candidate_swap_fsync") {
      throw new Error("Fault injected during/after candidate swap fsync");
    }
    if (typeof options.onPhaseChange === "function") {
      await options.onPhaseChange("candidate_swapped");
    }

    // 6. Post-swap structural check: bootstrap file existence and healthCheck
    if (typeof options.onPhaseChange === "function") {
      await options.onPhaseChange("target_verification_intent");
    }
    const deployedBootstrap = path.join(targetDir, bootstrapRelPath);
    if (!fs.existsSync(deployedBootstrap)) {
      throw new Error(`Post-swap verification failed: main plugin bootstrap '${bootstrapRelPath}' is missing`);
    }
    const bootstrapStat = await fs.promises.lstat(deployedBootstrap);
    if (bootstrapStat.isSymbolicLink() || !bootstrapStat.isFile() || bootstrapStat.size === 0) {
      throw new Error("Post-swap verification failed: main plugin bootstrap is empty or not a regular file");
    }

    if (requiresFrameworkClosure) {
      const deployedClosure = path.join(targetDir, "src/FrameworkClosure/functions-closure.php");
      if (!fs.existsSync(deployedClosure)) {
        throw new Error("Post-swap verification failed: FrameworkClosure/functions-closure.php is missing");
      }
    }

    if (typeof options.healthCheck === "function") {
      await options.healthCheck(targetDir);
    }
    const postSwapReport = await verifyArtifactManifest({ rootDir: targetDir, consumer: pluginName });
    if (postSwapReport.status !== "valid") {
      throw new Error(`Post-swap verification failed: deployed tree integrity is ${postSwapReport.status}`);
    }

    // Serving-runtime verification (P1-02): disk bytes are proven above;
    // now prove the web pool executes this candidate. The operator refresh
    // adapter (pool reload / container restart) runs first, then the probe
    // reads the build identity emitted by executing code. A CLI-SAPI
    // opcache_reset() cannot prove or refresh the web SAPI cache, so the
    // previous best-effort attempt is gone — refresh is operator-owned.
    // Any failure here throws before the committed point and rolls back.
    const runtimeVerification = await verifyDeployedRuntime({
      expectedBuildId: candidateBuildId,
      expectedManifestDigest: verifyReport.manifestDigest || null,
      consumer: pluginName,
      refresh: typeof options.runtimeRefresh === "function" ? options.runtimeRefresh : null,
      probe: typeof options.runtimeProbe === "function" ? options.runtimeProbe : null,
      scope: runtimeConfig.scope,
      mode: runtimeConfig.mode,
      timeoutMs: runtimeConfig.timeoutMs,
      signal: options.signal,
    });
    if (runtimeVerification.status === "verified") {
      console.log(
        `==> Runtime verification (${runtimeVerification.scope}): serving buildId ${runtimeVerification.buildId} confirmed`
      );
    } else {
      console.warn(
        `WARNING: Runtime verification for ${pluginName} is filesystem-only (no web probe configured); ` +
          "this evidence cannot qualify production web delivery"
      );
    }

    if (typeof options.onPhaseChange === "function") {
      await options.onPhaseChange("target_verified");
    }

    // Mark committed before touching backup!
    txPhase = "committed";

    // 7. Cleanup backup only upon 100% verified success (unless preserved for transactional orchestration)
    if (backupExists && !options.preserveBackup) {
      txPhase = "purging_backup";
      if (options.injectFault === "during_backup_purge") {
        throw new Error("Fault injected during backup directory purge");
      }
      try {
        await rm(backupDir, { recursive: true, force: true });
        backupExists = false;
        await fsyncDir(resolvedPluginsDir);
      } catch (cleanupErr) {
        console.warn(`WARNING: Post-commit backup cleanup failed for ${pluginName} at ${backupDir}: ${cleanupErr.message}`);
        if (options.strictCleanup || options.injectFault === "during_backup_purge") {
          throw cleanupErr;
        }
      }
    }

    return {
      deployedTargetDir: targetDir,
      backupDir: (options.preserveBackup && backupExists) ? backupDir : null,
      stagingDir: tempExtractDir,
      zipSha256: computedZipSha,
      manifestDigest: postSwapReport.manifestDigest || verifyReport.manifestDigest || null,
      buildId: candidateBuildId,
      runtimeVerification,
    };
  } catch (err) {
    if (txPhase === "committed" || txPhase === "purging_backup") {
      // Target directory has reached commit and is verified healthy.
      // Never roll back or replace target with an incomplete backup!
      throw err;
    }

    // Predecessor identity for post-restore runtime proof, read while the
    // backup tree is still intact.
    const previousBuildId = backupExists ? readEmbeddedBuildIdFromDir(backupDir) : null;

    let rollbackFailure = null;
    if (swapDone && backupExists) {
      try {
        if (options.injectFault === "during_rollback_rm") {
          throw new Error("Fault injected during rollback rm");
        }
        await rm(targetDir, { recursive: true, force: true });
        if (options.injectFault === "during_rollback_rename") {
          throw new Error("Fault injected during rollback rename");
        }
        await rename(backupDir, targetDir);
        await fsyncDir(resolvedPluginsDir);
        backupExists = false;
        swapDone = false;
        txPhase = "rolled_back";
      } catch (rollbackErr) {
        txPhase = "rollback_failed";
        rollbackFailure = rollbackErr;
        console.error(`EMERGENCY: Rollback failed for ${pluginName}! Backup preserved at ${backupDir}: ${rollbackErr.message}`);
      }
    } else if (backupExists && !fs.existsSync(targetDir)) {
      try {
        if (options.injectFault === "during_restore_rename") {
          throw new Error("Fault injected during restore rename");
        }
        await rename(backupDir, targetDir);
        await fsyncDir(resolvedPluginsDir);
        backupExists = false;
        txPhase = "restored";
      } catch (restoreErr) {
        txPhase = "rollback_failed";
        rollbackFailure = restoreErr;
        console.error(`EMERGENCY: Failed restoring backup for ${pluginName} from ${backupDir}: ${restoreErr.message}`);
      }
    } else if (swapDone && !backupExists) {
      // If candidate was swapped in on non-preexisting target, remove target
      try {
        await rm(targetDir, { recursive: true, force: true });
        await fsyncDir(resolvedPluginsDir);
        swapDone = false;
        txPhase = "cleaned_up";
      } catch (cleanupErr) {
        console.warn(`WARNING: Failed cleaning up non-preexisting target ${targetDir}: ${cleanupErr.message}`);
      }
    }

    // Publish the internal rollback outcome to the journal (G2): without
    // this, the pipeline-level rollback sees a stale pre-swap phase and a
    // consumed backup, and bricks the journal spurious­ly even though disk
    // state is already the predecessor.
    if (["rolled_back", "restored", "cleaned_up"].includes(txPhase) && typeof options.onPhaseChange === "function") {
      try {
        await options.onPhaseChange(txPhase);
      } catch (phaseErr) {
        console.warn(`WARNING: Failed to publish rollback phase '${txPhase}' for ${pluginName}: ${phaseErr.message}`);
      }
    }

    // Web-runtime recovery proof (P1-02): restoring disk bytes is only half
    // of rollback — the serving pool must execute the predecessor again.
    // Uses a fresh bounded context: the candidate context may already be
    // aborted, and recovery must not inherit its cancellation.
    if (runtimeConfig.mode === "web") {
      if (txPhase === "rolled_back" || txPhase === "restored") {
        const recoveryController = new AbortController();
        const recoveryTimer = setTimeout(() => recoveryController.abort(), runtimeConfig.timeoutMs);
        try {
          const recoveryEvidence = await verifyDeployedRuntime({
            expectedBuildId: previousBuildId,
            consumer: pluginName,
            refresh: typeof options.runtimeRefresh === "function" ? options.runtimeRefresh : null,
            probe: typeof options.runtimeProbe === "function" ? options.runtimeProbe : null,
            scope: runtimeConfig.scope,
            mode: "web",
            timeoutMs: runtimeConfig.timeoutMs,
            signal: recoveryController.signal,
          });
          err.runtimeRecovery = {
            status: previousBuildId ? "recovered-verified" : "recovered-unverified",
            previousBuildId,
            buildId: recoveryEvidence.buildId,
            verifiedAt: recoveryEvidence.verifiedAt,
          };
        } catch (recoveryProbeErr) {
          err.runtimeRecovery = {
            status: "recovery-needed",
            previousBuildId,
            error: recoveryProbeErr.message,
          };
          console.error(
            `EMERGENCY: Disk restored for ${pluginName} but serving-runtime proof unavailable: ${recoveryProbeErr.message}`
          );
        } finally {
          clearTimeout(recoveryTimer);
        }
      } else if (txPhase === "cleaned_up") {
        err.runtimeRecovery = { status: "no-predecessor", previousBuildId: null };
      } else if (txPhase === "rollback_failed") {
        err.runtimeRecovery = { status: "recovery-needed", previousBuildId, error: rollbackFailure?.message || "rollback failed" };
      }
    }

    if (rollbackFailure) {
      const compositeErr = new Error(`Rollback failed for ${pluginName} (original error: ${err.message}): ${rollbackFailure.message}`);
      compositeErr.originalError = err;
      compositeErr.rollbackError = rollbackFailure;
      if (err.runtimeRecovery) compositeErr.runtimeRecovery = err.runtimeRecovery;
      throw compositeErr;
    }
    throw err;
  } finally {
    await rm(tempExtractDir, { recursive: true, force: true }).catch(() => {});

    if (deployLock) {
      await deployLock.release().catch(() => {});
    }
  }
}

export const TARGET_PLUGINS = listStandaloneConsumers();

// ---------------------------------------------------------------------------
// Phase 2 (decoupling plan §6): config-driven registry + external build config.
// Coexistence rule: everything below is additive. TARGET_REGISTRY and
// TARGET_PLUGINS above keep working unchanged for legacy callers/tests.
// New CLI invocations may pass --config=/path/to/build.config.json or set
// WPDEV_BUILD_CONFIG; the pipeline then loads the registry once at startup
// via loadTargetRegistry() and derives all target lists from it.
// ---------------------------------------------------------------------------

/**
 * Resolve the build config path from CLI args (`--config=...` / `--config ...`)
 * or the `WPDEV_BUILD_CONFIG` environment variable. Returns null when neither
 * is provided (caller falls back to auto-discovery / legacy registry).
 * @param {string[]} [argv=process.argv] - raw argv
 * @param {NodeJS.ProcessEnv} [env=process.env] - env map (injectable for tests)
 * @returns {string|null} config path or null
 */
export function resolveBuildConfigPath(argv = process.argv, env = process.env, contentRoot = null) {
  const eqArg = (argv || []).find((a) => typeof a === "string" && a.startsWith("--config="));
  if (eqArg) {
    const value = eqArg.slice("--config=".length).trim();
    return value || null;
  }
  const idx = (argv || []).findIndex((a) => a === "--config");
  if (idx !== -1 && typeof argv[idx + 1] === "string" && !argv[idx + 1].startsWith("--")) {
    return argv[idx + 1];
  }
  const fromEnv = env?.WPDEV_BUILD_CONFIG;
  if (typeof fromEnv === "string" && fromEnv.trim()) return fromEnv.trim();

  // Search standard project root locations for build.config.json
  const candidates = [];
  if (contentRoot) {
    candidates.push(
      path.resolve(contentRoot, "build.config.json"),
      path.resolve(contentRoot, "..", "build.config.json"),
      path.resolve(contentRoot, "..", "..", "build.config.json")
    );
  } else {
    candidates.push(path.resolve(process.cwd(), "build.config.json"));
  }
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

/**
 * Load the pipeline registry bundle once at startup.
 * Returns `{ registry, impactTargets, config }`. When `configPath` is null,
 * auto-discovers `*-dev` targets from the content root. When discovery yields
 * no targets (e.g. unit tests without a wp-content tree), falls back to the
 * legacy frozen TARGET_REGISTRY so old callers keep working (fail-open to
 * legacy, fail-closed on unknown consumers downstream).
 * @param {{ configPath?: string|null, contentRoot?: string|null }} [options={}]
 * @returns {Promise<{ registry: object, impactTargets: object, config: object }>}
 */
export async function loadPipelineRegistry({ configPath = null, contentRoot = null } = {}) {
  if (configPath) {
    return loadTargetRegistry(configPath, contentRoot);
  }
  if (contentRoot) {
    try {
      const discovered = await loadTargetRegistry(null, contentRoot);
      if (discovered && discovered.registry && Object.keys(discovered.registry).length > 0) {
        return discovered;
      }
    } catch {
      // Fall through to legacy registry (e.g. content root without plugins dir in tests).
    }
  }
  return {
    registry: TARGET_REGISTRY,
    impactTargets: {},
    config: Object.freeze({
      contentRoot,
      activeTheme: null,
      functionPrefix: null,
      pipelineTestModeEnvVar: "WPDEV_PIPELINE_TEST_MODE",
      dockerContainerName: null,
    }),
  };
}

/**
 * Derive the target plugin list from a loaded registry.
 * Legacy equivalent of `TARGET_PLUGINS` for config-driven runs.
 * @param {object} [registry=TARGET_REGISTRY] - validated target registry
 * @returns {string[]} consumer slugs
 */
export function resolveTargetPlugins(registry = TARGET_REGISTRY) {
  const keys = Object.keys(registry || {});
  return keys.length > 0 ? keys : listStandaloneConsumers();
}

// ---------------------------------------------------------------------------
// Phase 6 (decoupling plan §6): atomic dist → deploy-artifacts sync.
// Write-to-temp-then-rename so an interrupted copy can never leave a
// truncated live ZIP behind (POSIX rename is atomic on the same filesystem).
// ---------------------------------------------------------------------------

/**
 * Atomically sync one ZIP artifact into a destination directory.
 * Copies to a unique temp file inside `destDir`, then renames over the final
 * name. Skips when the source and destination already have identical bytes.
 * @param {string} sourceZip - absolute path to the source .zip
 * @param {string} destDir - absolute path to the destination directory
 * @returns {Promise<{ status: "synced"|"skipped"|"no-source", dest?: string }>}
 */
export async function atomicSync(sourceZip, destDir) {
  if (!fs.existsSync(sourceZip)) {
    return { status: "no-source" };
  }
  const stat = await fs.promises.lstat(sourceZip);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`atomicSync source must be a regular file: ${sourceZip}`);
  }
  await fs.promises.mkdir(destDir, { recursive: true });
  const basename = path.basename(sourceZip);
  if (basename.includes("..") || basename.includes("/") || basename.includes("\\")) {
    throw new Error(`atomicSync refuses unsafe artifact name: ${basename}`);
  }
  const finalPath = path.join(destDir, basename);
  const sourceBytes = await fs.promises.readFile(sourceZip);
  if (fs.existsSync(finalPath)) {
    const destStat = await fs.promises.lstat(finalPath);
    if (!destStat.isSymbolicLink() && destStat.isFile() && destStat.size === sourceBytes.length) {
      const destBytes = await fs.promises.readFile(finalPath);
      if (crypto.timingSafeEqual(sourceBytes, destBytes)) {
        return { status: "skipped", dest: finalPath };
      }
    }
  }
  const tmpName = `.tmp-${crypto.randomBytes(6).toString("hex")}-${basename}`;
  const tmpPath = path.join(destDir, tmpName);
  await fs.promises.writeFile(tmpPath, sourceBytes, { flag: "wx", mode: 0o644 });
  await fs.promises.rename(tmpPath, finalPath);
  await fsyncDir(destDir);
  return { status: "synced", dest: finalPath };
}

/**
 * Resolve the deploy-artifacts directory for a pipeline run.
 * Default convention: `<contentRoot>/../../deploy-artifacts` (project root
 * sibling of `wordpress/`). Overridable via `options.deployArtifactsDir` or
 * the `WPDEV_DEPLOY_ARTIFACTS_DIR` environment variable. Returns null when the
 * directory does not exist (sync is skipped — never created implicitly).
 * @param {string} contentRoot - resolved wp-content root
 * @param {object} [options={}] - `{ deployArtifactsDir?: string }`
 * @returns {string|null} existing deploy-artifacts dir or null
 */
export function resolveDeployArtifactsDir(contentRoot, options = {}) {
  const override = options.deployArtifactsDir || process.env.WPDEV_DEPLOY_ARTIFACTS_DIR;
  if (override) {
    const resolved = path.resolve(override);
    return fs.existsSync(resolved) ? resolved : null;
  }
  const conventional = path.resolve(contentRoot, "..", "..", "deploy-artifacts");
  if (fs.existsSync(conventional)) {
    return conventional;
  }
  // Mono-root layout where contentRoot sits directly under the project root.
  const adjacent = path.resolve(contentRoot, "..", "deploy-artifacts");
  if (fs.existsSync(adjacent)) {
    return adjacent;
  }
  return null;
}

/**
 * Sync canonical `dist/*.zip` artifacts to the deploy-artifacts directory
 * (when it exists) and remove stale `*.tmp-*` leftovers from both locations.
 * Spaghetti-zip pruning stays profile-aware inside the commit node — this
 * helper never deletes a live `*-standalone-spaghetti.zip` for a target whose
 * planned profile is spaghetti.
 * @param {string} distDir - resolved dist directory
 * @param {object} [options={}] - `{ contentRoot?: string, deployArtifactsDir?: string, logger?: Console }`
 * @returns {Promise<{ synced: string[], skipped: string[], destDir: string|null }>}
 */
export async function syncDistToDeployArtifacts(distDir, options = {}) {
  const logger = options.logger || console;
  const contentRoot = options.contentRoot || path.resolve(distDir, "..");
  const destDir = resolveDeployArtifactsDir(contentRoot, options);
  const synced = [];
  const skipped = [];
  const mismatched = [];
  // Digest-bound mirroring: when the caller supplies the committed receipts'
  // ZIP digests, only artifacts whose bytes match a committed digest are
  // mirrored. Stale or foreign ZIPs in dist are recorded as mismatched
  // (retryable delivery work) instead of being promoted silently.
  const expectedDigests = Array.isArray(options.expectedZipSha256) && options.expectedZipSha256.length > 0
    ? new Set(options.expectedZipSha256.map((d) => String(d).toLowerCase()))
    : null;
  const zipFiles = fs.existsSync(distDir)
    ? fs.readdirSync(distDir).filter((f) => f.endsWith(".zip") && !f.startsWith(".") && !f.includes(".tmp-"))
    : [];
  if (destDir) {
    for (const zip of zipFiles) {
      const srcPath = path.join(distDir, zip);
      const zipBytes = await fs.promises.readFile(srcPath);
      const digest = crypto.createHash("sha256").update(zipBytes).digest("hex");
      if (expectedDigests && !expectedDigests.has(digest)) {
        mismatched.push(zip);
        logger.warn(`📦 Deploy-artifacts sync: digest mismatch for ${zip} (not a committed receipt) — skipped, will re-mirror on next successful commit`);
        continue;
      }
      // Digest-keyed retention (P2-03): approved bytes are kept immutably
      // under dist/releases/<sha256>.zip so a rollback drill can verify a
      // predecessor by digest instead of trusting mutable alias filenames.
      try {
        const releasesDir = path.join(distDir, "releases");
        await fs.promises.mkdir(releasesDir, { recursive: true });
        const retainedPath = path.join(releasesDir, `${digest}.zip`);
        if (!fs.existsSync(retainedPath)) {
          const tmpPath = path.join(releasesDir, `.tmp-${digest}-${process.pid}-${crypto.randomBytes(4).toString("hex")}`);
          await fs.promises.writeFile(tmpPath, zipBytes);
          await fs.promises.rename(tmpPath, retainedPath);
        }
      } catch (retainErr) {
        logger.warn(`📦 Release retention failed for ${zip}: ${retainErr.message}`);
      }
      const res = await atomicSync(srcPath, destDir);
      if (res.status === "synced") synced.push(zip);
      else skipped.push(zip);
    }
    logger.log(`📦 Deploy-artifacts sync: ${synced.length} synced, ${skipped.length} up-to-date, ${mismatched.length} mismatched → ${destDir}`);
  } else {
    logger.log("📦 Deploy-artifacts sync: skipped (no deploy-artifacts directory found)");
  }
  if (mismatched.length > 0) {
    // Persist retryable delivery work (P1-01 §3 / P2-03): a mismatch is
    // durable evidence, not just a log line lost with the process.
    try {
      const recordPath = path.join(distDir, ".mirror-mismatches.json");
      const tmpPath = `${recordPath}.tmp-${process.pid}`;
      await fs.promises.writeFile(
        tmpPath,
        JSON.stringify(
          {
            recordedAt: new Date().toISOString(),
            mismatched,
            expectedDigests: expectedDigests ? [...expectedDigests] : null,
            destDir: destDir || null,
          },
          null,
          2,
        ) + "\n",
        "utf8",
      );
      await fs.promises.rename(tmpPath, recordPath);
    } catch {
      // Best-effort evidence persistence; the mirror itself already logged.
    }
  }
  for (const dir of [distDir, destDir].filter(Boolean)) {
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir)) {
      if (entry.startsWith(".tmp-") || entry.includes(".tmp-")) {
        await fs.promises.rm(path.join(dir, entry), { force: true }).catch(() => {});
      }
    }
  }
  return { synced, skipped, mismatched, destDir };
}

export const ALLOWED_SUITES = new Set(["fast", "contract", "artifact", "full"]);
export const ALLOWED_TEST_MODES = new Set([
  "none",
  "affected",
  "fast",
  "contract",
  "artifact",
  "full",
  "docker-smoke",
  "release",
]);

export function parsePipelineArgs(argv = process.argv) {
  const shouldDeploy = argv.includes("--deploy");
  const shouldTest = argv.includes("--test");
  const isBuildOnly = argv.includes("--build-only");
  const isForce = argv.includes("--force");
  const isChanged = argv.includes("--changed");
  const isWatch = argv.includes("--watch");
  const closedFlags = parseClosedProfileFlags(argv);
  const { profile, isObfuscate } = closedFlags;

  const jobsArg = argv.find((a) => a.startsWith("--jobs="));
  const jobsLimit = jobsArg ? parseInt(jobsArg.split("=")[1], 10) : Math.max(1, Math.min(4, os.cpus().length));
  if (jobsArg && (!Number.isFinite(jobsLimit) || jobsLimit < 1)) {
    throw new Error("Invalid --jobs value");
  }

  const suiteArg = argv.find((a) => a.startsWith("--suite="));
  const testModeArg = argv.find((a) => a.startsWith("--test-mode="));
  const suite = suiteArg ? suiteArg.split("=")[1] : null;
  const testModeExplicit = testModeArg ? testModeArg.split("=")[1] : null;

  if (suite && !ALLOWED_SUITES.has(suite)) {
    throw new Error(`Invalid --suite '${suite}'. Allowed: ${Array.from(ALLOWED_SUITES).join(", ")}`);
  }
  if (testModeExplicit && !ALLOWED_TEST_MODES.has(testModeExplicit)) {
    throw new Error(`Invalid --test-mode '${testModeExplicit}'. Allowed: ${Array.from(ALLOWED_TEST_MODES).join(", ")}`);
  }
  if (suite && testModeExplicit && suite !== testModeExplicit) {
    throw new Error(`Conflicting --suite=${suite} and --test-mode=${testModeExplicit}`);
  }

  if (isBuildOnly && shouldDeploy) {
    throw new Error("--build-only cannot be combined with --deploy");
  }
  if (closedFlags.skipZip && shouldDeploy) {
    throw new Error("--skip-zip cannot be combined with --deploy: deployment requires ZIP artifacts");
  }
  if (closedFlags.skipZip && (shouldTest || testModeExplicit || suite)) {
    throw new Error("--skip-zip cannot be combined with --test or --test-mode: artifact tests require ZIP packages");
  }

  let testMode = null;
  if (!isBuildOnly && !closedFlags.skipZip) {
    if (testModeExplicit) testMode = testModeExplicit;
    else if (suite) testMode = suite;
    else if (shouldTest || isChanged || shouldDeploy) testMode = "affected";
  }

  const distDirArg = argv.find((a) => a.startsWith("--dist-dir="));
  const distDir = distDirArg ? distDirArg.split("=")[1] : null;
  const pluginsDirArg = argv.find((a) => a.startsWith("--plugins-dir="));
  const pluginsDir = pluginsDirArg ? pluginsDirArg.split("=")[1] : null;
  const cacheFileArg = argv.find((a) => a.startsWith("--cache-file="));
  const cacheFile = cacheFileArg ? cacheFileArg.split("=")[1] : null;
  const receiptsDirArg = argv.find((a) => a.startsWith("--receipts-dir="));
  const receiptsDir = receiptsDirArg ? receiptsDirArg.split("=")[1] : null;
  const targetsArg = argv.find((a) => a.startsWith("--targets=") || a.startsWith("--target="));
  const targetPlugins = targetsArg ? targetsArg.split("=")[1].split(",").map((s) => s.trim()).filter(Boolean) : null;

  const requireRuntimeVerification = argv.includes("--require-runtime-verification");
  const runtimeScopeArg = argv.find((a) => a.startsWith("--runtime-scope="));
  const runtimeScope = runtimeScopeArg ? runtimeScopeArg.split("=")[1].trim() : null;
  if (runtimeScopeArg && !runtimeScope) {
    throw new Error("Value for --runtime-scope cannot be empty");
  }
  if (!shouldDeploy && requireRuntimeVerification) {
    throw new Error("--require-runtime-verification requires --deploy: runtime proof only applies to deployment");
  }
  // Serving-runtime probe wiring (G1): without these the pipeline CLI
  // could never satisfy --require-runtime-verification (web mode was
  // programmatic-only). Fail at parse time, not mid-deploy.
  const healthUrlArg = argv.find((a) => a.startsWith("--health-url="));
  const healthUrl = healthUrlArg ? healthUrlArg.split("=").slice(1).join("=").trim() : null;
  if (healthUrlArg && !healthUrl) throw new Error("Value for --health-url cannot be empty");
  const healthTokenArg = argv.find((a) => a.startsWith("--health-token="));
  const healthToken = healthTokenArg ? healthTokenArg.split("=").slice(1).join("=").trim() : null;
  const runtimeRefreshCmdArg = argv.find((a) => a.startsWith("--runtime-refresh-cmd="));
  const runtimeRefreshCmd = runtimeRefreshCmdArg ? runtimeRefreshCmdArg.split("=").slice(1).join("=").trim() : null;
  if (runtimeRefreshCmdArg && !runtimeRefreshCmd) throw new Error("Value for --runtime-refresh-cmd cannot be empty");
  const healthTimeoutArg = argv.find((a) => a.startsWith("--health-timeout-ms="));
  const healthTimeoutMs = healthTimeoutArg ? Number(healthTimeoutArg.split("=")[1]) : null;
  if (healthTimeoutArg && (!Number.isFinite(healthTimeoutMs) || healthTimeoutMs <= 0)) {
    throw new Error("Value for --health-timeout-ms must be a positive number");
  }
  const runtimeModeArg = argv.find((a) => a.startsWith("--runtime-mode="));
  const runtimeMode = runtimeModeArg ? runtimeModeArg.split("=")[1].trim() : null;
  if (runtimeModeArg && runtimeMode !== "web" && runtimeMode !== "filesystem-only") {
    throw new Error(`Invalid --runtime-mode '${runtimeMode}' (expected 'web' or 'filesystem-only')`);
  }
  if (!shouldDeploy && (healthUrl || runtimeRefreshCmd)) {
    throw new Error("Runtime probe flags (--health-url/--runtime-refresh-cmd) require --deploy");
  }
  if (requireRuntimeVerification && !healthUrl) {
    throw new Error(
      "--require-runtime-verification requires --health-url=<url> emitting the candidate build identity: " +
        "filesystem-only evidence cannot qualify production web delivery",
    );
  }
  if (runtimeMode === "web" && !healthUrl) {
    throw new Error("--runtime-mode=web requires --health-url=<url> emitting the candidate build identity");
  }

  // Phase 2: external build config (`--config=/path/to/build.config.json` or
  // WPDEV_BUILD_CONFIG env). Parsed here so `main()` and orchestration can
  // load the registry once at startup; null means auto-discovery / legacy.
  const configPath = resolveBuildConfigPath(argv);

  const hasExplicitProfile = argv.some((a) => a === "--profile" || a.startsWith("--profile="));
  const explicitProfile = hasExplicitProfile ? profile : null;
  const hasExplicitObfuscate = argv.includes("--obfuscate");
  const explicitObfuscate = hasExplicitObfuscate ? isObfuscate : null;

  return {
    shouldDeploy,
    shouldTest,
    isBuildOnly,
    isForce,
    isChanged,
    isWatch,
    isObfuscate,
    profile,
    hasExplicitProfile,
    explicitProfile,
    hasExplicitObfuscate,
    explicitObfuscate,
    inlineFramework: closedFlags.inlineFramework,
    spaghetti: closedFlags.spaghetti,
    obfuscate: closedFlags.obfuscate,
    minifyAssets: closedFlags.minifyAssets,
    skipZip: closedFlags.skipZip,
    targetPhp: closedFlags.targetPhp,
    // P1-05: the shared parser already reads these; the central pipeline
    // used to drop them here, forcing operators onto the env-only route.
    phpBin: closedFlags.phpBin ?? null,
    enforceTargetPhp: Boolean(closedFlags.enforceTargetPhp),
    frameworkFlatten: closedFlags.frameworkFlatten,
    frameworkStrip: closedFlags.frameworkStrip,
    frameworkMangle: closedFlags.frameworkMangle,
    stripComments: closedFlags.stripComments,
    jobsLimit,
    suite,
    testMode,
    distDir,
    pluginsDir,
    cacheFile,
    receiptsDir,
    targetPlugins,
    configPath,
    requireRuntimeVerification,
    runtimeScope,
    healthUrl,
    healthToken,
    runtimeRefreshCmd,
    healthTimeoutMs,
    runtimeMode,
  };
}

export async function assertDeployTargetSafe(targetDir) {
  const gitMarker = path.join(targetDir, ".git");
  if (!fs.existsSync(gitMarker)) {
    return;
  }
  try {
    const { stdout } = await execFileAsync("git", ["-C", targetDir, "status", "--porcelain=v1"]);
    if (stdout.trim()) {
      throw new Error(`Refusing to overwrite dirty git working tree at ${targetDir}`);
    }
  } catch (err) {
    if (String(err.message).includes("Refusing to overwrite dirty git")) {
      throw err;
    }
    throw new Error(`Unable to verify git status for deploy target ${targetDir}: ${err.message}`);
  }
}

export async function runPipelineOrchestration(options = {}) {
  const customContentRoot = canonicalizePath(options.contentRoot || defaultContentRoot());
  const customScriptDir = options.scriptDir || scriptDir;
  const customDistDir = canonicalizePath(options.distDir || path.join(customContentRoot, "dist"));
  const customPluginsDir = canonicalizePath(options.pluginsDir || path.join(customContentRoot, "plugins"));
  const customReceiptsDir = canonicalizePath(options.receiptsDir || path.join(customDistDir, ".deploy-receipts"));
  const customCacheFile = options.cacheFile || path.join(customDistDir, ".build-cache.json");
  // Phase 2: load the target registry once at startup. Explicit `--config` /
  // WPDEV_BUILD_CONFIG wins; options.registry / options.pipelineRegistry allow
  // programmatic injection (tests); otherwise auto-discover with legacy
  // TARGET_REGISTRY fallback (see loadPipelineRegistry).
  const explicitConfigPath =
    options.configPath || options.parsed?.configPath || resolveBuildConfigPath(process.argv, process.env, customContentRoot);
  const injectedBundle = options.pipelineRegistry || null;
  const pipelineBundle = injectedBundle || (await loadPipelineRegistry({
    configPath: explicitConfigPath,
    contentRoot: customContentRoot,
  }));
  const effectiveRegistry = options.registry || pipelineBundle.registry || TARGET_REGISTRY;
  const effectiveConfig = {
    activeTheme: null,
    functionPrefix: null,
    pipelineTestModeEnvVar: "WPDEV_PIPELINE_TEST_MODE",
    dockerContainerName: null,
    ...(pipelineBundle.config || {}),
    ...(options.pipelineConfig || {}),
  };
  // Canonical impact-only theme key, driven by config instead of hardcode.
  const impactThemeKey = effectiveConfig.activeTheme ? `themes/${effectiveConfig.activeTheme}` : null;
  // Backward-compatible test-mode env var name (legacy default preserved).
  const legacyPipelineEnvKey = ["TAV", "ANGARY", "_PIPELINE_TEST_MODE"].join("");
  if (!process.env.WPDEV_PIPELINE_TEST_MODE && process.env[legacyPipelineEnvKey]) {
    console.warn(`Deprecation warning: ${legacyPipelineEnvKey} is deprecated, use WPDEV_PIPELINE_TEST_MODE instead.`);
  }
  const pipelineTestModeEnvVar = effectiveConfig.pipelineTestModeEnvVar || "WPDEV_PIPELINE_TEST_MODE";
  const targetPlugins = options.targetPlugins || (options.parsed?.targetPlugins) || resolveTargetPlugins(effectiveRegistry);
  const activeIsChanged = options.overrideChanged !== undefined ? options.overrideChanged : Boolean(options.isChanged);
  const activeTestMode = options.overrideTestMode !== undefined ? options.overrideTestMode : options.testMode;
  const activeIsForce = options.overrideForce !== undefined ? options.overrideForce : Boolean(options.isForce);
  const activeShouldDeploy = options.overrideDeploy !== undefined ? options.overrideDeploy : Boolean(options.shouldDeploy);
  const activeIsObfuscate = options.overrideObfuscate !== undefined ? options.overrideObfuscate : Boolean(options.isObfuscate || options.parsed?.isObfuscate);
  const explicitProfile = options.parsed?.explicitProfile ?? (options.profile || null);
  // Routing: the registry decides the default protection level per target.
  // An explicit operator request (--profile / --obfuscate) still wins globally.
  const routedProfileOverride = explicitProfile || (activeIsObfuscate ? "s" : null);

  /**
   * Build one consumer's plan with registry routing.
   *
   * Profile S keeps the documented legacy preset (minify + strip) untouched;
   * standalone-spaghetti pins inline-framework + flattening without
   * obfuscation so every consumer gets a deterministic capability set.
   */
  function makePluginBuildPlan(plugin, parsedFlags = {}) {
    const targetProfile = resolveReleaseProfile(plugin, effectiveRegistry[plugin], routedProfileOverride);
    const targetIsObfuscate = targetProfile === "s";
    const capabilityOverrides = {};

    if (parsedFlags.hasExplicitProfile) {
      capabilityOverrides.inlineFramework = options.inlineFramework ?? parsedFlags.inlineFramework;
      capabilityOverrides.spaghetti = options.spaghetti ?? parsedFlags.spaghetti;
      capabilityOverrides.obfuscate = options.obfuscate ?? targetIsObfuscate;
    } else if (!targetIsObfuscate) {
      capabilityOverrides.inlineFramework = options.inlineFramework ?? true;
      capabilityOverrides.spaghetti = options.spaghetti ?? (targetProfile === "spaghetti" || targetProfile === "standalone-spaghetti");
      capabilityOverrides.obfuscate = false;
    }

    return createBuildPlan({
      consumer: plugin,
      profile: targetProfile,
      isObfuscate: targetIsObfuscate,
      minifyAssets: options.minifyAssets ?? parsedFlags.minifyAssets,
      skipZip: options.skipZip ?? parsedFlags.skipZip,
      targetPhp: options.targetPhp ?? parsedFlags.targetPhp,
      // P1-03/P1-05: execution inputs travel on the plan instead of being
      // dropped between CLI parsing and orchestration.
      phpBin: options.phpBin ?? parsedFlags.phpBin ?? null,
      enforceTargetPhp: Boolean(options.enforceTargetPhp ?? parsedFlags.enforceTargetPhp),
      frameworkFlatten: options.frameworkFlatten ?? parsedFlags.frameworkFlatten,
      frameworkStrip: options.frameworkStrip ?? parsedFlags.frameworkStrip,
      frameworkMangle: options.frameworkMangle ?? parsedFlags.frameworkMangle,
      stripComments: options.stripComments ?? parsedFlags.stripComments,
      functionPrefix: options.functionPrefix ?? parsedFlags.functionPrefix ?? effectiveRegistry[plugin]?.functionPrefix ?? effectiveConfig.functionPrefix ?? null,
      frozenClasses: options.frozenClasses ?? parsedFlags.frozenClasses,
      frozenFunctions: options.frozenFunctions ?? parsedFlags.frozenFunctions,
      frozenConstants: options.frozenConstants ?? parsedFlags.frozenConstants,
      frozenProperties: options.frozenProperties ?? parsedFlags.frozenProperties,
      frozenMethods: options.frozenMethods ?? parsedFlags.frozenMethods,
      frozenVars: options.frozenVars ?? parsedFlags.frozenVars,
      gettextDomains: options.gettextDomains ?? parsedFlags.gettextDomains,
      reflectionCallbacks: options.reflectionCallbacks ?? parsedFlags.reflectionCallbacks,
      ...capabilityOverrides,
    });
  }
  const jobsLimit = options.jobsLimit || 4;
  const executor = options.executor || null;
  const injectFailure = options.injectFailure || null;

  if (activeShouldDeploy && (activeTestMode === "fast" || activeTestMode === null)) {
    throw new Error("Fast test mode or missing test mode does not authorize deployment. Full or affected test suite required.");
  }

  const activeSkipZip = Boolean(options.skipZip ?? options.parsed?.skipZip);
  if (activeSkipZip && activeShouldDeploy) {
    throw new Error("Cannot combine --deploy with --skip-zip: deployment requires ZIP artifacts");
  }
  if (activeSkipZip && activeTestMode) {
    throw new Error(`Cannot combine test mode '${activeTestMode}' with --skip-zip: artifact tests require ZIP packages`);
  }

  const startTime = Date.now();
  await fs.promises.mkdir(customDistDir, { recursive: true });
  await fs.promises.mkdir(customReceiptsDir, { recursive: true });

  const pipelineLockFile = path.join(customDistDir, ".transaction.deploy.lock");
  const pipelineLock = await acquireInterProcessLock({
    lockFile: pipelineLockFile,
    resourceName: `pipeline-transaction-${path.basename(customDistDir)}`,
  });

  const journalFile = path.join(customDistDir, ".deploy-journal.json");

  let rollbackDeployment = async (reasonErr = null) => {
    try {
      await recoverInterruptedDeployment({
        journalFile,
        pluginsDir: customPluginsDir,
        distDir: customDistDir,
        logger: console,
        registry: effectiveRegistry,
        runtimeProbe: options.runtimeProbe || null,
        runtimeRefresh: options.runtimeRefresh || null,
        runtimeScope: options.runtimeScope || "local",
        runtimeProbeTimeoutMs: options.runtimeProbeTimeoutMs || 15000,
      });
    } catch {}
  };

  try {
    // 1. Startup Recovery: Inspect and safely recover any interrupted deployment BEFORE reading cache
    await recoverInterruptedDeployment({
      journalFile,
      pluginsDir: customPluginsDir,
      distDir: customDistDir,
      logger: console,
      registry: effectiveRegistry,
      runtimeProbe: options.runtimeProbe || null,
      runtimeRefresh: options.runtimeRefresh || null,
      runtimeScope: options.runtimeScope || "local",
      runtimeProbeTimeoutMs: options.runtimeProbeTimeoutMs || 15000,
    });

  // 2. Load Build Cache with Context-Aware Schema Validation
  let cache = {};
  if (!activeIsForce) {
    const loaded = await loadBuildCacheRecord(customCacheFile, {
      // Phase 2: validate against the loaded registry, not the static list.
      expectedConsumers: new Set(Object.keys(effectiveRegistry)),
      expectedDistDir: customDistDir,
    });
    if (loaded.status === "valid") {
      cache = loaded.cache;
    } else if (loaded.status === "missing") {
      cache = {};
    } else {
      if (activeShouldDeploy || activeTestMode === "release") {
        throw new Error(`Invalid or corrupted cache record in deploy/release mode: ${loaded.reason}`);
      }
      console.log(`⚠ Existing cache is ${loaded.status} (${loaded.reason}); treating as miss.`);
      cache = {};
    }
  }

  const currentTransactionId = `tx-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const currentRunId = `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  const canonicalDeployTargets = (activeShouldDeploy ? targetPlugins.slice().sort() : []).map((consumer) => {
    const targetDir = path.join(customPluginsDir, consumer);
    const preExisting = fs.existsSync(targetDir);
    return {
      consumer,
      preExisting,
      phase: "prepared",
      backupToken: `.${consumer}.backup-${currentTransactionId}`,
      stagingToken: `.${consumer}.staging-${currentTransactionId}`,
      candidateZipSha: "0".repeat(64),
      candidateManifestDigest: null,
    };
  });

  const initialTxContext = {
    schemaVersion: DEPLOY_JOURNAL_SCHEMA_VERSION,
    txId: currentTransactionId,
    revision: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    phase: "prepared",
    targets: canonicalDeployTargets,
    publication: {
      receipts: {},
      cache: null,
      backupsPurged: false,
    },
    error: null,
  };

  const txManager = new TransactionJournalManager({
    journalFile,
    distDir: customDistDir,
    initialJournal: initialTxContext,
    registry: effectiveRegistry,
  });

  if (activeShouldDeploy) {
    // Initial persistent write of prepared journal state with revision 1
    await txManager.update(async () => {});
  }

  const stagedReceipts = {};

  rollbackDeployment = async (reasonErr = null) => {
    if (txManager.isCommitted) {
      console.warn("⚠️ Transaction is already committed. Executing forward cleanup instead of rollback...");
      try {
        await recoverInterruptedDeployment({
          journalFile,
          pluginsDir: customPluginsDir,
          distDir: customDistDir,
          logger: console,
          registry: effectiveRegistry,
          runtimeProbe: options.runtimeProbe || null,
          runtimeRefresh: options.runtimeRefresh || null,
          runtimeScope: options.runtimeScope || "local",
          runtimeProbeTimeoutMs: options.runtimeProbeTimeoutMs || 15000,
        });
      } catch (fwdErr) {
        console.error("❌ Forward cleanup failed after commit:", fwdErr);
      }
      return;
    }

    console.error("⚠️ Rolling back deployed targets due to pipeline failure:", reasonErr?.message || reasonErr);
    if (reasonErr?.stack) {
      console.error(reasonErr.stack);
    }
    await txManager.update(async (state) => {
      state.phase = "rolling_back";
      if (reasonErr) {
        state.error = {
          message: reasonErr.message,
          stack: reasonErr.stack,
          failedPhase: "rolling_back",
          timestamp: new Date().toISOString(),
        };
      }
    });

    let rollbackError = null;
    const snap = txManager.getSnapshot();
    let derived;
    try {
      derived = deriveJournalPaths({ journal: snap, pluginsDir: customPluginsDir, distDir: customDistDir, registry: effectiveRegistry });
    } catch (dErr) {
      rollbackError = dErr;
    }

    if (derived) {
      for (const target of [...derived.targets].reverse()) {
        try {
          if (target.preExisting) {
            // Internal atomic rollback already restored the predecessor
            // (backup consumed by design); re-restoring would fail on the
            // missing backup and brick the journal. Disk state is final.
            const alreadyRestored = ["rolled_back", "restored", "cleaned_up"].includes(target.phase);
            if (!alreadyRestored && target.phase !== "prepared") {
              if (!fs.existsSync(target.backupDir)) {
                throw new Error(`Rollback failed: Pre-existing backup directory missing for '${target.consumer}' at ${target.backupDir}`);
              }
              const bStat = await fs.promises.lstat(target.backupDir);
              if (bStat.isSymbolicLink() || !bStat.isDirectory()) {
                throw new Error(`Rollback failed: Backup directory for '${target.consumer}' is not a regular directory`);
              }
              if (fs.existsSync(target.targetDir)) {
                await rm(target.targetDir, { recursive: true, force: true });
              }
              await rename(target.backupDir, target.targetDir);
            }
          } else {
            if (target.phase !== "prepared" && fs.existsSync(target.targetDir)) {
              await rm(target.targetDir, { recursive: true, force: true });
            }
          }
          if (fs.existsSync(target.stagingDir)) {
            await rm(target.stagingDir, { recursive: true, force: true });
          }
          if (fs.existsSync(target.backupDir)) {
            await rm(target.backupDir, { recursive: true, force: true });
          }
        } catch (rErr) {
          console.error(`❌ Rollback error on ${target.consumer}:`, rErr);
          if (!rollbackError) rollbackError = rErr;
        }
      }

      // Rollback publication outputs with per-file existedBefore tracking
      try {
        if (snap.publication) {
          const pubReceipts = snap.publication.receipts || {};
          const targetReceiptsDir = path.join(customDistDir, ".deploy-receipts");
          const backupReceiptsDir = path.join(derived.txBackupDir, ".deploy-receipts");

          for (const [p, rInfo] of Object.entries(pubReceipts)) {
            const destRcptFile = path.join(targetReceiptsDir, `${p}.receipt.json`);
            if (rInfo.existedBefore) {
              const bkpRcptFile = path.join(backupReceiptsDir, `${p}.receipt.json`);
              if (!fs.existsSync(bkpRcptFile)) {
                throw new Error(`Rollback failed: Backup receipt missing for ${p}`);
              }
              const bkpStat = await fs.promises.lstat(bkpRcptFile);
              if (bkpStat.isSymbolicLink() || !bkpStat.isFile()) {
                throw new Error(`Rollback failed: Backup receipt for ${p} is not a regular file`);
              }
              const bkpBytes = await readFile(bkpRcptFile);
              const bkpDigest = crypto.createHash("sha256").update(bkpBytes).digest("hex");
              if (rInfo.preDigest && bkpDigest !== rInfo.preDigest) {
                throw new Error(`Rollback failed: Backup receipt digest mismatch for ${p}`);
              }
              const wr = await writeAtomicCacheFile(destRcptFile, JSON.parse(bkpBytes.toString("utf8")));
              if (wr.outcome !== "committed-durable") {
                throw new Error(`Failed to durably restore receipt for ${p}`);
              }
              await txManager.update(async (state) => {
                if (state.publication?.receipts?.[p]) {
                  state.publication.receipts[p].publishStatus = "restored";
                  state.publication.receipts[p].finalDigest = bkpDigest;
                }
              });
            } else {
              if (fs.existsSync(destRcptFile)) {
                await rm(destRcptFile, { force: true });
              }
              await txManager.update(async (state) => {
                if (state.publication?.receipts?.[p]) {
                  state.publication.receipts[p].publishStatus = "deleted";
                  state.publication.receipts[p].finalDigest = null;
                }
              });
            }
          }

          if (snap.publication.cache) {
            const cInfo = snap.publication.cache;
            const destCacheFile = customCacheFile;
            const bkpCacheFile = path.join(derived.txBackupDir, ".build-cache.json");

            if (cInfo.existedBefore) {
              if (!fs.existsSync(bkpCacheFile)) {
                throw new Error("Rollback failed: Backup cache file missing");
              }
              const bkpStat = await fs.promises.lstat(bkpCacheFile);
              if (bkpStat.isSymbolicLink() || !bkpStat.isFile()) {
                throw new Error("Rollback failed: Backup cache is not a regular file");
              }
              const bkpBytes = await readFile(bkpCacheFile);
              const bkpDigest = crypto.createHash("sha256").update(bkpBytes).digest("hex");
              if (cInfo.preDigest && bkpDigest !== cInfo.preDigest) {
                throw new Error("Rollback failed: Backup cache digest mismatch");
              }
              const wr = await writeAtomicCacheFile(destCacheFile, JSON.parse(bkpBytes.toString("utf8")));
              if (wr.outcome !== "committed-durable") {
                throw new Error("Failed to durably restore cache");
              }
              await txManager.update(async (state) => {
                if (state.publication?.cache) {
                  state.publication.cache.publishStatus = "restored";
                  state.publication.cache.finalDigest = bkpDigest;
                }
              });
            } else {
              if (fs.existsSync(destCacheFile)) {
                await rm(destCacheFile, { force: true });
              }
              await txManager.update(async (state) => {
                if (state.publication?.cache) {
                  state.publication.cache.publishStatus = "deleted";
                  state.publication.cache.finalDigest = null;
                }
              });
            }
          }
        }
        if (fs.existsSync(derived.txStagingDir)) {
          await rm(derived.txStagingDir, { recursive: true, force: true });
          if (fs.existsSync(derived.txStagingDir)) {
            throw new Error(`Rollback failed: txStagingDir still exists at ${derived.txStagingDir}`);
          }
        }
        if (fs.existsSync(derived.txBackupDir)) {
          await rm(derived.txBackupDir, { recursive: true, force: true });
          if (fs.existsSync(derived.txBackupDir)) {
            throw new Error(`Rollback failed: txBackupDir still exists at ${derived.txBackupDir}`);
          }
        }
        await fsyncDir(customPluginsDir);
        await fsyncDir(customDistDir);
      } catch (pubRollErr) {
        console.error("❌ Rollback error on publication files:", pubRollErr);
        if (!rollbackError) rollbackError = pubRollErr;
      }
    }

    if (rollbackError) {
      await txManager.update(async (state) => {
        state.phase = "rollback_failed";
        state.error = {
          message: rollbackError.message,
          stack: rollbackError.stack,
          failedPhase: "rolling_back",
          timestamp: new Date().toISOString(),
        };
      });
      txManager.terminate();
      const err = new Error(`Deployment rollback failed: ${rollbackError.message}`);
      err.outcome = "rollback-failed";
      throw err;
    } else {
      await txManager.update(async (state) => {
        state.phase = "rolled_back";
      });
      txManager.terminate();
      await rm(journalFile, { force: true });
      await fsyncDir(customDistDir);
    }
  };

  // DAG Orchestration
  const dag = new BuildDag({ concurrency: jobsLimit });

  // 1. Fingerprint Node
  dag.addNode("fingerprint", {
    task: async (results, taskOptions) => {
      console.log("🔍 Computing content-based SHA-256 fingerprints across sources and tools...");
      const tStart = Date.now();
      // P1-05: the fingerprint engine resolves the verifying interpreter
      // (and fails fast on enforcement mismatch) before any cache
      // acceptance decision, so warm hits cannot mask a wrong interpreter.
      const fpParsedFlags = options.parsed || {};
      const fingerprints = await computeAllFingerprintsParallel({
        scriptDir: customScriptDir,
        pluginsDir: customPluginsDir,
        targetPlugins,
        jobs: jobsLimit,
        contentRoot: customContentRoot,
        signal: taskOptions?.signal,
        // Phase 2: theme fingerprint follows config.activeTheme (engine falls
        // back to the pre-config legacy default when null).
        activeTheme: effectiveConfig.activeTheme,
        registry: effectiveRegistry,
        phpBin: options.phpBin ?? fpParsedFlags.phpBin ?? null,
        targetPhp: options.targetPhp ?? fpParsedFlags.targetPhp ?? "7.4",
        enforceTargetPhp: Boolean(options.enforceTargetPhp ?? fpParsedFlags.enforceTargetPhp),
      });
      const tElapsed = ((Date.now() - tStart) / 1000).toFixed(2);
      console.log(`✓ Fingerprints computed in ${tElapsed}s (tools: ${fingerprints.tools.slice(0, 8)}..., wpdev: ${fingerprints.wpdev.slice(0, 8)}...)\n`);
      return fingerprints;
    },
  });

  // 2. Plan Node
  dag.addNode("plan", {
    dependencies: ["fingerprint"],
    task: async ({ fingerprint }) => {
      const parsedFlags = options.parsed || {};
      const pluginBuildPlans = {};
      for (const plugin of targetPlugins) {
        pluginBuildPlans[plugin] = makePluginBuildPlan(plugin, parsedFlags);
      }

      return planDependencyGraphBuild({
        targetPlugins,
        previousCache: cache,
        currentFingerprints: {
          tools: fingerprint.tools,
          wpdev: fingerprint.wpdev,
          plugins: fingerprint.plugins,
          toolchain: fingerprint.toolchain,
        },
        mode: activeIsForce ? "force" : (activeIsChanged ? "changed" : "incremental"),
        pluginBuildPlans,
        profile: parsedFlags.profile || (activeIsObfuscate ? "s" : "standalone"),
        options: options.buildOptions || {},
      });
    },
  });

  // 3. Build Nodes per Plugin
  for (const plugin of targetPlugins) {
    dag.addNode(`build:${plugin}`, {
      dependencies: ["plan"],
      task: async ({ plan }, taskOptions) => {
        // Single source of truth: obfuscate flag decides the tier. options.profile
        // alone never flips the tier (prevents clean-plan/S-build divergence).
        const pluginPlan = plan[plugin];
        const parsedFlags = options.parsed || {};
        const pluginBuildPlan = makePluginBuildPlan(plugin, parsedFlags);
        const activeProfile = pluginBuildPlan.capabilities.inlineFramework
          && pluginBuildPlan.capabilities.spaghetti
          && pluginBuildPlan.capabilities.obfuscate
          ? "s"
          : pluginBuildPlan.artifactIdentity.capabilityTag;
        const targetZipPath = path.join(customDistDir, resolveArtifactZipName(pluginBuildPlan));
        const activeSkipZip = Boolean(pluginBuildPlan.skipZip);

        const cachedArtifact = cache.artifacts?.[plugin];
        const expectedProfile = activeProfile;
        // P1-05: resolve this plugin's verifying interpreter before cache
        // acceptance. Enforcement mismatches throw here (fail fast) rather
        // than being bypassed by a warm hit that never reaches the
        // assembler; non-enforced evidence binds the cache decision below.
        const pluginTargetEvidence = await buildTargetPhpEvidence({
          targetPhp: pluginBuildPlan.targetPhp,
          phpBin: pluginBuildPlan.phpBin || undefined,
          enforceTargetPhp: pluginBuildPlan.enforceTargetPhp,
        });
        const cacheValidation = await validateCachedTargetArtifact({
          cacheRecord: cachedArtifact,
          zipPath: targetZipPath,
          consumer: plugin,
          expectedCompositeFingerprint: pluginPlan.compositeFingerprint,
          expectedProfile,
          expectedPlanFingerprint: pluginBuildPlan.artifactIdentity.fingerprint,
          distDir: path.join(customDistDir, plugin),
          skipZip: activeSkipZip,
          expectedTargetPhp: pluginBuildPlan.targetPhp,
          expectedTargetEvidence: pluginTargetEvidence,
        });

        if (!pluginPlan.shouldRebuild && cacheValidation.valid) {
          console.log(`⏩ [${plugin}] SKIP: ${pluginPlan.reason}`);
          // Directory-only mode keeps its no-final-ZIP invariant on a
          // validated cache hit, but only AFTER the cached directory is
          // proven valid: a stale ZIP is never removed on a failed build.
          if (activeSkipZip && fs.existsSync(targetZipPath)) {
            await fs.promises.rm(targetZipPath, { force: true });
          }
          return {
            status: "cached",
            plugin,
            artifactId: cachedArtifact.artifactId,
            composite: pluginPlan.compositeFingerprint,
            planFingerprint: cachedArtifact.planFingerprint || pluginBuildPlan.artifactIdentity.fingerprint,
            profile: activeProfile,
            resolvedProfile: deriveResolvedProfile(pluginBuildPlan.capabilities),
            targetPhp: pluginBuildPlan.targetPhp,
            targetEvidence: cachedArtifact.targetEvidence || pluginTargetEvidence,
            zipSha256: activeSkipZip ? null : cachedArtifact.zipSha256,
            manifestDigest: cachedArtifact.manifestDigest,
            distRoot: path.join(customDistDir, plugin),
            skipZip: activeSkipZip,
          };
        }

        const rebuildReason = pluginPlan.shouldRebuild
          ? pluginPlan.reason
          : (cacheValidation.reason || "Cached inputs matched but ZIP validation failed");
        console.log(`📦 [${plugin}] BUILD: ${rebuildReason}...`);
        const pStart = Date.now();
        if (options.buildCandidate) {
          await options.buildCandidate({
            plugin,
            customContentRoot,
            customDistDir,
            customPluginsDir,
            customScriptDir,
            isObfuscate: pluginBuildPlan.capabilities.obfuscate,
            profile: activeProfile,
            signal: taskOptions?.signal,
          });
        } else {
          await assembleProfileSCandidate({
            contentRoot: customContentRoot,
            consumer: plugin,
            outputDir: customDistDir,
            pluginsDir: customPluginsDir,
            buildPlan: pluginBuildPlan,
            registry: effectiveRegistry,
            isObfuscate: pluginBuildPlan.capabilities.obfuscate,
            profile: activeProfile,
            inlineFramework: pluginBuildPlan.capabilities.inlineFramework,
            spaghetti: pluginBuildPlan.capabilities.spaghetti,
            obfuscate: pluginBuildPlan.capabilities.obfuscate,
            minifyAssets: pluginBuildPlan.assetPolicy.minifyAssets,
            skipZip: pluginBuildPlan.skipZip,
            targetPhp: pluginBuildPlan.targetPhp,
            functionPrefix: pluginBuildPlan.functionPrefix,
            phpBin: pluginBuildPlan.phpBin || undefined,
            enforceTargetPhp: pluginBuildPlan.enforceTargetPhp || undefined,
            signal: taskOptions?.signal,
          });
        }

        if (pluginBuildPlan.skipZip && fs.existsSync(targetZipPath)) {
          await fs.promises.rm(targetZipPath, { force: true });
        }

        if (pluginBuildPlan.skipZip) {
          const distDir = path.join(customDistDir, plugin);
          const manifestPath = path.join(distDir, "release-manifest.json");
          const altManifest = path.join(distDir, "artifact-manifest.json");
          const manifestFile = fs.existsSync(manifestPath) ? manifestPath : altManifest;
          let manifestDigest = null;
          let artifactId = `${plugin}-custom`;
          if (fs.existsSync(manifestFile)) {
            const m = JSON.parse(await fs.promises.readFile(manifestFile, "utf8"));
            manifestDigest = m.manifestDigest;
            artifactId = m.artifactId || artifactId;
          }
          const pElapsed = ((Date.now() - pStart) / 1000).toFixed(2);
          console.log(`  ✓ [${plugin}] Built directory artifact in ${pElapsed}s (skipZip=true).`);
          return {
            status: "rebuilt",
            plugin,
            artifactId,
            composite: pluginPlan.compositeFingerprint,
            planFingerprint: pluginBuildPlan.artifactIdentity.fingerprint,
            profile: activeProfile,
            resolvedProfile: deriveResolvedProfile(pluginBuildPlan.capabilities),
            targetPhp: pluginBuildPlan.targetPhp,
            targetEvidence: pluginTargetEvidence,
            distRoot: distDir,
            manifestDigest,
            zipSha256: null,
            skipZip: true,
          };
        }

        if (!fs.existsSync(targetZipPath)) {
          throw new Error(`Build finished but expected target ZIP does not exist: ${targetZipPath}`);
        }

        const zipBytes = await fs.promises.readFile(targetZipPath);
        const zipSha256 = crypto.createHash("sha256").update(zipBytes).digest("hex");
        const embedded = readEmbeddedManifestFromZip(zipBytes, plugin);
        if (!embedded.valid) {
          throw new Error(`Built candidate ZIP for ${plugin} failed embedded manifest validation: ${embedded.reason}`);
        }
        const pElapsed = ((Date.now() - pStart) / 1000).toFixed(2);
        console.log(`  ✓ [${plugin}] Built and verified in ${pElapsed}s (digest: ${embedded.manifestDigest.slice(0, 8)}...).`);
        return {
          status: "rebuilt",
          plugin,
          artifactId: embedded.artifactId,
          composite: pluginPlan.compositeFingerprint,
          planFingerprint: pluginBuildPlan.artifactIdentity.fingerprint,
          profile: activeProfile,
          resolvedProfile: deriveResolvedProfile(pluginBuildPlan.capabilities),
          targetPhp: pluginBuildPlan.targetPhp,
          targetEvidence: embedded.manifest?.toolchain?.targetEvidence || pluginTargetEvidence,
          zipSha256,
          manifestDigest: embedded.manifestDigest,
        };
      },
    });
  }

  // 4. Test Node
  const buildNodeIds = targetPlugins.map((p) => `build:${p}`);
  dag.addNode("test", {
    dependencies: buildNodeIds,
    task: async ({ fingerprint, plan }, taskOptions) => {
      if (!activeTestMode || activeTestMode === "none") return { selected: 0, skipped: 0, selectedFiles: [], durationMs: 0 };

      if (activeTestMode === "docker-smoke") {
        return { selected: 0, skipped: 0, selectedFiles: [], durationMs: 0, reason: "Docker smoke deferred to post-deploy node" };
      }

      const allTestFiles = fs.readdirSync(path.join(customScriptDir, "tests")).filter((f) => f.endsWith(".test.mjs"));
      const changedKeys = [];
      if (fingerprint.toolchain && fingerprint.toolchain !== cache.toolchain) changedKeys.push("_tools");
      if (fingerprint.wpdev !== cache._wpdev) changedKeys.push("_wpdev");
      if (impactThemeKey && fingerprint.theme !== cache._theme) changedKeys.push(impactThemeKey);

      let toolsNeedFallback = false;
      if (!cache._toolFiles || typeof cache._toolFiles !== "object") {
        toolsNeedFallback = true;
      } else {
        const previousToolFiles = cache._toolFiles || {};
        const currentToolFiles = fingerprint.toolFiles || {};
        const allToolPaths = new Set([...Object.keys(previousToolFiles), ...Object.keys(currentToolFiles)]);
        for (const toolFile of allToolPaths) {
          if (previousToolFiles[toolFile] !== currentToolFiles[toolFile]) {
            const toolKey = `tool:${toolFile}`;
            if (TEST_DEPENDENCY_GRAPH[toolKey]) {
              changedKeys.push(toolKey);
            } else {
              toolsNeedFallback = true;
            }
          }
        }
      }
      if (toolsNeedFallback && fingerprint.tools !== cache._tools) {
        changedKeys.push("_tools");
      }

      const previousTestFiles = cache._testFiles || {};
      const currentTestFiles = fingerprint.testFiles || {};
      for (const testFile of new Set([...Object.keys(previousTestFiles), ...Object.keys(currentTestFiles)])) {
        if (previousTestFiles[testFile] !== currentTestFiles[testFile]) {
          changedKeys.push(testFile);
        }
      }
      for (const p of targetPlugins) {
        const previousArtifact = cache.artifacts?.[p];
        const coverage = computeArtifactTestCoverage({
          consumer: p,
          testEvidenceMap: cache._testEvidence || {},
          testFiles: currentTestFiles,
          toolFiles: fingerprint.toolFiles || {},
          toolchainFingerprint: fingerprint.toolchain || "",
          artifactRecord: previousArtifact || {},
          testMode: activeTestMode,
        });
        if (plan[p].shouldRebuild || !coverage.covered) changedKeys.push(p);
      }

      const impact = resolveImpactedTests({
        changedKeys,
        allTestFiles,
        mode: activeTestMode,
      });

      console.log(`\n========================================`);
      console.log(`🧪 Resolving Test Suite (mode=[${activeTestMode}])...`);
      console.log(`========================================`);
      console.log(`Reason: ${impact.reason}`);
      console.log(`Selected: ${impact.selected.length} files, Skipped: ${impact.skipped.length} files\n`);

      let testDurationMs = 0;
      if (impact.selected.length > 0) {
        const testRes = await runSelectedNodeTests({
          testFiles: impact.selected,
          jobsLimit,
          signal: taskOptions?.signal,
          executor,
          cwd: customContentRoot,
          scriptDir: customScriptDir,
        });
        testDurationMs = testRes.durationMs;
        console.log(testRes.stdout);
        console.log(`  ✓ Selected tests (${impact.selected.length} files) passed.`);
      }

      return {
        selected: impact.selected.length,
        skipped: impact.skipped.length,
        selectedFiles: impact.selected,
        durationMs: testDurationMs,
      };
    },
  });

  // 5. Stage Cache Node
  dag.addNode("plan:cache", {
    dependencies: ["test"],
    task: async (results) => {
      const { fingerprint } = results;
      const testResult = results.test || { selected: 0, skipped: 0, selectedFiles: [], durationMs: 0 };
      const testsActuallyRan = Boolean(
        activeTestMode &&
        activeTestMode !== "none" &&
        activeTestMode !== "docker-smoke" &&
        testResult.selected > 0
      );

      const targetBindings = targetPlugins.map((p) => {
        const bRes = results[`build:${p}`];
        return {
          consumer: p,
          artifactId: bRes?.artifactId || `${p}-profile-s`,
          zipSha256: bRes?.zipSha256 || "",
          compositeFingerprint: bRes?.composite || "",
        };
      });

      const nextTestEvidence = {};
      if (testsActuallyRan) {
        for (const testFile of (testResult.selectedFiles || [])) {
          const testSha = fingerprint.testFiles?.[testFile] || "";
          if (testSha) {
            const depFingerprint = computeTestDependencyFingerprint({
              testFile,
              testFileSha256: testSha,
              toolFiles: fingerprint.toolFiles || {},
              toolchainFingerprint: fingerprint.toolchain || "",
            });

            const allowedArtifacts = new Set(TEST_SPEC_MAP[testFile]?.artifacts || []);
            const testBindings = targetBindings.filter((b) => allowedArtifacts.has(b.consumer));

            nextTestEvidence[testFile] = createTestEvidenceRecord({
              runId: currentRunId,
              transactionId: currentTransactionId,
              testFile,
              testFileSha256: testSha,
              testDependencyFingerprint: depFingerprint,
              toolchainFingerprint: fingerprint.toolchain,
              artifactBindings: testBindings,
              mode: activeTestMode,
              exitStatus: "passed",
              runDurationMs: testResult.durationMs,
            });
          }
        }
      }

      // Retain previous valid test evidence for skipped tests (strictly forbidden in release mode for releaseSameRun tests)
      const previousEvidence = cache._testEvidence || {};
      for (const [testFile, evRecord] of Object.entries(previousEvidence)) {
        if (!nextTestEvidence[testFile]) {
          const spec = TEST_SPEC_MAP[testFile];
          if (activeTestMode === "release" && spec?.releaseSameRun) {
            // Must not retain previous run evidence in release mode
            continue;
          }
          const expectedSha = fingerprint.testFiles?.[testFile];
          const depFingerprint = computeTestDependencyFingerprint({
            testFile,
            testFileSha256: expectedSha || evRecord.testFileSha256,
            toolFiles: fingerprint.toolFiles || {},
            toolchainFingerprint: fingerprint.toolchain || "",
          });
          const allowedArtifacts = new Set(spec?.artifacts || []);
          const expectedBindings = targetBindings.filter((b) => allowedArtifacts.has(b.consumer));

          const val = validateTestEvidenceRecord({
            evidence: evRecord,
            expectedTestFile: testFile,
            expectedTestFileSha256: expectedSha,
            expectedTestDependencyFingerprint: depFingerprint,
            expectedToolchainFingerprint: fingerprint.toolchain,
            expectedArtifactBindings: expectedBindings,
          });
          if (val.valid) {
            nextTestEvidence[testFile] = evRecord;
          }
        }
      }

      const nextCache = {
        schemaVersion: CACHE_SCHEMA_VERSION,
        _tools: fingerprint.tools,
        _toolFiles: fingerprint.toolFiles || {},
        _wpdev: (fingerprint.wpdev && fingerprint.wpdev !== "missing") ? fingerprint.wpdev : "0".repeat(64),
        _theme: (fingerprint.theme && fingerprint.theme !== "missing") ? fingerprint.theme : "0".repeat(64),
        _testFiles: fingerprint.testFiles || {},
        _testEvidence: nextTestEvidence,
        toolchain: fingerprint.toolchain || null,
        artifacts: {},
      };

      for (const p of targetPlugins) {
        const bRes = results[`build:${p}`];
        if (bRes) {
          nextCache[p] = bRes.composite;

          const coverage = computeArtifactTestCoverage({
            consumer: p,
            testEvidenceMap: nextTestEvidence,
            testFiles: fingerprint.testFiles || {},
            toolFiles: fingerprint.toolFiles || {},
            toolchainFingerprint: fingerprint.toolchain || "",
            artifactRecord: {
              artifactId: bRes.artifactId || `${p}-profile-s`,
              zipSha256: bRes.zipSha256,
              compositeFingerprint: bRes.composite,
            },
            testMode: activeTestMode,
            currentTransactionId,
            currentRunId,
          });

          const validationState = coverage.covered ? "tests-passed" : "artifact-verified";

          nextCache.artifacts[p] = createTargetCacheRecord({
            artifactId: bRes.artifactId || `${p}-profile-s`,
            consumer: p,
            sourceFingerprint: fingerprint.plugins[p],
            wpdevFingerprint: (fingerprint.wpdev && fingerprint.wpdev !== "missing") ? fingerprint.wpdev : "0".repeat(64),
            toolsFingerprint: fingerprint.tools,
            themeFingerprint: (fingerprint.theme && fingerprint.theme !== "missing") ? fingerprint.theme : "0".repeat(64),
            toolchainFingerprint: fingerprint.toolchain,
            compositeFingerprint: bRes.composite,
            planFingerprint: bRes.planFingerprint || null,
            profile: bRes.profile || null,
            resolvedProfile: bRes.resolvedProfile || null,
            targetPhp: bRes.targetPhp || null,
            targetEvidence: bRes.targetEvidence || null,
            zipSha256: bRes.zipSha256 || "",
            manifestDigest: bRes.manifestDigest,
            skipZip: Boolean(bRes.skipZip),
            gates: {
              artifactIntegrity: {
                status: (bRes.skipZip ? bRes.manifestDigest : (bRes.zipSha256 && bRes.manifestDigest)) ? "passed" : "pending",
                verifiedAt: new Date().toISOString(),
              },
              testCoverage: {
                status: coverage.covered ? "passed" : (coverage.coveredTests.length > 0 ? "partial" : "none"),
                coveredTests: coverage.coveredTests || [],
                missingTests: coverage.missingTests || [],
                coverageReason: coverage.reason,
              },
              deployment: {
                status: activeShouldDeploy ? "deployed" : "none",
                deployedAt: null,
              },
              runtimeSmoke: {
                status: "none",
                verifiedAt: null,
              },
            },
            validationState,
            testMode: activeTestMode,
            testEvidence: {
              selected: testResult.selected,
              skipped: testResult.skipped,
              coverageReason: coverage.reason,
            },
            outputPaths: {
              profileSZip: path.join(customDistDir, `${p}-profile-s.zip`),
              standardZip: path.join(customDistDir, `${p}.zip`),
            },
          });
        }
      }

      return nextCache;
    },
  });

  // 6. Deploy Nodes
  if (activeShouldDeploy) {
    for (const plugin of targetPlugins) {
      dag.addNode(`deploy:${plugin}`, {
        dependencies: ["plan:cache"],
        task: async (results, taskOptions) => {
          const { fingerprint } = results;
          const stagedCache = results["plan:cache"];
          const bRes = results[`build:${plugin}`];
          const parsedFlags = options.parsed || {};
          const pluginBuildPlan = makePluginBuildPlan(plugin, parsedFlags);
          const targetZipName = resolveArtifactZipName(pluginBuildPlan);
          let deployZip = path.join(customDistDir, targetZipName);
          if (!fs.existsSync(deployZip)) {
            // Only the profile the plan asked for may be deployed: a mismatch
            // means the artifact was built with a different protection level.
            const fallbackZip = fs.existsSync(path.join(customDistDir, `${plugin}.zip`))
              ? path.join(customDistDir, `${plugin}.zip`)
              : null;
            if (fallbackZip) {
              deployZip = fallbackZip;
            }
          }
          if (!fs.existsSync(deployZip)) {
            throw new Error(`Cannot deploy '${plugin}': missing ZIP artifact at ${deployZip}`);
          }

          // Strictly gate deployment on verified test coverage
          const coverage = computeArtifactTestCoverage({
            consumer: plugin,
            testEvidenceMap: stagedCache._testEvidence,
            testFiles: fingerprint.testFiles || {},
            toolFiles: fingerprint.toolFiles || {},
            toolchainFingerprint: fingerprint.toolchain || "",
            artifactRecord: {
              artifactId: bRes?.artifactId || `${plugin}-profile-s`,
              zipSha256: bRes?.zipSha256,
              compositeFingerprint: bRes?.composite,
            },
            testMode: activeTestMode,
            currentTransactionId,
            currentRunId,
          });

          if (!coverage.covered && activeTestMode !== "none") {
            throw new Error(`Cannot deploy '${plugin}': incomplete test coverage (${coverage.reason})`);
          }

          const receiptFile = path.join(customReceiptsDir, `${plugin}.receipt.json`);
          const currentZipBytes = await fs.promises.readFile(deployZip);
          const currentZipSha = crypto.createHash("sha256").update(currentZipBytes).digest("hex");
          const targetDir = path.join(customPluginsDir, plugin);

          // P1-02: the deployment input must be the approved build artifact.
          // Hashing the selected path alone (previous behavior) proved only
          // self-consistency — a stale convenience-alias ZIP with different
          // bytes would deploy code other than the tested candidate. Bind
          // selection to the build result digest + embedded manifest, and
          // carry both into the swap as expectations.
          const deployIdentity = extractDeployIdentityFromZip(currentZipBytes, plugin);
          assertApprovedDeployDigest({
            plugin,
            approvedZipSha256: bRes?.zipSha256 || stagedCache.artifacts?.[plugin]?.zipSha256 || null,
            approvedManifestDigest: bRes?.manifestDigest || stagedCache.artifacts?.[plugin]?.manifestDigest || null,
            actualZipSha256: currentZipSha,
            actualManifestDigest: deployIdentity.manifestDigest,
            // G4: deployment without an approved digest/profile binding is
            // refused outright instead of deploying whatever the fallback
            // filename resolves to.
            requireApproved: true,
            expectedResolvedProfile: bRes?.resolvedProfile || stagedCache.artifacts?.[plugin]?.resolvedProfile || null,
            actualResolvedProfile: deployIdentity.resolvedProfile || null,
          });

          const targetMeta = effectiveRegistry[plugin];
          const bootstrapRelFile = targetMeta?.bootstrapFile || `${plugin}.php`;

          let skipDeploy = false;
          const loadedReceipt = await loadDeployReceiptRecord(receiptFile, plugin, {
            transactionId: null,
            expectedPluginsDir: customPluginsDir,
            registry: effectiveRegistry,
          });
          if (loadedReceipt.status === "valid") {
            const rcpt = loadedReceipt.receipt;
            const bootstrapPath = path.join(targetDir, bootstrapRelFile);
            if (
              !activeIsForce &&
              rcpt.zipSha256 === currentZipSha &&
              rcpt.compositeFingerprint === bRes?.composite &&
              fs.existsSync(targetDir) &&
              fs.existsSync(bootstrapPath)
            ) {
              const tStat = await fs.promises.lstat(targetDir);
              const bStat = await fs.promises.lstat(bootstrapPath);
              if (!tStat.isSymbolicLink() && tStat.isDirectory() && !bStat.isSymbolicLink() && bStat.isFile()) {
                const verifyReport = await verifyArtifactManifest({ rootDir: targetDir, consumer: plugin, profile: activeIsObfuscate ? "Profile S" : "clean" });
                if (
                  verifyReport.status === "valid" &&
                  verifyReport.manifestDigest === rcpt.manifestDigest &&
                  verifyReport.manifestDigest === (bRes?.manifestDigest || stagedCache.artifacts?.[plugin]?.manifestDigest)
                ) {
                  skipDeploy = true;
                }
              }
            }
          } else if (loadedReceipt.status !== "missing") {
            if (activeShouldDeploy || activeTestMode === "release") {
              throw new Error(`Cannot deploy '${plugin}': invalid or corrupted existing receipt (${loadedReceipt.reason})`);
            }
          }

          if (skipDeploy) {
            console.log(`⏩ [${plugin}] DEPLOY SKIP: Already deployed and verified on disk (${currentZipSha.slice(0, 8)}...)`);
            const loadedRcpt = loadedReceipt.receipt;

            // P1-02: matching disk bytes skip the swap, not the runtime
            // proof. When web verification is configured/required, the
            // serving pool must still be proven to execute this candidate
            // within the configured scope — stale OPcache bytecode of an
            // older release at the same path must not pass as deployed.
            const skipRuntimeConfig = resolveRuntimeVerificationConfig({
              runtimeProbe: options.runtimeProbe,
              runtimeRefresh: options.runtimeRefresh,
              runtimeVerificationMode: options.runtimeVerificationMode,
              requireRuntimeVerification: options.requireRuntimeVerification ?? parsedFlags.requireRuntimeVerification,
              runtimeScope: options.runtimeScope || parsedFlags.runtimeScope,
              runtimeProbeTimeoutMs: options.runtimeProbeTimeoutMs,
            });
            if (skipRuntimeConfig.mode === "web") {
              const runtimeEvidence = await verifyDeployedRuntime({
                expectedBuildId: loadedRcpt.buildId || readEmbeddedBuildIdFromDir(targetDir) || deployIdentity.buildId,
                expectedManifestDigest: loadedRcpt.manifestDigest || deployIdentity.manifestDigest,
                consumer: plugin,
                refresh: typeof options.runtimeRefresh === "function" ? options.runtimeRefresh : null,
                probe: options.runtimeProbe,
                scope: skipRuntimeConfig.scope,
                mode: "web",
                timeoutMs: skipRuntimeConfig.timeoutMs,
                signal: taskOptions?.signal,
              });
              loadedRcpt.runtimeVerification = {
                status: runtimeEvidence.status,
                scope: runtimeEvidence.scope,
                buildId: runtimeEvidence.buildId,
                expectedBuildId: runtimeEvidence.expectedBuildId,
                manifestDigest: runtimeEvidence.manifestDigest,
                refreshStatus: runtimeEvidence.refreshStatus,
                probeStatus: runtimeEvidence.probeStatus,
                verifiedAt: runtimeEvidence.verifiedAt,
              };
              if (!loadedRcpt.buildId) loadedRcpt.buildId = runtimeEvidence.buildId;
              console.log(
                `🔎 [${plugin}] Runtime proof current for skipped swap (scope=${runtimeEvidence.scope}, buildId=${runtimeEvidence.buildId})`
              );
            }
            await txManager.update(async (state) => {
              const tgt = state.targets.find((t) => t.consumer === plugin);
              if (tgt) {
                tgt.candidateZipSha = currentZipSha;
                tgt.candidateManifestDigest = bRes?.manifestDigest || stagedCache.artifacts?.[plugin]?.manifestDigest || loadedRcpt.manifestDigest;
              }
            });
            stagedReceipts[plugin] = loadedRcpt;
            return { status: "skipped" };
          }

          const preExisting = fs.existsSync(targetDir);
          const expectedBackupToken = `.${plugin}.backup-${currentTransactionId}`;
          const expectedStagingToken = `.${plugin}.staging-${currentTransactionId}`;

          await txManager.update(async (state) => {
            const tgt = state.targets.find((t) => t.consumer === plugin);
            if (tgt) {
              tgt.candidateZipSha = currentZipSha;
              tgt.candidateManifestDigest = bRes?.manifestDigest || stagedCache.artifacts?.[plugin]?.manifestDigest || null;
            }
          });

          if (injectFailure === "before_swap") {
            throw new Error("Injected failure before deploy swap");
          }

          const deployResult = await atomicDeployPlugin(deployZip, plugin, {
            pluginsDir: customPluginsDir,
            contentRoot: customContentRoot,
            parentLockToken: pipelineLock.token,
            skipPluginLock: true,
            signal: taskOptions?.signal,
            bootstrapFile: bootstrapRelFile,
            preserveBackup: true,
            backupToken: expectedBackupToken,
            stagingToken: expectedStagingToken,
            // Bind the swap to the approved bytes + serving identity; the
            // receipt below records the identity the swap actually deployed.
            expectedZipSha: currentZipSha,
            expectedBuildId: deployIdentity.buildId,
            runtimeProbe: options.runtimeProbe,
            runtimeRefresh: options.runtimeRefresh,
            runtimeScope: options.runtimeScope || parsedFlags.runtimeScope,
            runtimeVerificationMode: options.runtimeVerificationMode,
            requireRuntimeVerification: options.requireRuntimeVerification ?? parsedFlags.requireRuntimeVerification,
            runtimeProbeTimeoutMs: options.runtimeProbeTimeoutMs,
            onPhaseChange: async (newPhase) => {
              await txManager.update(async (state) => {
                const tgt = state.targets.find((t) => t.consumer === plugin);
                if (tgt) {
                  tgt.phase = newPhase;
                }
              });
            },
            healthCheck: async (deployedTargetDir) => {
              const mainPhp = path.join(deployedTargetDir, bootstrapRelFile);
              if (fs.existsSync(mainPhp)) {
                await execFileAsync("php", ["-l", mainPhp], {
                  cwd: deployedTargetDir,
                  signal: taskOptions?.signal,
                });
              }
            },
          });

          if (injectFailure === "during_swap") {
            throw new Error("Injected failure during deploy swap");
          }

          const manifestPath = path.join(targetDir, "artifact-manifest.json");
          const manifestObj = JSON.parse(await fs.promises.readFile(manifestPath, "utf8"));

          const receiptRecord = createDeployReceiptRecord({
            transactionId: currentTransactionId,
            artifactId: bRes?.artifactId || manifestObj.artifactId || `${plugin}-profile-s`,
            consumer: plugin,
            targetPath: targetDir,
            zipSha256: currentZipSha,
            manifestDigest: manifestObj.manifestDigest,
            sourceFingerprint: fingerprint.plugins[plugin],
            wpdevFingerprint: (fingerprint.wpdev && fingerprint.wpdev !== "missing") ? fingerprint.wpdev : "0".repeat(64),
            toolsFingerprint: fingerprint.tools,
            themeFingerprint: (fingerprint.theme && fingerprint.theme !== "missing") ? fingerprint.theme : "0".repeat(64),
            toolchainFingerprint: fingerprint.toolchain,
            compositeFingerprint: bRes?.composite,
            validationState: "deployed",
            buildId: deployResult.buildId || deployIdentity.buildId,
            runtimeVerification: deployResult.runtimeVerification || null,
            planFingerprint: bRes?.planFingerprint || manifestObj.planFingerprint || null,
            predecessorZipSha256:
              loadedReceipt?.status === "valid" ? loadedReceipt.receipt?.zipSha256 || null : null,
          });

          stagedReceipts[plugin] = receiptRecord;
          console.log(`🚀 [${plugin}] DEPLOY: Candidate swapped into staging (receipt staged).`);
          return { status: "deployed", receipt: receiptRecord };
        },
      });
    }
  }

  // 7. Post-Deploy Docker Smoke Node
  if (activeTestMode === "docker-smoke" || activeTestMode === "release") {
    const postDeployDeps = activeShouldDeploy ? targetPlugins.map((p) => `deploy:${p}`) : ["plan:cache"];
    dag.addNode("smoke:docker", {
      dependencies: postDeployDeps,
      task: async (results, taskOptions) => {
        if (injectFailure === "during_smoke") {
          throw new Error("Injected failure during Docker smoke");
        }
        const dockerTest = path.join(customScriptDir, "tests-docker", "docker-runtime-smoke.test.mjs");
        console.log(`\n========================================`);
        console.log(`🧪 Running Docker Runtime Smoke Suite (Post-Deploy)...`);
        console.log(`========================================`);
        const testRes = await execFileAsync(process.execPath, ["--test", dockerTest], {
          cwd: customContentRoot,
          signal: taskOptions?.signal,
          env: {
            ...process.env,
            [pipelineTestModeEnvVar]: activeTestMode,
            WPDEV_PIPELINE_TEST_MODE: activeTestMode,
            [legacyPipelineEnvKey]: activeTestMode,
            ALLOW_DOCKER_SKIP: activeTestMode === "release" ? "0" : (process.env.ALLOW_DOCKER_SKIP || "0"),
          },
        });
        console.log(testRes.stdout);
        console.log(`  ✓ Docker runtime smoke tests completed.`);
        return {
          status: "passed",
          transactionId: currentTransactionId,
          artifacts: Object.fromEntries(
            targetPlugins.map((p) => {
              const b = results[`build:${p}`];
              return [
                p,
                {
                  artifactId: b?.artifactId || `${p}-profile-s`,
                  zipSha256: b?.zipSha256 || "",
                  manifestDigest: b?.manifestDigest || "",
                  compositeFingerprint: b?.composite || "",
                },
              ];
            })
          ),
        };
      },
    });
  }

  // 8. Final Transactional Cache & Receipt Commit Node
  const finalCommitDeps = [];
  if (activeTestMode === "docker-smoke" || activeTestMode === "release") {
    finalCommitDeps.push("smoke:docker");
  } else if (activeShouldDeploy) {
    targetPlugins.forEach((p) => finalCommitDeps.push(`deploy:${p}`));
  } else {
    finalCommitDeps.push("plan:cache");
  }

  dag.addNode("commit:final-cache", {
    dependencies: finalCommitDeps,
    task: async (results) => {
      const stagedCache = structuredClone(results["plan:cache"]);
      const smokeResult = results["smoke:docker"];

      if (smokeResult && (smokeResult.status === "verified" || smokeResult.status === "passed")) {
        for (const plugin of targetPlugins) {
          const artifact = stagedCache.artifacts?.[plugin];
          if (artifact) {
            if (artifact.gates) {
              artifact.gates.runtimeSmoke = {
                status: "passed",
                verifiedAt: new Date().toISOString(),
                transactionId: currentTransactionId,
              };
            }
            artifact.validationState = "runtime-verified";
            artifact.runtimeVerifiedAt = new Date().toISOString();

            if (stagedReceipts[plugin]) {
              stagedReceipts[plugin].validationState = "runtime-verified";
              stagedReceipts[plugin].runtimeVerifiedAt = artifact.runtimeVerifiedAt;
            }
          }
        }
      }

      // Finalize gate states in stagedCache
      for (const plugin of targetPlugins) {
        const artifact = stagedCache.artifacts?.[plugin];
        if (artifact && artifact.gates) {
          const dRes = results[`deploy:${plugin}`];
          if (dRes?.status === "deployed") {
            artifact.gates.deployment = {
              status: "deployed",
              deployedAt: new Date().toISOString(),
            };
          } else if (dRes?.status === "skipped") {
            artifact.gates.deployment = {
              status: "verified-skip",
              deployedAt: null,
            };
          } else if (!activeShouldDeploy) {
            artifact.gates.deployment = {
              status: "not-requested",
              deployedAt: null,
            };
          }
        }
      }

      // Multi-file Transactional Commit
      const txStagingDir = path.join(customDistDir, `.tx-staging-${currentTransactionId}`);
      const txBackupDir = path.join(customDistDir, `.tx-backup-${currentTransactionId}`);
      await mkdir(txStagingDir, { recursive: true });
      await mkdir(txBackupDir, { recursive: true });

      const stagedReceiptsDir = path.join(txStagingDir, ".deploy-receipts");
      const backupReceiptsDir = path.join(txBackupDir, ".deploy-receipts");
      await mkdir(stagedReceiptsDir, { recursive: true });
      await mkdir(backupReceiptsDir, { recursive: true });

      const publicationReceipts = {};

      // 1. Stage receipts and capture backup states
      for (const [p, receipt] of Object.entries(stagedReceipts)) {
        const destReceiptFile = path.join(customReceiptsDir, `${p}.receipt.json`);
        const bkpReceiptFile = path.join(backupReceiptsDir, `${p}.receipt.json`);
        const stagedReceiptFile = path.join(stagedReceiptsDir, `${p}.receipt.json`);

        let existedBefore = false;
        let preDigest = null;
        let backupStatus = "absent";

        if (fs.existsSync(destReceiptFile)) {
          const destBytes = await readFile(destReceiptFile);
          preDigest = crypto.createHash("sha256").update(destBytes).digest("hex");
          await copyFile(destReceiptFile, bkpReceiptFile);
          existedBefore = true;
          backupStatus = "backed_up";
        }

        const wrRes = await writeAtomicCacheFile(stagedReceiptFile, receipt);
        if (wrRes.outcome !== "committed-durable") {
          throw new Error(`Failed to write staged receipt for ${p} (outcome: ${wrRes.outcome})`);
        }
        const stagedBytes = await readFile(stagedReceiptFile);
        const stagedDigest = crypto.createHash("sha256").update(stagedBytes).digest("hex");

        // A verified-skip re-publishes the receipt that already describes the
        // deployed bytes (optionally with refreshed runtime evidence). Its
        // transactionId belongs to the deployment that produced those bytes;
        // requiring the current id would reject every no-op re-deploy. The
        // receipt was already validated against the target and approved
        // digest in the deploy node, so the identity check stays off only for
        // skipped targets.
        const deploySkipped = results[`deploy:${p}`]?.status === "skipped";
        const loaded = await loadDeployReceiptRecord(stagedReceiptFile, p, {
          transactionId: deploySkipped ? null : currentTransactionId,
          expectedPluginsDir: customPluginsDir,
          artifactId: receipt.artifactId,
          registry: effectiveRegistry,
        });
        if (loaded.status !== "valid") {
          throw new Error(`Staged receipt validation failed for ${p}: ${loaded.reason}`);
        }

        publicationReceipts[p] = {
          consumer: p,
          existedBefore,
          preDigest,
          backupStatus,
          stagedDigest,
          publishStatus: "staged",
          finalDigest: null,
        };
      }

      // 2. Stage cache and capture backup state
      const stagedCacheFile = path.join(txStagingDir, ".build-cache.json");
      const bkpCacheFile = path.join(txBackupDir, ".build-cache.json");

      let cacheExistedBefore = false;
      let cachePreDigest = null;
      let cacheBackupStatus = "absent";

      if (fs.existsSync(customCacheFile)) {
        const cacheBytes = await readFile(customCacheFile);
        cachePreDigest = crypto.createHash("sha256").update(cacheBytes).digest("hex");
        await copyFile(customCacheFile, bkpCacheFile);
        cacheExistedBefore = true;
        cacheBackupStatus = "backed_up";
      }

      const wcRes = await writeAtomicCacheFile(stagedCacheFile, stagedCache);
      if (wcRes.outcome !== "committed-durable") {
        throw new Error(`Failed to write staged cache (outcome: ${wcRes.outcome})`);
      }
      const stagedCacheBytes = await readFile(stagedCacheFile);
      const stagedCacheDigest = crypto.createHash("sha256").update(stagedCacheBytes).digest("hex");

      const loadedCache = await loadBuildCacheRecord(stagedCacheFile, {
        expectedConsumers: targetPlugins,
        expectedDistDir: customDistDir,
      });
      if (loadedCache.status !== "valid") {
        throw new Error(`Staged cache validation failed: ${loadedCache.reason}`);
      }

      const publicationCache = {
        existedBefore: cacheExistedBefore,
        preDigest: cachePreDigest,
        backupStatus: cacheBackupStatus,
        stagedDigest: stagedCacheDigest,
        publishStatus: "staged",
        finalDigest: null,
      };

      if (injectFailure === "during_commit" || injectFailure === "during_commit_staging") {
        throw new Error("Injected failure during final commit");
      }

      // Update journal: publishing
      await txManager.update(async (state) => {
        state.phase = "publishing";
        state.publication.receipts = publicationReceipts;
        state.publication.cache = publicationCache;
      });

      if (injectFailure === "during_publication_receipts") {
        throw new Error("Injected failure during publication of receipts");
      }

      // 3. Atomically publish receipts in deterministic alphabetical order
      if (activeShouldDeploy) {
        await mkdir(customReceiptsDir, { recursive: true });
        const orderedReceiptConsumers = Object.keys(stagedReceipts).sort();
        for (const p of orderedReceiptConsumers) {
          const stagedReceiptFile = path.join(stagedReceiptsDir, `${p}.receipt.json`);
          const destReceiptFile = path.join(customReceiptsDir, `${p}.receipt.json`);

          await txManager.update(async (state) => {
            state.publication.receipts[p].publishStatus = "publishing";
          });

          await rename(stagedReceiptFile, destReceiptFile);
          await fsyncDir(customReceiptsDir);

          await txManager.update(async (state) => {
            state.publication.receipts[p].publishStatus = "published";
            state.publication.receipts[p].finalDigest = state.publication.receipts[p].stagedDigest;
          });
        }
      }

      if (injectFailure === "during_publication_cache") {
        throw new Error("Injected failure during publication of cache");
      }

      // 4. Atomically publish cache
      await txManager.update(async (state) => {
        state.publication.cache.publishStatus = "publishing";
      });

      await rename(stagedCacheFile, customCacheFile);
      await fsyncDir(customDistDir);

      await txManager.update(async (state) => {
        state.publication.cache.publishStatus = "published";
        state.publication.cache.finalDigest = state.publication.cache.stagedDigest;
        state.phase = "committed";
      });

      for (const p of targetPlugins) {
        const profileSZip = path.join(customDistDir, `${p}-profile-s.zip`);
        const spaghettiZip = path.join(customDistDir, `${p}-standalone-spaghetti.zip`);
        const standardZip = path.join(customDistDir, `${p}.zip`);
        let candidateZip = null;
        try {
          const plannedProfile = resolveReleaseProfile(p, effectiveRegistry[p], routedProfileOverride);
          if (plannedProfile === "s") {
            candidateZip = fs.existsSync(profileSZip) ? profileSZip : null;
          } else if (plannedProfile === "spaghetti" || plannedProfile === "standalone-spaghetti") {
            candidateZip = fs.existsSync(spaghettiZip) ? spaghettiZip : null;
          } else {
            // standalone / clean: standardZip is ALREADY the canonical target. Never alias from spaghetti!
            candidateZip = null;
            if (fs.existsSync(spaghettiZip)) {
              await fs.promises.rm(spaghettiZip, { force: true });
            }
          }
        } catch {
          candidateZip = null;
        }
        if (candidateZip && fs.existsSync(candidateZip) && candidateZip !== standardZip) {
          // Atomic alias publish: temp file + rename + fsync so an interrupted
          // copy can never leave a truncated live `{p}.zip`.
          const tmpAlias = path.join(customDistDir, `.${p}.zip.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
          await copyFile(candidateZip, tmpAlias);
          await rename(tmpAlias, standardZip);
          await fsyncDir(customDistDir);
        }
      }

      if (injectFailure === "during_cleanup") {
        throw new Error("Injected failure during cleanup");
      }

      // 5. Remove backups only after durable disk write of cache and receipts
      if (activeShouldDeploy) {
        const snap = txManager.getSnapshot();
        const derived = deriveJournalPaths({ journal: snap, pluginsDir: customPluginsDir, distDir: customDistDir, registry: effectiveRegistry });
        for (const target of derived.targets) {
          if (target.backupDir && fs.existsSync(target.backupDir)) {
            await rm(target.backupDir, { recursive: true, force: true });
            if (fs.existsSync(target.backupDir)) {
              throw new Error(`Failed to remove backup directory during cleanup: ${target.backupDir}`);
            }
          }
          if (target.stagingDir && fs.existsSync(target.stagingDir)) {
            await rm(target.stagingDir, { recursive: true, force: true });
            if (fs.existsSync(target.stagingDir)) {
              throw new Error(`Failed to remove staging directory during cleanup: ${target.stagingDir}`);
            }
          }
        }
      }

      if (fs.existsSync(txStagingDir)) {
        await rm(txStagingDir, { recursive: true, force: true });
        if (fs.existsSync(txStagingDir)) {
          throw new Error(`Failed to remove staging directory during cleanup: ${txStagingDir}`);
        }
      }
      if (fs.existsSync(txBackupDir)) {
        await rm(txBackupDir, { recursive: true, force: true });
        if (fs.existsSync(txBackupDir)) {
          throw new Error(`Failed to remove backup directory during cleanup: ${txBackupDir}`);
        }
      }
      await fsyncDir(customDistDir);

      await txManager.update(async (state) => {
        state.publication.backupsPurged = true;
        state.phase = "cleanup_complete";
      });
      txManager.terminate();
      if (fs.existsSync(journalFile)) {
        await rm(journalFile, { force: true });
      }

      // Phase 6: mirror canonical dist/*.zip artifacts to deploy-artifacts
      // (when the directory exists) via atomic write-to-temp-then-rename, and
      // sweep stale *.tmp-* leftovers from both locations.
      await syncDistToDeployArtifacts(customDistDir, {
        contentRoot: customContentRoot,
        deployArtifactsDir: options.deployArtifactsDir,
        expectedZipSha256: Object.values(stagedReceipts)
          .map((r) => r?.zipSha256)
          .filter((d) => typeof d === "string" && d.length > 0),
      });

      console.log(`\n✓ Transaction committed successfully (${currentTransactionId}). All receipts, cache, and targets durable.`);
      return stagedCache;
    },
  });

    const dagResults = await dag.run();
    return dagResults;
  } catch (err) {
    if (activeShouldDeploy || fs.existsSync(journalFile)) {
      await rollbackDeployment(err);
    }
    throw err;
  } finally {
    await pipelineLock.release().catch(() => {});
  }
}

export async function runDirectDeployTransaction({
  zipPath,
  pluginSlug,
  options = {},
}) {
  if (!zipPath || !fs.existsSync(zipPath)) {
    throw new Error(`Plugin ZIP archive not found at '${zipPath}'`);
  }
  if (!pluginSlug || !isValidConsumerName(pluginSlug)) {
    throw new Error(`Invalid plugin slug '${pluginSlug}': must be a safe lowercase alphanumeric kebab-case slug`);
  }

  const contentRoot = canonicalizePath(
    options.contentRoot
      ? path.resolve(options.contentRoot)
      : options.pluginsDir
        ? path.dirname(path.resolve(options.pluginsDir))
        : defaultContentRoot()
  );
  const pluginsDir = canonicalizePath(
    options.pluginsDir
      ? path.resolve(options.pluginsDir)
      : path.join(contentRoot, "plugins")
  );
  const distDir = canonicalizePath(options.distDir || path.join(contentRoot, "dist"));
  const receiptsDir = canonicalizePath(options.receiptsDir || path.join(distDir, ".deploy-receipts"));
  const journalFile = path.join(distDir, ".deploy-journal.json");

  await fs.promises.mkdir(distDir, { recursive: true });
  await fs.promises.mkdir(receiptsDir, { recursive: true });
  await fs.promises.mkdir(pluginsDir, { recursive: true });

  const transactionLockFile = path.join(distDir, ".transaction.deploy.lock");
  const lock = await acquireInterProcessLock({
    lockFile: transactionLockFile,
    resourceName: `direct-deploy-${pluginSlug}`,
    signal: options.signal,
  });

  try {
    // Phase 2: known-consumer set comes from the injected registry when
    // present, otherwise the legacy frozen TARGET_REGISTRY.
    const directKnownConsumers = new Set(Object.keys(options.registry || TARGET_REGISTRY));
    const recResult = await recoverInterruptedDeployment({
      journalFile,
      pluginsDir,
      distDir,
      logger: options.logger || console,
      allowExternalConsumers: options.allowExternalConsumers ?? (!directKnownConsumers.has(pluginSlug)),
      registry: options.registry || null,
      runtimeProbe: options.runtimeProbe || null,
      runtimeRefresh: options.runtimeRefresh || null,
      runtimeScope: options.runtimeScope || "local",
      runtimeProbeTimeoutMs: options.runtimeProbeTimeoutMs || 15000,
    });
    if (recResult.recovered && typeof options.onRecovered === "function") {
      await options.onRecovered(recResult);
    }

    const zipBytes = await fs.promises.readFile(zipPath);
    const zipSha256 = crypto.createHash("sha256").update(zipBytes).digest("hex");

    // P1-02: bind the caller-audited bytes to the journaled bytes. The CLI
    // audits a ZIP file, then this transaction re-reads it; without pinning
    // the digest here, a changed file between audit and journal would
    // deploy unaudited bytes under the audited identity.
    if (options.expectedZipSha256 && options.expectedZipSha256 !== zipSha256) {
      throw new Error(
        `Direct deploy input digest mismatch: caller pinned ${options.expectedZipSha256} but ZIP at '${zipPath}' hashes to ${zipSha256} — refusing to journal unpinned bytes`
      );
    }

    // Runtime verification config must resolve before the journal exists.
    const runtimeConfig = resolveRuntimeVerificationConfig(options);

    let candidateManifestDigest = null;
    let candidateBuildId = null;
    let candidatePlanFingerprint = null;
    try {
      const embedded = readEmbeddedManifestFromZip(zipBytes, pluginSlug);
      if (embedded?.manifest?.manifestDigest) {
        candidateManifestDigest = embedded.manifest.manifestDigest;
      }
      if (embedded?.manifest?.buildId) {
        candidateBuildId = embedded.manifest.buildId;
      }
      if (embedded?.manifest?.planFingerprint) {
        candidatePlanFingerprint = embedded.manifest.planFingerprint;
      }
    } catch {}
    if (!candidateManifestDigest || typeof candidateManifestDigest !== "string" || !/^[a-f0-9]{64}$/i.test(candidateManifestDigest)) {
      candidateManifestDigest = zipSha256;
    }
    if (options.expectedBuildId && candidateBuildId && options.expectedBuildId !== candidateBuildId) {
      throw new Error(
        `Direct deploy build identity mismatch: caller expected '${options.expectedBuildId}' but ZIP embeds '${candidateBuildId}'`
      );
    }
    candidateBuildId = options.expectedBuildId || candidateBuildId;

    const targetDir = path.join(pluginsDir, pluginSlug);
    const preExisting = fs.existsSync(targetDir);

    // Receipt publication bookkeeping shared with the catch path (G5):
    // declared before the try so post-swap/pre-commit failures can revert
    // a published receipt to the predecessor state before the journal is
    // marked rolled_back.
    let receiptPublished = false;
    let receiptPreBytes = null;
    const receiptFileForRevert = path.join(receiptsDir, `${pluginSlug}.receipt.json`);

    const txId = `tx-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const backupToken = `.${pluginSlug}.backup-${txId}`;
    const stagingToken = `.${pluginSlug}.staging-${txId}`;
    // Publication backups live under the journal's tx backup dir. The
    // journal records `backed_up` below, and startup recovery restores
    // from exactly these paths after a crash in the publishing window.
    const txBackupDir = path.join(distDir, `.tx-backup-${txId}`);

    // Raw-byte durable write: recovery verifies the backup digest against
    // the predecessor's preDigest, so the bytes must be preserved exactly
    // (writeAtomicCacheFile would re-serialize JSON and change the digest).
    const writeDurableBytes = async (filePath, bytes) => {
      await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
      const handle = await fs.promises.open(filePath, "w", 0o644);
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fsyncDir(path.dirname(filePath));
    };

    const initialTxContext = {
      schemaVersion: DEPLOY_JOURNAL_SCHEMA_VERSION,
      txId,
      revision: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      phase: "prepared",
      targets: [
        {
          consumer: pluginSlug,
          preExisting,
          phase: "prepared",
          backupToken,
          stagingToken,
          candidateZipSha: zipSha256,
          candidateManifestDigest,
        },
      ],
      publication: {
        receipts: {},
        cache: null,
        backupsPurged: false,
      },
      error: null,
    };

    const txManager = new TransactionJournalManager({
      journalFile,
      distDir,
      initialJournal: initialTxContext,
      // Phase 2: registry-aware journal validation when the caller provides one.
      registry: options.registry || null,
      allowExternalConsumers: options.allowExternalConsumers ?? true,
    });
    await txManager.update(async () => {});

    let deployResult;
    try {
      deployResult = await atomicDeployPlugin(zipPath, pluginSlug, {
        ...options,
        contentRoot,
        pluginsDir,
        backupToken,
        stagingToken,
        parentLockToken: lock.token,
        skipPluginLock: true,
        // Bind the deployed bytes to the digest recorded in journal/receipt.
        // atomicDeployPlugin re-reads the file and fails closed on mismatch,
        // closing the read -> deploy TOCTOU window.
        expectedZipSha: zipSha256,
        expectedBuildId: candidateBuildId,
        // P1-02: ALWAYS retain the inner backup until the outer journal
        // commits. The previous default purged it at the inner swap's own
        // commit point, so a receipt/journal failure after the swap left
        // the new version live with no rollback copy. Post-commit purge
        // happens below once the durable commit is recorded.
        preserveBackup: true,
        onPhaseChange: async (newPhase) => {
          await txManager.update(async (state) => {
            const tgt = state.targets[0];
            if (tgt) {
              tgt.phase = newPhase;
            }
          });
          if (typeof options.onPhaseChange === "function") {
            await options.onPhaseChange(newPhase);
          }
        },
      });

      if (options.injectFailure === "after_swap_before_receipt") {
        throw new Error("Injected failure after swap, before receipt publish");
      }

      const receiptData = createDeployReceiptRecord({
        consumer: pluginSlug,
        zipSha256,
        manifestDigest: candidateManifestDigest,
        targetPath: targetDir,
        transactionId: txId,
        buildId: deployResult.buildId || candidateBuildId,
        runtimeVerification: deployResult.runtimeVerification || null,
        planFingerprint: candidatePlanFingerprint,
        predecessorZipSha256: (() => {
          try {
            const existing = JSON.parse(fs.readFileSync(receiptFileForRevert, "utf8"));
            return existing?.zipSha256 && existing.zipSha256 !== zipSha256 ? existing.zipSha256 : null;
          } catch {
            return null;
          }
        })(),
      });

      const receiptFile = path.join(receiptsDir, `${pluginSlug}.receipt.json`);
      let receiptExistedBefore = false;
      let receiptPreDigest = null;
      let receiptBackupStatus = "absent";
      if (fs.existsSync(receiptFile)) {
        const destBytes = await fs.promises.readFile(receiptFile);
        receiptPreDigest = crypto.createHash("sha256").update(destBytes).digest("hex");
        receiptExistedBefore = true;
        receiptBackupStatus = "backed_up";
        receiptPreBytes = destBytes;
        // The journal below promises this backup exists; create it before
        // the promise is durable, or recovery cannot restore the receipt.
        await writeDurableBytes(
          path.join(txBackupDir, ".deploy-receipts", `${pluginSlug}.receipt.json`),
          destBytes,
        );
      }

      const receiptBytes = Buffer.from(JSON.stringify(receiptData, null, 2), "utf8");
      const stagedReceiptDigest = crypto.createHash("sha256").update(receiptBytes).digest("hex");

      const customCacheFile = path.join(distDir, ".build-cache.json");
      let cacheExistedBefore = false;
      let cachePreDigest = null;
      let cacheBackupStatus = "absent";
      let cacheStagedDigest = "0".repeat(64);
      if (fs.existsSync(customCacheFile)) {
        const cBytes = await fs.promises.readFile(customCacheFile);
        cachePreDigest = crypto.createHash("sha256").update(cBytes).digest("hex");
        cacheStagedDigest = cachePreDigest;
        cacheExistedBefore = true;
        cacheBackupStatus = "backed_up";
        await writeDurableBytes(path.join(txBackupDir, ".build-cache.json"), cBytes);
      }

      await txManager.update(async (state) => {
        state.phase = "publishing";
        state.publication.receipts[pluginSlug] = {
          consumer: pluginSlug,
          existedBefore: receiptExistedBefore,
          preDigest: receiptPreDigest,
          backupStatus: receiptBackupStatus,
          stagedDigest: stagedReceiptDigest,
          publishStatus: "publishing",
          finalDigest: null,
        };
        state.publication.cache = {
          existedBefore: cacheExistedBefore,
          preDigest: cachePreDigest,
          backupStatus: cacheBackupStatus,
          stagedDigest: cacheStagedDigest,
          publishStatus: "publishing",
          finalDigest: null,
        };
      });

      await writeAtomicCacheFile(receiptFile, receiptData);
      receiptPublished = true;
      await fsyncDir(receiptsDir);

      if (options.injectFailure === "after_receipt_before_commit") {
        throw new Error("Injected failure after receipt publish, before journal commit");
      }

      await txManager.update(async (state) => {
        state.phase = "committed";
        state.publication.receipts[pluginSlug].publishStatus = "published";
        state.publication.receipts[pluginSlug].finalDigest = stagedReceiptDigest;
        state.publication.cache.publishStatus = "published";
        state.publication.cache.finalDigest = cacheStagedDigest;
      });

      // Forward-only cleanup AFTER the durable commit: purge the retained
      // inner backup unless the caller asked to preserve it. A purge
      // failure cannot fail the deploy — the journal stays on disk for
      // inspection and the backup path is handed back to the caller.
      let cleanupComplete = true;
      if (!options.preserveBackup && deployResult.backupDir) {
        try {
          await fs.promises.rm(deployResult.backupDir, { recursive: true, force: true });
          await fsyncDir(pluginsDir);
        } catch (purgeErr) {
          cleanupComplete = false;
          console.warn(
            `WARNING: Post-commit backup purge failed for ${pluginSlug} at ${deployResult.backupDir}: ${purgeErr.message}`
          );
        }
      }

      if (!options.preserveBackup) {
        await txManager.update(async (state) => {
          state.publication.backupsPurged = cleanupComplete;
          state.phase = "cleanup_complete";
        });
      }

      txManager.terminate();
      if (!options.preserveBackup && cleanupComplete && fs.existsSync(journalFile)) {
        await fs.promises.rm(journalFile, { force: true });
      }
      // Publication backups are consumed by the durable commit; nothing
      // references them anymore (a leftover is also swept by recovery).
      await fs.promises.rm(txBackupDir, { recursive: true, force: true }).catch(() => {});

      return {
        success: true,
        deployedTargetDir: deployResult.deployedTargetDir,
        backupDir: options.preserveBackup || !cleanupComplete ? deployResult.backupDir : null,
        txId,
        receiptFile,
        zipSha256,
        manifestDigest: candidateManifestDigest,
        buildId: deployResult.buildId || candidateBuildId,
        runtimeVerification: deployResult.runtimeVerification || null,
      };
    } catch (deployErr) {
      // P1-02: a failure after the inner swap but before the durable commit
      // restores the predecessor NOW — the retained backup exists for
      // exactly this window. Disk restore is followed by a fresh-context
      // serving-runtime probe of the predecessor when web mode is active;
      // disk-only restoration is recorded as recovery-needed, never as
      // proven recovery. Journal transitions rolling_back -> rolled_back
      // make the next startup recovery a no-op instead of a rediscovery.
      let runtimeRecovery = deployErr.runtimeRecovery || null;
      try {
        const topPhase = typeof txManager.getSnapshot === "function" ? txManager.getSnapshot()?.phase : null;
        if (topPhase !== "committed" && topPhase !== "cleanup_complete") {
          const backupPath = path.join(pluginsDir, backupToken);
          const targetNow = deployResult?.deployedTargetDir || targetDir;
          const backupExistsNow = fs.existsSync(backupPath);
          const targetExistsNow = fs.existsSync(targetNow);
          let targetManifestDigest = null;
          if (targetExistsNow) {
            try {
              const targetReport = await verifyArtifactManifest({ rootDir: targetNow, consumer: pluginSlug });
              targetManifestDigest = targetReport.manifestDigest || null;
            } catch {}
          }
          const candidateOnDisk = targetManifestDigest !== null && targetManifestDigest === candidateManifestDigest;
          let previousBuildId = backupExistsNow ? readEmbeddedBuildIdFromDir(backupPath) : null;

          const markRollingBack = () =>
            txManager.update(async (state) => {
              state.phase = "rolling_back";
              if (state.targets?.[0]) state.targets[0].phase = "rolling_back";
              state.error = { message: deployErr.message, phase: "rolling_back" };
            });

          let restoredStatus = null;
          if (backupExistsNow) {
            previousBuildId = previousBuildId || readEmbeddedBuildIdFromDir(backupPath);
            await markRollingBack();
            if (targetExistsNow) {
              await fs.promises.rm(targetNow, { recursive: true, force: true });
            }
            await fs.promises.rename(backupPath, targetNow);
            await fsyncDir(pluginsDir);
            restoredStatus = "restored";
          } else if (candidateOnDisk && !preExisting) {
            // First install, post-swap/pre-commit failure: there is no
            // predecessor to restore, so the candidate must come back off
            // disk now instead of serving rejected bytes (G5).
            await markRollingBack();
            await fs.promises.rm(targetNow, { recursive: true, force: true });
            await fsyncDir(pluginsDir);
            restoredStatus = "removed-first-install";
          } else if (candidateOnDisk) {
            runtimeRecovery = {
              status: "recovery-needed",
              previousBuildId: null,
              error: "candidate bytes on disk without a retained backup; journal recovery required",
            };
          } else if (!preExisting && !targetExistsNow) {
            await markRollingBack();
            restoredStatus = "removed-first-install";
          } else if (preExisting && targetExistsNow) {
            // Inner rollback already restored the predecessor (backup
            // consumed) or the swap never happened; predecessor untouched.
            previousBuildId = previousBuildId || readEmbeddedBuildIdFromDir(targetNow);
            await markRollingBack();
            restoredStatus = "restored";
          }

          if (restoredStatus) {
            let recoveryStatus = restoredStatus === "removed-first-install" ? "no-predecessor" : "restored";
            let recoveryBuildId = null;
            let recoveryError = null;
            if (
              runtimeConfig.mode === "web" &&
              restoredStatus === "restored" &&
              typeof options.runtimeProbe === "function"
            ) {
              const recoveryController = new AbortController();
              const recoveryTimer = setTimeout(() => recoveryController.abort(), runtimeConfig.timeoutMs);
              try {
                const recoveryEvidence = await verifyDeployedRuntime({
                  expectedBuildId: previousBuildId,
                  consumer: pluginSlug,
                  refresh: typeof options.runtimeRefresh === "function" ? options.runtimeRefresh : null,
                  probe: options.runtimeProbe,
                  scope: runtimeConfig.scope,
                  mode: "web",
                  timeoutMs: runtimeConfig.timeoutMs,
                  signal: recoveryController.signal,
                });
                recoveryBuildId = recoveryEvidence.buildId;
                recoveryStatus = previousBuildId ? "recovered-verified" : "recovered-unverified";
              } catch (recoveryProbeErr) {
                recoveryStatus = "recovery-needed";
                recoveryError = recoveryProbeErr.message;
              } finally {
                clearTimeout(recoveryTimer);
              }
            }
            // Revert a published receipt BEFORE marking the journal
            // rolled_back, so disk, receipt, and journal agree on the
            // predecessor state (G5). Startup recovery only reverts
            // receipts for uncommitted phases; once rolled_back is
            // recorded it trusts this in-process revert.
            if (receiptPublished) {
              try {
                if (receiptPreBytes) {
                  await writeAtomicCacheFile(receiptFileForRevert, JSON.parse(receiptPreBytes.toString("utf8")));
                } else {
                  await fs.promises.rm(receiptFileForRevert, { force: true });
                }
                await fsyncDir(receiptsDir);
                receiptPublished = false;
              } catch (revertErr) {
                console.warn(`WARNING: Failed to revert deploy receipt for ${pluginSlug}: ${revertErr.message}`);
              }
            }
            await txManager
              .update(async (state) => {
                state.phase = "rolled_back";
                state.error = { message: deployErr.message, phase: "rolling_back", runtimeRecovery: recoveryStatus };
              })
              .catch(() => {});
            runtimeRecovery = {
              status: recoveryStatus,
              previousBuildId,
              buildId: recoveryBuildId,
              ...(recoveryError ? { error: recoveryError } : {}),
            };
          }
        }
      } catch {
        // Journal startup recovery remains the fallback; never mask the
        // original deploy error with a recovery-bookkeeping failure.
      }

      if (runtimeRecovery && !deployErr.runtimeRecovery) {
        deployErr.runtimeRecovery = runtimeRecovery;
      }
      await txManager.update(async (state) => {
        state.error = {
          message: deployErr.message,
          phase: state.phase,
          runtimeRecovery: runtimeRecovery?.status || null,
        };
      }).catch(() => {});
      txManager.terminate();
      throw deployErr;
    }
  } finally {
    await lock.release().catch(() => {});
  }
}

async function main(options = {}) {
  const parsed = options.parsed || parsePipelineArgs(process.argv);
  const jobsLimit = parsed.jobsLimit;
  const activeIsChanged = options.overrideChanged !== undefined ? options.overrideChanged : parsed.isChanged;
  const activeTestMode = options.overrideTestMode !== undefined ? options.overrideTestMode : parsed.testMode;
  const activeIsForce = options.overrideForce !== undefined ? options.overrideForce : parsed.isForce;
  const activeShouldDeploy = options.overrideDeploy !== undefined ? options.overrideDeploy : parsed.shouldDeploy;

  // Phase 2: resolve the target list from the config-driven registry (loaded
  // once here and reused by the orchestration below). An explicit
  // --target(s) filter always wins; otherwise the registry decides.
  const mainContentRoot = options.contentRoot || parsed.contentRoot || (parsed.pluginsDir ? path.resolve(parsed.pluginsDir, "..") : defaultContentRoot());
  const mainConfigPath = options.configPath || parsed.configPath || resolveBuildConfigPath(process.argv, process.env, mainContentRoot);
  const mainBundle = options.pipelineRegistry || (await loadPipelineRegistry({ configPath: mainConfigPath, contentRoot: mainContentRoot }));
  const mainRegistry = options.registry || mainBundle.registry || TARGET_REGISTRY;
  const targetPlugins = parsed.targetPlugins || options.targetPlugins || resolveTargetPlugins(mainRegistry);

  console.log("================================================================================");
  console.log("🚀 STARTING CENTRAL STANDALONE PLUGINS BUILD PIPELINE");
  console.log("================================================================================");
  if (mainConfigPath) {
    console.log(`Build config: ${mainConfigPath}`);
  }
  console.log(`Target plugins: ${targetPlugins.join(", ")}`);
  console.log(`Auto-deploy to local plugins dir: ${activeShouldDeploy ? "YES" : "NO"}`);
  console.log(`Build mode: ${activeIsForce ? "FORCE" : (activeIsChanged ? "CHANGED-ONLY" : "INCREMENTAL")}`);
  console.log(`Concurrency limit (jobs): ${jobsLimit}`);
  console.log(`Protection profile: ${parsed.profile || "clean"} (obfuscate=${Boolean(parsed.isObfuscate)})`);
  console.log(`Test mode: ${activeTestMode || "NONE"}\n`);

  const startTime = Date.now();
  const dagResults = await runPipelineOrchestration({
    contentRoot: mainContentRoot,
    parsed,
    jobsLimit,
    targetPlugins,
    configPath: mainConfigPath,
    registry: mainRegistry,
    pipelineRegistry: mainBundle,
    deployArtifactsDir: options.deployArtifactsDir,
    overrideChanged: activeIsChanged,
    overrideTestMode: activeTestMode,
    overrideForce: activeIsForce,
    overrideDeploy: activeShouldDeploy,
    distDir: parsed.distDir,
    pluginsDir: parsed.pluginsDir,
    cacheFile: parsed.cacheFile,
    receiptsDir: parsed.receiptsDir,
    inlineFramework: parsed.hasExplicitProfile ? parsed.inlineFramework : undefined,
    spaghetti: parsed.hasExplicitProfile ? parsed.spaghetti : undefined,
    obfuscate: parsed.hasExplicitProfile ? parsed.obfuscate : undefined,
    minifyAssets: parsed.minifyAssets,
    skipZip: parsed.skipZip,
    targetPhp: parsed.targetPhp,
    phpBin: parsed.phpBin,
    enforceTargetPhp: parsed.enforceTargetPhp,
    frameworkFlatten: parsed.frameworkFlatten,
    frameworkStrip: parsed.frameworkStrip,
    frameworkMangle: parsed.frameworkMangle,
    stripComments: parsed.stripComments,
    // G1: pipeline CLI constructs the serving-runtime adapters so web
    // verification is reachable from the central CLI, not only
    // programmatically. Parse-time validation already guarantees a
    // health URL exists whenever web proof is required/selected.
    runtimeProbe: options.runtimeProbe || (parsed.healthUrl
      ? createHttpRuntimeProbe({
          healthUrl: parsed.healthUrl,
          healthToken: parsed.healthToken || undefined,
          timeoutMs: parsed.healthTimeoutMs || 5000,
        })
      : undefined),
    runtimeRefresh: options.runtimeRefresh || (parsed.runtimeRefreshCmd
      ? createCommandRuntimeRefresh(parsed.runtimeRefreshCmd)
      : undefined),
    runtimeVerificationMode: options.runtimeVerificationMode || parsed.runtimeMode || undefined,
    runtimeProbeTimeoutMs: options.runtimeProbeTimeoutMs || parsed.healthTimeoutMs || undefined,
    requireRuntimeVerification: options.requireRuntimeVerification ?? parsed.requireRuntimeVerification,
    runtimeScope: options.runtimeScope || parsed.runtimeScope || undefined,
  });

  let rebuiltCount = 0;
  let cachedCount = 0;
  let deployChangedCount = 0;
  let deploySkippedCount = 0;

  for (const p of targetPlugins) {
    const bRes = dagResults[`build:${p}`];
    if (bRes?.status === "rebuilt") rebuiltCount++;
    if (bRes?.status === "cached") cachedCount++;

    if (activeShouldDeploy) {
      const dRes = dagResults[`deploy:${p}`];
      if (dRes?.status === "deployed") deployChangedCount++;
      if (dRes?.status === "skipped") deploySkippedCount++;
    }
  }

  const testStats = dagResults.test || { selected: 0, skipped: 0 };
  const finalDuration = ((Date.now() - startTime) / 1000).toFixed(2);

  console.log("\n================================================================================");
  console.log("📊 PIPELINE EXECUTION SUMMARY");
  console.log("================================================================================");
  console.log(`Rebuilt: ${rebuiltCount}`);
  console.log(`Cache hit: ${cachedCount}`);
  console.log(`Deploy changed: ${deployChangedCount}`);
  console.log(`Deploy skipped: ${deploySkippedCount}`);
  console.log(`Tests selected: ${testStats.selected}`);
  console.log(`Tests skipped by impact map: ${testStats.skipped}`);
  console.log(`Total wall time: ${finalDuration}s`);
  console.log("================================================================================");
  console.log("✅ PIPELINE EXECUTION FINISHED SUCCESSFULLY!");
  console.log("================================================================================");
}

async function startWatchMode() {
  console.log("👀 WATCH MODE ACTIVE: Watching plugin sources, tools, and theme for changes...\n");
  let isBuilding = false;
  let pendingChange = false;

  const runTrigger = async () => {
    if (isBuilding) {
      pendingChange = true;
      return;
    }
    isBuilding = true;
    try {
      await main({ overrideChanged: true, overrideTestMode: "affected" });
    } catch (err) {
      console.error("❌ Watch run failed:", err.message);
    } finally {
      isBuilding = false;
      if (pendingChange) {
        pendingChange = false;
        setTimeout(runTrigger, 200);
      }
    }
  };

  let debounceTimer = null;
  const onFsChange = (eventType, filename) => {
    if (!filename || filename.startsWith(".") || filename.endsWith(".tmp") || filename.includes("dist")) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      console.log(`\n🔄 Change detected in [${filename}] (${eventType}). Triggering incremental build & test...`);
      runTrigger();
    }, 250);
  };

  const watchContentRoot = defaultContentRoot();
  // Phase 2: watch list follows the loaded registry + config.activeTheme
  // instead of any hardcoded plugin list / theme default.
  const watchBundle = await loadPipelineRegistry({
    configPath: resolveBuildConfigPath(process.argv),
    contentRoot: watchContentRoot,
  }).catch(() => null);
  const watchPlugins = resolveTargetPlugins(watchBundle?.registry);
  const watchTheme = watchBundle?.config?.activeTheme || null;
  const watchDirs = [
    path.join(watchContentRoot, "plugins", "wpdev"),
    ...watchPlugins.map((p) => path.join(watchContentRoot, "plugins", `${p}-dev`)),
    scriptDir,
    ...(watchTheme ? [path.join(watchContentRoot, "themes", watchTheme)] : []),
  ].filter((d) => fs.existsSync(d));

  const watchers = watchDirs.map((d) => fs.watch(d, { recursive: true }, onFsChange));

  process.on("SIGINT", () => {
    console.log("\n🛑 Stopping watch mode...");
    watchers.forEach((w) => w.close());
    process.exit(0);
  });

  // Run initial pass
  await runTrigger();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const parsed = parsePipelineArgs(process.argv);
  if (parsed.isWatch) {
    startWatchMode().catch((err) => {
      console.error("\n❌ Watch mode failed:", err);
      process.exit(1);
    });
  } else {
    main({ parsed }).catch((err) => {
      console.error("\n❌ Central build pipeline failed:", err);
      process.exit(1);
    });
  }
}
