# Fleet compute matrix guide

This guide covers the fleet matrix: six placements (rows) by six strategies (columns), per-worker provenance, ACK-tracked painted usage, benchmark checks, and real-machine deployment. Read the labels before the numbers.

## Read this first: what is and is not proven

- **Simulated rows are delay experiments on one host.** `container`, `building`, `region`, `remote-region`, and `mixed` run as Docker workers on one Docker host, with a fixed symmetric `tc netem` delay added per worker link. The `building` row is named for same-building hardware but is **simulated**: its delay is a label, not a physical location.
- **Real multi-host & swarm deployments live in [SWARM.md](SWARM.md).** Real deployments use `swarm/cli.mjs`, `lab/swarm.py`, and the distributable `doom-node.mjs` with signed Ed25519 keys. Same-machine/LAN workers bypass the DHT over direct TCP; remote nodes join the default public HyperDHT. Separate physical WAN runs across real machines are summarized in [README.md#scope-and-limitations](README.md#scope-and-limitations), not in this guide.
- **Every bench result is for the run that produced it.** A `verification.matches` value applies only to that report. It says nothing about other strategies, placements, machines, or builds.
- **Latency is not geography.** A geographically close worker is not guaranteed to be the fastest usable one. Policy ranks workers by measured use and latency, not by placement label.
- No numbers in this guide are results. Run the commands yourself to produce them.

## The matrix (six by six)

Rows are placements. Columns are strategies. A cell is an available preset, or "—" (not configured for that row).

| Placement (row) | full | split | tiles | race-full | race-tiles | adaptive |
|---|---|---|---|---|---|---|
| `local` (local, reference) | ✓ | — | — | — | — | — |
| `container` (simulated) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| `building` (simulated) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| `region` (simulated) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| `remote-region` (simulated) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| `mixed` (simulated) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |

- Simulated: 5 rows × 6 columns = 30 presets. Local: 1 preset (`local-full`). **Total: 31 presets**, matching `python3 lab/matrix.py --dry-run` (`local-full`, `<placement>-<strategy>` for the rest, e.g. `region-race-tiles`, `mixed-adaptive`).
- The untagged presets (`local`, `building-full`, `region-full`, `region-split`, `cross-split`, `cross-recovery`) from the Docker menu remain unchanged. Default selection is unchanged.
- Real swarm deployments are managed via `swarm/cli.mjs` and `./start.sh --swarm` (see [SWARM.md](SWARM.md)) and are separate from the 31 simulated cells.

Placement data is in `fleet/placements.json`, the shared source for placement labels, strategies, delays, and the real-validation notes.

### Strategies (columns)

| Column | Tiles | Candidates | What it does |
|---|---|---|---|
| `full` | 1, fixed | 1 per slot | One worker renders the whole 320×200 frame. |
| `split` | 2, fixed | 1 per slot | Left `x0-160` and right `x160-320` render clipped columns. |
| `tiles` | 3, fixed | 1 per slot | Three fixed tiles at `floor(i*320/3)` boundaries. |
| `race-full` | 1 | ≥2 on the slot | Race two or more full-frame workers; the first compatible normalized frame wins. |
| `race-tiles` | 2 | ≥2 on some slots | Race tiles per slot; first compatible normalized frame per slot wins. |
| `adaptive` | 2 | ≥2 on some slots | Race, then retire slow or non-contributing workers. |

Role strings are `full`, `left`, `right`, or `x<start>-<end>` (half-open absolute columns, `0 <= start < end <= 320`). In `split`, left is the near worker and right is the far worker in `mixed`.

### Placements (rows)

Simulated delays are added **one way, symmetrically**, to each driver↔worker link (both directions). Round-trip added latency is twice the one-way value.

| Key | Kind | Added one-way | Added RTT | Notes |
|---|---|---|---|---|
| `local` | local | 0 ms | 0 ms | Native full renderer in the driver. No netem. |
| `container` | simulated | 0 ms | 0 ms | Separate containers, no added delay. |
| `building` | simulated | 1 ms | 2 ms | Labelled simulated even for same-building hardware. |
| `region` | simulated | 8 ms | 16 ms | Regional delay label only. |
| `remote-region` | simulated | 50 ms | 100 ms | Applied to every worker link. |
| `mixed` | simulated | alternating 1 ms / 50 ms | — | Parity rule: candidate `j` of slot `s` is near when `(s+j)` is even, else far. Every slot with 2+ candidates gets one near and one far. |

A 100 ms RTT alone can exceed the 100 ms soft display deadline, because a far-tile frame needs a full round trip plus worker time, while commands are issued at 35 Hz. Misses are counted, not hidden. See the [Docker lab limitation note](README.md#docker-lab-and-network-profiles).

### Mixed and full pins

- `mixed` rows assign near/far per the parity rule above. `full` has one slot, so a fixed `full` cell uses exactly **one** candidate. It never runs a simultaneous mix of near and far workers for `full`.
- Mixed cells in race or adaptive columns get one near and one far member per racing slot, so the race is genuinely between a near and a far candidate.

### Kinds

- **`local`**: the driver's own native renderer. Reference only.
- **`simulated`**: Docker workers with added delay on one host. Includes `building`.
- **`real`**: separate machines you operate, configured via `swarm/cli.mjs` (see [SWARM.md](SWARM.md)). Label as real only after you have run it on those machines.

Every cell and label in the UI shows its kind.

## Viewer: choosing a cell

The **Setup** map in the viewer is a grid of placement rows × strategy columns. Available cells can be selected; unavailable ones are marked "not configured". Selecting a cell and pressing **Apply and restart** restarts the level on that preset at map start. The restart is shown as a restart, and no result is displayed for it.

While a fleet preset runs, the HUD shows:

- **Latest painted contributors** for the frame (tile ranges and candidate labels).
- **Per-peer counters**: sent, received, painted/wins, frame bytes, painted bytes, failures, latest and mean latency, and RTT where available.
- **Unused bytes** per peer, computed as received frame bytes minus painted bytes (frame bytes that did not reach a painted frame). The viewer shows this in MB.

Painted provenance is exact. The browser calls `session.painted(seq, contributors)` **only when the matching ACK arrives** for that exact sent frame (`app/controller.mjs`). It never counts the latest completed frame as painted. The server emits `{type:'fleet',seq,used,stats}` on the current connection after paint, throttled to at most 5 Hz (immediate on the first event). Paths and public keys are never sent to the browser; only candidate IDs and labels are.

### Restart behavior

- **Topology menu (Setup map / dropdown): restart.** Choosing a different preset restarts the level at map start on the new topology. Progress is lost; the network is not reconfigured live.
- **Adaptive, racing, and worker updates: no restart.** Retiring slow workers, racing candidates, and `updateCandidates` replacements happen inside the running session. A reconnect happens only once the session is proven caught up, and retired workers are not re-admitted. A `strategy` or `tileCount` change is rejected and requires a restart.

## Benchmark: `fleet/bench.mjs`

```sh
node fleet/bench.mjs --config PATH [--frames N] [--paced] [--deadline-ms N] [--output PATH]
```

`node fleet/bench.mjs --help` lists:

- `--config PATH` (required): fleet config JSON. Strategy and candidates come from the file; keys are read only by the fleet session.
- `--frames N`: 1..1024, default 140.
- `--paced`: 35 Hz with up to 16 outstanding frames. Without it each frame is awaited before the next.
- `--deadline-ms N`: soft display deadline measured from scheduled issue, 1..2000, default 100. Misses are reported, not fatal.
- `--output PATH`: write the JSON report to PATH (otherwise stdout).
- Environment: `DHT_BOOTSTRAP` (required, private bootstrap), `DOOM_ENGINE` and `DOOM_WAD` for the local full reference.
- Exit status is 1 on failure or any verification mismatch.

**Exact full-reference replay.** The bench generates one deterministic command log, runs the fleet session on it, and replays exactly those commands through a fresh local full engine built from the same binary. Every completed frame is compared byte-for-byte (palette and indexed pixels). `verification.matches` is the outcome of that comparison for that run only. Benchmark frames are labelled `benchmark` (`browserPaint: false`); a benchmark ACK is not browser paint.

Reading the output: `elapsedMs` is the max of tile arrivals from issue; `skewMs` is max minus min of tile arrivals. Use percentiles (p50/p90/p99) per row and column over repeated runs, and report failures and incomplete counts next to the headline. Race work cost is renders issued per painted frame; racing multiplies work by candidate count.

## Config file

```json
{
  "strategy": "race-tiles",
  "tileCount": 2,
  "candidates": [
    { "id": "north-a", "label": "North A", "location": "rack 1", "slot": 0, "keyFile": "/absolute/path/north-a.key" },
    { "id": "north-b", "label": "North B", "location": "rack 2", "slot": 0, "key": "64-hex-chars..." }
  ]
}
```

- At most 64 candidates. `id`, `label`, `location`, and paths must be safe strings. `keyFile` must be an absolute, normalized path without traversal. Each candidate uses `key` **or** `keyFile`, not both.
- Public keys are operator-supplied. There is no public bootstrap default and no unconsented worker.
- Candidate updates are allowlisted by the local config. A remote peer cannot choose paths or key identity.

Preset wiring (for the viewer) in `DOOM_SETUPS`:

```json
{ "id": "...", "mode": "fleet", "fleetFile": "/abs/config.json",
  "matrix": { "placement": "building", "strategy": "race-tiles", "kind": "simulated" } }
```

`fleetFile` is private and stripped from `GET /setups.json`; only the `matrix` tag is public. `DOOM_MATRIX_FILE` (server-only) may point to a manifest JSON. Exactly one configuration source may be set.

## Launch: matrix, simulated

```sh
./start.sh --matrix [--port N] [--no-open]     # Docker lab, 31-cell simulated matrix menu
python3 lab/matrix.py [--port N] [--open] [--dry-run] [--image IMAGE] [--subnet CIDR]
```

- `./start.sh` with no option keeps the existing Docker setup menu (`lab/run.py view --menu`). `--local` keeps the native single-setup viewer. Both are unchanged.
- **Dry run first.** `python3 lab/matrix.py --dry-run` prints the plan (project, services, networks, `tc` bands, mounts, and the 31 presets) without Docker.
- Colima: use an explicit profile, never a global context change:
  `DOCKER_HOST=unix://$HOME/.colima/doomlab/docker.sock python3 lab/matrix.py --dry-run`
  `./start.sh --matrix` may use the dedicated `doomlab` Colima profile on macOS for that run only; an unreachable explicit Docker setting is an error, not a silent fallback.
- Workers are reused across exclusive sessions by their (role, one-way delay, replica) key. Race candidates within one cell always have distinct workers, so do not assume one container per listed candidate.
- Config files are generated as mounts; readiness keys come from the actual worker containers.
- Teardown: Ctrl-C stops the lab and removes its Compose project.

## Live route reversal: `lab/swap_latency.py`

Swaps the simulated one-way delays of two same-role race workers (one near, +1 ms; one far, +50 ms) while both keep streaming. No restarts, no new containers, no published ports.

```sh
python3 lab/swap_latency.py --project doomlab-matrix-<16 hex> --near <role>-d1-r<N> --far <role>-d50-r<M> [--dry-run | --restore]
```

- `--project` must be a running `doomlab-matrix-<16 hex>` Compose project in your Docker context. Its Compose config (label `com.docker.compose.project.config_files`) must be a regular file under the OS temp directory (`tempfile.gettempdir()`, e.g. macOS `/var/folders/...`) or `/tmp`, and it must describe the current matrix topology.
- Worker IDs use the grammar `<role>-d<delay>-r<replica>`, checked against the Compose services. Only near = +1 ms and far = +50 ms are accepted. Delays come from the validated config, not from the command line.
- `--dry-run` prints the `docker exec` plan and changes nothing. `--restore` reapplies baseline delays from the config.
- **Selection IDs:** take the exact IDs from `python3 lab/matrix.py --dry-run` (the services list) for the cell you launched. Do not guess them.

## Slowing or replacing one worker

- **Replace one worker without restart:** add a candidate for the same slot via `updateCandidates` (fleet session), remove the old one from the local config, and keep viable candidates. Reconnects happen only when the session is caught up.
- **Slow one worker:** raise the delay for that worker's band with the same per-destination `tc` mechanism as `lab/shape.sh`, or use `swap_latency.py` for a near/far pair. These are local, opt-in commands; the browser cannot control Docker.

## Real deployment: `swarm/cli.mjs` and `SWARM.md`

Real authorized deployments use the swarm system in [`SWARM.md`](SWARM.md) (`./start.sh --swarm`, `node swarm/cli.mjs init|issue-node|issue-client|export-server|build-client|node|gateway|dht-bridge`). It supports both direct LAN TCP (bypassing the DHT on the same machine/building/LAN) and the default public HyperDHT for remote peers, with Ed25519 capability grants and a standalone plain HTML client.

## Acceptance tests (opt-in)

Default test run skips live acceptance:

```sh
npm test                                              # pure unit and helper tests
```

Native fleet convergence (needs a built engine; run `npm ci` and `sh engine/build.sh` first):

```sh
DOOM_FLEET_NATIVE=1 node --test test/fleet-native.integration.test.mjs
```

It covers full, split, 3-way tiles, and race-tiles/adaptive with a slow incumbent and a late authenticated fast candidate. Exact bytes over 240 tics; the 4 cases all use real engine processes. Overrides: `DOOM_ENGINE`, `DOOM_WAD`.

Matrix acceptance (needs a running matrix viewer):

```sh
./start.sh --matrix --no-open                         # or: python3 lab/matrix.py --port 8080
DOOM_MATRIX_URL=http://127.0.0.1:8080 node --test test/fleet.integration.test.mjs
```

Optional: `DOOM_MATRIX_CELLS=region-tiles,mixed-adaptive` (subset), `DOOM_MATRIX_FRAMES` (default 20 per cell), `DOOM_MATRIX_RETIRE_MS` (default 15000). A passing run is required before claiming convergence for any cell. **No such run is recorded in this guide, so no cell is claimed converged.**

## Limits to keep in mind

- Simulated rows do not establish physical same-building, regional, or WAN behavior. Separate physical WAN runs are described in [README.md#scope-and-limitations](README.md#scope-and-limitations).
- Containers on one host share CPU, memory, kernel, and network; their timing is correlated.
- Benchmark and browser paint differ: benchmark frames are benchmark-contributed; browser paint counts only on its own ACK.
- Late joins are bounded by the replay prefix (default 8192 commands). A join beyond it is rejected, not silently wrong.
- Race and adaptive results depend on worker speed and randomness. Repeat runs before drawing conclusions.
- No GPU or cloud acceleration is claimed.
- No custom TURN or WebSocket relay server is provided. In swarm mode, public HyperDHT supplies NAT hole punching and relay fallback. Private-DHT lab runs assume directly reachable lab links and do not traverse NAT.
