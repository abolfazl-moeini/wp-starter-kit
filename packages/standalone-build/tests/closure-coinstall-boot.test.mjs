/**
 * P1-04 — two artifacts built through the real inliner must co-install.
 *
 * Builds two consumer closures from one fake framework provider (declared
 * dependency, namespaced class + subclass, trait, alias-first-use path),
 * then boots both generated loaders in separate PHP processes in both
 * orders with no shared wpdev host. This is the runtime proof behind the
 * classmap/dependency reachability fixes: every required symbol must be
 * reachable through the artifact-local loader alone, exactly once.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { inlineWpdevClosure } from "../inline-wpdev-closure.mjs";

const execFileAsync = promisify(execFile);

async function writeTree(root, tree) {
  for (const [rel, content] of Object.entries(tree)) {
    const full = path.join(root, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content, "utf8");
  }
}

const PROVIDER_TREE = {
  "modules/demo/src/class-thing.php":
    "<?php\nnamespace WPDevFramework\\Demo;\nclass Thing { public function t() { return 'T'; } public function logger() { return new \\WPDev\\Dependencies\\Psr\\Log\\NullLogger(); } }\n",
  "modules/demo/src/class-second.php":
    "<?php\nnamespace WPDevFramework\\Demo;\nclass Second extends Thing {}\n",
  "modules/demo/src/traits/trait-helper.php":
    "<?php\nnamespace WPDevFramework\\Demo;\ntrait Helper { public function h() { return 1; } }\n",
  "modules/core/dependencies/psr/log/src/LoggerInterface.php":
    "<?php\nnamespace WPDev\\Dependencies\\Psr\\Log;\ninterface LoggerInterface {}\n",
  "modules/core/dependencies/psr/log/src/NullLogger.php":
    "<?php\nnamespace WPDev\\Dependencies\\Psr\\Log;\nclass NullLogger implements LoggerInterface {}\n",
  "modules/core/dependencies/berlindb/core/src/Database/Table.php":
    "<?php\nnamespace WPDev\\Dependencies\\BerlinDB\\Database {\nclass Table {}\n}\n",
  "modules/core/dependencies/rakit/validation/src/Validator.php":
    "<?php\nnamespace WPDev\\Dependencies\\Rakit\\Validation;\nclass Validator {}\n",
  "modules/core/dependencies/manifest.php":
    "<?php\nreturn array('psr4' => array('WPDev\\\\Dependencies\\\\Psr\\\\Log\\\\' => array(__DIR__ . '/psr/log/src'), 'WPDev\\\\Dependencies\\\\BerlinDB\\\\' => array(__DIR__ . '/berlindb/core/src'), 'WPDev\\\\Dependencies\\\\Rakit\\\\Validation\\\\' => array(__DIR__ . '/rakit/validation/src')), 'classmap' => array(), 'files' => array());\n",
};

async function buildConsumer(tmpDir, slug) {
  const pluginDir = path.join(tmpDir, slug);
  await mkdir(pluginDir, { recursive: true });
  await writeFile(
    path.join(pluginDir, `${slug}.php`),
    `<?php\n/**\n * Plugin Name: ${slug}\n * Requires Plugins: wpdev\n */\n`,
    "utf8",
  );
  await writeFile(
    path.join(pluginDir, "composer.json"),
    JSON.stringify({ name: `test/${slug}`, autoload: { "psr-4": { [slug + "\\"]: "src/" } } }),
    "utf8",
  );
  return pluginDir;
}

const BOOT_SCRIPT = String.raw`<?php
define('ABSPATH', sys_get_temp_dir() . '/');
$loaders = array($argv[2], $argv[3]);
foreach ($loaders as $loader) {
    require_once $loader;
}
$checks = array();
// Alias-first-use: WPDev\ root must resolve to the WPDevFramework file.
$checks['alias_first_use'] = class_exists('WPDev\\Demo\\Thing') && class_exists('WPDevFramework\\Demo\\Thing', false);
// Namespaced class + subclass through the closure classmap.
$checks['thing'] = (new \WPDevFramework\Demo\Thing())->t() === 'T';
$checks['second_extends'] = is_subclass_of('WPDevFramework\\Demo\\Second', 'WPDevFramework\\Demo\\Thing');
// Eager trait preload landed exactly once (redeclaration would fatal).
$checks['trait_preloaded'] = trait_exists('WPDevFramework\\Demo\\Helper', false);
$checks['trait_usable'] = (function () { $c = new class { use \WPDevFramework\Demo\Helper; }; return $c->h() === 1; })();
// Declared dependency reached autoload-only (no literal include anywhere).
$checks['psr_logger'] = (new \WPDevFramework\Demo\Thing())->logger() instanceof \WPDev\Dependencies\Psr\Log\LoggerInterface;
// BerlinDB legacy fallback candidate resolves through the classmap.
$checks['berlindb_fallback'] = class_exists('BerlinDB\\Database\\Table') && class_exists('BerlinDB\\Database\\Table', false);
// Rakit tree copied and mapped.
$checks['rakit'] = class_exists('WPDev\\Dependencies\\Rakit\\Validation\\Validator');
echo json_encode($checks), "\nBOOT_OK\n";
`;

test("P1-04: two inlined artifacts co-install and boot in both orders without a shared host", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "closure-coinstall-"));
  try {
    const providerDir = path.join(tmpDir, "fake-wpdev");
    await writeTree(providerDir, PROVIDER_TREE);

    const loaders = {};
    for (const slug of ["consumer-a", "consumer-b"]) {
      const pluginDir = await buildConsumer(tmpDir, slug);
      const inlined = await inlineWpdevClosure({
        stagingPlugin: pluginDir,
        consumer: slug,
        contentRoot: tmpDir,
        wpdevPluginDirOverride: providerDir,
      });
      assert.ok(inlined.inlinedFiles > 0, `${slug} closure must inline files`);
      loaders[slug] = path.join(pluginDir, "src/FrameworkClosure/functions-closure.php");
      const classmapSrc = await readFile(
        path.join(pluginDir, "src/FrameworkClosure/closure-classmap.php"),
        "utf8",
      );
      assert.ok(classmapSrc.includes("BerlinDB"), `${slug} classmap must cover the BerlinDB tree`);
      assert.ok(classmapSrc.includes("Psr\\\\Log\\\\NullLogger"), `${slug} classmap must cover PSR-Log`);
    }

    const bootPath = path.join(tmpDir, "boot.php");
    await writeFile(bootPath, BOOT_SCRIPT, "utf8");

    for (const order of [
      [loaders["consumer-a"], loaders["consumer-b"]],
      [loaders["consumer-b"], loaders["consumer-a"]],
    ]) {
      const { stdout, stderr } = await execFileAsync("php", [bootPath, "boot", order[0], order[1]]);
      assert.match(stdout, /BOOT_OK/, `boot must complete (stderr: ${stderr})`);
      const checksLine = stdout.split("\n").find((l) => l.startsWith("{"));
      const checks = JSON.parse(checksLine);
      for (const [name, passed] of Object.entries(checks)) {
        assert.equal(passed, true, `check ${name} must pass in both load orders (stderr: ${stderr})`);
      }
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});
