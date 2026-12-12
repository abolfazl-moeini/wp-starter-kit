/**
 * P1-02 Docker Web-SAPI proof: OPcache-warmed stale identity detection.
 *
 * Reproduces the production incident shape end to end on mod_php:
 *  1. deploy artifact A (directory swap) and warm OPcache by requesting
 *     its build-identity endpoint;
 *  2. swap in artifact B by directory rename — disk now carries B while
 *     the serving pool still executes A (validate_timestamps=0);
 *  3. the runtime probe must REJECT B (identity mismatch) — a healthy
 *     HTTP 200 alone would have passed a liveness check;
 *  4. operator refresh (container restart) → probe accepts B;
 *  5. rollback swap back to A + refresh → probe accepts A.
 *
 * No shared wpdev host exists in the docroot: the identity file is the
 * entire contract surface, exactly as the assembler emits it.
 * Skips cleanly when Docker or the wordpress:php7.4-apache image is
 * unavailable (run via `npm run test:docker-smoke` on Docker hosts).
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { createHttpRuntimeProbe, verifyDeployedRuntime } from "../runtime-verification.mjs";

const execFileAsync = promisify(execFile);
const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const IMAGE = "wordpress:php7.4-apache";
const CONTAINER = `wpdev-opcache-identity-${process.pid}`;

async function dockerAvailable() {
  try {
    await execFileAsync("docker", ["version", "--format", "{{.Server.Version}}"], { timeout: 15000 });
    const { stdout } = await execFileAsync("docker", ["image", "inspect", IMAGE, "--format", "{{.Id}}"], { timeout: 15000 });
    return Boolean(String(stdout || "").trim());
  } catch {
    return false;
  }
}

function identityPhp(buildId, consumer) {
  return [
    "<?php",
    `$wpdevBuildIdentity = [`,
    `    'build_id' => ${JSON.stringify(buildId)},`,
    `    'consumer' => ${JSON.stringify(consumer)},`,
    `    'profile' => 'test',`,
    `];`,
    `if (PHP_SAPI !== 'cli'`,
    `    && isset($_SERVER['SCRIPT_FILENAME'])`,
    `    && realpath((string) $_SERVER['SCRIPT_FILENAME']) === __FILE__`,
    `    && isset($_GET['wpdev_build_identity'])`,
    `) {`,
    `    http_response_code(200);`,
    `    header('Content-Type: application/json');`,
    `    echo json_encode($wpdevBuildIdentity + ['ready' => true]);`,
    `    exit;`,
    `}`,
    `return $wpdevBuildIdentity;`,
    "",
  ].join("\n");
}

async function writeArtifact(rootDir, consumer, buildId) {
  await mkdir(rootDir, { recursive: true });
  await writeFile(path.join(rootDir, "build-identity.php"), identityPhp(buildId, consumer), "utf8");
  await writeFile(path.join(rootDir, `${consumer}.php`), "<?php\n// fixture artifact\n", "utf8");
}

async function mappedPort() {
  const { stdout } = await execFileAsync("docker", ["port", CONTAINER, "80/tcp"]);
  const match = String(stdout).match(/:(\d+)\s*$/m);
  assert.ok(match, `docker port mapping missing: ${stdout}`);
  return Number(match[1]);
}

// Docker Desktop may assign a NEW ephemeral host port on `docker restart`,
// so the mapped port must be re-resolved before every request/probe —
// caching it once makes post-restart polls hit a dead port (ECONNREFUSED).
async function identityUrl(consumer) {
  const port = await mappedPort();
  return `http://127.0.0.1:${port}/wp-content/plugins/${consumer}/build-identity.php?wpdev_build_identity=1`;
}

async function fetchIdentity(consumer) {
  const res = await fetch(await identityUrl(consumer));
  return res.json();
}

async function fetchIdentityWhenReady(consumer, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      return await fetchIdentity(consumer);
    } catch (err) {
      lastError = err;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  throw lastError || new Error("container server never became ready");
}

function currentProbe(consumer) {
  return async ({ signal } = {}) =>
    createHttpRuntimeProbe({ healthUrl: await identityUrl(consumer) })({ signal });
}

test(
  "Docker OPcache identity: stale serving bytecode is rejected, refresh + rollback prove predecessors",
  { skip: false },
  async (t) => {
    if (!(await dockerAvailable())) {
      t.skip(`Docker or ${IMAGE} image unavailable; OPcache identity proof requires a Docker host`);
      return;
    }

    const scratch = await mkdtemp(path.join(os.tmpdir(), "opcache-identity-"));
    const docroot = path.join(scratch, "docroot");
    const pluginsDir = path.join(docroot, "wp-content", "plugins");
    const consumer = "fixture-plugin";
    const idA = "build-fixture-a1111111";
    const idB = "build-fixture-b2222222";
    try {
      await writeArtifact(path.join(pluginsDir, consumer), consumer, idA);
      await writeArtifact(path.join(pluginsDir, `${consumer}-next`), consumer, idB);
      await writeFile(path.join(scratch, "zz-test.ini"), "opcache.validate_timestamps=0\nopcache.revalidate_freq=0\n", "utf8");

      await execFileAsync("docker", [
        "run", "-d", "--name", CONTAINER,
        "-v", `${docroot}:/var/www/html:rw`,
        "-v", `${path.join(scratch, "zz-test.ini")}:/usr/local/etc/php/conf.d/zz-test.ini:ro`,
        "-p", "127.0.0.1::80",
        "--platform", "linux/arm64",
        IMAGE,
      ]);
      await mappedPort();
      // Warm OPcache with artifact A (poll until Apache accepts requests).
      const warm = await fetchIdentityWhenReady(consumer);
      assert.equal(warm.build_id, idA);

      // Directory-swap deploy of B: disk carries B, serving pool still A.
      const { rename } = await import("node:fs/promises");
      await rename(path.join(pluginsDir, consumer), path.join(pluginsDir, `${consumer}-backup`));
      await rename(path.join(pluginsDir, `${consumer}-next`), path.join(pluginsDir, consumer));
      const stale = await fetchIdentity(consumer);
      assert.equal(stale.build_id, idA, "OPcache must serve stale bytecode after swap (validate_timestamps=0)");

      const probe = currentProbe(consumer);
      await assert.rejects(
        verifyDeployedRuntime({ mode: "web", expectedBuildId: idB, consumer, probe }),
        /Runtime identity mismatch/,
        "stale serving identity must be rejected even though HTTP is healthy",
      );

      // Operator refresh: restart the serving pool.
      await execFileAsync("docker", ["restart", CONTAINER]);
      await new Promise((r) => setTimeout(r, 3000));
      await fetchIdentityWhenReady(consumer);
      const refreshed = await verifyDeployedRuntime({
        mode: "web",
        expectedBuildId: idB,
        consumer,
        probe,
      });
      assert.equal(refreshed.status, "verified");
      assert.equal(refreshed.buildId, idB);

      // Rollback swap back to A + refresh: predecessor proof passes.
      await rename(path.join(pluginsDir, consumer), path.join(pluginsDir, `${consumer}-clean-done`));
      await rename(path.join(pluginsDir, `${consumer}-backup`), path.join(pluginsDir, consumer));
      await execFileAsync("docker", ["restart", CONTAINER]);
      await new Promise((r) => setTimeout(r, 3000));
      await fetchIdentityWhenReady(consumer);
      const rolledBack = await verifyDeployedRuntime({
        mode: "web",
        expectedBuildId: idA,
        consumer,
        probe,
      });
      assert.equal(rolledBack.status, "verified");
      assert.equal(rolledBack.buildId, idA);
    } finally {
      await execFileAsync("docker", ["rm", "-f", CONTAINER]).catch(() => {});
      await rm(scratch, { recursive: true, force: true }).catch(() => {});
    }
  },
);
