"use strict";

/**
 * Cross-architecture headless `doom-worker` builder & asset stager for DoomSwarm.
 *
 * Compiles pinned DoomGeneric (`engine/build.sh` rev + `engine/doomgeneric.patch` +
 * `engine/worker.c`) and stages Freedoom Phase 1 (`freedoom1.wad`) plus license
 * notices into `desktop/build/engines/` (gitignored).
 *
 * - macOS targets (`darwin-arm64`, `darwin-x64`) compile natively via `cc -arch`.
 * - Linux targets (`linux-arm64`, `linux-x64`) compile natively on matching Linux
 *   hosts, or via Docker (`gcc:13-bookworm`) using `docker create` + `docker cp`
 *   (never host bind mounts, so Colima `--mount none` works seamlessly).
 *
 * Usage:
 *   node scripts/build-engines.js
 *   node scripts/build-engines.js --all
 *   node scripts/build-engines.js --targets=darwin-arm64,darwin-x64,linux-arm64,linux-x64
 *   node scripts/build-engines.js --all --force
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { detectDockerEnv, scrubBuildEnv } = require("./env");

const ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(ROOT, "..");
const ENGINE_DIR = path.join(REPO_ROOT, "engine");
const REPO_BUILD_DIR = path.join(REPO_ROOT, "build");
const ENGINES_OUT_DIR = path.join(ROOT, "build", "engines");

// Pinned upstream sources and checksums — MUST stay identical to `engine/build.sh`.
const DOOM_REV = "e257a09527062bfb986b6e5e0780839b6cbd5b71";
const DOOM_ARCHIVE = "doomgeneric.tar.gz";
const DOOM_SHA256 = "26f8f60daa6c6e4d3c01e5eac9fb700d592dede803d13ac848154ff356b2a2e7";

const FREEDOOM_REV = "0.12.1";
const FREEDOOM_ARCHIVE = "freedoom.zip";
const FREEDOOM_SHA256 = "f42c6810fc89b0282de1466c2c9c7c9818031a8d556256a6db1b69f6a77b5806";

const DOCKER_GCC_IMAGE = process.env.DOOM_GCC_IMAGE || "gcc:13-bookworm";

// Compiler flags and source list — MUST stay identical to `engine/build.sh`.
const COMMON_CFLAGS = Object.freeze([
  "-std=gnu11",
  "-O2",
  "-fwrapv",
  "-fno-strict-aliasing",
  "-fcommon",
  "-DDOOM_WORKER",
  "-DNORMALUNIX",
  "-D_DEFAULT_SOURCE",
  "-I.",
]);

const DOOMGENERIC_SOURCES = Object.freeze([
  "dummy.c", "am_map.c", "doomdef.c", "doomstat.c", "dstrings.c", "d_event.c", "d_items.c",
  "d_iwad.c", "d_loop.c", "d_main.c", "d_mode.c", "d_net.c", "f_finale.c", "f_wipe.c",
  "g_game.c", "hu_lib.c", "hu_stuff.c", "info.c", "i_endoom.c", "i_joystick.c",
  "i_sound.c", "i_system.c", "memio.c", "m_argv.c", "m_bbox.c", "m_cheat.c", "m_config.c",
  "m_controls.c", "m_fixed.c", "m_menu.c", "m_misc.c", "m_random.c", "p_ceilng.c",
  "p_doors.c", "p_enemy.c", "p_floor.c", "p_inter.c", "p_lights.c", "p_map.c", "p_maputl.c",
  "p_mobj.c", "p_plats.c", "p_pspr.c", "p_saveg.c", "p_setup.c", "p_sight.c", "p_spec.c",
  "p_switch.c", "p_telept.c", "p_tick.c", "p_user.c", "r_bsp.c", "r_data.c", "r_draw.c",
  "r_main.c", "r_plane.c", "r_segs.c", "r_sky.c", "r_things.c", "s_sound.c", "sha1.c",
  "sounds.c", "statdump.c", "st_lib.c", "st_stuff.c", "tables.c", "v_video.c", "wi_stuff.c",
  "w_checksum.c", "w_file.c", "w_file_stdc.c", "w_main.c", "w_wad.c", "z_zone.c",
]);

const TARGETS = Object.freeze({
  "darwin-arm64": {
    platform: "darwin",
    arch: "arm64",
    darwinArch: "arm64",
    filePattern: /Mach-O 64-bit.*arm64/i,
    expectedArchDesc: "Mach-O 64-bit executable arm64",
  },
  "darwin-x64": {
    platform: "darwin",
    arch: "x64",
    darwinArch: "x86_64",
    filePattern: /Mach-O 64-bit.*x86_64/i,
    expectedArchDesc: "Mach-O 64-bit executable x86_64",
  },
  "linux-arm64": {
    platform: "linux",
    arch: "arm64",
    dockerPlatform: "linux/arm64",
    filePattern: /ELF 64-bit.*ARM aarch64/i,
    expectedArchDesc: "ELF 64-bit ARM aarch64",
  },
  "linux-x64": {
    platform: "linux",
    arch: "x64",
    dockerPlatform: "linux/amd64",
    filePattern: /ELF 64-bit.*x86-64/i,
    expectedArchDesc: "ELF 64-bit x86-64",
  },
});

const ALL_TARGETS = Object.freeze(["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"]);

const ENGINE_INPUT_FILES = Object.freeze([
  path.join(ENGINE_DIR, "worker.c"),
  path.join(ENGINE_DIR, "doomgeneric.patch"),
  path.join(ENGINE_DIR, "build.sh"),
]);

const FREEDOOM_ASSETS = Object.freeze([
  { outName: "freedoom1.wad", zipEntry: `freedoom-${FREEDOOM_REV}/freedoom1.wad` },
  { outName: "Freedoom-COPYING.txt", zipEntry: `freedoom-${FREEDOOM_REV}/COPYING.txt` },
  { outName: "Freedoom-CREDITS.txt", zipEntry: `freedoom-${FREEDOOM_REV}/CREDITS.txt` },
]);

function defaultTargetsForHost() {
  if (process.platform === "darwin") return ["darwin-arm64", "darwin-x64"];
  if (process.platform === "linux") return ["linux-x64", "linux-arm64"];
  return [];
}

function parseCliArgs(argv) {
  const opts = {
    targets: null,
    all: false,
    force: false,
  };
  for (const arg of argv) {
    if (arg.startsWith("--targets=")) {
      opts.targets = arg
        .slice("--targets=".length)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === "--all") {
      opts.all = true;
    } else if (arg === "--force") {
      opts.force = true;
    } else {
      throw new Error(`Unsupported option: ${arg}`);
    }
  }
  return opts;
}

function resolveTargets(opts) {
  const raw = opts.all
    ? [...ALL_TARGETS]
    : opts.targets && opts.targets.length > 0
      ? opts.targets
      : defaultTargetsForHost();

  if (raw.length === 0) {
    throw new Error(`No default engine targets for host ${process.platform}-${process.arch}`);
  }

  const seen = new Set();
  const resolved = [];
  for (const target of raw) {
    if (!TARGETS[target]) {
      throw new Error(`Unsupported engine target "${target}". Valid targets: ${ALL_TARGETS.join(", ")}`);
    }
    if (!seen.has(target)) {
      seen.add(target);
      resolved.push(target);
    }
  }
  return resolved;
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.once("error", reject);
    stream.once("end", () => resolve(hash.digest("hex")));
  });
}

async function verifyArchiveSha256(filePath, expectedHex) {
  const actual = await sha256File(filePath);
  if (actual !== expectedHex) {
    throw new Error(
      `SHA-256 mismatch for ${filePath}: expected ${expectedHex}, got ${actual} (remove a bad cached archive before retrying)`,
    );
  }
}

async function ensureCachedArchives() {
  const doomTar = path.join(REPO_BUILD_DIR, DOOM_ARCHIVE);
  const freedoomZip = path.join(REPO_BUILD_DIR, FREEDOOM_ARCHIVE);

  if (!fs.existsSync(doomTar) || !fs.existsSync(freedoomZip)) {
    console.log("[build:engines] Cached archives missing in ../build/ — running engine/build.sh…");
    runSyncOrFail("sh", [path.join(ENGINE_DIR, "build.sh")], { cwd: REPO_ROOT, stdio: "inherit" });
  }

  if (!fs.existsSync(doomTar) || !fs.existsSync(freedoomZip)) {
    throw new Error(`Expected cached archives in ${REPO_BUILD_DIR} (${DOOM_ARCHIVE}, ${FREEDOOM_ARCHIVE})`);
  }

  await Promise.all([
    verifyArchiveSha256(doomTar, DOOM_SHA256),
    verifyArchiveSha256(freedoomZip, FREEDOOM_SHA256),
  ]);

  return { doomTar, freedoomZip };
}

function runSyncOrFail(command, args, options = {}) {
  const res = spawnSync(command, args, {
    cwd: ROOT,
    stdio: "inherit",
    shell: false,
    env: scrubBuildEnv(),
    ...options,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    const detail = res.stderr ? `\n${String(res.stderr).trim()}` : "";
    throw new Error(`Command failed (${res.status}): ${command} ${args.join(" ")}${detail}`);
  }
  return res;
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

function latestInputMtimeMs() {
  let latest = 0;
  for (const inputPath of ENGINE_INPUT_FILES) {
    const stat = fs.statSync(inputPath);
    if (stat.mtimeMs > latest) latest = stat.mtimeMs;
  }
  return latest;
}

function inspectFileArch(binPath) {
  const res = spawnSync("file", [binPath], { encoding: "utf8", shell: false });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`file failed (${res.status}) on ${binPath}: ${(res.stderr || "").trim()}`);
  }
  return (res.stdout || "").trim();
}

function verifyBinaryArch(binPath, target, { throwOnFail = true } = {}) {
  const spec = TARGETS[target];
  if (!spec) throw new Error(`Unknown target: ${target}`);
  const output = inspectFileArch(binPath);
  const ok = spec.filePattern.test(output);
  if (!ok && throwOnFail) {
    throw new Error(
      `Architecture mismatch for ${target} (${binPath}): expected ${spec.expectedArchDesc}, got "${output}"`,
    );
  }
  return { ok, output };
}

function isTargetUpToDate(target, inputMtimeMs, force) {
  if (force) return false;
  const outPath = path.join(ENGINES_OUT_DIR, target, "doom-worker");
  let stat;
  try {
    stat = fs.statSync(outPath);
  } catch {
    return false;
  }
  if (!stat.isFile() || stat.size === 0) return false;
  if (stat.mtimeMs <= inputMtimeMs) return false;
  try {
    return verifyBinaryArch(outPath, target, { throwOnFail: false }).ok;
  } catch {
    return false;
  }
}

function atomicInstallFile(srcPath, destPath, mode = 0o644) {
  const destDir = path.dirname(destPath);
  fs.mkdirSync(destDir, { recursive: true });
  const tmpDest = path.join(
    destDir,
    `.${path.basename(destPath)}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`,
  );
  try {
    fs.copyFileSync(srcPath, tmpDest);
    fs.chmodSync(tmpDest, mode);
    fs.renameSync(tmpDest, destPath);
  } catch (err) {
    fs.rmSync(tmpDest, { force: true });
    throw err;
  }
}

function atomicWriteBuffer(buf, destPath, mode = 0o644) {
  const destDir = path.dirname(destPath);
  fs.mkdirSync(destDir, { recursive: true });
  const tmpDest = path.join(
    destDir,
    `.${path.basename(destPath)}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`,
  );
  try {
    fs.writeFileSync(tmpDest, buf, { mode });
    fs.chmodSync(tmpDest, mode);
    fs.renameSync(tmpDest, destPath);
  } catch (err) {
    fs.rmSync(tmpDest, { force: true });
    throw err;
  }
}

function isAssetUpToDate(destPath, depPaths, force) {
  if (force) return false;
  let stat;
  try {
    stat = fs.statSync(destPath);
  } catch {
    return false;
  }
  if (!stat.isFile() || stat.size === 0) return false;
  for (const dep of depPaths) {
    if (!fs.existsSync(dep)) continue;
    if (stat.mtimeMs <= fs.statSync(dep).mtimeMs) return false;
  }
  return true;
}

function extractZipEntryToFile(zipPath, entryName, destPath) {
  const res = spawnSync("unzip", ["-p", zipPath, entryName], {
    maxBuffer: 128 * 1024 * 1024,
    shell: false,
  });
  if (res.error) throw res.error;
  if (res.status !== 0 || !res.stdout || res.stdout.length === 0) {
    const errText = res.stderr ? String(res.stderr).trim() : "";
    throw new Error(`Failed to extract ${entryName} from ${zipPath} (${res.status}): ${errText}`);
  }
  atomicWriteBuffer(res.stdout, destPath, 0o644);
}

function stageSharedAssets({ doomTar, freedoomZip, sourceDir = null, force = false }) {
  fs.mkdirSync(ENGINES_OUT_DIR, { recursive: true });
  const buildShPath = path.join(ENGINE_DIR, "build.sh");

  for (const asset of FREEDOOM_ASSETS) {
    const destPath = path.join(ENGINES_OUT_DIR, asset.outName);
    if (isAssetUpToDate(destPath, [buildShPath, freedoomZip], force)) {
      continue;
    }
    const cachedRepoAsset = path.join(REPO_BUILD_DIR, asset.outName);
    if (
      !force &&
      fs.existsSync(cachedRepoAsset) &&
      fs.statSync(cachedRepoAsset).size > 0 &&
      fs.statSync(cachedRepoAsset).mtimeMs >= fs.statSync(freedoomZip).mtimeMs
    ) {
      atomicInstallFile(cachedRepoAsset, destPath, 0o644);
    } else {
      extractZipEntryToFile(freedoomZip, asset.zipEntry, destPath);
    }
    console.log(`[build:engines] Staged ${asset.outName}`);
  }

  const licenseDest = path.join(ENGINES_OUT_DIR, "DoomGeneric-LICENSE.txt");
  if (!isAssetUpToDate(licenseDest, [buildShPath, doomTar], force)) {
    const cachedLicense = path.join(REPO_BUILD_DIR, "DoomGeneric-LICENSE.txt");
    if (sourceDir && fs.existsSync(path.join(sourceDir, "LICENSE"))) {
      atomicInstallFile(path.join(sourceDir, "LICENSE"), licenseDest, 0o644);
    } else if (
      !force &&
      fs.existsSync(cachedLicense) &&
      fs.statSync(cachedLicense).size > 0 &&
      fs.statSync(cachedLicense).mtimeMs >= fs.statSync(doomTar).mtimeMs
    ) {
      atomicInstallFile(cachedLicense, licenseDest, 0o644);
    } else {
      const res = spawnSync(
        "tar",
        ["-xOzf", doomTar, `doomgeneric-${DOOM_REV}/LICENSE`],
        { maxBuffer: 4 * 1024 * 1024, shell: false },
      );
      if (res.error) throw res.error;
      if (res.status !== 0 || !res.stdout || res.stdout.length === 0) {
        throw new Error(`Failed to extract DoomGeneric LICENSE from ${doomTar}`);
      }
      atomicWriteBuffer(res.stdout, licenseDest, 0o644);
    }
    console.log("[build:engines] Staged DoomGeneric-LICENSE.txt");
  }
}

function preparePatchedSource(doomTar) {
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "doomswarm-engines-"));
  const sourceDir = path.join(stageDir, "source");
  fs.mkdirSync(sourceDir, { recursive: true });

  runSyncOrFail("tar", ["-xzf", doomTar, "--strip-components=1", "-C", sourceDir], {
    stdio: ["ignore", "pipe", "pipe"],
  });

  const patchData = fs.readFileSync(path.join(ENGINE_DIR, "doomgeneric.patch"));
  const patchRes = spawnSync("patch", ["-f", "-F", "0", "-p1"], {
    cwd: sourceDir,
    input: patchData,
    encoding: "utf8",
    shell: false,
  });
  if (patchRes.error) throw patchRes.error;
  if (patchRes.status !== 0) {
    throw new Error(
      `Failed to apply doomgeneric.patch (${patchRes.status}): ${(patchRes.stderr || patchRes.stdout || "").trim()}`,
    );
  }

  const doomgenericDir = path.join(sourceDir, "doomgeneric");
  fs.copyFileSync(path.join(ENGINE_DIR, "worker.c"), path.join(doomgenericDir, "worker.c"));
  return { stageDir, sourceDir, doomgenericDir };
}

async function buildDarwinTarget(target, doomgenericDir, stageDir) {
  if (process.platform !== "darwin") {
    throw new Error(`Cannot build macOS target "${target}" on host platform "${process.platform}"`);
  }
  const spec = TARGETS[target];
  const cc = process.env.CC || "cc";
  const tmpOut = path.join(stageDir, `doom-worker-${target}`);
  const args = [
    "-arch",
    spec.darwinArch,
    ...COMMON_CFLAGS,
    "-o",
    tmpOut,
    "worker.c",
    ...DOOMGENERIC_SOURCES,
    "-lm",
  ];

  console.log(`[build:engines] Compiling ${target} (${cc} -arch ${spec.darwinArch})…`);
  await runAsyncOrFail(cc, args, { cwd: doomgenericDir });
  fs.chmodSync(tmpOut, 0o755);

  const finalPath = path.join(ENGINES_OUT_DIR, target, "doom-worker");
  atomicInstallFile(tmpOut, finalPath, 0o755);
  const { output } = verifyBinaryArch(finalPath, target, { throwOnFail: true });
  console.log(`[build:engines] Built ${target}: ${output}`);
}

function canBuildLinuxNatively(target) {
  const spec = TARGETS[target];
  if (process.platform !== "linux" || process.arch !== spec.arch) return false;
  const cc = process.env.CC || "cc";
  const probe = spawnSync(cc, ["--version"], { stdio: "ignore", shell: false });
  return probe.status === 0;
}

async function buildLinuxTargetNative(target, doomgenericDir, stageDir) {
  const cc = process.env.CC || "cc";
  const tmpOut = path.join(stageDir, `doom-worker-${target}`);
  const args = [
    ...COMMON_CFLAGS,
    "-o",
    tmpOut,
    "worker.c",
    ...DOOMGENERIC_SOURCES,
    "-lm",
  ];

  console.log(`[build:engines] Compiling ${target} natively (${cc})…`);
  await runAsyncOrFail(cc, args, { cwd: doomgenericDir });
  fs.chmodSync(tmpOut, 0o755);

  const finalPath = path.join(ENGINES_OUT_DIR, target, "doom-worker");
  atomicInstallFile(tmpOut, finalPath, 0o755);
  const { output } = verifyBinaryArch(finalPath, target, { throwOnFail: true });
  console.log(`[build:engines] Built ${target}: ${output}`);
}

async function buildLinuxTargetsInDocker(targets, doomgenericDir, stageDir) {
  if (targets.length === 0) return;
  const dockerEnv = detectDockerEnv("[build:engines]");

  const compileCmd = [
    "set -eu",
    `gcc ${COMMON_CFLAGS.join(" ")} -o /tmp/doom-worker worker.c ${DOOMGENERIC_SOURCES.join(" ")} -lm`,
  ].join("\n");

  const jobs = [];
  try {
    // Create containers sequentially so cold multi-arch pulls of `gcc:13-bookworm`
    // never race on the shared image tag, then compile + extract in parallel.
    for (const target of targets) {
      const spec = TARGETS[target];
      const containerName = `doomswarm-engine-${target}-${process.pid}-${Date.now()}-${crypto.randomBytes(2).toString("hex")}`;
      console.log(
        `[build:engines] Preparing Docker container for ${target} (${DOCKER_GCC_IMAGE}, --platform ${spec.dockerPlatform})…`,
      );
      await runAsyncOrFail(
        "docker",
        [
          "create",
          "--platform",
          spec.dockerPlatform,
          "--name",
          containerName,
          "-w",
          "/src",
          DOCKER_GCC_IMAGE,
          "sh",
          "-c",
          compileCmd,
        ],
        { env: dockerEnv },
      );
      jobs.push({ target, spec, containerName });
    }

    await Promise.all(
      jobs.map(async ({ target, containerName }) => {
        const tmpOut = path.join(stageDir, `doom-worker-${target}`);
        console.log(`[build:engines] Compiling ${target} in Docker (${containerName})…`);
        await runAsyncOrFail("docker", ["cp", `${doomgenericDir}/.`, `${containerName}:/src`], { env: dockerEnv });
        await runAsyncOrFail("docker", ["start", "-a", containerName], { env: dockerEnv });
        await runAsyncOrFail("docker", ["cp", `${containerName}:/tmp/doom-worker`, tmpOut], { env: dockerEnv });
        fs.chmodSync(tmpOut, 0o755);

        const finalPath = path.join(ENGINES_OUT_DIR, target, "doom-worker");
        atomicInstallFile(tmpOut, finalPath, 0o755);
        const { output } = verifyBinaryArch(finalPath, target, { throwOnFail: true });
        console.log(`[build:engines] Built ${target}: ${output}`);
      }),
    );
  } finally {
    for (const job of jobs) {
      spawnSync("docker", ["rm", "-f", job.containerName], {
        stdio: "ignore",
        shell: false,
        env: dockerEnv,
      });
    }
  }
}

async function buildEngines(opts = {}) {
  const targets = resolveTargets(opts);
  const force = Boolean(opts.force);
  const { doomTar, freedoomZip } = await ensureCachedArchives();
  const inputMtimeMs = latestInputMtimeMs();

  const toBuild = [];
  const cached = [];
  for (const target of targets) {
    if (isTargetUpToDate(target, inputMtimeMs, force)) {
      cached.push(target);
    } else {
      toBuild.push(target);
    }
  }

  for (const target of cached) {
    const binPath = path.join(ENGINES_OUT_DIR, target, "doom-worker");
    const { output } = verifyBinaryArch(binPath, target, { throwOnFail: true });
    console.log(`[build:engines] Up-to-date ${target} (skipping): ${output}`);
  }

  let stageDir = null;
  try {
    let sourceDir = null;
    if (toBuild.length > 0) {
      const prepared = preparePatchedSource(doomTar);
      stageDir = prepared.stageDir;
      sourceDir = prepared.sourceDir;
      const doomgenericDir = prepared.doomgenericDir;

      const darwinTargets = toBuild.filter((t) => TARGETS[t].platform === "darwin");
      const linuxNativeTargets = toBuild.filter(
        (t) => TARGETS[t].platform === "linux" && canBuildLinuxNatively(t),
      );
      const linuxDockerTargets = toBuild.filter(
        (t) => TARGETS[t].platform === "linux" && !canBuildLinuxNatively(t),
      );

      await Promise.all([
        ...darwinTargets.map((t) => buildDarwinTarget(t, doomgenericDir, stageDir)),
        ...linuxNativeTargets.map((t) => buildLinuxTargetNative(t, doomgenericDir, stageDir)),
        buildLinuxTargetsInDocker(linuxDockerTargets, doomgenericDir, stageDir),
      ]);
    }

    stageSharedAssets({ doomTar, freedoomZip, sourceDir, force });
  } finally {
    if (stageDir) {
      fs.rmSync(stageDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  }

  // Final verification across all requested targets and required assets.
  const verified = {};
  for (const target of targets) {
    const binPath = path.join(ENGINES_OUT_DIR, target, "doom-worker");
    const { output } = verifyBinaryArch(binPath, target, { throwOnFail: true });
    verified[target] = { path: binPath, file: output };
  }
  for (const assetName of [
    "freedoom1.wad",
    "DoomGeneric-LICENSE.txt",
    "Freedoom-COPYING.txt",
    "Freedoom-CREDITS.txt",
  ]) {
    const assetPath = path.join(ENGINES_OUT_DIR, assetName);
    if (!fs.existsSync(assetPath) || fs.statSync(assetPath).size === 0) {
      throw new Error(`Expected staged engine asset missing or empty: ${assetPath}`);
    }
  }

  return { targets, built: toBuild, cached, verified, outDir: ENGINES_OUT_DIR };
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const result = await buildEngines(opts);
  console.log(
    `[build:engines] Ready in ${result.outDir} (built: ${result.built.length}, cached: ${result.cached.length})`,
  );
}

if (require.main === module) {
  main().catch((error) => {
    console.error("[build:engines]", error && error.message ? error.message : error);
    process.exit(1);
  });
}

module.exports = {
  ALL_TARGETS,
  COMMON_CFLAGS,
  DOOMGENERIC_SOURCES,
  DOOM_REV,
  DOOM_SHA256,
  ENGINES_OUT_DIR,
  FREEDOOM_REV,
  FREEDOOM_SHA256,
  TARGETS,
  buildEngines,
  defaultTargetsForHost,
  detectDockerEnv,
  parseCliArgs,
  resolveTargets,
  verifyBinaryArch,
};
