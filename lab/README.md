# Docker network lab

Requires Python 3, a Linux Docker Engine (native or VM) and Docker Compose v2 with `up --wait` and `wait`. Builds download the pinned Node image, Debian snapshot packages, npm dependencies, DoomGeneric and Freedoom. No outbound network is needed by the running benchmark. On macOS, if no Docker engine is already available, an isolated Colima profile avoids starting or changing the default profile:

```sh
colima start doomlab --activate=false --ssh-config=false --template=false --mount none --cpus 4 --memory 6 --disk 32
export DOCKER_HOST="unix://$HOME/.colima/doomlab/docker.sock"
docker version
```

Run from the repo root:

```sh
python3 lab/run.py bench --mode local --frames 120
python3 lab/run.py bench --mode full --profile local --frames 120
python3 lab/run.py bench --mode split --profile same-region --frames 120 --paced
python3 lab/run.py bench --mode recovery --profile cross-region --frames 120 --switch-at 61 --output recovery.json
python3 lab/run.py view --mode recovery --profile cross-region --port 8080
python3 lab/run.py view --menu --port 8080            # every fixed setup; the browser chooses one
python3 lab/run.py view --menu --open                 # also tries to open a graphical browser after launch
```

Open <http://127.0.0.1:8080/> for a single-setup view; Ctrl-C stops the lab. Only the viewer TCP port is published on host IPv4 loopback. `--port` changes it. The lab selects mode and profile at launch for single-setup views; the browser can switch to the warm spare in recovery mode. Bench sends the configured script to the same worker roles, outputs JSON to stdout (or `--output` on the host) and retains the exit status of the underlying benchmark. Build/Compose diagnostics are on stderr. `--paced` enables the session's 35 Hz benchmark; otherwise one frame is outstanding at a time.

`--open` is view-only and best effort. After the stack is healthy it starts a detached `open` (macOS) or `xdg-open` (Linux, only when `DISPLAY` or `WAYLAND_DISPLAY` is set) and does not wait for it. Headless, SSH and text-only sessions skip the launch with a message on stderr; text browsers such as lynx are never selected, so the foreground lab cannot block on one.

## Setup menu (`view --menu`)

`view --menu` starts one Compose project that serves every fixed setup. The browser lists them from `GET /setups.json` in the toolbar Setup menu and opens one with `/play?setup=<id>`. The server receives the manifest in `DOOM_SETUPS`, `{"defaultId": "local", "presets": [{"id", "label", "mode", "stateDir"?}]}`; `stateDir` is server-only and never returned to the browser.

| Id | Mode | Profile | Label (added round-trip delay) |
| --- | --- | --- | --- |
| `local` | local | none | Local: one engine, no added link delay |
| `building-full` | full | building | Building: whole frame, +2 ms RTT |
| `region-full` | full | same-region | Region: whole frame, +16 ms RTT |
| `region-split` | split | same-region | Region: split halves, +16 ms RTT |
| `cross-split` | split | cross-region | Cross-region: split, left +2 ms / right +100 ms RTT |
| `cross-recovery` | recovery | cross-region | Cross-region recovery: left and warm spare +2 ms / right +100 ms RTT |

Semantics for these ids:

- Each remote preset has its own workers (`<id>-<role>` services at fixed addresses) and its own state directory `/state/<id>/`, containing `full.key`, `left.key`, `right.key` or `spare.key`. Every worker link therefore keeps one fixed delay for the life of the stack. Nothing is reconfigured at runtime, and the browser cannot choose arbitrary destinations.
- Workers are not shared between presets. Reusing workers with identical role and delay was not worth the added complexity.
- Choosing a setup in the browser is a **restart at map start**: the browser opens a new session on that preset. It does not reconfigure a live network, and it does not migrate world state. The browser discards the previous connection's frames.
- Recovery's **warm spare** is a different action: it switches the running timeline to the spare worker on the same session and keeps the simulation state. Use setup changes for network shape, and the spare switch for recovery.
- `--menu` is view-only and rejects `--mode` and `--profile`. The default setup is `local`.
- Only the viewer is published, on `127.0.0.1:<port>`; no DHT or worker port is published.

Inspect the menu topology without Docker:

```sh
python3 lab/run.py view --menu --dry-run
```

`app/server.mjs` parses `DOOM_SETUPS` and serves `/setups.json` (see `app/setups.test.mjs`).

## Profiles

Values below are **added round-trip delay** in ms, not total latency or claims about a WAN. Mode and profile are independent: e.g. `full --profile local` still runs an actual remote worker over HyperDHT, and `local --profile cross-region` has no worker traffic to shape.

| Profile | Full | Split left / right | Recovery left / right / spare |
| --- | ---: | ---: | ---: |
| `local` | 0 | 0 / 0 | 0 / 0 / 0 |
| `building` | 2 | 2 / 2 | 0 / 2 / 0 |
| `same-region` | 16 | 16 / 16 | 2 / 16 / 2 |
| `cross-region` | 100 | 2 / 100 | 2 / 100 / 2 |

Every nonzero link gets half of its delay on the driver's egress to that worker and half on that worker's egress to the driver. `lab/shape.sh` puts each distinct delay into its own `prio` band (bands 2, 3, …; band 1 stays undelayed for bootstrap/DNS and unlisted traffic) and adds one u32 filter per destination that steers it into the band of its delay. Destinations with equal delay therefore share one netem queue. `prio` supports at most 16 bands, so at most 15 distinct nonzero delays are accepted. The fixed menu uses three (1, 8 and 50 ms each way). A destination's filter priority is its index, so several destinations can share a band without conflicting. There is no explicit rate, loss, reordering or jitter model. A failed `tc` setup fails the run rather than silently proceeding unshaped. `NET_ADMIN` is granted only inside containers with shaped egress. This requires a Linux host/VM kernel with `sch_prio`, `sch_netem` and `cls_u32`; restricted/rootless engines may not allow them.

`network.links` records the synthetic delay and worker role. Before a remote benchmark the driver separately connects to each actual worker via the production HyperDHT client and times five serial inputs through reception of the complete frame (`network.measurements.<name>.stepToFrameMs`). These are data-path round trips **including** worker render time, framing, transport acknowledgement/queue behavior, and transfer, not pure packet RTT. `connectMs` includes peer discovery, authentication and engine READY. `udxSrttMs`, when exposed by the transport, samples the underlying stream's smoothed ACK round-trip estimate. `icmpRttMs` is a supplemental OS echo measurement and can be null; it does not prove a HyperDHT stream worked. Session benchmark metrics describe the measured workload separately from these probes. Measurements all use the driver clock.

## Isolation and verification

A uniquely named Compose project owns its internal data bridge, key volume and containers. All DHT participants have only a private bridge interface and use the explicit private bootstrap. The lab still exports `DHT_PRIVATE_LAN=1` to the driver and workers, but the reachable-bridge behaviour comes from the explicit private bootstrap: `transport/dht.mjs` creates the DHT with `firewalled: false` for every non-public bootstrap, so HyperDHT does not guess NAT on this bridge. The driver mounts readiness keys read-only. For `view` only, a fixed-target TCP forwarder connects that private bridge to a separate publish bridge without IP forwarding. No DHT port is published. Cleanup on normal exit, errors and Ctrl-C/SIGTERM targets the unique project and only the image tag built by that invocation. Image layers/build cache are retained by Docker; `--image <existing-tag>` reuses an existing image without modifying that tag. `--subnet 172.30.240.0/24` (any clear `/24` from `172.16.0.0/12`) can resolve an IPAM overlap. The runner does not switch Docker contexts, prune Docker resources or stop the VM. For a terminated host/process that cannot run cleanup, use the specific `doomlab-…` project and `compose.json` shown in its logs to run `docker compose -p <project> -f <compose.json> down -v --remove-orphans`.

Inspect an exact topology without Docker or generated assets, and run the Docker-free tests:

```sh
python3 lab/run.py bench --mode recovery --profile cross-region --frames 90 --switch-at 45 --dry-run
python3 lab/run.py view --menu --dry-run
python3 -m unittest discover -s lab -v
```

The Docker-free tests cover the unchanged bench and single-setup plans, the menu topology and manifest validation, `shape.sh` band and filter grouping (with fake `ip`/`tc`), and the browser opener's display guard.

A successful Linux recovery run should report `verification.matches: true`, include both `split` and `spare` in `measurement.bySource`, and show a substantially larger right-hand turnaround than the near spare. These are one-host simulated links, not hardware button-to-photon timing or physical regional performance.

## Simulated placement matrix (`--matrix`)

`./start.sh --matrix` (or `python3 lab/matrix.py [--port N] [--open] [--dry-run] [--image TAG] [--subnet CIDR]`) serves 31 cells: the Local host row (Full only) plus Container, Building, Region, Remote region and Mixed rows, each over the Full, Split, Tiles, Race Full, Race Tiles and Adaptive columns. Every remote link is **SIMULATED** on this one Docker host with symmetric netem (driver egress and worker egress each carry the one-way delay). Building is simulated too: in a deployment it would be separate computers, and no physical number comes from this lab.

| Row | One-way delay (ms) | Notes |
| --- | --- | --- |
| Local host | 0 | Full column only; a real worker with no added delay |
| Container | 0 | |
| Building | 1 | |
| Region | 8 | |
| Remote region | 50 | |
| Mixed | near 1 / far 50 | Race groups get one near and one far candidate; split is near (left) then far (right); tiles alternate near, far, near |

Column shapes: Full `full` (1 tile), Split 2 fixed tiles (`left`, `right`), Tiles 3 fixed tiles (`x0-106`, `x106-213`, `x213-320`, boundaries floor(i*320/N)), Race Full 1 tile with 2 candidates, Race Tiles and Adaptive 2 tiles with 2 candidates each.

Topology and sharing. Each candidate is a real HyperDHT worker container named by its `(role, one-way delay, replica)` key. Cells that are mutually exclusive reuse the same container for the same key; the replica index separates competing candidates within a cell, so racing endpoints are never collapsed. The plan has 36 worker containers (9 per delay value 0, 1, 8 and 50; the mixed row reuses the building and remote keys), plus bootstrap, a one-shot config writer, the driver and the viewer. The driver shapes its egress to each delayed worker with one u32 filter per destination into grouped `prio` bands (`lab/shape.sh`); each worker shapes its own egress back to the driver.

Configs and lifecycle. The fleet config for each cell is generated as JSON with exact `strategy`, `tileCount` and candidate shape (`keyFile` under `/state`, slot and role matching the layout). The `matrix-config` service writes them into a named `cfg` volume before the driver starts, so no host bind mount is used (the Colima profile runs with `--mount none`). The driver waits for every worker's readiness key and for the config writer. `viewer` (`lab/front.mjs`) is the only published service, on `127.0.0.1:<port>`. Cleanup, port and subnet rules are those of `view --menu`. The setup menu lists the 30 simulated matrix presets as `mode: fleet` with `fleetFile` and a `matrix` tag (`placement`, `strategy`, `kind` = `simulated`). The one local preset, `local-full`, uses `mode: "local"` with no `fleetFile`. `app/server.mjs` accepts `mode: fleet` presets.

Verification without Docker:

```sh
python3 lab/matrix.py --dry-run
python3 -m unittest discover -s lab -v
bash test/start.test.sh
```

## Real multi-container swarm (`--swarm`)

`./start.sh --swarm` (or `python3 lab/swarm.py`) starts a real worker swarm on this machine: one gateway container and `N` worker containers, each a separate process with its own key. Nothing is shaped or simulated. Workers talk to the gateway over real TCP on a private Docker bridge.

```sh
python3 lab/swarm.py --dry-run                       # plan and Compose JSON, no Docker
./start.sh --swarm --workers 4 --slots 4 --port 8080 --scale 2 --strategy split
python3 lab/swarm.py --public-dht --open            # gateway joins the public HyperDHT; host bridge writes dist/swarm-join.txt
python3 lab/swarm.py --local-only                    # gateway published on 127.0.0.1 only
```

`./start.sh --swarm` accepts `--workers N` (1-64, default 4), `--slots N` (1-16, default 4), `--scale 1|2x1|2` (default 2), `--strategy STRAT` (default split), `--mode solo|coop|deathmatch` (default coop), `--public-dht`, `--local-only`, `--no-public-client`, `--public-url URL`, `--port N`, `--no-open` and `--no-tui`. It is mutually exclusive with `--local` and `--matrix`, and the swarm-only options are refused outside `--swarm`.

`python3 lab/swarm.py` takes these flags:

| Flag | Default | Meaning |
| --- | --- | --- |
| `--workers N` | 4 | Worker containers, 1-64 |
| `--slots N` | 4 | Slots per worker, 1-16 |
| `--layer-size N` | 2 | Workers per MMO layer; clamped to the worker count when omitted |
| `--port N` | 8080 | Gateway host port, 1-65535 |
| `--scale 1\|2x1\|2` | 2 | Tile scale |
| `--strategy STRAT` | split | `full`, `split`, `tiles`, `race-full`, `race-tiles` or `adaptive` |
| `--mode solo\|coop\|deathmatch` | coop | Default game mode for new rooms |
| `--no-public-client` | off | Return 404 for `GET /` and `GET /client.html`, so the signed client invite is not served anonymously |
| `--no-tui` | off | Do not attach the `swarm/monitor.mjs` dashboard in an interactive terminal |
| `--public-dht` | off | Gateway joins the public HyperDHT and the host-side `swarm/dht-bridge.mjs` writes `dist/swarm-join.txt`. Worker containers stay on direct TCP |
| `--local-only` | off | Publish the gateway on `127.0.0.1` (default `0.0.0.0`) |
| `--public-url URL` | none | Extra `ws://` or `wss://` endpoint in the client page |
| `--out-dir DIR` | `dist` | Host directory for the artifacts |
| `--open` | off | Open the client page once the swarm is healthy |
| `--dry-run` | off | Print the plan without contacting Docker |
| `--image TAG` | built | Reuse an existing local image; it is not removed |
| `--subnet CIDR` | random | Private `/24` from `172.16.0.0/12` for the data network |

Topology. Each run uses one Compose project `doomswarm-<16 hex>` on a private, internal `/24` data network. `worker-i` runs `transport/worker.mjs` with `ROLE=any`, `MAX_SLOTS` and direct TCP on `49800`. Workers are grouped into `layer-k` MMO layers of `--layer-size` (4 workers at size 2 give `layer-0` = worker-0, worker-1 and `layer-1` = worker-2, worker-3). The gateway runs `node swarm/cli.mjs gateway` with `/cfg` read-only, connects to all workers over the data network and publishes the viewer port on `0.0.0.0` or `127.0.0.1`.

DHT. Worker containers always run with `DISABLE_DHT=1` on the internal data network, so gateway-to-worker traffic is direct TCP and never touches the DHT. Without `--public-dht` the gateway runs with `--disable-dht`. With `--public-dht` the gateway runs with `--bootstrap public` and joins the public HyperDHT, and the host launches `swarm/dht-bridge.mjs` outside the Docker VM to write the join code. The gateway is attached to the publish network in both cases.

Keys and artifacts. A one-shot `swarm-config` service (`network_mode: none`, Compose profile `config`) runs the image's own `swarm/cli.mjs` to issue the swarm root, the gateway key, one key per worker and a join worker key. The root key lives in a `secrets` volume that only the generator mounts. Node keys live in a `cfg` volume that the gateway and workers mount read-only. The generator prints the host artifacts as JSON on stdout, so no host bind mount is used and the Colima `--mount none` profile works. The host needs no Node:

- `dist/doom-client.html`: standalone client page with `ws://<lan-ip>:<port>/play`, `ws://127.0.0.1:<port>/play` (the LAN entry is omitted with `--local-only`) and any `--public-url`, plus a signed client invite.
- `dist/doom-node.mjs`: single-file node server bundle.
- `dist/swarm-join.txt` (`--public-dht` only): one-line join code written by the host-side DHT bridge, mode `0600`.
- `dist/join-worker.keys.json`: a worker key for joining the swarm from elsewhere. Without `--public-dht` its bootstrap is `none`, so it is a direct-only template and needs a reachable endpoint.
- `dist/swarm-root.key.json`: the swarm root key, mode `0600`. Keep it private.

Lifecycle. Ctrl-C (or SIGTERM) runs `compose down --volumes --remove-orphans` for this project only and removes the image only if this run built it. No global prune, context switch or other project is touched. In an interactive terminal the gateway's `swarm/monitor.mjs` dashboard is attached automatically (`--no-tui` disables it).

Live `--swarm` runs, including the gateway (`swarm/gateway.mjs`) and the monitor, are documented in [SWARM.md](SWARM.md). The Docker-free plan, key generation, artifacts and worker layers are covered by `lab/test_swarm.py`.

Verification without Docker:

```sh
python3 lab/swarm.py --dry-run
python3 -m unittest discover -s lab -v
bash test/start.test.sh
```
