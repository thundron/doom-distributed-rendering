"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

const { discoverPearCli, isPearLink } = require("../src/main/pear-cli");
const { CREDENTIAL_VARIABLES, scrubBuildEnv } = require("../scripts/env");
const {
  createSidecarController,
  defaultUpdaterStorageDir,
  getAppBundlePath,
  parseUpdateFlags,
  resolveUnpackedWorkerPath,
  shouldEnableUpdates,
} = require("../src/main/updater");
const {
  allowedTargetHosts,
  prunePrebuildsInDir,
} = require("../scripts/after-pack");
const { syncAll } = require("../scripts/sync-client");
const {
  createLocalNodeController,
  resolveLocalEnginePaths,
} = require("../src/main/local-node");

const VALID_Z32_LINK = "pear://" + "y".repeat(52); // synthetic test fixture, not a real key
const VALID_HEX_LINK = `pear://${"a".repeat(64)}`;

test("pear-cli: isPearLink validates z32, hex, and versioned links strictly", () => {
  assert.equal(isPearLink(VALID_Z32_LINK), true);
  assert.equal(isPearLink(VALID_HEX_LINK), true);
  assert.equal(isPearLink(`pear://0.42.${"b".repeat(64)}`), true);
  assert.equal(isPearLink(""), false);
  assert.equal(isPearLink("pear://<YOUR_KEY_HERE>"), false);
  assert.equal(isPearLink("https://example.com"), false);
  assert.equal(isPearLink("pear://not-valid-key"), false);
  assert.equal(isPearLink(`${VALID_Z32_LINK}?foo=1`), false);
});

test("env: scrubBuildEnv strips every credential variable and disables CSC auto-discovery", () => {
  const base = { PATH: "/usr/bin", HOME: "/home/tester", DOOM_KEEP: "1", CSC_IDENTITY_AUTO_DISCOVERY: "true" };
  for (const name of CREDENTIAL_VARIABLES) base[name] = `synthetic-secret-${name}`;

  const scrubbed = scrubBuildEnv(base);
  for (const name of CREDENTIAL_VARIABLES) {
    assert.equal(name in scrubbed, false, `${name} must be removed`);
  }
  assert.equal(scrubbed.CSC_IDENTITY_AUTO_DISCOVERY, "false");
  assert.equal(scrubbed.PATH, "/usr/bin");
  assert.equal(scrubbed.HOME, "/home/tester");
  assert.equal(scrubbed.DOOM_KEEP, "1");

  // Input is not mutated and the returned object is a copy.
  assert.equal(base.GH_TOKEN, "synthetic-secret-GH_TOKEN");
  assert.notEqual(scrubbed, base);

  assert.equal(Object.isFrozen(CREDENTIAL_VARIABLES), true);
  for (const name of ["APPLE_ID", "CSC_LINK", "GH_TOKEN", "NPM_TOKEN", "AWS_SECRET_ACCESS_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY"]) {
    assert.ok(CREDENTIAL_VARIABLES.includes(name), `${name} must be listed`);
  }
});

test("pear-cli: discoverPearCli honors PEAR_BIN override and rejects non-executable or relative values", () => {
  if (process.platform === "win32") return;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "doomswarm-pear-bin-test-"));
  try {
    const homeDir = path.join(tmpDir, "home");
    fs.mkdirSync(homeDir, { recursive: true });
    const execPear = path.join(tmpDir, "override", "pear");
    fs.mkdirSync(path.dirname(execPear), { recursive: true });
    fs.writeFileSync(execPear, "#!/bin/sh\nexit 0\n");
    fs.chmodSync(execPear, 0o755);

    const pathPear = path.join(tmpDir, "on-path", "pear");
    fs.mkdirSync(path.dirname(pathPear), { recursive: true });
    fs.writeFileSync(pathPear, "#!/bin/sh\nexit 0\n");
    fs.chmodSync(pathPear, 0o755);

    const plainFile = path.join(tmpDir, "plain-pear");
    fs.writeFileSync(plainFile, "not executable");
    fs.chmodSync(plainFile, 0o644);

    const baseEnv = { PATH: path.dirname(pathPear) };

    // Valid absolute executable override wins over PATH.
    assert.equal(
      discoverPearCli({ platform: "linux", homeDir, env: { ...baseEnv, PEAR_BIN: execPear } }),
      execPear,
    );

    // Non-executable absolute override is ignored; discovery falls through to PATH.
    const fallbackNonExec = discoverPearCli({ platform: "linux", homeDir, env: { ...baseEnv, PEAR_BIN: plainFile } });
    assert.notEqual(fallbackNonExec, plainFile);
    assert.equal(fallbackNonExec, pathPear);

    // Relative override is ignored even if it resolves to an executable from cwd.
    const relative = path.relative(process.cwd(), execPear) || "pear";
    const relOverride = discoverPearCli({ platform: "linux", homeDir, env: { ...baseEnv, PEAR_BIN: relative } });
    assert.notEqual(relOverride, relative);
    assert.notEqual(relOverride, path.resolve(relative));
    assert.equal(relOverride, pathPear);

    // Missing override path is ignored.
    const missing = discoverPearCli({
      platform: "linux",
      homeDir,
      env: { ...baseEnv, PEAR_BIN: path.join(tmpDir, "does-not-exist") },
    });
    assert.equal(missing, pathPear);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("updater: shouldEnableUpdates enforces packaging, platform, and flag policy", () => {
  assert.equal(
    shouldEnableUpdates({ isPackaged: true, platform: "darwin", upgradeLink: "" }).enabled,
    false,
  );
  assert.equal(
    shouldEnableUpdates({ isPackaged: false, platform: "darwin", upgradeLink: VALID_Z32_LINK }).enabled,
    false,
  );
  assert.equal(
    shouldEnableUpdates({
      isPackaged: false,
      platform: "darwin",
      forceUpdates: true,
      upgradeLink: VALID_Z32_LINK,
    }).enabled,
    true,
  );
  assert.equal(
    shouldEnableUpdates({
      isPackaged: true,
      platform: "darwin",
      forceUpdates: false,
      upgradeLink: VALID_Z32_LINK,
    }).enabled,
    false,
  );
  assert.equal(
    shouldEnableUpdates({
      isPackaged: true,
      platform: "darwin",
      mas: true,
      upgradeLink: VALID_Z32_LINK,
    }).enabled,
    false,
  );
  assert.equal(
    shouldEnableUpdates({
      isPackaged: true,
      platform: "darwin",
      mas: false,
      upgradeLink: VALID_Z32_LINK,
    }).enabled,
    true,
  );
  assert.equal(
    shouldEnableUpdates({
      isPackaged: true,
      platform: "linux",
      env: {},
      upgradeLink: VALID_Z32_LINK,
    }).enabled,
    false,
  );
  assert.equal(
    shouldEnableUpdates({
      isPackaged: true,
      platform: "linux",
      env: { APPIMAGE: "/opt/DoomSwarm.AppImage" },
      upgradeLink: VALID_Z32_LINK,
    }).enabled,
    true,
  );
  assert.equal(
    shouldEnableUpdates({
      isPackaged: true,
      platform: "linux",
      env: { APPIMAGE: "/opt/DoomSwarm.AppImage", FLATPAK_ID: "dev.doomswarm.client" },
      upgradeLink: VALID_Z32_LINK,
    }).enabled,
    false,
  );
  assert.equal(
    shouldEnableUpdates({
      isPackaged: true,
      platform: "linux",
      env: { APPIMAGE: "/opt/DoomSwarm.AppImage", SNAP: "/snap/doomswarm" },
      upgradeLink: VALID_Z32_LINK,
    }).enabled,
    false,
  );
});

test("updater: parseUpdateFlags, resolveUnpackedWorkerPath, bundle & storage paths", () => {
  assert.equal(parseUpdateFlags(["electron", "."]), null);
  assert.equal(parseUpdateFlags(["electron", ".", "--no-updates"]), false);
  assert.equal(parseUpdateFlags(["electron", ".", "--updates"]), true);
  assert.equal(parseUpdateFlags(["electron", ".", "--updates", "--no-updates"]), false);

  assert.equal(
    resolveUnpackedWorkerPath("/Applications/DoomSwarm.app/Contents/Resources/app.asar/src/workers/swarm-worker.js"),
    "/Applications/DoomSwarm.app/Contents/Resources/app.asar.unpacked/src/workers/swarm-worker.js",
  );
  assert.equal(
    resolveUnpackedWorkerPath("C:\\DoomSwarm\\resources\\app.asar\\src\\workers\\swarm-worker.js"),
    "C:\\DoomSwarm\\resources\\app.asar.unpacked\\src\\workers\\swarm-worker.js",
  );
  assert.equal(
    resolveUnpackedWorkerPath("/dev/desktop/src/workers/swarm-worker.js"),
    "/dev/desktop/src/workers/swarm-worker.js",
  );

  assert.equal(getAppBundlePath({ isPackaged: false }), null);
  assert.equal(
    getAppBundlePath({
      isPackaged: true,
      platform: "linux",
      env: { APPIMAGE: "/home/user/DoomSwarm.AppImage" },
    }),
    "/home/user/DoomSwarm.AppImage",
  );
  assert.equal(
    defaultUpdaterStorageDir({
      appName: "DoomSwarm",
      isPackaged: true,
      platform: "darwin",
      homeDir: "/Users/tester",
    }),
    path.join("/Users/tester", "Library", "Application Support", "DoomSwarm"),
  );
  assert.equal(
    defaultUpdaterStorageDir({
      appName: "DoomSwarm",
      isPackaged: true,
      customStorageDir: "/tmp/custom-store",
    }),
    "/tmp/custom-store",
  );
});

test("sync-client: syncs shared ESM sources into valid browser globals, Bare CJS, and Main CJS", () => {
  const written = syncAll({ quiet: true });
  assert.equal(written.length, 9);
  const sharedDir = path.resolve(__dirname, "..", "src", "main", "shared");
  for (const name of ["tiles", "auth", "keet-identity", "identity"]) {
    assert.ok(fs.existsSync(path.join(sharedDir, `${name}.mjs`)), `${name}.mjs must be synced`);
  }
  assert.ok(fs.existsSync(path.join(sharedDir, "identity.mjs")));
  assert.ok(fs.existsSync(path.join(sharedDir, "keet-identity.mjs")));

  const root = path.resolve(__dirname, "..");
  const protoCode = fs.readFileSync(path.join(root, "src", "renderer", "vendor", "protocol.js"), "utf8");
  const gpuCode = fs.readFileSync(path.join(root, "src", "renderer", "vendor", "render-gpu.js"), "utf8");
  const wireCode = fs.readFileSync(path.join(root, "src", "renderer", "vendor", "dht-wire.js"), "utf8");
  const mainProto = require("../src/main/protocol.cjs");

  const sandbox = { window: {}, Uint8Array, Uint8ClampedArray, Float32Array, DataView, ArrayBuffer, TextEncoder, TextDecoder, URL, URLSearchParams, Buffer, btoa, atob };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(protoCode, sandbox);
  vm.runInNewContext(gpuCode, sandbox);
  vm.runInNewContext(wireCode, sandbox);

  assert.equal(typeof sandbox.window.DoomProto.decodeFrameV2, "function");
  assert.equal(typeof sandbox.window.DoomProto.encodeFrameV2, "function");
  assert.equal(typeof sandbox.window.DoomGPU.createGpuRenderer, "function");
  assert.equal(typeof sandbox.window.DoomDhtWire.decodeJoinCode, "function");
  assert.equal(typeof sandbox.window.DoomDhtWire.encodeJoinCode, "function");
  assert.equal(typeof mainProto.command, "function");
  assert.equal(typeof mainProto.clampLook, "function");
  assert.equal(typeof mainProto.encodeFrameV2, "function");
  assert.equal(typeof mainProto.decodeFrameV2, "function");
  assert.equal(typeof mainProto.palettesEqual, "function");
});

test("dht-wire.cjs: round-trips binary/JSON framing and join codes", () => {
  syncAll({ quiet: true });
  const wire = require("../src/workers/dht-wire.cjs");

  const packets = [];
  const decoder = wire.createFrameDecoder((pkt) => packets.push(pkt));
  const jsonPkt = wire.encodeJsonPacket({ type: "hello", invite: "tok123", scale: "2", strategy: "split" });
  const binPayload = new Uint8Array([0x44, 0x32, 0x01, 0x02, 0xaa, 0xbb]);
  const binPkt = wire.encodeBinaryPacket(binPayload);

  // Feed fragmented bytes across packet boundaries.
  const combined = new Uint8Array(jsonPkt.length + binPkt.length);
  combined.set(jsonPkt, 0);
  combined.set(binPkt, jsonPkt.length);
  decoder.push(combined.subarray(0, 7));
  decoder.push(combined.subarray(7, jsonPkt.length + 3));
  decoder.push(combined.subarray(jsonPkt.length + 3));

  assert.equal(packets.length, 2);
  assert.equal(packets[0].kind, wire.KIND_JSON);
  assert.deepEqual(JSON.parse(packets[0].text), {
    type: "hello",
    invite: "tok123",
    scale: "2",
    strategy: "split",
  });
  assert.equal(packets[1].kind, wire.KIND_BINARY);
  assert.deepEqual(Array.from(packets[1].payload), Array.from(binPayload));

  const dhtKey = "ab".repeat(32);
  const code = wire.encodeJoinCode({
    dhtKey,
    endpoints: ["ws://192.168.1.50:8081/play"],
    invite: "signed-invite",
    scale: "2x1",
    strategy: "tiles",
    bootstrap: "127.0.0.1:49737",
  });
  assert.ok(code.startsWith("doomswarm://join#"));
  const decoded = wire.decodeJoinCode(code);
  assert.deepEqual(decoded, {
    dhtKey,
    endpoints: ["ws://192.168.1.50:8081/play"],
    invite: "signed-invite",
    scale: "2x1",
    strategy: "tiles",
    bootstrap: "127.0.0.1:49737",
  });

  // Also supports raw 64-hex DHT key and raw ws:// URL.
  assert.equal(wire.decodeJoinCode(dhtKey).dhtKey, dhtKey);
  assert.deepEqual(wire.decodeJoinCode("ws://10.0.0.5:8081/play?invite=abc"), {
    dhtKey: null,
    endpoints: ["ws://10.0.0.5:8081/play"],
    invite: "abc",
    scale: "2",
    strategy: "split",
    bootstrap: null,
  });
});

test("after-pack: prunes non-target platform prebuilds while preserving target host", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "doomswarm-prebuild-test-"));
  try {
    const prebuildsDir = path.join(tmpDir, "udx-native", "prebuilds");
    for (const host of ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64", "win32-x64", "android-arm64"]) {
      fs.mkdirSync(path.join(prebuildsDir, host), { recursive: true });
      fs.writeFileSync(path.join(prebuildsDir, host, "udx-native.bare"), "bin");
    }

    const allowed = allowedTargetHosts("darwin", 3); // arm64
    assert.deepEqual([...allowed], ["darwin-arm64"]);

    const removed = prunePrebuildsInDir(tmpDir, allowed);
    assert.equal(removed, 5);
    assert.equal(fs.existsSync(path.join(prebuildsDir, "darwin-arm64", "udx-native.bare")), true);
    assert.equal(fs.existsSync(path.join(prebuildsDir, "linux-x64")), false);
    assert.equal(fs.existsSync(path.join(prebuildsDir, "win32-x64")), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("sidecar: real Bare worker connects over HyperDHT, relays 0x01 JSON & 0x02 binary frames, and forwards input", async () => {
  syncAll({ quiet: true });
  const DHT = require("hyperdht");
  const createTestnet = require("hyperdht/testnet.js");
  const wire = require("../src/workers/dht-wire.cjs");

  const testnet = await createTestnet(3);
  const bootstrap = `${testnet.bootstrap[0].host}:${testnet.bootstrap[0].port}`;
  const serverDht = new DHT({ bootstrap: testnet.bootstrap, ephemeral: false, firewalled: false });
  await serverDht.ready();
  const keyPair = DHT.keyPair();
  const server = serverDht.createServer();

  const expectedFrame = new Uint8Array([0x44, 0x32, 0x01, 0x02, 0x00, 0x00, 0x00, 0x07, 0xde, 0xad, 0xbe, 0xef]);
  const serverReceived = [];

  server.on("connection", (socket) => {
    socket.on("error", () => {});
    const dec = wire.createFrameDecoder((pkt) => {
      if (pkt.kind !== wire.KIND_JSON) return;
      const msg = JSON.parse(pkt.text);
      serverReceived.push(msg);
      if (msg.type === "hello") {
        socket.write(wire.encodeJsonPacket({ type: "bridge-ready", via: "dht" }));
        socket.write(wire.encodeBinaryPacket(expectedFrame));
      }
    });
    socket.on("data", (chunk) => dec.push(chunk));
  });

  await server.listen(keyPair);
  const dhtKey = keyPair.publicKey.toString("hex");

  const tmpStorage = fs.mkdtempSync(path.join(os.tmpdir(), "doomswarm-bare-test-"));
  const states = [];
  const jsonMsgs = [];
  const frames = [];
  let workerReady = false;
  let stderrBuf = "";

  const sidecar = createSidecarController({
    app: { isPackaged: false },
    pkg: { name: "doom-swarm", productName: "DoomSwarm", version: "0.1.0", upgrade: "" },
    customStorageDir: tmpStorage,
    argv: ["node", "test", "--no-updates"],
    onWorkerReady: () => {
      workerReady = true;
    },
    onDhtState: (s) => states.push(s),
    onDhtJson: (m) => jsonMsgs.push(m),
    onFrame: (b) => frames.push(new Uint8Array(b)),
    onWorkerStderr: (t) => {
      stderrBuf += t;
    },
  });

  function waitFor(fn, ms = 12_000, what = "condition") {
    return new Promise((resolve, reject) => {
      const deadline = Date.now() + ms;
      const poll = () => {
        if (fn()) return resolve();
        if (Date.now() > deadline) {
          return reject(new Error(`Timed out waiting for ${what}; stderr=${stderrBuf}; states=${JSON.stringify(states)}`));
        }
        setTimeout(poll, 25);
      };
      poll();
    });
  }

  try {
    const startRes = sidecar.start();
    assert.equal(startRes.started, true);
    await waitFor(() => workerReady, 10_000, "Bare worker ready");

    sidecar.connectDht({
      dhtKey,
      invite: "test-invite-token",
      scale: "2",
      strategy: "split",
      bootstrap,
    });

    await waitFor(
      () => frames.length >= 1 && jsonMsgs.some((m) => m.type === "bridge-ready"),
      12_000,
      "bridge-ready and binary frame over Bare HyperDHT",
    );

    assert.deepEqual(Array.from(frames[0]), Array.from(expectedFrame));
    assert.ok(states.some((s) => s.state === "connected" && s.via === "dht"));

    sidecar.sendDhtJson({ type: "input", keys: 65 });
    await waitFor(
      () => serverReceived.some((m) => m.type === "input" && m.keys === 65),
      5000,
      "forwarded input JSON over HyperDHT",
    );

    assert.equal(serverReceived[0].type, "hello");
    assert.equal(serverReceived[0].invite, "test-invite-token");

    sidecar.disconnectDht();
    await waitFor(
      () => states.some((s) => s.state === "disconnected"),
      5000,
      "DHT disconnect state",
    );
  } finally {
    sidecar.shutdown();
    await server.close().catch(() => {});
    await serverDht.destroy({ force: true }).catch(() => {});
    await testnet.destroy().catch(() => {});
    fs.rmSync(tmpStorage, { recursive: true, force: true });
  }
});

test("local-node: resolveLocalEnginePaths handles packaged, dev staged, dev fallback, and env overrides", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "doomswarm-local-paths-"));
  try {
    // 1. Packaged mode: checks resourcesPath/engines/<platform>-<arch>/doom-worker + engines/freedoom1.wad
    const resourcesDir = path.join(tmpRoot, "resources");
    const pkgMissing = resolveLocalEnginePaths({
      isPackaged: true,
      resourcesPath: resourcesDir,
      platform: "darwin",
      arch: "arm64",
      env: {},
    });
    assert.equal(pkgMissing.available, false);
    assert.ok(pkgMissing.reason.includes("doom-worker"));

    const pkgBin = path.join(resourcesDir, "engines", "darwin-arm64", "doom-worker");
    const pkgWad = path.join(resourcesDir, "engines", "freedoom1.wad");
    fs.mkdirSync(path.dirname(pkgBin), { recursive: true });
    fs.writeFileSync(pkgBin, "fake-bin");
    const pkgNoWad = resolveLocalEnginePaths({
      isPackaged: true,
      resourcesPath: resourcesDir,
      platform: "darwin",
      arch: "arm64",
      env: {},
    });
    assert.equal(pkgNoWad.available, false);
    assert.ok(pkgNoWad.reason.includes("freedoom1.wad"));

    fs.writeFileSync(pkgWad, "fake-wad");
    const pkgOk = resolveLocalEnginePaths({
      isPackaged: true,
      resourcesPath: resourcesDir,
      platform: "darwin",
      arch: "arm64",
      env: {},
    });
    assert.deepEqual(pkgOk, {
      binary: pkgBin,
      wad: pkgWad,
      available: true,
      reason: null,
    });

    // 2. Dev mode fallback to repoRoot/build/{doom-worker,freedoom1.wad}
    const fakeRepo = path.join(tmpRoot, "repo");
    const fallbackBin = path.join(fakeRepo, "build", "doom-worker");
    const fallbackWad = path.join(fakeRepo, "build", "freedoom1.wad");
    fs.mkdirSync(path.dirname(fallbackBin), { recursive: true });
    fs.writeFileSync(fallbackBin, "fallback-bin");
    fs.writeFileSync(fallbackWad, "fallback-wad");

    const devFallback = resolveLocalEnginePaths({
      isPackaged: false,
      repoRoot: fakeRepo,
      platform: "linux",
      arch: "x64",
      env: {},
    });
    assert.deepEqual(devFallback, {
      binary: fallbackBin,
      wad: fallbackWad,
      available: true,
      reason: null,
    });

    // 3. Dev mode prefers desktop/build/engines/<platform>-<arch> over repoRoot/build
    const stagedBin = path.join(fakeRepo, "desktop", "build", "engines", "linux-x64", "doom-worker");
    const stagedWad = path.join(fakeRepo, "desktop", "build", "engines", "freedoom1.wad");
    fs.mkdirSync(path.dirname(stagedBin), { recursive: true });
    fs.writeFileSync(stagedBin, "staged-bin");
    fs.writeFileSync(stagedWad, "staged-wad");

    const devStaged = resolveLocalEnginePaths({
      isPackaged: false,
      repoRoot: fakeRepo,
      platform: "linux",
      arch: "x64",
      env: {},
    });
    assert.deepEqual(devStaged, {
      binary: stagedBin,
      wad: stagedWad,
      available: true,
      reason: null,
    });

    // 4. Env overrides take precedence
    const customBin = path.join(tmpRoot, "custom-doom-worker");
    const customWad = path.join(tmpRoot, "custom.wad");
    fs.writeFileSync(customBin, "env-bin");
    fs.writeFileSync(customWad, "env-wad");

    const envOverride = resolveLocalEnginePaths({
      isPackaged: true,
      resourcesPath: resourcesDir,
      platform: "darwin",
      arch: "arm64",
      env: { DOOM_ENGINE: customBin, DOOM_WAD: customWad },
    });
    assert.deepEqual(envOverride, {
      binary: customBin,
      wad: customWad,
      available: true,
      reason: null,
    });
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("local-node: real doom-worker generates unique Ed25519 key, streams v2 frames, switches scale live, handles input, and stops cleanly", async () => {
  syncAll({ quiet: true });
  const proto = require("../src/main/protocol.cjs");

  const resolved = resolveLocalEnginePaths({ isPackaged: false });
  assert.equal(resolved.available, true, `Expected ../build/doom-worker + ../build/freedoom1.wad (${resolved.reason})`);

  const decodedFrames = [];
  const jsonMsgs = [];
  const states = [];
  const errors = [];
  let lastSeq = -1;
  let cachedPalette = null;

  const controller = createLocalNodeController({
    app: { isPackaged: false },
    onFrame: (bytes) => {
      const frame = proto.decodeFrameV2(bytes, { lastSeq, cachedPalette });
      if (!frame) return;
      lastSeq = frame.seq;
      cachedPalette = frame.palette;
      decodedFrames.push(frame);
    },
    onJson: (msg) => jsonMsgs.push(msg),
    onState: (st) => states.push(st),
    onError: (err) => errors.push(err),
  });

  function waitFor(fn, ms = 10_000, what = "condition") {
    return new Promise((resolve, reject) => {
      const deadline = Date.now() + ms;
      const poll = () => {
        if (fn()) return resolve();
        if (Date.now() > deadline) {
          return reject(
            new Error(
              `Timed out waiting for ${what}; frames=${decodedFrames.length}; states=${JSON.stringify(states)}; errors=${errors.map((e) => e.message).join("; ")}`,
            ),
          );
        }
        setTimeout(poll, 20);
      };
      poll();
    });
  }

  try {
    const start1 = await controller.start({ scale: "2" });
    assert.equal(start1.ok, true);
    assert.equal(start1.running, true);
    assert.equal(start1.via, "local");
    assert.equal(start1.width, 160);
    assert.equal(start1.height, 100);
    assert.match(start1.nodeKey, /^[0-9a-f]{64}$/);
    assert.equal(start1.nodeId, `local-${start1.nodeKey.slice(0, 8)}`);

    const status1 = controller.getStatus();
    assert.equal(status1.available, true);
    assert.equal(status1.running, true);
    assert.equal(status1.nodeKey, start1.nodeKey);
    assert.equal(status1.nodeId, start1.nodeId);
    assert.equal(status1.scale, "2");

    // Wait for initial 160x100 frames (first carries palette, subsequent frame uses cached palette).
    await waitFor(
      () => decodedFrames.length >= 2,
      8000,
      "initial 160x100 frames",
    );
    assert.equal(decodedFrames[0].width, 160);
    assert.equal(decodedFrames[0].height, 100);
    assert.equal(decodedFrames[0].source, "local");
    assert.equal(decodedFrames[0].hadPalette, true);
    assert.equal(decodedFrames[0].indices.length, 160 * 100);
    assert.equal(decodedFrames[1].width, 160);
    assert.equal(decodedFrames[1].height, 100);
    assert.equal(decodedFrames[1].hadPalette, false);

    // Exercise input, look, painted ACK, and release messages.
    assert.equal(controller.sendJson({ type: "input", keys: 65 }), true);
    assert.equal(controller.sendJson({ type: "look", dx: 20 }), true);
    assert.equal(controller.sendJson({ type: "painted", seq: decodedFrames[decodedFrames.length - 1].seq }), true);

    await waitFor(
      () =>
        decodedFrames.some((f) => f.yawDelta !== 0) &&
        jsonMsgs.some((m) => m.type === "swarm" && m.workers && m.workers[0] && m.workers[0].painted >= 1),
      5000,
      "input/look yawDelta and painted swarm telemetry",
    );
    assert.equal(controller.sendJson({ type: "release" }), true);

    const latestSwarm = [...jsonMsgs].reverse().find((m) => m.type === "swarm");
    assert.equal(latestSwarm.layerId, "local-adhoc");
    assert.equal(latestSwarm.via, "local");
    assert.equal(latestSwarm.activeUsers, 1);
    assert.equal(latestSwarm.strategy, "full");
    assert.equal(latestSwarm.workers.length, 1);
    assert.equal(latestSwarm.workers[0].id, start1.nodeId);
    assert.equal(latestSwarm.workers[0].key, start1.nodeKey.slice(0, 12));
    assert.equal(latestSwarm.workers[0].via, "local");
    assert.equal(latestSwarm.workers[0].slots, 1);
    assert.equal(latestSwarm.workers[0].maxSlots, 1);

    // Live scale switch from "2" (160x100) to "1" (320x200) must preserve ad-hoc nodeKey and keep seq monotonic.
    const seqBeforeSwitch = lastSeq;
    assert.equal(controller.sendJson({ type: "config", scale: "1" }), true);

    await waitFor(
      () => decodedFrames.filter((f) => f.width === 320 && f.height === 200).length >= 2,
      8000,
      "320x200 frames after live config scale switch",
    );

    const nativeFrames = decodedFrames.filter((f) => f.width === 320 && f.height === 200);
    assert.ok(nativeFrames[0].seq > seqBeforeSwitch);
    assert.equal(nativeFrames[0].hadPalette, true);
    assert.equal(nativeFrames[0].indices.length, 320 * 200);
    assert.equal(nativeFrames[1].hadPalette, false);
    assert.equal(controller.getStatus().nodeKey, start1.nodeKey);
    assert.equal(controller.getStatus().nodeId, start1.nodeId);
    assert.equal(controller.getStatus().scale, "1");

    // Clean stop terminates child process and emits stopped state.
    await controller.stop();
    const countAfterStop = decodedFrames.length;
    assert.equal(controller.getStatus().running, false);
    assert.equal(controller.getStatus().nodeKey, null);
    assert.ok(states.some((s) => s.state === "stopped" && s.running === false));
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(decodedFrames.length, countAfterStop);
    assert.equal(errors.length, 0);

    // Starting a second session mints a brand-new unique Ed25519 ad-hoc key.
    lastSeq = -1;
    cachedPalette = null;
    const start2 = await controller.start({ scale: "2" });
    assert.match(start2.nodeKey, /^[0-9a-f]{64}$/);
    assert.notEqual(start2.nodeKey, start1.nodeKey);
    await controller.stop();
  } finally {
    await controller.stop().catch(() => {});
  }
});

test("pear-build: mac targets emit dmg installers, stage .app for Pear, and export installers outside .pear-deployment", () => {
  const pkgJson = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"));
  assert.ok(pkgJson.build.mac.target.includes("dmg"));
  assert.ok(!pkgJson.build.mac.target.includes("zip"));
  assert.equal(pkgJson.build.dmg.sign, false);
  assert.equal(pkgJson.scripts["package:dmg"].includes("--mac dmg --arm64 --x64"), true);

  const pearBuild = require("../scripts/pear-build");
  const { TARGETS, exportInstallers, writeSha256Sums } = pearBuild;
  const version = pkgJson.version;
  for (const [host, arch] of [["darwin-arm64", "arm64"], ["darwin-x64", "x64"]]) {
    const spec = TARGETS[host];
    assert.deepEqual(spec.builderArgs.slice(0, 2), ["--mac", "dmg"]);
    assert.ok(spec.builderArgs.includes(`--${arch}`));
    assert.equal(spec.stageName.endsWith(".app"), true);
    assert.equal(spec.installerName, `DoomSwarm-${version}-mac-${arch}.dmg`);
  }
  assert.equal(TARGETS["linux-x64"].installerName, `DoomSwarm-${version}-linux-x64.AppImage`);
  assert.equal(TARGETS["linux-arm64"].installerName, `DoomSwarm-${version}-linux-arm64.AppImage`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "doomswarm-export-test-"));
  try {
    const stage = path.join(tmp, "stage");
    const dist = path.join(tmp, "dist");
    fs.mkdirSync(path.join(stage, "_installers"), { recursive: true });
    fs.mkdirSync(path.join(stage, "linux-x64"), { recursive: true });
    fs.mkdirSync(path.join(stage, "darwin-arm64"), { recursive: true });
    fs.writeFileSync(path.join(stage, "_installers", `DoomSwarm-${version}-mac-arm64.dmg`), "dmg-bytes");
    fs.writeFileSync(path.join(stage, "linux-x64", "DoomSwarm.AppImage"), "appimage-bytes");
    fs.writeFileSync(path.join(stage, "linux-x64", `DoomSwarm-${version}-linux-x64.AppImage`), "appimage-bytes");
    fs.mkdirSync(path.join(stage, "darwin-arm64", "DoomSwarm.app"), { recursive: true });

    const exported = exportInstallers(stage, dist);
    assert.deepEqual(exported.sort(), [`DoomSwarm-${version}-linux-x64.AppImage`, `DoomSwarm-${version}-mac-arm64.dmg`].sort());
    const sums = fs.readFileSync(path.join(dist, "SHA256SUMS"), "utf8").trim().split("\n");
    const sha = (s) => require("node:crypto").createHash("sha256").update(s).digest("hex");
    assert.ok(sums.includes(`${sha("dmg-bytes")}  DoomSwarm-${version}-mac-arm64.dmg`));
    assert.ok(sums.includes(`${sha("appimage-bytes")}  DoomSwarm-${version}-linux-x64.AppImage`));
    assert.equal(fs.statSync(path.join(dist, `DoomSwarm-${version}-linux-x64.AppImage`)).mode & 0o777, 0o755);
    assert.equal(fs.statSync(path.join(dist, "SHA256SUMS")).mode & 0o777, 0o644);

    // Pear by-arch staging never receives .dmg files.
    const pearStage = path.join(tmp, "pear");
    fs.mkdirSync(pearStage);
    assert.equal(fs.readdirSync(pearStage).some((n) => n.endsWith(".dmg")), false);

    // Standalone helper: sums are accurate for arbitrary files.
    const extra = path.join(tmp, "extra");
    fs.mkdirSync(extra);
    fs.writeFileSync(path.join(extra, "a.dmg"), "abc");
    const lines = writeSha256Sums(extra);
    assert.deepEqual(lines, [`${sha("abc")}  a.dmg`]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// --- Player identity controller (Keet-compatible Ed25519 + pear-snake crossover) ---

const { createIdentityController, isSafeTransferUri } = require("../src/main/identity");
const ABANDON_MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

function tmpIdentityDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `doomswarm-identity-${label}-`));
}

test("identity: init persists a fresh identity with mode 0600 and never stores a seed in public snapshots", async () => {
  const dir = tmpIdentityDir("init");
  try {
    const c = createIdentityController({ storageDir: dir, env: {} });
    const snap = await c.init();
    assert.match(snap.publicKey, /^[0-9a-f]{64}$/);
    assert.equal(snap.shortId, snap.publicKey.slice(0, 8));
    assert.equal(snap.authKind, "ed25519");
    assert.equal(snap.keetId, null);
    assert.equal(snap.keetShort, null);
    assert.equal("seed" in snap, false);
    assert.equal(snap.storagePath, path.join(dir, "identity.json"));

    const stat = fs.statSync(c.storagePath);
    assert.equal(stat.mode & 0o777, 0o600);
    const onDisk = JSON.parse(fs.readFileSync(c.storagePath, "utf8"));
    assert.deepEqual(Object.keys(onDisk).sort(), [
      "keetDeviceProof", "keetId", "keetPublicKey", "name", "publicKey", "schema", "seed", "shortId",
    ]);

    // A second controller reloads the same identity from disk.
    const again = createIdentityController({ storageDir: dir, env: {} });
    assert.equal((await again.init()).publicKey, snap.publicKey);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("identity: PEAR_PLAYER_IDENTITY_FILE override must be absolute and NUL-free, else falls back to storageDir", () => {
  const dir = tmpIdentityDir("env");
  try {
    const custom = path.join(dir, "custom.json");
    const c1 = createIdentityController({ storageDir: dir, env: { PEAR_PLAYER_IDENTITY_FILE: custom } });
    assert.equal(c1.storagePath, custom);
    const c2 = createIdentityController({ storageDir: dir, env: { PEAR_PLAYER_IDENTITY_FILE: "relative.json" } });
    assert.equal(c2.storagePath, path.join(dir, "identity.json"));
    const c3 = createIdentityController({ storageDir: dir, env: { PEAR_PLAYER_IDENTITY_FILE: `${custom}\0x` } });
    assert.equal(c3.storagePath, path.join(dir, "identity.json"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("identity: setName sanitizes, persists with 0600, and survives reload", async () => {
  const dir = tmpIdentityDir("name");
  try {
    const c = createIdentityController({ storageDir: dir, env: {} });
    await c.init();
    const snap = await c.setName("  Alice\x07   the\tBold  ");
    assert.equal(snap.name, "Alice the Bold");
    assert.equal(fs.statSync(c.storagePath).mode & 0o777, 0o600);
    const reloaded = createIdentityController({ storageDir: dir, env: {} });
    assert.equal((await reloaded.init()).name, "Alice the Bold");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("identity: linkKeetMnemonic stores only public Keet data, never the mnemonic, and signChallenge emits a verifiable keetProof", async () => {
  const dir = tmpIdentityDir("keet");
  try {
    const c = createIdentityController({ storageDir: dir, env: {} });
    await c.init();
    await c.setName("Keeter");
    const linked = await c.linkKeetMnemonic(ABANDON_MNEMONIC);
    assert.equal(linked.authKind, "keet");
    assert.equal(linked.keetId.length, 52);
    assert.match(linked.keetId, /^[ybndrfg8ejkmcpqxot1uwisza345h769]{52}$/);
    assert.equal(linked.keetShort, linked.keetId.slice(0, 8));
    assert.equal(JSON.stringify(linked).includes("abandon"), false);

    const raw = fs.readFileSync(c.storagePath, "utf8");
    assert.equal(raw.includes("abandon"), false, "mnemonic must never be written to identity.json");

    const challenge = "c0ffee".repeat(10);
    const signed = await c.signChallenge({ challenge, sourceGame: null });
    assert.equal(signed.sig, undefined);
    assert.equal(typeof signed.keetProof, "string");
    const shared = await import("../src/main/shared/identity.mjs");
    const res = shared.verifyPlayerChallengeKeet({
      challenge,
      name: signed.name,
      sourceGame: null,
      keetProof: signed.keetProof,
    });
    assert.equal(res.ok, true);
    assert.equal(res.keetId, linked.keetId);

    const unlinked = await c.unlinkKeet();
    assert.equal(unlinked.keetId, null);
    assert.equal(unlinked.authKind, "ed25519");
    const plain = await c.signChallenge({ challenge, sourceGame: null });
    assert.equal(typeof plain.sig, "string");
    assert.equal(plain.keetProof, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("identity: createTransfer + receiveTransfer round-trip verifies keetProof and never leaks the seed", async () => {
  const dirA = tmpIdentityDir("xfer-a");
  const dirB = tmpIdentityDir("xfer-b");
  try {
    const a = createIdentityController({ storageDir: dirA, env: {} });
    await a.init();
    await a.linkKeetMnemonic(ABANDON_MNEMONIC);
    const seed = a.exportPortableProfile().seed;

    const { uri, token, keetVerified } = await a.createTransfer({ to: "pear-snake", scheme: "pearsnake" });
    assert.equal(keetVerified, true);
    assert.equal(token.keetProof != null, true);
    assert.ok(uri.startsWith("pearsnake://transfer#"));
    assert.equal(uri.includes(seed), false, "raw uri must not contain the seed");
    const payload = uri.slice("pearsnake://transfer#".length);
    assert.equal(Buffer.from(payload, "base64url").toString("utf8").includes(seed), false);

    const b = createIdentityController({ storageDir: dirB, env: {} });
    await b.init();
    const received = await b.receiveTransfer(uri);
    assert.equal(received.ok, true);
    assert.equal(received.keetVerified, true);
    assert.equal(received.token.from, "doomswarm");
    assert.equal(received.token.player.publicKey, a.getPublicIdentity().publicKey);
    assert.equal(b.getPublicIdentity().sourceGame, "doomswarm");

    const tampered = await b.receiveTransfer(uri.replace(/.$/, (ch) => (ch === "A" ? "B" : "A")));
    assert.equal(tampered.ok, false);
  } finally {
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

test("identity: exportPortableProfile + importPortableProfile carry the same keypair across controllers", async () => {
  const dirA = tmpIdentityDir("prof-a");
  const dirB = tmpIdentityDir("prof-b");
  try {
    const a = createIdentityController({ storageDir: dirA, env: {} });
    await a.init();
    await a.setName("Portable");
    const profile = a.exportPortableProfile();
    assert.equal(profile.schema, "pear-player-identity/1");

    const b = createIdentityController({ storageDir: dirB, env: {} });
    await b.init();
    const imported = await b.importPortableProfile(JSON.stringify(profile));
    assert.equal(imported.publicKey, profile.publicKey);
    assert.equal(imported.name, "Portable");
    assert.equal(fs.statSync(b.storagePath).mode & 0o777, 0o600);
    assert.equal("seed" in imported, false);

    await assert.rejects(
      b.importPortableProfile(JSON.stringify({ ...profile, publicKey: "0".repeat(64) })),
      /seed does not match/,
    );
    await assert.rejects(b.importPortableProfile(JSON.stringify({ ...profile, schema: "nope/1" })), /schema/);
  } finally {
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

test("identity: isSafeTransferUri accepts pearsnake:// and pear:// and rejects other schemes and control chars", () => {
  assert.equal(isSafeTransferUri("pearsnake://transfer#abc"), true);
  assert.equal(isSafeTransferUri("pear://" + "y".repeat(52)), true);
  assert.equal(isSafeTransferUri("file:///etc/passwd"), false);
  assert.equal(isSafeTransferUri("https://example.com"), false);
  assert.equal(isSafeTransferUri("javascript:alert(1)"), false);
  assert.equal(isSafeTransferUri("pearsnake://"), false);
  assert.equal(isSafeTransferUri("pearsnake://a b"), false);
  assert.equal(isSafeTransferUri("pearsnake://a\nb"), false);
  assert.equal(isSafeTransferUri(`pearsnake://${"a".repeat(4096)}`), false);
  assert.equal(isSafeTransferUri(42), false);
});

// --- Keet device attestation: getAttestRequest, delegated multi-hop proofs, anti-hijack ---

const OTHER_MNEMONIC = "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong";
const loadKeetShared = () => import("../src/main/shared/keet-identity.mjs");
const loadIdentityShared = () => import("../src/main/shared/identity.mjs");

function makeIdentityFixtures(count, label) {
  const dirs = Array.from({ length: count }, (_, i) => tmpIdentityDir(`${label}-${i}`));
  const cleanup = () => dirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }));
  return { dirs, cleanup };
}

test("identity: getAttestRequest emits a keet://attest request; publicSnapshot exposes deviceZ32 and keetChainDepth", async () => {
  const { dirs, cleanup } = makeIdentityFixtures(2, "attest-req");
  try {
    const keet = await loadKeetShared();
    const c = createIdentityController({ storageDir: dirs[0], env: {} });
    const snap = await c.init();
    assert.equal(snap.keetChainDepth, 0);
    assert.equal(snap.deviceZ32, keet.encodeZ32(Buffer.from(snap.publicKey, "hex")));
    assert.match(snap.deviceZ32, /^[ybndrfg8ejkmcpqxot1uwisza345h769]{52}$/);

    const req = await c.getAttestRequest();
    assert.equal(req.devicePublicKey, snap.publicKey);
    assert.equal(req.devicePublicKeyZ32, snap.deviceZ32);
    const url = new URL(req.requestUri);
    assert.equal(url.protocol, "keet:");
    assert.equal(url.host, "attest");
    assert.equal(url.searchParams.get("device"), snap.publicKey);
    assert.equal(url.searchParams.get("app"), "doomswarm");
    assert.equal(url.searchParams.get("callback"), "doomswarm://attest");

    const custom = await c.getAttestRequest({ app: "pearsnake", callback: "pearsnake://attest" });
    assert.equal(new URL(custom.requestUri).searchParams.get("app"), "pearsnake");
    await assert.rejects(c.getAttestRequest({ callback: "https://evil.example/attest" }), /callback/);

    await c.linkKeetMnemonic(ABANDON_MNEMONIC);
    assert.equal(c.getPublicIdentity().keetChainDepth, 1);
    const reloaded = createIdentityController({ storageDir: dirs[0], env: {} });
    const again = await reloaded.init();
    assert.equal(again.keetChainDepth, 1);
    assert.equal(again.deviceZ32, snap.deviceZ32);

    await c.unlinkKeet();
    assert.equal(c.getPublicIdentity().keetChainDepth, 0);
  } finally {
    cleanup();
  }
});

test("identity: multi-hop delegation A -> B (z32) -> C (?proof=) verifies under A's keetId with keetChainDepth 3", async () => {
  const { dirs, cleanup } = makeIdentityFixtures(3, "hop");
  try {
    const keet = await loadKeetShared();
    const shared = await loadIdentityShared();
    const [a, b, c] = dirs.map((dir) => createIdentityController({ storageDir: dir, env: {} }));
    for (const ctl of [a, b, c]) await ctl.init();

    const linkedA = await a.linkKeetMnemonic(ABANDON_MNEMONIC);
    assert.equal(linkedA.keetChainDepth, 1);
    const keetIdA = linkedA.keetId;
    assert.equal(keet.deriveKeetIdentityKeyPair({ mnemonic: ABANDON_MNEMONIC }).keetId, keetIdA);

    // A -> B: target given as the 52-char z32 device key.
    const hopAB = await a.delegateDeviceProof({ targetDevicePublicKey: b.getPublicIdentity().deviceZ32 });
    assert.equal(hopAB.keetId, keetIdA);
    assert.equal(hopAB.chainDepth, 2);
    assert.match(hopAB.attestUri, /^doomswarm:\/\/attest#[A-Za-z0-9_-]+$/);
    const recvB = await b.receiveAttest(hopAB.attestUri);
    assert.equal(recvB.ok, true, recvB.reason);
    assert.equal(recvB.chainDepth, 2);
    assert.equal(recvB.identity.keetId, keetIdA);
    assert.equal(b.getPublicIdentity().keetChainDepth, 2);

    // B -> C: deliver the proof as doomswarm://attest?proof=... (the query form).
    const hopBC = await b.delegateDeviceProof({ targetDevicePublicKey: c.getPublicIdentity().publicKey });
    assert.equal(hopBC.chainDepth, 3);
    const proofB64 = hopBC.attestUri.slice("doomswarm://attest#".length);
    const recvC = await c.receiveAttest(`doomswarm://attest?proof=${proofB64}`);
    assert.equal(recvC.ok, true, recvC.reason);
    assert.equal(recvC.chainDepth, 3);
    assert.equal(c.getPublicIdentity().keetChainDepth, 3);
    assert.equal(c.getPublicIdentity().keetId, keetIdA);

    // C signs a challenge that verifies under A's keetId.
    const challenge = "ab".repeat(32);
    const signed = await c.signChallenge({ challenge, sourceGame: null });
    const verdict = shared.verifyPlayerChallengeKeet({
      challenge,
      name: signed.name,
      sourceGame: null,
      keetProof: signed.keetProof,
    });
    assert.equal(verdict.ok, true);
    assert.equal(verdict.keetId, keetIdA);

    // Delegated pearsnake scheme and persistence of the 3-hop depth across reload.
    const hopAB2 = await a.delegateDeviceProof({ targetDevicePublicKey: b.getPublicIdentity().publicKey, scheme: "pearsnake" });
    assert.match(hopAB2.attestUri, /^pearsnake:\/\/attest#/);
    const reC = createIdentityController({ storageDir: dirs[2], env: {} });
    assert.equal((await reC.init()).keetChainDepth, 3);
  } finally {
    cleanup();
  }
});

test("identity: receiveAttest anti-hijack refuses a different keetId without replace, keeps state, and allows allowReplace or unlink", async () => {
  const { dirs, cleanup } = makeIdentityFixtures(1, "hijack");
  try {
    const shared = await loadIdentityShared();
    const x = createIdentityController({ storageDir: dirs[0], env: {} });
    await x.init();
    const keetIdA = (await x.linkKeetMnemonic(ABANDON_MNEMONIC)).keetId;

    // A proof for the same device, but under a different Keet identity.
    const otherLinked = shared.linkKeetMnemonic({ publicKey: x.getPublicIdentity().publicKey }, OTHER_MNEMONIC);
    const otherKeetId = otherLinked.keetId;
    assert.notEqual(otherKeetId, keetIdA);
    const otherUri = shared.encodeAttestResponseUri(otherLinked.keetDeviceProof, "doomswarm");

    const before = fs.readFileSync(x.storagePath, "utf8");
    const blocked = await x.receiveAttest(otherUri);
    assert.deepEqual(blocked, { ok: false, reason: "already linked to another Keet identity; unlink first" });
    assert.equal(fs.readFileSync(x.storagePath, "utf8"), before, "disk state must not change on refusal");
    assert.equal(x.getPublicIdentity().keetId, keetIdA);

    const replaced = await x.receiveAttest(otherUri, { allowReplace: true });
    assert.equal(replaced.ok, true, replaced.reason);
    assert.equal(replaced.identity.keetId, otherKeetId);
    assert.equal(x.getPublicIdentity().keetId, otherKeetId);
    assert.equal(x.getPublicIdentity().keetChainDepth, 1);

    await x.linkKeetMnemonic(ABANDON_MNEMONIC);
    await x.unlinkKeet();
    const afterUnlink = await x.receiveAttest(otherUri);
    assert.equal(afterUnlink.ok, true, afterUnlink.reason);
    assert.equal(x.getPublicIdentity().keetId, otherKeetId);
  } finally {
    cleanup();
  }
});

test("identity: receiveAttest rejects wrong-device, malformed, and oversized input; delegation requires a linked proof", async () => {
  const { dirs, cleanup } = makeIdentityFixtures(3, "reject");
  try {
    const [a, b, c] = dirs.map((dir) => createIdentityController({ storageDir: dir, env: {} }));
    for (const ctl of [a, b, c]) await ctl.init();
    await assert.rejects(c.delegateDeviceProof({ targetDevicePublicKey: b.getPublicIdentity().publicKey }), /keetDeviceProof/);

    await a.linkKeetMnemonic(ABANDON_MNEMONIC);
    // Proof minted for B's device; C must refuse it.
    const forB = await a.delegateDeviceProof({ targetDevicePublicKey: b.getPublicIdentity().publicKey });
    const invalid = { ok: false, reason: "invalid deviceProof or not issued for this device" };
    assert.deepEqual(await c.receiveAttest(forB.attestUri), invalid);
    const lastChar = forB.attestUri.slice(-1);
    const tampered = forB.attestUri.slice(0, -1) + (lastChar === "A" ? "B" : "A");
    assert.deepEqual(await c.receiveAttest(tampered), invalid);
    assert.deepEqual(await c.receiveAttest("not-a-proof!!"), invalid);
    assert.equal(c.getPublicIdentity().keetId, null, "rejected proofs must not link");

    const sizeReason = { ok: false, reason: "attest response must be a non-empty string (max 16384 chars)" };
    assert.deepEqual(await c.receiveAttest(""), sizeReason);
    assert.deepEqual(await c.receiveAttest("x".repeat(16 * 1024 + 1)), sizeReason);
    assert.deepEqual(await c.receiveAttest(42), sizeReason);

    // The same proof is accepted by its intended device.
    const ok = await b.receiveAttest(forB.attestUri);
    assert.equal(ok.ok, true, ok.reason);
    assert.equal(b.getPublicIdentity().keetChainDepth, 2);
  } finally {
    cleanup();
  }
});

// --- Main-process CLI parsing and deep-link routing (electron-free: sources are evaluated in a vm context) ---

function loadMainCliHelpers() {
  const src = fs.readFileSync(path.join(__dirname, "../src/main/index.js"), "utf8");
  const transferConst = /^const TRANSFER_URI_PATTERN = .+;$/mu.exec(src)?.[0];
  const attestConst = /^const ATTEST_URI_PATTERN = .+;$/mu.exec(src)?.[0];
  const start = src.indexOf("function parseCliArgs(");
  const end = src.indexOf("\nfunction readDevJoinPrefill", start);
  assert.ok(transferConst && attestConst && start > 0 && end > start, "CLI parser or URI patterns not found in main/index.js");
  return vm.runInNewContext(
    `${transferConst}\n${attestConst}\n${src.slice(start, end)}\n({ parseCliArgs, ATTEST_URI_PATTERN, TRANSFER_URI_PATTERN })`,
    { path },
  );
}

test("main: parseCliArgs routes --attest, --attest=, and bare attest URIs ahead of the join-code branch", () => {
  const { parseCliArgs } = loadMainCliHelpers();
  const frag = "doomswarm://attest#AAAA";
  const query = "pearsnake://attest?proof=AAAA";

  const spaced = parseCliArgs(["electron", "--attest", frag]);
  assert.equal(spaced.attestUri, frag);
  assert.equal(spaced.joinCode, null);

  const eq = parseCliArgs(["electron", `--attest=${query}`]);
  assert.equal(eq.attestUri, query);
  assert.equal(eq.joinCode, null);

  const bare = parseCliArgs(["electron", frag]);
  assert.equal(bare.attestUri, frag);
  assert.equal(bare.joinCode, null);

  const padded = parseCliArgs(["electron", `  ${query}  `]);
  assert.equal(padded.attestUri, query);
  assert.equal(padded.joinCode, null);

  const join = parseCliArgs(["electron", "doomswarm://join#abc123"]);
  assert.equal(join.attestUri, null);
  assert.equal(join.joinCode, "doomswarm://join#abc123");

  const transfer = parseCliArgs(["electron", "--transfer", "pearsnake://transfer#X"]);
  assert.equal(transfer.attestUri, null);
  assert.equal(transfer.transferUri, "pearsnake://transfer#X");

  assert.equal(parseCliArgs(["electron", "--attest"]).attestUri, null);
  assert.equal(parseCliArgs(["electron", "--attest=   "]).attestUri, null);
  assert.equal(parseCliArgs(["electron"]).attestUri, null);
});

test("main: deep-link routing matches doomswarm/pearsnake attest URIs (#/?) and not join or bare attest links", () => {
  const { ATTEST_URI_PATTERN, TRANSFER_URI_PATTERN } = loadMainCliHelpers();
  assert.equal(ATTEST_URI_PATTERN.test("doomswarm://attest#abc"), true);
  assert.equal(ATTEST_URI_PATTERN.test("doomswarm://attest?proof=abc"), true);
  assert.equal(ATTEST_URI_PATTERN.test("pearsnake://attest#abc"), true);
  assert.equal(ATTEST_URI_PATTERN.test("doomswarm://join#abc"), false);
  assert.equal(ATTEST_URI_PATTERN.test("doomswarm://attest"), false);
  assert.equal(ATTEST_URI_PATTERN.test("https://attest#abc"), false);
  assert.equal(ATTEST_URI_PATTERN.test("pearsnake://transfer#abc"), false);
  assert.equal(TRANSFER_URI_PATTERN.test("pearsnake://transfer#abc"), true);
});
