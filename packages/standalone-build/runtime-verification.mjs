/**
 * Shared serving-runtime verification contract for deployment entry points
 * (pipeline deploy node + direct deploy CLI/transaction).
 *
 * Disk verification (ZIP digest, embedded manifest parity) proves which
 * bytes were installed. It does NOT prove the serving PHP process loaded
 * them: stale OPcache bytecode at the same path can keep executing the
 * previous release indefinitely (the DRM incident). This module is the
 * second half of the contract:
 *
 *   1. operator refresh adapter clears/reloads the serving runtime
 *      (e.g. pool reload, container restart) — operator-owned, never
 *      invoked from inside the public HTTP handler;
 *   2. probe adapter asks the *executing* candidate code for its embedded
 *      build identity (assembler-generated `build-identity.php` literal,
 *      or any operator endpoint emitting the same fields);
 *   3. the engine asserts the reported identity equals the approved
 *      candidate identity before receipts commit or backups purge.
 *
 * Modes:
 *   - "web": refresh (optional) + identity probe (required). Fail-closed.
 *   - "filesystem-only": explicit local/fixture mode. Evidence records
 *     status "filesystem-only" and can never qualify production web
 *     delivery; `requireRuntimeVerification` rejects this mode.
 *
 * Credential validation stays separate from candidate identity: the probe
 * transport may send an operator token, but acceptance is decided solely
 * by the identity emitted by executing code.
 */

import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import { readEmbeddedManifestFromZip } from "./canonical-artifact-manifest.mjs";

const execFileAsync = promisify(execFile);

export const RUNTIME_VERIFICATION_MODES = new Set(["web", "filesystem-only"]);
export const DEFAULT_RUNTIME_PROBE_TIMEOUT_MS = 15000;
export const RUNTIME_REQUIRE_ENV = "WPDEV_REQUIRE_RUNTIME_VERIFICATION";

/**
 * Resolve the effective runtime-verification configuration from caller
 * options. Throws early (before any disk mutation) on invalid mode
 * combinations so misconfiguration cannot surface mid-swap.
 */
export function resolveRuntimeVerificationConfig(options = {}, env = process.env) {
  const requireRequested =
    options.requireRuntimeVerification === true || env?.[RUNTIME_REQUIRE_ENV] === "1";
  const hasProbe = typeof options.runtimeProbe === "function";
  const hasRefresh = typeof options.runtimeRefresh === "function";

  let mode = options.runtimeVerificationMode || options.runtimeMode || null;
  if (mode !== null && !RUNTIME_VERIFICATION_MODES.has(mode)) {
    throw new Error(
      `Invalid runtime verification mode '${mode}' (expected 'web' or 'filesystem-only')`
    );
  }
  if (!mode) {
    mode = hasProbe ? "web" : "filesystem-only";
  }
  if (mode === "web" && !hasProbe) {
    throw new Error(
      "Runtime verification mode 'web' requires a runtimeProbe adapter that reads the build identity emitted by the executing candidate code"
    );
  }
  if (requireRequested && mode !== "web") {
    throw new Error(
      "Runtime verification is required but mode is 'filesystem-only': filesystem evidence cannot qualify production web delivery. " +
        "Configure a runtimeProbe adapter (web mode), or unset the requirement for explicit local/fixture use."
    );
  }

  const timeoutMs = options.runtimeProbeTimeoutMs ?? DEFAULT_RUNTIME_PROBE_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`Invalid runtime probe timeout '${options.runtimeProbeTimeoutMs}' (expected positive milliseconds)`);
  }

  return {
    mode,
    required: requireRequested,
    scope: typeof options.runtimeScope === "string" && options.runtimeScope.trim() ? options.runtimeScope.trim() : "local",
    timeoutMs,
    hasProbe,
    hasRefresh,
  };
}

async function runBounded(fn, { timeoutMs, signal, label }) {
  const controller = new AbortController();
  let timedOut = false;
  const onParentAbort = () => controller.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) {
      controller.abort(signal.reason);
    } else if (typeof signal.addEventListener === "function") {
      signal.addEventListener("abort", onParentAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`${label} timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  try {
    return await Promise.race([
      Promise.resolve().then(() => fn({ signal: controller.signal })),
      new Promise((_, reject) => {
        // The parent signal may already be aborted: abort() has then already
        // fired before this listener existed, and a later timeout abort() is
        // a no-op on an aborted controller. Reject immediately in that case
        // so a probe that ignores the signal cannot hang past the bound.
        if (controller.signal.aborted) {
          reject(controller.signal.reason);
          return;
        }
        controller.signal.addEventListener(
          "abort",
          () => reject(timedOut ? new Error(`${label} timed out after ${timeoutMs}ms`) : controller.signal.reason),
          { once: true }
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (signal && typeof signal.removeEventListener === "function") {
      signal.removeEventListener("abort", onParentAbort);
    }
  }
}

/**
 * Refresh (optional) then probe the serving runtime and assert the
 * identity emitted by executing code matches the approved candidate.
 * Returns structured evidence for receipts; throws on any mismatch,
 * timeout, or not-ready report in web mode.
 */
export async function verifyDeployedRuntime({
  expectedBuildId = null,
  expectedManifestDigest = null,
  consumer = null,
  refresh = null,
  probe = null,
  scope = "local",
  mode = "filesystem-only",
  timeoutMs = DEFAULT_RUNTIME_PROBE_TIMEOUT_MS,
  signal = null,
} = {}) {
  if (!RUNTIME_VERIFICATION_MODES.has(mode)) {
    throw new Error(`Invalid runtime verification mode '${mode}' (expected 'web' or 'filesystem-only')`);
  }
  if (mode === "filesystem-only") {
    return {
      status: "filesystem-only",
      scope,
      buildId: null,
      expectedBuildId: expectedBuildId || null,
      manifestDigest: null,
      expectedManifestDigest: expectedManifestDigest || null,
      refreshStatus: "not-configured",
      probeStatus: "not-configured",
      verifiedAt: null,
    };
  }
  if (typeof probe !== "function") {
    throw new Error(
      "Runtime verification (web mode) requires a probe adapter that reads the build identity emitted by the executing candidate code"
    );
  }
  // Fail closed when the candidate carries no identity to prove against:
  // accepting whatever the pool happens to report would let a legacy or
  // foreign artifact pass as "verified" (P1-02 G3).
  if (!expectedBuildId) {
    throw new Error(
      "Runtime verification (web mode) requires an expected build identity: the candidate carries no build identity to prove the serving pool against. " +
        "Rebuild the candidate with the current assembler (build-identity.php) or use explicit filesystem-only mode for local/fixture deploys."
    );
  }

  let refreshStatus = "not-configured";
  if (typeof refresh === "function") {
    await runBounded(refresh, { timeoutMs, signal, label: "Runtime refresh" });
    refreshStatus = "refreshed";
  }

  const evidence = (await runBounded(probe, { timeoutMs, signal, label: "Runtime probe" })) || {};
  const actualBuildId = evidence.buildId ?? evidence.build_id ?? null;
  if (evidence.ready === false) {
    throw new Error(`Runtime probe reported not ready (buildId=${actualBuildId ?? "unknown"})`);
  }
  if (actualBuildId !== expectedBuildId) {
    throw new Error(
      `Runtime identity mismatch: serving runtime reports buildId='${actualBuildId}' but expected '${expectedBuildId}'. ` +
        "The web pool is executing stale bytecode or a different artifact than the approved candidate."
    );
  }
  const actualConsumer = evidence.consumer ?? evidence.consumer_slug ?? null;
  if (consumer && actualConsumer && actualConsumer !== consumer) {
    throw new Error(
      `Runtime identity mismatch: serving runtime reports consumer='${actualConsumer}' but expected '${consumer}'. ` +
        "The probe reached a different plugin than the approved candidate."
    );
  }
  const actualManifestDigest = evidence.manifestDigest ?? evidence.manifest_digest ?? null;
  if (expectedManifestDigest && actualManifestDigest && actualManifestDigest !== expectedManifestDigest) {
    throw new Error(
      `Runtime manifest digest mismatch: serving runtime reports '${actualManifestDigest}' but expected '${expectedManifestDigest}'`
    );
  }

  return {
    status: "verified",
    // The verified scope is the pool/endpoint the probe actually reached.
    scope: typeof evidence.scope === "string" && evidence.scope ? evidence.scope : scope,
    buildId: actualBuildId,
    expectedBuildId: expectedBuildId || null,
    manifestDigest: actualManifestDigest,
    expectedManifestDigest: expectedManifestDigest || null,
    refreshStatus,
    probeStatus: "identity-matched",
    verifiedAt: new Date().toISOString(),
  };
}

/**
 * HTTP identity fetch used by probe adapters. Parses the JSON identity
 * document emitted by executing candidate code (e.g. the generated
 * `build-identity.php` direct-access response). Non-JSON bodies yield a
 * null buildId so identity assertion fails closed in web mode while
 * legacy liveness callers can still inspect the raw body.
 */
export async function fetchRuntimeIdentity({
  url,
  token = null,
  timeoutMs = 5000,
  signal = null,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!url) {
    throw new Error("Runtime identity probe requires a URL");
  }
  if (typeof fetchImpl !== "function") {
    throw new Error("Runtime identity probe requires a fetch implementation");
  }
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason);
    else if (typeof signal.addEventListener === "function") signal.addEventListener("abort", onParentAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(new Error(`Runtime identity probe timed out after ${timeoutMs}ms`)), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      redirect: "manual",
      signal: controller.signal,
      headers: {
        "User-Agent": "WPDev-Runtime-Verification/1.0",
        "Cache-Control": "no-cache",
        ...(token ? { "X-WPDev-Health-Token": token } : {}),
      },
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location") || "";
      if (loc.includes("wp-login.php") || loc.includes("/login")) {
        throw new Error(`Runtime identity probe redirected to login page: ${loc}`);
      }
      throw new Error(`Runtime identity probe redirected (HTTP ${res.status}): ${loc}`);
    }
    if (!res.ok) {
      throw new Error(`Runtime identity probe failed: HTTP ${res.status} ${res.statusText}`);
    }
    const body = await res.text();
    if (body.includes("Fatal error") || body.includes("There has been a critical error on this website")) {
      throw new Error("Runtime identity probe response contains WordPress fatal error message");
    }
    let parsed = null;
    try {
      parsed = JSON.parse(body);
    } catch {
      parsed = null;
    }
    return {
      buildId: parsed?.build_id ?? parsed?.buildId ?? null,
      manifestDigest: parsed?.manifest_digest ?? parsed?.manifestDigest ?? null,
      consumer: parsed?.consumer ?? null,
      ready: typeof parsed?.ready === "boolean" ? parsed.ready : null,
      scope: typeof parsed?.scope === "string" ? parsed.scope : null,
      status: res.status,
      url: res.url || url,
      headers: res.headers,
      body: body.length > 1_000_000 ? body.slice(0, 1_000_000) : body,
    };
  } catch (err) {
    if (err?.name === "AbortError" || controller.signal.aborted) {
      const reason = controller.signal.reason;
      if (reason instanceof Error && /timed out/.test(reason.message)) throw reason;
      if (err?.name === "AbortError" && !signal?.aborted) {
        throw new Error(`Runtime identity probe timed out after ${timeoutMs}ms`);
      }
      throw err;
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (signal && typeof signal.removeEventListener === "function") {
      signal.removeEventListener("abort", onParentAbort);
    }
  }
}

/**
 * Build a runtimeProbe adapter from an operator-configured HTTP endpoint.
 * The endpoint must execute candidate code and emit its embedded build
 * identity as JSON (`build_id`, optional `manifest_digest`, `ready`).
 */
export function createHttpRuntimeProbe({ healthUrl, healthToken = null, timeoutMs = 5000, fetchImpl } = {}) {
  if (!healthUrl) {
    throw new Error("createHttpRuntimeProbe requires healthUrl");
  }
  return async ({ signal } = {}) =>
    fetchRuntimeIdentity({ url: healthUrl, token: healthToken, timeoutMs, signal, fetchImpl });
}

/**
 * Build a runtimeRefresh adapter from an operator-configured shell
 * command (pool reload, `docker restart`, ...). The command runs on the
 * operator's host with the operator's own config; the engine only bounds
 * its execution and requires a zero exit.
 */
export function createCommandRuntimeRefresh(command, { cwd = undefined, env = undefined } = {}) {
  if (typeof command !== "string" || !command.trim()) {
    throw new Error("createCommandRuntimeRefresh requires a non-empty operator command");
  }
  return async ({ signal } = {}) => {
    await execFileAsync("sh", ["-c", command], { cwd, env, signal });
  };
}

/**
 * Extract the approved identity (buildId + manifestDigest) embedded in a
 * candidate ZIP's artifact manifest. Used to bind deployment input
 * selection to the exact identity the build produced.
 */
export function extractDeployIdentityFromZip(zipBytes, consumer) {
  const embedded = readEmbeddedManifestFromZip(zipBytes, consumer);
  if (!embedded?.manifest) {
    throw new Error(`Candidate ZIP for '${consumer}' has no readable embedded artifact manifest`);
  }
  return {
    buildId: embedded.manifest.buildId || null,
    manifestDigest: embedded.manifest.manifestDigest || null,
    version: embedded.manifest.version || null,
    profile: embedded.manifest.profile || null,
    resolvedProfile: embedded.manifest.resolvedProfile || null,
  };
}

/**
 * Assert the ZIP selected for deployment is byte-identical to the
 * approved build result. A legacy alias filename is acceptable only when
 * its bytes hash to the approved digest.
 */
export function assertApprovedDeployDigest({
  plugin,
  approvedZipSha256 = null,
  approvedManifestDigest = null,
  actualZipSha256,
  actualManifestDigest = null,
  requireApproved = false,
  expectedResolvedProfile = null,
  actualResolvedProfile = null,
}) {
  // With requireApproved, an absent approval is itself a failure: a stale
  // convenience-alias ZIP must never deploy just because no digest was
  // threaded through (P1-02 G4).
  if (requireApproved && (!approvedZipSha256 || !/^[a-f0-9]{64}$/.test(approvedZipSha256))) {
    throw new Error(
      `Cannot deploy '${plugin}': no approved build digest is available for this invocation. ` +
        "Deployment requires the ZIP SHA-256 produced by the build result/cache record; refusing to deploy an unapproved artifact selection."
    );
  }
  if (approvedZipSha256 && actualZipSha256 !== approvedZipSha256) {
    throw new Error(
      `Cannot deploy '${plugin}': selected ZIP digest ${actualZipSha256} does not match approved build digest ${approvedZipSha256}. ` +
        "Resolve the artifact from the build result instead of a convenience filename."
    );
  }
  if (approvedManifestDigest && actualManifestDigest && actualManifestDigest !== approvedManifestDigest) {
    throw new Error(
      `Cannot deploy '${plugin}': embedded manifest digest ${actualManifestDigest} does not match approved manifest digest ${approvedManifestDigest}`
    );
  }
  if (expectedResolvedProfile && actualResolvedProfile && expectedResolvedProfile !== actualResolvedProfile) {
    throw new Error(
      `Cannot deploy '${plugin}': embedded resolvedProfile '${actualResolvedProfile}' does not match approved profile '${expectedResolvedProfile}'.`
    );
  }
  return true;
}

/**
 * Parse the build identity literal from a generated build-identity.php.
 * Returns null when the file is absent or carries no recognizable id.
 * Used only to identify the predecessor during rollback recovery; the
 * acceptance decision always comes from executing code.
 */
export function parseBuildIdentityPhp(content) {
  if (typeof content !== "string") return null;
  // The assembler emits a single-quoted key with a JSON-encoded
  // (double-quoted) value: `'build_id' => "...";`. Hand-written fixtures and
  // older variants may quote both sides the same way, so accept every
  // key/value quote combination instead of pinning one spelling.
  const match = content.match(
    /(?:'build_id'|"build_id")\s*=>\s*(?:'([^']+)'|"([^"]+)")/
  );
  return match ? (match[1] ?? match[2] ?? null) : null;
}

export function readEmbeddedBuildIdFromDir(pluginDir) {
  try {
    const identityFile = path.join(pluginDir, "build-identity.php");
    if (!existsSync(identityFile)) return null;
    return parseBuildIdentityPhp(readFileSync(identityFile, "utf8"));
  } catch {
    return null;
  }
}
