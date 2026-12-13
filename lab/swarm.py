#!/usr/bin/env python3
"""Real multi-container Doom swarm on this machine: one gateway, N direct-TCP workers.

  python3 lab/swarm.py [--workers 4] [--slots 4] [--layer-size 2] [--port 8080] [--scale 2]
                       [--strategy split] [--mode coop] [--public-dht] [--local-only]
                       [--public-url URL] [--out-dir dist] [--open] [--dry-run]
                       [--image TAG] [--subnet CIDR]
                        [--no-public-client] [--no-tui]

Topology (one unique Compose project `doomswarm-<16 hex>` on a private /24):
  swarm-config  one-shot generator, network_mode none; writes keys into the cfg volume,
                the root key into the secrets volume, and prints the host artifacts.
  worker-i      node transport/worker.mjs, direct TCP on 49800. Layer = i // layer-size.
  gateway       node swarm/cli.mjs gateway, reads /cfg (ro), publishes the viewer port.

Host artifacts in --out-dir: doom-client.html, doom-node.mjs, join-worker.keys.json and
swarm-root.key.json (0600). The host needs no Node: all signing and bundling runs in the image.
Colima runs with `--mount none`, so no host bind mount is used; files move through the volumes.
Worker containers always use direct TCP (DISABLE_DHT=1) on the internal data network; --public-dht instead makes the gateway join the public HyperDHT and launches the host-side swarm/dht-bridge.mjs, which writes dist/swarm-join.txt.
Ctrl-C tears down only this project and removes only the image this run built.
"""

import argparse
import json
import os
import re
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import run


PROJECT_PREFIX = "doomswarm"
DIRECT_PORT = 49800
GATEWAY_PORT = 8080
GATEWAY_OFFSET = 3  # subnet index of the gateway (0 is the network address)
WORKER_OFFSET = 8  # first worker address; workers take consecutive addresses
MAX_WORKERS = 64
MAX_SLOTS = 16
WAIT_TIMEOUT = 120  # seconds for the swarm to become healthy
DHT_BRIDGE_TIMEOUT = 15  # seconds to wait for host HyperDHT bridge readiness
CONFIG_DIR = "/cfg"
SECRETS_DIR = "/secrets"
STATE_DIR = "/state"
SCALES = ("1", "2x1", "2")
STRATEGIES = ("full", "split", "tiles", "race-full", "race-tiles", "adaptive")
MODES = ("solo", "coop", "deathmatch")
PUBLIC_URL = re.compile(r"^wss?://[^\s/]+(/\S*)?$")
ARTIFACTS = {  # name -> file mode on the host
    "doom-client.html": 0o600,  # embeds a signed client invite token
    "doom-node.mjs": 0o755,
    "join-worker.keys.json": 0o600,
    "swarm-root.key.json": 0o600,
}

TCP_PROBE = (f"const s = require('node:net').connect({DIRECT_PORT}, '127.0.0.1');"
             "s.on('connect', () => s.end()).on('error', () => process.exit(1))")
STATUS_PROBE = (f"fetch('http://127.0.0.1:{GATEWAY_PORT}/status.json')"
                ".then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))")

# Runs inside the swarm-config container (network none). Generates every key and
# artifact with the image's own swarm/cli.mjs, then prints the host artifacts as JSON.
GENERATOR = r"""
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const plan = JSON.parse(process.env.SWARM_PLAN);
const root = '/secrets/swarm-root.key.json';
const cli = (args) => execFileSync('node', ['swarm/cli.mjs', ...args], { cwd: '/app', stdio: ['ignore', 'ignore', 'inherit'] });
cli(['init', '--dir', '/secrets', '--bootstrap', plan.bootstrap]);
for (const w of plan.workers) {
  cli(['issue-node', '--root', root, '--id', w.id, '--kind', 'worker', '--roles', '*',
    '--max-slots', String(w.slots), '--bootstrap', plan.bootstrap,
    '--direct', w.address + ':' + w.port, '--out', '/cfg/' + w.id + '.keys.json']);
}
cli(['issue-node', '--root', root, '--id', 'gateway', '--kind', 'gateway', '--roles', '*',
  '--bootstrap', plan.bootstrap, '--out', '/cfg/gateway.keys.json']);
cli(['issue-node', '--root', root, '--id', 'join-worker', '--kind', 'worker', '--roles', '*',
  '--max-slots', String(plan.slots), '--bootstrap', plan.bootstrap, '--out', '/secrets/join-worker.keys.json']);
fs.writeFileSync('/cfg/workers.json', JSON.stringify({
  schema: 'doom-swarm-workers/1', layerSize: plan.layerSize,
  workers: plan.workers.map((w) => {
    const k = JSON.parse(fs.readFileSync('/cfg/' + w.id + '.keys.json', 'utf8'));
    return {
      id: w.id, key: k.publicKey, directAddr: w.address + ':' + w.port,
      layerId: w.layer, maxSlots: w.slots, roles: ['*'],
      label: w.id, location: 'container ' + w.layer, site: 'local', via: 'direct',
    };
  }),
}, null, 2) + '\n');
cli(['build-client', '--root', root, ...plan.endpoints.flatMap((e) => ['--endpoint', e]),
  '--scale', plan.scale, '--strategy', plan.strategy, '--mode', plan.mode, '--out', '/secrets/doom-client.html']);
fs.copyFileSync('/secrets/doom-client.html', '/cfg/doom-client.html');
cli(['export-server', '--out', '/secrets/doom-node.mjs']);
const files = {};
for (const name of ['doom-client.html', 'doom-node.mjs', 'swarm-root.key.json', 'join-worker.keys.json']) {
  files[name] = fs.readFileSync('/secrets/' + name, 'utf8');
}
process.stdout.write(JSON.stringify({ schema: 'doom-swarm-artifacts/1', files }));
"""


def hardened(image, command, *, networks, env=None, volumes=(), healthcheck=None,
             depends_on=None, ports=None):
    service = {
        "image": image, "init": True, "cap_drop": ["ALL"],
        "security_opt": ["no-new-privileges:true"],
        "networks": networks, "environment": env or {}, "command": command,
    }
    if volumes:
        service["volumes"] = list(volumes)
    if healthcheck is not None:
        service["healthcheck"] = healthcheck
    if depends_on:
        service["depends_on"] = depends_on
    if ports:
        service["ports"] = list(ports)
    return service


def layer_of(index, layer_size):
    return f"layer-{index // layer_size}"


def endpoints_for(lan_ip, port, local_only, public_url):
    out = []
    if public_url:
        out.append(public_url)
    if not local_only:
        out.append(f"ws://{lan_ip}:{port}/play")
    out.append(f"ws://127.0.0.1:{port}/play")
    return out


def plan(args, project, subnet, lan_ip):
    image = args.image or f"{project}:run"
    bind = "127.0.0.1" if args.local_only else "0.0.0.0"
    bootstrap = "public" if args.public_dht else "none"
    workers = []
    layers = {}
    for index in range(args.workers):
        wid = f"worker-{index}"
        layer = layer_of(index, args.layer_size)
        workers.append({
            "id": wid, "index": index, "layer": layer, "slots": args.slots,
            "address": str(subnet[WORKER_OFFSET + index]), "port": DIRECT_PORT,
            "keysFile": f"{CONFIG_DIR}/{wid}.keys.json",
            "readyFile": f"{STATE_DIR}/{wid}.ready",
        })
        layers.setdefault(layer, []).append(wid)
    endpoints = endpoints_for(lan_ip, args.port, args.local_only, args.public_url)

    services = {}
    compose = {
        "services": services,
        "networks": {
            "data": {"internal": True, "ipam": {"config": [{"subnet": str(subnet)}]}},
            "publish": {},
        },
        "volumes": {"cfg": {}, "secrets": {}, "state": {}},
    }

    for w in workers:
        env = {
            "NODE_KEYS_FILE": w["keysFile"], "ROLE": "any", "MAX_SLOTS": str(args.slots),
            "DIRECT_HOST": "0.0.0.0", "DIRECT_PORT": str(DIRECT_PORT),
            "READY_FILE": w["readyFile"], "DISABLE_DHT": "1",
        }
        # Worker containers stay on the internal data network and serve the gateway
        # over direct TCP; --public-dht exposes the swarm via the host-side HyperDHT
        # bridge (avoiding container VM symmetric UDP NAT) and enables lazy public DHT
        # on the gateway for external hot-joining workers.
        networks = {"data": {"ipv4_address": w["address"]}}
        services[w["id"]] = hardened(
            image, ["node", "transport/worker.mjs"], networks=networks, env=env,
            volumes=[f"cfg:{CONFIG_DIR}:ro", f"state:{STATE_DIR}"],
            healthcheck=run.health(["node", "-e", TCP_PROBE]))

    gateway_command = [
        "node", "swarm/cli.mjs", "gateway",
        "--keys", f"{CONFIG_DIR}/gateway.keys.json",
        "--workers-file", f"{CONFIG_DIR}/workers.json",
        "--client-file", f"{CONFIG_DIR}/doom-client.html",
        "--host", "0.0.0.0", "--port", str(GATEWAY_PORT),
        "--scale", args.scale, "--strategy", args.strategy,
        "--mode", args.mode,
        "--layer-size", str(args.layer_size),
        *(["--bootstrap", "public"] if args.public_dht else ["--disable-dht"]),
        *(["--no-public-client"] if args.no_public_client else []),
    ]
    services["gateway"] = hardened(
        image, gateway_command,
        networks={"data": {"ipv4_address": str(subnet[GATEWAY_OFFSET])}, "publish": {}},
        volumes=[f"cfg:{CONFIG_DIR}:ro"],
        healthcheck=run.health(["node", "-e", STATUS_PROBE]),
        depends_on={w["id"]: {"condition": "service_healthy"} for w in workers},
        ports=[f"{bind}:{args.port}:{GATEWAY_PORT}"])

    generator_plan = {
        "bootstrap": bootstrap, "slots": args.slots, "layerSize": args.layer_size,
        "scale": args.scale, "strategy": args.strategy, "mode": args.mode, "endpoints": endpoints,
        "workers": [{"id": w["id"], "layer": w["layer"], "address": w["address"],
                     "port": w["port"], "slots": w["slots"]} for w in workers],
    }
    services["swarm-config"] = {
        "image": image, "init": True, "cap_drop": ["ALL"],
        "security_opt": ["no-new-privileges:true"],
        "network_mode": "none", "profiles": ["config"],
        "environment": {"SWARM_PLAN": json.dumps(generator_plan, separators=(",", ":"))},
        "command": ["node", "-e", GENERATOR],
        "volumes": [f"cfg:{CONFIG_DIR}", f"secrets:{SECRETS_DIR}"],
    }

    configuration = {
        "project": project, "image": image, "mode": "swarm", "gameMode": args.mode,
        "bind": bind, "port": args.port, "localOnly": args.local_only,
        "publicDht": args.public_dht, "hostDhtBridge": bool(args.public_dht),
        "scale": args.scale, "strategy": args.strategy,
        "slots": args.slots, "layerSize": args.layer_size,
        "layers": layers, "workers": workers, "gateway": {
            "address": str(subnet[GATEWAY_OFFSET]), "publish": f"{bind}:{args.port}:{GATEWAY_PORT}",
        },
        "endpoints": endpoints, "outDir": str(args.out_dir), "artifacts": sorted(ARTIFACTS),
        "tui": not args.no_tui,
        "generator": {"service": "swarm-config", "network": "none", "profile": "config"},
        "compose": compose,
    }
    if args.public_dht:
        configuration["joinCodeFile"] = str(args.out_dir / "swarm-join.txt")
    return configuration


def write_artifacts(out_dir, files):
    missing = sorted(set(ARTIFACTS) - set(files))
    if missing:
        raise ValueError(f"generator output lacks {', '.join(missing)}")
    out_dir.mkdir(parents=True, exist_ok=True)
    for name, mode in ARTIFACTS.items():
        path = out_dir / name
        if path.exists():
            path.unlink()  # recreate, so the mode is set exactly
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
        with os.fdopen(fd, "w") as handle:
            handle.write(files[name])
        os.chmod(path, mode)
    return sorted(ARTIFACTS)


def detect_lan_ip():
    """Primary LAN address via a UDP connect (no packet is sent); loopback if unknown."""
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.connect(("192.0.2.1", 9))
        ip = sock.getsockname()[0]
    except OSError:
        ip = "127.0.0.1"
    finally:
        sock.close()
    return ip if ip != "0.0.0.0" else "127.0.0.1"


def build_monitor_argv(port, client, join_code_file=None):
    """Argv for the live terminal dashboard attached to this gateway."""
    argv = ["node", "swarm/monitor.mjs", "--url", f"http://127.0.0.1:{port}",
            "--client-file", str(client)]
    if join_code_file is not None:
        argv += ["--join-code-file", str(join_code_file)]
    return argv


def start_monitor(argv):
    """Start the dashboard attached to the terminal; best-effort, None if it cannot start."""
    try:
        return subprocess.Popen(argv, cwd=run.ROOT)
    except OSError as exc:
        print(f"Warning: could not start swarm dashboard: {exc}", file=sys.stderr, flush=True)
        return None


def stop_process(proc, timeout=5):
    if proc is None:
        return
    try:
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=timeout)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=timeout)
        else:
            proc.wait()
    except (OSError, subprocess.SubprocessError):
        pass


def wait_for_dashboard(monitor, waiter, poll=0.2):
    """Block until the dashboard exits (q / Ctrl-C) or the gateway container exits."""
    while True:
        if monitor.poll() is not None:
            return "monitor"
        if waiter.poll() is not None:
            return "gateway"
        time.sleep(poll)


def stop_host_dht_bridge(bridge):
    if bridge is None:
        return
    try:
        if bridge.poll() is None:
            bridge.terminate()
            try:
                bridge.wait(timeout=5)
            except subprocess.TimeoutExpired:
                bridge.kill()
                bridge.wait(timeout=5)
        else:
            bridge.wait()
    except OSError:
        pass


def start_host_dht_bridge(port, client, out_dir, scratch):
    join_code_file = out_dir / "swarm-join.txt"
    ready_file = scratch / "dht-bridge.ready.json"
    bridge_log = scratch / "dht-bridge.log"
    argv = [
        "node", "swarm/dht-bridge.mjs",
        "--target", f"ws://127.0.0.1:{port}/play",
        "--invite-file", str(client),
        "--out-code", str(join_code_file),
        "--ready-file", str(ready_file),
    ]
    try:
        with open(bridge_log, "w") as log_handle:
            bridge = subprocess.Popen(
                argv, cwd=run.ROOT, stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL, stderr=log_handle,
            )
    except OSError as exc:
        print(f"Warning: could not start host DHT bridge: {exc}", file=sys.stderr, flush=True)
        return None

    try:
        ready_data = None
        deadline = time.monotonic() + DHT_BRIDGE_TIMEOUT
        while time.monotonic() < deadline:
            if ready_file.is_file():
                try:
                    ready_data = json.loads(ready_file.read_text())
                    break
                except (OSError, ValueError):
                    pass
            if bridge.poll() is not None:
                break
            time.sleep(0.1)
        if ready_data is None and ready_file.is_file():
            try:
                ready_data = json.loads(ready_file.read_text())
            except (OSError, ValueError):
                pass
    except BaseException:
        stop_host_dht_bridge(bridge)
        raise

    if ready_data is not None:
        nat = ready_data.get("nat") or {}
        if nat.get("holePunchable"):
            # Never print nat["host"]: the operator's WAN IP must not reach the console.
            addr = f" (UDP port {nat['port']})" if nat.get("port") else ""
            nat_status = f"hole-punchable{addr}"
        else:
            nat_status = "symmetric NAT"
        print(f"DHT bridge key: {ready_data.get('dhtKey', '')} [{nat_status}]",
              file=sys.stderr, flush=True)
        print(f"Join code: {ready_data.get('joinCode', '')} (saved to {join_code_file})",
              file=sys.stderr, flush=True)
    else:
        details = ""
        try:
            details = bridge_log.read_text().strip()
        except OSError:
            pass
        if bridge.poll() is not None:
            print(f"Warning: host DHT bridge exited early (code {bridge.returncode})",
                  file=sys.stderr, flush=True)
        else:
            print(f"Warning: host DHT bridge did not become ready within {DHT_BRIDGE_TIMEOUT}s",
                  file=sys.stderr, flush=True)
        if details:
            print(details, file=sys.stderr, flush=True)
    return bridge


def launch(args, configuration):
    project = configuration["project"]
    image = configuration["image"]
    out_dir = Path(configuration["outDir"])
    with tempfile.TemporaryDirectory(prefix=f"{project}-") as scratch:
        compose_file = Path(scratch) / "compose.json"
        compose_file.write_text(json.dumps(configuration["compose"]))
        compose = ["docker", "compose", "--project-name", project, "-f", str(compose_file)]
        built = False
        started = False
        completed = False
        interrupted = False
        bridge = None
        monitor = None
        waiter = None
        try:
            run.command(["docker", "info", "--format", "{{.ServerVersion}}"], capture=True, timeout=15)
            if not args.image:
                run.command(["docker", "build", "--tag", image, "."])
                built = True
            started = True
            # One-shot generator: keys, client page and bundle; output is JSON on stdout.
            _, output = run.command([*compose, "run", "--rm", "--no-deps", "-T",
                                     "swarm-config"], capture=True)
            files = json.loads(output)["files"]
            write_artifacts(out_dir, files)
            run.command([*compose, "up", "--detach", "--wait", "--wait-timeout", str(WAIT_TIMEOUT),
                         "--no-build", "--pull", "never"])
            client = (out_dir / "doom-client.html").resolve()
            print(f"Swarm: {len(configuration['workers'])} workers, layers "
                  f"{', '.join(configuration['layers'])}; gateway publishes "
                  f"{configuration['gateway']['publish']}", file=sys.stderr, flush=True)
            print(f"Client page: {client}", file=sys.stderr, flush=True)
            print(f"Endpoints: {', '.join(configuration['endpoints'])}", file=sys.stderr, flush=True)
            if args.public_dht:
                bridge = start_host_dht_bridge(args.port, client, out_dir, Path(scratch))
            if args.open and not run.open_browser(client.as_uri()):
                print("Browser not opened: no graphical session; open the client page manually",
                      file=sys.stderr, flush=True)
            print("Ctrl-C stops the swarm", file=sys.stderr, flush=True)
            if not args.no_tui and sys.stdout.isatty() and shutil.which("node"):
                join_code_file = (out_dir / "swarm-join.txt") if args.public_dht else None
                monitor = start_monitor(build_monitor_argv(args.port, client, join_code_file))
            if monitor is not None:
                waiter = subprocess.Popen([*compose, "wait", "gateway"],
                                          stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
                wait_for_dashboard(monitor, waiter)
            else:
                run.command([*compose, "wait", "gateway"])
            completed = True
            return 0
        except KeyboardInterrupt:
            interrupted = True
            raise
        finally:
            # Mask repeated Ctrl-C/SIGTERM so container teardown always completes cleanly.
            prev_int = signal.signal(signal.SIGINT, signal.SIG_IGN)
            prev_term = signal.signal(signal.SIGTERM, signal.SIG_IGN)
            try:
                # No global prune, Docker context switch, or deletion of pre-existing images.
                try:
                    stop_process(monitor)
                    stop_process(waiter)
                    stop_host_dht_bridge(bridge)
                finally:
                    try:
                        if started:
                            try:
                                if not completed and not interrupted:
                                    run.command([*compose, "logs", "--no-color", "--tail", "40"],
                                                check=False, timeout=10)
                            finally:
                                run.command([*compose, "down", "--volumes", "--remove-orphans", "--timeout", "3"],
                                            timeout=60)
                    finally:
                        if built:
                            run.command(["docker", "image", "rm", image], timeout=30)
            finally:
                signal.signal(signal.SIGINT, prev_int)
                signal.signal(signal.SIGTERM, prev_term)


def parse(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--workers", type=run.bounded, default=4, help="worker containers (1..64, default 4)")
    parser.add_argument("--slots", type=run.bounded, default=4, help="slots per worker (1..16, default 4)")
    parser.add_argument("--layer-size", type=run.bounded, default=None,
                        help="workers per MMO layer (default 2, or the worker count if smaller)")
    parser.add_argument("--port", type=run.bounded, default=run.VIEWER_PORT,
                        help="gateway host port (1..65535, default 8080)")
    parser.add_argument("--scale", choices=SCALES, default="2", help="tile scale (default 2)")
    parser.add_argument("--strategy", choices=STRATEGIES, default="split",
                        help="tile strategy (default split)")
    parser.add_argument("--mode", choices=MODES, default="coop",
                        help="default game mode: solo, coop or deathmatch (default coop)")
    parser.add_argument("--public-dht", action="store_true",
                        help="gateway joins the public HyperDHT and the host-side DHT bridge writes dist/swarm-join.txt (workers stay on direct TCP)")
    parser.add_argument("--local-only", action="store_true",
                        help="publish the gateway on 127.0.0.1 only (default 0.0.0.0)")
    parser.add_argument("--public-url", help="extra ws:// or wss:// endpoint baked into the client page")
    parser.add_argument("--no-public-client", action="store_true",
                        help="gateway 404s GET / and /client.html so anonymous callers cannot fetch an invite")
    parser.add_argument("--out-dir", type=Path, default=Path("dist"),
                        help="host directory for the artifacts (default dist)")
    parser.add_argument("--open", action="store_true", help="best-effort browser open of the client page")
    parser.add_argument("--dry-run", action="store_true", help="print the plan and Compose JSON without Docker")
    parser.add_argument("--image", help="reuse an existing local image; skip build and leave it intact")
    parser.add_argument("--no-tui", action="store_true",
                        help="no live terminal dashboard; wait on the containers with plain output")
    parser.add_argument("--subnet", type=run.isolated_subnet,
                        help="override the automatically chosen data network /24")
    args = parser.parse_args(argv)
    if args.workers > MAX_WORKERS:
        parser.error(f"--workers must be 1..{MAX_WORKERS}")
    if args.slots > MAX_SLOTS:
        parser.error(f"--slots must be 1..{MAX_SLOTS}")
    if args.layer_size is None:
        args.layer_size = min(2, args.workers)
    elif args.layer_size > args.workers:
        parser.error("--layer-size must be 1..--workers")
    if args.port > 65535:
        parser.error("--port must be 1..65535")
    if args.public_url is not None and not PUBLIC_URL.match(args.public_url):
        parser.error("--public-url must be a ws:// or wss:// URL")
    return args


def interrupt(*_):
    raise KeyboardInterrupt


def main(argv=None):
    args = parse(argv)
    project = f"{PROJECT_PREFIX}-{secrets.token_hex(8)}"
    subnet = args.subnet or run.isolated_subnet(
        f"172.{28 + secrets.randbelow(3)}.{128 + secrets.randbelow(126)}.0/24")
    lan_ip = "<lan-ip>" if args.dry_run else detect_lan_ip()
    configuration = plan(args, project, subnet, lan_ip)
    if args.dry_run:
        print(json.dumps(configuration, indent=2))
        return 0
    signal.signal(signal.SIGTERM, interrupt)
    try:
        return launch(args, configuration)
    except KeyboardInterrupt:
        return 130
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        print(f"doomswarm: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
