# Distributed Doom

A reproducible distributed rendering engine for Freedoom (35 Hz) over **direct LAN TCP** and **HyperDHT**. It includes a **multi-user swarm** (up to four players per room, Co-op and Deathmatch with a live Solo switcher, Ed25519 swarm authorization, and a standalone WebGL2 HTML client with FSR 3-style and xBRZ upscaling), a Pear/Electron desktop client, and the original **simulated network lab**.

<p align="center">
  <img src="docs/media/doom_wan_recovery.gif" alt="DoomSwarm live transatlantic WAN split rendering and warm-spare handoff" width="640" />
</p>
<p align="center">
  <em>Live 90-tic physical WAN capture over public HyperDHT: <code>Mac arm64</code> (left tile) + <code>GCP South Carolina x86_64</code> (right tile, ~118 ms), switching live at tic 46 to a <code>GCP Frankfurt x86_64</code> warm spare (~22 ms) mid-muzzle-flash with 90/90 exact SHA-256 frame matches.</em>
</p>

<p align="center">
  <img src="docs/media/doom_wan_filmstrip.png" alt="Three-panel filmstrip of cross-architecture WAN split and live tic-46 warm-spare handoff" width="840" />
</p>

> **Real multi-user swarm, plain HTML client & Pear Electron desktop app:** see **[SWARM.md](SWARM.md)** (`./start.sh --swarm`, `swarm/cli.mjs`, `dist/doom-client.html`, `desktop/`).
> **Live `btop`-style swarm monitor & Keet-compatible player identity:** `swarm/monitor.mjs` shows live worker slots, latency, rooms, players, and an event feed; players get a persistent Ed25519 identity (Keet v1 compatible) and can hand games off to `pear-snake` via signed transfer links. See **[SWARM.md](SWARM.md)**.
> **Simulated 6×6 compute matrix demo:** see **[FLEET.md](FLEET.md)** (`./start.sh --matrix`, `lab/matrix.py`). Simulated rows are single-host `tc netem` delay experiments.

## What the experiment means

The host is authoritative for input and advances Doom at its classic **35 tics per second**. Every renderer starts from the same pinned DoomGeneric build, Freedoom Phase 1 IWAD, fixed configuration, and E1M1 startup. For each logical tic the host sends one monotonically numbered command; workers execute each command once, in order, and return a correspondingly numbered indexed-color frame. A composed frame is valid only when both tiles are from the same tic and their 256-entry RGB palettes match. Late output may be discarded, but input commands are not skipped and frames or palettes from different tics are never mixed. The browser keeps the last complete frame through a miss; work/backlogs are bounded rather than silently dropping commands.

There are two distinct remote experiments:

- **`full`**: one remote worker renders and returns the complete 320×200 image (64,000 palette-index bytes) and one 768-byte RGB palette.
- **`split`**: left worker rasterizes columns 0–159 and right worker columns 160–319 (32,000 index bytes apiece); the host stitches the columns for each matching tic. These are clipped Doom rasterizers, not two copies rendering the full image and cropping it afterward. The engine is configured for full-width, high-detail projection so the two ranges form the original image.

`local` runs the same native full renderer as a reference. `recovery` renders both halves plus a warm right-hand spare that shadows the same ordered commands. Once a shadow frame is validated, the host can select it at a tic boundary. The spare is not a reset/restart and does not change the command timeline; its output can replace the right worker for subsequent tics.

### Why Compose and netem?

Compose and tc netem provide two controlled local testbeds, not evidence of real-world geography. Compose gives each renderer an isolated process/container and network namespace, while a Linux `tc netem` profile can delay selected worker-bound traffic. A paired left/right run therefore lets us observe how a slower tile affects complete-frame latency and tile skew while retaining a real stream protocol. The warm handoff experiment adds a continuously synchronized shadow so recovery can be exercised without restarting Doom or replaying into a different session. These techniques help test a distributed-systems hypothesis; one physical host cannot establish regional latency, cloud/GPU speedups, or behavior across real machines.

## Requirements

- **Node.js 22.13 or newer** (ES modules; unflagged `node:sqlite` in `session/quorum.mjs` requires 22.13+); dependencies are pinned in `package-lock.json` (`hyperdht`, `ws`). Run `npm ci` at the repository root.
- Native engine build: a C compiler, `make`-style toolchain as needed by your platform, `curl`, `tar`, `patch`, and `unzip`. `engine/build.sh` downloads SHA-256-verified pinned DoomGeneric and Freedoom source/data, then builds the headless worker and prepares the IWAD.
- Docker: Docker Engine with Compose v2 plugin and Python 3 for `lab/run.py`; for shaped profiles, Linux container networking with `tc`/`netem` (`iproute2`). See topology notes below. The lab image uses Node 22 and a pinned Debian snapshot.

No commercial Doom WAD is included or required. The build downloads Freedoom 0.12.1 and extracts `freedoom1.wad` locally; respect the licenses and attribution accompanying the upstream material. See [`engine/build.sh`](engine/build.sh), [`engine/worker.c`](engine/worker.c) (GPL-2.0-or-later notice), [`engine/doomgeneric.patch`](engine/doomgeneric.patch), and the upstream `LICENSE` and Freedoom `COPYING.txt`/`CREDITS.txt` copied into `build/` by the build. Generated binaries, archives, and WADs are not source files to commit.

## Build and run natively

From the repository root:

```sh
npm ci
sh engine/build.sh
```

This produces `build/doom-worker`, `build/freedoom1.wad`, and license/credit files. Native remote modes need a private DHT bootstrap and ready-key files for workers. Start the private bootstrap and workers using the transport CLIs, then launch the viewer or benchmark with their environment configured. For example, each worker is started with its fixed role (`full`, `left`, or `right`; the warm spare also uses role `right`), `DHT_BOOTSTRAP`, and a `READY_FILE`; the published key files go in `STATE_DIR` as `full.key`, `left.key`, `right.key`, and optionally `spare.key`. The session reads those keys and connects to the private DHT. In the native `session/` and `lab/` paths, no public bootstrap defaults are assumed.

The current session/CLI interface is:

```sh
MODE=local node session/bench.mjs --frames 200
MODE=full DHT_BOOTSTRAP=127.0.0.1:49737 STATE_DIR=/tmp/doom-state node session/bench.mjs --frames 200 --paced
MODE=split DHT_BOOTSTRAP=127.0.0.1:49737 STATE_DIR=/tmp/doom-state node session/bench.mjs --frames 200 --output split.json
MODE=recovery DHT_BOOTSTRAP=127.0.0.1:49737 STATE_DIR=/tmp/doom-state node session/bench.mjs --frames 200 --switch-at 100
```

Start a playable local viewer with `MODE=local node app/server.mjs`, then open <http://127.0.0.1:8080/>. Remote viewer runs require the corresponding workers and `DHT_BOOTSTRAP`/`STATE_DIR`, for example `MODE=split DHT_BOOTSTRAP=127.0.0.1:49737 STATE_DIR=/tmp/doom-state node app/server.mjs`. `HOST` defaults to `127.0.0.1`, `PORT` to `8080`. Choose `local`, `full`, `split`, or `recovery` at launch. Recovery mode exposes a UI switch for the warm spare. There is one browser controller session at a time.

A native split setup on one machine, in separate terminals (paths are examples):

```sh
DHT_HOST=127.0.0.1 DHT_PORT=49737 node transport/bootstrap.mjs
ROLE=left  DHT_BOOTSTRAP=127.0.0.1:49737 READY_FILE=/tmp/doom-state/left.key  node transport/worker.mjs
ROLE=right DHT_BOOTSTRAP=127.0.0.1:49737 READY_FILE=/tmp/doom-state/right.key node transport/worker.mjs
# full mode: ROLE=full ... READY_FILE=/tmp/doom-state/full.key
# recovery: also ROLE=right ... READY_FILE=/tmp/doom-state/spare.key
```

For this single-machine setup, `DHT_HOST=127.0.0.1` makes the bootstrap both bind and advertise loopback, matching `DHT_BOOTSTRAP=127.0.0.1:49737`. `DHT_HOST` must be a specific IPv4 address (not `0.0.0.0`); without it the bootstrap advertises the machine's first non-loopback IPv4 address instead. Keep the bootstrap running while the workers and the session run.

Engine and WAD paths can be overridden with `DOOM_ENGINE` and `DOOM_WAD`; otherwise `build/doom-worker` and `build/freedoom1.wad` are used.

## Docker lab and network profiles

`lab/run.py` (Python 3, Docker Engine with Compose v2) generates a throwaway Compose project with a random name and a private internal `/24` data network, builds the image (unless `--image` is given), runs, and always tears down with `docker compose down --volumes --remove-orphans`, removing only the image it built. No global prune is performed.

```sh
python3 lab/run.py bench --mode split --profile cross-region --frames 200 --output split.json
python3 lab/run.py bench --mode split --profile same-region --frames 200 --paced
python3 lab/run.py bench --mode recovery --profile cross-region --frames 200 --switch-at 100
python3 lab/run.py view  --mode split --profile building --port 8080   # http://127.0.0.1:8080/, Ctrl-C stops
python3 lab/run.py bench --mode full --dry-run                         # print plan + Compose JSON, no Docker
```

Colima is optional; this project does not require it. If you use Colima, give the VM a named profile and point the Docker CLI at that profile's socket explicitly on each invocation, for example:

```sh
colima start --profile doomlab --activate=false
DOCKER_HOST=unix://$HOME/.colima/doomlab/docker.sock python3 lab/run.py bench --mode split --profile cross-region --frames 200 --output split.json
```

Options: action `bench` (default) or `view`; `--mode local|full|split|recovery` (default `split`); `--profile local|building|same-region|cross-region` (default `local`); bench-only `--frames` (default 120), `--paced`, `--switch-at` (recovery only), `--output`; view-only `--port`, `--menu`, and `--open`; plus `--subnet 172.x.y.0/24`, `--image`, `--dry-run`.

Known limitation: a 100 ms round trip (the `cross-region` profile's added delay, each way) can by itself miss the 100 ms soft display deadline, because a far-tile frame needs at least one full round trip plus worker time, while commands are issued on a 35 Hz schedule. Individual late frames are counted as deadline misses. A sustained backlog can fill the bounded in-flight window; a paced run then stops with `failure.stage: "window"` and a nonzero exit. That is a measured, bounded backlog failure, not a pass. The default examples above therefore use unpaced `cross-region` runs and a paced `same-region` run.

Topology: `bootstrap` (private DHT), `driver` (benchmark or `app/server.mjs`), one worker per role (`full`; or `left`+`right`; recovery adds `spare` with role `right`), and for `view` a `viewer` forwarder (`lab/front.mjs`) published only on `127.0.0.1`. Containers drop all capabilities; shaped containers get `NET_ADMIN`, and the bench driver gets `NET_RAW` for supplemental ICMP probes.

Profiles add a synthetic one-way `netem` delay per worker link, applied in both directions by `lab/shape.sh` with per-destination filters (bootstrap/DNS traffic is not delayed): `local` 0 ms, `building` 1 ms, `same-region` 8 ms, `cross-region` 50 ms. Exceptions: in `split`+`cross-region` the left link uses 1 ms so the right tile is the slow one; in `recovery` the left and spare links use at most 1 ms and only the primary right link gets the profile delay. The report gains a `network` block with `simulated: true`, configured `eachWayMs`/`addedRttMs` per link, and probe `measurements` from `lab/probe.mjs`. These names are labels for delays, not real places.

## Setup menu and starter

`./start.sh` launches the Docker setup menu from any directory; the lab command it wraps is documented in `lab/README.md`:

```sh
./start.sh --swarm         # Real multi-user Docker swarm + standalone dist/doom-client.html + dist/doom-node.mjs
./start.sh --swarm --public-dht  # Same; gateway joins the public HyperDHT and the host bridge writes dist/swarm-join.txt
./start.sh                 # Demo mode: Docker view --menu; opens the browser after the viewer is ready
./start.sh --no-open       # print the URL only
./start.sh --port 8090     # host loopback port (default 8080)
./start.sh --matrix        # Demo mode: simulated 31-preset placement x strategy matrix (lab/matrix.py); see FLEET.md
./start.sh --local         # Demo mode: explicit native single-setup viewer (ONE setup, no menu, no Docker)
```

`--swarm` runs the real multi-user containerized worker pool (`lab/swarm.py`, documented in [SWARM.md](SWARM.md)): workers use direct TCP on the local bridge (bypassing the DHT unless `--public-dht` is requested), users pack into container layers (`--workers`, `--slots`, `--scale 2`), and host artifacts (`dist/doom-client.html`, `dist/doom-node.mjs`, signed keys) are written automatically. `--matrix` opens the simulated 31-cell fleet matrix (every simulated cell is labelled SIMULATED; run `python3 lab/matrix.py --dry-run` first to inspect without Docker). The default, `--local`, and `--port` demo behaviors are unchanged.

The starter runs in the foreground; Ctrl-C stops the lab and removes its Compose project. It prints the URL. If Docker is unavailable on macOS and Colima is installed, the starter may use a dedicated `doomlab` Colima profile started with `--activate=false` and an explicit `DOCKER_HOST` (it never changes the global Docker context). An explicit Docker host or context that is unreachable is reported as an error rather than overridden. It does not silently fall back to local mode while calling it multi-setup. The underlying command is `python3 lab/run.py view --menu [--open] [--port N]`; see [`lab/README.md`](lab/README.md).

The viewer's **Setup** menu sits in the toolbar. It lists the fixed presets from `/setups.json`; choosing one and pressing **Apply and restart level** opens a new session on that setup. The button and hint warn that this restarts the level.

Presets (each is fixed in the lab):

- **Local** (`local`): one engine in the driver, no added link delay. This is the default.
- **Building** (`building-full`), **Region** (`region-full`, `region-split`): added round-trip delays of 2 and 16 ms.
- **Cross-region** (`cross-split`, `cross-recovery`): the right-hand worker carries 100 ms added RTT; the left and warm spare carry 2 ms.

Choosing a setup restarts the timeline at map start on that preset. It opens a new session and does not reconfigure a live network or migrate world state. The browser discards frames from the previous connection.

Recovery's **Use warm spare** button is a separate action: it recovers warm in place. The running session switches to the spare on the same timeline and keeps simulation state; it is not a restart.

**Mouse look** is in the toolbar, off by default. Press it, then click the game view to capture the pointer. Mouse movement turns the view horizontally only (classic Doom style, no vertical look). **Esc** or the browser's own release returns the cursor. Opening the menu releases game controls.

Live menu acceptance is opt-in: `test/menu.integration.test.mjs` runs against a running `view --menu` when `DOOM_MENU_URL` is set.

## Play, benchmark, and recover

The browser's keyboard/buttons send input to the authoritative controller. Input is sampled on the fixed 35 Hz schedule, and browser paint acknowledgements prevent an unbounded presentation queue. If an update is late, the last whole, complete image is held rather than displaying stale or mismatched tiles. In `recovery` mode, use the spare switch after the warm shadow is ready; the switch affects new tics and does not reset simulation state.

The benchmark command accepts `--frames N`, optional `--paced`, optional `--switch-at N` (recovery mode only), and optional `--output path`; absent an output path it writes JSON to stdout. Runs are bounded to 1–4096 frames. It generates an input script once, runs the selected mode, then replays exactly those commands against a fresh local full renderer and compares both palette and index bytes frame by frame. A report's `verification.matches` is meaningful only for that particular executed report; it does not imply other modes, machines, builds, or unrun tests pass. A mismatch or benchmark failure exits nonzero.

### Quorum controller failover (3 voters)

The input log can be made fault tolerant with three voter processes backed by SQLite WAL, so a controller can die and a successor can take over without losing or reordering inputs:

- `session/quorum.mjs`: voter processes and the quorum client. Each input tic is written to a majority (2 of 3) and every write is epoch-fenced; a stale controller gets `StaleEpochError`.
- `session/quorum-controller.mjs`: the controller process. A takeover starts a new epoch and replays the committed log.
- `test/quorum-failover.test.mjs`: run with `node --test test/quorum-failover.test.mjs`.
- `scripts/bench-quorum-failover.mjs`: run with `node scripts/bench-quorum-failover.mjs [--reps N] [--frames N] [--kill-at N] [--output PATH]`. Each rep starts three real voters, SIGKILLs controller #1's process group (controller #1 and its `doom-worker` child) plus voter 0, takes over at epoch 2, and checks every frame's SHA-256 against an uninterrupted local engine. It also runs a 4-player 26 B/tic burst and an `MSIM` replay check. Output is sanitized JSON.

### WAN recovery frames and filmstrips

`scripts/capture-wan-frames.mjs` captures per-frame RGB24 frames and timing metadata from a live recovery session outside timed benchmarks (`--doom-repo` defaults to this checkout; `--out-dir PATH` is required). `scripts/render-wan-media.py --frames-dir PATH` renders those frames into the GIF/MP4 and paper filmstrip (`--left-name`, `--right-name`, `--spare-name`). These are visualization tools, not measurements.

This shows failover on one machine with real processes. It does not measure real network partitions or multi-host failover.

### Read the measurements carefully

Benchmark time uses the controller's local monotonic clock, never clocks synchronized across containers. `latencyMs` is application command-to-frame completion elapsed time. In split/recovery reports, left/right response timings measure each tile's command-to-response duration and `skewMs` is the difference between tile arrival times. These are not independent one-way network-delay measurements or a promise of physical input-to-photon timing. The paced run schedules commands at 35 Hz, permits a bounded in-flight pipeline, reports issue lateness and frame deadline misses relative to a 100 ms soft display deadline, and has a separate 2 s response watchdog. Unpaced mode is a throughput/response experiment, not 35 Hz play. Frame rate is completed frames divided by the measured interval; verify results and failure/incomplete counts alongside throughput rather than treating a headline rate as proof of speedup.

## Scope and limitations

- **Video-only (no audio path):** Both single-player (`STEP`) and up to 4-player Co-op/Deathmatch (`MSTEP`) sessions synchronize gameplay and indexed video frames only; there is no audio streaming path.
- **Emulated lab vs. physical WAN runs:** The Docker/`tc netem` presets (`lab/run.py`, `lab/matrix.py`) run on one machine with synthetic delay for repeatable controls and should never be conflated with geographic performance. Separately, the engine and HyperDHT transport have been exercised over the live public internet across real machines behind NAT (pairing `arm64` macOS with `x86_64` Linux cloud workers across Europe, North America, and Asia with `100%` exact frame SHA-256 agreement, `0/120` deadline misses within Europe at `21.8 ms` p50, and live transatlantic US → EU warm-spare handoff from `119.8 ms` to `21.5 ms`).
- **Remaining limits:** The 3-voter SQLite quorum failover (`session/quorum.mjs`) is currently benchmarked as separate OS processes on one host rather than across wide-area partitions; automatic wide-area worker discovery/placement and large-scale adversarial peer churn remain out of scope.

## License and security

- The project is licensed under **GPL-2.0-or-later**. See [LICENSE](LICENSE) for the GPL-2.0 text and [NOTICE](NOTICE) for third-party notices (DoomGeneric, GPL-2.0; Freedoom Phase 1, BSD-3-Clause) and the SPDX notes for individual files.
- Security policy, vulnerability reporting, and the operator deployment checklist are in [SECURITY.md](SECURITY.md). Report vulnerabilities through the repository's security advisories, not public issues.
