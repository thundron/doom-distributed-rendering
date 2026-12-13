"use strict";

const os = require("node:os");
const path = require("node:path");
const { isPearLink } = require("./pear-cli");

const IPC_JSON = 0x01;
const IPC_BINARY = 0x02;
const APPLY_TIMEOUT_MS = 60_000;
const HEX64 = /^[0-9a-f]{64}$/i;
const CONNECT_MODES = new Set(["solo", "coop", "deathmatch"]);

function parseUpdateFlags(argv = process.argv) {
  let forceUpdates = null;
  for (let i = 1; i < argv.length; i += 1) {
    if (argv[i] === "--no-updates") forceUpdates = false;
    else if (argv[i] === "--updates") forceUpdates = true;
  }
  return forceUpdates;
}

function shouldEnableUpdates({
  isPackaged = false,
  platform = process.platform,
  env = process.env,
  mas = Boolean(process.mas),
  windowsStore = Boolean(process.windowsStore),
  forceUpdates = null,
  upgradeLink = null,
} = {}) {
  if (!upgradeLink || !isPearLink(upgradeLink)) {
    return {
      enabled: false,
      reason: "No valid pear:// upgrade link configured in package.json#upgrade.",
    };
  }
  if (forceUpdates === false) {
    return { enabled: false, reason: "Disabled via --no-updates flag." };
  }
  if (!isPackaged && forceUpdates !== true) {
    return { enabled: false, reason: "Disabled in local development (pass --updates to test)." };
  }
  if (platform === "darwin" && mas) {
    return { enabled: false, reason: "Managed by the Mac App Store." };
  }
  if (platform === "linux") {
    if (env.SNAP || env.SNAP_USER_COMMON) {
      return { enabled: false, reason: "Managed by Snap (read-only mount)." };
    }
    if (env.FLATPAK_ID) {
      return { enabled: false, reason: "Managed by Flatpak (read-only mount)." };
    }
    if (isPackaged && !env.APPIMAGE) {
      return { enabled: false, reason: "Linux OTA self-updates apply to AppImage builds." };
    }
  }
  if (platform === "win32" && !windowsStore && forceUpdates !== true) {
    return { enabled: false, reason: "Windows OTA self-updates require an MSIX installation." };
  }
  return { enabled: true, reason: null };
}

function resolveUnpackedWorkerPath(workerFilePath) {
  // Bare sidecar is spawned as an external process and cannot read inside app.asar.
  return String(workerFilePath).replace(/app\.asar([\\/])/u, "app.asar.unpacked$1");
}

function getAppBundlePath({
  isPackaged,
  platform = process.platform,
  env = process.env,
  resourcesPath = process.resourcesPath,
  execPath = process.execPath,
} = {}) {
  if (!isPackaged) return null;
  if (platform === "linux" && env.APPIMAGE) return env.APPIMAGE;
  if (platform === "win32") return execPath;
  return path.join(resourcesPath, "..", "..");
}

function defaultUpdaterStorageDir({
  appName,
  isPackaged,
  customStorageDir = null,
  platform = process.platform,
  env = process.env,
  homeDir = os.homedir(),
}) {
  if (customStorageDir) return customStorageDir;
  if (!isPackaged) return path.join(os.tmpdir(), "pear", appName);
  if (platform === "darwin") return path.join(homeDir, "Library", "Application Support", appName);
  if (platform === "win32") return path.join(env.LOCALAPPDATA || path.join(homeDir, "AppData", "Local"), appName);
  return path.join(env.XDG_CONFIG_HOME || path.join(homeDir, ".config"), appName);
}

function encodeIpcJson(payload) {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  const framed = Buffer.allocUnsafe(1 + body.byteLength);
  framed[0] = IPC_JSON;
  body.copy(framed, 1);
  return framed;
}

function createSidecarController({
  app = null,
  pkg = null,
  customStorageDir = null,
  argv = process.argv,
  onFrame = () => {},
  onDhtJson = () => {},
  onDhtState = () => {},
  onUpdaterState = () => {},
  onWorkerReady = () => {},
  onWorkerStderr = () => {},
} = {}) {
  const packageMeta = pkg || require("../../package.json");
  const appName = packageMeta.productName || packageMeta.name || "DoomSwarm";
  const version = packageMeta.version || "0.0.0";
  const envUpgrade = typeof process.env.UPGRADE_KEY === "string" ? process.env.UPGRADE_KEY.trim() : "";
  const pkgUpgrade = typeof packageMeta.upgrade === "string" ? packageMeta.upgrade.trim() : "";
  const rawUpgrade = isPearLink(pkgUpgrade) ? pkgUpgrade : isPearLink(envUpgrade) ? envUpgrade : "";
  const isPackaged = Boolean(app && app.isPackaged);
  const forceUpdates = parseUpdateFlags(argv);

  const policy = shouldEnableUpdates({
    isPackaged,
    platform: process.platform,
    env: process.env,
    forceUpdates,
    upgradeLink: rawUpgrade || null,
  });

  let updaterState = {
    supported: Boolean(rawUpgrade && isPearLink(rawUpgrade)),
    enabled: policy.enabled,
    status: policy.enabled ? "idle" : "disabled",
    reason: policy.reason,
    currentVersion: version,
    upgradeLink: rawUpgrade && isPearLink(rawUpgrade) ? rawUpgrade : null,
    scheduledDelayMs: null,
    progress: null,
    error: null,
  };

  let worker = null;
  let pipe = null;
  let workerReady = false;
  let pendingApply = null;

  function setUpdaterState(patch) {
    updaterState = { ...updaterState, ...patch };
    onUpdaterState({ ...updaterState });
  }

  function writeJson(payload) {
    if (!pipe) return false;
    try {
      pipe.write(encodeIpcJson(payload));
      return true;
    } catch {
      return false;
    }
  }

  function start() {
    if (worker) return { started: true, updater: getUpdaterState() };

    let PearRuntime;
    let FramedStream;
    try {
      PearRuntime = require("pear-runtime");
      FramedStream = require("framed-stream");
    } catch (error) {
      setUpdaterState({
        enabled: false,
        status: "error",
        error: `pear-runtime unavailable: ${error.message}`,
      });
      return { started: false, error: error.message, updater: getUpdaterState() };
    }

    const extension = process.platform === "linux" ? ".AppImage" : process.platform === "darwin" ? ".app" : ".msix";
    const storageDir = defaultUpdaterStorageDir({ appName, isPackaged, customStorageDir });
    const appPath = getAppBundlePath({ isPackaged });
    const entrypoint = resolveUnpackedWorkerPath(require.resolve("../workers/swarm-worker.js"));

    try {
      worker = PearRuntime.run(entrypoint, [
        policy.enabled ? "true" : "false",
        version,
        updaterState.upgradeLink || "",
        `${appName}${extension}`,
        storageDir,
        appPath || "",
      ]);
      pipe = new FramedStream(worker);
    } catch (error) {
      setUpdaterState({
        enabled: false,
        status: "error",
        error: `Failed to start Bare sidecar worker: ${error.message}`,
      });
      return { started: false, error: error.message, updater: getUpdaterState() };
    }

    if (worker.stderr) {
      worker.stderr.on("data", (chunk) => {
        onWorkerStderr(chunk.toString("utf8"));
      });
    }

    pipe.on("data", (raw) => {
      if (!raw || raw.byteLength < 1) return;
      const tag = raw[0];

      if (tag === IPC_BINARY) {
        // Zero-copy view into the framed binary Doom v2 payload.
        const frameBytes = new Uint8Array(raw.buffer, raw.byteOffset + 1, raw.byteLength - 1);
        onFrame(frameBytes);
        return;
      }

      if (tag !== IPC_JSON) return;

      let msg;
      try {
        const text = Buffer.from(raw.buffer, raw.byteOffset + 1, raw.byteLength - 1).toString("utf8");
        msg = JSON.parse(text);
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;

      switch (msg.type) {
        case "ready":
          workerReady = true;
          onWorkerReady(msg);
          break;
        case "dht-state":
          onDhtState(msg);
          break;
        case "dht-json":
          if (msg.message && typeof msg.message === "object") {
            onDhtJson(msg.message);
          }
          break;
        case "update-scheduled":
          setUpdaterState({ status: "scheduled", scheduledDelayMs: msg.delayMs ?? 0, error: null });
          break;
        case "updating":
          setUpdaterState({ status: "updating", scheduledDelayMs: null, error: null });
          break;
        case "updating-progress":
          setUpdaterState({ status: "updating", progress: msg.progress ?? null });
          break;
        case "updated":
          setUpdaterState({ status: "ready", progress: null, error: null });
          break;
        case "update-applied":
          setUpdaterState({ status: "applied", error: null });
          if (pendingApply) {
            pendingApply.resolve({ applied: true });
            pendingApply = null;
          }
          break;
        case "update-failed":
          setUpdaterState({ status: "error", error: msg.message || "Update apply failed" });
          if (pendingApply) {
            pendingApply.reject(new Error(msg.message || "Update apply failed"));
            pendingApply = null;
          }
          break;
        case "updater-error":
          setUpdaterState({ status: "error", error: msg.message || "Updater error" });
          break;
        default:
          break;
      }
    });

    worker.once("exit", (code) => {
      const wasReady = workerReady;
      worker = null;
      pipe = null;
      workerReady = false;
      if (pendingApply) {
        pendingApply.reject(new Error(`Bare sidecar exited unexpectedly (${code})`));
        pendingApply = null;
      }
      if (wasReady) {
        onDhtState({ type: "dht-state", state: "disconnected", reason: `worker-exit-${code}` });
      }
    });

    return { started: true, updater: getUpdaterState() };
  }

  function connectDht({ dhtKey, invite = "", scale = "2", strategy = "split", mode = null, bootstrap = null } = {}) {
    if (typeof dhtKey !== "string" || !HEX64.test(dhtKey.trim())) {
      throw new Error("connectDht requires a 64-character hex dhtKey");
    }
    if (!worker) start();
    if (!pipe) throw new Error("Bare sidecar worker is unavailable");
    writeJson({
      type: "connect",
      dhtKey: dhtKey.trim().toLowerCase(),
      invite: typeof invite === "string" ? invite : "",
      scale: typeof scale === "string" ? scale : "2",
      strategy: typeof strategy === "string" ? strategy : "split",
      ...(typeof mode === "string" && CONNECT_MODES.has(mode) ? { mode } : {}),
      bootstrap: bootstrap ?? null,
    });
    return { ok: true };
  }

  function disconnectDht() {
    if (!pipe) return { ok: true };
    writeJson({ type: "disconnect" });
    return { ok: true };
  }

  function sendDhtJson(message) {
    if (!pipe) return false;
    if (!message || typeof message !== "object" || Array.isArray(message)) return false;
    return writeJson({ type: "send-json", message });
  }

  function applyUpdate() {
    if (!pipe) return Promise.reject(new Error("Bare sidecar worker is not active"));
    if (updaterState.status !== "ready") {
      return Promise.reject(new Error("No downloaded update is ready to apply yet"));
    }
    if (pendingApply) return pendingApply.promise;

    setUpdaterState({ status: "applying", error: null });

    let resolve;
    let reject;
    const promise = new Promise((yes, no) => {
      resolve = yes;
      reject = no;
    });

    const timer = setTimeout(() => {
      if (!pendingApply) return;
      const err = new Error("Timed out waiting for OTA update to apply");
      setUpdaterState({ status: "error", error: err.message });
      pendingApply.reject(err);
      pendingApply = null;
    }, APPLY_TIMEOUT_MS);
    timer.unref();

    pendingApply = {
      promise,
      resolve: (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      reject: (err) => {
        clearTimeout(timer);
        reject(err);
      },
    };

    writeJson({ type: "apply-update" });
    return promise;
  }

  function relaunchAfterUpdate() {
    if (!app) return { relaunching: false };
    if (process.platform === "linux" && process.env.APPIMAGE) {
      app.relaunch({
        execPath: process.env.APPIMAGE,
        args: [
          "--appimage-extract-and-run",
          ...process.argv.slice(1).filter((arg) => arg !== "--appimage-extract-and-run"),
        ],
      });
    } else if (process.platform !== "win32") {
      app.relaunch();
    }
    app.quit();
    return { relaunching: true };
  }

  function getUpdaterState() {
    return { ...updaterState };
  }

  function isWorkerReady() {
    return workerReady;
  }

  function shutdown() {
    try {
      if (pipe) {
        writeJson({ type: "disconnect" });
        pipe.destroy();
      }
    } catch {
      // Ignore shutdown errors.
    }
    worker = null;
    pipe = null;
    workerReady = false;
  }

  return {
    start,
    connectDht,
    disconnectDht,
    sendDhtJson,
    applyUpdate,
    relaunchAfterUpdate,
    getUpdaterState,
    isWorkerReady,
    shutdown,
  };
}

module.exports = {
  IPC_BINARY,
  IPC_JSON,
  createSidecarController,
  defaultUpdaterStorageDir,
  encodeIpcJson,
  getAppBundlePath,
  parseUpdateFlags,
  resolveUnpackedWorkerPath,
  shouldEnableUpdates,
};
