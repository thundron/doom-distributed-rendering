# Security Policy

This project is a research and experiment repository for distributed Doom rendering over direct LAN TCP and HyperDHT. It is not a hardened public service. Read the checklist below before exposing any swarm to a network you do not control.

## Reporting a vulnerability

Please report security issues privately through this repository's **GitHub Security Advisories** ("Report a vulnerability" under the Security tab). Do not open a public issue for an exploitable problem. Include the affected commit, reproduction steps, and the impact you observed. Maintainers will acknowledge reports and coordinate a fix and disclosure timeline through the advisory. If you cannot use GitHub Security Advisories, email **la@thundron.dev** with a subject line starting `[doom-distributed security]`.

## Supported versions

Only the current `main` branch is maintained.

## Secrets and operator artifacts

Operator secrets are generated locally and are excluded from git by `.gitignore` and `.dockerignore`. Never commit them.

| Artifact | Purpose | Mode | Notes |
|---|---|---|---|
| `swarm-root.key.json` | Ed25519 swarm root; signs node, sub-swarm, and client grants | `0600` | Keep offline. Anyone holding it can mint authorized nodes. |
| `*.keys.json` (for example `join-worker.keys.json`) | Signed node or worker key bundle | `0600` | Hand out one per node. Treat as a credential. |
| `swarm-join.txt` | One-line `doomswarm://join#...` code for the desktop client | `0600` | Written by the host DHT bridge (`--public-dht`). |
| `dist/doom-client.html` | Standalone player page with endpoints and a signed client invite | `0600` | Gitignored, owner-only (`0600`) across `lab/swarm.py`, `swarm/cli.mjs build-client`, and `swarm/gateway.mjs --export-client`. Share deliberately, and never commit or publish publicly. |
| `dist/doom-node.mjs` | Single-file server build | `0755` | Contains no secrets on its own; it needs a keys file to join. |

Operators should keep `dist/` on an encrypted disk, rotate a key by issuing a new one from the root and retiring the old one, and never paste a root key into a chat or ticket.

## Internet exposure controls

Start with the narrowest exposure that works:

- `./start.sh --swarm --local-only` (`lab/swarm.py --local-only`) publishes the gateway on `127.0.0.1` only. Without it, `--swarm` binds `0.0.0.0`, so the gateway is reachable from the LAN.
- `./start.sh --swarm --no-public-client` (`lab/swarm.py --no-public-client`, `swarm/gateway.mjs --no-public-client`) returns `404` on `GET /` and `GET /client.html` so anonymous HTTP callers cannot fetch a page containing a signed client invite token. Distribute `dist/doom-client.html` or `dist/swarm-join.txt` out-of-band instead.
- Direct TCP between workers and the gateway stays on the private Docker bridge. Workers set `DISABLE_DHT=1` unless you opt in.
- `--public-dht` joins the public HyperDHT. The host bridge (`swarm/dht-bridge.mjs`) never exposes or prints the host's public WAN IP, caps incoming client control frames to 16 KB, validates handshake fields (`invite`, `scale`, `strategy`, `mode`), and writes the join code to `dist/swarm-join.txt` with mode `0600`.
- `--public-url wss://...` adds an endpoint to the client page. Terminate TLS yourself, put an operator-controlled reverse proxy or tunnel in front, and check that it forwards only `/play` and `/status.json`.
- Authorization is enforced at the handshake: unauthorized, expired, tampered, or wrong-swarm keys are rejected with `Unauthorized`. HTTP responses validate `Host` headers strictly (preventing Host-header injection into generated endpoints) and include `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and `X-Frame-Options: DENY` on HTML. Standalone HTML also ships with a strict Content-Security-Policy meta tag (`default-src 'none'`).

## Public `/status.json`

`GET /status.json` is served with `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and `Access-Control-Allow-Origin: *`. It uses `publicStatus()` (`swarm/gateway.mjs`). The intentionally public fields are:

- `players`: per-player `name`, `publicKey` (the player's own identity key, shown for verification), `keetId`, `sourceGame`, `via` (`direct` or `dht`), `rttMs`, and `kbps`.
- `rooms[].members`: room membership for each room.
- `recentEvents`: the recent join, ID, switch, transfer, and leave feed.
- `workers[].renderHistory`, `throughput`, `uptimeSec`, and `totals`: aggregate and per-worker performance counters.
- Swarm, slot, layer, and room summary counts (`activeUsers`, `totalSlots`, `usedSlots`, `freeSlots`, `layers`, `rooms` capacity and history).
- Per-worker stats: `id`, `layerId`, `via`, `activeSlots`, `maxSlots`, `meanRenderMs`, `painted`, and `healthy`.

The following are stripped and verified absent by `swarm/gateway.test.mjs`: client and worker IP addresses (including LAN `directAddr`), worker Ed25519 keys, invite tokens, internal session candidate lists, seeds, secret keys, and grant signatures.

## Player Identity & Game Transfer Security

- `identity.json` is written with mode `0600` inside the OS `userData` directory. It is never tracked and is gitignored (`identity.json` in both `.gitignore` and `.dockerignore`).
- Keet recovery phrases are **never persisted to disk**. They are used once, in memory, to sign a `deviceProof`. Only the delegated `deviceProof` and the app-local `deviceKeyPair` are stored.
- `pear-game-transfer/1` URIs (`pearsnake://transfer#...`, `doomswarm://transfer#...`) contain **only** the public identity, a session summary, and the Ed25519 / Keet v1 proof. They **never** contain private seeds or mnemonics.
- Electron `openExternal` for transfer links (`identity:open-transfer-uri` in `desktop/src/main/index.js`, validated by `isSafeTransferUri` in `desktop/src/main/identity.js`) strictly allows only `pearsnake://` and `pear://` schemes (max 4096 chars, no whitespace or control chars); all other schemes (`file://`, `https://`, `javascript:`, etc.) are rejected and covered by `desktop/test/desktop.test.js`.
- `GET /status.json`, `GET /events`, and `swarm/monitor.mjs` never expose client or worker IP addresses, worker public keys, invite tokens, or seeds. These are covered by the tests in `swarm/gateway.test.mjs` and `swarm/monitor.test.mjs`.

## Desktop (Pear / Electron) build security

- `desktop/package.json` is committed with `"upgrade": ""`, so no real `pear://` upgrade key is ever stored in git.
- `UPGRADE_KEY=pear://<key>` is accepted only at build time. `desktop/scripts/pear-build.js` writes it into `package.json` for the duration of the build and restores the original file in a `finally` block. If a build is killed hard, verify with `git diff desktop/package.json` and restore the empty string before committing.
- Child processes started by the desktop build scripts run with `scrubBuildEnv()` (`desktop/scripts/env.js`). It removes signing, notarization, cloud, and registry credential variables (for example `APPLE_*`, `CSC_*`, `GH_TOKEN`, `GITHUB_TOKEN`, `AWS_*`), so an unsigned build cannot pick them up.
- Builds are unsigned (`identity: null`, `gatekeeperAssess: false`) and `publish: null`. Verify the `SHA256SUMS` of any artifact you distribute.

## Operator deployment checklist

- [ ] `git status` shows no `dist/`, `build/`, `*.key*`, `*.keys.json`, `swarm-join.txt`, or `identity.json`.
- [ ] `dist/` and `build/` live on a disk you control, and keys have mode `0600`.
- [ ] Gateway published with `--local-only`, or with `--no-public-client` when serving invite-only remote players over the network.
- [ ] `--public-dht` and `--public-url` used only for swarms you mean to expose; reverse proxy terminates TLS.
- [ ] `UPGRADE_KEY` supplied only in the build environment; `desktop/package.json` still reads `"upgrade": ""`.
- [ ] Root key stored offline; only per-node keys are distributed.
