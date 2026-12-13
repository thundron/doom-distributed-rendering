"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const Z32_KEY = "[ybndrfg8ejkmcpqxot1uwisza345h769]{52}";
const HEX_KEY = "[0-9a-f]{64}";
const KEY_PATTERN = new RegExp(`^(?:${Z32_KEY}|${HEX_KEY})$`, "u");
const VERSION_PATTERN = new RegExp(`^(0|[1-9]\\d{0,9})\\.(0|[1-9]\\d{0,15})\\.(${Z32_KEY}|${HEX_KEY})$`, "u");
const CONTROL_PATTERN = /[\0-\x1f\x7f]/u;

function isPearLink(value) {
  if (typeof value !== "string" || !value || value.length > 4096 || CONTROL_PATTERN.test(value)) {
    return false;
  }
  if (!value.startsWith("pear://")) return false;
  const remainder = value.slice(7);
  if (!remainder || remainder.includes("?") || remainder.includes("@")) return false;
  const beforeHash = remainder.split("#", 1)[0];
  const authority = beforeHash.split("/", 1)[0];
  if (!authority || authority.includes(":")) return false;
  return KEY_PATTERN.test(authority) || VERSION_PATTERN.test(authority);
}

function standardSearchRoots(platform = process.platform, env = process.env, homeDir = os.homedir()) {
  const roots = [];
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || (homeDir ? path.win32.join(homeDir, "AppData", "Local") : "");
    const appData = env.APPDATA || (homeDir ? path.win32.join(homeDir, "AppData", "Roaming") : "");
    if (localAppData) roots.push(path.win32.join(localAppData, "pear", "bin"));
    if (appData) {
      roots.push(path.win32.join(appData, "pear", "bin"));
      roots.push(path.win32.join(appData, "npm"));
    }
    if (homeDir) roots.push(path.win32.join(homeDir, ".local", "bin"));
    return roots;
  }

  if (homeDir) {
    roots.push(path.posix.join(homeDir, ".local", "bin"));
    if (platform === "darwin") {
      roots.push(path.posix.join(homeDir, "Library", "Application Support", "pear", "bin"));
    } else {
      roots.push(path.posix.join(homeDir, ".config", "pear", "bin"));
    }
    roots.push(path.posix.join(homeDir, ".pear", "bin"));
  }
  if (platform === "darwin") roots.push("/opt/homebrew/bin");
  roots.push("/usr/local/bin");
  return roots;
}

function isExecutableFile(filePath, platform = process.platform) {
  try {
    const canonical = fs.realpathSync(filePath);
    const stat = fs.statSync(canonical);
    if (!stat.isFile()) return false;
    if (platform === "win32") {
      return path.extname(canonical).toLowerCase() === ".exe";
    }
    fs.accessSync(canonical, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function discoverPearCli({
  platform = process.platform,
  env = process.env,
  homeDir = os.homedir(),
} = {}) {
  const override = typeof env.PEAR_BIN === "string" ? env.PEAR_BIN.trim() : "";
  if (override && path.isAbsolute(override) && isExecutableFile(override, platform)) {
    return path.resolve(override);
  }

  const delimiter = platform === "win32" ? ";" : ":";
  const pathDirs = String(env.PATH || "")
    .split(delimiter)
    .map((entry) => entry.trim().replace(/^"(.*)"$/u, "$1"))
    .filter(Boolean);
  const dirs = [...pathDirs, ...standardSearchRoots(platform, env, homeDir)];
  const names = platform === "win32" ? ["pear.exe"] : ["pear"];
  const seen = new Set();

  for (const dir of dirs) {
    if (!path.isAbsolute(dir)) continue;
    for (const name of names) {
      const candidate = path.resolve(dir, name);
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      if (isExecutableFile(candidate, platform)) {
        return candidate;
      }
    }
  }
  return null;
}

module.exports = {
  discoverPearCli,
  isPearLink,
  standardSearchRoots,
};
