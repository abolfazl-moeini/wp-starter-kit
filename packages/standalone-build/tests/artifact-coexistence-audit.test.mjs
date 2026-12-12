import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { auditArtifact } from "../verify-release-artifact.mjs";

async function setupTree(t, { artifactFiles, siblingFiles }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "coexist-audit-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const pluginsDir = path.join(tmp, "plugins");
  const artifact = path.join(pluginsDir, "plugin-a");
  const sibling = path.join(pluginsDir, "plugin-b");
  for (const [root, files] of [[artifact, artifactFiles], [sibling, siblingFiles]]) {
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, "artifact-manifest.json"), JSON.stringify({ manifestDigest: "dummy" }), "utf8");
    fs.writeFileSync(path.join(root, "composer.json"), JSON.stringify({ name: "test/plugin" }), "utf8");
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(root, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, "utf8");
    }
  }
  return { artifact, pluginsDir };
}

async function coexistenceFatals(artifact, pluginsDir) {
  const report = await auditArtifact(artifact, { skipLint: true, allowUnmanifested: true, pluginsDir });
  return report.fatals.filter((f) => f.check === "coexistence");
}

test("coexistence: class methods are not mistaken for global functions", async (t) => {
  const jumperFor = (cls) => `<?php
class ${cls} {
function get_keys($os = 'win') {
return array($os);
}
function get_defined_trigger_key() {
return 'g';
}
}
`;
  const { artifact, pluginsDir } = await setupTree(t, {
    artifactFiles: { "jumper.php": jumperFor("JumperA") },
    siblingFiles: { "jumper.php": jumperFor("JumperB") },
  });
  const fatals = await coexistenceFatals(artifact, pluginsDir);
  assert.equal(fatals.length, 0, `Methods inside a class body must not be treated as global symbols: ${JSON.stringify(fatals)}`);
});

test("coexistence: real top-level global collision still fails", async (t) => {
  const global = `<?php
class SharedGlobalThing {
}
`;
  const { artifact, pluginsDir } = await setupTree(t, {
    artifactFiles: { "thing.php": global },
    siblingFiles: { "thing.php": global },
  });
  const fatals = await coexistenceFatals(artifact, pluginsDir);
  assert.ok(fatals.length > 0, "Identical top-level global declarations must still be fatal");
  assert.match(fatals[0].message, /SharedGlobalThing/);
});

test("coexistence: hand loader with unrelated class_exists exempts nothing (P1-04 supersedes directory-wide exception)", async (t) => {
  // This fixture previously passed under the blanket closure exception:
  // the loader mentions class_exists() for a DIFFERENT (namespaced) symbol
  // while both artifacts declare the same unguarded global. Per-symbol
  // guard proof is required now, so the collision must be fatal.
  const closureClass = `<?php
defined('ABSPATH') || exit;
class Limitations {
public function go() { return 1; }
}
`;
  const loader = `<?php
if (class_exists('WPDevFramework\\\\Objects\\\\Limitations', false)) { return; }
require_once __DIR__ . '/modules/class-limitations.php';
`;
  const files = {
    "src/FrameworkClosure/modules/class-limitations.php": closureClass,
    "src/FrameworkClosure/functions-closure.php": loader,
  };
  const { artifact, pluginsDir } = await setupTree(t, {
    artifactFiles: files,
    siblingFiles: files,
  });
  const fatals = await coexistenceFatals(artifact, pluginsDir);
  assert.ok(fatals.length > 0, "Unguarded closure global shared across artifacts must still be fatal");
  assert.match(fatals[0].message, /Limitations/);
});

test("coexistence: generated loader graph exempts exactly the symbols it covers", async (t) => {
  const closureClass = `<?php
defined('ABSPATH') || exit;
class Limitations {
public function go() { return 1; }
}
`;
  const unguardedClass = `<?php
class UnguardedThing {
}
`;
  // Mirrors the generated template patterns the audit verifies: SPL
  // autoloader + existence-checked eager preload loop + classmap graph.
  const loader = `<?php
spl_autoload_register(function ($class) {
    if (class_exists($class, false)) { return; }
});
foreach (array() as $wpdev_eager_fqcn) {
    if (trait_exists($wpdev_eager_fqcn, false)) { continue; }
    if (class_exists($wpdev_eager_fqcn, false)) { continue; }
    if (interface_exists($wpdev_eager_fqcn, false)) { continue; }
}
`;
  const classmap = `<?php
return array(
  'map' => array(
    'Limitations' => '/modules/class-limitations.php',
  ),
  'traits' => array(),
  'preloads' => array(),
);
`;
  const files = {
    "src/FrameworkClosure/modules/class-limitations.php": closureClass,
    "src/FrameworkClosure/modules/class-unguarded.php": unguardedClass,
    "src/FrameworkClosure/functions-closure.php": loader,
    "src/FrameworkClosure/closure-classmap.php": classmap,
  };
  const { artifact, pluginsDir } = await setupTree(t, {
    artifactFiles: files,
    siblingFiles: files,
  });
  const fatals = await coexistenceFatals(artifact, pluginsDir);
  const messages = fatals.map((f) => f.message).join("\n");
  assert.ok(!/Limitations/.test(messages), `Classmap-covered symbol must be exempt: ${messages}`);
  assert.match(messages, /UnguardedThing/, "Symbol outside the loader graph must still be fatal");
});

test("coexistence: alternative-syntax guard encloses its exact symbol; guard text elsewhere exempts nothing", async (t) => {
  const guarded = `<?php
if (!class_exists('GuardedThing')):
class GuardedThing {
}
endif;
`;
  const commented = `<?php
// class_exists('CommentThing') mentioned in a comment proves nothing
class CommentThing {
}
`;
  const { artifact, pluginsDir } = await setupTree(t, {
    artifactFiles: { "guarded.php": guarded, "commented.php": commented },
    siblingFiles: { "guarded.php": guarded, "commented.php": commented },
  });
  const fatals = await coexistenceFatals(artifact, pluginsDir);
  const messages = fatals.map((f) => f.message).join("\n");
  assert.ok(!/GuardedThing/.test(messages), `Enclosed guard must exempt its exact symbol: ${messages}`);
  assert.match(messages, /CommentThing/, "Guard text inside a comment must not exempt a declaration");
});

async function scopingFatals(t, { straussPackages, vendorScoping }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "scoping-audit-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, "plugin-x");
  fs.mkdirSync(path.join(root, "vendor/nyholm/psr7/src"), { recursive: true });
  fs.writeFileSync(path.join(root, "vendor/nyholm/psr7/src/Factory.php"), "<?php class Factory {}", "utf8");
  fs.writeFileSync(path.join(root, "artifact-manifest.json"), JSON.stringify({ manifestDigest: "dummy" }), "utf8");
  fs.writeFileSync(
    path.join(root, "composer.json"),
    JSON.stringify({ name: "test/plugin", extra: { strauss: { target_directory: "vendor-prefixed", packages: straussPackages } } }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(root, "wpdev.json"),
    JSON.stringify({ slug: "plugin-x", features: { vendorScoping } }),
    "utf8"
  );
  const report = await auditArtifact(root, { skipLint: true, allowUnmanifested: true });
  return report.fatals.filter((f) => f.check === "scoping");
}

test("scoping: empty strauss packages list does not demand vendor-prefixed", async (t) => {
  const fatals = await scopingFatals(t, { straussPackages: [], vendorScoping: "on" });
  assert.equal(fatals.length, 0, `Empty packages list means nothing is configured for prefixing: ${JSON.stringify(fatals)}`);
});

test("scoping: configured packages fail even when no vendor tree ships at all (P1-04/P2-01)", async (t) => {
  // Previously the audit only fired when vendor/ contained third-party
  // entries, so a configured-but-unscoped artifact with no vendor tree
  // passed vacuously. Configuration alone now demands the prefixed
  // autoloader.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "scoping-novendor-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, "plugin-x");
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, "artifact-manifest.json"), JSON.stringify({ manifestDigest: "dummy" }), "utf8");
  fs.writeFileSync(
    path.join(root, "composer.json"),
    JSON.stringify({ name: "test/plugin", extra: { strauss: { target_directory: "vendor-prefixed", packages: ["acme/widget"] } } }),
    "utf8",
  );
  const report = await auditArtifact(root, { skipLint: true, allowUnmanifested: true });
  const fatals = report.fatals.filter((f) => f.check === "scoping");
  assert.ok(fatals.length > 0, "Configured scoping without any prefixed autoloader must be fatal");
  assert.match(fatals[0].message, /vendor-prefixed/);
});

test("scoping: configured packages without vendor-prefixed output still fail", async (t) => {
  const fatals = await scopingFatals(t, { straussPackages: ["nyholm/psr7"], vendorScoping: "on" });
  assert.ok(fatals.length > 0, "Configured scoping packages must produce vendor-prefixed/autoload.php");
  assert.match(fatals[0].message, /vendor-prefixed/);
});

test("coexistence: Plan3-transformed loader (mangled eager variable) still proves its graph", async (t) => {
  // In Profile S the generated loader passes through Plan 3, which mangles
  // local variables to $_v_<8hex>. The graph proof must recognize the
  // mangled emission, or every flattened closure global reads as a
  // collision (the drm-connector qualification failure).
  const closureClass = `<?php
class Limitations {
public function go() { return 1; }
}
`;
  const loader = `<?php
spl_autoload_register(function ($class) {
    if (class_exists($class, false)) { return; }
});
foreach (array() as $_v_ab12cd34) {
    if (trait_exists($_v_ab12cd34, false)) { continue; }
    if (class_exists($_v_ab12cd34, false)) { continue; }
    if (interface_exists($_v_ab12cd34, false)) { continue; }
}
`;
  const classmap = `<?php
return array(
  'map' => array(
    'Limitations' => '/modules/class-limitations.php',
  ),
  'traits' => array(),
  'preloads' => array(),
);
`;
  const files = {
    "src/FrameworkClosure/modules/class-limitations.php": closureClass,
    "src/FrameworkClosure/functions-closure.php": loader,
    "src/FrameworkClosure/closure-classmap.php": classmap,
  };
  const { artifact, pluginsDir } = await setupTree(t, {
    artifactFiles: files,
    siblingFiles: files,
  });
  const fatals = await coexistenceFatals(artifact, pluginsDir);
  assert.equal(fatals.length, 0, `Transformed-loader graph must exempt covered symbols: ${JSON.stringify(fatals)}`);
});

test("coexistence: flattened short-name emission is exempt only for its mapped file", async (t) => {
  // Profile S flattening emits the framework class under its short global
  // name while the classmap key remains the original FQCN. Exemption must
  // match short-name AND the exact mapped file (drm-connector qualification).
  const closureClass = `<?php
class Limitations {
public function go() { return 1; }
}
`;
  const strayClass = `<?php
class Limitations {
public function go() { return 2; }
}
`;
  const loader = `<?php
spl_autoload_register(function ($class) {
    if (class_exists($class, false)) { return; }
});
foreach (array() as $wpdev_eager_fqcn) {
    if (trait_exists($wpdev_eager_fqcn, false)) { continue; }
    if (class_exists($wpdev_eager_fqcn, false)) { continue; }
    if (interface_exists($wpdev_eager_fqcn, false)) { continue; }
}
`;
  const classmap = `<?php
return array(
  'map' => array(
    'WPDevFramework\\\\Objects\\\\Limitations' => '/modules/class-limitations.php',
  ),
  'traits' => array(),
  'preloads' => array(),
);
`;
  const files = {
    "src/FrameworkClosure/modules/class-limitations.php": closureClass,
    "src/FrameworkClosure/functions-closure.php": loader,
    "src/FrameworkClosure/closure-classmap.php": classmap,
  };
  const { artifact, pluginsDir } = await setupTree(t, {
    artifactFiles: files,
    siblingFiles: { "src/FrameworkClosure/modules/class-limitations.php": strayClass },
  });
  const fatals = await coexistenceFatals(artifact, pluginsDir);
  assert.equal(fatals.length, 0, `Mapped flattened emission must be exempt: ${JSON.stringify(fatals)}`);

  // Same short name from an UNMAPPED closure file is not exempt.
  const stray = await setupTree(t, {
    artifactFiles: { ...files, "src/FrameworkClosure/modules/stray.php": strayClass },
    siblingFiles: { "plain.php": strayClass },
  });
  const strayFatals = await coexistenceFatals(stray.artifact, stray.pluginsDir);
  assert.ok(strayFatals.length > 0, "Short-name declaration outside the mapped file must remain fatal");
});
