import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  RUNTIME_REQUIRE_ENV,
  assertApprovedDeployDigest,
  createCommandRuntimeRefresh,
  createHttpRuntimeProbe,
  fetchRuntimeIdentity,
  parseBuildIdentityPhp,
  readEmbeddedBuildIdFromDir,
  resolveRuntimeVerificationConfig,
  verifyDeployedRuntime,
} from "../runtime-verification.mjs";
import { createCanonicalZip, generateArtifactManifest } from "../canonical-artifact-manifest.mjs";
import { extractDeployIdentityFromZip } from "../runtime-verification.mjs";

test("RV: resolveRuntimeVerificationConfig defaults to filesystem-only without a probe", () => {
  const cfg = resolveRuntimeVerificationConfig({}, {});
  assert.equal(cfg.mode, "filesystem-only");
  assert.equal(cfg.required, false);
  assert.equal(cfg.hasProbe, false);
});

test("RV: resolveRuntimeVerificationConfig selects web mode when a probe is configured", () => {
  const cfg = resolveRuntimeVerificationConfig({ runtimeProbe: async () => ({}) }, {});
  assert.equal(cfg.mode, "web");
  assert.equal(cfg.hasProbe, true);
});

test("RV: required verification rejects filesystem-only mode before any swap", () => {
  assert.throws(
    () => resolveRuntimeVerificationConfig({ requireRuntimeVerification: true }, {}),
    /cannot qualify production web delivery/
  );
  assert.throws(
    () => resolveRuntimeVerificationConfig({}, { [RUNTIME_REQUIRE_ENV]: "1" }),
    /cannot qualify production web delivery/
  );
  assert.throws(
    () => resolveRuntimeVerificationConfig({ runtimeVerificationMode: "web" }, {}),
    /requires a runtimeProbe adapter/
  );
  assert.throws(
    () => resolveRuntimeVerificationConfig({ runtimeVerificationMode: "carrier-pigeon" }, {}),
    /Invalid runtime verification mode/
  );
});

test("RV: filesystem-only verification never calls refresh or probe adapters", async () => {
  let calls = 0;
  const evidence = await verifyDeployedRuntime({
    mode: "filesystem-only",
    expectedBuildId: "build-x",
    refresh: async () => { calls++; },
    probe: async () => { calls++; return { buildId: "build-x" }; },
  });
  assert.equal(evidence.status, "filesystem-only");
  assert.equal(calls, 0);
});

test("RV: web verification refreshes before probing and accepts matching identity", async () => {
  const order = [];
  const evidence = await verifyDeployedRuntime({
    mode: "web",
    expectedBuildId: "build-abc",
    expectedManifestDigest: "d".repeat(64),
    scope: "fpm-pool-1",
    refresh: async () => { order.push("refresh"); },
    probe: async () => {
      order.push("probe");
      return { build_id: "build-abc", manifest_digest: "d".repeat(64), ready: true };
    },
  });
  assert.deepEqual(order, ["refresh", "probe"]);
  assert.equal(evidence.status, "verified");
  assert.equal(evidence.buildId, "build-abc");
  assert.equal(evidence.refreshStatus, "refreshed");
  assert.equal(evidence.scope, "fpm-pool-1");
});

test("RV: identity mismatch after a healthy response fails closed (stale bytecode)", async () => {
  await assert.rejects(
    verifyDeployedRuntime({
      mode: "web",
      expectedBuildId: "build-new",
      probe: async () => ({ buildId: "build-old", ready: true }),
    }),
    /Runtime identity mismatch: serving runtime reports buildId='build-old' but expected 'build-new'/
  );
  await assert.rejects(
    verifyDeployedRuntime({
      mode: "web",
      expectedBuildId: "build-new",
      probe: async () => ({ buildId: "build-new", ready: false }),
    }),
    /reported not ready/
  );
  await assert.rejects(
    verifyDeployedRuntime({
      mode: "web",
      expectedBuildId: "build-new",
      probe: async () => ({ ready: true }),
    }),
    /Runtime identity mismatch/
  );
});

test("RV: refresh failure and probe timeout abort verification", async () => {
  await assert.rejects(
    verifyDeployedRuntime({
      mode: "web",
      expectedBuildId: "build-x",
      refresh: async () => { throw new Error("pool reload refused"); },
      probe: async () => ({ buildId: "build-x" }),
    }),
    /pool reload refused/
  );
  await assert.rejects(
    verifyDeployedRuntime({
      mode: "web",
      expectedBuildId: "build-x",
      timeoutMs: 60,
      probe: () => new Promise(() => {}),
    }),
    /Runtime probe timed out after 60ms/
  );
});

test("RV: an already-aborted parent signal bounds verification immediately", async () => {
  const parent = new AbortController();
  parent.abort(new Error("pipeline cancelled"));
  // A probe that ignores its signal must not hang past the bound: before the
  // fix, the abort listener was attached after the controller had already
  // aborted, so neither the parent abort nor the timeout could settle the race.
  const watchdog = new Promise((_, reject) =>
    setTimeout(() => reject(new Error("verification was not bounded by the aborted signal")), 500)
  );
  await assert.rejects(
    Promise.race([
      verifyDeployedRuntime({
        mode: "web",
        expectedBuildId: "build-x",
        timeoutMs: 50,
        signal: parent.signal,
        probe: () => new Promise(() => {}),
      }),
      watchdog,
    ]),
    /pipeline cancelled/
  );
});

test("RV: manifest digest echoed by runtime must match when both sides known", async () => {
  await assert.rejects(
    verifyDeployedRuntime({
      mode: "web",
      expectedBuildId: "build-x",
      expectedManifestDigest: "a".repeat(64),
      probe: async () => ({ buildId: "build-x", manifestDigest: "b".repeat(64) }),
    }),
    /Runtime manifest digest mismatch/
  );
});

test("RV: HTTP probe parses executing-code identity and rejects redirects/fatals", async () => {
  let mode = "identity";
  const server = http.createServer((req, res) => {
    if (mode === "identity") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ build_id: "build-served", consumer: "demo", ready: true }));
    } else if (mode === "login") {
      res.writeHead(302, { Location: "/wp-login.php" });
      res.end();
    } else {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<b>Fatal error</b>: boom");
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/build-identity.php?wpdev_build_identity=1`;
  try {
    const probe = createHttpRuntimeProbe({ healthUrl: url });
    const evidence = await probe({});
    assert.equal(evidence.buildId, "build-served");
    assert.equal(evidence.ready, true);

    const verified = await verifyDeployedRuntime({
      mode: "web",
      expectedBuildId: "build-served",
      probe,
      timeoutMs: 5000,
    });
    assert.equal(verified.status, "verified");

    mode = "login";
    await assert.rejects(fetchRuntimeIdentity({ url }), /redirected to login page/);
    mode = "fatal";
    await assert.rejects(fetchRuntimeIdentity({ url }), /fatal error message/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("RV: command refresh adapter requires zero exit from the operator command", async () => {
  const ok = createCommandRuntimeRefresh(`node -e "process.exit(0)"`);
  await ok({});
  const bad = createCommandRuntimeRefresh(`node -e "process.exit(3)"`);
  await assert.rejects(bad({}), /Command failed/);
  assert.throws(() => createCommandRuntimeRefresh("  "), /non-empty operator command/);
});

test("RV: approved digest assertion rejects wrong alias bytes and accepts matching bytes", () => {
  assert.equal(
    assertApprovedDeployDigest({
      plugin: "demo",
      approvedZipSha256: "a".repeat(64),
      approvedManifestDigest: "b".repeat(64),
      actualZipSha256: "a".repeat(64),
      actualManifestDigest: "b".repeat(64),
    }),
    true
  );
  assert.throws(
    () =>
      assertApprovedDeployDigest({
        plugin: "demo",
        approvedZipSha256: "a".repeat(64),
        actualZipSha256: "c".repeat(64),
      }),
    /does not match approved build digest/
  );
  assert.throws(
    () =>
      assertApprovedDeployDigest({
        plugin: "demo",
        approvedManifestDigest: "b".repeat(64),
        actualZipSha256: "a".repeat(64),
        actualManifestDigest: "c".repeat(64),
      }),
    /does not match approved manifest digest/
  );
});

test("RV: embedded build identity round-trips from fixture ZIP and build-identity.php", async () => {
  const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), "rv-identity-"));
  try {
    const slug = "identity-fixture";
    const staging = path.join(tmpRoot, slug);
    await fs.promises.mkdir(staging, { recursive: true });
    await fs.promises.writeFile(path.join(staging, `${slug}.php`), "<?php // fixture\n", "utf8");
    // Exact assembler emission shape: single-quoted key, JSON-encoded
    // (double-quoted) value. A fixture with matching quotes hid the parser
    // defect that made every real artifact look identity-less.
    await fs.promises.writeFile(
      path.join(staging, "build-identity.php"),
      `<?php\n$wpdevBuildIdentity = [\n    'build_id' => ${JSON.stringify(`build-${slug}-abc123`)},\n    'consumer' => ${JSON.stringify(slug)},\n    'profile' => "Profile S",\n];\nreturn $wpdevBuildIdentity;\n`,
      "utf8"
    );
    const manifest = await generateArtifactManifest({
      rootDir: staging,
      consumer: slug,
      profile: "Profile S",
      buildId: `build-${slug}-abc123`,
    });
    await fs.promises.writeFile(path.join(staging, "artifact-manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
    const zipPath = path.join(tmpRoot, `${slug}.zip`);
    await createCanonicalZip({ sourceRoot: staging, outputZip: zipPath, rootName: slug });

    const zipBytes = await fs.promises.readFile(zipPath);
    const identity = extractDeployIdentityFromZip(zipBytes, slug);
    assert.equal(identity.buildId, `build-${slug}-abc123`);
    assert.equal(identity.manifestDigest, manifest.manifestDigest);
    assert.equal(readEmbeddedBuildIdFromDir(staging), `build-${slug}-abc123`);
    assert.equal(parseBuildIdentityPhp("<?php return [];"), null);
    // Every quote combination for key and value must parse: the generated
    // file mixes them (single-quoted key, double-quoted value).
    for (const key of ["'build_id'", '"build_id"']) {
      for (const value of ["'build-quoted-1'", '"build-quoted-2"']) {
        assert.ok(
          parseBuildIdentityPhp(`<?php return [${key} => ${value}];`),
          `parser must accept key ${key} with value ${value}`
        );
      }
    }
  } finally {
    await fs.promises.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("RV/G3: web mode without an expected build identity fails closed", async () => {
  await assert.rejects(
    verifyDeployedRuntime({
      mode: "web",
      probe: async () => ({ buildId: "build-anything", ready: true }),
    }),
    /requires an expected build identity/,
  );
});

test("RV/G3: probe reporting a different consumer fails closed", async () => {
  await assert.rejects(
    verifyDeployedRuntime({
      mode: "web",
      expectedBuildId: "build-x",
      consumer: "plugin-a",
      probe: async () => ({ buildId: "build-x", consumer: "plugin-b", ready: true }),
    }),
    /consumer='plugin-b' but expected 'plugin-a'/,
  );
});

test("RV/G4: requireApproved rejects missing approval and profile drift", () => {
  assert.throws(
    () =>
      assertApprovedDeployDigest({
        plugin: "p",
        approvedZipSha256: null,
        actualZipSha256: "a".repeat(64),
        requireApproved: true,
      }),
    /no approved build digest/,
  );
  assert.throws(
    () =>
      assertApprovedDeployDigest({
        plugin: "p",
        approvedZipSha256: "a".repeat(64),
        actualZipSha256: "a".repeat(64),
        expectedResolvedProfile: "s",
        actualResolvedProfile: "clean",
      }),
    /resolvedProfile 'clean' does not match approved profile 's'/,
  );
});

test("RV/P2-03: receipt evidence fields are validated when present", async () => {
  const { createDeployReceiptRecord, validateDeployReceiptRecord } = await import("../build-cache-engine.mjs");
  const base = {
    consumer: "plugin-a",
    targetPath: "/tmp/plugins/plugin-a",
    zipSha256: "a".repeat(64),
    manifestDigest: "b".repeat(64),
  };
  const good = createDeployReceiptRecord({
    ...base,
    planFingerprint: "c".repeat(64),
    predecessorZipSha256: "d".repeat(64),
    buildId: "build-1",
    runtimeVerification: { status: "verified", buildId: "build-1", scope: "s" },
  });
  assert.equal(validateDeployReceiptRecord({ receipt: good, consumer: "plugin-a" }).valid, true);

  const badPredecessor = { ...good, predecessorZipSha256: "not-a-digest" };
  assert.equal(validateDeployReceiptRecord({ receipt: badPredecessor, consumer: "plugin-a" }).valid, false);

  const hollowVerified = {
    ...good,
    runtimeVerification: { status: "verified", buildId: null, scope: "s" },
  };
  const hollowResult = validateDeployReceiptRecord({ receipt: hollowVerified, consumer: "plugin-a" });
  assert.equal(hollowResult.valid, false);
  assert.match(hollowResult.reason, /runtimeVerification/);
});
