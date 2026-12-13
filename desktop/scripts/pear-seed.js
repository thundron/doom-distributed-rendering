"use strict";

/**
 * Seeds DoomSwarm's `pear://` link over Hyperswarm.
 *
 * Usage:
 *   npm run pear:seed
 *   UPGRADE_KEY=pear://<key> npm run pear:seed
 *   npm run pear:seed -- --link=pear://<key>
 */

const path = require("node:path");
const { spawn } = require("node:child_process");
const { discoverPearCli, isPearLink } = require("../src/main/pear-cli");
const { scrubBuildEnv } = require("./env");

const pkg = require(path.join(__dirname, "..", "package.json"));

function parseArgs(argv) {
  const defaultLink =
    (typeof pkg.upgrade === "string" && pkg.upgrade.trim()) ||
    (typeof process.env.UPGRADE_KEY === "string" && process.env.UPGRADE_KEY.trim()) ||
    "";
  const opts = { link: defaultLink };
  for (const arg of argv) {
    if (arg.startsWith("--link=")) {
      opts.link = arg.slice("--link=".length).trim();
    } else {
      throw new Error(`Unsupported option: ${arg}`);
    }
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.link || !isPearLink(opts.link)) {
    throw new Error(
      "A valid pear:// link is required (set package.json#upgrade, UPGRADE_KEY, or pass --link=pear://<key>).",
    );
  }

  const pearBin = discoverPearCli();
  if (!pearBin) {
    throw new Error("Pear CLI executable was not found in PATH or standard install locations.");
  }

  console.log(`[pear:seed] Seeding ${opts.link} (Ctrl+C to stop)…`);
  const child = spawn(pearBin, ["seed", opts.link], {
    stdio: "inherit",
    shell: false,
    env: scrubBuildEnv(),
  });

  const forwardSignal = (signal) => {
    try {
      child.kill(signal);
    } catch {
      // Child already exited.
    }
  };
  process.on("SIGINT", () => forwardSignal("SIGINT"));
  process.on("SIGTERM", () => forwardSignal("SIGTERM"));

  child.once("error", (error) => {
    console.error("[pear:seed]", error.message);
    process.exit(1);
  });
  child.once("close", (code) => {
    process.exit(code ?? 0);
  });
}

try {
  main();
} catch (error) {
  console.error("[pear:seed]", error && error.message ? error.message : error);
  process.exit(1);
}
