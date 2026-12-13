"use strict";

/**
 * Multi-platform Pear deployment builder for DoomSwarm.
 *
 * Builds unsigned desktop bundles with `electron-builder` (never touching OS
 * signing credentials) and assembles `.pear-deployment/v<version>` ready for
 * `npm run pear:stage` and `npm run pear:seed`.
 *
 * Linux Docker builds use `docker create` + `docker cp` (never host bind mounts)
 * so they work seamlessly under Colima `--mount none` as well as Docker Desktop.
 *
 * Usage:
 *   node scripts/pear-build.js
 *   node scripts/pear-build.js --targets=darwin-arm64,darwin-x64
 *   node scripts/pear-build.js --docker-linux
 *   node scripts/pear-build.js --stage-only --targets=linux-x64,linux-arm64 --stage-dir=/tmp/pear-stage
 *   node scripts/pear-build.js --assemble=/path/to/stage [--target=/abs/out/dir]
 *   UPGRADE_KEY=pear://<key> npm run pear:build:all
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { discoverPearCli, isPearLink } = require("../src/main/pear-cli");
const { pruneEnginesInDir } = require("./after-pack");
const { detectDockerEnv, scrubBuildEnv } = require("./env");

const DEFAULT_NODE_IMAGE = "node:22-bookworm-slim";
const DEFAULT_CACHE_PREFIX = "doomswarm";
const CACHE_PREFIX_PATTERN = /^[a-z0-9][a-z0-9_-]*$/i;

function resolveCachePrefix() {
  const raw = typeof process.env.DOOM_CACHE_PREFIX === "string" ? process.env.DOOM_CACHE_PREFIX.trim() : "";
  const prefix = raw || DEFAULT_CACHE_PREFIX;
  if (!CACHE_PREFIX_PATTERN.test(prefix)) {
    throw new Error(`Invalid DOOM_CACHE_PREFIX "${prefix}" (allowed: letters, digits, '_', '-').`);
  }
  return prefix;
}

function resolveNodeImage() {
  const raw = typeof process.env.DOOM_NODE_IMAGE === "string" ? process.env.DOOM_NODE_IMAGE.trim() : "";
  return raw || DEFAULT_NODE_IMAGE;
}

const ROOT = path.resolve(__dirname, "..");
const PKG_PATH = path.join(ROOT, "package.json");
const pkg = require(PKG_PATH);
const APP_NAME = pkg.productName || pkg.name;

const TARGETS = Object.freeze({
  "darwin-arm64": {
    flag: "--darwin-arm64-app",
    builderArgs: ["--mac", "dmg", "--arm64"],
    findOutput: () => path.join(ROOT, "out", "mac-arm64", `${APP_NAME}.app`),
    findInstaller: () => findFileByExt(path.join(ROOT, "out"), ".dmg"),
    stageName: `${APP_NAME}.app`,
    installerName: `${APP_NAME}-${pkg.version}-mac-arm64.dmg`,
  },
  "darwin-x64": {
    flag: "--darwin-x64-app",
    builderArgs: ["--mac", "dmg", "--x64"],
    findOutput: () => path.join(ROOT, "out", "mac", `${APP_NAME}.app`),
    findInstaller: () => findFileByExt(path.join(ROOT, "out"), ".dmg"),
    stageName: `${APP_NAME}.app`,
    installerName: `${APP_NAME}-${pkg.version}-mac-x64.dmg`,
  },
  "linux-x64": {
    flag: "--linux-x64-app",
    builderArgs: ["--linux", "AppImage", "--x64"],
    findOutput: () => findFileByExt(path.join(ROOT, "out"), ".AppImage"),
    stageName: `${APP_NAME}.AppImage`,
    installerName: `${APP_NAME}-${pkg.version}-linux-x64.AppImage`,
  },
  "linux-arm64": {
    flag: "--linux-arm64-app",
    builderArgs: ["--linux", "AppImage", "--arm64"],
    findOutput: () => findFileByExt(path.join(ROOT, "out"), ".AppImage"),
    stageName: `${APP_NAME}.AppImage`,
    installerName: `${APP_NAME}-${pkg.version}-linux-arm64.AppImage`,
  },
});

function findFileByExt(dir, ext) {
  if (!fs.existsSync(dir)) return null;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const match = entries.find((entry) => entry.isFile() && entry.name.endsWith(ext));
  return match ? path.join(dir, match.name) : null;
}

function parseCliArgs(argv) {
  const opts = {
    targets: null,
    stageOnly: false,
    stageDir: null,
    assembleDir: null,
    targetDir: null,
    distDir: null,
    dockerLinux: false,
    skipSync: false,
    skipEngines: false,
  };
  for (const arg of argv) {
    if (arg.startsWith("--targets=")) {
      opts.targets = arg
        .slice("--targets=".length)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === "--stage-only") {
      opts.stageOnly = true;
    } else if (arg.startsWith("--stage-dir=")) {
      opts.stageDir = path.resolve(arg.slice("--stage-dir=".length));
    } else if (arg.startsWith("--assemble=")) {
      opts.assembleDir = path.resolve(arg.slice("--assemble=".length));
    } else if (arg.startsWith("--target=")) {
      opts.targetDir = path.resolve(arg.slice("--target=".length));
    } else if (arg.startsWith("--dist-dir=")) {
      opts.distDir = path.resolve(arg.slice("--dist-dir=".length));
    } else if (arg === "--docker-linux") {
      opts.dockerLinux = true;
    } else if (arg === "--skip-sync") {
      opts.skipSync = true;
    } else if (arg === "--skip-engines") {
      opts.skipEngines = true;
    } else {
      throw new Error(`Unsupported option: ${arg}`);
    }
  }
  return opts;
}

function defaultTargetsForHost() {
  if (process.platform === "darwin") return ["darwin-arm64", "darwin-x64"];
  if (process.platform === "linux") return ["linux-x64", "linux-arm64"];
  return [];
}

function runOrFail(command, args, options = {}) {
  const res = spawnSync(command, args, {
    cwd: ROOT,
    stdio: "inherit",
    shell: false,
    env: scrubBuildEnv(),
    ...options,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status}): ${command} ${args.join(" ")}`);
  }
  return res;
}

function copyArtifact(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.rmSync(dst, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  fs.cpSync(src, dst, { recursive: true, verbatimSymlinks: true });
}

function stageCleanDesktopContext(allowedEngineHosts = null) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "doomswarm-docker-ctx-"));
  const includeEntries = ["package.json", "package-lock.json", "src", "build", "scripts"];
  for (const entry of includeEntries) {
    const src = path.join(ROOT, entry);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(tmpDir, entry);
    fs.cpSync(src, dst, { recursive: true, verbatimSymlinks: true });
  }
  if (allowedEngineHosts && allowedEngineHosts.length > 0) {
    pruneEnginesInDir(path.join(tmpDir, "build", "engines"), new Set(allowedEngineHosts));
  }
  return tmpDir;
}

function runAsyncOrFail(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: ROOT,
      stdio: "inherit",
      shell: false,
      env: scrubBuildEnv(),
      ...options,
    });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (signal) reject(new Error(`Command terminated by ${signal}: ${command} ${args.join(" ")}`));
      else if (code !== 0) reject(new Error(`Command failed (${code}): ${command} ${args.join(" ")}`));
      else resolve();
    });
  });
}

async function buildLinuxTargetsInDocker(hosts, stageDir) {
  const dockerEnv = detectDockerEnv("[pear:build]");
  const nodeImage = resolveNodeImage();
  const cachePrefix = resolveCachePrefix();
  const targetArg = hosts.join(",");
  const containerName = `doomswarm-linux-build-${process.pid}-${Date.now()}`;
  const cleanCtx = stageCleanDesktopContext(hosts);

  const innerCmd = [
    "set -eu",
    "if [ -f package-lock.json ]; then",
    "  npm ci --prefer-offline --no-audit --no-fund",
    "else",
    "  npm install --prefer-offline --no-audit --no-fund",
    "fi",
    `node scripts/pear-build.js --stage-only --skip-sync --skip-engines --targets=${targetArg} --stage-dir=/tmp/pear-stage`,
  ].join("\n");

  let created = false;
  try {
    console.log(`\n[pear:build] Building Linux AppImages (${targetArg}) in Docker via docker cp…`);
    await runAsyncOrFail(
      "docker",
      [
        "create",
        "--name",
        containerName,
        "-v",
        `${cachePrefix}-electron-cache:/root/.cache/electron`,
        "-v",
        `${cachePrefix}-eb-cache:/root/.cache/electron-builder`,
        "-v",
        `${cachePrefix}-npm-cache:/root/.npm`,
        "-e",
        "CSC_IDENTITY_AUTO_DISCOVERY=false",
        "-e",
        "ELECTRON_SKIP_BINARY_DOWNLOAD=1",
        "-w",
        "/project",
        nodeImage,
        "sh",
        "-c",
        innerCmd,
      ],
      { env: dockerEnv },
    );
    created = true;

    await runAsyncOrFail("docker", ["cp", `${cleanCtx}/.`, `${containerName}:/project`], { env: dockerEnv });
    await runAsyncOrFail("docker", ["start", "-a", containerName], { env: dockerEnv });

    for (const host of hosts) {
      const spec = TARGETS[host];
      const hostDestDir = path.join(stageDir, host);
      fs.rmSync(hostDestDir, { recursive: true, force: true });
      fs.mkdirSync(stageDir, { recursive: true });
      await runAsyncOrFail(
        "docker",
        ["cp", `${containerName}:/tmp/pear-stage/${host}`, stageDir],
        { env: dockerEnv },
      );
      const artifact = path.join(hostDestDir, spec.stageName);
      if (!fs.existsSync(artifact)) {
        throw new Error(`Docker build did not produce ${artifact}`);
      }
      fs.chmodSync(artifact, 0o755);
      console.log(`[pear:build] Extracted ${host} -> ${artifact}`);
    }
  } finally {
    if (created) {
      spawnSync("docker", ["rm", "-f", containerName], { stdio: "ignore", shell: false, env: dockerEnv });
    }
    fs.rmSync(cleanCtx, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

function discoverStagedTargets(stageDir) {
  const found = [];
  for (const [host, spec] of Object.entries(TARGETS)) {
    const candidate = path.join(stageDir, host, spec.stageName);
    if (fs.existsSync(candidate)) {
      found.push({ host, flag: spec.flag, artifactPath: candidate, stageName: spec.stageName });
    }
  }
  return found;
}

function defaultDistDir() {
  return path.join(ROOT, "dist", `v${pkg.version}`);
}

/**
 * Lists direct-download installers staged under stageDir.
 * macOS: stageDir/_installers/<installerName> (.dmg).
 * Linux: stageDir/<host>/<stageName> (.AppImage is itself the installer).
 */
function collectInstallers(stageDir) {
  const found = [];
  for (const [host, spec] of Object.entries(TARGETS)) {
    if (!spec.installerName) continue;
    const src = spec.installerName.endsWith(".dmg")
      ? path.join(stageDir, "_installers", spec.installerName)
      : path.join(stageDir, host, spec.stageName);
    if (fs.existsSync(src)) found.push({ host, name: spec.installerName, src });
  }
  return found;
}

/** Writes SHA256SUMS (mode 0o644) covering every other regular file in dir. */
function writeSha256Sums(dir) {
  const names = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name !== "SHA256SUMS")
    .map((entry) => entry.name)
    .sort();
  const lines = names.map((name) => {
    const digest = createHash("sha256").update(fs.readFileSync(path.join(dir, name))).digest("hex");
    return `${digest}  ${name}`;
  });
  const sumsPath = path.join(dir, "SHA256SUMS");
  fs.writeFileSync(sumsPath, `${lines.join("\n")}\n`, { mode: 0o644 });
  fs.chmodSync(sumsPath, 0o644);
  return lines;
}

/**
 * Exports direct-download installers into distDir (recreated when any are present).
 * Never touches the Pear deployment folder: .dmg files are only ever copied here.
 */
function exportInstallers(stageDir, distDir = defaultDistDir()) {
  const installers = collectInstallers(stageDir);
  if (installers.length === 0) return [];
  fs.rmSync(distDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  fs.mkdirSync(distDir, { recursive: true });
  for (const item of installers) {
    const dst = path.join(distDir, item.name);
    fs.copyFileSync(item.src, dst);
    fs.chmodSync(dst, item.name.endsWith(".AppImage") ? 0o755 : 0o644);
  }
  writeSha256Sums(distDir);
  return installers.map((item) => item.name);
}

function assembleDeployment(stageDir, targetDir, distDir = defaultDistDir()) {
  const staged = discoverStagedTargets(stageDir);
  if (staged.length === 0) {
    throw new Error(`No staged platform artifacts found under ${stageDir}`);
  }

  fs.rmSync(targetDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  fs.mkdirSync(path.dirname(targetDir), { recursive: true });
  const pearBin = discoverPearCli();

  if (pearBin) {
    console.log(`\n[pear:build] Running pear build (${staged.map((s) => s.host).join(", ")}) -> ${targetDir}`);
    const buildArgs = [
      "build",
      "--package",
      PKG_PATH,
      "--target",
      targetDir,
    ];
    for (const item of staged) {
      buildArgs.push(item.flag, item.artifactPath);
    }
    runOrFail(pearBin, buildArgs, { cwd: path.dirname(targetDir) });
  } else {
    console.log(`\n[pear:build] Pear CLI not present — assembling by-arch layout directly -> ${targetDir}`);
    fs.mkdirSync(path.join(targetDir, "by-arch"), { recursive: true });
    fs.copyFileSync(PKG_PATH, path.join(targetDir, "package.json"));
    for (const item of staged) {
      const dst = path.join(targetDir, "by-arch", item.host, "app", item.stageName);
      copyArtifact(item.artifactPath, dst);
      if (item.stageName.endsWith(".AppImage")) {
        fs.chmodSync(dst, 0o755);
      }
    }
  }

  const exported = exportInstallers(stageDir, distDir);

  console.log("");
  console.log(`[pear:build] Pear deployment ready at: ${targetDir}`);
  console.log(`[pear:build] Included targets: ${staged.map((s) => s.host).join(", ")}`);
  if (exported.length > 0) {
    console.log(`[pear:build] Direct-download installers at: ${distDir}`);
    for (const name of exported) console.log(`  - ${name}`);
    console.log(`  - SHA256SUMS`);
  } else {
    console.log(`[pear:build] No direct-download installers staged; ${distDir} not written.`);
  }
  console.log("Next steps to publish over pear://:");
  console.log("  npm run pear:stage -- --dry-run");
  console.log("  npm run pear:stage");
  console.log("  npm run pear:seed");
}

async function buildLocalTargetAsync(host, stageDir) {
  const spec = TARGETS[host];
  if (!spec) throw new Error(`Unsupported target host: ${host}`);
  console.log(`\n[pear:build] Packaging unsigned ${APP_NAME} for ${host}…`);
  await runAsyncOrFail(process.execPath, [path.join(ROOT, "scripts", "package.js"), ...spec.builderArgs]);

  const builtPath = spec.findOutput();
  if (!builtPath || !fs.existsSync(builtPath)) {
    throw new Error(`Expected built artifact for ${host} was not found in out/.`);
  }

  // Pear by-arch deployment only ever receives the .app / .AppImage (never .dmg).
  const destPath = path.join(stageDir, host, spec.stageName);
  copyArtifact(builtPath, destPath);
  if (spec.stageName.endsWith(".AppImage")) {
    fs.chmodSync(destPath, 0o755);
  }
  console.log(`[pear:build] Staged ${host} -> ${destPath}`);

  if (spec.findInstaller) {
    const installerSrc = spec.findInstaller();
    if (!installerSrc || !fs.existsSync(installerSrc)) {
      throw new Error(`Expected ${spec.installerName} for ${host} was not found in out/.`);
    }
    const installerDst = path.join(stageDir, "_installers", spec.installerName);
    copyArtifact(installerSrc, installerDst);
    console.log(`[pear:build] Staged installer ${host} -> ${installerDst}`);
  }
  return destPath;
}

async function withUpgradeKeyOverride(fn) {
  const envKey = typeof process.env.UPGRADE_KEY === "string" ? process.env.UPGRADE_KEY.trim() : "";
  if (!envKey) return fn();
  if (!isPearLink(envKey)) {
    throw new Error(`UPGRADE_KEY must be a valid pear:// link (got "${envKey}")`);
  }
  const originalRaw = fs.readFileSync(PKG_PATH, "utf8");
  const parsed = JSON.parse(originalRaw);
  if (parsed.upgrade === envKey) return fn();

  parsed.upgrade = envKey;
  fs.writeFileSync(PKG_PATH, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
  try {
    return await fn();
  } finally {
    fs.writeFileSync(PKG_PATH, originalRaw, "utf8");
  }
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const targetDir = opts.targetDir || path.join(ROOT, ".pear-deployment", `v${pkg.version}`);

  await withUpgradeKeyOverride(async () => {
    const distDir = opts.distDir || defaultDistDir();
    if (opts.assembleDir) {
      assembleDeployment(opts.assembleDir, targetDir, distDir);
      return;
    }

    const requestedTargets = opts.targets && opts.targets.length > 0 ? opts.targets : defaultTargetsForHost();
    if (requestedTargets.length === 0) {
      throw new Error(`No default build targets for host ${process.platform}-${process.arch}`);
    }

    if (!opts.skipSync) {
      console.log(`[pear:build] Syncing shared client & DHT wire modules for ${APP_NAME} v${pkg.version}…`);
      runOrFail(process.execPath, [path.join(ROOT, "scripts", "sync-client.js")]);
    }

    const linuxHosts =
      opts.dockerLinux && process.platform === "darwin"
        ? ["linux-x64", "linux-arm64"].filter((h) => !requestedTargets.includes(h))
        : [];
    const allEngineTargets = [...new Set([...requestedTargets, ...linuxHosts])];

    if (!opts.skipEngines) {
      console.log(`[pear:build] Ensuring native doom-worker engines (${allEngineTargets.join(", ")})…`);
      runOrFail(process.execPath, [
        path.join(ROOT, "scripts", "build-engines.js"),
        `--targets=${allEngineTargets.join(",")}`,
      ]);
    }

    const ownedTempStage = !opts.stageDir;
    const stageDir = opts.stageDir || fs.mkdtempSync(path.join(os.tmpdir(), `${pkg.name}-pear-stage-`));
    fs.mkdirSync(stageDir, { recursive: true });

    try {
      // Run host targets sequentially (shared out/) concurrently with Docker Linux targets!
      const localPromise = (async () => {
        for (const host of requestedTargets) {
          await buildLocalTargetAsync(host, stageDir);
        }
      })();
      const dockerPromise = linuxHosts.length > 0
        ? buildLinuxTargetsInDocker(linuxHosts, stageDir)
        : Promise.resolve();

      await Promise.all([localPromise, dockerPromise]);

      if (opts.stageOnly) {
        console.log(`[pear:build] Stage-only complete: ${stageDir}`);
        return;
      }

      assembleDeployment(stageDir, targetDir, distDir);
    } finally {
      fs.rmSync(path.join(ROOT, "out"), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      if (ownedTempStage) {
        fs.rmSync(stageDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      }
    }
  });
}

if (require.main === module) {
  main().catch((error) => {
    console.error("[pear:build]", error && error.message ? error.message : error);
    process.exit(1);
  });
}

module.exports = {
  TARGETS,
  collectInstallers,
  defaultDistDir,
  detectDockerEnv,
  discoverStagedTargets,
  exportInstallers,
  parseCliArgs,
  writeSha256Sums,
};
