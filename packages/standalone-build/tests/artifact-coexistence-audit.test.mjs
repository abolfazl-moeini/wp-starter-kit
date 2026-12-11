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

test("coexistence: loader-guarded FrameworkClosure symbols do not collide", async (t) => {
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
  assert.equal(fatals.length, 0, `Loader-guarded closure symbols must not be flagged: ${JSON.stringify(fatals)}`);
});
