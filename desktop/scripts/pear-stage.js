"use strict";

/**
 * Stages DoomSwarm's `.pear-deployment/v<version>` bundle onto a `pear://` drive.
 *
 * Usage:
 *   npm run pear:stage
 *   npm run pear:stage -- --dry-run
 *   UPGRADE_KEY=pear://<key> npm run pear:stage
 *   npm run pear:stage -- --link=pear://<key> --dir=.pear-deployment/v0.1.0
 */

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { discoverPearCli, isPearLink } = require("../src/main/pear-cli");
const { scrubBuildEnv } = require("./env");

const ROOT = path.resolve(__dirname, "..");
const pkg = require(path.join(ROOT, "package.json"));

function parseArgs(argv) {
  const defaultLink =
    (typeof pkg.upgrade === "string" && pkg.upgrade.trim()) ||
    (typeof process.env.UPGRADE_KEY === "string" && process.env.UPGRADE_KEY.trim()) ||
    "";
  const opts = {
    link: defaultLink,
    dir: path.join(ROOT, ".pear-deployment", `v${pkg.version}`),
    dryRun: false,
  };
  for (const arg of argv) {
    if (arg === "--dry-run" || arg === "-d") {
      opts.dryRun = true;
    } else if (arg.startsWith("--link=")) {
      opts.link = arg.slice("--link=".length).trim();
    } else if (arg.startsWith("--dir=")) {
      opts.dir = path.resolve(arg.slice("--dir=".length));
    } else {
      throw new Error(`Unsupported option: ${arg}`);
    }
  }
  return opts;
}

function listBuiltTargets(deployDir) {
  const byArchDir = path.join(deployDir, "by-arch");
  if (!fs.existsSync(byArchDir)) return [];
  return fs
    .readdirSync(byArchDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(byArchDir, entry.name, "app")))
    .map((entry) => entry.name)
    .sort();
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.link || !isPearLink(opts.link)) {
    throw new Error(
      "A valid pear:// link is required (set package.json#upgrade, UPGRADE_KEY, or pass --link=pear://<key>).",
    );
  }
  if (!fs.existsSync(opts.dir)) {
    throw new Error(
      `Deployment directory not found: ${opts.dir}\nRun "npm run pear:build" or "npm run pear:build:all" first.`,
    );
  }

  const targets = listBuiltTargets(opts.dir);
  if (targets.length === 0) {
    throw new Error(`No by-arch/<host>/app targets found under ${opts.dir}`);
  }

  const pearBin = discoverPearCli();
  if (!pearBin) {
    throw new Error("Pear CLI executable was not found in PATH or standard install locations.");
  }

  console.log(`[pear:stage] Link:    ${opts.link}`);
  console.log(`[pear:stage] Source:  ${opts.dir}`);
  console.log(`[pear:stage] Targets: ${targets.join(", ")}`);
  if (targets.length === 1) {
    console.warn(
      `[pear:stage] Warning: only 1 target (${targets[0]}) is present — staging will prune other platforms from the drive.`,
    );
  }

  const stageArgs = ["stage"];
  if (opts.dryRun) stageArgs.push("--dry-run");
  stageArgs.push(opts.link, opts.dir);

  const res = spawnSync(pearBin, stageArgs, {
    cwd: ROOT,
    stdio: "inherit",
    shell: false,
    env: scrubBuildEnv(),
  });
  if (res.error) throw res.error;
  process.exit(res.status || 0);
}

try {
  main();
} catch (error) {
  console.error("[pear:stage]", error && error.message ? error.message : error);
  process.exit(1);
}
