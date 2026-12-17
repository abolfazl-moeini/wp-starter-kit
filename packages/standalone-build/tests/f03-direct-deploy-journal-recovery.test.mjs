import assert from "node:assert/strict";
import { execFile, fork } from "node:child_process";
import fs from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { fileURLToPath } from "node:url";

import { generateArtifactManifest, createCanonicalZip } from "../canonical-artifact-manifest.mjs";
import {
  runDirectDeployTransaction,
} from "../build-all-standalone-plugins.mjs";
import { runDeployCli } from "../deploy-standalone-plugin.mjs";
import { recoverInterruptedDeployment } from "../build-cache-engine.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const execFileAsync = promisify(execFile);

async function createValidCandidateZip({ tmpRoot, pluginName, version = "v2" }) {
  const staging = path.join(tmpRoot, `stage-${pluginName}-${version}`, pluginName);
  await mkdir(staging, { recursive: true });
  await writeFile(path.join(staging, `${pluginName}.php`), `<?php // ${version}\necho '${version}';`);
  await mkdir(path.join(staging, "src/FrameworkClosure"), { recursive: true });
  await writeFile(
    path.join(staging, "src/FrameworkClosure/functions-closure.php"),
    "<?php // framework closure\n"
  );
  const manifest = await generateArtifactManifest({
    rootDir: staging,
    consumer: pluginName,
    profile: "Profile S",
  });
  await writeFile(path.join(staging, "artifact-manifest.json"), JSON.stringify(manifest, null, 2));

  const zipPath = path.join(tmpRoot, `${pluginName}-${version}-profile-s.zip`);
  await createCanonicalZip({
    sourceRoot: staging,
    outputZip: zipPath,
    rootName: pluginName,
  });
  return zipPath;
}

test("F03: Direct deploy executes transactionally, creates receipt and cleans journal upon commit", async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "f03-direct-deploy-"));
  try {
    const pluginsDir = path.join(tmpRoot, "plugins");
    const distDir = path.join(tmpRoot, "dist");
    const pluginName = "sample-standalone-plugin";
    const targetDir = path.join(pluginsDir, pluginName);

    // Initial version v1
    await mkdir(targetDir, { recursive: true });
    await writeFile(path.join(targetDir, `${pluginName}.php`), "<?php echo 'v1';");

    const v2Zip = await createValidCandidateZip({ tmpRoot, pluginName, version: "v2" });

    const result = await runDirectDeployTransaction({
      zipPath: v2Zip,
      pluginSlug: pluginName,
      options: {
        contentRoot: tmpRoot,
        pluginsDir,
        distDir,
      },
    });

    assert.equal(result.success, true, "Direct deploy must succeed");
    assert.equal(fs.existsSync(targetDir), true, "Target dir must exist");
    const content = await readFile(path.join(targetDir, `${pluginName}.php`), "utf8");
    assert.ok(content.includes("v2"), "Target must contain v2");

    // Receipt must be created
    const receiptFile = path.join(distDir, ".deploy-receipts", `${pluginName}.receipt.json`);
    assert.equal(fs.existsSync(receiptFile), true, "Receipt file must exist");
    const receipt = JSON.parse(await readFile(receiptFile, "utf8"));
    assert.equal(receipt.consumer, pluginName);
    assert.equal(typeof receipt.zipSha256, "string");

    // Journal file must be deleted upon clean completion
    const journalFile = path.join(distDir, ".deploy-journal.json");
    assert.equal(fs.existsSync(journalFile), false, "Journal file must be removed after successful commit");
  } finally {
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("F03: Interrupted direct deploy (SIGKILL after backup rename) is recovered on subsequent run", async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "f03-recovery-"));
  try {
    const pluginsDir = path.join(tmpRoot, "plugins");
    const distDir = path.join(tmpRoot, "dist");
    const pluginName = "sample-standalone-plugin";
    const targetDir = path.join(pluginsDir, pluginName);

    // Initial version v1
    await mkdir(targetDir, { recursive: true });
    await writeFile(path.join(targetDir, `${pluginName}.php`), "<?php echo 'v1-healthy';");

    const v2Zip = await createValidCandidateZip({ tmpRoot, pluginName, version: "v2" });

    // Run first deploy and kill it when backup is renamed
    const helperScript = path.join(tmpRoot, "crash-deploy.mjs");
    const packageBuildPath = path.resolve(__dirname, "../build-all-standalone-plugins.mjs");
    await writeFile(
      helperScript,
      `import { runDirectDeployTransaction } from "${packageBuildPath}";
runDirectDeployTransaction({
  zipPath: "${v2Zip}",
  pluginSlug: "${pluginName}",
  options: {
    contentRoot: "${tmpRoot}",
    pluginsDir: "${pluginsDir}",
    distDir: "${distDir}",
    onPhaseChange: async (phase) => {
      if (phase === "backup_renamed") {
        process.kill(process.pid, "SIGKILL");
      }
    },
  },
}).catch(() => process.exit(1));
`,
      "utf8"
    );

    try {
      await execFileAsync("node", [helperScript]);
    } catch {
      // Expected to exit with SIGKILL
    }

    // At this point, target is missing and backup exists, journal records interrupted transaction!
    const journalFile = path.join(distDir, ".deploy-journal.json");
    assert.equal(fs.existsSync(journalFile), true, "Journal must be present after crash");

    // Now invoke direct deploy again: startup recovery must roll back previous crash and deploy v2!
    let recoveredCount = 0;
    const rerunResult = await runDirectDeployTransaction({
      zipPath: v2Zip,
      pluginSlug: pluginName,
      options: {
        contentRoot: tmpRoot,
        pluginsDir,
        distDir,
        onRecovered: () => {
          recoveredCount++;
        },
      },
    });

    assert.equal(rerunResult.success, true, "Rerun must succeed");
    assert.equal(recoveredCount, 1, "Must have recovered interrupted deployment on startup");
    assert.equal(fs.existsSync(targetDir), true, "Target must exist");
    const content = await readFile(path.join(targetDir, `${pluginName}.php`), "utf8");
    assert.ok(content.includes("v2"), "Target must contain v2 content");
  } finally {
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("F03/P1-02 G5: first-install failure after swap removes the candidate and writes no receipt", async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "f03-first-install-"));
  try {
    const pluginsDir = path.join(tmpRoot, "plugins");
    const distDir = path.join(tmpRoot, "dist");
    const pluginName = "sample-standalone-plugin";
    const targetDir = path.join(pluginsDir, pluginName);
    await mkdir(pluginsDir, { recursive: true });

    const v2Zip = await createValidCandidateZip({ tmpRoot, pluginName, version: "v2" });

    await assert.rejects(
      runDirectDeployTransaction({
        zipPath: v2Zip,
        pluginSlug: pluginName,
        options: {
          contentRoot: tmpRoot,
          pluginsDir,
          distDir,
          injectFailure: "after_swap_before_receipt",
        },
      }),
      /Injected failure after swap, before receipt publish/,
    );

    assert.equal(fs.existsSync(targetDir), false, "Rejected first-install candidate must not remain serving");
    const receiptFile = path.join(distDir, ".deploy-receipts", `${pluginName}.receipt.json`);
    assert.equal(fs.existsSync(receiptFile), false, "No receipt may exist for a rejected first install");
  } finally {
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("F03/P1-02 G5: failure after receipt publish reverts disk and receipt to the predecessor", async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "f03-receipt-revert-"));
  try {
    const pluginsDir = path.join(tmpRoot, "plugins");
    const distDir = path.join(tmpRoot, "dist");
    const pluginName = "sample-standalone-plugin";
    const targetDir = path.join(pluginsDir, pluginName);

    await mkdir(targetDir, { recursive: true });
    await writeFile(path.join(targetDir, `${pluginName}.php`), "<?php echo 'v1';");
    const receiptsDir = path.join(distDir, ".deploy-receipts");
    await mkdir(receiptsDir, { recursive: true });
    const originalReceipt = { consumer: pluginName, marker: "predecessor-receipt" };
    const receiptFile = path.join(receiptsDir, `${pluginName}.receipt.json`);
    await writeFile(receiptFile, JSON.stringify(originalReceipt, null, 2), "utf8");

    const v2Zip = await createValidCandidateZip({ tmpRoot, pluginName, version: "v2" });

    await assert.rejects(
      runDirectDeployTransaction({
        zipPath: v2Zip,
        pluginSlug: pluginName,
        options: {
          contentRoot: tmpRoot,
          pluginsDir,
          distDir,
          injectFailure: "after_receipt_before_commit",
        },
      }),
      /Injected failure after receipt publish, before journal commit/,
    );

    const content = await readFile(path.join(targetDir, `${pluginName}.php`), "utf8");
    assert.ok(content.includes("v1"), "Predecessor bytes must be restored on disk");
    const reverted = JSON.parse(await readFile(receiptFile, "utf8"));
    assert.deepEqual(reverted, originalReceipt, "Published receipt must be reverted to the predecessor receipt");
    const journal = JSON.parse(await readFile(path.join(distDir, ".deploy-journal.json"), "utf8"));
    assert.equal(journal.phase, "rolled_back", "Journal must record the completed rollback");
  } finally {
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

async function crashAfterBackupRename(tmpRoot) {
  const pluginsDir = path.join(tmpRoot, "plugins");
  const distDir = path.join(tmpRoot, "dist");
  const pluginName = "sample-standalone-plugin";
  const targetDir = path.join(pluginsDir, pluginName);
  await mkdir(targetDir, { recursive: true });
  await writeFile(path.join(targetDir, `${pluginName}.php`), "<?php echo 'v1-healthy';");
  await writeFile(
    path.join(targetDir, "build-identity.php"),
    "<?php\n$wpdevBuildIdentity = array('build_id' => 'build-v1', 'consumer' => 'sample-standalone-plugin');\nreturn $wpdevBuildIdentity;\n",
  );
  const v2Zip = await createValidCandidateZip({ tmpRoot, pluginName, version: "v2" });
  const helperScript = path.join(tmpRoot, "crash-deploy.mjs");
  const packageBuildPath = path.resolve(__dirname, "../build-all-standalone-plugins.mjs");
  await writeFile(
    helperScript,
    `import { runDirectDeployTransaction } from "${packageBuildPath}";
runDirectDeployTransaction({
  zipPath: "${v2Zip}",
  pluginSlug: "${pluginName}",
  options: {
    contentRoot: "${tmpRoot}",
    pluginsDir: "${pluginsDir}",
    distDir: "${distDir}",
    onPhaseChange: async (phase) => {
      if (phase === "backup_renamed") {
        process.kill(process.pid, "SIGKILL");
      }
    },
  },
}).catch(() => process.exit(1));
`,
    "utf8",
  );
  try {
    await execFileAsync("node", [helperScript]);
  } catch {
    // Expected SIGKILL termination.
  }
  return { pluginsDir, distDir, pluginName, targetDir };
}

test("F03/P1-02 G2: interrupted recovery probes the restored predecessor identity", async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "f03-recovery-probe-"));
  try {
    const { pluginsDir, distDir, pluginName, targetDir } = await crashAfterBackupRename(tmpRoot);
    const journalFile = path.join(distDir, ".deploy-journal.json");
    assert.equal(fs.existsSync(journalFile), true, "Interrupted journal must exist");

    // Stale serving identity after disk restore: disk is restored, web proof
    // is recorded as recovery-needed (not rollback_failed permanent halt),
    // matching the direct-transaction catch behavior. Future runs stay clean.
    const result = await recoverInterruptedDeployment({
      journalFile,
      pluginsDir,
      distDir,
      runtimeProbe: async () => ({ buildId: "build-STALE", consumer: pluginName, ready: true }),
    });
    assert.equal(result.recovered, true);
    assert.equal(result.runtimeRecovery, "recovery-needed");
    const contentAfterStale = await readFile(path.join(targetDir, `${pluginName}.php`), "utf8");
    assert.ok(contentAfterStale.includes("v1-healthy"), "Disk restore still happened before the failed proof");
    assert.equal(fs.existsSync(journalFile), false, "Terminal rolled_back journal must clear so future runs are not bricked");
  } finally {
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("F03/P1-02 G2: interrupted recovery succeeds when the pool proves the predecessor", async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "f03-recovery-probe-ok-"));
  try {
    const { pluginsDir, distDir, pluginName, targetDir } = await crashAfterBackupRename(tmpRoot);
    const journalFile = path.join(distDir, ".deploy-journal.json");
    const result = await recoverInterruptedDeployment({
      journalFile,
      pluginsDir,
      distDir,
      runtimeProbe: async () => ({ buildId: "build-v1", consumer: pluginName, ready: true }),
    });
    assert.equal(result.recovered, true);
    const content = await readFile(path.join(targetDir, `${pluginName}.php`), "utf8");
    assert.ok(content.includes("v1-healthy"), "Predecessor must be restored");
    assert.equal(fs.existsSync(path.join(targetDir, "build-identity.php")), true);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

async function createCandidateWithManifest({ tmpRoot, pluginName, version = "v2", buildId }) {
  const staging = path.join(tmpRoot, `stage-${pluginName}-${version}-identity`, pluginName);
  await mkdir(staging, { recursive: true });
  await writeFile(path.join(staging, `${pluginName}.php`), `<?php // ${version}\necho '${version}';`);
  await mkdir(path.join(staging, "src/FrameworkClosure"), { recursive: true });
  await writeFile(path.join(staging, "src/FrameworkClosure/functions-closure.php"), "<?php // framework closure\n");
  await writeFile(
    path.join(staging, "build-identity.php"),
    `<?php return ['build_id' => '${buildId}', 'consumer' => '${pluginName}'];\n`
  );
  const manifest = await generateArtifactManifest({
    rootDir: staging,
    consumer: pluginName,
    profile: "Profile S",
    buildId,
  });
  await writeFile(path.join(staging, "artifact-manifest.json"), JSON.stringify(manifest, null, 2));
  const zipPath = path.join(tmpRoot, `${pluginName}-${version}-identity-profile-s.zip`);
  await createCanonicalZip({ sourceRoot: staging, outputZip: zipPath, rootName: pluginName });
  return { zipPath, manifest };
}

async function writeV1Target({ targetDir, pluginName, buildId }) {
  await mkdir(path.join(targetDir, "src/FrameworkClosure"), { recursive: true });
  await writeFile(path.join(targetDir, `${pluginName}.php`), "<?php echo 'v1';");
  await writeFile(path.join(targetDir, "src/FrameworkClosure/functions-closure.php"), "<?php // framework closure\n");
  await writeFile(
    path.join(targetDir, "build-identity.php"),
    `<?php return ['build_id' => '${buildId}', 'consumer' => '${pluginName}'];\n`
  );
  const manifest = await generateArtifactManifest({
    rootDir: targetDir,
    consumer: pluginName,
    profile: "Profile S",
    buildId,
  });
  await writeFile(path.join(targetDir, "artifact-manifest.json"), JSON.stringify(manifest, null, 2));
  return manifest;
}

test("F03/P1-02: backup retained until durable commit, then purged; receipt records filesystem-only runtime evidence", async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "f03-retention-"));
  try {
    const pluginsDir = path.join(tmpRoot, "plugins");
    const distDir = path.join(tmpRoot, "dist");
    const pluginName = "sample-standalone-plugin";
    const targetDir = path.join(pluginsDir, pluginName);
    await writeV1Target({ targetDir, pluginName, buildId: "build-sample-v1" });
    const { zipPath, manifest: m2 } = await createCandidateWithManifest({
      tmpRoot,
      pluginName,
      version: "v2",
      buildId: "build-sample-v2",
    });

    const result = await runDirectDeployTransaction({
      zipPath,
      pluginSlug: pluginName,
      options: { contentRoot: tmpRoot, pluginsDir, distDir },
    });

    assert.equal(result.success, true);
    assert.equal(result.backupDir, null, "default retention must purge backup after commit and report null");
    assert.equal(result.runtimeVerification?.status, "filesystem-only");
    assert.equal(result.buildId, "build-sample-v2");

    const entries = await fs.promises.readdir(pluginsDir);
    assert.deepEqual(entries.sort(), [pluginName], "no backup/staging residue may remain after commit purge");

    const receipt = JSON.parse(await readFile(path.join(distDir, ".deploy-receipts", `${pluginName}.receipt.json`), "utf8"));
    assert.equal(receipt.buildId, "build-sample-v2");
    assert.equal(receipt.zipSha256.length, 64);
    assert.equal(receipt.runtimeVerification?.status, "filesystem-only");
    assert.equal(receipt.manifestDigest, m2.manifestDigest);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("F03/P1-02: failure after swap before receipt restores predecessor immediately and marks journal rolled_back", async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "f03-receipt-window-"));
  try {
    const pluginsDir = path.join(tmpRoot, "plugins");
    const distDir = path.join(tmpRoot, "dist");
    const pluginName = "sample-standalone-plugin";
    const targetDir = path.join(pluginsDir, pluginName);
    await writeV1Target({ targetDir, pluginName, buildId: "build-sample-v1" });
    const { zipPath } = await createCandidateWithManifest({
      tmpRoot,
      pluginName,
      version: "v2",
      buildId: "build-sample-v2",
    });

    const err = await runDirectDeployTransaction({
      zipPath,
      pluginSlug: pluginName,
      options: {
        contentRoot: tmpRoot,
        pluginsDir,
        distDir,
        injectFailure: "after_swap_before_receipt",
      },
    }).catch((e) => e);

    assert.match(String(err?.message), /Injected failure after swap, before receipt publish/);
    const content = await readFile(path.join(targetDir, `${pluginName}.php`), "utf8");
    assert.ok(content.includes("v1"), "predecessor must be restored in the same run, not left for next-run recovery");
    assert.equal(err.runtimeRecovery?.status, "restored");

    const journal = JSON.parse(await readFile(path.join(distDir, ".deploy-journal.json"), "utf8"));
    assert.equal(journal.phase, "rolled_back");

    const entries = await fs.promises.readdir(pluginsDir);
    assert.deepEqual(entries.sort(), [pluginName], "backup must be consumed by the restore, not left behind");

    // Next run must recover cleanly (rolled_back journal) and deploy v2.
    const rerun = await runDirectDeployTransaction({
      zipPath,
      pluginSlug: pluginName,
      options: { contentRoot: tmpRoot, pluginsDir, distDir },
    });
    assert.equal(rerun.success, true);
    const after = await readFile(path.join(targetDir, `${pluginName}.php`), "utf8");
    assert.ok(after.includes("v2"), "rerun must deploy the candidate");
  } finally {
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("F03/P1-02: receipt-window failure with stale predecessor proof records recovery-needed", async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "f03-receipt-window-web-"));
  try {
    const pluginsDir = path.join(tmpRoot, "plugins");
    const distDir = path.join(tmpRoot, "dist");
    const pluginName = "sample-standalone-plugin";
    const targetDir = path.join(pluginsDir, pluginName);
    await writeV1Target({ targetDir, pluginName, buildId: "build-sample-v1" });
    const { zipPath } = await createCandidateWithManifest({
      tmpRoot,
      pluginName,
      version: "v2",
      buildId: "build-sample-v2",
    });

    let probeCalls = 0;
    const err = await runDirectDeployTransaction({
      zipPath,
      pluginSlug: pluginName,
      options: {
        contentRoot: tmpRoot,
        pluginsDir,
        distDir,
        injectFailure: "after_swap_before_receipt",
        // Candidate probe passes (call 1 = v2); recovery probe keeps
        // reporting v2 while the restored predecessor is v1 -> mismatch.
        runtimeProbe: async () => {
          probeCalls++;
          return { buildId: "build-sample-v2", ready: true };
        },
      },
    }).catch((e) => e);

    assert.match(String(err?.message), /Injected failure after swap/);
    assert.ok(probeCalls >= 2, `candidate + recovery probes expected, got ${probeCalls}`);
    const content = await readFile(path.join(targetDir, `${pluginName}.php`), "utf8");
    assert.ok(content.includes("v1"), "disk predecessor must be restored");
    assert.equal(err.runtimeRecovery?.status, "recovery-needed");
    assert.equal(err.runtimeRecovery?.previousBuildId, "build-sample-v1");
  } finally {
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("F03/P1-02: recovery accepts a backup_rename_intent journal where the backup rename never happened", async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "f03-intent-recovery-"));
  try {
    const pluginsDir = path.join(tmpRoot, "plugins");
    const distDir = path.join(tmpRoot, "dist");
    const journalFile = path.join(distDir, ".deploy-journal.json");
    const pluginName = "sample-standalone-plugin";
    const targetDir = path.join(pluginsDir, pluginName);
    const txId = "tx-1725178000000-intentcrash";
    await mkdir(targetDir, { recursive: true });
    await mkdir(distDir, { recursive: true });
    await writeFile(path.join(targetDir, `${pluginName}.php`), "<?php echo 'v1-intact';");

    // The intent phase is journaled BEFORE the atomic rename. A crash in
    // that window leaves an intact target and no backup: recovery must not
    // declare rollback_failed (which halts every future run).
    await writeFile(
      journalFile,
      JSON.stringify(
        {
          schemaVersion: 2,
          txId,
          revision: 2,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          phase: "prepared",
          targets: [
            {
              consumer: pluginName,
              preExisting: true,
              phase: "backup_rename_intent",
              backupToken: `.${pluginName}.backup-${txId}`,
              stagingToken: `.${pluginName}.staging-${txId}`,
              candidateZipSha: "a".repeat(64),
              candidateManifestDigest: "b".repeat(64),
            },
          ],
          publication: { receipts: {}, cache: null, backupsPurged: false },
          error: null,
        },
        null,
        2,
      ),
      "utf8",
    );

    const result = await recoverInterruptedDeployment({ journalFile, pluginsDir, distDir });

    assert.equal(result.recovered, true);
    const content = await readFile(path.join(targetDir, `${pluginName}.php`), "utf8");
    assert.ok(content.includes("v1-intact"), "untouched predecessor must survive recovery");
    assert.equal(fs.existsSync(journalFile), false, "recovered journal must be cleared");
  } finally {
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("F03/P1-02: receipt and cache backups promised by the journal exist before the publishing phase", async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "f03-publication-backup-"));
  try {
    const pluginsDir = path.join(tmpRoot, "plugins");
    const distDir = path.join(tmpRoot, "dist");
    const pluginName = "sample-standalone-plugin";
    const targetDir = path.join(pluginsDir, pluginName);
    await writeV1Target({ targetDir, pluginName, buildId: "build-sample-v1" });

    // Predecessor receipt + cache that recovery must be able to restore.
    const receiptsDir = path.join(distDir, ".deploy-receipts");
    await mkdir(receiptsDir, { recursive: true });
    const receiptFile = path.join(receiptsDir, `${pluginName}.receipt.json`);
    const receiptText = JSON.stringify({ consumer: pluginName, marker: "predecessor-receipt" }, null, 2);
    await writeFile(receiptFile, receiptText, "utf8");
    const cacheFile = path.join(distDir, ".build-cache.json");
    const cacheText = JSON.stringify({ marker: "predecessor-cache" }, null, 2) + "\n";
    await writeFile(cacheFile, cacheText, "utf8");

    const { zipPath } = await createCandidateWithManifest({
      tmpRoot,
      pluginName,
      version: "v2",
      buildId: "build-sample-v2",
    });

    await assert.rejects(
      runDirectDeployTransaction({
        zipPath,
        pluginSlug: pluginName,
        options: {
          contentRoot: tmpRoot,
          pluginsDir,
          distDir,
          injectFailure: "after_receipt_before_commit",
        },
      }),
      /Injected failure after receipt publish, before journal commit/,
    );

    const journal = JSON.parse(await readFile(path.join(distDir, ".deploy-journal.json"), "utf8"));
    const txBackupDir = path.join(distDir, `.tx-backup-${journal.txId}`);
    const receiptBackup = await readFile(path.join(txBackupDir, ".deploy-receipts", `${pluginName}.receipt.json`), "utf8");
    assert.equal(receiptBackup, receiptText, "predecessor receipt bytes must be backed up exactly");
    const cacheBackup = await readFile(path.join(txBackupDir, ".build-cache.json"), "utf8");
    assert.equal(cacheBackup, cacheText, "predecessor cache bytes must be backed up exactly");

    // The journal must not claim a backup that does not exist.
    assert.equal(journal.publication.receipts[pluginName].backupStatus, "backed_up");
    assert.equal(journal.publication.cache.backupStatus, "backed_up");
  } finally {
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});
