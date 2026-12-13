"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { flipFuses, FuseVersion, FuseV1Options } = require("@electron/fuses");

const ARCH_NAMES = Object.freeze({
  0: "ia32",
  1: "x64",
  2: "armv7l",
  3: "arm64",
  4: "universal",
});

function electronBinaryPath(context) {
  const productName = context.packager.appInfo.productFilename;

  if (context.electronPlatformName === "darwin") {
    return path.join(
      context.appOutDir,
      `${productName}.app`,
      "Contents",
      "MacOS",
      productName,
    );
  }

  const executableName = context.packager.executableName || productName;
  return path.join(
    context.appOutDir,
    `${executableName}${context.electronPlatformName === "win32" ? ".exe" : ""}`,
  );
}

function resourcesPath(context) {
  const productName = context.packager.appInfo.productFilename;
  if (context.electronPlatformName === "darwin") {
    return path.join(context.appOutDir, `${productName}.app`, "Contents", "Resources");
  }
  return path.join(context.appOutDir, "resources");
}

function unpackedNodeModulesPath(context) {
  const resDir = resourcesPath(context);
  const direct = path.join(resDir, "app", "node_modules");
  if (fs.existsSync(direct)) return direct;
  return path.join(resDir, "app.asar.unpacked", "node_modules");
}

function allowedTargetHosts(platform, arch) {
  const archName = typeof arch === "string" ? arch : ARCH_NAMES[arch] || null;
  if (!platform || !archName) return null;
  if (platform === "darwin" && archName === "universal") {
    return new Set(["darwin-arm64", "darwin-x64"]);
  }
  return new Set([`${platform}-${archName}`]);
}

const TARGET_HOST_DIR_RE = /^(?:darwin|linux|win32|android|ios|freebsd|openbsd)-[a-z0-9-]+$/u;

function prunePrebuildsInDir(rootDir, allowedHosts) {
  if (!allowedHosts || !fs.existsSync(rootDir)) return 0;
  const allowed = allowedHosts instanceof Set ? allowedHosts : new Set(allowedHosts);
  let removed = 0;
  const stack = [rootDir];

  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const fullPath = path.join(dir, entry.name);

      if (entry.name === "prebuilds") {
        let targets;
        try {
          targets = fs.readdirSync(fullPath, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const target of targets) {
          if (!target.isDirectory()) continue;
          if (!TARGET_HOST_DIR_RE.test(target.name)) {
            continue;
          }
          if (!allowed.has(target.name)) {
            fs.rmSync(path.join(fullPath, target.name), { recursive: true, force: true });
            removed += 1;
          }
        }
        continue;
      }

      stack.push(fullPath);
    }
  }
  return removed;
}

function pruneEnginesInDir(enginesDir, allowedHosts) {
  if (!allowedHosts || !fs.existsSync(enginesDir)) return 0;
  const allowed = allowedHosts instanceof Set ? allowedHosts : new Set(allowedHosts);
  let entries;
  try {
    entries = fs.readdirSync(enginesDir, { withFileTypes: true });
  } catch {
    return 0;
  }

  let removed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!TARGET_HOST_DIR_RE.test(entry.name)) continue;
    if (!allowed.has(entry.name)) {
      fs.rmSync(path.join(enginesDir, entry.name), { recursive: true, force: true });
      removed += 1;
    }
  }
  return removed;
}

module.exports = async function afterPack(context) {
  const allowedHosts = allowedTargetHosts(context.electronPlatformName, context.arch);
  const unpackedModules = unpackedNodeModulesPath(context);
  prunePrebuildsInDir(unpackedModules, allowedHosts);
  pruneEnginesInDir(path.join(resourcesPath(context), "engines"), allowedHosts);

  // Flipping Electron fuses invalidates Electron's macOS signature, preventing
  // unsigned Apple Silicon (arm64) bundles from launching without re-signing.
  if (context.electronPlatformName === "darwin") return;

  const hasAsar = fs.existsSync(path.join(resourcesPath(context), "app.asar"));

  await flipFuses(electronBinaryPath(context), {
    version: FuseVersion.V1,
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.EnableCookieEncryption]: true,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: hasAsar,
    [FuseV1Options.OnlyLoadAppFromAsar]: hasAsar,
  });
};

module.exports.electronBinaryPath = electronBinaryPath;
module.exports.prunePrebuildsInDir = prunePrebuildsInDir;
module.exports.pruneEnginesInDir = pruneEnginesInDir;
module.exports.allowedTargetHosts = allowedTargetHosts;
module.exports.unpackedNodeModulesPath = unpackedNodeModulesPath;
