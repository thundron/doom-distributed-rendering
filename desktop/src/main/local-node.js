"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { performance } = require("node:perf_hooks");
const {
  KEY,
  PALETTE_BYTES,
  SCALE_KEYS,
  clampLook,
  command,
  encodeFrameV2,
  palettesEqual,
  validLook,
} = require("./protocol.cjs");

const TIC_MS = 1000 / 35;
const STARTUP_TIMEOUT_MS = 10_000;
const SIGTERM_GRACE_MS = 400;
const SIGKILL_GRACE_MS = 2_000;
const MAX_ENGINE_IN_FLIGHT = 4;
const MAX_CLIENT_UNACKED = 2;
const CLIENT_ACK_TIMEOUT_MS = 150;
const HUD_INTERVAL_MS = 250;
const MAX_SEQ = 0x7fffffff;
const MAX_READY_LINE = 6;
const MAX_FRAME_LINE = 17;
const MAX_STDERR_BYTES = 4096;

const SCALE_SPECS = Object.freeze({
  "1": Object.freeze({ scale: "1", width: 320, height: 200, pixels: 320 * 200 }),
  "2x1": Object.freeze({ scale: "2x1", width: 160, height: 200, pixels: 160 * 200 }),
  "2": Object.freeze({ scale: "2", width: 160, height: 100, pixels: 160 * 100 }),
});

function isRegularFile(filePath) {
  if (!filePath) return false;
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function resolveLocalEnginePaths({
  isPackaged = false,
  resourcesPath = process.resourcesPath,
  platform = process.platform,
  arch = process.arch,
  repoRoot = null,
  desktopRoot = null,
  env = process.env,
} = {}) {
  const defaultDesktopRoot = path.resolve(__dirname, "../..");
  const effectiveRepoRoot = repoRoot ? path.resolve(repoRoot) : path.resolve(defaultDesktopRoot, "..");
  const effectiveDesktopRoot = desktopRoot
    ? path.resolve(desktopRoot)
    : repoRoot
      ? path.join(effectiveRepoRoot, "desktop")
      : defaultDesktopRoot;

  const envEngine =
    env && typeof env.DOOM_ENGINE === "string" && env.DOOM_ENGINE.trim()
      ? path.resolve(env.DOOM_ENGINE.trim())
      : null;
  const envWad =
    env && typeof env.DOOM_WAD === "string" && env.DOOM_WAD.trim()
      ? path.resolve(env.DOOM_WAD.trim())
      : null;

  const hostDir = `${platform}-${arch}`;
  const binNames = platform === "win32" ? ["doom-worker.exe", "doom-worker"] : ["doom-worker"];

  function pickBinary(dir) {
    for (const name of binNames) {
      const candidate = path.join(dir, name);
      if (isRegularFile(candidate)) return candidate;
    }
    return path.join(dir, binNames[0]);
  }

  let binary = envEngine;
  let wad = envWad;

  if (isPackaged) {
    const enginesDir = resourcesPath ? path.join(resourcesPath, "engines") : null;
    if (!binary) {
      binary = enginesDir ? pickBinary(path.join(enginesDir, hostDir)) : null;
    }
    if (!wad) {
      wad = enginesDir ? path.join(enginesDir, "freedoom1.wad") : null;
    }
  } else {
    const desktopEnginesDir = path.join(effectiveDesktopRoot, "build", "engines");
    const desktopBinDir = path.join(desktopEnginesDir, hostDir);
    const desktopWad = path.join(desktopEnginesDir, "freedoom1.wad");
    const repoBuildDir = path.join(effectiveRepoRoot, "build");
    const repoWad = path.join(repoBuildDir, "freedoom1.wad");

    if (!binary) {
      const stagedBin = pickBinary(desktopBinDir);
      const fallbackBin = pickBinary(repoBuildDir);
      binary = isRegularFile(stagedBin) ? stagedBin : fallbackBin;
    }
    if (!wad) {
      wad = isRegularFile(desktopWad) ? desktopWad : repoWad;
    }
  }

  if (!binary || !isRegularFile(binary)) {
    return {
      binary,
      wad,
      available: false,
      reason: `Local Doom engine binary not found (${binary || "no resourcesPath"})`,
    };
  }
  if (!wad || !isRegularFile(wad)) {
    return {
      binary,
      wad,
      available: false,
      reason: `Freedoom WAD not found (${wad || "no resourcesPath"})`,
    };
  }

  return {
    binary,
    wad,
    available: true,
    reason: null,
  };
}

function generateAdhocKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const pubDer = publicKey.export({ type: "spki", format: "der" });
  const nodeKey = pubDer.subarray(-32).toString("hex");
  const nodeId = `local-${nodeKey.slice(0, 8)}`;
  return { publicKey, privateKey, nodeKey, nodeId };
}

function normalizeScale(scale) {
  const key = scale === undefined || scale === null ? "2" : String(scale);
  if (!Object.prototype.hasOwnProperty.call(SCALE_SPECS, key)) {
    throw new RangeError(`Unsupported local Doom scale "${scale}" (expected ${SCALE_KEYS.join(", ")})`);
  }
  return SCALE_SPECS[key];
}

function attachEngineParser(stream, pixelCount, { onReady, onFrame, onError }) {
  const bodySize = PALETTE_BYTES + pixelCount;
  let phase = "ready";
  let lineBuf = Buffer.allocUnsafe(MAX_READY_LINE);
  let lineUsed = 0;
  let lineLimit = MAX_READY_LINE;
  let bodyBuf = null;
  let bodyUsed = 0;
  let currentSeq = 0;
  let failed = false;

  function fail(err) {
    if (failed) return;
    failed = true;
    stream.off("data", onData);
    onError(err);
  }

  function expectLine(nextPhase, limit) {
    phase = nextPhase;
    lineBuf = Buffer.allocUnsafe(limit);
    lineUsed = 0;
    lineLimit = limit;
  }

  function onData(chunk) {
    if (failed || stream.destroyed) return;
    let offset = 0;
    try {
      while (offset < chunk.length && !failed && !stream.destroyed) {
        if (phase === "ready" || phase === "frame-header") {
          const remaining = lineLimit - lineUsed;
          const avail = Math.min(remaining, chunk.length - offset);
          const nlIdx = chunk.subarray(offset, offset + avail).indexOf(0x0a);
          const complete = nlIdx !== -1;
          const take = complete ? nlIdx + 1 : avail;
          if (!complete && take === remaining) {
            throw new Error("Engine protocol line too long");
          }
          chunk.copy(lineBuf, lineUsed, offset, offset + take);
          offset += take;
          lineUsed += take;

          if (complete) {
            const text = lineBuf.subarray(0, lineUsed).toString("latin1");
            if (phase === "ready") {
              if (text !== "READY\n") {
                throw new Error(`Invalid engine READY line: ${JSON.stringify(text)}`);
              }
              expectLine("frame-header", MAX_FRAME_LINE);
              onReady();
            } else {
              const match = /^FRAME ([1-9][0-9]{0,9})\n$/.exec(text);
              const seq = match ? Number(match[1]) : 0;
              if (!seq || seq > MAX_SEQ) {
                throw new Error(`Invalid engine FRAME line: ${JSON.stringify(text)}`);
              }
              currentSeq = seq;
              phase = "frame-body";
              bodyBuf = Buffer.allocUnsafe(bodySize);
              bodyUsed = 0;
            }
          }
        } else {
          const take = Math.min(bodySize - bodyUsed, chunk.length - offset);
          chunk.copy(bodyBuf, bodyUsed, offset, offset + take);
          offset += take;
          bodyUsed += take;

          if (bodyUsed === bodySize) {
            const completedBuf = bodyBuf;
            const completedSeq = currentSeq;
            bodyBuf = null;
            bodyUsed = 0;
            expectLine("frame-header", MAX_FRAME_LINE);
            onFrame({
              seq: completedSeq,
              palette: completedBuf.subarray(0, PALETTE_BYTES),
              indices: completedBuf.subarray(PALETTE_BYTES),
            });
          }
        }
      }
    } catch (err) {
      fail(err);
    }
  }

  stream.on("data", onData);
  return () => {
    failed = true;
    stream.off("data", onData);
  };
}

function waitForExit(child, timeoutMs) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve(true);
      return;
    }
    let settled = false;
    const onExit = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.off("exit", onExit);
      resolve(false);
    }, timeoutMs);
    timer.unref();
    child.once("exit", onExit);
  });
}

async function terminateChild(child) {
  if (!child) return;
  try {
    if (child.stdin && !child.stdin.destroyed) child.stdin.destroy();
  } catch {
    // Ignore stdin destroy error.
  }
  try {
    if (child.stdout && !child.stdout.destroyed) child.stdout.destroy();
  } catch {
    // Ignore stdout destroy error.
  }
  try {
    if (child.stderr && !child.stderr.destroyed) child.stderr.destroy();
  } catch {
    // Ignore stderr destroy error.
  }
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) {
    return;
  }
  try {
    child.kill("SIGTERM");
  } catch {
    return;
  }
  const exitedCleanly = await waitForExit(child, SIGTERM_GRACE_MS);
  if (exitedCleanly) return;
  try {
    child.kill("SIGKILL");
  } catch {
    return;
  }
  await waitForExit(child, SIGKILL_GRACE_MS);
}

function createLocalNodeController({
  app = null,
  onFrame = () => {},
  onJson = () => {},
  onState = () => {},
  onError = () => {},
  resourcesPath = undefined,
  platform = process.platform,
  arch = process.arch,
  repoRoot = null,
  desktopRoot = null,
  env = process.env,
} = {}) {
  let sessionGen = 0;
  let running = false;
  let starting = false;
  let currentScale = "2";
  let keyPair = null;
  let nodeKey = null;
  let nodeId = null;

  let activeChild = null;
  let detachParser = null;
  let ticTimer = null;
  let ackTimer = null;
  let hudTimer = null;
  let lastHudAt = 0;

  let keys = 0;
  let tapped = 0;
  let pendingLook = 0;

  let issued = 0;
  let completed = 0;
  let pendingSteps = [];
  let seqBase = 0;
  let lastWireSeq = 0;
  let lastAckedSeq = 0;
  let unackedFrames = 0;
  let waiting = null;
  let lastPalette = null;
  let paintedCount = 0;
  let meanRenderMs = null;
  let fpsWindow = [];

  function resolvePaths() {
    return resolveLocalEnginePaths({
      isPackaged: Boolean(app && app.isPackaged),
      resourcesPath: resourcesPath !== undefined ? resourcesPath : process.resourcesPath,
      platform,
      arch,
      repoRoot,
      desktopRoot,
      env,
    });
  }

  function clearTimers() {
    if (ticTimer) {
      clearInterval(ticTimer);
      ticTimer = null;
    }
    if (ackTimer) {
      clearTimeout(ackTimer);
      ackTimer = null;
    }
    if (hudTimer) {
      clearTimeout(hudTimer);
      hudTimer = null;
    }
  }

  function buildSwarmPayload() {
    return {
      type: "swarm",
      layerId: "local-adhoc",
      activeUsers: 1,
      via: "local",
      scale: currentScale,
      strategy: "full",
      workers: nodeId
        ? [
            {
              id: nodeId,
              key: nodeKey ? nodeKey.slice(0, 12) : "",
              layerId: "local-adhoc",
              via: "local",
              slots: 1,
              activeSlots: 1,
              maxSlots: 1,
              meanRenderMs: meanRenderMs === null ? 0 : meanRenderMs,
              painted: paintedCount,
            },
          ]
        : [],
    };
  }

  function emitHud(force = false) {
    if (!running || !nodeId) return;
    const now = Date.now();
    if (force) {
      if (hudTimer) {
        clearTimeout(hudTimer);
        hudTimer = null;
      }
      lastHudAt = now;
      onJson(buildSwarmPayload());
      return;
    }
    if (hudTimer) return;
    const wait = lastHudAt + HUD_INTERVAL_MS - now;
    if (wait <= 0) {
      lastHudAt = now;
      onJson(buildSwarmPayload());
    } else {
      hudTimer = setTimeout(() => {
        hudTimer = null;
        if (!running || !nodeId) return;
        lastHudAt = Date.now();
        onJson(buildSwarmPayload());
      }, wait);
      hudTimer.unref();
    }
  }

  function pump(gen) {
    if (gen !== sessionGen || !running || !waiting) return;
    if (unackedFrames >= MAX_CLIENT_UNACKED) return;

    const item = waiting;
    waiting = null;

    const scaleSpec = SCALE_SPECS[currentScale];
    const wireSeq = seqBase + item.frame.seq;
    if (wireSeq <= lastWireSeq) return;

    const includePalette = !lastPalette || !palettesEqual(item.frame.palette, lastPalette);
    const bytes = encodeFrameV2(
      {
        seq: wireSeq,
        palette: item.frame.palette,
        indices: item.frame.indices,
        width: scaleSpec.width,
        height: scaleSpec.height,
        source: "local",
      },
      {
        expectedSeq: wireSeq,
        width: scaleSpec.width,
        height: scaleSpec.height,
        yawDelta: item.turn,
        elapsedMs: item.elapsedMs,
        serverFps: fpsWindow.length,
        includePalette,
      },
    );
    if (includePalette) {
      lastPalette = new Uint8Array(item.frame.palette);
    }

    lastWireSeq = wireSeq;
    unackedFrames += 1;
    onFrame(bytes);

    if (ackTimer) clearTimeout(ackTimer);
    ackTimer = setTimeout(() => {
      ackTimer = null;
      if (gen !== sessionGen || !running) return;
      unackedFrames = Math.max(0, unackedFrames - 1);
      pump(gen);
    }, CLIENT_ACK_TIMEOUT_MS);
    ackTimer.unref();
  }

  function sendNextStep(gen) {
    if (gen !== sessionGen || !running || !activeChild || !activeChild.stdin || activeChild.stdin.destroyed) {
      return;
    }
    if (issued - completed >= MAX_ENGINE_IN_FLIGHT) {
      return;
    }
    const engineSeq = ++issued;
    const dx = clampLook(Math.trunc(pendingLook));
    pendingLook = 0;
    const cmd = command(engineSeq, keys | tapped, dx);
    cmd.turn = Math.max(-32768, Math.min(32767, cmd.turn));
    tapped = 0;

    pendingSteps.push({
      seq: engineSeq,
      sentAt: performance.now(),
      turn: cmd.turn,
    });

    try {
      activeChild.stdin.write(`STEP ${cmd.seq} ${cmd.forward} ${cmd.side} ${cmd.turn} ${cmd.buttons}\n`);
    } catch {
      // Stdin error listener handles teardown cleanly.
    }
  }

  async function detachActiveProcess() {
    clearTimers();
    if (detachParser) {
      detachParser();
      detachParser = null;
    }
    const child = activeChild;
    activeChild = null;
    issued = 0;
    completed = 0;
    pendingSteps = [];
    waiting = null;
    unackedFrames = 0;
    await terminateChild(child);
  }

  function handleRuntimeFailure(gen, err) {
    if (gen !== sessionGen) return;
    sessionGen += 1;
    running = false;
    starting = false;
    clearTimers();
    if (detachParser) {
      detachParser();
      detachParser = null;
    }
    const child = activeChild;
    activeChild = null;
    void terminateChild(child);
    const error = err instanceof Error ? err : new Error(String(err || "Local Doom node error"));
    onError(error);
    onState({
      running: false,
      state: "error",
      error: error.message,
      nodeId,
      nodeKey,
      scale: currentScale,
      via: "local",
    });
  }

  async function spawnAndRun({ gen, scaleSpec, paths }) {
    const args = [
      "--wad",
      path.resolve(paths.wad),
      "--tile",
      "full",
      ...(scaleSpec.scale !== "1" ? ["--scale", scaleSpec.scale] : []),
    ];

    let stderrBuf = "";
    const child = spawn(path.resolve(paths.binary), args, {
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    activeChild = child;

    if (child.stderr) {
      child.stderr.on("data", (chunk) => {
        stderrBuf += chunk.toString("utf8");
        if (stderrBuf.length > MAX_STDERR_BYTES) {
          stderrBuf = stderrBuf.slice(-MAX_STDERR_BYTES);
        }
      });
    }

    return new Promise((resolve, reject) => {
      let readySettled = false;
      const startupTimer = setTimeout(() => {
        if (readySettled) return;
        readySettled = true;
        const err = new Error("Timed out waiting for local doom-worker READY");
        void terminateChild(child);
        reject(err);
      }, STARTUP_TIMEOUT_MS);
      startupTimer.unref();

      function failStartupOrRuntime(err) {
        if (!readySettled) {
          readySettled = true;
          clearTimeout(startupTimer);
          void terminateChild(child);
          reject(err);
          return;
        }
        handleRuntimeFailure(gen, err);
      }

      child.once("error", (err) => {
        failStartupOrRuntime(new Error(`Failed to spawn local doom-worker: ${err.message}`));
      });

      child.once("exit", (code, sig) => {
        if (gen !== sessionGen) {
          if (!readySettled) {
            readySettled = true;
            clearTimeout(startupTimer);
            reject(new Error("Local Doom node startup cancelled"));
          }
          return;
        }
        const detail = stderrBuf.trim() ? `: ${stderrBuf.trim().slice(-240)}` : "";
        failStartupOrRuntime(new Error(`Local doom-worker exited (${sig ?? code})${detail}`));
      });

      if (child.stdin) {
        child.stdin.on("error", (err) => {
          if (gen !== sessionGen) return;
          failStartupOrRuntime(new Error(`Local doom-worker stdin error: ${err.message}`));
        });
      }

      if (child.stdout) {
        child.stdout.on("error", (err) => {
          if (gen !== sessionGen) return;
          failStartupOrRuntime(new Error(`Local doom-worker stdout error: ${err.message}`));
        });
        child.stdout.on("end", () => {
          if (gen !== sessionGen) return;
          failStartupOrRuntime(new Error("Local doom-worker stdout closed unexpectedly"));
        });
      }

      detachParser = attachEngineParser(child.stdout, scaleSpec.pixels, {
        onReady: () => {
          if (readySettled) return;
          readySettled = true;
          clearTimeout(startupTimer);
          if (gen !== sessionGen) {
            void terminateChild(child);
            reject(new Error("Local Doom node startup cancelled"));
            return;
          }
          starting = false;
          running = true;
          currentScale = scaleSpec.scale;
          lastPalette = null;
          unackedFrames = 0;
          waiting = null;

          const statePayload = {
            running: true,
            state: "connected",
            nodeId,
            nodeKey,
            scale: currentScale,
            width: scaleSpec.width,
            height: scaleSpec.height,
            via: "local",
          };
          onState(statePayload);
          emitHud(true);

          // Kick first tic immediately, then maintain a steady 35 Hz Doom command loop.
          sendNextStep(gen);
          ticTimer = setInterval(() => {
            sendNextStep(gen);
          }, TIC_MS);
          ticTimer.unref();

          resolve({ ok: true, ...statePayload });
        },
        onFrame: (frame) => {
          if (gen !== sessionGen || !running) return;
          completed += 1;
          let step = pendingSteps.shift();
          while (step && step.seq < frame.seq) {
            step = pendingSteps.shift();
          }
          const elapsedMs = step ? Math.max(0, performance.now() - step.sentAt) : 0;
          const turn = step ? step.turn : 0;
          meanRenderMs = meanRenderMs === null ? elapsedMs : meanRenderMs * 0.8 + elapsedMs * 0.2;

          const now = Date.now();
          fpsWindow.push(now);
          while (fpsWindow.length && now - fpsWindow[0] > 1000) {
            fpsWindow.shift();
          }

          waiting = { frame, elapsedMs, turn };
          pump(gen);
          emitHud(false);
        },
        onError: (err) => {
          failStartupOrRuntime(err);
        },
      });
    });
  }

  async function start({ scale = "2" } = {}) {
    const scaleSpec = normalizeScale(scale);
    const paths = resolvePaths();
    if (!paths.available) {
      const err = new Error(paths.reason);
      onError(err);
      onState({ running: false, state: "error", error: paths.reason, via: "local" });
      throw err;
    }

    const gen = ++sessionGen;
    running = false;
    starting = true;
    await detachActiveProcess();
    if (gen !== sessionGen) {
      throw new Error("Local Doom node start superseded");
    }

    // Fresh ad-hoc Ed25519 identity for every local node launch.
    keyPair = generateAdhocKeyPair();
    nodeKey = keyPair.nodeKey;
    nodeId = keyPair.nodeId;
    currentScale = scaleSpec.scale;

    keys = 0;
    tapped = 0;
    pendingLook = 0;
    seqBase = 0;
    lastWireSeq = 0;
    lastAckedSeq = 0;
    paintedCount = 0;
    meanRenderMs = null;
    fpsWindow = [];
    lastPalette = null;
    lastHudAt = 0;

    onState({
      running: false,
      state: "starting",
      nodeId,
      nodeKey,
      scale: currentScale,
      width: scaleSpec.width,
      height: scaleSpec.height,
      via: "local",
    });

    try {
      return await spawnAndRun({ gen, scaleSpec, paths });
    } catch (err) {
      if (gen === sessionGen) {
        starting = false;
        running = false;
        const error = err instanceof Error ? err : new Error(String(err));
        onError(error);
        onState({
          running: false,
          state: "error",
          error: error.message,
          nodeId,
          nodeKey,
          scale: currentScale,
          via: "local",
        });
      }
      throw err;
    }
  }

  async function restartForScale(nextScale) {
    const scaleSpec = normalizeScale(nextScale);
    const paths = resolvePaths();
    if (!paths.available) {
      throw new Error(paths.reason);
    }

    const gen = ++sessionGen;
    running = false;
    starting = true;
    // Keep wire seq strictly monotonic across live scale switches while preserving nodeKey.
    seqBase = lastWireSeq;
    currentScale = scaleSpec.scale;
    await detachActiveProcess();
    if (gen !== sessionGen) return;

    await spawnAndRun({ gen, scaleSpec, paths });
  }

  function sendJson(msg) {
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return false;

    switch (msg.type) {
      case "input": {
        if (!Number.isInteger(msg.keys) || msg.keys < 0 || msg.keys > 255) return false;
        tapped |= msg.keys & ~keys & (KEY.fire | KEY.use);
        keys = msg.keys;
        return true;
      }
      case "look": {
        if (!validLook(msg.dx)) return false;
        pendingLook = clampLook(pendingLook + msg.dx);
        return true;
      }
      case "release": {
        keys = 0;
        tapped = 0;
        pendingLook = 0;
        return true;
      }
      case "ping": {
        if (typeof msg.t !== "number" || !Number.isFinite(msg.t)) return false;
        try {
          onJson({ type: "pong", t: msg.t });
        } catch {
          // Ignore callback errors.
        }
        return true;
      }
      case "painted": {
        if (!running) return false;
        const seq = Number.isInteger(msg.seq) ? msg.seq : lastWireSeq;
        if (seq > lastAckedSeq) {
          lastAckedSeq = seq;
          paintedCount += 1;
        }
        unackedFrames = Math.max(0, lastWireSeq - lastAckedSeq);
        if (unackedFrames < MAX_CLIENT_UNACKED && ackTimer) {
          clearTimeout(ackTimer);
          ackTimer = null;
        }
        pump(sessionGen);
        emitHud(false);
        return true;
      }
      case "config": {
        if (msg.scale !== undefined) {
          if (typeof msg.scale !== "string" || !SCALE_KEYS.includes(msg.scale)) return false;
          if ((running || starting) && msg.scale !== currentScale) {
            void restartForScale(msg.scale).catch((err) => {
              handleRuntimeFailure(sessionGen, err);
            });
          } else {
            currentScale = msg.scale;
          }
        }
        return true;
      }
      default:
        return false;
    }
  }

  async function stop() {
    const wasActive = running || starting || Boolean(activeChild);
    sessionGen += 1;
    running = false;
    starting = false;
    keys = 0;
    tapped = 0;
    pendingLook = 0;
    seqBase = 0;
    lastWireSeq = 0;
    lastAckedSeq = 0;
    paintedCount = 0;
    meanRenderMs = null;
    fpsWindow = [];
    lastPalette = null;
    keyPair = null;
    nodeKey = null;
    nodeId = null;

    await detachActiveProcess();

    if (wasActive) {
      onState({ running: false, state: "stopped" });
    }
    return { ok: true };
  }

  function getStatus() {
    const paths = resolvePaths();
    const spec = SCALE_SPECS[currentScale] || SCALE_SPECS["2"];
    return {
      available: paths.available,
      reason: paths.reason,
      binary: paths.binary,
      wad: paths.wad,
      running,
      nodeId,
      nodeKey,
      scale: currentScale,
      width: spec.width,
      height: spec.height,
    };
  }

  return {
    start,
    sendJson,
    stop,
    getStatus,
  };
}

module.exports = {
  SCALE_SPECS,
  TIC_MS,
  createLocalNodeController,
  generateAdhocKeyPair,
  resolveLocalEnginePaths,
};
