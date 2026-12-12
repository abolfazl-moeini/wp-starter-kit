import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

import { parseArgs as parseRunReleaseArgs } from "../../create-wp-project/src/release/run-release.js";
import {
  parseArgs as parsePrepareReleaseArgs,
  resolveCanonicalAssembler,
  prepareRelease,
} from "../../create-wp-project/src/release/prepare-release.js";
import { loadTargetRegistry, listStandaloneConsumers } from "../target-registry.mjs";
import { readZipEntries } from "../canonical-artifact-manifest.mjs";
import { parsePipelineArgs, syncDistToDeployArtifacts } from "../build-all-standalone-plugins.mjs";
import {
  validateCachedTargetArtifact,
  createTargetCacheRecord,
} from "../build-cache-engine.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const scriptDir = path.resolve(__dirname, "..");
const kitRoot = path.resolve(scriptDir, "../..");

test("F12: Profile flag parsing rejects conflicts in both orders and whitespace/equals variants", () => {
  const parsers = [
    { name: "run-release", parse: parseRunReleaseArgs },
    { name: "prepare-release", parse: parsePrepareReleaseArgs },
  ];

  for (const { name, parse } of parsers) {
    // 1. Order: --profile=clean then --obfuscate
    assert.throws(
      () => parse(["--profile=clean", "--obfuscate"]),
      /Conflicting profile flags/,
      `${name} must reject --profile=clean followed by --obfuscate`
    );

    // 2. Order: --obfuscate then --profile=clean
    assert.throws(
      () => parse(["--obfuscate", "--profile=clean"]),
      /Conflicting profile flags/,
      `${name} must reject --obfuscate followed by --profile=clean`
    );

    // 3. Order: --profile clean (with space) then --obfuscate
    assert.throws(
      () => parse(["--profile", "clean", "--obfuscate"]),
      /Conflicting profile flags/,
      `${name} must reject --profile clean followed by --obfuscate`
    );

    // 4. Order: --obfuscate then --profile clean (with space)
    assert.throws(
      () => parse(["--obfuscate", "--profile", "clean"]),
      /Conflicting profile flags/,
      `${name} must reject --obfuscate followed by --profile clean`
    );

    // 5. Order: --profile=clean then --profile=s
    assert.throws(
      () => parse(["--profile=clean", "--profile=s"]),
      /Conflicting profile flags/,
      `${name} must reject --profile=clean followed by --profile=s`
    );

    // 6. Accepts space and equals variants for Profile S
    const sEquals = parse(["--profile=s"]);
    assert.equal(sEquals.profile, "s", `${name} --profile=s should set profile: s`);
    assert.equal(sEquals.obfuscate, true, `${name} --profile=s should set obfuscate: true`);

    const sSpace = parse(["--profile", "s"]);
    assert.equal(sSpace.profile, "s", `${name} --profile s should set profile: s`);
    assert.equal(sSpace.obfuscate, true, `${name} --profile s should set obfuscate: true`);

    const sObf = parse(["--obfuscate"]);
    assert.equal(sObf.profile, "s", `${name} --obfuscate should set profile: s`);
    assert.equal(sObf.obfuscate, true, `${name} --obfuscate should set obfuscate: true`);

    // 7. Accepts space and equals variants for clean profile
    const cleanEquals = parse(["--profile=clean"]);
    assert.equal(cleanEquals.profile, "clean", `${name} --profile=clean should set profile: clean`);
    assert.equal(cleanEquals.obfuscate, false, `${name} --profile=clean should set obfuscate: false`);

    const cleanSpace = parse(["--profile", "clean"]);
    assert.equal(cleanSpace.profile, "clean", `${name} --profile clean should set profile: clean`);
    assert.equal(cleanSpace.obfuscate, false, `${name} --profile clean should set obfuscate: false`);

    // 8. Rejects invalid profiles and missing arguments
    assert.throws(
      () => parse(["--profile", "invalid"]),
      /Invalid --profile 'invalid'/,
      `${name} must reject invalid profile`
    );
    assert.throws(
      () => parse(["--profile"]),
      /Invalid --profile: a value is required/,
      `${name} must reject --profile without value`
    );
    assert.throws(
      () => parse(["--profile="]),
      /Invalid --profile: a value is required/,
      `${name} must reject --profile= without value`
    );
  }
});

test("F12: resolveCanonicalAssembler resolves standalone assembleProfileSCandidate", () => {
  const resolved = resolveCanonicalAssembler({
    fromDir: path.join(kitRoot, "packages/create-wp-project/src/release"),
    pluginRoot: kitRoot,
  });
  assert.ok(resolved, "Must resolve canonical assembler");
  assert.ok(fs.existsSync(resolved), `Resolved path must exist: ${resolved}`);
  assert.ok(resolved.endsWith("assemble-profile-s-candidate.mjs"), "Must point to assemble-profile-s-candidate.mjs");
});

test("F12: Generic release with --obfuscate dumps Composer classmap for mangled symbols", async () => {
  const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), "f12-generic-test-"));
  try {
    const slug = "sample-generic-plugin";
    const srcDir = path.join(tmpRoot, slug);
    await fs.promises.mkdir(path.join(srcDir, "src"), { recursive: true });
    await fs.promises.mkdir(path.join(srcDir, "vendor/composer"), { recursive: true });

    await fs.promises.writeFile(
      path.join(srcDir, "wpdev.json"),
      JSON.stringify({ slug, phpMinVersion: "7.4" }),
      "utf8"
    );
    await fs.promises.writeFile(
      path.join(srcDir, `${slug}.php`),
      `<?php\n/**\n * Plugin Name: Sample Generic\n */\nif (!defined('ABSPATH')) exit;\n`,
      "utf8"
    );
    await fs.promises.writeFile(
      path.join(srcDir, "src", "WidgetController.php"),
      `<?php\nnamespace SampleGeneric\\Controllers;\nclass WidgetController {\n    public function render() { return 'rendered'; }\n}\n`,
      "utf8"
    );
    await fs.promises.writeFile(
      path.join(srcDir, "composer.json"),
      JSON.stringify({
        name: "test/sample-generic",
        autoload: { "psr-4": { "SampleGeneric\\": "src/" } }
      }),
      "utf8"
    );
    await fs.promises.mkdir(path.join(srcDir, "dev"), { recursive: true });
    await fs.promises.mkdir(path.join(srcDir, "vendor/bin"), { recursive: true });

    await fs.promises.writeFile(
      path.join(srcDir, "dev/rector-build.php"),
      `<?php return static function (): void {};\n`,
      "utf8"
    );
    const rectorBinPath = path.join(srcDir, "vendor/bin/rector");
    await fs.promises.writeFile(
      rectorBinPath,
      `#!/usr/bin/env php\n<?php exit(0);\n`,
      { encoding: "utf8", mode: 0o755 }
    );

    // Initial dump-autoload in source to establish real vendor structure
    const initDump = spawnSync("composer", ["dump-autoload", "--no-scripts", "--no-plugins"], {
      cwd: srcDir,
      encoding: "utf8",
    });
    assert.equal(initDump.status, 0, `Initial composer dump-autoload must succeed: ${initDump.stderr}`);

    // Run prepareRelease with actual obfuscate: true and skipRector: false
    const result = await prepareRelease({
      root: srcDir,
      out: "dist",
      skipTests: true,
      skipComposer: false,
      skipRector: false,
      obfuscate: true,
      useCanonicalAssembler: false,
    });

    assert.equal(result.slug, slug);
    assert.ok(fs.existsSync(result.distRoot), "distRoot must exist");
    assert.ok(fs.existsSync(result.zipPath), "zipPath must exist");

    // Verify source code was actually mangled
    const widgetDistCode = await fs.promises.readFile(
      path.join(result.distRoot, "src/WidgetController.php"),
      "utf8"
    );
    assert.ok(!widgetDistCode.includes("class WidgetController"), "Original class name must be mangled");
    assert.ok(widgetDistCode.includes("_c_"), "Mangled class prefix _c_ must be present in code");

    // Verify Composer classmap includes the mangled class and can be autoloaded in a fresh process
    const phpVerifyScript = `
require '${path.join(result.distRoot, "vendor/autoload.php")}';
$classmap = require '${path.join(result.distRoot, "vendor/composer/autoload_classmap.php")}';
$found = false;
foreach ($classmap as $className => $file) {
    if (strpos($className, '_c_') !== false) {
        $inst = new $className();
        if ($inst->render() === 'rendered') {
            $found = true;
            break;
        }
    }
}
if (!$found) {
    fwrite(STDERR, "Mangled class not found or render failed in classmap: " . json_encode(array_keys($classmap)) . "\\n");
    exit(1);
}
echo "AUTOLOAD_OK";
`;
    const phpRun = spawnSync("php", ["-r", phpVerifyScript], { encoding: "utf8" });
    assert.equal(phpRun.status, 0, `Fresh PHP process must autoload and call mangled class: ${phpRun.stderr}`);
    assert.equal(phpRun.stdout.trim(), "AUTOLOAD_OK");
  } finally {
    await fs.promises.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("F12: Consumer release adapter aligns with loadTargetRegistry (generic fixture)", async () => {
  // 1. Legacy registry is intentionally empty/frozen (Gate #2 purge);
  // the export name stays for backward compat only.
  const legacyConsumers = listStandaloneConsumers();
  assert.ok(Array.isArray(legacyConsumers), "legacy registry must still expose a consumer list");
  assert.deepEqual(legacyConsumers, [], "legacy registry must be empty (targets come from build.config.json)");

  // 2. Config-driven registry resolves a generic fixture without hardcoded slugs.
  const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), "f12-registry-align-"));
  try {
    const configPath = path.join(tmpRoot, "build.config.json");
    await fs.promises.writeFile(
      configPath,
      JSON.stringify({
        targets: {
          "sample-standalone-plugin": {
            sourceDir: "sample-standalone-plugin-dev",
            deployDir: "sample-standalone-plugin",
            bootstrapFile: "sample-standalone-plugin.php",
          },
        },
      }),
      "utf8"
    );
    const { registry } = await loadTargetRegistry(configPath, null);
    assert.ok(
      registry["sample-standalone-plugin"],
      "config-driven registry must resolve sample-standalone-plugin fixture"
    );
    assert.equal(registry["sample-standalone-plugin"].sourceDirectoryName, "sample-standalone-plugin-dev");
    assert.equal(registry["sample-standalone-plugin"].deployDirectoryName, "sample-standalone-plugin");
  } finally {
    await fs.promises.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("F12: prepareRelease preflight rejects invalid options before wiping or mutating existing dist", async () => {
  const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), "f12-preflight-test-"));
  try {
    const slug = "my-guarded-plugin";
    const srcDir = path.join(tmpRoot, slug);
    const distDir = path.join(srcDir, "dist", slug);
    await fs.promises.mkdir(distDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(srcDir, "wpdev.json"),
      JSON.stringify({ slug, phpMinVersion: "7.4" }),
      "utf8"
    );
    await fs.promises.writeFile(
      path.join(srcDir, `${slug}.php`),
      `<?php\n// Plugin\n`,
      "utf8"
    );
    const existingMarker = path.join(distDir, "previously-good-build.txt");
    await fs.promises.writeFile(existingMarker, "last-good-dist-content", "utf8");

    // 1. Obfuscate + skipRector combination must reject and preserve existing dist
    await assert.rejects(
      async () => {
        await prepareRelease({
          root: srcDir,
          obfuscate: true,
          skipRector: true,
          skipTests: true,
        });
      },
      /Profile S cannot combine --obfuscate with --skip-rector/,
      "Must reject obfuscate + skipRector before touching dist"
    );
    assert.ok(
      fs.existsSync(existingMarker),
      "Existing dist artifact must be preserved when options are invalid"
    );

    // 2. Conflicting profile flags must reject and preserve existing dist
    await assert.rejects(
      async () => {
        await prepareRelease({
          root: srcDir,
          obfuscate: true,
          profile: "clean",
          skipTests: true,
        });
      },
      /Conflicting profile flags/,
      "Must reject conflicting profile flags before touching dist"
    );
    assert.ok(
      fs.existsSync(existingMarker),
      "Existing dist artifact must be preserved on conflicting profile flags"
    );

    // 3. Unknown profile value must reject and preserve existing dist
    await assert.rejects(
      async () => {
        await prepareRelease({
          root: srcDir,
          profile: "unknown",
          skipTests: true,
        });
      },
      /Invalid profile 'unknown'/,
      "Must reject unknown profile value before touching dist"
    );
    assert.ok(
      fs.existsSync(existingMarker),
      "Existing dist artifact must be preserved on invalid profile value"
    );
  } finally {
    await fs.promises.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("F12: prepareRelease routes custom consumers to canonical assembler by default", async () => {
  const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), "f12-canonical-routing-"));
  try {
    const slug = "my-custom-addon";
    const srcDir = path.join(tmpRoot, "plugins", slug);
    await fs.promises.mkdir(srcDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(srcDir, "wpdev.json"),
      JSON.stringify({ slug, phpMinVersion: "7.4" }),
      "utf8"
    );
    await fs.promises.writeFile(
      path.join(srcDir, `${slug}.php`),
      `<?php\n/**\n * Plugin Name: Custom Addon\n */\nif (!defined('ABSPATH')) exit;\n`,
      "utf8"
    );

    // 1. Explicit useCanonicalAssembler: true delegates to canonical assembler
    const res = await prepareRelease({
      root: srcDir,
      skipTests: true,
      skipZip: true,
      inlineFramework: false,
      useCanonicalAssembler: true,
    });

    assert.equal(res.slug, slug);
    assert.ok(res.manifest, "Must contain manifest from canonical assembler");
    assert.equal(
      res.manifest.status,
      "experimental-candidate-assembled",
      "Must be assembled via canonical assembler pipeline"
    );
    assert.equal(res.zipPath, null, "skipZip must yield null zipPath");
    assert.ok(fs.existsSync(res.distRoot), "distRoot directory must exist");

    // 2. Via generic framework-consumer signal (wpdev.json features.phpFramework),
    // resolved through loadTargetRegistry conventions — no hardcoded registry.
    const regSlug = "sample-standalone-plugin";
    const regDir = path.join(tmpRoot, "plugins", regSlug);
    await fs.promises.mkdir(regDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(regDir, "wpdev.json"),
      JSON.stringify({ slug: regSlug, phpMinVersion: "7.4", features: { phpFramework: "wpdev" } }),
      "utf8"
    );
    await fs.promises.writeFile(
      path.join(regDir, `${regSlug}.php`),
      `<?php\n/**\n * Plugin Name: Registered Custom\n */\nif (!defined('ABSPATH')) exit;\n`,
      "utf8"
    );
    const regRes = await prepareRelease({
      root: regDir,
      skipTests: true,
      skipZip: true,
      inlineFramework: false,
    });
    assert.ok(regRes.manifest, "Framework consumer fixture must delegate to canonical assembler");

    // 3. Via wpdev.json canonicalAssembler flag
    const confSlug = "configured-custom-plugin";
    const confDir = path.join(tmpRoot, "plugins", confSlug);
    await fs.promises.mkdir(confDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(confDir, "wpdev.json"),
      JSON.stringify({
        slug: confSlug,
        phpMinVersion: "7.4",
        canonicalAssembler: true,
      }),
      "utf8"
    );
    await fs.promises.writeFile(
      path.join(confDir, `${confSlug}.php`),
      `<?php\n/**\n * Plugin Name: Configured Custom\n */\nif (!defined('ABSPATH')) exit;\n`,
      "utf8"
    );
    const confRes = await prepareRelease({
      root: confDir,
      skipTests: true,
      skipZip: true,
      inlineFramework: false,
    });
    assert.ok(confRes.manifest, "Configured consumer must delegate to canonical assembler");
  } finally {
    await fs.promises.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("F12: prepareRelease skipZip removes any stale pre-existing ZIP archive", async () => {
  const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), "f12-skipzip-test-"));
  try {
    const slug = "my-zip-clean-plugin";
    const srcDir = path.join(tmpRoot, "plugins", slug);
    const distBase = path.join(srcDir, "dist");
    await fs.promises.mkdir(distBase, { recursive: true });
    await fs.promises.writeFile(
      path.join(srcDir, "wpdev.json"),
      JSON.stringify({ slug, phpMinVersion: "7.4" }),
      "utf8"
    );
    await fs.promises.writeFile(
      path.join(srcDir, `${slug}.php`),
      `<?php\n/**\n * Plugin Name: Zip Clean\n */\n`,
      "utf8"
    );

    // Place a stale ZIP in dist
    const staleZipPath = path.join(distBase, `${slug}.zip`);
    await fs.promises.writeFile(staleZipPath, "STALE_ZIP_DATA", "utf8");
    assert.ok(fs.existsSync(staleZipPath), "Stale zip must exist initially");

    // 1. In canonical delegation path
    const res = await prepareRelease({
      root: srcDir,
      skipTests: true,
      skipZip: true,
      inlineFramework: false,
      useCanonicalAssembler: true,
    });

    assert.equal(res.zipPath, null, "zipPath must be null with skipZip");
    assert.ok(!fs.existsSync(staleZipPath), "Stale zip must be deleted in canonical path");

    // 2. In generic release fallback path
    await fs.promises.writeFile(staleZipPath, "STALE_ZIP_DATA_GENERIC", "utf8");
    const genericRes = await prepareRelease({
      root: srcDir,
      skipTests: true,
      skipZip: true,
      useCanonicalAssembler: false,
    });

    assert.equal(genericRes.zipPath, null, "zipPath must be null with skipZip in generic path");
    assert.ok(!fs.existsSync(staleZipPath), "Stale zip must be deleted in generic path");
  } finally {
    await fs.promises.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("F12: Pipeline orchestrator skipZip option validation and cache verification", async () => {
  // 1. Option validation in parsePipelineArgs
  assert.throws(
    () => parsePipelineArgs(["--skip-zip", "--deploy"]),
    /--skip-zip cannot be combined with --deploy/,
    "Must reject --skip-zip with --deploy"
  );
  assert.throws(
    () => parsePipelineArgs(["--skip-zip", "--test"]),
    /--skip-zip cannot be combined with --test/,
    "Must reject --skip-zip with --test"
  );
  assert.throws(
    () => parsePipelineArgs(["--skip-zip", "--suite=fast"]),
    /--skip-zip cannot be combined with --test/,
    "Must reject --skip-zip with --suite"
  );

  // 2. validateCachedTargetArtifact behavior with skipZip
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "f12-cache-test-"));
  try {
    const consumer = "sample-cache-plugin";
    const distPluginDir = path.join(tmpDir, consumer);
    await fs.promises.mkdir(distPluginDir, { recursive: true });

    const dummyDigest = "a".repeat(64);
    await fs.promises.writeFile(
      path.join(distPluginDir, "release-manifest.json"),
      JSON.stringify({
        consumer,
        manifestDigest: dummyDigest,
      }),
      "utf8"
    );

    const skipZipRecord = createTargetCacheRecord({
      artifactId: `${consumer}-profile-s`,
      consumer,
      sourceFingerprint: "src-fp",
      compositeFingerprint: "comp-fp",
      manifestDigest: dummyDigest,
      skipZip: true,
    });
    assert.equal(skipZipRecord.skipZip, true);
    assert.equal(skipZipRecord.gates.artifactIntegrity.status, "passed");

    // Case A: skipZip requested on a skipZip cache record with existing directory manifest -> valid
    const validCheck = await validateCachedTargetArtifact({
      cacheRecord: skipZipRecord,
      zipPath: path.join(tmpDir, `${consumer}.zip`),
      consumer,
      expectedCompositeFingerprint: "comp-fp",
      distDir: distPluginDir,
      skipZip: true,
    });
    assert.equal(validCheck.valid, true, "Valid directory manifest must satisfy skipZip cache check");

    // Case B: non-skipZip requested on a skipZip cache record -> invalid
    const invalidCheck1 = await validateCachedTargetArtifact({
      cacheRecord: skipZipRecord,
      zipPath: path.join(tmpDir, `${consumer}.zip`),
      consumer,
      expectedCompositeFingerprint: "comp-fp",
      skipZip: false,
    });
    assert.equal(invalidCheck1.valid, false);
    assert.match(invalidCheck1.reason, /was built with skipZip/);

    // Case C: skipZip requested on a non-skipZip cache record -> invalid
    const zipRecord = createTargetCacheRecord({
      artifactId: `${consumer}-profile-s`,
      consumer,
      sourceFingerprint: "src-fp",
      compositeFingerprint: "comp-fp",
      zipSha256: "b".repeat(64),
      manifestDigest: dummyDigest,
      skipZip: false,
    });
    const invalidCheck2 = await validateCachedTargetArtifact({
      cacheRecord: zipRecord,
      zipPath: path.join(tmpDir, `${consumer}.zip`),
      consumer,
      expectedCompositeFingerprint: "comp-fp",
      distDir: distPluginDir,
      skipZip: true,
    });
    assert.equal(invalidCheck2.valid, false);
    assert.match(invalidCheck2.reason, /was built with ZIP/);
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("F12/P1-01: failed final audit preserves previously published ZIP and directory", async () => {
  const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), "f12-audit-before-publish-"));
  try {
    const slug = "audit-gate-plugin";
    const srcDir = path.join(tmpRoot, "plugins", slug);
    await fs.promises.mkdir(srcDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(srcDir, "wpdev.json"),
      JSON.stringify({ slug, phpMinVersion: "7.4" }),
      "utf8"
    );
    await fs.promises.writeFile(
      path.join(srcDir, `${slug}.php`),
      `<?php\n/**\n * Plugin Name: Audit Gate\n */\nif (!defined('ABSPATH')) exit;\n`,
      "utf8"
    );

    const good = await prepareRelease({
      root: srcDir,
      skipTests: true,
      skipZip: false,
      inlineFramework: false,
      useCanonicalAssembler: true,
    });
    assert.ok(good.zipPath && fs.existsSync(good.zipPath), "good build must publish a ZIP");
    assert.equal(
      good.manifest?.verification?.auditedZipSha256,
      good.manifest?.outputProfileSZipSha256,
      "published digest must equal the audited digest"
    );
    const zipBefore = await fs.promises.readFile(good.zipPath);
    const markerPath = path.join(good.distRoot, "marker.txt");
    await fs.promises.writeFile(markerPath, "previous-release-marker", "utf8");

    // Poison the next candidate: configured Strauss package without scoping
    // output must fail the release audit's scoping check.
    await fs.promises.mkdir(path.join(srcDir, "vendor/nyholm/psr7/src"), { recursive: true });
    await fs.promises.writeFile(
      path.join(srcDir, "vendor/nyholm/psr7/src/Factory.php"),
      "<?php class Factory {}",
      "utf8"
    );
    await fs.promises.writeFile(
      path.join(srcDir, "composer.json"),
      JSON.stringify({
        name: "test/audit-gate-plugin",
        require: { php: ">=7.4", "nyholm/psr7": "^1.0" },
        extra: { strauss: { target_directory: "vendor-prefixed", packages: ["nyholm/psr7"] } },
      }),
      "utf8"
    );

    await assert.rejects(
      prepareRelease({
        root: srcDir,
        skipTests: true,
        skipZip: false,
        inlineFramework: false,
        useCanonicalAssembler: true,
      }),
      /scoping|audit/i,
      "candidate with unscoped configured package must be refused at audit"
    );

    const zipAfter = await fs.promises.readFile(good.zipPath);
    assert.ok(zipBefore.equals(zipAfter), "failed audit must leave the previous published ZIP byte-identical");
    assert.equal(
      await fs.promises.readFile(markerPath, "utf8"),
      "previous-release-marker",
      "failed audit must leave the previous published directory untouched"
    );
  } finally {
    await fs.promises.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("P2-03: digest-keyed release retention and durable mirror-mismatch record", async () => {
  const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), "f12-retention-"));
  try {
    const distDir = path.join(tmpRoot, "dist");
    const mirrorDir = path.join(tmpRoot, "deploy-artifacts");
    await fs.promises.mkdir(distDir, { recursive: true });
    await fs.promises.mkdir(mirrorDir, { recursive: true });
    const goodBytes = Buffer.from("good-artifact-bytes");
    const badBytes = Buffer.from("foreign-artifact-bytes");
    await fs.promises.writeFile(path.join(distDir, "good.zip"), goodBytes);
    await fs.promises.writeFile(path.join(distDir, "bad.zip"), badBytes);
    const { createHash } = await import("node:crypto");
    const goodDigest = createHash("sha256").update(goodBytes).digest("hex");

    const result = await syncDistToDeployArtifacts(distDir, {
      deployArtifactsDir: mirrorDir,
      expectedZipSha256: [goodDigest],
      logger: { log() {}, warn() {} },
    });

    assert.deepEqual(result.mismatched, ["bad.zip"]);
    // Approved bytes retained immutably by digest; foreign bytes are not.
    const retained = await fs.promises.readFile(path.join(distDir, "releases", `${goodDigest}.zip`));
    assert.ok(retained.equals(goodBytes), "retained release must be byte-identical to the approved artifact");
    assert.equal(fs.existsSync(path.join(mirrorDir, "bad.zip")), false, "mismatched ZIP must not be mirrored");
    // Mismatch persisted as retryable delivery evidence.
    const record = JSON.parse(await fs.promises.readFile(path.join(distDir, ".mirror-mismatches.json"), "utf8"));
    assert.deepEqual(record.mismatched, ["bad.zip"]);
    assert.ok(Array.isArray(record.expectedDigests) && record.expectedDigests.includes(goodDigest));
  } finally {
    await fs.promises.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("F12/P1-02: assembler embeds deterministic build identity executed from artifact PHP", async () => {
  const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), "f12-build-identity-"));
  try {
    const slug = "identity-embed-plugin";
    const srcDir = path.join(tmpRoot, "plugins", slug);
    await fs.promises.mkdir(srcDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(srcDir, "wpdev.json"),
      JSON.stringify({ slug, phpMinVersion: "7.4" }),
      "utf8"
    );
    await fs.promises.writeFile(
      path.join(srcDir, `${slug}.php`),
      `<?php\n/**\n * Plugin Name: Identity Embed\n */\nif (!defined('ABSPATH')) exit;\n`,
      "utf8"
    );

    const first = await prepareRelease({
      root: srcDir,
      skipTests: true,
      skipZip: false,
      inlineFramework: false,
      useCanonicalAssembler: true,
    });
    assert.ok(first.zipPath && fs.existsSync(first.zipPath), "build must publish a ZIP");
    const buildId = first.manifest?.buildId;
    assert.match(String(buildId), new RegExp(`^build-${slug}-[a-f0-9]{16}$`), `unexpected buildId shape: ${buildId}`);
    assert.equal(first.manifest?.verification?.runtimeIdentity?.buildId, buildId);
    assert.equal(first.manifest?.verification?.runtimeIdentity?.file, "build-identity.php");

    // Identity file ships in directory + ZIP and agrees with the manifest.
    const identityPath = path.join(first.distRoot, "build-identity.php");
    assert.ok(fs.existsSync(identityPath), "build-identity.php must ship in the artifact directory");
    const zipEntries = readZipEntries(await fs.promises.readFile(first.zipPath));
    assert.ok(
      zipEntries.some((e) => e.name === `${slug}/build-identity.php`),
      "build-identity.php must be inside the ZIP"
    );
    assert.ok(
      first.manifest.manifest.files.some((f) => f.path === "build-identity.php"),
      "identity file must be covered by the artifact manifest"
    );
    assert.equal(first.manifest.manifest.buildId, buildId, "embedded manifest buildId must equal the executed identity");

    // Executing the artifact PHP returns the same identity (not a disk read).
    const exec = spawnSync(
      "php",
      ["-r", "$v = require $argv[1]; echo json_encode($v);", identityPath],
      { encoding: "utf8" }
    );
    assert.equal(exec.status, 0, `php include must succeed: ${exec.stderr}`);
    const executed = JSON.parse(exec.stdout);
    assert.equal(executed.build_id, buildId, "executed identity must equal manifest buildId");
    assert.equal(executed.consumer, slug);

    // Deterministic: identical inputs reproduce identical identity + ZIP.
    const firstZipBytes = await fs.promises.readFile(first.zipPath);
    const second = await prepareRelease({
      root: srcDir,
      skipTests: true,
      skipZip: false,
      inlineFramework: false,
      useCanonicalAssembler: true,
    });
    assert.equal(second.manifest?.buildId, buildId, "rebuild with identical inputs must keep the same buildId");
    const secondZipBytes = await fs.promises.readFile(second.zipPath);
    assert.ok(firstZipBytes.equals(secondZipBytes), "rebuild with identical inputs must produce byte-identical ZIP");
  } finally {
    await fs.promises.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});
