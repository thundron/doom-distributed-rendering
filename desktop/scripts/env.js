"use strict";

/**
 * Shared environment helpers for DoomSwarm build, packaging, and Pear scripts.
 *
 * - `scrubBuildEnv` returns a copy of the environment with every signing, cloud,
 *   and registry credential removed so unsigned builds can never pick them up.
 * - `detectDockerEnv` locates a reachable Docker daemon (DOCKER_HOST, Docker
 *   Desktop, or a Colima socket) and returns a scrubbed environment for it.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const CREDENTIAL_VARIABLES = Object.freeze([
  "APPLE_API_ISSUER",
  "APPLE_API_KEY",
  "APPLE_API_KEY_ID",
  "APPLE_APP_SPECIFIC_PASSWORD",
  "APPLE_ID",
  "APPLE_TEAM_ID",
  "CSC_KEY_PASSWORD",
  "CSC_LINK",
  "CSC_NAME",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "NPM_TOKEN",
  "NODE_AUTH_TOKEN",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "WIN_CSC_KEY_PASSWORD",
  "WIN_CSC_LINK",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
]);

const COLIMA_PROFILE_PATTERN = /^[A-Za-z0-9._-]+$/;
const DEFAULT_COLIMA_PROFILE = "doomlab";

/**
 * Returns a shallow copy of `baseEnv` with all credential variables removed and
 * automatic code-signing identity discovery disabled.
 */
function scrubBuildEnv(baseEnv = process.env) {
  const environment = { ...baseEnv };
  for (const name of CREDENTIAL_VARIABLES) delete environment[name];
  environment.CSC_IDENTITY_AUTO_DISCOVERY = "false";
  return environment;
}

function probeDocker(env) {
  const res = spawnSync("docker", ["info"], { stdio: "ignore", shell: false, env });
  return res.status === 0;
}

function colimaProfileName(baseEnv) {
  const raw = typeof baseEnv.DOOM_COLIMA_PROFILE === "string" ? baseEnv.DOOM_COLIMA_PROFILE.trim() : "";
  const profile = raw || DEFAULT_COLIMA_PROFILE;
  if (!COLIMA_PROFILE_PATTERN.test(profile)) {
    throw new Error(`Invalid DOOM_COLIMA_PROFILE "${profile}" (allowed: letters, digits, '.', '_', '-').`);
  }
  return profile;
}

/**
 * Finds a reachable Docker daemon and returns a scrubbed environment pointing at it.
 * Honors DOCKER_HOST when set; otherwise probes the default daemon and then the
 * Colima sockets for DOOM_COLIMA_PROFILE (default "doomlab") and "default".
 */
function detectDockerEnv(logPrefix = "[docker]", baseEnv = process.env) {
  const scrubbed = scrubBuildEnv(baseEnv);

  if (scrubbed.DOCKER_HOST) {
    if (probeDocker(scrubbed)) return scrubbed;
    throw new Error(`DOCKER_HOST=${scrubbed.DOCKER_HOST} is not reachable.`);
  }

  if (probeDocker(scrubbed)) return scrubbed;

  const profiles = [...new Set([colimaProfileName(baseEnv), "default"])];
  for (const profile of profiles) {
    const sockPath = path.join(os.homedir(), ".colima", profile, "docker.sock");
    if (!fs.existsSync(sockPath)) continue;
    const candidateEnv = { ...scrubbed, DOCKER_HOST: `unix://${sockPath}` };
    if (probeDocker(candidateEnv)) {
      console.log(`${logPrefix} Using Docker socket: unix://${sockPath}`);
      return candidateEnv;
    }
  }

  throw new Error(
    "No reachable Docker daemon found. Set DOCKER_HOST or start Colima / Docker Desktop to use Docker builds.",
  );
}

module.exports = {
  CREDENTIAL_VARIABLES,
  detectDockerEnv,
  scrubBuildEnv,
};
