"use strict";

const { spawn } = require("node:child_process");
const electron = require("electron");

const child = spawn(electron, [".", "--smoke"], {
  shell: false,
  windowsHide: true,
  detached: false,
  stdio: ["ignore", "pipe", "pipe"],
  env: {
    ...process.env,
    DOOMSWARM_SMOKE: "1",
    ELECTRON_ENABLE_LOGGING: "1",
  },
});

let output = "";
let ready = false;
let stopping = false;

function terminate() {
  if (stopping) return;
  stopping = true;
  try {
    child.kill("SIGTERM");
  } catch {
    // Ignore kill errors.
  }
}

function receive(chunk) {
  output += chunk.toString("utf8");
  if (output.length > 256 * 1024) {
    output = output.slice(-256 * 1024);
  }
  if (output.includes("DOOMSWARM_SMOKE_READY")) {
    ready = true;
  }
}

child.stdout.on("data", receive);
child.stderr.on("data", receive);

child.once("error", (error) => {
  console.error(error.message);
  process.exit(1);
});

child.once("close", (code) => {
  const fatalError = /Unable to load preload|Uncaught|Bare sidecar failed|ReferenceError|SyntaxError/iu.test(output);
  if (!ready || fatalError || (code !== 0 && code !== null)) {
    console.error(output || `Electron exited with code ${code} before smoke readiness`);
    process.exit(1);
  }
  console.log("DoomSwarm smoke test passed (renderer + Bare sidecar worker ready)");
  process.exit(0);
});

setTimeout(() => {
  terminate();
}, 15_000).unref();

setTimeout(() => {
  console.error(output || "DoomSwarm smoke test exceeded hard shutdown deadline");
  process.exit(1);
}, 25_000).unref();
