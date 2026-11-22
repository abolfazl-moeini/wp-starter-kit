import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { auditArtifact } from "../verify-release-artifact.mjs";

test("auditCorruptedFqcnStrings: fails closed on quadruple backslash corrupted FQCN", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "corrupted-fqcn-test-"));
  try {
    fs.writeFileSync(path.join(tempDir, "artifact-manifest.json"), JSON.stringify({ manifestDigest: "dummy" }), "utf8");
    fs.writeFileSync(path.join(tempDir, "composer.json"), JSON.stringify({ name: "test/plugin" }), "utf8");

    // File with corrupted quadruple backslash FQCN string: '\\\\WPDevFramework\\Admin_Pages\\Base_Admin_Page'
    const corruptedPhp = `<?php
class SamplePage {
    public function check($page) {
        return is_subclass_of($page, '\\\\\\\\WPDevFramework\\\\Admin_Pages\\\\Base_Admin_Page');
    }
}
`;
    fs.writeFileSync(path.join(tempDir, "test-page.php"), corruptedPhp, "utf8");

    const report = await auditArtifact(tempDir, {
      skipLint: true,
      allowUnmanifested: true,
    });

    const corruptedFatal = report.fatals.find((f) => f.check === "corrupted-fqcn-string");
    assert.ok(corruptedFatal, "Must report a fatal finding under check 'corrupted-fqcn-string'");
    assert.match(corruptedFatal.message, /Corrupted FQCN string with quadruple backslashes/);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("auditCorruptedFqcnStrings: passes on clean PHP files without corrupted FQCN", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "clean-fqcn-test-"));
  try {
    fs.writeFileSync(path.join(tempDir, "artifact-manifest.json"), JSON.stringify({ manifestDigest: "dummy" }), "utf8");
    fs.writeFileSync(path.join(tempDir, "composer.json"), JSON.stringify({ name: "test/plugin" }), "utf8");

    const cleanPhp = `<?php
class SamplePage {
    public function check($page) {
        return is_subclass_of($page, \\WPDevFramework\\Admin_Pages\\Base_Admin_Page::class);
    }
}
`;
    fs.writeFileSync(path.join(tempDir, "test-page.php"), cleanPhp, "utf8");

    const report = await auditArtifact(tempDir, {
      skipLint: true,
      allowUnmanifested: true,
    });

    const corruptedFatal = report.fatals.find((f) => f.check === "corrupted-fqcn-string");
    assert.strictEqual(corruptedFatal, undefined, "Must NOT report any corrupted-fqcn-string fatal on clean code");
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
