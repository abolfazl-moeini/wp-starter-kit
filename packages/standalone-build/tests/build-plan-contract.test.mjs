/**
 * P1-03 — BuildPlan is the execution and manifest contract.
 *
 * Regression suite for the root-cause review findings:
 *  - an accepted obfuscate-only plan generated a manifest that failed its
 *    own validation (unsupported resolved-profile + inconsistent-obfuscate);
 *  - the assembler re-derived transformer flags instead of consuming the
 *    plan (frameworkFlatten mismatch), ignored explicit framework
 *    overrides, and passed capabilities/planFingerprint to a manifest
 *    generator that discarded them;
 *  - the verifier was handed capabilities.stripComments, which the plan
 *    never set;
 *  - preservation lists were accepted and fingerprinted but never reached
 *    the transformer pass.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  createBuildPlan,
  deriveCapabilityTag,
  deriveResolvedProfile,
  deriveTransformPolicy,
} from "../build-plan.mjs";
import {
  generateArtifactManifest,
  validateArtifactManifestObject,
} from "../canonical-artifact-manifest.mjs";

async function manifestForPlan(plan, dir) {
  await writeFile(path.join(dir, `${plan.consumer}.php`), "<?php\n", "utf8");
  const resolvedProfile = deriveResolvedProfile(plan.capabilities);
  const manifest = await generateArtifactManifest({
    rootDir: dir,
    consumer: plan.consumer,
    profile: plan.artifactIdentity.capabilityTag,
    resolvedProfile,
    obfuscate: plan.capabilities.obfuscate,
    spaghetti: plan.capabilities.spaghetti,
    capabilities: plan.capabilities,
    planFingerprint: plan.artifactIdentity.fingerprint,
  });
  return manifest;
}

const TUPLES = [
  { inlineFramework: false, spaghetti: false, obfuscate: false },
  { inlineFramework: true, spaghetti: false, obfuscate: false },
  { inlineFramework: false, spaghetti: true, obfuscate: false },
  { inlineFramework: false, spaghetti: false, obfuscate: true },
  { inlineFramework: true, spaghetti: true, obfuscate: false },
  { inlineFramework: true, spaghetti: false, obfuscate: true },
  { inlineFramework: false, spaghetti: true, obfuscate: true },
  { inlineFramework: true, spaghetti: true, obfuscate: true },
];

test("P1-03: every accepted capability tuple round-trips plan -> manifest -> validator", async () => {
  for (const tuple of TUPLES) {
    const plan = createBuildPlan({ consumer: "demo", ...tuple });
    const dir = await mkdtemp(path.join(os.tmpdir(), "plan-contract-"));
    try {
      const manifest = await manifestForPlan(plan, dir);
      const blockers = validateArtifactManifestObject(manifest, { consumer: "demo" });
      assert.deepEqual(
        blockers,
        [],
        `tuple ${deriveCapabilityTag(tuple)} must be self-consistent, got: ${blockers.join("; ")}`,
      );
      // The manifest binds the effective contract, it does not discard it.
      assert.equal(manifest.planFingerprint, plan.artifactIdentity.fingerprint);
      assert.deepEqual(manifest.capabilities, { ...plan.capabilities });
      assert.equal(manifest.resolvedProfile, deriveResolvedProfile(plan.capabilities));
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
});

test("P1-03: obfuscate-only plan (review fixture) no longer fails manifest verification", async () => {
  const plan = createBuildPlan({
    consumer: "demo",
    inlineFramework: false,
    spaghetti: false,
    obfuscate: true,
  });
  const dir = await mkdtemp(path.join(os.tmpdir(), "plan-contract-obf-"));
  try {
    const manifest = await manifestForPlan(plan, dir);
    const blockers = validateArtifactManifestObject(manifest, { consumer: "demo" });
    assert.ok(!blockers.some((b) => b.includes("resolvedProfile")), blockers.join("; "));
    assert.ok(!blockers.some((b) => b.includes("obfuscate flag is inconsistent")), blockers.join("; "));
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test("P1-03: legacy manifests without capabilities keep the legacy validation path", () => {
  const base = {
    schemaVersion: 1,
    consumer: "demo",
    profile: "clean",
    artifactId: "demo-clean",
    manifestDigest: "a".repeat(64),
    files: [],
  };
  assert.deepEqual(validateArtifactManifestObject({ ...base, resolvedProfile: "clean", obfuscate: false }), []);
  assert.ok(
    validateArtifactManifestObject({ ...base, resolvedProfile: "clean", obfuscate: true }).some((b) =>
      b.includes("inconsistent"),
    ),
  );
  assert.ok(
    validateArtifactManifestObject({ ...base, resolvedProfile: "custom-thing", obfuscate: false }).some((b) =>
      b.includes("resolvedProfile"),
    ),
  );
});

test("P1-03: capabilities in the manifest are checked against top-level flags", async () => {
  const plan = createBuildPlan({ consumer: "demo", profile: "s" });
  const dir = await mkdtemp(path.join(os.tmpdir(), "plan-contract-tamper-"));
  try {
    const manifest = await manifestForPlan(plan, dir);
    const tampered = {
      ...manifest,
      capabilities: { ...manifest.capabilities, obfuscate: false },
    };
    const blockers = validateArtifactManifestObject(tampered, { consumer: "demo" });
    assert.ok(blockers.length > 0, "capabilities/top-level mismatch must be a blocker");
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test("P1-03: transform policy is derived once from the plan and matches shipped assembler flags", () => {
  // Shipped behavior captured before the fix (assemble-profile-s-candidate):
  //   flatten=spaghetti, mangle=obfuscate, strip=obfuscate,
  //   frameworkFlatten=inline&&obfuscate, frameworkStrip=inline,
  //   frameworkMangle=obfuscate (no framework files exist when inline=false
  //   in the canonical assembly, and Profile S always mangles them).
  const clean = createBuildPlan({ consumer: "demo", profile: "clean" });
  assert.deepEqual(deriveTransformPolicy(clean.capabilities), {
    flatten: false,
    mangle: false,
    stripComments: false,
    frameworkFlatten: false,
    frameworkStrip: true,
    frameworkMangle: false,
  });

  const s = createBuildPlan({ consumer: "demo", profile: "s" });
  assert.deepEqual(deriveTransformPolicy(s.capabilities), {
    flatten: true,
    mangle: true,
    stripComments: true,
    frameworkFlatten: true,
    frameworkStrip: true,
    frameworkMangle: true,
  });

  // Explicit framework overrides are honored verbatim.
  const explicit = createBuildPlan({
    consumer: "demo",
    inlineFramework: true,
    spaghetti: false,
    obfuscate: false,
    frameworkFlatten: true,
    frameworkMangle: true,
  });
  const policy = deriveTransformPolicy(explicit.capabilities);
  assert.equal(policy.frameworkFlatten, true);
  assert.equal(policy.frameworkMangle, true);
});

test("P1-03: plan defaults match the shipped policy (clean does not framework-flatten)", () => {
  const clean = createBuildPlan({ consumer: "demo", profile: "clean" });
  assert.equal(clean.capabilities.frameworkFlatten, false);
  assert.equal(clean.capabilities.frameworkStrip, true);
  assert.equal(clean.capabilities.frameworkMangle, false);
  assert.equal(clean.capabilities.stripComments, false);

  const s = createBuildPlan({ consumer: "demo", profile: "s" });
  assert.equal(s.capabilities.frameworkFlatten, true);
  assert.equal(s.capabilities.stripComments, true);
});

test("P1-03: framework-only options are rejected when inlining is off", () => {
  assert.throws(
    () =>
      createBuildPlan({
        consumer: "demo",
        inlineFramework: false,
        spaghetti: true,
        obfuscate: false,
        frameworkFlatten: true,
      }),
    /frameworkFlatten.*inlineFramework|inlineFramework.*frameworkFlatten/,
  );
  assert.throws(
    () =>
      createBuildPlan({
        consumer: "demo",
        inlineFramework: false,
        spaghetti: false,
        obfuscate: true,
        frameworkStrip: true,
      }),
    /frameworkStrip/,
  );
});

test("P1-03: nonempty preservation lists are rejected with a field-specific diagnostic", () => {
  for (const field of [
    "frozenClasses",
    "frozenFunctions",
    "frozenConstants",
    "frozenProperties",
    "frozenMethods",
    "frozenVars",
    "gettextDomains",
    "reflectionCallbacks",
  ]) {
    assert.throws(
      () => createBuildPlan({ consumer: "demo", profile: "s", [field]: ["Anything"] }),
      new RegExp(field),
      `${field} must be rejected until the pass implements it`,
    );
  }
  // Empty lists stay valid (the documented default).
  const plan = createBuildPlan({ consumer: "demo", profile: "s", frozenClasses: [] });
  assert.equal(plan.preservationPolicy.frozenClasses.length, 0);
});

test("P1-03: stripComments is a first-class capability bound into the fingerprint", () => {
  const stripped = createBuildPlan({ consumer: "demo", profile: "s" });
  const unstripped = createBuildPlan({
    consumer: "demo",
    profile: "s",
    stripComments: false,
  });
  assert.equal(stripped.capabilities.stripComments, true);
  assert.equal(unstripped.capabilities.stripComments, false);
  assert.notEqual(
    stripped.artifactIdentity.fingerprint,
    unstripped.artifactIdentity.fingerprint,
  );
});

test("P1-03: deriveResolvedProfile is the single mapping used by assembler and manifest", () => {
  assert.equal(deriveResolvedProfile({ inlineFramework: true, spaghetti: true, obfuscate: true }), "s");
  assert.equal(deriveResolvedProfile({ inlineFramework: true, spaghetti: false, obfuscate: false }), "clean");
  assert.equal(deriveResolvedProfile({ inlineFramework: false, spaghetti: false, obfuscate: false }), "clean");
  assert.equal(
    deriveResolvedProfile({ inlineFramework: false, spaghetti: true, obfuscate: false }),
    "standalone-spaghetti",
  );
  assert.equal(
    deriveResolvedProfile({ inlineFramework: true, spaghetti: true, obfuscate: false }),
    "standalone-spaghetti",
  );
  assert.equal(
    deriveResolvedProfile({ inlineFramework: false, spaghetti: false, obfuscate: true }),
    "obfuscated",
  );
});

test("P1-03: functionPrefix is a first-class plan input bound into the fingerprint", () => {
  const prefixed = createBuildPlan({ consumer: "demo", profile: "s", functionPrefix: "myplugin_" });
  const plain = createBuildPlan({ consumer: "demo", profile: "s" });
  assert.equal(prefixed.functionPrefix, "myplugin_");
  assert.equal(plain.functionPrefix, null);
  assert.notEqual(
    prefixed.artifactIdentity.fingerprint,
    plain.artifactIdentity.fingerprint,
    "reserved prefix changes output and must change the fingerprint",
  );
});

test("P1-03: functionPrefix rejects invalid patterns fail-closed", () => {
  assert.throws(() => createBuildPlan({ consumer: "demo", functionPrefix: "no-trailing-underscore" }), /functionPrefix/);
  assert.throws(() => createBuildPlan({ consumer: "demo", functionPrefix: "has space_" }), /functionPrefix/);
  assert.throws(() => createBuildPlan({ consumer: "demo", functionPrefix: 42 }), /functionPrefix/);
});
