"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { app, BrowserWindow, ipcMain, Menu, nativeImage, session, shell } = require("electron");
const pkg = require("../../package.json");
const { createSidecarController } = require("./updater");
const { createLocalNodeController } = require("./local-node");
const { createIdentityController, isSafeTransferUri } = require("./identity");

const ALLOWED_DHT_CLIENT_TYPES = new Set(["input", "look", "painted", "config", "release", "ping", "restart", "identify", "transfer"]);
const TRANSFER_URI_PATTERN = /^(doomswarm|pearsnake):\/\/transfer#/u;
const ATTEST_URI_PATTERN = /^(doomswarm|pearsnake):\/\/attest([#?])/u;
const rendererFile = path.resolve(__dirname, "../renderer/index.html");
const rendererUrl = pathToFileURL(rendererFile);

const appIconCandidates = [
  path.resolve(__dirname, "../../build/icon.png"),
  process.resourcesPath ? path.join(process.resourcesPath, "icon.png") : null,
].filter(Boolean);
const appIconPath = appIconCandidates.find((candidate) => fs.existsSync(candidate)) || null;

function parseCliArgs(argv = process.argv) {
  const out = {
    joinCode: null,
    storageDir: null,
    smoke: false,
    transferUri: null,
    attestUri: null,
  };
  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i];
    if (typeof token !== "string") continue;
    if (token === "--smoke") {
      out.smoke = true;
    } else if (token === "--join" && typeof argv[i + 1] === "string" && argv[i + 1].trim()) {
      out.joinCode = argv[i + 1].trim();
      i += 1;
    } else if (token.startsWith("--join=")) {
      const value = token.slice("--join=".length).trim();
      if (value) out.joinCode = value;
    } else if (
      token === "--storage" &&
      typeof argv[i + 1] === "string" &&
      path.isAbsolute(argv[i + 1]) &&
      !argv[i + 1].includes("\0")
    ) {
      out.storageDir = argv[i + 1];
      i += 1;
    } else if (token.startsWith("--storage=")) {
      const value = token.slice("--storage=".length);
      if (path.isAbsolute(value) && !value.includes("\0")) out.storageDir = value;
    } else if (token === "--transfer" && typeof argv[i + 1] === "string" && argv[i + 1].trim()) {
      out.transferUri = argv[i + 1].trim();
      i += 1;
    } else if (token.startsWith("--transfer=")) {
      const value = token.slice("--transfer=".length).trim();
      if (value) out.transferUri = value;
    } else if (token === "--attest" && typeof argv[i + 1] === "string" && argv[i + 1].trim()) {
      out.attestUri = argv[i + 1].trim();
      i += 1;
    } else if (token.startsWith("--attest=")) {
      const value = token.slice("--attest=".length).trim();
      if (value) out.attestUri = value;
    } else if (TRANSFER_URI_PATTERN.test(token.trim())) {
      out.transferUri = token.trim();
    } else if (ATTEST_URI_PATTERN.test(token.trim())) {
      out.attestUri = token.trim();
    } else if (token.startsWith("doomswarm://")) {
      out.joinCode = token.trim();
    }
  }
  return out;
}

function readDevJoinPrefill() {
  if (app.isPackaged) return null;
  const candidate = path.resolve(__dirname, "../../../dist/swarm-join.txt");
  try {
    const content = fs.readFileSync(candidate, "utf8");
    const line = content
      .split(/\r?\n/u)
      .map((s) => s.trim())
      .find(Boolean);
    return line || null;
  } catch {
    return null;
  }
}

const cli = parseCliArgs(process.argv);
const smokeMode = cli.smoke || process.env.DOOMSWARM_SMOKE === "1";
const allowDevTools = !app.isPackaged && process.env.DOOMSWARM_DEVTOOLS === "1";
const debugMode = process.env.DOOMSWARM_DEBUG === "1";

app.setName(pkg.productName || "DoomSwarm");

if (smokeMode) {
  app.setPath("userData", path.join(os.tmpdir(), `doomswarm-smoke-${process.pid}`));
} else if (cli.storageDir) {
  app.setPath("userData", cli.storageDir);
}

let mainWindow = null;
let sidecar = null;
let localNode = null;
let pendingJoinCode = cli.joinCode || null;
let identityController = null;
let pendingTransferUri = cli.transferUri || null;
let pendingTransferResult = null;
let pendingAttestUri = cli.attestUri || null;
let pendingAttestResult = null;
let rendererReady = false;
let smokeCompleted = false;

if (!smokeMode) {
  try {
    app.setAsDefaultProtocolClient("doomswarm");
  } catch {
    // Protocol registration can fail in restricted dev environments; non-fatal.
  }
}

const MAX_JOIN_CODE_LENGTH = 8192;
const JOIN_CODE_CONTROL_PATTERN = /[\0-\x1f\x7f]/u;

function deliverJoinCode(joinCode, autoConnect = true) {
  const cleaned = typeof joinCode === "string" ? joinCode.trim() : "";
  if (!cleaned) return;
  if (cleaned.length > MAX_JOIN_CODE_LENGTH || JOIN_CODE_CONTROL_PATTERN.test(cleaned)) {
    console.warn("[doomswarm] Rejected join code: too long or contains control characters");
    return;
  }
  pendingJoinCode = cleaned;
  if (mainWindow && !mainWindow.isDestroyed() && rendererReady) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    mainWindow.webContents.send("app:join-code", { joinCode: cleaned, autoConnect });
  }
}

// Verifies an incoming doomswarm:// or pearsnake:// transfer and notifies the renderer.
// Transfers that arrive before the identity controller is ready are queued and drained at startup.
async function handleTransferUri(raw) {
  if (typeof raw !== "string") return;
  const uri = raw.trim();
  if (!uri || uri.length > 16 * 1024 || /[\0-\x1f\x7f]/u.test(uri)) {
    console.warn("[doomswarm] Rejected transfer URI: malformed");
    return;
  }
  if (!identityController) {
    pendingTransferUri = uri;
    return;
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
  const result = await identityController.receiveTransfer(uri);
  if (rendererReady && mainWindow && !mainWindow.isDestroyed()) {
    safeSend("identity:transfer-received", result);
  } else {
    pendingTransferResult = result;
  }
  return result;
}

// Verifies a delegated Keet device proof (doomswarm://attest#... or ?proof=...) addressed to this device.
// Results go to the renderer as identity:attest-received; URIs arriving before identity init are queued.
async function handleAttestUri(raw) {
  if (typeof raw !== "string") return;
  const uri = raw.trim();
  if (!uri || uri.length > 16 * 1024 || /[\0-\x1f\x7f]/u.test(uri)) {
    console.warn("[doomswarm] Rejected attest URI: malformed");
    return;
  }
  if (!identityController) {
    pendingAttestUri = uri;
    return;
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
  let result;
  try {
    result = await identityController.receiveAttest(uri, { allowReplace: false });
  } catch {
    // Identity not initialised yet: re-queue and retry from the init drain.
    pendingAttestUri = uri;
    return;
  }
  if (rendererReady && mainWindow && !mainWindow.isDestroyed()) {
    safeSend("identity:attest-received", result);
  } else {
    pendingAttestResult = result;
  }
  return result;
}

app.on("open-url", (event, url) => {
  event.preventDefault();
  if (typeof url !== "string") return;
  if (TRANSFER_URI_PATTERN.test(url)) {
    void handleTransferUri(url);
  } else if (ATTEST_URI_PATTERN.test(url)) {
    void handleAttestUri(url);
  } else if (url.startsWith("doomswarm://")) {
    deliverJoinCode(url, true);
  }
});

const hasSingleInstanceLock = smokeMode || Boolean(cli.storageDir) || app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
}

app.on("second-instance", (_event, argv) => {
  const parsed = parseCliArgs(argv);
  if (parsed.transferUri) {
    void handleTransferUri(parsed.transferUri);
  } else if (parsed.attestUri) {
    void handleAttestUri(parsed.attestUri);
  } else if (parsed.joinCode) {
    deliverJoinCode(parsed.joinCode, true);
  } else if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
});

function isTrustedSender(event) {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  if (event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame) {
    return false;
  }
  try {
    const sender = new URL(event.senderFrame.url);
    return (
      sender.protocol === "file:" &&
      sender.username === "" &&
      sender.password === "" &&
      sender.host === "" &&
      sender.search === "" &&
      decodeURIComponent(sender.pathname) === decodeURIComponent(rendererUrl.pathname)
    );
  } catch {
    return false;
  }
}

function assertTrustedSender(event) {
  if (!isTrustedSender(event)) {
    throw new Error("IPC sender rejected");
  }
}

function safeSend(channel, payload) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send(channel, payload);
}

function maybeCompleteSmoke() {
  if (!smokeMode || smokeCompleted) return;
  if (!rendererReady || !sidecar || !sidecar.isWorkerReady()) return;
  smokeCompleted = true;
  console.log("DOOMSWARM_SMOKE_READY");
  setTimeout(() => {
    app.quit();
  }, 100);
}

function hardenWindow(window) {
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  window.webContents.on("will-frame-navigate", (event) => event.preventDefault());
  window.webContents.on("will-redirect", (event) => event.preventDefault());
  window.webContents.on("will-attach-webview", (event) => event.preventDefault());
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));

  const winSession = window.webContents.session;
  // Allow only pointerLock for opt-in Doom mouse look; deny all other browser permissions.
  winSession.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(permission === "pointerLock");
  });
  winSession.setPermissionCheckHandler((_wc, permission) => permission === "pointerLock");
  if (typeof winSession.setDevicePermissionHandler === "function") {
    winSession.setDevicePermissionHandler(() => false);
  }
}

function installApplicationMenu() {
  if (process.platform === "darwin") {
    const template = [
      { role: "appMenu" },
      { role: "editMenu" },
      { role: "windowMenu" },
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  } else {
    Menu.setApplicationMenu(null);
  }
}

function createWindow() {
  const window = new BrowserWindow({
    title: "DoomSwarm · Distributed Doom",
    icon: appIconPath || undefined,
    width: 1120,
    height: 820,
    minWidth: 820,
    minHeight: 600,
    show: false,
    backgroundColor: "#0b0d10",
    webPreferences: {
      preload: path.resolve(__dirname, "../preload/index.js"),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      devTools: allowDevTools,
      navigateOnDragDrop: false,
      spellcheck: false,
    },
  });

  hardenWindow(window);
  window.once("ready-to-show", () => {
    if (!smokeMode) window.show();
  });
  window.on("closed", () => {
    if (mainWindow === window) mainWindow = null;
  });

  void window.loadFile(rendererFile).catch((error) => {
    console.error("Failed to load DoomSwarm UI:", error);
    if (smokeMode) app.exit(1);
  });

  return window;
}

function registerIpc() {
  ipcMain.handle("app:get-init", async (event) => {
    assertTrustedSender(event);
    const devPrefill = !smokeMode && !pendingJoinCode ? readDevJoinPrefill() : null;
    const pendingTransfer = pendingTransferResult;
    pendingTransferResult = null;
    const pendingAttest = pendingAttestResult;
    pendingAttestResult = null;
    return {
      version: pkg.version,
      productName: pkg.productName || "DoomSwarm",
      isPackaged: app.isPackaged,
      platform: process.platform,
      arch: process.arch,
      smokeMode,
      initialJoinCode: pendingJoinCode || devPrefill || "",
      autoConnect: Boolean(pendingJoinCode || devPrefill),
      updaterState: sidecar ? sidecar.getUpdaterState() : null,
      workerReady: sidecar ? sidecar.isWorkerReady() : false,
      localNode: localNode ? localNode.getStatus() : null,
      identity: identityController ? await identityController.init() : null,
      pendingTransfer,
      pendingAttest,
    };
  });

  const requireIdentity = () => {
    if (!identityController) throw new Error("identity controller not ready");
    return identityController;
  };

  ipcMain.handle("identity:get", async (event) => {
    assertTrustedSender(event);
    return requireIdentity().init();
  });

  ipcMain.handle("identity:set-name", async (event, name) => {
    assertTrustedSender(event);
    return requireIdentity().setName(typeof name === "string" ? name : "");
  });

  ipcMain.handle("identity:link-keet-mnemonic", async (event, mnemonic) => {
    assertTrustedSender(event);
    if (typeof mnemonic !== "string") throw new TypeError("mnemonic must be a string");
    return requireIdentity().linkKeetMnemonic(mnemonic);
  });

  ipcMain.handle("identity:link-keet-proof", async (event, proof) => {
    assertTrustedSender(event);
    if (typeof proof !== "string") throw new TypeError("deviceProof must be a string");
    return requireIdentity().linkKeetDeviceProof(proof);
  });

  ipcMain.handle("identity:unlink-keet", async (event) => {
    assertTrustedSender(event);
    return requireIdentity().unlinkKeet();
  });

  ipcMain.handle("identity:sign-challenge", async (event, payload) => {
    assertTrustedSender(event);
    if (!payload || typeof payload !== "object") throw new TypeError("invalid challenge payload");
    return requireIdentity().signChallenge({ challenge: payload.challenge, sourceGame: payload.sourceGame });
  });

  ipcMain.handle("identity:create-transfer", async (event, options) => {
    assertTrustedSender(event);
    const opts = options && typeof options === "object" ? options : {};
    return requireIdentity().createTransfer({
      to: typeof opts.to === "string" ? opts.to : undefined,
      scheme: typeof opts.scheme === "string" ? opts.scheme : undefined,
      session: opts.session && typeof opts.session === "object" ? opts.session : {},
    });
  });

  ipcMain.handle("identity:receive-transfer", async (event, raw) => {
    assertTrustedSender(event);
    if (typeof raw !== "string") throw new TypeError("transfer URI must be a string");
    return requireIdentity().receiveTransfer(raw);
  });

  ipcMain.handle("identity:attest-request", async (event, options) => {
    assertTrustedSender(event);
    return requireIdentity().getAttestRequest(options ?? {});
  });

  ipcMain.handle("identity:apply-attest", async (event, raw) => {
    assertTrustedSender(event);
    return requireIdentity().receiveAttest(raw, { allowReplace: true });
  });

  ipcMain.handle("identity:delegate-proof", async (event, options) => {
    assertTrustedSender(event);
    return requireIdentity().delegateDeviceProof(options ?? {});
  });

  ipcMain.handle("identity:export-profile", async (event) => {
    assertTrustedSender(event);
    return requireIdentity().exportPortableProfile();
  });

  ipcMain.handle("identity:import-profile", async (event, rawJson) => {
    assertTrustedSender(event);
    if (typeof rawJson !== "string") throw new TypeError("profile JSON must be a string");
    return requireIdentity().importPortableProfile(rawJson);
  });

  ipcMain.handle("identity:open-transfer-uri", async (event, uri) => {
    assertTrustedSender(event);
    if (!isSafeTransferUri(uri)) throw new Error("rejected transfer URI");
    await shell.openExternal(uri);
    return { ok: true };
  });

  ipcMain.handle("app:renderer-ready", (event) => {
    assertTrustedSender(event);
    rendererReady = true;
    maybeCompleteSmoke();
    return { ok: true, workerReady: sidecar ? sidecar.isWorkerReady() : false };
  });

  ipcMain.handle("dht:connect", async (event, payload) => {
    assertTrustedSender(event);
    if (!payload || typeof payload !== "object") {
      throw new Error("Invalid connectDht payload");
    }
    if (localNode) {
      await localNode.stop();
    }
    return sidecar.connectDht(payload);
  });

  ipcMain.handle("dht:disconnect", (event) => {
    assertTrustedSender(event);
    return sidecar.disconnectDht();
  });

  ipcMain.handle("dht:send-json", (event, message) => {
    assertTrustedSender(event);
    if (!message || typeof message !== "object" || !ALLOWED_DHT_CLIENT_TYPES.has(message.type)) {
      return false;
    }
    return sidecar.sendDhtJson(message);
  });

  ipcMain.handle("doom:local-status", (event) => {
    assertTrustedSender(event);
    return localNode.getStatus();
  });

  ipcMain.handle("doom:local-start", async (event, payload) => {
    assertTrustedSender(event);
    if (sidecar) sidecar.disconnectDht();
    const scale =
      payload && typeof payload === "object" && typeof payload.scale === "string"
        ? payload.scale
        : "2";
    return localNode.start({ scale });
  });

  ipcMain.handle("doom:local-stop", async (event) => {
    assertTrustedSender(event);
    return localNode.stop();
  });

  ipcMain.handle("doom:local-send", (event, message) => {
    assertTrustedSender(event);
    if (!message || typeof message !== "object" || !ALLOWED_DHT_CLIENT_TYPES.has(message.type)) {
      return false;
    }
    return localNode.sendJson(message);
  });

  ipcMain.handle("updater:get-state", (event) => {
    assertTrustedSender(event);
    return sidecar.getUpdaterState();
  });

  ipcMain.handle("updater:apply", (event) => {
    assertTrustedSender(event);
    return sidecar.applyUpdate();
  });

  ipcMain.handle("updater:relaunch", (event) => {
    assertTrustedSender(event);
    return sidecar.relaunchAfterUpdate();
  });
}

if (hasSingleInstanceLock) {
  app
    .whenReady()
    .then(() => {
      session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
        callback(permission === "pointerLock");
      });
      session.defaultSession.setPermissionCheckHandler((_wc, permission) => permission === "pointerLock");
      if (typeof session.defaultSession.setDevicePermissionHandler === "function") {
        session.defaultSession.setDevicePermissionHandler(() => false);
      }

      localNode = createLocalNodeController({
        app,
        onFrame: (bytes) => safeSend("doom:local-frame", bytes),
        onJson: (message) => safeSend("doom:local-json", message),
        onState: (state) => safeSend("doom:local-state", state),
        onError: (err) => {
          if (smokeMode || debugMode) {
            process.stderr.write(`[local-node] ${err && err.message ? err.message : err}\n`);
          }
        },
      });

      sidecar = createSidecarController({
        app,
        pkg,
        customStorageDir: smokeMode
          ? path.join(os.tmpdir(), `doomswarm-smoke-pear-${process.pid}`)
          : cli.storageDir,
        argv: smokeMode ? [...process.argv, "--no-updates"] : process.argv,
        onFrame: (bytes) => safeSend("dht:frame", bytes),
        onDhtJson: (message) => safeSend("dht:json", message),
        onDhtState: (state) => safeSend("dht:state", state),
        onUpdaterState: (updater) => safeSend("updater:state", updater),
        onWorkerReady: () => {
          maybeCompleteSmoke();
        },
        onWorkerStderr: (text) => {
          if (smokeMode || debugMode) process.stderr.write(`[bare-worker] ${text}`);
        },
      });

      const startRes = sidecar.start();
      if (!startRes.started && smokeMode) {
        console.error(`Bare sidecar failed to start: ${startRes.error}`);
        app.exit(1);
        return;
      }

      identityController = createIdentityController({
        storageDir: app.getPath("userData"),
        env: process.env,
      });
      void identityController
        .init()
        .then(() => {
          if (pendingTransferUri) {
            const queued = pendingTransferUri;
            pendingTransferUri = null;
            void handleTransferUri(queued);
          }
          if (pendingAttestUri) {
            const queuedAttest = pendingAttestUri;
            pendingAttestUri = null;
            void handleAttestUri(queuedAttest);
          }
        })
        .catch((err) => {
          console.error("[doomswarm] identity init failed:", err && err.message ? err.message : err);
        });

      registerIpc();
      installApplicationMenu();
      if (process.platform === "darwin" && app.dock && appIconPath) {
        const dockIcon = nativeImage.createFromPath(appIconPath);
        if (!dockIcon.isEmpty()) app.dock.setIcon(dockIcon);
      }

      mainWindow = createWindow();

      app.on("activate", () => {
        if (BrowserWindow.getAllWindows().length === 0) {
          rendererReady = false;
          mainWindow = createWindow();
        }
      });
    })
    .catch((error) => {
      console.error("DoomSwarm initialization failed:", error);
      app.exit(1);
    });
}

app.on("before-quit", () => {
  if (localNode) void localNode.stop();
  if (sidecar) sidecar.shutdown();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin" || smokeMode) {
    app.quit();
  }
});

module.exports = {
  isTrustedSender,
  parseCliArgs,
  isSafeTransferUri,
};
