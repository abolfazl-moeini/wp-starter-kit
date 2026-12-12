import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { rm, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import { resolveContentRoot } from "../resolve-content-root.mjs";

const execFileAsync = promisify(execFile);
const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

let contentRoot = null;
if (process.env.WPDEV_CONTENT_ROOT) {
  contentRoot = path.resolve(process.env.WPDEV_CONTENT_ROOT);
} else {
  try {
    contentRoot = resolveContentRoot({ scriptDir: packageRoot, cwd: process.cwd(), env: process.env });
  } catch {
    contentRoot = null;
  }
}
const script = path.resolve(packageRoot, "run-protection-gates.mjs");

test("aggregates blocked read-only gates without mutating the workspace", { skip: !contentRoot ? "Requires WPDEV_CONTENT_ROOT" : false }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "wpdev-gates-"));
  const registry = path.join(root, "registry.json");
  const inventoryPath = path.join(contentRoot, "artifact-prefix-inventory.json");
  const inventoryBefore = fs.existsSync(inventoryPath) ? await readFile(inventoryPath, "utf8") : null;
  try {
    await writeFile(
      registry,
      JSON.stringify({
        version: 1,
        registryPurpose: "private-runtime-artifacts",
        digestScheme: "sha256(sorted-posix-path\\0file-bytes\\0)",
        artifacts: [],
      }),
    );

    await assert.rejects(
      execFileAsync(process.execPath, [
        script,
        contentRoot,
        "sample-profile-s-plugin",
        registry,
      ]),
      (error) => {
        const report = JSON.parse(error.stdout);
        assert.equal(report.status, "blocked");
        assert.deepEqual(
          report.gates.map((gate) => gate.name),
          ["composer-release-policy", "profile-a-readiness"],
        );
        assert.equal(report.gates[0].status, "ready");
        assert.equal(report.gates[1].status, "blocked");
        assert.deepEqual(
          report.evidenceGates.map((gate) => gate.name),
          ["closure-review-manifest", "test-portability-manifest", "settings-ownership-review", "serialized-callback-review", "profile-a-pre-registry-candidate", "template-dependency-review", "hook-contract-review", "hook-contract-dynamic-domain", "template-resolver-contract", "prefix-migration-contract"],
          "Draft portability, settings, closure, serialized callback, template dependency, hook dynamic domain, template resolver, and migration evidence must be reported without converting any into a promotion gate",
        );
        for (const evidenceGate of report.evidenceGates) {
          assert.ok(
            evidenceGate.status === "valid-review-evidence" || evidenceGate.status === "blocked",
            `evidence gate ${evidenceGate.name} status should be valid-review-evidence or blocked`,
          );
          assert.notEqual(evidenceGate.report?.promotionReady, true);
        }
        assert.ok(
          report.failures.some((failure) =>
            failure.includes("profile-a-readiness: immutable prefix registry:"),
          ),
        );
        return true;
      },
    );
    if (inventoryBefore !== null) {
      assert.equal(await readFile(inventoryPath, "utf8"), inventoryBefore);
    } else {
      assert.equal(fs.existsSync(inventoryPath), false);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


test("P2-03: stale approved resolver evidence remains blocked (hermetic)", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "wpdev-gates-stale-"));
  try {
    const contentRootFixture = path.join(root, "wp-content");
    const devDir = path.join(contentRootFixture, "plugins", "sample-profile-s-plugin", "dev");
    await fs.promises.mkdir(devDir, { recursive: true });
    const registry = path.join(root, "registry.json");
    await writeFile(
      registry,
      JSON.stringify({
        version: 1,
        registryPurpose: "private-runtime-artifacts",
        digestScheme: "sha256(sorted-posix-path\\0file-bytes\\0)",
        artifacts: [],
      }),
    );
    // Stale evidence: claims "approved" promotion while carrying no
    // resolution proof and an open blocker. The gate must stay blocked —
    // yesterday's approval shape cannot be replayed as current evidence.
    await writeFile(
      path.join(devDir, "template-resolver-contract.json"),
      JSON.stringify({
        schema: 1,
        status: "approved",
        buildInput: true,
        source: { path: "src/View.php", expression: "resolve_template('x')", call: "resolve_template" },
        evidence: { implementation: "src/View.php", tests: [] },
        resolver: { rootPolicy: "theme", viewPolicy: "theme" },
        failClosed: ["throw on unresolved"],
        blockers: ["stale open blocker"],
      }),
    );

    await assert.rejects(
      execFileAsync(process.execPath, [script, contentRootFixture, "sample-profile-s-plugin", registry]),
      (error) => {
        const report = JSON.parse(error.stdout);
        const gate = report.evidenceGates.find((g) => g.name === "template-resolver-contract");
        assert.ok(gate, "template-resolver-contract gate must be reported");
        assert.equal(gate.status, "blocked", "stale approved evidence must not pass as valid-review-evidence");
        const failuresText = JSON.stringify(gate.report?.failures || report.failures || []);
        assert.match(failuresText, /resolution evidence is required|blockers must be empty/);
        return true;
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
