/**
 * P1-05 — validation/cache reuse binds to the selected interpreter.
 *
 * Warm-cache hits must meet the verification obligation of the invocation:
 * an artifact built (or merely claimed) under host-only checks cannot be
 * promoted as exact-target proof, the central CLI parser must carry
 * --php-bin/--enforce-target-php instead of dropping them, and the
 * toolchain fingerprint must change when the target obligation changes.
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  computeToolchainFingerprint,
  createTargetCacheRecord,
  validateCachedTargetArtifact,
} from "../build-cache-engine.mjs";
import { createBuildPlan } from "../build-plan.mjs";
import {
  createCanonicalZip,
  generateArtifactManifest,
} from "../canonical-artifact-manifest.mjs";
import { parsePipelineArgs } from "../build-all-standalone-plugins.mjs";
import { buildTargetPhpEvidence } from "../profile-s-fail-closed.mjs";

const TOOLCHAIN_BASE = {
  node: "v20.0.0",
  php: "8.2.0",
  zip: "zip",
  unzip: "unzip",
  rsync: "rsync",
  composer: "composer",
};

async function buildFixtureZip(t, { consumer = "sample-plugin", targetEvidence = null, plan = null } = {}) {
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "target-php-cache-"));
  t.after(() => fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {}));
  const pluginSrc = path.join(tmpDir, consumer);
  await fs.promises.mkdir(pluginSrc, { recursive: true });
  await fs.promises.writeFile(path.join(pluginSrc, `${consumer}.php`), "<?php echo 'VALID';", "utf8");

  const manifest = await generateArtifactManifest({
    rootDir: pluginSrc,
    consumer,
    profile: "Profile S",
    phpTarget: "7.4+",
    toolchain: {
      ...TOOLCHAIN_BASE,
      ...(targetEvidence ? { targetEvidence } : {}),
    },
    resolvedProfile: "s",
    obfuscate: true,
    capabilities: plan?.capabilities || null,
    planFingerprint: plan?.artifactIdentity.fingerprint || null,
  });

  const zipPath = path.join(tmpDir, `${consumer}-profile-s.zip`);
  await createCanonicalZip({ sourceRoot: pluginSrc, outputZip: zipPath, rootName: consumer });
  const zipBytes = await fs.promises.readFile(zipPath);
  const zipSha256 = crypto.createHash("sha256").update(zipBytes).digest("hex");
  return { tmpDir, zipPath, manifest, zipSha256 };
}

function recordFor({ consumer = "sample-plugin", zipSha256, manifest, planFingerprint = null, composite = "comp123" }) {
  return createTargetCacheRecord({
    artifactId: `${consumer}-profile-s`,
    consumer,
    compositeFingerprint: composite,
    planFingerprint,
    zipSha256,
    manifestDigest: manifest.manifestDigest,
    validationState: "tests-passed",
  });
}

const EXACT_EVIDENCE = {
  targetPhp: "7.4",
  resolvedVersion: "7.4",
  isExactTarget: true,
  enforceTargetPhp: true,
  verificationMode: "exact-target",
  binDigest: "b".repeat(64),
};

test("P1-05: toolchain fingerprint binds target, enforcement, and interpreter identity", async () => {
  const base = await computeToolchainFingerprint();
  const hostOnly = await computeToolchainFingerprint(null, {
    targetEvidence: { ...EXACT_EVIDENCE, verificationMode: "host-only", isExactTarget: false, enforceTargetPhp: false },
  });
  const exact = await computeToolchainFingerprint(null, { targetEvidence: EXACT_EVIDENCE });
  const exactDifferentBin = await computeToolchainFingerprint(null, {
    targetEvidence: { ...EXACT_EVIDENCE, binDigest: "c".repeat(64) },
  });
  const exactAgain = await computeToolchainFingerprint(null, { targetEvidence: EXACT_EVIDENCE });

  assert.notEqual(hostOnly, base);
  assert.notEqual(exact, hostOnly);
  assert.notEqual(exactDifferentBin, exact);
  assert.equal(exactAgain, exact, "same obligation + same interpreter must be deterministic");
});

test("P1-05: exact-target enforcement rejects artifacts without target evidence", async (t) => {
  const { zipPath, manifest, zipSha256 } = await buildFixtureZip(t, {});
  const record = recordFor({ zipSha256, manifest });

  const legacyCall = await validateCachedTargetArtifact({
    cacheRecord: record,
    zipPath,
    consumer: "sample-plugin",
    expectedCompositeFingerprint: "comp123",
  });
  assert.equal(legacyCall.valid, true, "legacy callers without an exact-target obligation keep working");

  const enforced = await validateCachedTargetArtifact({
    cacheRecord: record,
    zipPath,
    consumer: "sample-plugin",
    expectedCompositeFingerprint: "comp123",
    expectedTargetPhp: "7.4",
    expectedTargetEvidence: EXACT_EVIDENCE,
  });
  assert.equal(enforced.valid, false);
  assert.match(enforced.reason, /exact-target evidence/);
});

test("P1-05: exact-target enforcement accepts matching evidence and rejects host-only/drifted evidence", async (t) => {
  const plan = createBuildPlan({ consumer: "sample-plugin", profile: "s" });
  const { zipPath, manifest, zipSha256 } = await buildFixtureZip(t, { targetEvidence: EXACT_EVIDENCE, plan });
  const record = recordFor({ zipSha256, manifest, planFingerprint: plan.artifactIdentity.fingerprint });

  const ok = await validateCachedTargetArtifact({
    cacheRecord: record,
    zipPath,
    consumer: "sample-plugin",
    expectedCompositeFingerprint: "comp123",
    expectedPlanFingerprint: plan.artifactIdentity.fingerprint,
    expectedTargetPhp: "7.4",
    expectedTargetEvidence: EXACT_EVIDENCE,
  });
  assert.equal(ok.valid, true, ok.reason);

  const wrongVersion = await validateCachedTargetArtifact({
    cacheRecord: record,
    zipPath,
    consumer: "sample-plugin",
    expectedCompositeFingerprint: "comp123",
    expectedPlanFingerprint: plan.artifactIdentity.fingerprint,
    expectedTargetPhp: "7.4",
    expectedTargetEvidence: { ...EXACT_EVIDENCE, resolvedVersion: "8.1", binDigest: "d".repeat(64) },
  });
  assert.equal(wrongVersion.valid, false);
  assert.match(wrongVersion.reason, /resolvedVersion mismatch|identity mismatch/);
});

test("P1-05: host-only evidence cannot satisfy exact-target enforcement", async (t) => {
  const hostOnly = { ...EXACT_EVIDENCE, verificationMode: "host-only", isExactTarget: false, enforceTargetPhp: false };
  const { zipPath, manifest, zipSha256 } = await buildFixtureZip(t, { targetEvidence: hostOnly });
  const record = recordFor({ zipSha256, manifest });

  const res = await validateCachedTargetArtifact({
    cacheRecord: record,
    zipPath,
    consumer: "sample-plugin",
    expectedCompositeFingerprint: "comp123",
    expectedTargetPhp: "7.4",
    expectedTargetEvidence: EXACT_EVIDENCE,
  });
  assert.equal(res.valid, false);
  assert.match(res.reason, /verificationMode/);
});

test("P1-05: legacy cache record without planFingerprint cannot be promoted under enforcement", async (t) => {
  const plan = createBuildPlan({ consumer: "sample-plugin", profile: "s" });
  const { zipPath, manifest, zipSha256 } = await buildFixtureZip(t, { targetEvidence: EXACT_EVIDENCE, plan });
  const legacyRecord = recordFor({ zipSha256, manifest, planFingerprint: null });

  const res = await validateCachedTargetArtifact({
    cacheRecord: legacyRecord,
    zipPath,
    consumer: "sample-plugin",
    expectedCompositeFingerprint: "comp123",
    expectedPlanFingerprint: plan.artifactIdentity.fingerprint,
    expectedTargetPhp: "7.4",
    expectedTargetEvidence: EXACT_EVIDENCE,
  });
  assert.equal(res.valid, false);
  assert.match(res.reason, /planFingerprint/);
});

test("P1-05: parsePipelineArgs carries --php-bin/--enforce-target-php/framework overrides", () => {
  const parsed = parsePipelineArgs([
    "node",
    "build-all-standalone-plugins.mjs",
    "--build-only",
    "--profile=s",
    "--php-bin=/usr/local/bin/php74",
    "--enforce-target-php",
    "--framework-flatten",
    "--no-strip-comments",
  ]);
  assert.equal(parsed.phpBin, "/usr/local/bin/php74");
  assert.equal(parsed.enforceTargetPhp, true);
  assert.equal(parsed.frameworkFlatten, true);
  assert.equal(parsed.stripComments, false);
});

test("P1-05: buildTargetPhpEvidence reports host-only vs exact-target honestly", async () => {
  const host = await buildTargetPhpEvidence({ targetPhp: "7.4" });
  assert.equal(host.targetPhp, "7.4");
  assert.equal(host.isExactTarget, host.resolvedVersion === "7.4");
  assert.equal(host.verificationMode, host.isExactTarget ? "exact-target" : "host-only");
  assert.ok(host.binDigest === null || /^[a-f0-9]{64}$/.test(host.binDigest));

  const exact = await buildTargetPhpEvidence({
    targetPhp: host.resolvedVersion,
    enforceTargetPhp: true,
  });
  assert.equal(exact.isExactTarget, true);
  assert.equal(exact.verificationMode, "exact-target");
});
