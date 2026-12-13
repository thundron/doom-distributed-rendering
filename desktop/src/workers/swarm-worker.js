"use strict";

/**
 * Bare sidecar worker for DoomSwarm.
 *
 * Runs inside Bare (spawned by `PearRuntime.run`) and communicates with Electron
 * main over `FramedStream(Bare.IPC)` using a 1-byte message prefix:
 *   - 0x01 + UTF-8 JSON control/event payload
 *   - 0x02 + raw binary Doom v2 frame bytes (zero-copy pass-through)
 *
 * Responsibilities:
 *   1. Lazy HyperDHT client for P2P NAT-traversed connections to `dht-bridge`.
 *   2. Conditional PearRuntime + Corestore + Hyperswarm OTA updater (initialized
 *      ONLY when `updates === true` AND `upgrade` starts with `pear://`).
 */

const PearRuntime = require("pear-runtime");
const Hyperswarm = require("hyperswarm");
const DHT = require("hyperdht");
const Corestore = require("corestore");
const goodbye = require("graceful-goodbye");
const FramedStream = require("framed-stream");
const path = require("bare-path");
const storageDir = require("bare-storage");
const { isBareKit } = require("which-runtime");
const {
  createFrameDecoder,
  encodeJsonPacket,
  KIND_BINARY,
  KIND_JSON,
} = require("./dht-wire.cjs");

const IPC_JSON = 0x01;
const IPC_BINARY = 0x02;
const HEX64 = /^[0-9a-f]{64}$/i;
const CONNECT_TIMEOUT_MS = 15_000;

const argv = (index) => Bare.argv[index + (isBareKit ? 0 : 2)];

const config = {
  updates: argv(0) === "true",
  version: argv(1) || "0.0.0",
  upgrade: argv(2) || "",
  name: argv(3) || "DoomSwarm",
  dir: argv(4) || storageDir.persistent(),
  app: argv(5) || null,
};

const pipe = new FramedStream(Bare.IPC);

function emitJson(payload) {
  try {
    const body = Buffer.from(JSON.stringify(payload), "utf8");
    const framed = Buffer.allocUnsafe(1 + body.byteLength);
    framed[0] = IPC_JSON;
    framed.set(body, 1);
    pipe.write(framed);
  } catch {
    // IPC pipe already closed during shutdown.
  }
}

function emitBinaryFrame(bytes) {
  try {
    const view = bytes instanceof Uint8Array ? bytes : Buffer.from(bytes);
    const framed = Buffer.allocUnsafe(1 + view.byteLength);
    framed[0] = IPC_BINARY;
    framed.set(view, 1);
    pipe.write(framed);
  } catch {
    // IPC pipe already closed during shutdown.
  }
}

// --- Conditional Pear OTA Updater ---
// Only initialize Corestore / Hyperswarm / PearRuntime when updates are enabled
// AND a valid pear:// upgrade link is configured.
let store = null;
let swarm = null;
let pear = null;
let applyingUpdate = false;

const shouldInitUpdater =
  config.updates === true &&
  typeof config.upgrade === "string" &&
  config.upgrade.startsWith("pear://");

if (shouldInitUpdater) {
  try {
    store = new Corestore(path.join(config.dir, "pear-runtime", "corestore"));
    swarm = new Hyperswarm();
    pear = new PearRuntime({ ...config, swarm, store });

    pear.updater.on("error", (err) => {
      emitJson({
        type: "updater-error",
        message: err && err.message ? err.message : String(err),
      });
    });

    swarm.on("connection", (connection) => store.replicate(connection));
    if (pear.updater && pear.updater.drive && pear.updater.drive.core) {
      swarm.join(pear.updater.drive.core.discoveryKey, {
        client: true,
        server: false,
      });
    }

    pear.updater.on("update-scheduled", (delayMs) => {
      emitJson({
        type: "update-scheduled",
        delayMs: Number.isFinite(delayMs) ? delayMs : 0,
      });
    });

    pear.updater.on("updating", () => {
      emitJson({ type: "updating" });
    });

    pear.updater.on("updating-progress", (progress) => {
      emitJson({ type: "updating-progress", progress });
    });

    pear.updater.on("updated", () => {
      emitJson({ type: "updated" });
    });
  } catch (err) {
    emitJson({
      type: "updater-error",
      message: err && err.message ? err.message : String(err),
    });
  }
}

// --- Lazy HyperDHT Client ---
let dht = null;
let dhtBootstrapKey = null;
let activeSocket = null;
let activeConnectTimer = null;
let activeConnId = 0;

function normalizeBootstrap(bootstrap) {
  if (!bootstrap || bootstrap === "public") return null;
  if (Array.isArray(bootstrap)) {
    const list = bootstrap.map((s) => String(s || "").trim()).filter(Boolean);
    return list.length ? list : null;
  }
  if (typeof bootstrap === "string") {
    const list = bootstrap
      .split(/[,\s]+/u)
      .map((s) => s.trim())
      .filter(Boolean);
    return list.length ? list : null;
  }
  return null;
}

async function ensureDht(bootstrap) {
  const normalized = normalizeBootstrap(bootstrap);
  const key = normalized ? normalized.join(",") : "public";
  if (dht && dhtBootstrapKey === key && !dht.destroyed) {
    await dht.ready();
    return dht;
  }
  if (dht) {
    const prev = dht;
    dht = null;
    dhtBootstrapKey = null;
    try {
      await prev.destroy({ force: true });
    } catch {
      // Ignore cleanup errors on old DHT instance.
    }
  }
  const node = normalized
    ? new DHT({ bootstrap: normalized, ephemeral: true, firewalled: false })
    : new DHT({ ephemeral: true });
  dht = node;
  dhtBootstrapKey = key;
  await node.ready();
  return node;
}

function clearConnectTimer() {
  if (activeConnectTimer) {
    clearTimeout(activeConnectTimer);
    activeConnectTimer = null;
  }
}

function closeActiveSocket(reason, silent) {
  activeConnId += 1;
  clearConnectTimer();
  const sock = activeSocket;
  activeSocket = null;
  if (sock) {
    try {
      sock.destroy();
    } catch {
      // Ignore socket teardown errors.
    }
  }
  if (!silent) {
    emitJson({
      type: "dht-state",
      state: "disconnected",
      reason: reason || "disconnected",
    });
  }
}

async function handleConnect(msg) {
  const dhtKey = typeof msg.dhtKey === "string" ? msg.dhtKey.trim().toLowerCase() : "";
  if (!HEX64.test(dhtKey)) {
    emitJson({
      type: "dht-state",
      state: "error",
      message: "Invalid 64-character hex HyperDHT public key",
    });
    return;
  }

  closeActiveSocket("reconnect", true);
  const connId = activeConnId;
  emitJson({ type: "dht-state", state: "connecting", dhtKey });

  let node;
  try {
    node = await ensureDht(msg.bootstrap);
  } catch (err) {
    if (connId !== activeConnId) return;
    emitJson({
      type: "dht-state",
      state: "error",
      message: `HyperDHT bootstrap failed: ${err && err.message ? err.message : String(err)}`,
    });
    return;
  }

  if (connId !== activeConnId) return;

  let socket;
  try {
    socket = node.connect(Buffer.from(dhtKey, "hex"));
  } catch (err) {
    if (connId !== activeConnId) return;
    emitJson({
      type: "dht-state",
      state: "error",
      message: `HyperDHT connect failed: ${err && err.message ? err.message : String(err)}`,
    });
    return;
  }

  activeSocket = socket;
  let opened = false;
  let bridgeReady = false;
  let terminated = false;

  function finishSocket(reason) {
    if (terminated) return;
    terminated = true;
    clearConnectTimer();
    if (activeSocket === socket) activeSocket = null;
    if (connId === activeConnId) {
      emitJson({
        type: "dht-state",
        state: "disconnected",
        dhtKey,
        reason: reason || (opened ? "closed" : "unreachable"),
      });
    }
  }

  activeConnectTimer = setTimeout(() => {
    if (connId !== activeConnId || bridgeReady || terminated) return;
    emitJson({
      type: "dht-state",
      state: "error",
      dhtKey,
      message: "HyperDHT connection timed out",
    });
    try {
      socket.destroy();
    } catch {
      // Ignore destroy errors.
    }
    finishSocket("timeout");
  }, CONNECT_TIMEOUT_MS);

  const decoder = createFrameDecoder((pkt) => {
    if (connId !== activeConnId || terminated) return;
    if (pkt.kind === KIND_BINARY) {
      if (!bridgeReady) {
        bridgeReady = true;
        clearConnectTimer();
        emitJson({ type: "dht-state", state: "connected", dhtKey, via: "dht" });
      }
      emitBinaryFrame(pkt.payload);
      return;
    }
    if (pkt.kind === KIND_JSON) {
      let parsed;
      try {
        parsed = JSON.parse(pkt.text);
      } catch {
        return;
      }
      if (parsed && parsed.type === "bridge-ready") {
        bridgeReady = true;
        clearConnectTimer();
        emitJson({ type: "dht-state", state: "connected", dhtKey, via: "dht" });
      }
      emitJson({ type: "dht-json", message: parsed });
    }
  });

  socket.on("open", () => {
    if (connId !== activeConnId || terminated) return;
    opened = true;
    emitJson({ type: "dht-state", state: "handshaking", dhtKey });
  });

  socket.on("data", (chunk) => {
    if (connId !== activeConnId || terminated) return;
    try {
      decoder.push(chunk);
    } catch (err) {
      emitJson({
        type: "dht-state",
        state: "error",
        dhtKey,
        message: `DHT frame decode error: ${err && err.message ? err.message : String(err)}`,
      });
      try {
        socket.destroy();
      } catch {
        // Ignore destroy errors.
      }
      finishSocket("decode-error");
    }
  });

  socket.on("error", (err) => {
    if (connId !== activeConnId || terminated) return;
    emitJson({
      type: "dht-state",
      state: "error",
      dhtKey,
      message: err && err.message ? err.message : String(err),
    });
    finishSocket("error");
  });

  socket.on("end", () => finishSocket("ended"));
  socket.on("close", () => finishSocket("closed"));

  // Send the hello handshake packet immediately (HyperDHT buffers until encrypted open).
  try {
    const HELLO_MODES = new Set(["solo", "coop", "deathmatch"]);
    const hello = {
      type: "hello",
      invite: typeof msg.invite === "string" ? msg.invite : "",
      scale: typeof msg.scale === "string" ? msg.scale : "2",
      strategy: typeof msg.strategy === "string" ? msg.strategy : "split",
      ...(typeof msg.mode === "string" && HELLO_MODES.has(msg.mode) ? { mode: msg.mode } : {}),
    };
    socket.write(encodeJsonPacket(hello));
  } catch (err) {
    emitJson({
      type: "dht-state",
      state: "error",
      dhtKey,
      message: `Failed to send hello handshake: ${err && err.message ? err.message : String(err)}`,
    });
    try {
      socket.destroy();
    } catch {
      // Ignore destroy errors.
    }
    finishSocket("write-error");
  }
}

function handleSendJson(msg) {
  if (!activeSocket || activeSocket.destroyed) return;
  if (!msg || typeof msg.message !== "object" || msg.message === null) return;
  try {
    activeSocket.write(encodeJsonPacket(msg.message));
  } catch {
    // Socket closed mid-write.
  }
}

async function handleApplyUpdate() {
  if (!pear) {
    emitJson({ type: "update-failed", message: "OTA updater is not enabled" });
    return;
  }
  if (applyingUpdate) return;
  applyingUpdate = true;
  try {
    await pear.ready();
    await pear.updater.applyUpdate();
    emitJson({ type: "update-applied" });
  } catch (err) {
    applyingUpdate = false;
    emitJson({
      type: "update-failed",
      message: err && err.message ? err.message : "Failed to apply OTA update",
    });
  }
}

pipe.on("data", (raw) => {
  if (!raw || raw.byteLength < 1) return;
  const tag = raw[0];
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
    case "connect":
      void handleConnect(msg);
      break;
    case "disconnect":
      closeActiveSocket("user", false);
      break;
    case "send-json":
      handleSendJson(msg);
      break;
    case "apply-update":
      void handleApplyUpdate();
      break;
    default:
      break;
  }
});

goodbye(async () => {
  closeActiveSocket("shutdown", true);
  if (dht) {
    try {
      await dht.destroy({ force: true });
    } catch {
      // Ignore DHT shutdown error.
    }
    dht = null;
  }
  if (swarm) {
    try {
      await swarm.destroy();
    } catch {
      // Ignore Hyperswarm shutdown error.
    }
  }
  if (pear) {
    try {
      await pear.close();
    } catch {
      // Ignore PearRuntime shutdown error.
    }
  }
  if (store) {
    try {
      await store.close();
    } catch {
      // Ignore Corestore shutdown error.
    }
  }
});

emitJson({
  type: "ready",
  version: config.version,
  upgrade: config.upgrade,
  updatesEnabled: Boolean(pear),
});
