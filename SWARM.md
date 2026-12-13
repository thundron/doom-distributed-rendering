# Distributed Doom Swarm Guide

This guide covers the **multi-user swarm mode**. The single-player demo lab (`./start.sh`, `--local`, `--matrix`) is documented in [README.md](README.md) and [FLEET.md](FLEET.md).

## What the swarm provides

| Capability | Swarm mode (`./start.sh --swarm`, `lab/swarm.py`, `swarm/cli.mjs`) |
|---|---|
| **Players & rooms** | Up to four players per room. Co-op and Deathmatch rooms use deterministic lockstep with colored Doomguy slots (Green, Indigo, Brown, Red). Late joiners catch up silently from a replay prefix. A **Solo / Co-op / Deathmatch** switcher in the client changes mode live. |
| **Transport** | Direct TCP between gateway and workers on the local Docker bridge (`via: "direct"`), with mutual Ed25519 challenge-response. Optional HyperDHT (`via: "dht"`) for remote peers when `--public-dht` is set. |
| **Authorization** | An Ed25519 swarm root (`swarm-root.key.json`) signs node, sub-swarm, and client grants. Unauthorized peers are rejected at the handshake. |
| **Distribution** | Workers advertise `maxSlots`. `swarm/scheduler.mjs` packs users into the lowest-latency layer (`layer-0`) and spills into `layer-1`, `layer-2`, ... Split and tile strategies place each user's tiles on distinct containers when possible. |
| **Node rendering** | `--scale 1` (320×200), `2x1` (160×200), `2` (160×100). At `2` the C rasterizer skips odd columns and rows while preserving tile-split equivalence. Palette caching in the v2 wire format reduces frame payloads. |
| **Client** | One standalone HTML file, `dist/doom-client.html`, with no external dependencies. It works over `file://` and embeds endpoints plus a signed client invite. |
| **Client upscaling** | WebGL2 pipeline with four passes: optical-flow estimation (Pass 1), **edge-aware 5x5 bilateral flow smoothing** (Pass 2), **FSR 3-style EASU + TAAU** or **xBRZ + TAAU** super-resolution (Pass 3), and presentation with FSR 3-style optical-flow frame interpolation plus **RCAS** sharpening (Pass 4). Upscaler choices: `nearest`, `bilinear`, `cas` (FSR 3-style EASU + TAAU + RCAS), and `xbrz`. Frame generation: `off`, `blend`, `motion` (optical flow), and `extrapolate` (flow plus live yaw). Canvas2D fallback when WebGL2 is unavailable. |
| **Desktop** | `desktop/` is a Pear-distributed Electron client (`DoomSwarm`) with an embedded Bare sidecar. It connects over HyperDHT and prefers direct LAN WebSocket. It can also spawn an ad-hoc local node. |

---

## Quick start

```sh
# Same network (LAN / direct TCP), plain HTML client, gateway on 0.0.0.0:
./start.sh --swarm --workers 4 --slots 4 --port 8081 --scale 2 --strategy split --mode coop

# Gateway on loopback only (nothing reachable from the LAN):
./start.sh --swarm --workers 4 --slots 4 --port 8081 --local-only

# Remote players: public HyperDHT (desktop client, no tunnel):
./start.sh --swarm --workers 4 --slots 4 --port 8081 --public-dht

# Remote players: plain HTML client behind your own TLS endpoint:
./start.sh --swarm --workers 4 --slots 4 --port 8081 --public-url wss://<your-tunnel-host>/play
```

`./start.sh --swarm` accepts `--workers N` (1-64, default 4), `--slots N` (1-16, default 4), `--scale 1|2x1|2` (default 2), `--strategy full|split|tiles|race-full|race-tiles|adaptive` (default split), `--mode solo|coop|deathmatch` (default `coop`), `--public-dht`, `--local-only`, `--no-public-client`, `--public-url URL` (`ws://` or `wss://`), `--port N`, `--no-open`, and `--no-tui` (disables the terminal dashboard). Swarm-only options are refused outside `--swarm`.

The swarm runs inside an isolated `doomswarm-*` Compose project and never disturbs other Docker stacks. Host artifacts are written to `dist/`:

| File | Mode | Contents |
|---|---|---|
| `dist/doom-client.html` | `0600` | Standalone player page with endpoints, strict CSP, and a signed client invite. Gitignored; treat as a capability token. |
| `dist/swarm-join.txt` | `0600` | One-line `doomswarm://join#...` code for the desktop app. Written only with `--public-dht`. |
| `dist/doom-node.mjs` | `0755` | Single-file server. Useless without a keys file. |
| `dist/join-worker.keys.json` | `0600` | Signed worker key bundle for joining from elsewhere. |
| `dist/swarm-root.key.json` | `0600` | Operator root key. Keep it offline and private. |

### Live terminal dashboard (`swarm/monitor.mjs`)

A zero-dependency, `btop`-style terminal dashboard for the gateway:

- **Automatic:** `./start.sh --swarm` attaches it in an interactive terminal. Use `--no-tui` to disable it.
- **Standalone:** `node swarm/monitor.mjs --url http://127.0.0.1:8081` (add `--plain` for log-style output without the full-screen UI).
- **Host bridge:** with `--public-dht`, the bridge runs as `node swarm/cli.mjs dht-bridge --target ws://127.0.0.1:8081/play`; `./start.sh --swarm --public-dht` launches it automatically.
- **Shows:** per-container/worker slot bars; latency sparklines and painted-frame counts; active multiplayer rooms with a 1-hour catch-up history bar; connected players with verified identities, origins, RTT, FPS, and kb/s; and a real-time event feed (`+ JOIN`, `~ ID`, `~ SWITCH`, `⇄ XFER`, `- LEAVE`).
- **Data sources:** `GET /events` (Server-Sent Events, with a status snapshot followed by live event frames, capped at 16 listeners) and `GET /status.json` (polled as a fallback with reconnect backoff).
- **Privacy:** the monitor renders only short key fingerprints and local file paths. It never shows client/worker IP addresses, worker public keys, invite tokens, or seeds. See [SECURITY.md](SECURITY.md#player-identity--game-transfer-security).

The gateway also serves the client at `http://<host>:<port>/` and `/client.html?download=1` (disabled with `--no-public-client` for invite-only exposure), and sanitized public topology JSON at `/status.json`.

### Parametrized environment variables

- `DOOM_COLIMA_PROFILE` (default `doomlab`): macOS Colima fallback profile name used by `start.sh` and desktop Docker build scripts (never changes the global Docker context).
- `DOOM_GCC_IMAGE` (default `gcc:13-bookworm`): Docker image used by `desktop/scripts/build-engines.js` for Linux engine cross-builds.
- `DOOM_NODE_IMAGE` (default `node:22-bookworm-slim`): Docker image used by `desktop/scripts/pear-build.js --docker-linux` for Linux AppImage builds.
- `DOOM_CACHE_PREFIX` (default `doomswarm`): Docker build cache volume prefix used by `desktop/scripts/pear-build.js`.
- `PEAR_BIN`: optional explicit absolute path to the `pear` CLI executable.
- `UPGRADE_KEY=pear://<your-key>`: Pear upgrade link, injected only at desktop build time (never committed in `desktop/package.json`).

---

## Public HyperDHT, direct LAN, and the join code

- **Same machine, building, or LAN:** workers bind direct TCP and advertise `directAddr`. The gateway and clients dial direct first (`preferDirect: true`) with `transport/direct.mjs`, using `TCP_NODELAY` and no DHT traffic.
- **Remote peers:** when `directAddr` is absent or unreachable and DHT is enabled, peers connect over the public HyperDHT (`bootstrap: "public"`) with Noise-encrypted UDP hole punching plus handshake-bound grant verification.
- **Host bridge:** with `--public-dht`, `swarm/dht-bridge.mjs` runs on the host, outside the Docker VM, so remote peers can hole-punch. It writes the join code to `dist/swarm-join.txt` with mode `0600`.
- **Public URL:** with `--public-url`, the `wss://` endpoint is placed first in `dist/doom-client.html`, and the client falls back to LAN endpoints after a connect timeout.
- Each connection reports `via: "direct" | "dht"` in `/status.json` and in the client HUD.

### `/status.json` privacy

`GET /status.json` returns a sanitized public snapshot (`publicStatus()` in `swarm/gateway.mjs`) with `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, and `Referrer-Policy: no-referrer`. Worker `directAddr` IPs, worker Ed25519 keys, internal session candidate records, seeds, secret keys, and grant signatures are all stripped; see [SECURITY.md](SECURITY.md#public-statusjson).

---

## Player identity & game crossover (`pear-snake`)

DoomSwarm players have a **persistent local Ed25519 device identity** that can be reused across games, including the `pear-snake` game.

- **Storage:** `identity.json`, mode `0600`, in the OS `userData` directory for the desktop app (or the checkout for local dev scripts). Override the path with `PEAR_PLAYER_IDENTITY_FILE`. The file is gitignored and never tracked.
- **Keet compatibility:** wire-compatible with Holepunch `keet-identity-key` v1: SLIP-48 path `m/48'/5338'/0'/0'/0'`, `z32` identifiers, and the `ProofEncoding` v1 delegation chain.
- **Recovery phrases:** a mnemonic is used once, in memory, to sign a `deviceProof`, and is never written to disk. Only the delegated `deviceProof` and the app-local `deviceKeyPair` are stored.
- **Handoff tokens:** signed `pear-game-transfer/1` links, `pearsnake://transfer#...` or `doomswarm://transfer#...`, carry the public identity, a session summary, and the Ed25519 / Keet v1 proof. They let a player carry the same identity between DoomSwarm and `pear-snake`.
- **Identify on the gateway:** clients sign the gateway's challenge. Verified identities show in `/status.json`, `/events`, and the monitor. Forged or tampered signatures stay unverified.

### `scripts/keet-attest.mjs` (CLI)

Creates and checks Keet-compatible identity proofs without a network connection:

```sh
node scripts/keet-attest.mjs --bootstrap --device <hex|z32> (--mnemonic-stdin | --generate-test) [--scheme doomswarm|pearsnake]
node scripts/keet-attest.mjs --delegate --parent-profile <identity.json> --device <hex|z32> [--scheme doomswarm|pearsnake]
node scripts/keet-attest.mjs --verify <proof-or-attest-uri> [--device <hex|z32>]
```

- `--bootstrap` creates a device delegation from a 24-word BIP-39 phrase read from stdin (`--mnemonic-stdin`), or a disposable random test identity (`--generate-test`, which is **not** a real Keet account).
- `--delegate` derives a device proof from an existing `identity.json`.
- `--verify` checks a proof or attest URI, optionally against a specific device key.

See [SECURITY.md](SECURITY.md#player-identity--game-transfer-security) for the full security model.

## Desktop client (`desktop/`)

```sh
cd desktop
npm install
npm start                       # dev mode (syncs client/ then launches Electron)

# Build packages (macOS and Linux via Docker) into .pear-deployment/v0.1.0:
npm run pear:build:all

# macOS .dmg-only build (arm64 + x64), no Pear deployment:
npm run package:dmg

# Mint a Pear link once, then build with it for OTA updates, stage, and seed:
pear touch
UPGRADE_KEY=pear://<your-key> npm run pear:build:all
npm run pear:stage -- --link=pear://<your-key>
npm run pear:seed -- --link=pear://<your-key>
```

Build outputs (`pear:build:all`) are split into two places:

- `desktop/dist/v0.1.0/` — direct-download installers: `DoomSwarm-0.1.0-mac-arm64.dmg`, `DoomSwarm-0.1.0-mac-x64.dmg` (macOS `.dmg`), `DoomSwarm-0.1.0-linux-arm64.AppImage`, `DoomSwarm-0.1.0-linux-x64.AppImage` (Linux), plus `SHA256SUMS`. The directory is recreated on each build that produces installers (override with `--dist-dir=`).
- `desktop/.pear-deployment/v0.1.0/` — Pear `by-arch` bundle (`.app` for macOS + `.AppImage` for Linux) for `pear stage` / `pear seed`. Never contains `.dmg` files.

`UPGRADE_KEY` is written into `desktop/package.json` only while the build runs and is restored afterward. Players install with `pear install pear://<your-key>`, launch **DoomSwarm**, and paste the `doomswarm://join#...` code from `dist/swarm-join.txt`, or click a `doomswarm://join#...` link.

---

## Handing someone a server file and keys

```sh
# 1. Initialize a swarm root (or reuse dist/swarm-root.key.json from --swarm)
node swarm/cli.mjs init --dir ./my-swarm --bootstrap public

# 2. Export the single-file server
node swarm/cli.mjs export-server --out dist/doom-node.mjs

# 3. Issue signed keys for a worker (or --kind swarm for a sub-swarm)
node swarm/cli.mjs issue-node \
  --root my-swarm/swarm-root.key.json \
  --id alice-box --kind worker --roles '*' --max-slots 4 \
  --bootstrap public --out dist/alice-box.keys.json

# 4. Build a standalone plain HTML client for players
node swarm/cli.mjs build-client \
  --root my-swarm/swarm-root.key.json \
  --endpoint ws://<lan-ip>:8081/play \
  --fallback wss://<public-gateway>/play \
  --scale 2 --strategy split --out dist/doom-client.html
```

Note: the standalone `dist/doom-node.mjs` currently handles single-player `STEP` streams. For 4-player Co-op/Deathmatch remote nodes, run `transport/worker.mjs` instead.

Give the recipient `dist/doom-node.mjs` and their keys file:

```sh
node doom-node.mjs --keys alice-box.keys.json --check     # verify locally, no network or engine
node doom-node.mjs --keys alice-box.keys.json --engine /path/to/doom-worker --wad /path/to/freedoom1.wad
```

Tampered, expired, wrong-swarm, or unauthorized keys exit `1` locally and are rejected with `Unauthorized` at the gateway and workers. Live gateways also accept hot-joining authorized workers at `POST /api/workers/register` (Ed25519 grant plus a fresh timestamped signature).

---

## Verification

Run these from the repository root unless noted:

```sh
npm test                                   # Node unit and integration tests (node --test)
python3 -m unittest discover -s lab        # Python lab tests
bash test/start.test.sh                    # start.sh behavior, with stubbed Docker and Colima
cd desktop && npm test && npm run smoke    # desktop tests and smoke run
```

Opt-in live acceptance, which needs a built engine (`npm ci && sh engine/build.sh`):

```sh
DOOM_INTEGRATION=1 node --test test/integration.test.mjs   # end-to-end transport checks
DOOM_FLEET_NATIVE=1 node --test test/fleet-native.integration.test.mjs
```

Native rasterizer parity for the lower resolutions is checked by `engine/test_native.py`.

---

## Scope and limitations

- The swarm is a research setup. It has no audio path and makes no claim of production hardening. Read [SECURITY.md](SECURITY.md) before exposing it.
- Containers on one host share CPU, memory, and kernel, so timing from a single-host run does not represent real geographic latency.
- GPU upscaling runs in the player's browser or desktop client. Nothing in this repository claims cloud GPU acceleration.
